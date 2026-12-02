/** Read-only HTTP handler returning disk-backed ticket documents and live execution feed. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { LiveActivityEntry, RouteHandler, TimelineReaderWriter } from "../../core/contracts.ts";
import { readTicketMeta, SAFE_ID, TICKET_COLUMNS, type TicketColumn } from "./ticket-packet.ts";

const MAX_DOC_CHARS = 65_536;

type HttpResLike = { statusCode: number; setHeader?: (k: string, v: string) => void; end?: (b?: string) => void };

function readClipped(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    return raw.length <= MAX_DOC_CHARS ? raw : `${raw.slice(0, MAX_DOC_CHARS)}\n\n…（已截断，完整内容见磁盘文件）`;
  } catch {
    return null;
  }
}

function sendJson(res: unknown, status: number, body: unknown): void {
  const httpRes = res as HttpResLike;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}

function findTicket(ticketsRoot: string, ticketId: string): { column: TicketColumn; dir: string } | undefined {
  for (const column of TICKET_COLUMNS) {
    const dir = join(ticketsRoot, column, ticketId);
    if (existsSync(dir) && statSync(dir).isDirectory()) return { column, dir };
  }
  return undefined;
}

export function createTicketDetailHandler(opts: {
  ticketsRoot: string;
  timeline: TimelineReaderWriter;
  getSessionFeed?: (sessionId: string) => LiveActivityEntry[];
}): RouteHandler {
  return ({ res, url }) => {
    const ticketId = (url.searchParams.get("ticketId") ?? "").trim();
    if (!ticketId || !SAFE_ID.test(ticketId)) {
      sendJson(res, 400, { error: `非法的工单主键 ticketId：${ticketId || "(empty)"}` });
      return;
    }
    const found = findTicket(opts.ticketsRoot, ticketId);
    if (!found) {
      sendJson(res, 404, { error: `未知工单：${ticketId}` });
      return;
    }
    const meta = readTicketMeta(found.dir, ticketId, `.workbench/tickets/${found.column}/${ticketId}/ticket.md`);
    const timeline = opts.timeline
      .readAll()
      .filter((ev) => {
        if (ev.topic === ticketId) return true;
        const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : undefined;
        return data?.ticketId === ticketId;
      })
      .slice(-50);
    const rawFeed = meta.workerSessionId ? (opts.getSessionFeed?.(meta.workerSessionId) ?? []) : [];
    const liveFeed = rawFeed.filter((entry) => !entry.ticketId || entry.ticketId === ticketId);

    sendJson(res, 200, {
      ticketId,
      column: found.column,
      meta,
      ticketMd: readClipped(join(found.dir, "ticket.md")),
      usageGuideMd: readClipped(join(found.dir, "usage-guide.md")),
      reviewMd: readClipped(join(found.dir, "review.md")),
      timeline,
      liveFeed,
    });
  };
}
