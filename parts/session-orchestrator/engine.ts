/** Idempotent event-driven session orchestration: coordinator binding, slot-pinned workers, lazy QA. */
import { isAbsolute, resolve } from "node:path";
import { resolveTicketsRoot } from "../../core/contracts.ts";
import { normalizeModel, SessionStateStore, toSessionRecord, type RoleModel } from "./state.ts";
import { notifyTickets, resolveDriverTarget, type SpawnContext } from "./spawn.ts";
import { wakeCoordinatorOnConflict, wakeCoordinatorOnHumanSync, wakeCoordinatorOnQuestionResolved, wakeCoordinatorOnReview, type WakeContext } from "./coordinator-wake.ts";
import { dispatchStartedTicket, handleFastTrackCompleted, pauseWorkerForOffPeak } from "./fast-track.ts";
import { createSessionRecorder, ensureHostCoordinatorBound, type SessionRecorder } from "./host-bind.ts";
import { executeSlotRecycle, SlotRecycleError, type RecycleContext, type RecycleInput, type RecycleResult } from "./slot-recycle.ts";
import { scanBacklogTickets } from "./tickets.ts";
import { checkWorkerUnsubmittedIdle, type TurnReceiptContext } from "./turn-receipt.ts";
import { readNumber, readString } from "./util.ts";
import { dispatchBacklogTicket, type DispatchContext } from "./worker-dispatch.ts";
import { completeReviewedTicket, handleTicketRework, releaseWorkerSlotForTicket, syncQaReviewTickets, type QaSyncState } from "./worker-lifecycle.ts";
import { DialogueRouter } from "./dialogue-router.ts";
import type { EnsureInput, EnsureResult, OffPeakGateHook, OrchestratorSnapshot, SessionOrchestratorOptions, SessionRecord, SyncResult } from "./types.ts";

const EMPTY_SYNC: SyncResult = { spawned: [], notified: [], failed: [] };
const DEFAULT_TURN_TIMEOUT_MS = 30 * 60_000;

export class SessionOrchestrator {
  private readonly options: SessionOrchestratorOptions;
  private readonly store: SessionStateStore;
  private readonly coordinatorRoleId: string;
  private readonly workerRoleId: string;
  private readonly spawnTimeoutMs: number;
  private readonly turnTimeoutMs: number;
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
  private readonly recorder: SessionRecorder;

