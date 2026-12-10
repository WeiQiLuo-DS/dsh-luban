/**
 * session-orchestrator: turns one host-injected sessionId into an event-driven
 * coordinator / slot-pinned parallel worker / lazy QA team via AgentRuntimeDriver.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveDshRoot, resolveTicketsRoot, type AgentRuntimeDriver, type PartDefinition, type PartEnv, type WorkbenchChassis } from "../../core/contracts.ts";
import { asSessionRuntime, installRuntimeDrivers } from "./driver.ts";
import { createDialogueRouteHandler } from "./dialogue-route.ts";
import { SessionOrchestrator } from "./engine.ts";
import { createJumpCoordinatorHandler } from "./jump-coordinator.ts";
import { OffPeakGate } from "./offpeak-gate.ts";
import { resolveRoleInheritance } from "./roles.ts";
import { createRecycleRouteHandler } from "./slot-recycle.ts";
import { normalizeModel } from "./state.ts";
import type { SessionOrchestratorOptions } from "./types.ts";

export * from "./coordinator-wake.ts";
export * from "./dialogue-router.ts";
export * from "./dialogue-route.ts";
export * from "./driver.ts";
export * from "./engine.ts";
export * from "./host-bind.ts";
export * from "./jump-coordinator.ts";
export * from "./offpeak-live.ts";
export * from "./offpeak-eval.ts";
export * from "./offpeak-gate.ts";
export * from "./roles.ts";
export * from "./slot-recycle.ts";
export * from "./spawn.ts";
export * from "./state.ts";
export * from "./tickets.ts";
export * from "./turn-receipt.ts";
export * from "./types.ts";

export interface CreateSessionOrchestratorOptions extends SessionOrchestratorOptions {
  /** Optional host runtime for the built-in driver; config.sessionRuntime is the other injection point. */
  hostRuntime?: AgentRuntimeDriver;
}

const ORCHESTRATOR_KEY = Symbol.for("dsh-workbench-v2.session-orchestrator.engine");
type Carrier = Record<symbol, unknown>;

