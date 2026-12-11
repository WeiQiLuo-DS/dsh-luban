/** Bidirectional dialogue router: addressing, 4-turn circuit breaker, busy/idle delivery, reply capture. */
import type { AgentRuntimeDriver, RoleProvider, TimelineReaderWriter } from "../../core/contracts.ts";
import { isHumanAddress, normalizeAddressToken } from "../../core/pulse-hooks.ts";
import { BUILTIN_DRIVER_ID, withTimeout } from "./driver.ts";
import { resolveDriverTarget, type SpawnContext } from "./spawn.ts";
import type { SessionStateStore } from "./state.ts";
import { locateTicketDir, readTicketMetaRecord } from "./tickets.ts";
import type { SessionRecord } from "./types.ts";
import {
  findTicketWorker,
  readTicketSnippet,
  resolveDialogueTargetsList,
  spawnDialogueRole,
  strField as str,
  type DialogueTarget,
} from "./dialogue-targets.ts";

export type { DialogueTarget };

const MAX_CONSECUTIVE_HOPS = 4;
const CIRCUIT_TTL_MS = 10 * 60 * 1000;
const REPLY_LIMIT = 1200;

export interface DialogueRouterContext {
  workspaceDir: string;
  ticketsRoot: string;
  workerRoleId: string;
  qaRoleId: string;
  spawnTimeoutMs: number;
  turnTimeoutMs?: number;
  store: SessionStateStore;
  timeline: TimelineReaderWriter;
  getRoles: () => RoleProvider[];
  getRuntimes: () => AgentRuntimeDriver[];
  spawnContext: () => SpawnContext;
  save: () => string | undefined;
  announceSpawn: (record: SessionRecord, source: string) => void;
  emit?: (event: string, payload: unknown) => void;
  getHostSessionTurnState?: (sessionId: string) => "running" | "idle" | "unknown";
  onTurnSettled?: (info: { sessionId: string; ticketId?: string; turnStamp: string; inFlightSends: number }) => Promise<void> | void;
}

function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

class SendTimeoutError extends Error {}

