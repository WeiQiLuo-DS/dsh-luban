/**
 * session-orchestrator: a standalone part that turns one host-injected sessionId
 * into a zero-config coordinator/worker/QA team through the AgentRuntimeDriver contract.
 */
import type { AgentRuntimeDriver, PartDefinition, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import { asSessionRuntime, installRuntimeDrivers } from "./driver.ts";
import { SessionOrchestrator } from "./engine.ts";
import { steerTicketIntervention } from "./intervene.ts";
import type { SessionOrchestratorOptions } from "./types.ts";

export * from "./driver.ts";
export * from "./engine.ts";
export * from "./roles.ts";
export * from "./spawn.ts";
export * from "./state.ts";
export * from "./tickets.ts";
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
  engine.startWatching();
  const workerRoleId = typeof env.config.workerRoleId === "string" && env.config.workerRoleId.trim()
    ? env.config.workerRoleId.trim()
    : "worker.dev";
  const offIntervene = chassis.on("ticket.intervene", (payload) => {
    void steerTicketIntervention(payload, {
      workerRoleId,
      getActiveSession: (roleId) => engine.getActiveSession(roleId),
      getRoles: () => chassis.getRoles(),
      getRuntimes: () => chassis.getRuntimes?.() ?? [],
      timeoutMs: 15_000,
    }).catch(() => {});
  });
  chassis.signal.addEventListener(
    "abort",
    () => {
      offIntervene();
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
    "零配置绑定当前 DSH 会话为主控，按需拉起执行代理与懒拉起黑盒 QA，默认沿用宿主模型并支持插入式可插拔驱动。",
  requires: [],
  provides: [
    "bind:session-role",
    "orchestrator:sessions",
    "driver:dsh-session",
    "orchestrator:lazy-qa",
  ],
  standalone: true,
  mount,
};
