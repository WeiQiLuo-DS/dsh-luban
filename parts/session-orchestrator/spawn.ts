/** Resolve one role's driver, spawn exactly one session, and deliver review tickets. */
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
  bind: (sessionId: string, roleId: string, model: RoleModel | undefined) => {
    binding: SessionBinding;
    created: boolean;
  };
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
): SessionFailure {
  return {
    roleId,
    phase,
    message,
    ...(driverId ? { driverId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

export function resolveDriverTarget(roleId: string, ctx: Pick<SpawnContext, "getRoles" | "getRuntimes">): DriverTarget {
  let role: RoleProvider | undefined;
  try {
    role = resolveRoleInheritance(roleId, ctx.getRoles());
  } catch (error) {
    return { failure: failure(roleId, "role", messageOf(error)) };
  }
  if (!role) return { failure: failure(roleId, "role", `Role "${roleId}" is not registered.`) };
  const configuredDriver = role.runtime.driver;
  const driverId =
    typeof configuredDriver === "string" && configuredDriver.trim() ? configuredDriver.trim() : BUILTIN_DRIVER_ID;
  const driver = ctx.getRuntimes().find((candidate) => candidate.id === driverId);
  if (!driver) {
    return {
      failure: failure(roleId, "driver", `Runtime driver "${driverId}" for role "${roleId}" is not registered.`, driverId),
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
): Promise<SessionFailure | undefined> {
  try {
    const body = kind === "worker" ? workerTicketMessage(tickets) : ticketMessage(tickets);
    const response = await withTimeout(
      driver.send(sessionId, body, mode),
      timeoutMs,
      () => `Ticket notification timed out after ${timeoutMs}ms for role "${roleId}".`,
    );
    if (response && response.accepted === false) {
      return failure(roleId, "notify", `Runtime driver "${driverId}" did not accept the ticket notification for ${roleId}.`, driverId, sessionId);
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

export async function spawnRoleSession(
  roleId: string,
  tickets: readonly ReviewTicket[],
  ctx: SpawnContext,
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
      () => `Runtime driver "${driverId}" availability check timed out after ${ctx.timeoutMs}ms for role "${roleId}".`,
    );
  } catch (error) {
    return { created: false, failures: [failure(roleId, "available", messageOf(error), driverId)] };
  }
  if (!available) {
    return {
      created: false,
      failures: [failure(roleId, "available", `Runtime driver "${driverId}" is unavailable for role "${roleId}".`, driverId)],
    };
  }
  const tools: { allow?: string[]; deny?: string[] } = {};
  if (role.tools.allow?.length) tools.allow = [...role.tools.allow];
  if (role.tools.deny?.length) tools.deny = [...role.tools.deny];
  let handle: AgentSessionHandle;
  try {
    handle = await withTimeout(
      driver.spawn({
        roleId,
        title: role.name,
        cwd: ctx.cwd,
        systemPrompt: rolePrompt(role, tickets),
        ...(model ? { model: { ...model } } : {}),
        ...(Object.keys(tools).length > 0 ? { tools } : {}),
      }),
      ctx.timeoutMs,
      () => `Runtime driver "${driverId}" timed out after ${ctx.timeoutMs}ms while spawning role "${roleId}".`,
    );
  } catch (error) {
    return { created: false, failures: [failure(roleId, "spawn", messageOf(error), driverId)] };
  }
  const sessionId = typeof handle?.sessionId === "string" ? handle.sessionId.trim() : "";
  if (!sessionId) {
    return {
      created: false,
      failures: [failure(roleId, "spawn", `Runtime driver "${driverId}" returned no session id for role "${roleId}".`, driverId)],
    };
  }
  let binding: SessionBinding;
  let created: boolean;
  try {
    ({ binding, created } = ctx.bind(sessionId, roleId, model));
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
  };
  if (tickets.length > 0) {
    const deliveryFailure = await notifyTickets(driver, driverId, roleId, sessionId, tickets, ctx.timeoutMs);
    if (deliveryFailure) failures.push(deliveryFailure);
  }
  return { record, created, failures };
}