async function sendWithFallback(
  driver: AgentRuntimeDriver,
  sessionId: string,
  content: string,
  mode: "queue" | "steer",
  timeoutMs: number,
): Promise<{ accepted: boolean; reply?: string } | undefined> {
  const run = async (m: "queue" | "steer") => {
    let timedOut = false;
    try {
      return await withTimeout(driver.send(sessionId, content, m), timeoutMs, () => {
        timedOut = true;
        return `发送对话超时（${sessionId}）`;
      });
    } catch (err) {
      if (timedOut) throw new SendTimeoutError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };
  try {
    const res = await run(mode);
    if (res?.accepted === false && mode === "steer") return await run("queue");
    return res;
  } catch (err) {
    if (err instanceof SendTimeoutError || mode !== "steer") throw err;
    return await run("queue");
  }
}

export class DialogueRouter {
  private readonly inFlightSends = new Map<string, number>();
  private readonly circuitHops = new Map<string, { hops: number; lastAt: number }>();
  private turnSeq = 0;

  constructor(private readonly ctx: DialogueRouterContext) {}

  private async runTrackedSend(
    driver: AgentRuntimeDriver,
    driverId: string,
    roleId: string,
    sessionId: string,
    content: string,
    mode: "queue" | "steer",
    ticketId?: string,
  ): Promise<{ accepted: boolean; reply?: string } | undefined> {
    const turnStamp = `dlg-${Date.now()}-${++this.turnSeq}`;
    this.inFlightSends.set(sessionId, (this.inFlightSends.get(sessionId) ?? 0) + 1);
    let settled = false;
    try {
      const sendTimeout =
        this.ctx.turnTimeoutMs ??
        (this.ctx.spawnTimeoutMs > 0 && this.ctx.spawnTimeoutMs < 5_000 ? this.ctx.spawnTimeoutMs : 30 * 60_000);
      const res = await sendWithFallback(driver, sessionId, content, mode, sendTimeout);
      settled = res?.accepted !== false;
      return res;
    } finally {
      const left = (this.inFlightSends.get(sessionId) ?? 1) - 1;
      if (left <= 0) this.inFlightSends.delete(sessionId);
      else this.inFlightSends.set(sessionId, left);
      if (settled && this.ctx.onTurnSettled && !roleId.startsWith("qa") && roleId !== "coordinator") {
        const hostTurn = this.ctx.getHostSessionTurnState?.(sessionId) ?? "unknown";
        if (hostTurn === "idle" || (hostTurn === "unknown" && driverId !== BUILTIN_DRIVER_ID)) {
          await this.ctx.onTurnSettled({
            sessionId,
            ...(ticketId ? { ticketId } : {}),
            turnStamp,
            inFlightSends: this.inFlightSends.get(sessionId) ?? 0,
          });
        }
      }
    }
  }

  resetForTicket(ticketId?: string): void {
    const tid = str(ticketId).toLowerCase();
    if (!tid) return;
    for (const key of this.circuitHops.keys()) {
      if (key.endsWith(`::${tid}`)) this.circuitHops.delete(key);
    }
  }

  private resetForHuman(targetKey: string, ticketId?: string): void {
    const tid = str(ticketId).toLowerCase();
    const target = targetKey.toLowerCase();
    for (const key of this.circuitHops.keys()) {
      const [pair, scope] = key.split("::");
      if ((tid && scope === tid) || pair.split("|").includes(target)) this.circuitHops.delete(key);
    }
  }

  async resolveDialogueTargets(
    to: string | undefined,
    sender: { actor: string; fromSessionId?: string; fromRole?: string; isHuman: boolean },
  ): Promise<DialogueTarget[]> {
    return resolveDialogueTargetsList(this.ctx, to, sender);
  }

  private captureReply(target: DialogueTarget, senderActor: string, reply: string, ticketId?: string): void {
    const clean = reply.trim().slice(0, REPLY_LIMIT);
    if (!clean) return;
    const actor = target.roleId || target.sessionId;
    const event = this.ctx.timeline.append({
      kind: "sync",
      topic: "dialogue.reply",
      actor,
      to: senderActor,
      summary: clean,
      data: {
        ...(ticketId ? { ticketId } : {}),
        roleId: target.roleId,
        sessionId: target.sessionId,
        isReply: true,
        autoCaptured: true,
        fromSessionId: target.sessionId,
        fromRole: target.roleId,
      },
    });
    this.ctx.emit?.("agent.sync", {
      ...event,
      message: clean,
      fromSessionId: target.sessionId,
      fromRole: target.roleId,
      ...(ticketId ? { ticketId } : {}),
      ts: event.recordedAt,
    });
  }

  private async deliverToTarget(
    target: DialogueTarget,
    info: { actor: string; fromSessionId?: string; fromRole?: string; topic: string; message: string; ticketId?: string; urgent: boolean; isHuman: boolean },
  ): Promise<boolean> {
    const binding = this.ctx.store.getSession(target.sessionId);
    const isBusy = binding?.status === "busy" || (this.inFlightSends.get(target.sessionId) ?? 0) > 0;
    if (isBusy && !info.urgent && !info.isHuman) return false;
    const effectiveTicket = info.ticketId || target.ticketId;

    if (info.isHuman) {
      this.resetForHuman(target.sessionId, effectiveTicket);
    } else {
      const senderKey = (info.fromSessionId || normalizeAddressToken(info.actor) || normalizeAddressToken(info.fromRole) || "agent").toLowerCase();
      const targetKey = target.sessionId.toLowerCase();
      const scope = (effectiveTicket || info.topic || "general").toLowerCase();
      const convKey = `${[senderKey, targetKey].sort().join("|")}::${scope}`;
      const now = Date.now();
      const prev = this.circuitHops.get(convKey);
      const hops = prev && now - prev.lastAt <= CIRCUIT_TTL_MS ? prev.hops : 0;
      if (hops >= MAX_CONSECUTIVE_HOPS) {
        const notice = `对话已达 4 轮自动协商上限（${senderKey} <-> ${targetKey}，主题 ${scope}），已暂停自动唤醒并交由主控/人类接管。`;
        const cbEvent = this.ctx.timeline.append({
          kind: "sync",
          topic: "dialogue.circuit_breaker",
          actor: "dialogue-router",
          to: "coordinator",
          summary: notice,
          data: { conversationKey: convKey, senderKey, targetKey, ...(effectiveTicket ? { ticketId: effectiveTicket } : {}), topic: info.topic, hops },
        });
        this.ctx.emit?.("agent.sync", { ...cbEvent, message: notice, ts: cbEvent.recordedAt });
        return false;
      }
      this.circuitHops.set(convKey, { hops: hops + 1, lastAt: now });
    }

    const resolved = resolveDriverTarget(target.roleId, { getRoles: this.ctx.getRoles, getRuntimes: this.ctx.getRuntimes });
    if ("failure" in resolved) return false;
    const replyTo = info.isHuman ? "human" : (info.fromRole || info.actor || "coordinator");
    const prompt = [
      `[DSH 外骨骼工作台 · 对话消息] 来自 ${info.actor}${effectiveTicket ? `（工单 ${effectiveTicket}）` : ""}${info.topic && info.topic !== "dialogue.chat" ? ` | ${info.topic}` : ""}`,
      info.message,
      ...(target.ticketContext ? [`\n[工单上下文]\n${target.ticketContext}`] : []),
      `\n（如需回复或继续沟通，可调用 wb_sync(to: "${replyTo}"${effectiveTicket ? `, ticketId: "${effectiveTicket}"` : ""}, topic: "reply", message: "...") 直接回传至工作台对话气泡。）`,
    ].join("\n");

    try {
      const res = await this.runTrackedSend(
        resolved.driver,
        resolved.driverId,
        target.roleId,
        target.sessionId,
        prompt,
        isBusy ? "steer" : "queue",
        effectiveTicket,
      );
      if (res?.reply?.trim()) this.captureReply(target, info.actor, res.reply, effectiveTicket);
      return res?.accepted !== false;
    } catch {
      return false;
    }
  }

  async routeAgentSync(payload: unknown): Promise<boolean> {
    if (!payload || typeof payload !== "object") return false;
    const rec = payload as Record<string, unknown>;
    const data = asRec(rec.data);
    if (data.autoCaptured === true) return false;
    const topic = str(rec.topic) || "sync";
    if (topic === "dialogue.circuit_breaker") return false;
    const message = str(rec.message) || str(rec.summary);
    if (!message) return false;
    const actor = str(rec.actor) || str(rec.fromRole) || "agent";
    const fromSessionId = str(rec.fromSessionId) || str(data.fromSessionId) || undefined;
    const fromRole = str(rec.fromRole) || str(data.fromRole) || undefined;
    const to = str(rec.to);
    const ticketId = str(rec.ticketId) || str(data.ticketId) || undefined;
    const urgent = rec.urgent === true || data.urgent === true;
    const isHuman = isHumanAddress(actor);
    const targets = await this.resolveDialogueTargets(to, { actor, fromSessionId, fromRole, isHuman });
    if (targets.length === 0) return false;
    let deliveredAny = false;
    for (const target of targets) {
      if (await this.deliverToTarget(target, { actor, fromSessionId, fromRole, topic, message, ticketId, urgent, isHuman })) deliveredAny = true;
    }
    return deliveredAny;
  }

  async pushQuestionResolution(payload: unknown): Promise<boolean> {
    const rec = asRec(payload);
    const ticketId = str(rec.ticketId);
    const answer = str(rec.answer);
    if (!ticketId || !answer) return false;
    this.resetForTicket(ticketId);
    const worker = findTicketWorker(this.ctx, ticketId);
    if (!worker || worker.sessionId.startsWith("external:")) return false;
    const resolved = resolveDriverTarget(worker.roleId, { getRoles: this.ctx.getRoles, getRuntimes: this.ctx.getRuntimes });
    if ("failure" in resolved) return false;
    const isBusy = this.ctx.store.getSession(worker.sessionId)?.status === "busy" || (this.inFlightSends.get(worker.sessionId) ?? 0) > 0;
    const qid = str(rec.questionId) || "Q";
    const q = str(rec.question);
    const msg = [`[DSH 工作台 · 裁决结果已下达 | ${qid}]`, ...(q ? [`问题：${q}`] : []), `裁决：${answer}`, `关联工单：${ticketId}`, "请按此裁决继续推进当前工单。"].join("\n");
    try {
      const res = await this.runTrackedSend(
        resolved.driver,
        resolved.driverId,
        worker.roleId,
        worker.sessionId,
        msg,
        isBusy ? "steer" : "queue",
        ticketId,
      );
      if (res?.reply?.trim()) this.captureReply({ sessionId: worker.sessionId, roleId: worker.roleId, ticketId }, "coordinator", res.reply, ticketId);
      return res?.accepted !== false;
    } catch {
      return false;
    }
  }

  async deliverTicketIntervene(payload: unknown): Promise<{ delivered: boolean; sessionId?: string; reason?: string }> {
    const rec = asRec(payload);
    const ticketId = str(rec.ticketId);
    const text = str(rec.text);
    if (!ticketId || !text) return { delivered: false, reason: "missing-fields" };
    this.resetForTicket(ticketId);
    let worker = findTicketWorker(this.ctx, ticketId);
    let spawnedFresh = false;
    if (!worker) {
      const located = locateTicketDir(this.ctx.ticketsRoot, ticketId);
      if (!located) return { delivered: false, reason: "no-active-worker" };
      const meta = readTicketMetaRecord(located.dir);
      const roleId = str(meta.assigneeRole) || str(meta.roleId) || str(rec.roleId) || this.ctx.workerRoleId;
      const spawned = await spawnDialogueRole(this.ctx, roleId, ticketId, readTicketSnippet(located.dir), str(meta.workDir) || undefined);
      if (!spawned) return { delivered: false, reason: "no-active-worker" };
      worker = { sessionId: spawned.sessionId, roleId: spawned.roleId };
      spawnedFresh = true;
    }
    const resolved = resolveDriverTarget(worker.roleId, { getRoles: this.ctx.getRoles, getRuntimes: this.ctx.getRuntimes });
    if ("failure" in resolved) return { delivered: false, sessionId: worker.sessionId, reason: resolved.failure.message };
    const isBusy = !spawnedFresh && (this.ctx.store.getSession(worker.sessionId)?.status === "busy" || (this.inFlightSends.get(worker.sessionId) ?? 0) > 0);
    const at = str(rec.at) || new Date().toISOString();
    const prefix = str(rec.prefix) || "用户实时干预";
    const msg = `[${prefix} | ${ticketId} | ${at}]\n${text}\n（已原文追加到 ${str(rec.ticketPath) || "ticket.md"}，请立即按此最新要求调整当前施工。）`;
    try {
      const res = await this.runTrackedSend(
        resolved.driver,
        resolved.driverId,
        worker.roleId,
        worker.sessionId,
        msg,
        isBusy ? "steer" : "queue",
        ticketId,
      );
      if (res?.accepted === false) return { delivered: false, sessionId: worker.sessionId, reason: "执行代理拒绝接收实时干预" };
      if (res?.reply?.trim()) this.captureReply({ sessionId: worker.sessionId, roleId: worker.roleId, ticketId }, "human", res.reply, ticketId);
      return { delivered: true, sessionId: worker.sessionId };
    } catch (err) {
      return { delivered: false, sessionId: worker.sessionId, reason: err instanceof Error ? err.message : String(err) };
    }
  }
}
