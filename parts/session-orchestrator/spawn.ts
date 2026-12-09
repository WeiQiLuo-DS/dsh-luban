/** Resolve one role's driver, spawn a session, and deliver tickets. */
import type { AgentRuntimeDriver, AgentSessionHandle, RoleProvider } from "../../core/contracts.ts";
import { BUILTIN_DRIVER_ID, withTimeout } from "./driver.ts";
import { resolveRoleInheritance } from "./roles.ts";
import { normalizeModel, type RoleModel, type SessionBinding } from "./state.ts";
import { rolePrompt, ticketMessage, workerTicketMessage } from "./tickets.ts";
import type { ReviewTicket, SessionFailure, SessionRecord } from "./types.ts";

export interface SpawnContext {
  getRoles: () => RoleProvider[];
  getRuntimes: () => AgentRuntimeDriver[];
  hostModel: () => RoleModel | undefined;
  cwd: string;
  timeoutMs: number;
  turnTimeoutMs?: number;
  getBootMemory?: () => Promise<string>;
  bind: (
    sessionId: string,
    roleId: string,
    model: RoleModel | undefined,
    extra?: Partial<Omit<SessionBinding, "roleId" | "model" | "boundAt">>,
  ) => { binding: SessionBinding; created: boolean };
  save: () => string | undefined;
}

