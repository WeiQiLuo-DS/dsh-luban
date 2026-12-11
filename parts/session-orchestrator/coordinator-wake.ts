/** Auto-wake coordinator with compact 3-part summaries on QA review, merge conflict, or human arbitration. */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentRuntimeDriver, RoleProvider } from "../../core/contracts.ts";
import { resolveDriverTarget } from "./spawn.ts";
import type { SessionStateStore } from "./state.ts";
import { readTicketMetaRecord } from "./tickets.ts";
import type { SessionFailure } from "./types.ts";

const SAFE_TICKET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type WakeUrgency = "info" | "milestone" | "attention";

export interface WakeContext {
  ticketsRoot: string;
  coordinatorRoleId: string;
  store: SessionStateStore;
  getRoles: () => RoleProvider[];
  getRuntimes: () => AgentRuntimeDriver[];
  wokenKeys: Set<string>;
  emit?: (event: string, payload: unknown) => void;
}

export function clipText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
const clip = clipText;

function countBoardColumns(ticketsRoot: string): {
  backlog: number; held: number; waiting: number; inProgress: number; inReview: number; done: number;
} {
  const listIds = (col: string): string[] => {
    const dir = join(ticketsRoot, col);
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir).filter((n) => SAFE_TICKET.test(n) && statSync(join(dir, n)).isDirectory());
    } catch { return []; }
  };
  const doneIds = listIds("done");
  const doneSet = new Set(doneIds);
  const backlogIds = listIds("backlog");
  let held = 0;
  let waiting = 0;
  for (const id of backlogIds) {
    const meta = readTicketMetaRecord(join(ticketsRoot, "backlog", id));
    if (meta.held === true) { held += 1; continue; }
    const deps = Array.isArray(meta.dependsOn) ? meta.dependsOn : [];
    if (deps.some((d) => typeof d === "string" && !doneSet.has(d))) waiting += 1;
  }
  return {
    backlog: backlogIds.length,
    held,
    waiting,
    inProgress: listIds("in-progress").length,
    inReview: listIds("in-review").length,
    done: doneIds.length,
  };
}

export async function emitAndDeliverWake(
  ctx: WakeContext,
  kind:
    | "qa.reviewed"
    | "worktree.conflict"
    | "question.resolved"
    | "human.feedback"
    | "ticket.completed"
    | "session.failed"
    | "worker.stalled",
  urgency: WakeUrgency,
  fields: Record<string, unknown> & { summary: string },
  mode: "queue" | "steer",
): Promise<boolean> {
  const sessionId = ctx.store.getHostSessionId();
  if (!sessionId) return false;
  try {
    ctx.emit?.("coordinator.wake", {
      event: "coordinator.wake",
      kind,
      urgency,
      sessionId,
      at: new Date().toISOString(),
      ...fields,
    });
  } catch { /* isolated */ }
  if (sessionId.startsWith("external:")) return true;
  const target = resolveDriverTarget(ctx.coordinatorRoleId, { getRoles: ctx.getRoles, getRuntimes: ctx.getRuntimes });
  if ("failure" in target) return false;
  try {
    const res = await target.driver.send(sessionId, fields.summary, mode);
    if (res?.accepted !== false) return true;
  } catch {
    if (mode !== "steer") return false;
  }
  if (mode !== "steer") return false;
  try {
    const res = await target.driver.send(sessionId, fields.summary, "queue");
    return res?.accepted !== false;
  } catch {
    return false;
  }
}

