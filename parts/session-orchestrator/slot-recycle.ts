/** Single-slot worktree-preserving session recycle and `/sessions/recycle` HTTP route. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import type { AgentRuntimeDriver, HttpRouteContext, RoleProvider, TimelineReaderWriter } from "../../core/contracts.ts";
import { resolveDriverTarget, spawnRoleSession, type SpawnContext } from "./spawn.ts";
import type { SessionBinding, SessionStateStore } from "./state.ts";
import { buildDiskRecoveryContext, locateTicketDir, readTicketMetaRecord, updateTicketMeta } from "./tickets.ts";
import type { ReviewTicket, SessionRecord } from "./types.ts";
import { messageOf } from "./util.ts";

export interface RecycleInput { sessionId?: string; ticketId?: string; roleId?: string; reason?: string }
export interface RecycleResult {
  ok: true;
  oldSessionId: string;
  newSessionId: string;
  roleId: string;
  ticketId?: string;
  slotId?: string;
  workDir: string;
  gitSummary: string;
}
export interface RecycleContext {
  workspaceDir: string;
  ticketsRoot: string;
  cwd: string;
  coordinatorRoleId: string;
  store: SessionStateStore;
  timeline: TimelineReaderWriter;
  getRoles: () => RoleProvider[];
  getRuntimes: () => AgentRuntimeDriver[];
  spawnContext: () => SpawnContext;
  save: () => string | undefined;
  announceSpawn: (record: SessionRecord, source: string) => void;
  resetDialogueForTicket: (ticketId: string) => void;
}
export class SlotRecycleError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function runGit(workDir: string, args: string[]): string {
  try {
    return execFileSync("git", args, { cwd: workDir, timeout: 3000, encoding: "utf8", windowsHide: true }).trim();
  } catch { return ""; }
}

function readGitSummary(workDir: string): string {
  if (!workDir || !existsSync(workDir)) return "";
  return [runGit(workDir, ["status", "--short", "--branch"]), runGit(workDir, ["diff", "--stat"])].filter(Boolean).join("\n");
}

function resolveTarget(input: RecycleInput, ctx: RecycleContext): { sessionId: string; binding: SessionBinding } {
  const sid = str(input.sessionId);
  const tid = str(input.ticketId);
  const rid = str(input.roleId);
  if (!sid && !tid && !rid) throw new SlotRecycleError(400, "recycle 需要提供 sessionId、ticketId 或 roleId 之一");
  const hostSid = ctx.store.getHostSessionId();
  if (rid === ctx.coordinatorRoleId || (sid && hostSid && sid === hostSid)) {
    throw new SlotRecycleError(400, "主控会话不支持单槽热替换（coordinator 不能使用 slot recycle）");
  }
  if (sid) {
    const binding = ctx.store.getSession(sid);
    if (!binding) throw new SlotRecycleError(404, `未找到会话：${sid}`);
    return { sessionId: sid, binding };
  }
  if (tid) {
    const worker = ctx.store.findActiveWorkerForTicket(tid) ?? ctx.store.findWorkerByTicket(tid);
    if (worker) return worker;
    const located = locateTicketDir(ctx.ticketsRoot, tid);
    const metaSid = located ? str(readTicketMetaRecord(located.dir).workerSessionId) : "";
    const binding = metaSid ? ctx.store.getSession(metaSid) : undefined;
    if (binding) return { sessionId: metaSid, binding };
    throw new SlotRecycleError(404, `未找到工单 ${tid} 绑定的执行会话`);
  }
  const byRole = ctx.store.findForRole(rid);
  if (!byRole) throw new SlotRecycleError(404, `未找到角色 ${rid} 的活跃会话`);
  return byRole;
}

export async function executeSlotRecycle(input: RecycleInput, ctx: RecycleContext): Promise<RecycleResult> {
  const { sessionId: oldSessionId, binding } = resolveTarget(input, ctx);
  const hostSid = ctx.store.getHostSessionId();
  if (binding.roleId === ctx.coordinatorRoleId || (hostSid && oldSessionId === hostSid)) {
    throw new SlotRecycleError(400, "主控会话不支持单槽热替换（coordinator 不能使用 slot recycle）");
  }
  const ticketId = str(input.ticketId) || str(binding.activeTicketId) || undefined;
  const located = ticketId ? locateTicketDir(ctx.ticketsRoot, ticketId) : undefined;
  const meta = located ? readTicketMetaRecord(located.dir) : {};
  const existingWorkDir = str(meta.workDir) || str(binding.slotDir) || ctx.cwd;
  const slotId = str(meta.slotId) || str(binding.slotId) || undefined;
  const reason = str(input.reason) || "单槽热替换接管未完成工作";

  const driverTarget = resolveDriverTarget(binding.roleId, { getRoles: ctx.getRoles, getRuntimes: ctx.getRuntimes });
  if (!("failure" in driverTarget)) await driverTarget.driver.stop(oldSessionId).catch(() => {});
  ctx.store.removeSession(oldSessionId);
  ctx.save();

  const gitSummary = readGitSummary(existingWorkDir);
  const recovery = buildDiskRecoveryContext(ctx.workspaceDir, ctx.ticketsRoot, ctx.timeline);
  const ticketPath = located
    ? relative(ctx.workspaceDir, join(located.dir, "ticket.md")).replaceAll("\\", "/")
    : str(meta.ticketPath);
  const handoffPrompt = [
    `[DSH 外骨骼工作台 · 单槽原地热替换接管]`,
    `- 替换原因：${reason}`,
    `- 原会话：${oldSessionId}（已停止，隔离工作区与未提交改动完整保留）`,
    `- 隔离工作区：${existingWorkDir}`,
    ...(ticketId ? [`- 接管工单：${ticketId}${ticketPath ? `（${ticketPath}）` : ""}`] : []),
    `- ${recovery}`,
    ...(gitSummary ? [`- 当前工作树 Git 状态：\n${gitSummary}`] : []),
    ticketId
      ? `请先检查隔离工作区已有改动与 ${ticketPath || "工单说明"}，直接从断点继续完成并调用 wb_submit 交卷。`
      : `请从上述断点继续当前角色工作。`,
  ].join("\n");

  const isInProgress = Boolean(ticketId && located?.column === "in-progress");
  const tickets: ReviewTicket[] = ticketId ? [{
    ticketId,
    ticketPath: ticketPath || `.workbench/tickets/in-progress/${ticketId}/ticket.md`,
    usageGuidePath: "",
    roleId: binding.roleId,
    workDir: existingWorkDir,
    ...(slotId ? { slotId } : {}),
    stamp: `recycle:${Date.now()}`,
  }] : [];

  const outcome = await spawnRoleSession(binding.roleId, tickets, ctx.spawnContext(), {
    cwd: existingWorkDir,
    title: `${binding.roleId}${ticketId ? ` · ${ticketId}` : ""} (recycled)`,
    extraSummary: handoffPrompt,
    notifyKind: binding.roleId.startsWith("qa") ? "qa" : "worker",
    notifyMode: "steer",
    notifyMessage: handoffPrompt,
    slotFields: {
      ...(binding.driverId ? { driverId: binding.driverId } : {}),
      ...(slotId ? { slotId } : {}),
      ...(binding.slotDir ? { slotDir: binding.slotDir } : existingWorkDir !== ctx.cwd ? { slotDir: existingWorkDir } : {}),
      status: isInProgress ? "busy" : "idle",
      ...(isInProgress && ticketId ? { activeTicketId: ticketId } : {}),
      ...(binding.completedTickets ? { completedTickets: [...binding.completedTickets] } : {}),
      ...(binding.pendingQueue ? { pendingQueue: [...binding.pendingQueue] } : {}),
      ...(binding.lastTitle ? { lastTitle: binding.lastTitle } : {}),
    },
  });
  if (!outcome.record) {
    throw new SlotRecycleError(500, outcome.failures.map((f) => f.message).join("; ") || "拉起替换会话失败");
  }
  if (ticketId) {
    updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticketId, { workerSessionId: outcome.record.sessionId });
    ctx.resetDialogueForTicket(ticketId);
  }
  const at = new Date().toISOString();
  try {
    ctx.timeline.append({
      kind: "system",
      topic: "session.recycled",
      actor: "session-orchestrator",
      summary: `已原地热替换会话 ${oldSessionId} → ${outcome.record.sessionId}${ticketId ? `（工单 ${ticketId}，保留工作区）` : ""}`,
      data: {
        event: "session.recycled", oldSessionId, newSessionId: outcome.record.sessionId, roleId: binding.roleId,
        ...(ticketId ? { ticketId } : {}), ...(slotId ? { slotId } : {}), workDir: existingWorkDir, reason, at,
      },
    });
  } catch { /* isolated */ }
  if (outcome.created) ctx.announceSpawn(outcome.record, "recycle");
  return {
    ok: true,
    oldSessionId,
    newSessionId: outcome.record.sessionId,
    roleId: binding.roleId,
    ...(ticketId ? { ticketId } : {}),
    ...(slotId ? { slotId } : {}),
    workDir: existingWorkDir,
    gitSummary,
  };
}

