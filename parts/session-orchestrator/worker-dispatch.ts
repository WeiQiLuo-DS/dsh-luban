/** Slot-pinned parallel worker dispatch and warm reuseFrom continuation. */
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import type { AgentRuntimeDriver, RoleProvider, TimelineReaderWriter, WorkerPrepHook } from "../../core/contracts.ts";
import { BUILTIN_DRIVER_ID } from "./driver.ts";
import { prepareTicketWorkdir } from "./isolation.ts";
import { normalizeModel, type RoleModel, type SessionStateStore } from "./state.ts";
import { notifyTickets, resolveDriverTarget, spawnRoleSession, type SpawnContext } from "./spawn.ts";
import { moveTicketToBacklog, moveTicketToInProgress, updateTicketMeta } from "./tickets.ts";
import { messageOf } from "./util.ts";
import type { OffPeakGateHook, ReviewTicket, SessionFailure, SessionRecord, SyncResult } from "./types.ts";

export interface DispatchContext {
  workspaceDir: string;
  ticketsRoot: string;
  cwd: string;
  workerRoleId: string;
  maxConcurrentWorkers: number;
  spawnTimeoutMs: number;
  turnTimeoutMs?: number;
  store: SessionStateStore;
  timeline: TimelineReaderWriter;
  getRoles: () => RoleProvider[];
  getRuntimes: () => AgentRuntimeDriver[];
  getWorkerPrepHooks: () => WorkerPrepHook[];
  readHumanMessages?: (sessionId: string, sinceIso?: string, maxChars?: number) => Promise<Array<{ at: string; text: string }>>;
  getHostSessionTurnState?: (sessionId: string) => "running" | "idle" | "unknown";
  onWorkerTurnSettled?: (info: { sessionId: string; ticketId: string; turnStamp: string }) => Promise<void> | void;
  spawnContext: () => SpawnContext;
  hostModel?: () => RoleModel | undefined;
  offpeakGate?: OffPeakGateHook;
  save: () => string | undefined;
  announceSpawn: (record: SessionRecord, source: string) => void;
  recordFailure: (failure: SessionFailure) => void;
}

export function notifyCoordinator(ctx: DispatchContext, ticketId: string, summary: string): void {
  try {
    ctx.timeline.append({
      kind: "sync", topic: ticketId, actor: "session-orchestrator", to: "coordinator", summary, data: { ticketId },
    });
  } catch { /* isolated */ }
}

export function recordErr(ctx: DispatchContext, result: SyncResult, failure: SessionFailure): void {
  result.failed.push(failure);
  ctx.recordFailure(failure);
}

async function deliverAndRollbackOnFailure(
  ticket: ReviewTicket,
  driver: AgentRuntimeDriver,
  driverId: string,
  roleId: string,
  sessionId: string,
  prepared: { workDir: string; cleanup?: () => Promise<void> },
  cleanupOnRollback: boolean,
  ctx: DispatchContext,
  result: SyncResult,
): Promise<boolean> {
  const deliveredTicket: ReviewTicket = {
    ...ticket,
    ticketPath: relative(ctx.workspaceDir, join(ctx.ticketsRoot, "in-progress", ticket.ticketId, "ticket.md")).replaceAll("\\", "/"),
    workDir: prepared.workDir,
  };
  let notifyFailure: SessionFailure | undefined;
  try {
    notifyFailure = await notifyTickets(
      driver, driverId, roleId, sessionId, [deliveredTicket], ctx.turnTimeoutMs ?? ctx.spawnTimeoutMs, "steer", "worker",
    );
  } catch (error) {
    notifyFailure = { roleId, phase: "notify", driverId, sessionId, message: messageOf(error) };
  }
  if (!notifyFailure) return true;
  moveTicketToBacklog(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId);
  updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId, {
    slotId: undefined,
    workerSessionId: undefined,
    workDir: undefined,
    branch: undefined,
    isolationDriver: undefined,
  });
  if (cleanupOnRollback) {
    await driver.stop(sessionId).catch(() => {});
    ctx.store.removeSession(sessionId);
    await prepared.cleanup?.().catch(() => {});
  } else {
    ctx.store.updateSession(sessionId, { status: "idle", activeTicketId: undefined });
  }
  ctx.save();
  recordErr(ctx, result, { ...notifyFailure, ticketId: ticket.ticketId });
  return false;
}

async function settleDispatchedTurn(
  ctx: DispatchContext,
  driverId: string,
  sessionId: string,
  ticketId: string,
): Promise<void> {
  if (!ctx.onWorkerTurnSettled) return;
  const hostTurn = ctx.getHostSessionTurnState?.(sessionId) ?? "unknown";
  if (hostTurn === "idle" || (hostTurn === "unknown" && driverId !== BUILTIN_DRIVER_ID)) {
    await ctx.onWorkerTurnSettled({ sessionId, ticketId, turnStamp: `dispatch-${Date.now()}` });
  }
}

