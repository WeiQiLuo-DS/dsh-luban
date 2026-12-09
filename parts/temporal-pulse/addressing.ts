import type { TimelineEvent } from "../../core/contracts.ts";
import {
  matchRecipient,
  normalizeAddressToken,
  type RecipientIdentity,
} from "../../core/pulse-hooks.ts";

export {
  isBroadcastAddress,
  isHumanAddress,
  matchRecipient,
  normalizeAddressToken,
  stripAtPrefix,
  type RecipientIdentity,
} from "../../core/pulse-hooks.ts";

export type SyncRecipientContext = RecipientIdentity;

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function normalizeRecipient(target: string | RecipientIdentity): {
  cursorKey: string;
  identity: RecipientIdentity;
} {
  if (typeof target === "string") {
    const clean = target.trim();
    return {
      cursorKey: clean || "default",
      identity: clean ? { sessionId: clean, actor: clean } : {},
    };
  }
  const sessionId = target.sessionId?.trim() || "";
  const actor = target.actor?.trim() || "";
  const role = target.role?.trim() || "";
  const roleId = target.roleId?.trim() || "";
  const ticketId = target.ticketId?.trim() || "";
  const cursorKey = sessionId || actor || roleId || role || ticketId || "default";
  return {
    cursorKey,
    identity: { sessionId, actor, role, roleId, ...(ticketId ? { ticketId } : {}) },
  };
}

export function isRelevantSync(event: TimelineEvent, recipient: RecipientIdentity): boolean {
  if (event.kind !== "sync") return false;
  const senderSid = typeof event.data?.fromSessionId === "string" ? event.data.fromSessionId.trim() : "";
  if (senderSid && recipient.sessionId && senderSid === recipient.sessionId.trim()) return false;
  const sender = normalizeAddressToken(event.actor);
  const selfTokens = [recipient.sessionId, recipient.actor].filter(Boolean).map(normalizeAddressToken);
  if (sender && selfTokens.includes(sender)) return false;
  return matchRecipient(event.to, recipient);
}

export function renderSyncEvent(event: TimelineEvent): string {
  const to = event.to ? ` to="${escapeXml(event.to)}"` : "";
  const ticketId = typeof event.data?.ticketId === "string" && event.data.ticketId.trim()
    ? ` ticketId="${escapeXml(event.data.ticketId.trim())}"`
    : "";
  const urgent = event.data?.urgent === true ? ' urgent="true"' : "";
  const needDecision = event.data?.needDecision === true ? ' needDecision="true"' : "";
  return (
    `<event seq="${event.seq}" kind="${event.kind}" actor="${escapeXml(event.actor)}"` +
    `${to} topic="${escapeXml(event.topic)}"${ticketId}${urgent}${needDecision}>${escapeXml(event.summary)}</event>`
  );
}
