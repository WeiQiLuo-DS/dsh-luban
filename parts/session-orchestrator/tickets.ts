/** Read-only projection of tickets/in-review plus the prompts handed to spawned roles. */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { RoleProvider } from "../../core/contracts.ts";
import type { ReviewTicket } from "./types.ts";

const SAFE_TICKET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function scanReviewTickets(ticketsRoot: string, workspaceDir: string): ReviewTicket[] {
  const dir = join(ticketsRoot, "in-review");
  let names: string[];
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const tickets: ReviewTicket[] = [];
  for (const name of names.filter((entry) => SAFE_TICKET.test(entry)).sort()) {
    const ticketDir = join(dir, name);
    try {
      if (!statSync(ticketDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const ticketPath = join(ticketDir, "ticket.md");
    const guidePath = join(ticketDir, "usage-guide.md");
    tickets.push({
      ticketId: name,
      ticketPath: relative(workspaceDir, ticketPath).replaceAll("\\", "/"),
      usageGuidePath: relative(workspaceDir, guidePath).replaceAll("\\", "/"),
      stamp: `${mtimeOf(ticketPath)}:${mtimeOf(guidePath)}`,
    });
  }
  return tickets;
}

function mtimeOf(path: string): string {
  try {
    return String(statSync(path).mtimeMs);
  } catch {
    return "missing";
  }
}

export function ticketMessage(tickets: readonly ReviewTicket[]): string {
  const lines = ["Tickets awaiting black-box review:"];
  for (const ticket of tickets) {
    lines.push(`- ${ticket.ticketId}`);
    lines.push(`  ticket: ${ticket.ticketPath}`);
    lines.push(`  usage guide: ${ticket.usageGuidePath}`);
  }
  return lines.join("\n");
}

export function rolePrompt(role: RoleProvider, tickets: readonly ReviewTicket[]): string {
  const blocks = [role.promptInjection];
  if (role.rules.length > 0) blocks.push(`Rules:\n${role.rules.map((rule) => `- ${rule}`).join("\n")}`);
  if (tickets.length > 0) blocks.push(ticketMessage(tickets));
  return blocks.join("\n\n");
}