async function reuseWorkerSlot(
  ticket: ReviewTicket,
  role: RoleProvider,
  driver: AgentRuntimeDriver,
  driverId: string,
  prior: { sessionId: string; binding: ReturnType<SessionStateStore["listWorkers"]>[number]["binding"] },
  ctx: DispatchContext,
  result: SyncResult,
): Promise<void> {
  if (prior.binding.status === "busy") {
    const queue = [...(prior.binding.pendingQueue ?? [])];
    if (!queue.includes(ticket.ticketId)) {
      queue.push(ticket.ticketId);
      ctx.store.updateSession(prior.sessionId, { pendingQueue: queue });
      ctx.save();
      try {
        ctx.timeline.append({
          kind: "system",
          topic: ticket.ticketId,
          actor: "session-orchestrator",
          summary: `工单 ${ticket.ticketId} 已排入槽位 ${prior.binding.slotId}（会话 ${prior.sessionId}）的续单队列`,
          data: { ticketId: ticket.ticketId, sessionId: prior.sessionId, slotId: prior.binding.slotId },
        });
      } catch { /* isolated */ }
    }
    (result.queued ??= []).push(ticket.ticketId);
    return;
  }

  if (ctx.maxConcurrentWorkers > 0 && ctx.store.busyWorkers().length >= ctx.maxConcurrentWorkers) {
    (result.queued ??= []).push(ticket.ticketId);
    return;
  }
  let available = false;
  try {
    available = await Promise.resolve(driver.isAvailable());
  } catch (error) {
    recordErr(ctx, result, { roleId: role.id, phase: "available", message: messageOf(error), driverId, ticketId: ticket.ticketId });
    return;
  }
  if (!available) {
    recordErr(ctx, result, {
      roleId: role.id, phase: "available", message: `运行时驱动 "${driverId}" 当前不可用（角色 ${role.id}）`, driverId, ticketId: ticket.ticketId,
    });
    return;
  }

  let prepared: { workDir: string; driverId: string; branch?: string; cleanup?: () => Promise<void> };
  try {
    prepared = await prepareTicketWorkdir(ticket, role, ctx.workspaceDir, ctx.getWorkerPrepHooks(), prior.binding.slotDir);
  } catch (error) {
    const msg = messageOf(error);
    recordErr(ctx, result, { roleId: role.id, phase: "isolation", message: msg, ticketId: ticket.ticketId });
    notifyCoordinator(ctx, ticket.ticketId, `工单 ${ticket.ticketId} 槽位重挂载失败：${msg}`);
    return;
  }

  updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId, {
    workDir: prepared.workDir,
    isolationDriver: prepared.driverId,
    slotId: prior.binding.slotId,
    workerSessionId: prior.sessionId,
    ...(prepared.branch ? { branch: prepared.branch } : {}),
  });
  moveTicketToInProgress(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId);
  ctx.store.updateSession(prior.sessionId, {
    status: "busy",
    activeTicketId: ticket.ticketId,
    driverId,
    ...(ticket.title ? { lastTitle: ticket.title } : {}),
  });
  ctx.save();

  const ok = await deliverAndRollbackOnFailure(ticket, driver, driverId, role.id, prior.sessionId, prepared, false, ctx, result);
  if (ok) {
    result.notified.push(ticket.ticketId);
    await settleDispatchedTurn(ctx, driverId, prior.sessionId, ticket.ticketId);
  }
}