export async function wakeCoordinatorOnReview(payload: unknown, ctx: WakeContext): Promise<boolean> {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload as Record<string, unknown>;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  const verdict = typeof rec.verdict === "string" ? rec.verdict.trim() : "";
  if (!ticketId || !verdict) return false;
  const evObj = rec.event && typeof rec.event === "object" ? (rec.event as Record<string, unknown>) : undefined;
  const eventId = typeof rec.id === "string" ? rec.id : typeof evObj?.id === "string" ? evObj.id : "";
  const dedupeKey = `${ticketId}:${verdict}:${eventId}`;
  if (ctx.wokenKeys.has(dedupeKey)) return false;

  const sessionId = ctx.store.getHostSessionId();
  if (!sessionId) return false;

  const moved = rec.moved === true;
  const colDir = moved ? "done" : "in-review";
  const meta = readTicketMetaRecord(join(ctx.ticketsRoot, colDir, ticketId));
  const reworkCount = typeof meta.reworkCount === "number" ? meta.reworkCount : 0;
  const reviewPath = typeof rec.reviewPath === "string" && rec.reviewPath.trim()
    ? rec.reviewPath.trim()
    : `.workbench/tickets/${colDir}/${ticketId}/review.md`;
  const report = typeof rec.report === "string" ? clip(rec.report, 240) : "见验收报告文件";
  const bpCheck = typeof rec.blueprintCheck === "string" && rec.blueprintCheck.trim()
    ? clip(rec.blueprintCheck, 200)
    : "（未附专项蓝图滑坡说明）";
  const c = countBoardColumns(ctx.ticketsRoot);
  const allDone = c.backlog === 0 && c.inProgress === 0 && c.inReview === 0 && c.done > 0;
  const urgency: WakeUrgency = verdict === "pass" && moved ? (allDone ? "milestone" : "info") : "attention";

  const verdictLine = verdict === "pass" && moved
    ? `${ticketId} → pass（已合入主分支并移入 done）`
    : verdict === "pass"
      ? `${ticketId} → pass（暂留 in-review）`
      : `${ticketId} → ${verdict}（${reworkCount > 0 ? `已返工 ${reworkCount} 次，` : ""}留在 in-review）`;

  const body = [
    `[DSH 外骨骼工作台 · QA 验收回执]`,
    `1. 验收结论：${verdictLine}`,
    `2. 体验与问题摘要：${report}（详文：${reviewPath}）`,
    `3. 蓝图核查与看板进展：${bpCheck}｜看板：待派 ${c.backlog}（待开闸 ${c.held}/等依赖 ${c.waiting}）· 施工 ${c.inProgress} · 待验 ${c.inReview} · 完成 ${c.done}`,
    `请决定继续推进下一模块、调 wb_ticket(rework) 返工，或遇需人类拍板的歧义调 wb_ticket(defer) 攒入待裁决清单。`,
  ].join("\n").slice(0, 900);

  const ok = await emitAndDeliverWake(ctx, "qa.reviewed", urgency, { ticketId, verdict, moved, allDone, reviewPath, boardCounts: c, summary: body }, "queue");
  if (ok) ctx.wokenKeys.add(dedupeKey);
  return ok;
}

export async function wakeCoordinatorOnConflict(payload: unknown, ctx: WakeContext): Promise<boolean> {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload as Record<string, unknown>;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  if (!ticketId) return false;
  const detail = typeof rec.detail === "string" && rec.detail.trim() ? clip(rec.detail, 320) : "主分支自动合入冲突，工单仍停留在 in-review。";
  const msg = [
    `[DSH 外骨骼工作台 · 合并冲突阻断]`,
    `1. 阻断工单：${ticketId}（QA 已判 pass，但安全合入主分支发生冲突）`,
    `2. 冲突详情：${detail}`,
    `3. 建议动作：请调 wb_ticket(rework) 让原执行代理处理冲突，或调 wb_ticket(defer) 交由人类裁决。`,
  ].join("\n").slice(0, 900);
  return emitAndDeliverWake(ctx, "worktree.conflict", "attention", { ticketId, detail, summary: msg }, "queue");
}

