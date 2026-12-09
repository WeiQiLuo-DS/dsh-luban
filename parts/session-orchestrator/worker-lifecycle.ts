/** Worker rework remount, slot release + pendingQueue drain, and lazy QA review sync. */
import { existsSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { assembleDreamContext } from "./dream-context.ts";
import { BUILTIN_DRIVER_ID } from "./driver.ts";
import { prepareTicketWorkdir } from "./isolation.ts";
import { notifyTickets, resolveDriverTarget, spawnRoleSession } from "./spawn.ts";
import {
  buildDiskRecoveryContext,
  locateTicketDir,
  readTicketMetaRecord,
  reworkTicketMessage,
  scanBacklogTickets,
  scanReviewTickets,
  ticketMessage,
  updateTicketMeta,
} from "./tickets.ts";
import { messageOf } from "./util.ts";
import { dispatchBacklogTicket, notifyCoordinator, recordErr, type DispatchContext } from "./worker-dispatch.ts";
import type { SyncResult } from "./types.ts";

export async function handleTicketRework(
  ticketId: string,
  reason: string,
  ctx: DispatchContext,
  result: SyncResult,
): Promise<void> {
  const located = locateTicketDir(ctx.ticketsRoot, ticketId);
  if (!located) return;
  if (located.column === "done") {
    const msg = `工单 ${ticketId} 已完成并归档在 done/，禁止直接返工`;
    recordErr(ctx, result, { roleId: ctx.workerRoleId, phase: "bind", message: msg, ticketId });
    notifyCoordinator(ctx, ticketId, msg);
    return;
  }
  const meta = readTicketMetaRecord(located.dir);
  const worker = ctx.store.findWorkerByTicket(ticketId);
  if (!worker) return;
  if (worker.binding.status === "busy" && worker.binding.activeTicketId && worker.binding.activeTicketId !== ticketId) {
    const queue = [...(worker.binding.pendingQueue ?? [])];
    if (!queue.includes(ticketId)) {
      queue.push(ticketId);
      ctx.store.updateSession(worker.sessionId, { pendingQueue: queue });
      ctx.save();
    }
    (result.queued ??= []).push(ticketId);
    return;
  }

  rmSync(join(located.dir, "review.md"), { force: true });

  const roleId = worker.binding.roleId || ctx.workerRoleId;
  const target = resolveDriverTarget(roleId, { getRoles: ctx.getRoles, getRuntimes: ctx.getRuntimes });
  if ("failure" in target) {
    recordErr(ctx, result, { ...target.failure, ticketId });
    return;
  }

  let workDir = typeof meta.workDir === "string" && meta.workDir.trim() ? meta.workDir.trim() : worker.binding.slotDir;
  if (target.role.runtime.isolation !== "none" && worker.binding.slotDir && (!workDir || !existsSync(workDir))) {
    try {
      const prepared = await prepareTicketWorkdir(
        {
          ticketId,
          ticketPath: relative(ctx.workspaceDir, join(located.dir, "ticket.md")).replaceAll("\\", "/"),
          usageGuidePath: "",
          roleId,
          stamp: "rework",
        },
        target.role,
        ctx.workspaceDir,
        ctx.getWorkerPrepHooks(),
        worker.binding.slotDir,
      );
      workDir = prepared.workDir;
      updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticketId, {
        workDir: prepared.workDir,
        isolationDriver: prepared.driverId,
        slotId: worker.binding.slotId,
        ...(prepared.branch ? { branch: prepared.branch } : {}),
      });
    } catch (error) {
      const msg = messageOf(error);
      recordErr(ctx, result, { roleId, phase: "isolation", message: msg, ticketId });
      notifyCoordinator(ctx, ticketId, `工单 ${ticketId} 返工重挂载隔离工作区失败：${msg}`);
      return;
    }
  }

  const completed = (worker.binding.completedTickets ?? []).filter((id) => id !== ticketId);
  ctx.store.updateSession(worker.sessionId, {
    status: "busy",
    activeTicketId: ticketId,
    completedTickets: completed,
  });
  ctx.save();

  const failure = await notifyTickets(
    target.driver,
    target.driverId,
    roleId,
    worker.sessionId,
    [],
    ctx.turnTimeoutMs ?? ctx.spawnTimeoutMs,
    "steer",
    "worker",
    reworkTicketMessage(ticketId, reason, workDir),
  );
  if (failure) {
    ctx.store.updateSession(worker.sessionId, { status: "idle", activeTicketId: undefined });
    ctx.save();
    recordErr(ctx, result, { ...failure, ticketId });
    return;
  }
  result.notified.push(ticketId);
  if (ctx.onWorkerTurnSettled) {
    const hostTurn = ctx.getHostSessionTurnState?.(worker.sessionId) ?? "unknown";
    if (hostTurn === "idle" || (hostTurn === "unknown" && target.driverId !== BUILTIN_DRIVER_ID)) {
      await ctx.onWorkerTurnSettled({ sessionId: worker.sessionId, ticketId, turnStamp: `rework-${Date.now()}` });
    }
  }
}