  constructor(options: SessionOrchestratorOptions) {
    this.options = options;
    this.offpeakGate = options.offpeakGate;
    this.store = new SessionStateStore(options.workspaceDir);
    const config = options.config ?? {};
    this.coordinatorRoleId = readString(config, "coordinatorRoleId") ?? "coordinator";
    this.workerRoleId = readString(config, "workerRoleId") ?? "worker.dev";
    this.qaState = { qaRoleId: readString(config, "qaRoleId") ?? "qa.blackbox", notified: new Map<string, string>(), lastQaFailure: "" };
    this.spawnTimeoutMs = readNumber(config, "spawnTimeoutMs", 15_000);
    const rawTurnTimeout = config.turnTimeoutMs;
    this.turnTimeoutMs =
      typeof rawTurnTimeout === "number" && Number.isFinite(rawTurnTimeout) && rawTurnTimeout >= 0
        ? rawTurnTimeout
        : typeof config.spawnTimeoutMs === "number" && Number.isFinite(config.spawnTimeoutMs) && config.spawnTimeoutMs > 0 && config.spawnTimeoutMs < 5_000
          ? config.spawnTimeoutMs
          : DEFAULT_TURN_TIMEOUT_MS;
    this.maxConcurrentWorkers = Math.min(12, Math.max(1, Math.floor(readNumber(config, "maxConcurrentWorkers", 4))));
    const configuredTickets = readString(config, "ticketsRoot");
    this.ticketsRoot = configuredTickets
      ? (isAbsolute(configuredTickets) ? configuredTickets : resolve(options.workspaceDir, configuredTickets))
      : resolveTicketsRoot(options.workspaceDir);
    this.cwd = readString(config, "cwd") ?? options.workspaceDir;
    this.hostModel = normalizeModel(config.hostModel) ?? normalizeModel(config.model) ?? normalizeModel(config.defaultModel);
    this.store.load();
    this.hostAttached = this.store.isHostAttached();
    if (options.signal?.aborted) this.disposed = true;
    this.recorder = createSessionRecorder({
      coordinatorRoleId: this.coordinatorRoleId,
      store: this.store,
      timeline: options.timeline,
      emit: options.emit,
      wakeContext: () => this.wakeContext(),
    });
    this.dialogue = new DialogueRouter({
      workspaceDir: options.workspaceDir, ticketsRoot: this.ticketsRoot, workerRoleId: this.workerRoleId,
      qaRoleId: this.qaState.qaRoleId, spawnTimeoutMs: this.spawnTimeoutMs, turnTimeoutMs: this.turnTimeoutMs, store: this.store, timeline: options.timeline,
      getRoles: options.getRoles, getRuntimes: () => options.getRuntimes?.() ?? [],
      spawnContext: () => this.spawnContext(), save: () => this.recorder.save(),
      announceSpawn: (record, source) => this.recorder.announceSpawn(record, source), emit: options.emit,
      getHostSessionTurnState: options.getHostSessionTurnState,
      onTurnSettled: async (info) => { await checkWorkerUnsubmittedIdle(info, this.turnReceiptContext()); },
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
      this.store.withLock(() =>
        ensureHostCoordinatorBound(input, {
          ...this.baseCtx(),
          disposed: this.disposed,
          hostAttached: this.hostAttached,
          hostModel: this.hostModel,
          setHostAttached: (v) => { this.hostAttached = v; },
          setHostModel: (m) => { this.hostModel = m; },
          recorder: this.recorder,
          syncLocked: () => this.syncLocked(),
        }),
      ),
    );
  }

  sync(): Promise<SyncResult> {
    return this.runLockedSync(() => this.syncLocked());
  }

  recycleSession(input: RecycleInput): Promise<RecycleResult> {
    if (this.disposed) return Promise.reject(new SlotRecycleError(400, "会话编排器已释放"));
    return this.serialized(() => this.store.withLock(() => executeSlotRecycle(input, this.recycleContext())));
  }

  handleRework(payload: unknown): Promise<SyncResult> {
    const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
    const ticketId = typeof rec?.ticketId === "string" ? rec.ticketId.trim() : "";
    if (!ticketId) return Promise.resolve({ ...EMPTY_SYNC });
    const reason = typeof rec?.reason === "string" ? rec.reason.trim() : "请按返工说明修改";
    return this.runLockedSync(async () => {
      const result: SyncResult = { spawned: [], notified: [], failed: [] };
      await handleTicketRework(ticketId, reason, this.dispatchContext(), result);
      return result;
    });
  }

  handleWorktreeMerged(payload: unknown): Promise<SyncResult> {
    const rawId = payload && typeof payload === "object" ? (payload as Record<string, unknown>).ticketId : undefined;
    const ticketId = typeof rawId === "string" ? rawId.trim() : "";
    if (!ticketId) return Promise.resolve({ ...EMPTY_SYNC });
    return this.runLockedSync(async () => {
      const result: SyncResult = { spawned: [], notified: [], failed: [] };
      await releaseWorkerSlotForTicket(ticketId, this.dispatchContext(), result);
      const drained = await this.syncLocked();
      result.spawned.push(...drained.spawned);
      result.notified.push(...drained.notified);
      result.failed.push(...drained.failed);
      if (drained.qaSessionId) result.qaSessionId = drained.qaSessionId;
      return result;
    });
  }

  handleQaReviewed(payload: unknown): Promise<SyncResult> {
    if (this.disposed || !this.hostAttached || !payload || typeof payload !== "object") {
      return Promise.resolve({ ...EMPTY_SYNC });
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
    return this.runLockedSync(async () => {
      const result: SyncResult = { spawned: [], notified: [], failed: [] };
      await dispatchStartedTicket(payload, this.dispatchContext(), result);
      return result;
    });
  }

  handleTicketCompleted(payload: unknown): Promise<SyncResult> {
    return this.runLockedSync(() =>
      handleFastTrackCompleted(payload, this.dispatchContext(), this.wakeContext(), () => this.syncLocked()),
    );
  }

  startWatching(): void { /* Event-driven; no polling interval. */ }
  stopWatching(): void { /* No-op. */ }
  dispose(): void { this.disposed = true; }
  setOffPeakGate(gate: OffPeakGateHook | undefined): void { this.offpeakGate = gate; }
  getHostModel(): RoleModel | undefined { return this.hostModel; }

  listActiveWorkers(): Array<{ sessionId: string; roleId: string; ticketId: string; model: RoleModel | null }> {
    return this.store.busyWorkers()
      .filter(({ binding }) => Boolean(binding.activeTicketId))
      .map(({ sessionId, binding }) => ({ sessionId, roleId: binding.roleId, ticketId: binding.activeTicketId!, model: binding.model }));
  }

  async steerWorkerSession(sessionId: string, roleId: string, message: string): Promise<void> {
    const target = resolveDriverTarget(roleId, { getRoles: this.options.getRoles, getRuntimes: () => this.options.getRuntimes?.() ?? [] });
    if ("failure" in target) return;
    await notifyTickets(target.driver, target.driverId, roleId, sessionId, [], this.turnTimeoutMs, "steer", "worker", message);
  }

  async pauseWorkerTicketForOffPeak(sessionId: string, roleId: string, ticketId: string): Promise<void> {
    await this.serialized(() => this.store.withLock(() =>
      pauseWorkerForOffPeak(sessionId, roleId, ticketId, this.dispatchContext(), (data, summary) => this.recorder.record("session.bound", data, summary)),
    ));
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private runLockedSync(work: () => Promise<SyncResult>): Promise<SyncResult> {
    if (this.disposed || !this.hostAttached) return Promise.resolve({ ...EMPTY_SYNC });
    return this.serialized(() => this.store.withLock(work));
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

  private baseCtx() {
    return {
      workspaceDir: this.options.workspaceDir, ticketsRoot: this.ticketsRoot, cwd: this.cwd,
      coordinatorRoleId: this.coordinatorRoleId, store: this.store, timeline: this.options.timeline,
      getRoles: this.options.getRoles, getRuntimes: () => this.options.getRuntimes?.() ?? [],
      wokenKeys: this.wokenKeys, emit: this.options.emit, save: () => this.recorder.save(),
    };
  }

  private dispatchContext(): DispatchContext {
    return {
      ...this.baseCtx(), workerRoleId: this.workerRoleId, maxConcurrentWorkers: this.maxConcurrentWorkers,
      spawnTimeoutMs: this.spawnTimeoutMs, turnTimeoutMs: this.turnTimeoutMs, getWorkerPrepHooks: () => this.options.getWorkerPrepHooks?.() ?? [],
      readHumanMessages: this.options.readHumanMessages, getHostSessionTurnState: this.options.getHostSessionTurnState,
      onWorkerTurnSettled: async (info) => { await checkWorkerUnsubmittedIdle(info, this.turnReceiptContext()); },
      spawnContext: () => this.spawnContext(), hostModel: () => this.hostModel, offpeakGate: this.offpeakGate,
      announceSpawn: (record, source) => this.recorder.announceSpawn(record, source),
      recordFailure: (failure) => this.recorder.recordFailure(failure),
    };
  }

  private wakeContext(): WakeContext { return this.baseCtx(); }

  private turnReceiptContext(): TurnReceiptContext {
    return {
      ...this.baseCtx(),
      wakeContext: () => this.wakeContext(),
      getHostSessionTurnState: this.options.getHostSessionTurnState,
      hasActiveTool: this.options.hasActiveTool,
    };
  }

  private recycleContext(): RecycleContext {
    return {
      ...this.baseCtx(),
      spawnContext: () => this.spawnContext(),
      announceSpawn: (record, source) => this.recorder.announceSpawn(record, source),
      resetDialogueForTicket: (ticketId) => this.dialogue.resetForTicket(ticketId),
    };
  }

  private spawnContext(): SpawnContext {
    return {
      getRoles: this.options.getRoles, getRuntimes: () => this.options.getRuntimes?.() ?? [],
      hostModel: () => this.hostModel, cwd: this.cwd, timeoutMs: this.spawnTimeoutMs, turnTimeoutMs: this.turnTimeoutMs, getBootMemory: this.options.getBootMemory,
      bind: (sessionId, roleId, model, extra) => this.store.bind(sessionId, roleId, model, extra), save: () => this.recorder.save(),
    };
  }
}
