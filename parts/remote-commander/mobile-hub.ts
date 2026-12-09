/** Wireless mobile companion hub: /remote/mobile/{poll,result} + wb_mobile (worker.errand). */
import { randomUUID } from "node:crypto";
import type { WorkbenchChassis } from "../../core/contracts.ts";
import type { ReqLike } from "./auth.ts";
import type { MobileDevicePresence } from "./types.ts";

export interface QueuedMobileAction {
  actionId: string;
  op: string;
  params: Record<string, unknown>;
  createdAt: string;
  ticketId?: string;
}

interface PendingWaiter {
  action: QueuedMobileAction;
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const SAFE_OP_RE = /^[a-z][a-z0-9_.:-]{1,47}$/i;
const PAYMENT_SAFE_OPS = new Set(["bg_snapshot", "bg_handoff_human", "bg_close"]);
const PRESENCE_TTL_MS = 90_000;

export class MobileCompanionHub {
  private readonly chassis: WorkbenchChassis;
  private device: MobileDevicePresence = { online: false, guardState: "normal" };
  private lastPollMs = 0;
  private readonly queue: QueuedMobileAction[] = [];
  private readonly inflight = new Map<string, PendingWaiter>();
  private pollWaiter: {
    resolve: (action: QueuedMobileAction | null) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(chassis: WorkbenchChassis) {
    this.chassis = chassis;
    chassis.signal.addEventListener("abort", () => this.dispose(), { once: true });
  }

  getPresence(): MobileDevicePresence {
    const fresh = this.lastPollMs > 0 && Date.now() - this.lastPollMs < PRESENCE_TTL_MS;
    return {
      ...this.device,
      online: fresh,
      ...(this.device.capabilities ? { capabilities: [...this.device.capabilities] } : {}),
    };
  }

  peekPendingActions(): Array<Record<string, unknown>> {
    return this.queue.map((a) => ({ actionId: a.actionId, op: a.op, createdAt: a.createdAt, ...(a.ticketId ? { ticketId: a.ticketId } : {}) }));
  }

  private emitProgress(summary: string, data: Record<string, unknown> = {}): void {
    try {
      this.chassis.timeline.append({ kind: "system", topic: "mobile", actor: "worker.errand", summary, data });
    } catch { /* ignore */ }
    try {
      this.chassis.emit("mobile.updated", { ...this.getPresence(), ...data, at: new Date().toISOString() });
    } catch { /* ignore */ }
  }

  async poll(body: Record<string, unknown>, req: ReqLike): Promise<{ ok: true; contractVersion: 2; action: QueuedMobileAction | null; serverTime: string }> {
    const deviceId = typeof body.deviceId === "string" && body.deviceId.trim() ? body.deviceId.trim() : this.device.deviceId || "mobile-companion";
    const deviceName = typeof body.deviceName === "string" && body.deviceName.trim() ? body.deviceName.trim() : this.device.deviceName;
    const caps = Array.isArray(body.capabilities)
      ? body.capabilities.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
      : this.device.capabilities;
    const wasOnline = this.getPresence().online;
    this.lastPollMs = Date.now();
    this.device = {
      online: true,
      deviceId,
      ...(deviceName ? { deviceName } : {}),
      ...(caps ? { capabilities: caps } : {}),
      guardState: this.device.guardState,
      lastSeenAt: new Date(this.lastPollMs).toISOString(),
    };
    if (!wasOnline) this.emitProgress(`手机伴侣 ${deviceName || deviceId} 已上线就绪`, { deviceId });

    const immediate = this.queue.shift();
    if (immediate) {
      return { ok: true, contractVersion: 2, action: immediate, serverTime: new Date().toISOString() };
    }

    const rawWait = typeof body.waitMs === "number" ? body.waitMs : Number(body.waitMs ?? 0);
    const waitMs = Number.isFinite(rawWait) ? Math.min(25_000, Math.max(0, Math.floor(rawWait))) : 0;
    if (waitMs <= 0) {
      return { ok: true, contractVersion: 2, action: null, serverTime: new Date().toISOString() };
    }

    if (this.pollWaiter) {
      clearTimeout(this.pollWaiter.timer);
      this.pollWaiter.resolve(null);
      this.pollWaiter = null;
    }

    const action = await new Promise<QueuedMobileAction | null>((resolve) => {
      const cleanup = () => {
        req.off?.("close", onClose);
        this.chassis.signal.removeEventListener("abort", onClose);
      };
      const finish = (act: QueuedMobileAction | null) => {
        clearTimeout(timer);
        cleanup();
        if (this.pollWaiter?.resolve === finish) this.pollWaiter = null;
        resolve(act);
      };
      const onClose = () => finish(null);
      const timer = setTimeout(() => finish(null), waitMs);
      timer.unref?.();
      this.pollWaiter = { resolve: finish, timer };
      req.on?.("close", onClose);
      this.chassis.signal.addEventListener("abort", onClose, { once: true });
    });
    return { ok: true, contractVersion: 2, action, serverTime: new Date().toISOString() };
  }

  submitResult(body: Record<string, unknown>): { ok: boolean; actionId: string; guardState: string } {
    const actionId = typeof body.actionId === "string" ? body.actionId.trim() : "";
    if (!actionId) throw new Error("缺少 actionId");
    const guardRaw = typeof body.guardState === "string" ? body.guardState.trim() : "";
    const guardState: MobileDevicePresence["guardState"] =
      guardRaw === "captcha_or_login" || guardRaw === "payment_blocked" ? guardRaw : "normal";
    this.lastPollMs = Date.now();
    this.device = { ...this.device, online: true, guardState, lastSeenAt: new Date(this.lastPollMs).toISOString() };

    if (guardState === "payment_blocked" || guardState === "captcha_or_login") {
      const msg = guardState === "payment_blocked"
        ? "手机伴侣触发【收银台付款零触碰红线】，已物理冻结点击并只读回传报价"
        : "手机伴侣遇到登录或验证码/滑块，等待人类接管确认";
      try {
        this.chassis.timeline.append({ kind: "system", topic: "mobile-guard", actor: this.device.deviceId || "mobile-companion", summary: msg, data: { actionId, guardState, currentApp: body.currentApp } });
      } catch { /* ignore */ }
      this.emitProgress(msg, { actionId, guardState, alert: true });
    } else {
      this.emitProgress(`手机伴侣回传动作结果 (${actionId})`, { actionId, guardState });
    }

    const waiter = this.inflight.get(actionId);
    if (waiter) {
      this.inflight.delete(actionId);
      clearTimeout(waiter.timer);
      waiter.resolve(body);
    }
    return { ok: true, actionId, guardState };
  }

  async executeTool(args: Record<string, unknown>, callCtx: { actor?: string; sessionId?: string }): Promise<Record<string, unknown>> {
    const op = typeof args.op === "string" ? args.op.trim() : "";
    if (!SAFE_OP_RE.test(op)) {
      throw new Error(`非法的 wb_mobile 操作 "${op}"，需匹配 ${SAFE_OP_RE.source}。`);
    }
    if (this.device.guardState === "payment_blocked" && !PAYMENT_SAFE_OPS.has(op) && args.readOnly !== true) {
      throw new Error("当前手机副屏处于 payment_blocked 收银台拦截状态，物理禁止一切非只读点击/提交操作；请改用 bg_handoff_human 请机主确认或传 readOnly: true 只读抽取。");
    }
    const presence = this.getPresence();
    const allowOfflineQueue = args.allowQueueOffline === true;
    if (!presence.online && !this.pollWaiter && !allowOfflineQueue) {
      throw new Error("当前无在线的移动伴侣客户端（尚未轮询到无线伴侣网关），请先在手机端开启伴侣连接后再试。");
    }

    const timeoutRaw = typeof args.timeoutMs === "number" ? args.timeoutMs : 25_000;
    const timeoutMs = Math.min(45_000, Math.max(500, Math.floor(timeoutRaw)));
    const ticketId = typeof args.ticketId === "string" && args.ticketId.trim() ? args.ticketId.trim() : undefined;
    const params: Record<string, unknown> = { ...args };
    delete params.op;
    delete params.timeoutMs;
    delete params.allowQueueOffline;

    const action: QueuedMobileAction = { actionId: `mob-${randomUUID().slice(0, 8)}`, op, params, createdAt: new Date().toISOString(), ...(ticketId ? { ticketId } : {}) };
    this.emitProgress(`外勤轻骑向手机副屏下发 ${op}`, { actionId: action.actionId, op, actor: callCtx.actor, ...(ticketId ? { ticketId } : {}) });

    const resPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.inflight.delete(action.actionId);
        reject(new Error(`手机伴侣执行 ${op} 超时（>${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      this.inflight.set(action.actionId, { action, resolve, reject, timer });
    });

    if (this.pollWaiter) {
      const waiter = this.pollWaiter;
      this.pollWaiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve(action);
    } else {
      this.queue.push(action);
      this.emitProgress(`手机指令 ${op} 已入队等待手机伴侣拉取`, { actionId: action.actionId, pendingCount: this.queue.length });
    }

    const res = await resPromise;
    const b64 = typeof res.screenshotJpegB64 === "string" ? res.screenshotJpegB64.trim() : "";
    const out: Record<string, unknown> = {
      ok: res.ok !== false,
      actionId: action.actionId,
      op,
      guardState: typeof res.guardState === "string" ? res.guardState : this.device.guardState,
      ...(typeof res.currentApp === "string" ? { currentApp: res.currentApp } : {}),
      ...(res.uiTree !== undefined ? { uiTree: res.uiTree } : {}),
      ...(typeof res.note === "string" ? { note: res.note } : {}),
      ...(typeof res.error === "string" ? { error: res.error } : {}),
    };
    if (b64) out.images = [{ mimeType: "image/jpeg", base64: b64 }];
    return out;
  }

  dispose(): void {
    if (this.pollWaiter) {
      clearTimeout(this.pollWaiter.timer);
      this.pollWaiter.resolve(null);
      this.pollWaiter = null;
    }
    for (const [id, w] of this.inflight.entries()) {
      clearTimeout(w.timer);
      w.reject(new Error("工作台正在卸载，手机操作已中断"));
      this.inflight.delete(id);
    }
    this.queue.length = 0;
  }
}