export async function releaseWorkerSlotForTicket(
  ticketId: string,
  ctx: DispatchContext,
  result: SyncResult,
): Promise<void> {
  const worker = ctx.store.findActiveWorkerForTicket(ticketId);
  if (!worker) return;
  const completed = [...(worker.binding.completedTickets ?? [])];
  if (!completed.includes(ticketId)) completed.push(ticketId);
  const queue = [...(worker.binding.pendingQueue ?? [])];
  const nextTicketId = queue.shift();
  ctx.store.updateSession(worker.sessionId, {
    status: "idle",
    activeTicketId: undefined,
    completedTickets: completed,
    lastCompletedAt: new Date().toISOString(),
    pendingQueue: queue,
  });
  ctx.save();

  if (nextTicketId) {
    const nextTicket = scanBacklogTickets(ctx.ticketsRoot, ctx.workspaceDir).find((t) => t.ticketId === nextTicketId);
    if (nextTicket) {
      await dispatchBacklogTicket(nextTicket, ctx, result);
    }
  }
}

export async function completeReviewedTicket(
  rec: Record<string, unknown>,
  ctx: DispatchContext,
  result: SyncResult,
  drainBacklog: () => Promise<SyncResult>,
): Promise<void> {
  ctx.store.setLastDreamAt(new Date().toISOString());
  ctx.save();
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  const verdict = typeof rec.verdict === "string" ? rec.verdict.trim() : "";
  if (verdict !== "pass" || rec.conflict === true || !ticketId) return;
  const located = locateTicketDir(ctx.ticketsRoot, ticketId);
  const meta = located ? readTicketMetaRecord(located.dir) : {};
  const driver = typeof meta.isolationDriver === "string" ? meta.isolationDriver.trim() : "";
  const workDir = typeof meta.workDir === "string" ? meta.workDir.trim() : "";
  const hasWorktree = Boolean(workDir && workDir !== ctx.workspaceDir && driver !== "none");
  if (hasWorktree && located?.column !== "done") return;
  await releaseWorkerSlotForTicket(ticketId, ctx, result);
  const drained = await drainBacklog();
  result.spawned.push(...drained.spawned);
  result.notified.push(...drained.notified);
  result.failed.push(...drained.failed);
  if (drained.qaSessionId) result.qaSessionId = drained.qaSessionId;
}

export interface QaSyncState {
  qaRoleId: string;
  notified: Map<string, string>;
  lastQaFailure: string;
}

export async function syncQaReviewTickets(
  ctx: DispatchContext,
  qaState: QaSyncState,
  result: SyncResult,
): Promise<void> {
  // A ticket whose review.md is at least as new as usage-guide.md already carries the latest
  // verdict; re-notifying it after a restart would only interrupt QA's current review.
  const tickets = scanReviewTickets(ctx.ticketsRoot, ctx.workspaceDir).filter((t) => t.reviewFresh !== true);
  if (tickets.length === 0) return;

  const active = ctx.store.findForRole(qaState.qaRoleId);
  if (!active) {
    const recovery = buildDiskRecoveryContext(ctx.workspaceDir, ctx.ticketsRoot, ctx.timeline);
    const dreamContext = await assembleDreamContext(tickets, ctx);
    const outcome = await spawnRoleSession(qaState.qaRoleId, tickets, ctx.spawnContext(), {
      extraSummary: recovery,
      notifyMode: "queue",
      notifyMessage: ticketMessage(tickets, dreamContext),
    });
    if (outcome.record) {
      result.spawned.push(outcome.record);
      result.qaSessionId = outcome.record.sessionId;
      qaState.lastQaFailure = "";
      if (outcome.created) ctx.announceSpawn(outcome.record, "lazy-qa");
      if (!outcome.failures.some((f) => f.phase === "notify")) {
        result.notified.push(...tickets.map((t) => t.ticketId));
        for (const t of tickets) qaState.notified.set(t.ticketId, t.stamp);
      }
    }
    for (const failure of outcome.failures) {
      result.failed.push(failure);
      const signature = `${failure.phase}|${failure.driverId ?? ""}|${failure.message}`;
      if (qaState.lastQaFailure !== signature) {
        qaState.lastQaFailure = signature;
        ctx.recordFailure(failure);
      }
    }
    return;
  }

  result.qaSessionId = active.sessionId;
  const pending = tickets.filter((ticket) => qaState.notified.get(ticket.ticketId) !== ticket.stamp);
  if (pending.length === 0) return;

  const target = resolveDriverTarget(qaState.qaRoleId, {
    getRoles: ctx.getRoles,
    getRuntimes: ctx.getRuntimes,
  });
  if ("failure" in target) {
    recordErr(ctx, result, target.failure);
    return;
  }
  const dreamContext = await assembleDreamContext(pending, ctx);
  const failure = await notifyTickets(
    target.driver,
    target.driverId,
    qaState.qaRoleId,
    active.sessionId,
    pending,
    ctx.turnTimeoutMs ?? ctx.spawnTimeoutMs,
    "queue",
    "qa",
    ticketMessage(pending, dreamContext),
  );
  if (failure) {
    recordErr(ctx, result, failure);
    return;
  }
  result.notified.push(...pending.map((ticket) => ticket.ticketId));
  for (const ticket of pending) qaState.notified.set(ticket.ticketId, ticket.stamp);
}
