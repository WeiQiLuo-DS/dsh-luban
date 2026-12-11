/** Turn completion tracker + inline / pull / push reply delivery for remote commands. */
import type { AgentRuntimeDriver, WorkbenchChassis } from "../../core/contracts.ts";
import { getLatestApprovalForSession, registerActiveMobileTurn } from "../../core/remote-approval.ts";
import { buildCommandResultFromOutcome, classifyRemoteFailure } from "./failure-classify.ts";
import { clipText } from "./formatter.ts";
import type { RemoteCommandResult, RemoteReplyRecord } from "./types.ts";

const MAX_REPLIES = 100;
const REPLY_TTL_MS = 30 * 60 * 1000;
const DEFAULT_SLICE_TIMEOUT_MS = 45_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 5 * 60 * 1000;

export const PENDING_REPLY_TEXT = "⏳ 电脑端正在为你深度思考，完成后会自动将完整回答送回手机对话…";
export const INPUT_REQUIRED_REPLY_TEXT = "⏸ 电脑端正在等待你的确认/审批，请在电脑窗口查看";

export interface TrackTurnParams {
  requestId: string;
  mobileSessionId: string;
  dshSessionId: string;
  sessionScope: "life" | "coordinator";
  waitMs: number;
  rt: AgentRuntimeDriver;
  chassis: WorkbenchChassis;
  prompt?: string;
  preferFallbackFlash?: boolean;
  skipMobileTools?: boolean;
  resumeAfterHandoff?: boolean;
  sendFn?: () => Promise<{ accepted?: boolean; ok?: boolean; reply?: string; error?: string }>;
}

export interface TrackTurnOutcome {
  ok: boolean;
  pending: boolean;
  reply?: string;
  record?: RemoteReplyRecord;
  noWaitSupport?: boolean;
  error?: string;
}

export class RemoteReplyTracker {
  private readonly entries = new Map<string, { record: RemoteReplyRecord; updatedAtMs: number }>();
  private readonly sliceTimeoutMs: number;
  private readonly totalTimeoutMs: number;

  constructor(opts: { sliceTimeoutMs?: number; totalTimeoutMs?: number } = {}) {
    this.sliceTimeoutMs = opts.sliceTimeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS;
    this.totalTimeoutMs = opts.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  }