export async function dispatchBacklogTicket(
  ticket: ReviewTicket,
  ctx: DispatchContext,
  result: SyncResult,
): Promise<void> {
  if (ticket.held) { (result.held ??= []).push(ticket.ticketId); return; }
  const unmet = (ticket.dependsOn ?? []).filter((dep) => !existsSync(join(ctx.ticketsRoot, "done", dep)));
  if (unmet.length > 0) { (result.waiting ??= []).push(ticket.ticketId); return; }

  const roleId = ticket.roleId || ctx.workerRoleId;
  const target = resolveDriverTarget(roleId, { getRoles: ctx.getRoles, getRuntimes: ctx.getRuntimes });
  if ("failure" in target) { recordErr(ctx, result, { ...target.failure, ticketId: ticket.ticketId }); return; }
  const { role, driver, driverId } = target;
  const effectiveModel = normalizeModel(role.runtime.model) ?? ctx.hostModel?.();
  const gateCheck = ctx.offpeakGate?.checkTicket(ticket, effectiveModel, roleId);
  if (gateCheck?.deferred) { (result.deferredOffpeak ??= []).push(ticket.ticketId); return; }

  const reuseFrom = ticket.reuseFrom?.trim();
  if (reuseFrom) {
    const prior = reuseFrom === "last"
      ? ctx.store.findLastCompletedWorker(roleId, driverId)
      : ctx.store.findWorkerByTicket(reuseFrom);
    if (!prior) {
      if (reuseFrom !== "last") {
        const msg = `未找到前序工单 "${reuseFrom}" 对应的执行代理槽位记录，无法复用上下文`;
        recordErr(ctx, result, { roleId, phase: "bind", message: msg, ticketId: ticket.ticketId });
        notifyCoordinator(ctx, ticket.ticketId, msg);
        return;
      }
    } else if (prior.binding.roleId !== roleId) {
      const msg = `前序工单 "${reuseFrom}" 绑定角色为 "${prior.binding.roleId}"，与 "${roleId}" 不匹配，禁止跨角色复用`;
      recordErr(ctx, result, { roleId, phase: "bind", message: msg, ticketId: ticket.ticketId });
      notifyCoordinator(ctx, ticket.ticketId, msg);
      return;
    } else if (prior.binding.driverId && prior.binding.driverId !== driverId) {
      const msg = `前序工单 "${reuseFrom}" 绑定驱动为 "${prior.binding.driverId}"，与 "${driverId}" 不匹配，禁止跨驱动复用`;
      recordErr(ctx, result, { roleId, phase: "bind", message: msg, driverId, ticketId: ticket.ticketId });
      notifyCoordinator(ctx, ticket.ticketId, msg);
      return;
    } else {
      await reuseWorkerSlot(ticket, role, driver, driverId, prior, ctx, result);
      return;
    }
  }

  if (ctx.maxConcurrentWorkers > 0 && ctx.store.busyWorkers().length >= ctx.maxConcurrentWorkers) {
    (result.queued ??= []).push(ticket.ticketId);
    return;
  }

  let available = false;
  try {
    available = await Promise.resolve(driver.isAvailable());
  } catch (error) {
    recordErr(ctx, result, { roleId, phase: "available", message: messageOf(error), driverId, ticketId: ticket.ticketId });
    return;
  }
  if (!available) {
    recordErr(ctx, result, {
      roleId, phase: "available", message: `运行时驱动 "${driverId}" 当前不可用（角色 ${roleId}）`, driverId, ticketId: ticket.ticketId,
    });
    return;
  }

  const slotId = ctx.store.nextSlotId(ctx.workspaceDir);
  const slotDir = join(ctx.workspaceDir, ".worktrees", slotId);
  let prepared: { workDir: string; driverId: string; branch?: string; cleanup?: () => Promise<void> };
  try {
    prepared = await prepareTicketWorkdir(ticket, role, ctx.workspaceDir, ctx.getWorkerPrepHooks(), slotDir);
  } catch (error) {
    const msg = messageOf(error);
    recordErr(ctx, result, { roleId, phase: "isolation", message: msg, ticketId: ticket.ticketId });
    notifyCoordinator(ctx, ticket.ticketId, `工单 ${ticket.ticketId} 创建隔离工作区失败：${msg}`);
    return;
  }

  const spawnCwd = prepared.driverId === "none" ? ctx.cwd : prepared.workDir;
  const outcome = await spawnRoleSession(roleId, [ticket], ctx.spawnContext(), {
    cwd: spawnCwd,
    title: `${role.name} · ${ticket.ticketId}`,
    notifyKind: "worker",
    skipNotify: true,
    slotFields: {
      driverId,
      slotId,
      slotDir: prepared.driverId === "none" ? ctx.cwd : slotDir,
      status: "busy",
      activeTicketId: ticket.ticketId,
      completedTickets: [],
      pendingQueue: [],
      ...(ticket.title ? { lastTitle: ticket.title } : {}),
    },
  });
  for (const failure of outcome.failures) recordErr(ctx, result, { ...failure, ticketId: ticket.ticketId });
  if (!outcome.record) { await prepared.cleanup?.().catch(() => {}); return; }

  if (outcome.created) ctx.announceSpawn(outcome.record, `slot:${slotId}`);
  result.spawned.push(outcome.record);

  updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId, {
    workDir: prepared.workDir,
    isolationDriver: prepared.driverId,
    slotId,
    workerSessionId: outcome.record.sessionId,
    ...(prepared.branch ? { branch: prepared.branch } : {}),
  });
  moveTicketToInProgress(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId);

  const ok = await deliverAndRollbackOnFailure(ticket, driver, driverId, roleId, outcome.record.sessionId, prepared, true, ctx, result);
  if (ok) {
    result.notified.push(ticket.ticketId);
    await settleDispatchedTurn(ctx, driverId, outcome.record.sessionId, ticket.ticketId);
  } else {
    const idx = result.spawned.findIndex((r) => r.sessionId === outcome.record?.sessionId);
    if (idx >= 0) result.spawned.splice(idx, 1);
  }
}
