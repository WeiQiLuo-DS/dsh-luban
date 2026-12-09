/** Target addressing helpers for bidirectional workbench dialogue. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RoleProvider } from "../../core/contracts.ts";
import { isBroadcastAddress, isHumanAddress, normalizeAddressToken, stripAtPrefix } from "../../core/pulse-hooks.ts";
import { spawnRoleSession, type SpawnContext } from "./spawn.ts";
import type { SessionStateStore } from "./state.ts";
import { locateTicketDir, readTicketMetaRecord, updateTicketMeta } from "./tickets.ts";
import type { SessionRecord } from "./types.ts";

const TICKET_RE = /^t-\d+$/i;

export interface DialogueTarget {
  sessionId: string;
  roleId: string;
  ticketId?: string;
  ticketContext?: string;
}

export interface TargetResolutionDeps {
  workspaceDir: string;
  ticketsRoot: string;
  workerRoleId: string;
  qaRoleId: string;
  store: SessionStateStore;
  getRoles: () => RoleProvider[];
  spawnContext: () => SpawnContext;
  announceSpawn: (record: SessionRecord, source: string) => void;
}

export function strField(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function readTicketSnippet(dir: string): string {
  try {
    const file = join(dir, "ticket.md");
    if (!existsSync(file)) return "";
    const raw = readFileSync(file, "utf8").trim();
    return raw.length <= 600 ? raw : `${raw.slice(0, 599)}…`;
  } catch {
    return "";
  }
}

export function findTicketWorker(
  deps: Pick<TargetResolutionDeps, "store" | "ticketsRoot">,
  ticketId: string,
): { sessionId: string; roleId: string } | undefined {
  const active = deps.store.findActiveWorkerForTicket(ticketId) ?? deps.store.findWorkerByTicket(ticketId);
  if (active) return { sessionId: active.sessionId, roleId: active.binding.roleId };
  const located = locateTicketDir(deps.ticketsRoot, ticketId);
  if (!located) return undefined;
  const sid = strField(readTicketMetaRecord(located.dir).workerSessionId);
  const bound = sid ? deps.store.getSession(sid) : undefined;
  return bound ? { sessionId: sid, roleId: bound.roleId } : undefined;
}

export async function spawnDialogueRole(
  deps: TargetResolutionDeps,
  roleId: string,
  ticketId?: string,
  extraSummary?: string,
  cwd?: string,
): Promise<DialogueTarget | undefined> {
  const slotFields = roleId.startsWith("worker")
    ? {
        status: "idle" as const,
        slotId: deps.store.nextSlotId(deps.workspaceDir),
        completedTickets: [] as string[],
        pendingQueue: [] as string[],
        ...(ticketId ? { activeTicketId: ticketId } : {}),
      }
    : undefined;
  const outcome = await spawnRoleSession(roleId, [], deps.spawnContext(), {
    skipNotify: true,
    ...(cwd && existsSync(cwd) ? { cwd } : {}),
    ...(extraSummary ? { extraSummary } : {}),
    ...(slotFields ? { slotFields } : {}),
  });
  if (!outcome.record) return undefined;
  if (outcome.created) deps.announceSpawn(outcome.record, ticketId ? "dialogue-ticket" : "dialogue-lazy");
  if (ticketId) updateTicketMeta(deps.ticketsRoot, deps.workspaceDir, ticketId, { workerSessionId: outcome.record.sessionId });
  return {
    sessionId: outcome.record.sessionId,
    roleId: outcome.record.roleId,
    ...(ticketId ? { ticketId } : {}),
    ...(extraSummary ? { ticketContext: extraSummary } : {}),
  };
}

function isSelfTarget(targetSid: string, targetRoleId: string, actor: string, fromSid?: string): boolean {
  if (fromSid && targetSid === fromSid) return true;
  const rawActor = stripAtPrefix(actor);
  if (rawActor && rawActor === targetSid) return true;
  const normActor = normalizeAddressToken(actor);
  return normActor === "coordinator" && targetRoleId === "coordinator" && !fromSid;
}

export async function resolveDialogueTargetsList(
  deps: TargetResolutionDeps,
  to: string | undefined,
  sender: { actor: string; fromSessionId?: string; fromRole?: string; isHuman: boolean },
): Promise<DialogueTarget[]> {
  const rawNoAt = stripAtPrefix(to);
  const token = rawNoAt.toLowerCase();
  if (!token || isHumanAddress(token)) return [];
  const sessions = deps.store.snapshot();
  const out: DialogueTarget[] = [];
  const pushIfNew = (item: DialogueTarget) => {
    if (!item.sessionId || item.sessionId.startsWith("external:")) return;
    if (isSelfTarget(item.sessionId, item.roleId, sender.actor, sender.fromSessionId)) return;
    if (!out.some((x) => x.sessionId === item.sessionId)) out.push(item);
  };

  if (isBroadcastAddress(token)) {
    const hostSid = deps.store.getHostSessionId();
    if (hostSid) pushIfNew({ sessionId: hostSid, roleId: "coordinator" });
    for (const [sid, b] of Object.entries(sessions)) {
      pushIfNew({ sessionId: sid, roleId: b.roleId, ...(b.activeTicketId ? { ticketId: b.activeTicketId } : {}) });
    }
    return out;
  }
  if (token === "coordinator") {
    const hostSid = deps.store.getHostSessionId();
    if (hostSid) pushIfNew({ sessionId: hostSid, roleId: "coordinator" });
    return out;
  }
  if (token === "qa" || token.startsWith("qa.")) {
    const match = token === "qa"
      ? (deps.store.findForRole(deps.qaRoleId) ??
        Object.entries(sessions).map(([sessionId, binding]) => ({ sessionId, binding })).find((e) => e.binding.roleId === "qa" || e.binding.roleId.startsWith("qa.")))
      : deps.store.findForRole(token);
    if (match) {
      pushIfNew({ sessionId: match.sessionId, roleId: match.binding.roleId });
      return out;
    }
    const fromQa = normalizeAddressToken(sender.fromRole).startsWith("qa") || normalizeAddressToken(sender.actor).startsWith("qa");
    const canSpawnQa = sender.isHuman || normalizeAddressToken(sender.fromRole) === "coordinator" || normalizeAddressToken(sender.actor) === "coordinator" || normalizeAddressToken(sender.fromRole).startsWith("worker") || normalizeAddressToken(sender.actor).startsWith("worker");
    if (!fromQa && canSpawnQa) {
      const desiredRole = token === "qa" ? deps.qaRoleId : (deps.getRoles().some((r) => r.id === token) ? token : deps.qaRoleId);
      const spawned = await spawnDialogueRole(deps, desiredRole);
      if (spawned) pushIfNew(spawned);
    }
    return out;
  }
  if (TICKET_RE.test(token)) {
    const ticketId = token.toUpperCase();
    const located = locateTicketDir(deps.ticketsRoot, ticketId);
    const snippet = located ? readTicketSnippet(located.dir) : "";
    const existing = findTicketWorker(deps, ticketId);
    if (existing) {
      pushIfNew({ ...existing, ticketId, ...(snippet ? { ticketContext: snippet } : {}) });
      return out;
    }
    if (located) {
      const meta = readTicketMetaRecord(located.dir);
      const roleId = strField(meta.assigneeRole) || strField(meta.roleId) || deps.workerRoleId;
      const spawned = await spawnDialogueRole(deps, roleId, ticketId, snippet, strField(meta.workDir) || undefined);
      if (spawned) pushIfNew(spawned);
    }
    return out;
  }
  if (token === "worker" || token.startsWith("worker.")) {
    for (const [sid, b] of Object.entries(sessions)) {
      const rid = b.roleId.toLowerCase();
      if (token === "worker" ? (rid === "worker" || rid.startsWith("worker.")) : rid === token) {
        pushIfNew({ sessionId: sid, roleId: b.roleId, ...(b.activeTicketId ? { ticketId: b.activeTicketId } : {}) });
      }
    }
    if (out.length === 0 && token.startsWith("worker.") && (sender.isHuman || normalizeAddressToken(sender.fromRole) === "coordinator" || normalizeAddressToken(sender.actor) === "coordinator")) {
      const spawned = await spawnDialogueRole(deps, token);
      if (spawned) pushIfNew(spawned);
    }
    return out;
  }
  const exact = sessions[rawNoAt];
  if (exact) pushIfNew({ sessionId: rawNoAt, roleId: exact.roleId, ...(exact.activeTicketId ? { ticketId: exact.activeTicketId } : {}) });
  return out;
}
