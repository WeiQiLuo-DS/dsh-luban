/** Generic fast-track (`skipQa`) completion, `wb_ticket(start)` dispatch, and off-peak pause helpers. */
import { join, relative } from "node:path";
import { clipText, emitAndDeliverWake, type WakeContext } from "./coordinator-wake.ts";
import { locateTicketDir, moveTicketToBacklog, readTicketMetaRecord, updateTicketMeta } from "./tickets.ts";
import { resolveDriverTarget } from "./spawn.ts";
import { dispatchBacklogTicket, notifyCoordinator, recordErr, type DispatchContext } from "./worker-dispatch.ts";
import { releaseWorkerSlotForTicket } from "./worker-lifecycle.ts";
import type { ReviewTicket, SyncResult } from "./types.ts";

export async function pauseWorkerForOffPeak(
  sessionId: string,
  roleId: string,
  ticketId: string,
  dctx: DispatchContext,
  recordBound: (data: Record<string, unknown>, summary: string) => void,
): Promise<void> {
  const preCheck = locateTicketDir(dctx.ticketsRoot, ticketId);
  if (!preCheck || preCheck.column !== "in-progress") return;
  const target = resolveDriverTarget(roleId, { getRoles: dctx.getRoles, getRuntimes: dctx.getRuntimes });
  if (!("failure" in target)) await target.driver.stop(sessionId).catch(() => {});
  const postCheck = locateTicketDir(dctx.ticketsRoot, ticketId);
  if (!postCheck || postCheck.column !== "in-progress") return;
  if (!moveTicketToBacklog(dctx.ticketsRoot, dctx.workspaceDir, ticketId)) return;
  const binding = dctx.store.getSession(sessionId);
  if (binding) {
    const completed = [...(binding.completedTickets ?? [])];
    if (!completed.includes(ticketId)) completed.push(ticketId);
    dctx.store.updateSession(sessionId, {
      status: "idle",
      activeTicketId: undefined,
      completedTickets: completed,
      lastCompletedAt: new Date().toISOString(),
    });
    dctx.save();
  }
  updateTicketMeta(dctx.ticketsRoot, dctx.workspaceDir, ticketId, { reuseFrom: ticketId, offpeakPaused: true });
  recordBound({ sessionId, roleId, ticketId, offpeakPaused: true }, `峰时安全暂停 ${ticketId}，下个谷时将从原槽位热续跑`);
}

export async function wakeCoordinatorOnFastTrackDone(payload: unknown, ctx: WakeContext): Promise<boolean> {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload as Record<string, unknown>;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  if (!ticketId) return false;
  const dedupeKey = `ticket.completed:${ticketId}`;
  if (ctx.wokenKeys.has(dedupeKey)) return false;

  const title = typeof rec.title === "string" && rec.title.trim() ? clipText(rec.title, 80) : ticketId;
  const rawConclusion = typeof rec.conclusion === "string" ? rec.conclusion : "";
  const conclusion = rawConclusion.trim() ? clipText(rawConclusion, 520) : "已完成提纯结单（详情见 usage-guide.md）。";
  const usageGuidePath = typeof rec.usageGuidePath === "string" && rec.usageGuidePath.trim()
    ? rec.usageGuidePath.trim()
    : `.workbench/tickets/done/${ticketId}/usage-guide.md`;

  const body = [
    `[DSH 外骨骼工作台 · 免检快结归档 | ${ticketId}]`,
    `1. 事项：${title}（已直结归档 done，跳过 QA）`,
    `2. 提纯结论：${conclusion}`,
    `3. 归档凭证：${usageGuidePath}`,
  ].join("\n").slice(0, 900);

  const ok = await emitAndDeliverWake(ctx, "ticket.completed", "milestone", {
    ticketId,
    title,
    conclusion,
    usageGuidePath,
    skipQa: true,
    summary: body,
  }, "queue");
  if (ok) ctx.wokenKeys.add(dedupeKey);
  return ok;
}

export const wakeCoordinatorOnErrandDone = wakeCoordinatorOnFastTrackDone;

export async function handleFastTrackCompleted(
  payload: unknown,
  dctx: DispatchContext,
  wakeCtx: WakeContext,
  drainBacklog: () => Promise<SyncResult>,
): Promise<SyncResult> {
  const result: SyncResult = { spawned: [], notified: [], failed: [] };
  if (!payload || typeof payload !== "object") return result;
  const rec = payload as Record<string, unknown>;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  if (!ticketId) return result;
  await releaseWorkerSlotForTicket(ticketId, dctx, result);
  const drained = await drainBacklog();
  result.spawned.push(...drained.spawned);
  result.notified.push(...drained.notified);
  result.failed.push(...drained.failed);
  if (drained.qaSessionId) result.qaSessionId = drained.qaSessionId;
  await wakeCoordinatorOnFastTrackDone(payload, wakeCtx);
  return result;
}

export const handleErrandCompleted = handleFastTrackCompleted;

export async function dispatchStartedTicket(
  payload: unknown,
  dctx: DispatchContext,
  result: SyncResult,
): Promise<void> {
  if (!payload || typeof payload !== "object") return;
  const ticketId = typeof (payload as Record<string, unknown>).ticketId === "string"
    ? ((payload as Record<string, unknown>).ticketId as string).trim()
    : "";
  if (!ticketId) return;
  const located = locateTicketDir(dctx.ticketsRoot, ticketId);
  if (!located || located.column !== "in-progress") return;
  const meta = readTicketMetaRecord(located.dir);
  const hasOwner = Boolean(
    (typeof meta.slotId === "string" && meta.slotId.trim()) ||
    (typeof meta.workerSessionId === "string" && meta.workerSessionId.trim()) ||
    dctx.store.findActiveWorkerForTicket(ticketId),
  );
  if (hasOwner) return;

  // Move briefly back to backlog so standard dispatch handles off-peak, concurrency, reuseFrom & atomic rollback.
  if (!moveTicketToBacklog(dctx.ticketsRoot, dctx.workspaceDir, ticketId)) {
    recordErr(dctx, result, { roleId: dctx.workerRoleId, phase: "bind", message: `无法为启动工单 ${ticketId} 接管调度`, ticketId });
    notifyCoordinator(dctx, ticketId, `工单 ${ticketId} 启动但无法纳入调度队列`);
    return;
  }
  const roleId = typeof meta.roleId === "string" && meta.roleId.trim() ? meta.roleId.trim() : dctx.workerRoleId;
  const reuseFrom = typeof meta.reuseFrom === "string" && meta.reuseFrom.trim() ? meta.reuseFrom.trim() : undefined;
  const ticket: ReviewTicket = {
    ticketId,
    ticketPath: relative(dctx.workspaceDir, join(dctx.ticketsRoot, "backlog", ticketId, "ticket.md")).replaceAll("\\", "/"),
    usageGuidePath: "",
    roleId,
    ...(typeof meta.title === "string" ? { title: meta.title } : {}),
    ...(reuseFrom ? { reuseFrom } : {}),
    ...(meta.urgent === true ? { urgent: true } : {}),
    ...(meta.skipQa === true ? { skipQa: true } : {}),
    ...(typeof meta.tier === "string" ? { tier: meta.tier } : {}),
    stamp: `started:${Date.now()}`,
  };
  await dispatchBacklogTicket(ticket, dctx, result);
  if (result.deferredOffpeak?.includes(ticketId) || result.queued?.includes(ticketId)) {
    updateTicketMeta(dctx.ticketsRoot, dctx.workspaceDir, ticketId, { held: false });
  }
}
