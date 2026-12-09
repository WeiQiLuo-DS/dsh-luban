/** Idempotent event-driven session orchestration: coordinator binding, slot-pinned workers, lazy QA. */
import { isAbsolute, resolve } from "node:path";
import { resolveTicketsRoot } from "../../core/contracts.ts";
import { normalizeModel, SessionStateStore, toSessionRecord, type RoleModel } from "./state.ts";
import { notifyTickets, resolveDriverTarget, type SpawnContext } from "./spawn.ts";
import { wakeCoordinatorOnConflict, wakeCoordinatorOnHumanSync, wakeCoordinatorOnQuestionResolved, wakeCoordinatorOnReview, wakeCoordinatorOnSessionFailure, type WakeContext } from "./coordinator-wake.ts";
import { dispatchStartedTicket, handleErrandCompleted, pauseWorkerForOffPeak } from "./errand.ts";
import { buildDiskRecoveryContext, scanBacklogTickets } from "./tickets.ts";
import { messageOf, readNumber, readString } from "./util.ts";
import { dispatchBacklogTicket, type DispatchContext } from "./worker-dispatch.ts";
import { completeReviewedTicket, handleTicketRework, releaseWorkerSlotForTicket, syncQaReviewTickets, type QaSyncState } from "./worker-lifecycle.ts";
import { DialogueRouter } from "./dialogue-router.ts";
import type { EnsureInput, EnsureResult, OffPeakGateHook, OrchestratorSnapshot, SessionFailure, SessionOrchestratorOptions, SessionRecord, SyncResult } from "./types.ts";

export class SessionOrchestrator {
  private readonly options: SessionOrchestratorOptions;
  private readonly store: SessionStateStore;
  private readonly coordinatorRoleId: string;
  private readonly workerRoleId: string;
  private readonly spawnTimeoutMs: number;
  private readonly maxConcurrentWorkers: number;
  private readonly ticketsRoot: string;
  private readonly cwd: string;
  private readonly qaState: QaSyncState;
  private hostModel: RoleModel | undefined;
  private hostAttached = false;
  private disposed = false;
  private offpeakGate: OffPeakGateHook | undefined;
  private readonly wokenKeys = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();
  private readonly dialogue: DialogueRouter;

  constructor(options: SessionOrchestratorOptions) {
    this.options = options;
    this.offpeakGate = options.offpeakGate;
    this.store = new SessionStateStore(options.workspaceDir);
    const config = options.config ?? {};
    this.coordinatorRoleId = readString(config, "coordinatorRoleId") ?? "coordinator";
    this.workerRoleId = readString(config, "workerRoleId") ?? "worker.dev";
    this.qaState = {
      qaRoleId: readString(config, "qaRoleId") ?? "qa.blackbox",
      notified: new Map<string, string>(),
      lastQaFailure: "",
    };
    this.spawnTimeoutMs = readNumber(config, "spawnTimeoutMs", 15_000);
    this.maxConcurrentWorkers = readNumber(config, "maxConcurrentWorkers", 2);
    const configuredTickets = readString(config, "ticketsRoot");
    this.ticketsRoot = configuredTickets
      ? (isAbsolute(configuredTickets) ? configuredTickets : resolve(options.workspaceDir, configuredTickets))
      : resolveTicketsRoot(options.workspaceDir);
    this.cwd = readString(config, "cwd") ?? options.workspaceDir;
    this.hostModel =
      normalizeModel(config.hostModel) ?? normalizeModel(config.model) ?? normalizeModel(config.defaultModel);
    this.store.load();
    this.hostAttached = this.store.isHostAttached();
    if (options.signal?.aborted) this.disposed = true;
    this.dialogue = new DialogueRouter({
      workspaceDir: options.workspaceDir, ticketsRoot: this.ticketsRoot, workerRoleId: this.workerRoleId,
      qaRoleId: this.qaState.qaRoleId, spawnTimeoutMs: this.spawnTimeoutMs, store: this.store, timeline: options.timeline,
      getRoles: options.getRoles, getRuntimes: () => options.getRuntimes?.() ?? [],
      spawnContext: () => this.spawnContext(), save: () => this.save(),
      announceSpawn: (record, source) => this.announceSpawn(record, source), emit: options.emit,
    });
  }

  snapshot(): OrchestratorSnapshot {
    return {
      hostAttached: this.hostAttached,
      ...(this.store.getHostSessionId() ? { hostSessionId: this.store.getHostSessionId() } : {}),
      statePath: this.store.path,
      sessions: this.store.snapshot(),
    };
  }

