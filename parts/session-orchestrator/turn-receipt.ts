/** Deterministic turn-end unsubmitted-idle receipt for silent worker stalls. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWorkbenchDir, type TimelineReaderWriter } from "../../core/contracts.ts";
import { emitAndDeliverWake, type WakeContext } from "./coordinator-wake.ts";
import type { SessionStateStore } from "./state.ts";
import { locateTicketDir, readTicketMetaRecord } from "./tickets.ts";

export interface TurnReceiptInput {
  sessionId: string;
  ticketId?: string;
  turnStamp?: string;
  inFlightSends?: number;
}

export interface TurnReceiptContext {
  workspaceDir: string;
  ticketsRoot: string;
  coordinatorRoleId: string;
  store: SessionStateStore;
  timeline: TimelineReaderWriter;
  wokenKeys: Set<string>;
  save: () => string | undefined;
  wakeContext: () => WakeContext;
  emit?: (event: string, payload: unknown) => void;
  getHostSessionTurnState?: (sessionId: string) => "running" | "idle" | "unknown";
  hasActiveTool?: (sessionId: string) => boolean;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function hasOpenQuestionForTicket(workspaceDir: string, timeline: TimelineReaderWriter, ticketId: string): boolean {
  const closedIds = new Set<string>();
  const events = timeline.readAll();
  for (const ev of events) {
    if (ev.kind !== "decision") continue;
    if (ev.supersedes) closedIds.add(ev.supersedes);
    const qid = str(asRecord(ev.data).questionId);
    if (qid) closedIds.add(qid);
  }
  for (const ev of events) {
    if (ev.kind !== "question") continue;
    const data = asRecord(ev.data);
    if (str(data.ticketId) !== ticketId) continue;
    const qid = str(data.questionId) || ev.id;
    if (!closedIds.has(ev.id) && !closedIds.has(qid)) return true;
  }
  const qPath = join(resolveWorkbenchDir(workspaceDir), "questions.json");
  if (existsSync(qPath)) {
    try {
      const raw = JSON.parse(readFileSync(qPath, "utf8").replace(/^\uFEFF/, "")) as unknown;
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const rec = asRecord(item);
          if (str(rec.ticketId) !== ticketId) continue;
          const qid = str(rec.questionId);
          const eid = str(rec.eventId);
          if ((!qid || !closedIds.has(qid)) && (!eid || !closedIds.has(eid))) return true;
        }
      }
    } catch { /* ignore corrupt mirror */ }
  }
  return false;
}

/**
 * Verify all 4 deterministic facts after a worker turn settles without `wb_submit`:
 * 1) No active tool / inFlightSends, and host turnState !== "running";
 * 2) Ticket still resides in `in-progress`;
 * 3) No open arbitration question exists for that ticket;
 * 4) Ticket is not paused for off-peak.
 * Emits at most once per `(sessionId, ticketId, turnStamp)`.
 */
export async function checkWorkerUnsubmittedIdle(
  input: TurnReceiptInput,
  ctx: TurnReceiptContext,
): Promise<boolean> {
  const sessionId = str(input.sessionId);
  if (!sessionId) return false;
  const binding = ctx.store.getSession(sessionId);
  if (!binding) return false;
  if (binding.roleId === ctx.coordinatorRoleId || binding.roleId.startsWith("qa")) return false;

  if ((input.inFlightSends ?? 0) > 0) return false;
  if (ctx.hasActiveTool?.(sessionId)) return false;
  if (ctx.getHostSessionTurnState?.(sessionId) === "running") return false;

  const ticketId = str(input.ticketId) || str(binding.activeTicketId);
  if (!ticketId) return false;

  const located = locateTicketDir(ctx.ticketsRoot, ticketId);
  if (!located || located.column !== "in-progress") return false;

  if (hasOpenQuestionForTicket(ctx.workspaceDir, ctx.timeline, ticketId)) return false;

  const meta = readTicketMetaRecord(located.dir);
  if (meta.offpeakPaused === true) return false;

  const turnStamp = str(input.turnStamp) || binding.boundAt || "turn-0";
  const dedupeKey = `worker.unsubmitted_idle:${sessionId}:${ticketId}:${turnStamp}`;
  if (ctx.wokenKeys.has(dedupeKey)) return false;
  ctx.wokenKeys.add(dedupeKey);

  ctx.store.updateSession(sessionId, { status: "idle" });
  ctx.save();

  const at = new Date().toISOString();
  const data = { event: "worker.unsubmitted_idle", sessionId, roleId: binding.roleId, ticketId, at };
  try {
    ctx.timeline.append({
      kind: "system",
      topic: "worker.unsubmitted_idle",
      actor: "session-orchestrator",
      summary: `执行代理 ${binding.roleId}（${sessionId}）在工单 ${ticketId} 回合结束但未调用 wb_submit 交卷，也未发起待裁决提问`,
      data,
    });
  } catch { /* isolated */ }

  try {
    ctx.emit?.("session.turn", { sessionId, roleId: binding.roleId, ticketId, turnState: "idle", at });
  } catch { /* isolated */ }

  const summary = [
    `[DSH 外骨骼工作台 · 执行代理回合静默停滞 | ${ticketId}]`,
    `1. 现场：${binding.roleId}（会话 ${sessionId}）本轮已停止输出，但工单 ${ticketId} 仍在 in-progress 且未调用 wb_submit 交卷，也未提出待裁决问题。`,
    `2. 建议动作：可通过 dialogue/wb_sync 追问或纠偏该执行代理，或调用 wb_orchestrator(action="recycle", ticketId="${ticketId}") 保留工作树与未提交改动并换新会话续跑。`,
  ].join("\n").slice(0, 900);

  await emitAndDeliverWake(
    ctx.wakeContext(),
    "worker.stalled",
    "attention",
    {
      ticketId,
      failedSessionId: sessionId,
      workerSessionId: sessionId,
      roleId: binding.roleId,
      summary,
    },
    "queue",
  );
  return true;
}