type HttpReq = { method?: string; body?: unknown; [Symbol.asyncIterator]?: () => AsyncIterator<unknown> };
type HttpRes = { statusCode?: number; setHeader?: (k: string, v: string) => void; end?: (b?: string) => void };

function sendJson(res: unknown, status: number, body: unknown): void {
  const httpRes = res as HttpRes;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}

async function readJsonBody(req: HttpReq): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) return req.body as Record<string, unknown>;
  if (typeof req[Symbol.asyncIterator] !== "function") return {};
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<unknown>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > 128 * 1024) throw new SlotRecycleError(400, "请求体超过上限");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  const parsed = raw ? (JSON.parse(raw) as unknown) : {};
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

export function createRecycleRouteHandler(orchestrator: {
  recycleSession: (input: RecycleInput) => Promise<RecycleResult>;
}): (ctx: HttpRouteContext) => Promise<void> {
  return async ({ req, res }) => {
    const httpReq = req as HttpReq;
    const method = String(httpReq.method || "GET").toUpperCase();
    if (method !== "POST") { sendJson(res, 405, { ok: false, error: `Method ${method} not allowed` }); return; }
    let body: Record<string, unknown>;
    try { body = await readJsonBody(httpReq); } catch {
      sendJson(res, 400, { ok: false, error: "非法 JSON 请求体" }); return;
    }
    try {
      sendJson(res, 200, await orchestrator.recycleSession({
        sessionId: str(body.sessionId) || undefined,
        ticketId: str(body.ticketId) || undefined,
        roleId: str(body.roleId) || undefined,
        reason: str(body.reason) || undefined,
      }));
    } catch (error) {
      sendJson(res, error instanceof SlotRecycleError ? error.statusCode : 500, { ok: false, error: messageOf(error) });
    }
  };
}
