/** Assemble the QA "dreaming context" (ticket appends + timeline decisions + recent human corrections). */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatchContext } from "./worker-dispatch.ts";
import { locateTicketDir } from "./tickets.ts";
import type { ReviewTicket } from "./types.ts";

const MAX_DREAM_CHARS = 2_500;
const APPEND_LINE_RE = /^\[[^\]]+\|\s*\d{4}-\d{2}-\d{2}T[^\]]+\]\s*.+$/;

function readTicketAppends(ticketDir: string): string[] {
  const file = join(ticketDir, "ticket.md");
  if (!existsSync(file)) return [];
  try {
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => APPEND_LINE_RE.test(line.trim()))
      .slice(-8);
  } catch {
    return [];
  }
}

export async function assembleDreamContext(
  tickets: readonly ReviewTicket[],
  ctx: Pick<DispatchContext, "ticketsRoot" | "timeline" | "store" | "readHumanMessages">,
): Promise<string> {
  const sinceIso = ctx.store.getLastDreamAt();
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
  const sections: string[] = [];

  const appendLines: string[] = [];
  for (const t of tickets) {
    const located = locateTicketDir(ctx.ticketsRoot, t.ticketId);
    if (!located) continue;
    for (const line of readTicketAppends(located.dir)) {
      appendLines.push(`- ${t.ticketId}: ${line}`);
    }
  }
  if (appendLines.length > 0) {
    sections.push(`本单人类实时追加记录：\n${appendLines.join("\n")}`);
  }

  const timelineNotes = ctx.timeline
    .readAll()
    .filter((ev) => {
      if (ev.kind !== "decision" && ev.topic !== "intervene") return false;
      const ms = Date.parse(ev.recordedAt);
      return !sinceMs || (Number.isFinite(ms) && ms > sinceMs);
    })
    .slice(-10)
    .map((ev) => `- [${ev.kind}] ${ev.summary}`);
  if (timelineNotes.length > 0) {
    sections.push(`自上次验收以来的决策与纠偏（timeline）：\n${timelineNotes.join("\n")}`);
  }

  const hostSessionId = ctx.store.getHostSessionId();
  if (hostSessionId && ctx.readHumanMessages) {
    try {
      const msgs = await ctx.readHumanMessages(hostSessionId, sinceIso, 1_400);
      if (Array.isArray(msgs) && msgs.length > 0) {
        const formatted = msgs.slice(-8).map((m) => `- (${m.at}) ${m.text}`).join("\n");
        sections.push(`主控会话人类原话增量（供提炼通用教训、剔除“继续/好”等短词）：\n${formatted}`);
      }
    } catch {
      // Optional host reader must never break QA delivery.
    }
  }

  if (sections.length === 0) return "";
  const joined = `【QA 做梦素材包（Dream Context）】\n${sections.join("\n\n")}`;
  return joined.length <= MAX_DREAM_CHARS ? joined : `${joined.slice(0, MAX_DREAM_CHARS - 1)}…`;
}