export type DriverTarget =
  | { role: RoleProvider; driver: AgentRuntimeDriver; driverId: string }
  | { failure: SessionFailure };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(
  roleId: string,
  phase: SessionFailure["phase"],
  message: string,
  driverId?: string,
  sessionId?: string,
  ticketId?: string,
): SessionFailure {
  return {
    roleId,
    phase,
    message,
    ...(driverId ? { driverId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(ticketId ? { ticketId } : {}),
  };
}

export function resolveDriverTarget(roleId: string, ctx: Pick<SpawnContext, "getRoles" | "getRuntimes">): DriverTarget {
  let role: RoleProvider | undefined;
  try {
    role = resolveRoleInheritance(roleId, ctx.getRoles());
  } catch (error) {
    return { failure: failure(roleId, "role", messageOf(error)) };
  }
  if (!role) return { failure: failure(roleId, "role", `角色 "${roleId}" 未注册`) };
  const configuredDriver = role.runtime.driver;
  const driverId =
    typeof configuredDriver === "string" && configuredDriver.trim() ? configuredDriver.trim() : BUILTIN_DRIVER_ID;
  const driver = ctx.getRuntimes().find((candidate) => candidate.id === driverId);
  if (!driver) {
    return {
      failure: failure(roleId, "driver", `角色 "${roleId}" 所需的运行时驱动 "${driverId}" 未注册`, driverId),
    };
  }
  return { role, driver, driverId };
}

export async function notifyTickets(
  driver: AgentRuntimeDriver,
  driverId: string,
  roleId: string,
  sessionId: string,
  tickets: readonly ReviewTicket[],
  timeoutMs: number,
  mode: "queue" | "steer" = "steer",
  kind: "qa" | "worker" = "qa",
  customMessage?: string,
): Promise<SessionFailure | undefined> {
  try {
    const body = customMessage ?? (kind === "worker" ? workerTicketMessage(tickets) : ticketMessage(tickets));
    const response = await withTimeout(
      driver.send(sessionId, body, mode),
      timeoutMs,
      () => `向角色 "${roleId}" 发送工单通知超时（${timeoutMs}ms）`,
    );
    if (response && response.accepted === false) {
      return failure(roleId, "notify", `运行时驱动 "${driverId}" 拒绝接收 ${roleId} 的工单通知`, driverId, sessionId);
    }
    return undefined;
  } catch (error) {
    return failure(roleId, "notify", messageOf(error), driverId, sessionId);
  }
}

export interface SpawnOutcome {
  record?: SessionRecord;
  created: boolean;
  failures: SessionFailure[];
}

export interface SpawnOverrides {
  cwd?: string;
  title?: string;
  extraSummary?: string;
  slotFields?: Partial<Omit<SessionBinding, "roleId" | "model" | "boundAt">>;
  notifyKind?: "qa" | "worker";
  notifyMode?: "queue" | "steer";
  notifyMessage?: string;
  sendTimeoutMs?: number;
  skipNotify?: boolean;
}

export async function spawnRoleSession(
  roleId: string,
  tickets: readonly ReviewTicket[],
  ctx: SpawnContext,
  overrides: SpawnOverrides = {},
): Promise<SpawnOutcome> {
  const target = resolveDriverTarget(roleId, ctx);
  if ("failure" in target) return { created: false, failures: [target.failure] };
  const { role, driver, driverId } = target;
  const model = normalizeModel(role.runtime.model) ?? ctx.hostModel();
  let available: boolean;
  try {
    available = await withTimeout(
      Promise.resolve(driver.isAvailable()),
      ctx.timeoutMs,
      () => `检测运行时驱动 "${driverId}" 可用性超时（${ctx.timeoutMs}ms）`,
    );
  } catch (error) {
    return { created: false, failures: [failure(roleId, "available", messageOf(error), driverId)] };
  }
  if (!available) {
    return {
      created: false,
      failures: [failure(roleId, "available", `运行时驱动 "${driverId}" 当前不可用（角色 ${roleId}）`, driverId)],
    };
  }
  const tools: { allow?: string[]; deny?: string[] } = {};
  if (role.tools.allow?.length) tools.allow = [...role.tools.allow];
  if (role.tools.deny?.length) tools.deny = [...role.tools.deny];
  let bootMemory = "";
  if (ctx.getBootMemory) {
    try {
      const raw = (await ctx.getBootMemory()).trim();
      bootMemory = raw.length <= 2_000 ? raw : `${raw.slice(0, 1_999)}…`;
    } catch { /* best-effort */ }
  }
  const combinedExtra = [overrides.extraSummary?.trim(), bootMemory].filter(Boolean).join("\n\n") || undefined;
  let handle: AgentSessionHandle;
  try {
    handle = await withTimeout(
      driver.spawn({
        roleId,
        title: overrides.title ?? role.name,
        cwd: overrides.cwd ?? ctx.cwd,
        systemPrompt: rolePrompt(role, overrides.notifyKind === "worker" ? [] : tickets, combinedExtra),
        ...(model ? { model: { ...model } } : {}),
        ...(Object.keys(tools).length > 0 ? { tools } : {}),
      }),
      ctx.timeoutMs,
      () => `拉起角色 "${roleId}" 超时（${ctx.timeoutMs}ms，驱动 ${driverId}）`,
    );
  } catch (error) {
    return { created: false, failures: [failure(roleId, "spawn", messageOf(error), driverId)] };
  }
  const sessionId = typeof handle?.sessionId === "string" ? handle.sessionId.trim() : "";
  if (!sessionId) {
    return {
      created: false,
      failures: [failure(roleId, "spawn", `运行时驱动 "${driverId}" 未返回有效 sessionId`, driverId)],
    };
  }
  let binding: SessionBinding;
  let created: boolean;
  try {
    ({ binding, created } = ctx.bind(sessionId, roleId, model, { driverId, ...(overrides.slotFields ?? {}) }));
  } catch (error) {
    return { created: false, failures: [failure(roleId, "bind", messageOf(error), driverId, sessionId)] };
  }
  const failures: SessionFailure[] = [];
  if (created) {
    const saveError = ctx.save();
    if (saveError) failures.push(failure(roleId, "state", saveError, driverId, sessionId));
  }
  const record: SessionRecord = {
    roleId: binding.roleId,
    sessionId,
    driverId,
    model: binding.model ? { ...binding.model } : null,
    ...(binding.slotId ? { slotId: binding.slotId } : {}),
    ...(binding.slotDir ? { slotDir: binding.slotDir } : {}),
    ...(binding.status ? { status: binding.status } : {}),
    ...(binding.activeTicketId ? { activeTicketId: binding.activeTicketId } : {}),
  };
  if (tickets.length > 0 && !overrides.skipNotify) {
    const sendTimeout =
      overrides.sendTimeoutMs ??
      ctx.turnTimeoutMs ??
      (ctx.timeoutMs > 0 && ctx.timeoutMs < 5_000 ? ctx.timeoutMs : 30 * 60_000);
    const deliveryFailure = await notifyTickets(
      driver,
      driverId,
      roleId,
      sessionId,
      tickets,
      sendTimeout,
      overrides.notifyMode ?? "steer",
      overrides.notifyKind ?? "qa",
      overrides.notifyMessage,
    );
    if (deliveryFailure) failures.push(deliveryFailure);
  }
  return { record, created, failures };
}
