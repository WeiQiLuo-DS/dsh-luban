/** Push human live interventions directly into the worker session actively handling that ticket. */
import type { AgentRuntimeDriver, RoleProvider } from "../../core/contracts.ts";
import { resolveDriverTarget } from "./spawn.ts";

export interface SteerInterventionDeps {
  workerRoleId: string;
  getSessionForTicket: (ticketId: string) => { sessionId: string; roleId: string } | undefined;
  getRoles: () => RoleProvider[];
  getRuntimes: () => AgentRuntimeDriver[];
  timeoutMs: number;
}

export async function steerTicketIntervention(
  payload: unknown,
  deps: SteerInterventionDeps,
): Promise<{ delivered: boolean; sessionId?: string; reason?: string }> {
  if (!payload || typeof payload !== "object") return { delivered: false, reason: "empty-payload" };
  const rec = payload as Record<string, unknown>;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  const text = typeof rec.text === "string" ? rec.text.trim() : "";
  if (!ticketId || !text) return { delivered: false, reason: "missing-fields" };

  const worker = deps.getSessionForTicket(ticketId);
  if (!worker) return { delivered: false, reason: "no-active-worker" };

  const targetRoleId = worker.roleId || (typeof rec.roleId === "string" && rec.roleId.trim()) || deps.workerRoleId;
  const target = resolveDriverTarget(targetRoleId, {
    getRoles: deps.getRoles,
    getRuntimes: deps.getRuntimes,
  });
  if ("failure" in target) return { delivered: false, sessionId: worker.sessionId, reason: target.failure.message };

  const at = typeof rec.at === "string" && rec.at ? rec.at : new Date().toISOString();
  const prefix = typeof rec.prefix === "string" && rec.prefix.trim() ? rec.prefix.trim() : "用户实时干预";
  const msg = `[${prefix} | ${ticketId} | ${at}]\n${text}\n（已原文追加到 ${String(rec.ticketPath ?? "ticket.md")}，请立即按此最新要求调整当前施工。）`;
  try {
    const res = await target.driver.send(worker.sessionId, msg, "steer");
    if (res?.accepted === false) {
      return { delivered: false, sessionId: worker.sessionId, reason: "执行代理拒绝接收实时干预" };
    }
    return { delivered: true, sessionId: worker.sessionId };
  } catch (err) {
    return {
      delivered: false,
      sessionId: worker.sessionId,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