  private prune(now = Date.now()): void {
    for (const [k, v] of this.entries) {
      if (now - v.updatedAtMs > REPLY_TTL_MS) this.entries.delete(k);
    }
    while (this.entries.size > MAX_REPLIES) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  private save(rec: RemoteReplyRecord): void {
    const now = Date.now();
    this.prune(now);
    this.entries.delete(rec.requestId);
    this.entries.set(rec.requestId, { record: { ...rec }, updatedAtMs: now });
    this.prune(now);
  }

  get(requestId: string): RemoteReplyRecord | undefined {
    const clean = requestId.trim();
    if (!clean) return undefined;
    this.prune();
    const hit = this.entries.get(clean);
    return hit ? { ...hit.record } : undefined;
  }

  updateProgress(
    requestId: string,
    patch: { progressText?: string; backgroundAppActive?: boolean; appName?: string },
  ): void {
    const clean = requestId.trim();
    if (!clean) return;
    const hit = this.entries.get(clean);
    if (!hit || hit.record.status !== "pending") return;
    this.save({
      ...hit.record,
      ...(patch.progressText !== undefined ? { progressText: patch.progressText } : {}),
      ...(patch.backgroundAppActive !== undefined ? { backgroundAppActive: patch.backgroundAppActive } : {}),
      ...(patch.appName !== undefined ? { appName: patch.appName } : {}),
    });
  }

  list(filter: { mobileSessionId?: string; since?: string } = {}): RemoteReplyRecord[] {
    this.prune();
    const mobFilter = typeof filter.mobileSessionId === "string" ? filter.mobileSessionId.trim() : "";
    const sinceMs = typeof filter.since === "string" && filter.since.trim() ? Date.parse(filter.since.trim()) : NaN;
    const out: RemoteReplyRecord[] = [];
    for (const { record } of this.entries.values()) {
      if (mobFilter && record.mobileSessionId !== mobFilter) continue;
      if (Number.isFinite(sinceMs)) {
        const ts = Date.parse(record.completedAt || record.createdAt);
        if (Number.isFinite(ts) && ts <= sinceMs) continue;
      }
      out.push({ ...record });
    }
    return out;
  }

  private finalize(chassis: WorkbenchChassis, rec: RemoteReplyRecord): RemoteReplyRecord {
    this.save(rec);
    try {
      chassis.timeline?.append({
        kind: "sync",
        topic: "remote.reply",
        actor: rec.sessionScope === "life" ? "life-brain" : "coordinator",
        to: `mobile:${rec.mobileSessionId}`,
        summary: clipText(rec.reply, 160),
        data: {
          requestId: rec.requestId,
          mobileSessionId: rec.mobileSessionId,
          dshSessionId: rec.dshSessionId,
          sessionScope: rec.sessionScope,
          status: rec.status,
        },
      });
    } catch { /* timeline optional in minimal mocks */ }
    try {
      chassis.emit("remote.reply", { ...rec });
    } catch { /* listener errors must not crash tracker */ }
    return rec;
  }

  async dispatchAndWait(params: TrackTurnParams): Promise<TrackTurnOutcome> {
    const { requestId, mobileSessionId, dshSessionId, sessionScope, waitMs, rt, chassis } = params;
    const createdAt = new Date().toISOString();

    let cursor = -1;
    if (typeof rt.getState === "function") {
      try {
        cursor = (await rt.getState(dshSessionId))?.cursor ?? -1;
      } catch {
        cursor = -1;
      }
    }

    const unregisterTurn = registerActiveMobileTurn({
      requestId,
      mobileSessionId,
      dshSessionId,
      preferFallbackFlash: params.preferFallbackFlash,
      skipMobileTools: params.skipMobileTools,
      resumeAfterHandoff: params.resumeAfterHandoff,
      startedAt: createdAt,
    });

    let sendRes: { accepted?: boolean; ok?: boolean; reply?: string; error?: string };
    try {
      sendRes = params.sendFn
        ? await params.sendFn()
        : await rt.send(dshSessionId, params.prompt ?? "", "queue");
    } catch (err) {
      unregisterTurn();
      return { ok: false, pending: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (sendRes?.accepted === false || sendRes?.ok === false) {
      unregisterTurn();
      return { ok: false, pending: false, error: sendRes.error || sendRes.reply || "会话暂忙，消息未被接收" };
    }

    const baseRecord: Omit<RemoteReplyRecord, "ok" | "status" | "reply"> = {
      requestId,
      mobileSessionId,
      dshSessionId,
      sessionScope,
      createdAt,
    };

    if (typeof rt.waitForReply !== "function") {
      unregisterTurn();
      const immediate = typeof sendRes?.reply === "string" ? sendRes.reply.trim() : "";
      if (immediate) {
        const rec = this.finalize(chassis, {
          ...baseRecord,
          ok: true,
          status: "done",
          reply: immediate,
          completedAt: new Date().toISOString(),
        });
        return { ok: true, pending: false, record: rec };
      }
      return { ok: true, pending: false, noWaitSupport: true };
    }

    this.save({ ...baseRecord, ok: true, status: "pending", reply: PENDING_REPLY_TEXT });

    const signal = chassis.signal ?? new AbortController().signal;
    const completionPromise = (async (): Promise<RemoteReplyRecord | undefined> => {
      const deadline = Date.now() + this.totalTimeoutMs;
      const latestProgress = () => {
        const cur = this.entries.get(requestId)?.record;
        return {
          ...(cur?.progressText ? { progressText: cur.progressText } : {}),
          ...(cur?.backgroundAppActive !== undefined ? { backgroundAppActive: cur.backgroundAppActive } : {}),
          ...(cur?.appName ? { appName: cur.appName } : {}),
        };
      };
      const failClassified = (info: ReturnType<typeof classifyRemoteFailure>) =>
        this.finalize(chassis, {
          ...baseRecord,
          ...latestProgress(),
          ok: false,
          status: "error",
          reply: info.humanReason,
          failureKind: info.failureKind,
          stepReached: info.stepReached,
          humanReason: info.humanReason,
          ...(info.handoffPackage ? { handoffPackage: info.handoffPackage } : {}),
          ...(info.approvalId ? { approvalId: info.approvalId } : {}),
          completedAt: new Date().toISOString(),
        });

      try {
        let emptyIdleGraceUsed = false;
        while (!signal.aborted) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return failClassified({ failureKind: "tool_timeout", stepReached: "wait", humanReason: "电脑端思考超时（超过 5 分钟未收到回复），请在电脑窗口查看。" });
          }
          const prevCursor = cursor;
          const sliceMs = Math.min(this.sliceTimeoutMs, remaining);
          const waited = await rt.waitForReply!(dshSessionId, {
            afterSeq: cursor,
            timeoutMs: sliceMs,
            maxMessages: 50,
            signal,
          });
          if (signal.aborted) return undefined;
          if (typeof waited.cursor === "number" && waited.cursor > cursor) {
            cursor = waited.cursor;
          }
          if (waited.reason === "idle") {
            const text = typeof waited.reply === "string" ? waited.reply.trim() : "";
            if (waited.lastToolError || waited.interrupted) {
              return failClassified(classifyRemoteFailure({
                reason: waited.reason,
                lastToolError: waited.lastToolError,
                interrupted: waited.interrupted,
                reply: text,
                stepSummaries: waited.stepSummaries,
                dshSessionId,
                pendingInput: waited.pendingInput,
              }));
            }
            if (text) {
              return this.finalize(chassis, {
                ...baseRecord,
                ...latestProgress(),
                ok: true,
                status: "done",
                reply: text,
                ...(waited.model ? { model: waited.model } : {}),
                ...(waited.provider ? { provider: waited.provider } : {}),
                completedAt: new Date().toISOString(),
              });
            }
            const st = typeof rt.getState === "function" ? await rt.getState(dshSessionId).catch(() => null) : null;
            if (st?.running) continue;
            if (!emptyIdleGraceUsed && ((typeof st?.cursor === "number" && st.cursor > cursor) || typeof waited.cursor !== "number" || waited.cursor <= prevCursor)) {
              emptyIdleGraceUsed = true;
              continue;
            }
            return failClassified(classifyRemoteFailure({ reason: waited.reason, dshSessionId, stepSummaries: waited.stepSummaries }));
          }
          if (waited.reason === "input-required") {
            const pendingApr = getLatestApprovalForSession(dshSessionId);
            return this.finalize(chassis, {
              ...baseRecord,
              ...latestProgress(),
              ok: true,
              status: "input_required",
              reply: INPUT_REQUIRED_REPLY_TEXT,
              failureKind: "approval_required",
              humanReason: INPUT_REQUIRED_REPLY_TEXT,
              ...(pendingApr ? { approvalId: pendingApr.approvalId } : {}),
              completedAt: new Date().toISOString(),
            });
          }
          if (waited.reason === "timeout") continue;
          return failClassified(classifyRemoteFailure({
            reason: waited.reason,
            interrupted: waited.interrupted || waited.reason === "aborted" || waited.reason === "cancelled",
            lastToolError: waited.lastToolError,
            stepSummaries: waited.stepSummaries,
            dshSessionId,
          }));
        }
      } catch (err) {
        if (signal.aborted) return undefined;
        return failClassified(classifyRemoteFailure({
          reason: "error",
          lastToolError: err instanceof Error ? err.message : String(err),
          dshSessionId,
        }));
      } finally {
        unregisterTurn();
      }
      return undefined;
    })();
    void completionPromise.catch(() => undefined);

    if (waitMs <= 0) {
      return { ok: true, pending: true, reply: PENDING_REPLY_TEXT };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const raced = await Promise.race([
      completionPromise.then((rec) => ({ timedOut: false as const, rec })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), waitMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (raced.timedOut || !raced.rec) {
      return { ok: true, pending: true, reply: PENDING_REPLY_TEXT };
    }
    return {
      ok: raced.rec.status !== "error",
      pending: false,
      record: raced.rec,
    };
  }
}

export function toCommandResultFromOutcome(
  out: TrackTurnOutcome,
  opts: {
    requestId: string;
    sessionId: string;
    sessionScope: "life" | "coordinator";
    effectiveTier?: "l1_web" | "errand_no_qa" | "l3_main";
    fallbackReply?: string;
  },
): RemoteCommandResult {
  return buildCommandResultFromOutcome(out, { ...opts, pendingReplyText: PENDING_REPLY_TEXT });
}