/** Read the session id a host injects through part config (session created / project opened). */
export function injectedSessionId(config: Record<string, unknown> | undefined): string | undefined {
  for (const key of ["sessionId", "hostSessionId"]) {
    const value = config?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** Build the engine and make sure the built-in driver id exists without clobbering host drivers. */
export function createSessionOrchestrator(options: CreateSessionOrchestratorOptions): SessionOrchestrator {
  const host = options.hostRuntime ?? asSessionRuntime(options.config?.sessionRuntime);
  installRuntimeDrivers({
    getRuntimes: () => options.getRuntimes?.() ?? [],
    registerRuntime: options.registerRuntime,
    host,
  });
  return new SessionOrchestrator(options);
}

/** Retrieve the engine mounted on a chassis (used by the kernel entry and black-box harnesses). */
export function getSessionOrchestrator(chassis: WorkbenchChassis): SessionOrchestrator | undefined {
  const value = (chassis as unknown as Carrier)[ORCHESTRATOR_KEY];
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<SessionOrchestrator>;
  return typeof candidate.ensure === "function" && typeof candidate.sync === "function" && typeof candidate.snapshot === "function"
    ? (value as SessionOrchestrator)
    : undefined;
}

const mount = (chassis: WorkbenchChassis, env: PartEnv): void => {
  const engine = createSessionOrchestrator({
    workspaceDir: env.workspaceDir,
    config: env.config,
    timeline: chassis.timeline,
    getRoles: () => chassis.getRoles(),
    getRuntimes: () => chassis.getRuntimes?.() ?? [],
    getWorkerPrepHooks: () => chassis.getWorkerPrepHooks?.() ?? [],
    getBootMemory: () => chassis.getBootMemory?.() ?? Promise.resolve(""),
    readHumanMessages: chassis.readHumanMessages,
    getHostSessionTurnState: chassis.getHostSessionTurnState,
    hasActiveTool: (sid) => Boolean(chassis.getLiveActivity?.()?.[sid]?.activeTool),
    registerRuntime:
      typeof chassis.registerRuntime === "function"
        ? (driver: AgentRuntimeDriver) => chassis.registerRuntime?.(driver)
        : undefined,
    emit: (event, payload) => chassis.emit(event, payload),
    signal: chassis.signal,
  });
  (chassis as unknown as Carrier)[ORCHESTRATOR_KEY] = engine;
  if (chassis.signal.aborted) {
    engine.dispose();
    delete (chassis as unknown as Carrier)[ORCHESTRATOR_KEY];
    return;
  }

  chassis.registerRoute?.(
    "/jump-coordinator",
    createJumpCoordinatorHandler({
      getHostSessionId: () => engine.snapshot().hostSessionId,
      disableOsFocus: env.config?.disableOsWindowFocus === true,
    }),
    { kind: "exact" },
  );

  const workerRoleId = typeof env.config.workerRoleId === "string" && env.config.workerRoleId.trim()
    ? env.config.workerRoleId.trim()
    : "worker.dev";

  const configuredTickets = typeof env.config.ticketsRoot === "string" && env.config.ticketsRoot.trim()
    ? env.config.ticketsRoot.trim()
    : resolveTicketsRoot(env.workspaceDir);
  const gate = new OffPeakGate({
    workspaceDir: env.workspaceDir,
    dshRoot: resolveDshRoot(),
    ticketsRoot: configuredTickets,
    workerRoleId,
    getRoleModel: (roleId) => {
      const resolved = resolveRoleInheritance(roleId, chassis.getRoles());
      return normalizeModel(resolved?.runtime.model) ?? engine.getHostModel();
    },
    getActiveWorkers: () => engine.listActiveWorkers(),
    steerWorker: (sid, rid, msg) => engine.steerWorkerSession(sid, rid, msg),
    stopWorkerForOffPeak: (sid, rid, tid) => engine.pauseWorkerTicketForOffPeak(sid, rid, tid),
    onWakeSync: () => engine.sync(),
    emit: (event, payload) => chassis.emit(event, payload),
    timeline: chassis.timeline,
  });
  engine.setOffPeakGate(gate);
  chassis.contributeState?.("offpeak", () => gate.getSnapshot());
  chassis.registerRoute?.("/offpeak", gate.createRouteHandler(), { kind: "exact" });
  chassis.registerRoute?.(
    "/dialogue",
    createDialogueRouteHandler({
      timeline: chassis.timeline,
      emit: (event, payload) => chassis.emit(event, payload),
    }),
    { kind: "exact" },
  );
  chassis.registerRoute?.("/sessions/recycle", createRecycleRouteHandler(engine), { kind: "exact" });

  const strParam = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  chassis.registerTool({
    name: "wb_orchestrator",
    description:
      "会话编排控制工具：支持单槽原地热替换（recycle，保留隔离工作树与未提交改动并换新会话续跑）与查看编排快照（status）。",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "操作类型：recycle | status", required: true },
      ticketId: { type: "string", description: "目标工单 ID（recycle 时定位对应槽位会话）。" },
      sessionId: { type: "string", description: "目标会话 ID（recycle 时直接指定被替换会话）。" },
      roleId: { type: "string", description: "目标角色 ID（recycle 时按角色查找活跃会话，禁止指定 coordinator）。" },
      reason: { type: "string", description: "热替换原因或断点交接备注（recycle 时写入新会话首条续跑提示）。" },
    },
    async execute(args) {
      const action = strParam(args.action) ?? "status";
      if (action === "recycle") {
        return engine.recycleSession({
          ticketId: strParam(args.ticketId),
          sessionId: strParam(args.sessionId),
          roleId: strParam(args.roleId),
          reason: strParam(args.reason),
        });
      }
      if (action === "status" || action === "snapshot") {
        let companionExtra: Record<string, unknown> = {};
        try {
          const raw = chassis.getStateContributions?.()?.mobileCompanion?.();
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            const rec = raw as Record<string, unknown>;
            const dev = rec.mobileDevice && typeof rec.mobileDevice === "object" && !Array.isArray(rec.mobileDevice)
              ? (rec.mobileDevice as Record<string, unknown>)
              : undefined;
            const companionSummary = rec.companionSummary ?? {
              lanListening: Boolean(rec.lanListening),
              ...(typeof rec.lanPort === "number" ? { lanPort: rec.lanPort } : {}),
              online: Boolean(dev?.online),
              ...(typeof dev?.deviceId === "string" ? { deviceId: dev.deviceId } : {}),
            };
            companionExtra = {
              companionSummary,
              ...(dev?.manifest !== undefined ? { mobileDevice: { manifest: dev.manifest } } : {}),
            };
          }
        } catch { /* isolate optional companion slice */ }
        return { ok: true, ...engine.snapshot(), ...companionExtra };
      }
      throw new Error(`未知的 wb_orchestrator 操作：${action}`);
    },
  });

  const offs = [
    chassis.on("ticket.dispatched", (p) => { engine.resetDialogueForTicket(p); void engine.sync().catch(() => {}); }),
    chassis.on("ticket.released", (p) => { engine.resetDialogueForTicket(p); void engine.sync().catch(() => {}); }),
    chassis.on("ticket.started", (payload) => { engine.resetDialogueForTicket(payload); void engine.handleTicketStarted(payload).catch(() => {}); }),
    chassis.on("ticket.submitted", (p) => { engine.resetDialogueForTicket(p); void engine.sync().catch(() => {}); }),
    chassis.on("ticket.completed", (payload) => { engine.resetDialogueForTicket(payload); void engine.handleTicketCompleted(payload).catch(() => {}); }),
    chassis.on("ticket.reworked", (payload) => { engine.resetDialogueForTicket(payload); void engine.handleRework(payload).catch(() => {}); }),
    chassis.on("worktree.merged", (payload) => { void engine.handleWorktreeMerged(payload).catch(() => {}); }),
    chassis.on("worktree.conflict", (payload) => { void engine.handleWorktreeConflict(payload).catch(() => {}); }),
    chassis.on("qa.reviewed", (payload) => { engine.resetDialogueForTicket(payload); void engine.handleQaReviewed(payload).catch(() => {}); }),
    chassis.on("question.resolved", (payload) => { void engine.handleQuestionResolved(payload).catch(() => {}); }),
    chassis.on("agent.sync", (payload) => { void engine.handleAgentSync(payload).catch(() => {}); }),
    chassis.on("remote.updated", (payload) => {
      const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined;
      if (rec?.paused === true) return;
      if (existsSync(join(env.workspaceDir, ".workbench", "paused"))) return;
      void engine.sync().catch(() => {});
    }),
    chassis.on("ticket.intervene", (payload) => {
      const receipt = engine.handleTicketIntervene(payload).catch((err) => ({
        delivered: false,
        reason: err instanceof Error ? err.message : String(err),
      }));
      if (payload && typeof payload === "object") {
        const ack = (payload as { ack?: unknown }).ack;
        if (typeof ack === "function") ack(receipt);
      }
    }),
  ];

  chassis.signal.addEventListener(
    "abort",
    () => {
      for (const off of offs) off();
      gate.dispose();
      engine.dispose();
      const carrier = chassis as unknown as Carrier;
      if (carrier[ORCHESTRATOR_KEY] === engine) delete carrier[ORCHESTRATOR_KEY];
    },
    { once: true },
  );
};

export const sessionOrchestratorPart: PartDefinition = {
  id: "session-orchestrator",
  name: "会话编排",
  summary:
    "零配置绑定当前 DSH 会话为主控，按槽位并行拉起与热复用执行代理、懒拉起黑盒 QA，默认沿用宿主模型并支持事件直驱。",
  requires: [],
  provides: [
    "bind:session-role",
    "orchestrator:sessions",
    "driver:dsh-session",
    "orchestrator:lazy-qa",
    "route:/jump-coordinator",
    "route:/offpeak",
    "route:/dialogue",
    "route:/sessions/recycle",
    "tool:wb_orchestrator",
  ],
  standalone: true,
  mount,
};
