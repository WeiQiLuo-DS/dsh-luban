/** HTTP route `/api/workbench-v2/dialogue`: GET filtered dialogue history, POST async bidirectional chat. */
import type { HttpRouteContext, TimelineEvent, TimelineReaderWriter } from "../../core/contracts.ts";
import { isBroadcastAddress, matchRecipient, normalizeAddressToken, stripAtPrefix } from "../../core/pulse-hooks.ts";

export interface DialogueRouteDeps {
  timeline: TimelineReaderWriter;
  emit: (event: string, payload: unknown) => void;
}

type HttpReq = { method?: string; body?: unknown; [Symbol.asyncIterator]?: () => AsyncIterator<unknown> };
type HttpRes = { statusCode?: number; setHeader?: (k: string, v: string) => void; end?: (b?: string) => void };

function sendJson(res: unknown, status: number, body: unknown): void {
  const httpRes = res as HttpRes;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}

async function readJsonBody(req: HttpReq): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  if (typeof req[Symbol.asyncIterator] !== "function") return {};
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<unknown>) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > 256 * 1024) throw new Error("请求体超过上限");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function normalizeTarget(rawTarget: unknown, ticketId?: string): string {
  const raw = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (!raw) return ticketId ? `@${ticketId}` : "@coordinator";
  const clean = stripAtPrefix(raw);
  const low = clean.toLowerCase();
  if (low === "broadcast" || low === "all") return "@all";
  return raw.startsWith("@") ? raw : `@${clean}`;
}

function matchesDialogueFilter(ev: TimelineEvent, targetFilter: string, ticketFilter: string): boolean {
  if (ev.kind !== "sync") return false;
  if (ticketFilter) {
    const evTicket = typeof ev.data?.ticketId === "string" ? ev.data.ticketId.trim().toLowerCase() : "";
    const toTok = normalizeAddressToken(ev.to);
    if (evTicket !== ticketFilter && toTok !== ticketFilter) return false;
  }
  if (targetFilter && !isBroadcastAddress(targetFilter)) {
    const tNorm = normalizeAddressToken(targetFilter);
    const toNorm = normalizeAddressToken(ev.to);
    const actorNorm = normalizeAddressToken(ev.actor);
    const isTicketTarget = /^t-\d+$/i.test(tNorm);
    const recipientMatch = matchRecipient(ev.to, {
      roleId: tNorm,
      actor: tNorm,
      sessionId: stripAtPrefix(targetFilter),
      ...(isTicketTarget ? { ticketId: tNorm } : {}),
    });
    if (toNorm !== tNorm && actorNorm !== tNorm && !recipientMatch) return false;
  }
  return true;
}

export function createDialogueRouteHandler(deps: DialogueRouteDeps): (ctx: HttpRouteContext) => Promise<void> {
  return async ({ req, res, url }) => {
    const httpReq = req as HttpReq;
    const method = String(httpReq.method || "GET").toUpperCase();
    if (method === "GET") {
      const targetFilter = url.searchParams.get("target")?.trim() || "";
      const ticketFilter = url.searchParams.get("ticketId")?.trim().toLowerCase() || "";
      const rawLimit = Number(url.searchParams.get("limit") ?? "50");
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
      const items = deps.timeline
        .readAll()
        .filter((ev) => matchesDialogueFilter(ev, targetFilter, ticketFilter))
        .slice(-limit);
      sendJson(res, 200, { ok: true, items });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: `Method ${method} not allowed` });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(httpReq);
    } catch {
      sendJson(res, 400, { ok: false, error: "非法 JSON 请求体" });
      return;
    }
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) {
      sendJson(res, 400, { ok: false, error: "dialogue 需要非空的 message 内容" });
      return;
    }
    const ticketId = typeof body.ticketId === "string" && body.ticketId.trim() ? body.ticketId.trim() : undefined;
    const urgent = typeof body.urgent === "boolean" ? body.urgent : undefined;
    const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "human";
    const normalizedTarget = normalizeTarget(body.target, ticketId);
    const data: Record<string, unknown> = {
      ...(ticketId ? { ticketId } : {}),
      ...(urgent !== undefined ? { urgent } : {}),
      fromRole: actor,
    };
    const event = deps.timeline.append({
      kind: "sync",
      topic: "dialogue.chat",
      actor,
      to: normalizedTarget,
      summary: message,
      data,
    });
    deps.emit("agent.sync", {
      ...event,
      actor,
      fromRole: actor,
      to: normalizedTarget,
      topic: "dialogue.chat",
      message,
      ...(ticketId ? { ticketId } : {}),
      ...(urgent !== undefined ? { urgent } : {}),
      data,
      ts: event.recordedAt,
    });
    sendJson(res, 200, {
      ok: true,
      target: normalizedTarget,
      ...(ticketId ? { ticketId } : {}),
      queued: true,
      seq: event.seq,
    });
  };
}