export async function wakeCoordinatorOnQuestionResolved(payload: unknown, ctx: WakeContext): Promise<boolean> {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload as Record<string, unknown>;
  const qid = typeof rec.questionId === "string" ? rec.questionId.trim() : "";
  const answer = typeof rec.answer === "string" ? rec.answer.trim() : "";
  if (!qid || !answer) return false;
  const question = typeof rec.question === "string" ? clip(rec.question, 160) : "";
  const ticketId = typeof rec.ticketId === "string" && rec.ticketId.trim() ? rec.ticketId.trim() : "";
  const msg = [
    `[DSH 外骨骼工作台 · 人类裁决已下达 | ${qid}]`,
    ...(question ? [`问题：${question}`] : []),
    `裁决：${clip(answer, 320)}`,
    ...(ticketId ? [`关联工单：${ticketId}`] : []),
    `请立即按此人类裁决继续推进（派单、开闸、返工或调整蓝图）。`,
  ].join("\n").slice(0, 900);
  return emitAndDeliverWake(ctx, "question.resolved", "attention", { questionId: qid, answer, ...(ticketId ? { ticketId } : {}), summary: msg }, "steer");
}

export async function wakeCoordinatorOnHumanSync(payload: unknown, ctx: WakeContext): Promise<boolean> {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload as Record<string, unknown>;
  const summary = (typeof rec.summary === "string" ? rec.summary : typeof rec.message === "string" ? rec.message : "").trim();
  if (!summary) return false;
  const actorRaw = typeof rec.actor === "string" ? rec.actor.trim() : "";
  const actor = actorRaw.toLowerCase();
  if (actor !== "user" && actor !== "human" && actor !== "ui") return false;
  const sessionId = ctx.store.getHostSessionId();
  if (!sessionId || actor === sessionId.toLowerCase()) return false;
  const to = typeof rec.to === "string" ? rec.to.trim().replace(/^@+/, "").toLowerCase() : "";
  if (to !== "coordinator" && to !== sessionId.toLowerCase()) return false;
  const topic = typeof rec.topic === "string" && rec.topic.trim() ? rec.topic.trim() : "feedback";
  if (topic === "dialogue.chat") return false;
  const key = `sync:${typeof rec.id === "string" ? rec.id : typeof rec.seq === "number" ? rec.seq : topic}:${clip(summary, 40)}`;
  if (ctx.wokenKeys.has(key)) return false;
  const msg = `[DSH 外骨骼工作台 · 人类反馈 | ${topic}]\n${clip(summary, 500)}`;
  const ok = await emitAndDeliverWake(ctx, "human.feedback", "attention", {
    topic,
    actor: actorRaw || "user",
    ...(typeof rec.seq === "number" ? { seq: rec.seq } : {}),
    rawSummary: summary,
    summary: msg,
  }, "queue");
  if (ok) ctx.wokenKeys.add(key);
  return ok;
}

/**
 * A worker/QA session failure must never stay silent: emit an attention-level wake and
 * queue-wake the coordinator LLM (with a self-recursion guard when coordinator itself fails).
 */
export async function wakeCoordinatorOnSessionFailure(failure: SessionFailure, ctx: WakeContext): Promise<boolean> {
  const sessionId = ctx.store.getHostSessionId();
  if (!sessionId) return false;
  const ticketId = typeof failure.ticketId === "string" ? failure.ticketId.trim() : "";
  const summary = clip(
    `[DSH 外骨骼工作台 · 会话失败] ${failure.roleId} 在 ${failure.phase} 阶段失败${ticketId ? `（工单 ${ticketId}）` : ""}：${failure.message}`,
    900,
  );
  const key = `session.failed:${failure.roleId}:${failure.phase}:${ticketId}:${clip(failure.message, 80)}`;
  if (ctx.wokenKeys.has(key)) return false;
  ctx.wokenKeys.add(key);

  const fields = {
    ...(ticketId ? { ticketId } : {}),
    roleId: failure.roleId,
    phase: failure.phase,
    ...(failure.driverId ? { driverId: failure.driverId } : {}),
    ...(failure.sessionId ? { failedSessionId: failure.sessionId } : {}),
    summary,
  };

  if (failure.roleId === ctx.coordinatorRoleId) {
    try {
      ctx.emit?.("coordinator.wake", {
        event: "coordinator.wake",
        kind: "session.failed",
        urgency: "attention",
        sessionId,
        at: new Date().toISOString(),
        ...fields,
      });
      return true;
    } catch {
      return false;
    }
  }

  return emitAndDeliverWake(ctx, "session.failed", "attention", fields, "queue");
}
