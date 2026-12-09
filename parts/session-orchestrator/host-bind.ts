/** Coordinator host-session binding and event/persistence helpers extracted from engine.ts. */
import type { TimelineReaderWriter } from "../../core/contracts.ts";
import { wakeCoordinatorOnSessionFailure, type WakeContext } from "./coordinator-wake.ts";
import { normalizeModel, SessionStateStore, toSessionRecord, type RoleModel } from "./state.ts";
import { buildDiskRecoveryContext } from "./tickets.ts";
import type { EnsureInput, EnsureResult, SessionFailure, SessionRecord, SyncResult } from "./types.ts";
import { messageOf } from "./util.ts";

export interface RecorderContext {
  coordinatorRoleId: string;
  store: SessionStateStore;
  timeline: TimelineReaderWriter;
  emit?: (event: string, payload: unknown) => void;
  wakeContext: () => WakeContext;
}

export interface SessionRecorder {
  save: () => string | undefined;
  persist: (result: EnsureResult) => void;
  failure: (roleId: string, phase: SessionFailure["phase"], message: string, driverId?: string, sessionId?: string) => SessionFailure;
  addFailure: (result: EnsureResult, failure: SessionFailure, log?: boolean) => void;
  recordFailure: (failure: SessionFailure) => void;
  record: (event: "session.bound" | "session.spawned" | "session.failed", data: Record<string, unknown>, summary: string) => void;
  announceSpawn: (record: SessionRecord, source: string) => void;
}

export function createSessionRecorder(ctx: RecorderContext): SessionRecorder {
  const save = (): string | undefined => {
    try {
      ctx.store.save();
      return undefined;
    } catch (error) {
      return `持久化会话状态失败 ${ctx.store.path}：${messageOf(error)}`;
    }
  };
  const failure = (
    roleId: string,
    phase: SessionFailure["phase"],
    message: string,
    driverId?: string,
    sessionId?: string,
  ): SessionFailure => ({
    roleId,
    phase,
    message,
    ...(driverId ? { driverId } : {}),
    ...(sessionId ? { sessionId } : {}),
  });
  const record = (
    event: "session.bound" | "session.spawned" | "session.failed",
    data: Record<string, unknown>,
    summary: string,
  ): void => {
    const payload = { event, at: new Date().toISOString(), ...data };
    try { ctx.timeline.append({ kind: "system", topic: event, actor: "session-orchestrator", summary, data: payload }); } catch { /* isolated */ }
    try { ctx.emit?.(event, payload); } catch { /* isolated */ }
  };
  const recordFailure = (fail: SessionFailure): void => {
    record("session.failed", { ...fail }, `角色 ${fail.roleId} 会话失败（${fail.phase}）：${fail.message}`);
    void wakeCoordinatorOnSessionFailure(fail, ctx.wakeContext());
  };
  const addFailure = (result: EnsureResult, fail: SessionFailure, log = true): void => {
    result.failed.push(fail);
    if (log) recordFailure(fail);
  };
  const persist = (result: EnsureResult): void => {
    const error = save();
    if (error) addFailure(result, failure(ctx.coordinatorRoleId, "state", error));
  };
  const announceSpawn = (rec: SessionRecord, source: string): void => {
    const data = {
      sessionId: rec.sessionId,
      roleId: rec.roleId,
      driverId: rec.driverId,
      source,
      model: rec.model,
      ...(rec.slotId ? { slotId: rec.slotId } : {}),
      ...(rec.activeTicketId ? { activeTicketId: rec.activeTicketId } : {}),
    };
    record("session.bound", data, `已绑定会话 ${rec.sessionId} 到 ${rec.roleId}`);
    record("session.spawned", data, `已通过 ${rec.driverId ?? "unknown"} 拉起 ${rec.roleId}`);
  };
  return { save, persist, failure, addFailure, recordFailure, record, announceSpawn };
}

export interface HostBindContext {
  workspaceDir: string;
  ticketsRoot: string;
  coordinatorRoleId: string;
  store: SessionStateStore;
  timeline: TimelineReaderWriter;
  disposed: boolean;
  hostAttached: boolean;
  hostModel: RoleModel | undefined;
  setHostAttached: (attached: boolean) => void;
  setHostModel: (model: RoleModel) => void;
  recorder: SessionRecorder;
  syncLocked: () => Promise<SyncResult>;
}

export async function ensureHostCoordinatorBound(input: EnsureInput, ctx: HostBindContext): Promise<EnsureResult> {
  const { recorder } = ctx;
  const result: EnsureResult = {
    ok: true,
    degraded: false,
    hostAttached: ctx.hostAttached,
    bound: [],
    spawned: [],
    reused: [],
    failed: [],
  };
  if (ctx.disposed) {
    result.degraded = true;
    result.ok = false;
    return result;
  }
  const model = normalizeModel(input.model);
  if (model) ctx.setHostModel(model);
  const effectiveModel = model ?? ctx.hostModel;
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (sessionId) {
    ctx.setHostAttached(true);
    ctx.store.setHostSession(sessionId);
    const existing = ctx.store.getSession(sessionId);
    if (existing) {
      if (existing.roleId === ctx.coordinatorRoleId) {
        ctx.store.backfillModel(sessionId, effectiveModel);
        recorder.persist(result);
        result.reused.push(toSessionRecord(existing, sessionId));
      } else {
        recorder.addFailure(
          result,
          recorder.failure(ctx.coordinatorRoleId, "bind", `宿主会话 "${sessionId}" 已绑定到角色 "${existing.roleId}"`, undefined, sessionId),
        );
      }
    } else {
      try {
        const { binding, created } = ctx.store.bind(sessionId, ctx.coordinatorRoleId, effectiveModel);
        if (created) {
          const recoverySummary = buildDiskRecoveryContext(ctx.workspaceDir, ctx.ticketsRoot, ctx.timeline);
          result.recoverySummary = recoverySummary;
          result.bound.push(toSessionRecord(binding, sessionId));
          recorder.persist(result);
          recorder.record(
            "session.bound",
            { sessionId, roleId: ctx.coordinatorRoleId, source: "host", model: binding.model, recoverySummary },
            `已绑定宿主会话 ${sessionId} 为主控（${recoverySummary}）`,
          );
        }
      } catch (error) {
        recorder.addFailure(result, recorder.failure(ctx.coordinatorRoleId, "bind", messageOf(error), undefined, sessionId));
      }
    }
  }
  result.hostAttached = ctx.store.isHostAttached();
  ctx.setHostAttached(result.hostAttached);
  if (!result.hostAttached) {
    result.degraded = true;
    result.ok = false;
    return result;
  }
  const sync = await ctx.syncLocked();
  result.spawned.push(...sync.spawned);
  for (const fail of sync.failed) recorder.addFailure(result, fail, false);
  result.ok = result.failed.length === 0;
  return result;
}
