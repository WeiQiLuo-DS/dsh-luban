/** Idempotent session orchestration: bind host coordinator, spawn worker, lazily spawn black-box QA. */
import { isAbsolute, join, resolve } from "node:path";
import { prepareTicketWorkdirs } from "./isolation.ts";
import { normalizeModel, SessionStateStore, toSessionRecord, type RoleModel } from "./state.ts";
import { notifyTickets, resolveDriverTarget, spawnRoleSession, type SpawnContext } from "./spawn.ts";
import { scanBacklogTickets, scanReviewTickets } from "./tickets.ts";
import { messageOf, readNumber, readString } from "./util.ts";
import type {
  EnsureInput,
  EnsureResult,
  OrchestratorSnapshot,
  ReviewTicket,
  SessionFailure,
  SessionOrchestratorOptions,
  SessionRecord,
  SyncResult,
} from "./types.ts";

export class SessionOrchestrator {
  private readonly options: SessionOrchestratorOptions;
  private readonly store: SessionStateStore;
  private readonly coordinatorRoleId: string;
  private readonly workerRoleId: string;
  private readonly qaRoleId: string;
  private readonly spawnTimeoutMs: number;
  private readonly watchIntervalMs: number;
  private readonly ticketsRoot: string;
  private readonly cwd: string;
  private hostModel: RoleModel | undefined;
  private hostAttached = false;
  private disposed = false;
  private watcher: ReturnType<typeof setInterval> | undefined;
  private readonly notified = new Map<string, string>();
  private readonly dispatched = new Map<string, string>();
  private lastQaFailure = "";
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: SessionOrchestratorOptions) {
    this.options = options;
    this.store = new SessionStateStore(options.workspaceDir);
    const config = options.config ?? {};
    this.coordinatorRoleId = readString(config, "coordinatorRoleId") ?? "coordinator";
    this.workerRoleId = readString(config, "workerRoleId") ?? "worker.dev";
    this.qaRoleId = readString(config, "qaRoleId") ?? "qa.blackbox";
    this.spawnTimeoutMs = readNumber(config, "spawnTimeoutMs", 15_000);
    this.watchIntervalMs = readNumber(config, "watchIntervalMs", 500);
    const configuredTickets = readString(config, "ticketsRoot");
    this.ticketsRoot = configuredTickets
      ? isAbsolute(configuredTickets)
        ? configuredTickets
        : resolve(options.workspaceDir, configuredTickets)
      : join(options.workspaceDir, "tickets");
    this.cwd = readString(config, "cwd") ?? options.workspaceDir;
    this.hostModel =
      normalizeModel(config.hostModel) ?? normalizeModel(config.model) ?? normalizeModel(config.defaultModel);
    this.store.load();
    if (options.signal?.aborted) this.disposed = true;
  }

  snapshot(): OrchestratorSnapshot {
    return { hostAttached: this.hostAttached, statePath: this.store.path, sessions: this.store.snapshot() };
  }

  getActiveSession(roleId: string): SessionRecord | undefined {
    const active = this.store.findForRole(roleId);
    return active ? toSessionRecord(active.binding, active.sessionId) : undefined;
  }

  ensure(input: EnsureInput = {}): Promise<EnsureResult> {
    return this.serialized(() =>
      this.store.withLock(async () => {
        const result: EnsureResult = {
          ok: true,
          degraded: false,
          hostAttached: this.hostAttached,
          bound: [],
          spawned: [],
          reused: [],
          failed: [],
        };
        if (this.disposed) {
          result.degraded = true;
          result.ok = false;
          return result;
        }
        const model = normalizeModel(input.model);
        if (model) this.hostModel = model;
        const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
        if (sessionId) {
          this.hostAttached = true;
          const existing = this.store.getSession(sessionId);
          if (existing) {
            if (existing.roleId === this.coordinatorRoleId) {
              if (this.store.backfillModel(sessionId, this.hostModel)) this.persist(result);
              result.reused.push(toSessionRecord(existing, sessionId));
            } else {
              this.addFailure(
                result,
                this.failure(
                  this.coordinatorRoleId,
                  "bind",
                  `Host session "${sessionId}" is already bound to role "${existing.roleId}".`,
                  undefined,
                  sessionId,
                ),
              );
            }
          } else {
            try {
              const { binding, created } = this.store.bind(sessionId, this.coordinatorRoleId, this.hostModel);
              if (created) {
                result.bound.push(toSessionRecord(binding, sessionId));
                this.persist(result);
                this.record(
                  "session.bound",
                  { sessionId, roleId: this.coordinatorRoleId, source: "host", model: binding.model },
                  `Bound host session ${sessionId} to ${this.coordinatorRoleId}`,
                );
              }
            } catch (error) {
              this.addFailure(
                result,
                this.failure(this.coordinatorRoleId, "bind", messageOf(error), undefined, sessionId),
              );
            }
          }
        }
        result.hostAttached = this.hostAttached;
        if (!this.hostAttached) {
          result.degraded = true;
          result.ok = result.failed.length === 0;
          return result;
        }
        if (!this.store.findForRole(this.coordinatorRoleId)) {
          await this.ensureRole(this.coordinatorRoleId, "coordinator", [], result);
        }
        await this.ensureRole(this.workerRoleId, "worker", [], result);
        const sync = await this.syncLocked();
        result.spawned.push(...sync.spawned);
        for (const failure of sync.failed) this.addFailure(result, failure, false);
        result.ok = result.failed.length === 0;
        return result;
      }),
    );
  }

  sync(): Promise<SyncResult> {
    if (this.disposed || !this.hostAttached) return Promise.resolve({ spawned: [], notified: [], failed: [] });
    const pendingBacklog = scanBacklogTickets(this.ticketsRoot, this.options.workspaceDir).some((t) => this.dispatched.get(t.ticketId) !== t.stamp);
    if (!pendingBacklog && scanReviewTickets(this.ticketsRoot, this.options.workspaceDir).length === 0) return Promise.resolve({ spawned: [], notified: [], failed: [] });
    return this.serialized(() => this.store.withLock(() => this.syncLocked()));
  }
  startWatching(intervalMs = this.watchIntervalMs): void {
    if (this.watcher || this.disposed || !(intervalMs > 0)) return;
    this.watcher = setInterval(() => { void this.sync().catch(() => {}); }, intervalMs);
    this.watcher.unref?.();
  }
  stopWatching(): void { if (this.watcher) { clearInterval(this.watcher); this.watcher = undefined; } }
  dispose(): void { this.disposed = true; this.stopWatching(); }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ensureRole(
    roleId: string,
    reason: string,
    tickets: readonly ReviewTicket[],
    result: EnsureResult,
  ): Promise<void> {
    const active = this.store.findForRole(roleId);
    if (active) {
      result.reused.push(toSessionRecord(active.binding, active.sessionId));
      return;
    }
    const outcome = await spawnRoleSession(roleId, tickets, this.spawnContext());
    if (outcome.record) {
      result.spawned.push(outcome.record);
      if (outcome.created) this.announceSpawn(outcome.record, reason);
    }
    for (const failure of outcome.failures) this.addFailure(result, failure);
  }

  private async deliverBacklog(result: SyncResult): Promise<void> {
    const backlog = scanBacklogTickets(this.ticketsRoot, this.options.workspaceDir);
    const pending = backlog.filter((t) => this.dispatched.get(t.ticketId) !== t.stamp);
    if (pending.length === 0) return;
    const worker = this.store.findForRole(this.workerRoleId);
    if (!worker) return;
    const target = resolveDriverTarget(this.workerRoleId, {
      getRoles: this.options.getRoles,
      getRuntimes: () => this.options.getRuntimes?.() ?? [],
    });
    if ("failure" in target) {
      result.failed.push(target.failure);
      this.recordFailure(target.failure);
      return;
    }
    const prepared = await prepareTicketWorkdirs(pending, target.role, this.options.workspaceDir, this.options.getWorkerPrepHooks?.() ?? []);
    const failure = await notifyTickets(target.driver, target.driverId, this.workerRoleId, worker.sessionId, prepared, this.spawnTimeoutMs, "steer", "worker");
    if (failure) {
      result.failed.push(failure);
      this.recordFailure(failure);
      return;
    }
    for (const t of pending) this.dispatched.set(t.ticketId, t.stamp);
  }

  private async syncLocked(): Promise<SyncResult> {
    const result: SyncResult = { spawned: [], notified: [], failed: [] };
    if (this.disposed || !this.hostAttached) return result;
    await this.deliverBacklog(result);
    const tickets = scanReviewTickets(this.ticketsRoot, this.options.workspaceDir);
    if (tickets.length === 0) return result;
    const active = this.store.findForRole(this.qaRoleId);
    if (!active) {
      const outcome = await spawnRoleSession(this.qaRoleId, tickets, this.spawnContext());
      if (outcome.record) {
        result.spawned.push(outcome.record);
        result.qaSessionId = outcome.record.sessionId;
        this.lastQaFailure = "";
        if (outcome.created) this.announceSpawn(outcome.record, "lazy-qa");
        const notifyFailed = outcome.failures.some((f) => f.phase === "notify");
        if (!notifyFailed) {
          result.notified = tickets.map((ticket) => ticket.ticketId);
          for (const ticket of tickets) this.notified.set(ticket.ticketId, ticket.stamp);
        }
      }
      for (const failure of outcome.failures) {
        result.failed.push(failure);
        const signature = `${failure.phase}|${failure.driverId ?? ""}|${failure.message}`;
        if (this.lastQaFailure !== signature) {
          this.lastQaFailure = signature;
          this.recordFailure(failure);
        }
      }
      return result;
    }
    result.qaSessionId = active.sessionId;
    const pending = tickets.filter((ticket) => this.notified.get(ticket.ticketId) !== ticket.stamp);
    if (pending.length === 0) return result;
    const target = resolveDriverTarget(this.qaRoleId, {
      getRoles: this.options.getRoles,
      getRuntimes: () => this.options.getRuntimes?.() ?? [],
    });
    if ("failure" in target) {
      result.failed.push(target.failure);
      this.recordFailure(target.failure);
      return result;
    }
    const failure = await notifyTickets(
      target.driver,
      target.driverId,
      this.qaRoleId,
      active.sessionId,
      pending,
      this.spawnTimeoutMs,
    );
    if (failure) {
      result.failed.push(failure);
      this.recordFailure(failure);
      return result;
    }
    result.notified = pending.map((ticket) => ticket.ticketId);
    for (const ticket of pending) this.notified.set(ticket.ticketId, ticket.stamp);
    return result;
  }

  private spawnContext(): SpawnContext {
    return {
      getRoles: this.options.getRoles,
      getRuntimes: () => this.options.getRuntimes?.() ?? [],
      hostModel: () => this.hostModel,
      cwd: this.cwd,
      timeoutMs: this.spawnTimeoutMs,
      bind: (sessionId, roleId, model) => this.store.bind(sessionId, roleId, model),
      save: () => this.save(),
    };
  }

  private persist(result: EnsureResult): void {
    const error = this.save();
    if (error) this.addFailure(result, this.failure(this.coordinatorRoleId, "state", error));
  }

  private save(): string | undefined {
    try {
      this.store.save();
      return undefined;
    } catch (error) {
      return `Failed to persist ${this.store.path}: ${messageOf(error)}`;
    }
  }

  private announceSpawn(record: SessionRecord, source: string): void {
    const data = {
      sessionId: record.sessionId,
      roleId: record.roleId,
      driverId: record.driverId,
      source,
      model: record.model,
    };
    this.record("session.bound", data, `Bound session ${record.sessionId} to ${record.roleId}`);
    this.record("session.spawned", data, `Spawned ${record.roleId} through driver ${record.driverId ?? "unknown"}`);
  }

  private failure(
    roleId: string,
    phase: SessionFailure["phase"],
    message: string,
    driverId?: string,
    sessionId?: string,
  ): SessionFailure {
    return { roleId, phase, message, ...(driverId ? { driverId } : {}), ...(sessionId ? { sessionId } : {}) };
  }

  private addFailure(result: EnsureResult, failure: SessionFailure, log = true): void {
    result.failed.push(failure);
    if (log) this.recordFailure(failure);
  }

  private recordFailure(failure: SessionFailure): void {
    this.record("session.failed", { ...failure }, `Session failed for ${failure.roleId} (${failure.phase}): ${failure.message}`);
  }

  private record(event: "session.bound" | "session.spawned" | "session.failed", data: Record<string, unknown>, summary: string): void {
    const payload = { event, at: new Date().toISOString(), ...data };
    try { this.options.timeline.append({ kind: "system", topic: event, actor: "session-orchestrator", summary, data: payload }); } catch { /* isolated */ }
    try { this.options.emit?.(event, payload); } catch { /* isolated */ }
  }
}
