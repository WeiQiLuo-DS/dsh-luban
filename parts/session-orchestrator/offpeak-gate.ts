/** Stateful role-aware off-peak dispatch gate, live refresh singleflight, and checkpoint/stop/resume timer. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HttpRouteContext, TimelineReaderWriter } from "../../core/contracts.ts";
import type { RoleModel } from "./state.ts";
import { evaluateRoleGate } from "./offpeak-eval.ts";
import {
  fetchLiveOffPeakData,
  loadLiveCache,
  loadOffPeakConfig,
  saveOffPeakConfig,
  type OffPeakConfig,
  type OffPeakLiveCache,
  type OffPeakMode,
} from "./offpeak-live.ts";
import { locateTicketDir, readTicketMetaRecord, updateTicketMeta } from "./tickets.ts";
import type { ReviewTicket } from "./types.ts";

export interface ActiveWorkerRef {
  sessionId: string;
  roleId: string;
  ticketId: string;
  model: RoleModel | null;
}

export interface OffPeakGateDeps {
  workspaceDir: string;
  dshRoot: string;
  ticketsRoot: string;
  workerRoleId: string;
  getRoleModel: (roleId: string) => RoleModel | undefined;
  getActiveWorkers: () => ActiveWorkerRef[];
  steerWorker: (sessionId: string, roleId: string, message: string) => Promise<void>;
  stopWorkerForOffPeak: (sessionId: string, roleId: string, ticketId: string) => Promise<void>;
  onWakeSync: () => Promise<unknown>;
  emit?: (event: string, payload: unknown) => void;
  timeline: TimelineReaderWriter;
  nowFn?: () => number;
  fetchFn?: typeof fetch;
}

const PRICING_TTL_MS = 6 * 3600_000;
const HOLIDAY_TTL_MS = 24 * 3600_000;

export class OffPeakGate {
  private readonly deps: OffPeakGateDeps;
  private readonly now: () => number;
  private config: OffPeakConfig;
  private liveCache: OffPeakLiveCache | null;
  private refreshPromise: Promise<OffPeakLiveCache> | null = null;
  private readonly deferredIds = new Set<string>();
  private readonly checkpointed = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(deps: OffPeakGateDeps) {
    this.deps = deps;
    this.now = deps.nowFn ?? Date.now;
    this.config = loadOffPeakConfig(deps.dshRoot);
    this.liveCache = loadLiveCache(deps.dshRoot);
    if (this.config.mode !== "off") {
      this.rearmTimer();
      if (this.isStale()) void this.refresh(false).catch(() => {});
    }
  }

  private currentYear(ms = this.now()): number {
    return new Date(ms + 480 * 60_000).getUTCFullYear();
  }

  private isStale(ms = this.now()): boolean {
    if (!this.liveCache?.schedules.length || !this.liveCache.fetchedAt) return true;
    const fetchedMs = Date.parse(this.liveCache.fetchedAt);
    if (!Number.isFinite(fetchedMs) || ms - fetchedMs > PRICING_TTL_MS) return true;
    const cal = this.liveCache.holidaysByYear[String(this.currentYear(ms))];
    if (!cal || !cal.fetchedAt) return true;
    const calMs = Date.parse(cal.fetchedAt);
    return !Number.isFinite(calMs) || ms - calMs > HOLIDAY_TTL_MS;
  }

  refresh(force = false): Promise<OffPeakLiveCache> {
    if (this.refreshPromise) return this.refreshPromise;
    if (!force && !this.isStale() && this.liveCache) return Promise.resolve(this.liveCache);
    const yr = this.currentYear();
    this.refreshPromise = fetchLiveOffPeakData({
      dshRoot: this.deps.dshRoot,
      years: [yr],
      fetchFn: this.deps.fetchFn,
      customPricingUrl: this.config.customPricingUrl,
      previous: this.liveCache,
    })
      .then((cache) => {
        this.liveCache = cache;
        this.rearmTimer();
        this.emitState();
        const evalRes = evaluateRoleGate(this.now(), this.deps.getRoleModel(this.deps.workerRoleId), this.liveCache, this.config);
        if (evalRes.canDispatch && this.deferredIds.size > 0) void this.deps.onWakeSync().catch(() => {});
        return cache;
      })
      .finally(() => {
        this.refreshPromise = null;
      });
    return this.refreshPromise;
  }

  checkTicket(ticket: ReviewTicket, roleModel?: RoleModel): { deferred: boolean; reason?: string; nextSwitchAt?: number } {
    if (this.config.mode === "off" || ticket.urgent === true) {
      this.deferredIds.delete(ticket.ticketId);
      return { deferred: false };
    }
    if (this.isStale()) void this.refresh(false).catch(() => {});
    const evalRes = evaluateRoleGate(this.now(), roleModel, this.liveCache, this.config);
    if (evalRes.canDispatch) {
      this.deferredIds.delete(ticket.ticketId);
      this.rearmTimer();
      return { deferred: false };
    }
    this.deferredIds.add(ticket.ticketId);
    this.rearmTimer();
    this.emitState();
    return { deferred: true, reason: evalRes.reason, nextSwitchAt: evalRes.nextSwitchAt };
  }

  private emitState(): void {
    try { this.deps.emit?.("offpeak.updated", this.getSnapshot()); } catch { /* isolated */ }
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private rearmTimer(): void {
    this.clearTimer();
    if (this.disposed || this.config.mode === "off") return;
    const ms = this.now();
    const ev = evaluateRoleGate(ms, this.deps.getRoleModel(this.deps.workerRoleId), this.liveCache, this.config);
    if (!ev.nextSwitchAt) return;
    if (ev.status === "peak" || ev.status === "buffer") {
      const targetAt = ev.status === "peak" ? ev.nextSwitchAt + Math.max(0, this.config.startBufferSec) * 1000 : ev.nextSwitchAt;
      this.scheduleAt(targetAt, () => {
        this.checkpointed.clear();
        this.deferredIds.clear();
        this.emitState();
        void this.deps.onWakeSync().catch(() => {});
        this.rearmTimer();
      });
      return;
    }
    if (ev.status === "offpeak" && this.config.mode === "checkpoint") {
      const steerAt = ev.nextSwitchAt - this.config.checkpointMinutes * 60_000;
      const stopAt = ev.nextSwitchAt - this.config.stopMinutes * 60_000;
      if (ms < steerAt) {
        this.scheduleAt(steerAt, () => { void this.runCheckpointSteer().finally(() => this.rearmTimer()); });
      } else if (ms < stopAt) {
        void this.runCheckpointSteer();
        this.scheduleAt(stopAt, () => { void this.runPeakStop().finally(() => this.rearmTimer()); });
      } else {
        void this.runPeakStop();
        this.scheduleAt(ev.nextSwitchAt + 1000, () => this.rearmTimer());
      }
    }
  }

  private scheduleAt(targetMs: number, fn: () => void): void {
    const delay = Math.max(50, Math.min(targetMs - this.now(), 24 * 3600_000));
    this.timer = setTimeout(() => { if (!this.disposed) fn(); }, delay);
    (this.timer as { unref?: () => void }).unref?.();
  }

  async runCheckpointSteer(): Promise<string[]> {
    const steered: string[] = [];
    if (this.config.mode !== "checkpoint") return steered;
    for (const w of this.deps.getActiveWorkers()) {
      const located = locateTicketDir(this.deps.ticketsRoot, w.ticketId);
      if (!located || located.column !== "in-progress") continue;
      const meta = readTicketMetaRecord(located.dir);
      if (meta.urgent === true) continue;
      const effModel = w.model ?? this.deps.getRoleModel(w.roleId);
      const ev = evaluateRoleGate(this.now(), effModel, this.liveCache, this.config);
      if (ev.status === "flat") continue;
      const key = `${w.sessionId}:${w.ticketId}`;
      if (this.checkpointed.has(key)) continue;
      this.checkpointed.add(key);
      const msg =
        `[峰谷守卫·峰前存档] 即将进入峰价时段，请立即停止开启新大块改造：把当前完成情况、已改文件、阻塞点与下一步清单写入本工单 ticket.md 并在当前隔离工作区保留工作树改动；稍后将暂停并等下次谷价同槽续跑。`;
      await this.deps.steerWorker(w.sessionId, w.roleId, msg);
      steered.push(w.ticketId);
      try {
        this.deps.timeline.append({
          kind: "system", topic: w.ticketId, actor: "offpeak-gate",
          summary: `峰前存档提醒：已向 ${w.roleId} (${w.ticketId}) 推送进度持久化指令`,
        });
      } catch { /* isolated */ }
    }
    return steered;
  }

  async runPeakStop(): Promise<string[]> {
    const paused: string[] = [];
    if (this.config.mode !== "checkpoint") return paused;
    for (const w of this.deps.getActiveWorkers()) {
      const located = locateTicketDir(this.deps.ticketsRoot, w.ticketId);
      if (!located || located.column !== "in-progress") continue;
      const meta = readTicketMetaRecord(located.dir);
      if (meta.urgent === true) continue;
      const effModel = w.model ?? this.deps.getRoleModel(w.roleId);
      const ev = evaluateRoleGate(this.now(), effModel, this.liveCache, this.config);
      if (ev.status === "flat") continue;
      await this.deps.stopWorkerForOffPeak(w.sessionId, w.roleId, w.ticketId);
      this.deferredIds.add(w.ticketId);
      paused.push(w.ticketId);
    }
    if (paused.length) this.emitState();
    return paused;
  }

  async configure(patch: Partial<OffPeakConfig>): Promise<Record<string, unknown>> {
    const prevMode = this.config.mode;
    const nextMode: OffPeakMode = patch.mode === "new-only" || patch.mode === "checkpoint" || patch.mode === "off" ? patch.mode : this.config.mode;
    const clampInt = (v: unknown, fb: number, min: number, max: number) =>
      typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fb;
    this.config = {
      mode: nextMode,
      checkpointMinutes: clampInt(patch.checkpointMinutes, this.config.checkpointMinutes, 1, 30),
      stopMinutes: clampInt(patch.stopMinutes, this.config.stopMinutes, 0, 15),
      startBufferSec: clampInt(patch.startBufferSec, this.config.startBufferSec, 0, 60),
      ...(typeof patch.customPricingUrl === "string" && patch.customPricingUrl.trim()
        ? { customPricingUrl: patch.customPricingUrl.trim() }
        : this.config.customPricingUrl ? { customPricingUrl: this.config.customPricingUrl } : {}),
    };
    saveOffPeakConfig(this.deps.dshRoot, this.config);
    if (this.config.mode !== "off" && this.isStale()) {
      await this.refresh(false).catch(() => {});
    }
    if (this.config.mode === "off") this.deferredIds.clear();
    this.rearmTimer();
    this.emitState();
    if ((prevMode !== this.config.mode && this.config.mode === "off") || this.deferredIds.size > 0) {
      await this.deps.onWakeSync().catch(() => {});
    }
    return this.getSnapshot();
  }

  getSnapshot(): Record<string, unknown> {
    const ms = this.now();
    const yr = this.currentYear(ms);
    const workerModel = this.deps.getRoleModel(this.deps.workerRoleId);
    const ev = evaluateRoleGate(ms, workerModel, this.liveCache, this.config);
    const yearCal = this.liveCache?.holidaysByYear[String(yr)];
    const deferredIds = [...this.deferredIds].filter((id) => existsSync(join(this.deps.ticketsRoot, "backlog", id)));
    return {
      mode: this.config.mode,
      status: ev.status,
      canDispatch: ev.canDispatch,
      ...(ev.reason ? { reason: ev.reason } : {}),
      ...(ev.nextSwitchAt ? { nextSwitchAt: ev.nextSwitchAt } : {}),
      ...(ev.msUntilSwitch !== undefined ? { msUntilSwitch: ev.msUntilSwitch } : {}),
      checkpointMinutes: this.config.checkpointMinutes,
      stopMinutes: this.config.stopMinutes,
      startBufferSec: this.config.startBufferSec,
      deferredIds,
      deferredCount: deferredIds.length,
      workerModel: workerModel ?? null,
      schedule: ev.schedule ?? this.liveCache?.schedules[0] ?? null,
      holidayYear: yr,
      holidayCount: yearCal ? yearCal.holidays.length : 0,
      holidaySource: yearCal?.sourceUrl ?? null,
      fetchedAt: this.liveCache?.fetchedAt || null,
      errors: this.liveCache?.errors ?? [],
      refreshing: this.refreshPromise !== null,
    };
  }

  createRouteHandler(): (ctx: HttpRouteContext) => Promise<void> {
    return async ({ req, res }) => {
      const httpReq = req as { method?: string; body?: unknown; [Symbol.asyncIterator]?: () => AsyncIterator<unknown> };
      const httpRes = res as { statusCode?: number; setHeader?: (k: string, v: string) => void; end?: (b?: string) => void };
      const send = (status: number, data: unknown) => {
        httpRes.statusCode = status;
        httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
        httpRes.setHeader?.("cache-control", "no-store");
        httpRes.end?.(JSON.stringify(data));
      };
      if ((httpReq.method || "GET").toUpperCase() === "GET") {
        if (this.config.mode !== "off" && this.isStale()) void this.refresh(false).catch(() => {});
        send(200, this.getSnapshot());
        return;
      }
      let body: Record<string, unknown> = {};
      if (httpReq.body && typeof httpReq.body === "object" && !Array.isArray(httpReq.body)) {
        body = httpReq.body as Record<string, unknown>;
      } else if (typeof httpReq[Symbol.asyncIterator] === "function") {
        const chunks: Buffer[] = [];
        for await (const c of httpReq as AsyncIterable<unknown>) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { send(400, { error: "非法 JSON" }); return; }
      }
      const action = typeof body.action === "string" ? body.action.trim() : "configure";
      if (action === "refresh") {
        await this.refresh(true);
        send(200, { ok: true, offpeak: this.getSnapshot() });
        return;
      }
      if (action === "exempt") {
        const ticketId = typeof body.ticketId === "string" ? body.ticketId.trim() : "";
        if (!ticketId) { send(400, { error: "缺少 ticketId" }); return; }
        const urgent = body.urgent !== false;
        updateTicketMeta(this.deps.ticketsRoot, this.deps.workspaceDir, ticketId, { urgent });
        if (urgent) this.deferredIds.delete(ticketId);
        this.emitState();
        await this.deps.onWakeSync().catch(() => {});
        send(200, { ok: true, ticketId, urgent, offpeak: this.getSnapshot() });
        return;
      }
      const offpeak = await this.configure(body as Partial<OffPeakConfig>);
      send(200, { ok: true, offpeak });
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }
}