  getActiveSession(roleId: string): SessionRecord | undefined {
    const active = this.store.findForRole(roleId);
    return active ? toSessionRecord(active.binding, active.sessionId) : undefined;
  }

  getSessionForTicket(ticketId: string): SessionRecord | undefined {
    const active = this.store.findActiveWorkerForTicket(ticketId);
    return active ? toSessionRecord(active.binding, active.sessionId) : undefined;
  }

  ensure(input: EnsureInput = {}): Promise<EnsureResult> {
    return this.serialized(() =>
      this.store.withLock(async () => {
        const result: EnsureResult = { ok: true, degraded: false, hostAttached: this.hostAttached, bound: [], spawned: [], reused: [], failed: [] };
        if (this.disposed) { result.degraded = true; result.ok = false; return result; }
        const model = normalizeModel(input.model);
        if (model) this.hostModel = model;
        const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
        if (sessionId) {
          this.hostAttached = true;
          this.store.setHostSession(sessionId);
          const existing = this.store.getSession(sessionId);
          if (existing) {
            if (existing.roleId === this.coordinatorRoleId) {
              this.store.backfillModel(sessionId, this.hostModel);
              this.persist(result);
              result.reused.push(toSessionRecord(existing, sessionId));
            } else {
              this.addFailure(result, this.failure(this.coordinatorRoleId, "bind", `宿主会话 "${sessionId}" 已绑定到角色 "${existing.roleId}"`, undefined, sessionId));
            }
          } else {
            try {
              const { binding, created } = this.store.bind(sessionId, this.coordinatorRoleId, this.hostModel);
              if (created) {
                const recoverySummary = buildDiskRecoveryContext(this.options.workspaceDir, this.ticketsRoot, this.options.timeline);
                result.recoverySummary = recoverySummary;
                result.bound.push(toSessionRecord(binding, sessionId));
                this.persist(result);
                this.record("session.bound", { sessionId, roleId: this.coordinatorRoleId, source: "host", model: binding.model, recoverySummary }, `已绑定宿主会话 ${sessionId} 为主控（${recoverySummary}）`);
              }
            } catch (error) {
              this.addFailure(result, this.failure(this.coordinatorRoleId, "bind", messageOf(error), undefined, sessionId));
            }
          }
        }
        result.hostAttached = this.hostAttached;
        if (!this.hostAttached) { result.degraded = true; result.ok = false; return result; }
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
    return this.serialized(() => this.store.withLock(() => this.syncLocked()));
  }

  handleRework(payload: unknown): Promise<SyncResult> {
    if (this.disposed || !this.hostAttached || !payload || typeof payload !== "object") {
      return Promise.resolve({ spawned: [], notified: [], failed: [] });
    }
    const rec = payload as Record<string, unknown>;
    const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
    const reason = typeof rec.reason === "string" ? rec.reason.trim() : "请按返工说明修改";
    if (!ticketId) return Promise.resolve({ spawned: [], notified: [], failed: [] });
    return this.serialized(() =>
      this.store.withLock(async () => {
        const result: SyncResult = { spawned: [], notified: [], failed: [] };
        await handleTicketRework(ticketId, reason, this.dispatchContext(), result);
        return result;
      }),
    );
  }

  handleWorktreeMerged(payload: unknown): Promise<SyncResult> {
    if (this.disposed || !this.hostAttached || !payload || typeof payload !== "object") {
      return Promise.resolve({ spawned: [], notified: [], failed: [] });
    }
    const rawId = (payload as Record<string, unknown>).ticketId;
    const ticketId = typeof rawId === "string" ? rawId.trim() : "";
    if (!ticketId) return Promise.resolve({ spawned: [], notified: [], failed: [] });
    return this.serialized(() =>
      this.store.withLock(async () => {
        const result: SyncResult = { spawned: [], notified: [], failed: [] };
        await releaseWorkerSlotForTicket(ticketId, this.dispatchContext(), result);
        const drained = await this.syncLocked();
        result.spawned.push(...drained.spawned);
        result.notified.push(...drained.notified);
        result.failed.push(...drained.failed);
        if (drained.qaSessionId) result.qaSessionId = drained.qaSessionId;
        return result;
      }),
    );
  }

  handleQaReviewed(payload: unknown): Promise<SyncResult> {
    if (this.disposed || !this.hostAttached || !payload || typeof payload !== "object") {
      return Promise.resolve({ spawned: [], notified: [], failed: [] });
    }
    const rec = payload as Record<string, unknown>;
    return this.serialized(async () => {
      const mergeResult: SyncResult = { spawned: [], notified: [], failed: [] };
      await this.store.withLock(() =>
        completeReviewedTicket(rec, this.dispatchContext(), mergeResult, () => this.syncLocked()),
      );
      await wakeCoordinatorOnReview(payload, this.wakeContext());
      return mergeResult;
    });
  }

  handleWorktreeConflict(payload: unknown): Promise<boolean> {
    return this.disposed || !this.hostAttached ? Promise.resolve(false) : this.serialized(() => wakeCoordinatorOnConflict(payload, this.wakeContext()));
  }
  handleQuestionResolved(payload: unknown): Promise<boolean> {
    if (this.disposed || !this.hostAttached) return Promise.resolve(false);
    return this.serialized(async () => {
      const coordOk = await wakeCoordinatorOnQuestionResolved(payload, this.wakeContext());
      const workerOk = await this.dialogue.pushQuestionResolution(payload);
      return coordOk || workerOk;
    });
  }
  handleAgentSync(payload: unknown): Promise<boolean> {
    if (this.disposed || !this.hostAttached) return Promise.resolve(false);
    return this.serialized(async () => {
      const woke = await wakeCoordinatorOnHumanSync(payload, this.wakeContext());
      if (woke) {
        const tid = payload && typeof payload === "object" ? (payload as Record<string, unknown>).ticketId : undefined;
        if (typeof tid === "string") this.dialogue.resetForTicket(tid);
        return true;
      }
      return this.dialogue.routeAgentSync(payload);
    });
  }
  handleTicketIntervene(payload: unknown): Promise<{ delivered: boolean; sessionId?: string; reason?: string }> {
    return this.disposed || !this.hostAttached
      ? Promise.resolve({ delivered: false, reason: "no-active-worker" })
      : this.serialized(() => this.dialogue.deliverTicketIntervene(payload));
  }
  resetDialogueForTicket(payload: unknown): void {
    const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined;
    if (typeof rec?.ticketId === "string") this.dialogue.resetForTicket(rec.ticketId);
    if (Array.isArray(rec?.ticketIds)) {
      for (const id of rec.ticketIds) if (typeof id === "string") this.dialogue.resetForTicket(id);
    }
  }

  handleTicketStarted(payload: unknown): Promise<SyncResult> {
    if (this.disposed || !this.hostAttached) return Promise.resolve({ spawned: [], notified: [], failed: [] });
    return this.serialized(() => this.store.withLock(async () => {
      const result: SyncResult = { spawned: [], notified: [], failed: [] };
      await dispatchStartedTicket(payload, this.dispatchContext(), result);
      return result;
    }));
  }

  handleTicketCompleted(payload: unknown): Promise<SyncResult> {
    if (this.disposed || !this.hostAttached) return Promise.resolve({ spawned: [], notified: [], failed: [] });
    return this.serialized(() =>
      this.store.withLock(() => handleErrandCompleted(payload, this.dispatchContext(), this.wakeContext(), () => this.syncLocked())),
    );
  }

  startWatching(): void { /* Event-driven; no polling interval. */ }
  stopWatching(): void { /* No-op. */ }
  dispose(): void { this.disposed = true; }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async syncLocked(): Promise<SyncResult> {
    const result: SyncResult = { spawned: [], notified: [], failed: [] };
    if (this.disposed || !this.hostAttached) return result;
    const dctx = this.dispatchContext();
    for (const ticket of scanBacklogTickets(this.ticketsRoot, this.options.workspaceDir)) {
      await dispatchBacklogTicket(ticket, dctx, result);
    }
    await syncQaReviewTickets(dctx, this.qaState, result);
    return result;
  }

  setOffPeakGate(gate: OffPeakGateHook | undefined): void { this.offpeakGate = gate; }
  getHostModel(): RoleModel | undefined { return this.hostModel; }

  listActiveWorkers(): Array<{ sessionId: string; roleId: string; ticketId: string; model: RoleModel | null }> {
    return this.store.busyWorkers()
      .filter(({ binding }) => Boolean(binding.activeTicketId))
      .map(({ sessionId, binding }) => ({
        sessionId, roleId: binding.roleId, ticketId: binding.activeTicketId!, model: binding.model,
      }));
  }

  async steerWorkerSession(sessionId: string, roleId: string, message: string): Promise<void> {
    const target = resolveDriverTarget(roleId, { getRoles: this.options.getRoles, getRuntimes: () => this.options.getRuntimes?.() ?? [] });
    if ("failure" in target) return;
    await notifyTickets(target.driver, target.driverId, roleId, sessionId, [], this.spawnTimeoutMs, "steer", "worker", message);
  }

  async pauseWorkerTicketForOffPeak(sessionId: string, roleId: string, ticketId: string): Promise<void> {
    await this.serialized(() => this.store.withLock(() =>
      pauseWorkerForOffPeak(sessionId, roleId, ticketId, this.dispatchContext(), (data, summary) => this.record("session.bound", data, summary)),
    ));
  }

  private dispatchContext(): DispatchContext {
    return {
      workspaceDir: this.options.workspaceDir, ticketsRoot: this.ticketsRoot, cwd: this.cwd,
      workerRoleId: this.workerRoleId, maxConcurrentWorkers: this.maxConcurrentWorkers, spawnTimeoutMs: this.spawnTimeoutMs,
      store: this.store, timeline: this.options.timeline, getRoles: this.options.getRoles,
      getRuntimes: () => this.options.getRuntimes?.() ?? [], getWorkerPrepHooks: () => this.options.getWorkerPrepHooks?.() ?? [],
      readHumanMessages: this.options.readHumanMessages, spawnContext: () => this.spawnContext(),
      hostModel: () => this.hostModel, offpeakGate: this.offpeakGate, save: () => this.save(),
      announceSpawn: (record, source) => this.announceSpawn(record, source), recordFailure: (failure) => this.recordFailure(failure),
    };
  }

  private wakeContext(): WakeContext {
    return {
      ticketsRoot: this.ticketsRoot, coordinatorRoleId: this.coordinatorRoleId, store: this.store,
      getRoles: this.options.getRoles, getRuntimes: () => this.options.getRuntimes?.() ?? [],
      wokenKeys: this.wokenKeys, emit: this.options.emit,
    };
  }

  private spawnContext(): SpawnContext {
    return {
      getRoles: this.options.getRoles, getRuntimes: () => this.options.getRuntimes?.() ?? [],
      hostModel: () => this.hostModel, cwd: this.cwd, timeoutMs: this.spawnTimeoutMs, getBootMemory: this.options.getBootMemory,
      bind: (sessionId, roleId, model, extra) => this.store.bind(sessionId, roleId, model, extra), save: () => this.save(),
    };
  }

  private persist(result: EnsureResult): void {
    const error = this.save();
    if (error) this.addFailure(result, this.failure(this.coordinatorRoleId, "state", error));
  }

  private save(): string | undefined {
    try { this.store.save(); return undefined; } catch (error) { return `持久化会话状态失败 ${this.store.path}：${messageOf(error)}`; }
  }

  private announceSpawn(record: SessionRecord, source: string): void {
    const data = {
      sessionId: record.sessionId, roleId: record.roleId, driverId: record.driverId, source, model: record.model,
      ...(record.slotId ? { slotId: record.slotId } : {}), ...(record.activeTicketId ? { activeTicketId: record.activeTicketId } : {}),
    };
    this.record("session.bound", data, `已绑定会话 ${record.sessionId} 到 ${record.roleId}`);
    this.record("session.spawned", data, `已通过 ${record.driverId ?? "unknown"} 拉起 ${record.roleId}`);
  }

  private failure(roleId: string, phase: SessionFailure["phase"], message: string, driverId?: string, sessionId?: string): SessionFailure {
    return { roleId, phase, message, ...(driverId ? { driverId } : {}), ...(sessionId ? { sessionId } : {}) };
  }

  private addFailure(result: EnsureResult, failure: SessionFailure, log = true): void {
    result.failed.push(failure);
    if (log) this.recordFailure(failure);
  }

  private recordFailure(failure: SessionFailure): void {
    this.record("session.failed", { ...failure }, `角色 ${failure.roleId} 会话失败（${failure.phase}）：${failure.message}`);
    void wakeCoordinatorOnSessionFailure(failure, this.wakeContext());
  }
  private record(event: "session.bound" | "session.spawned" | "session.failed", data: Record<string, unknown>, summary: string): void {
    const payload = { event, at: new Date().toISOString(), ...data };
    try { this.options.timeline.append({ kind: "system", topic: event, actor: "session-orchestrator", summary, data: payload }); } catch { /* isolated */ }
    try { this.options.emit?.(event, payload); } catch { /* isolated */ }
  }
}
