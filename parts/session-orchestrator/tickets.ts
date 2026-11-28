/** Read-only projection of tickets/in-review plus the prompts handed to spawned roles. */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { RoleProvider } from "../../core/contracts.ts";
import type { ReviewTicket } from "./types.ts";

const SAFE_TICKET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function readTicketWorkDir(ticketDir: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(ticketDir, "meta.json"), "utf8")) as { workDir?: unknown };
    return typeof raw.workDir === "string" && raw.workDir.trim() ? raw.workDir.trim() : undefined;
  } catch {
    return undefined;
  }
}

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
    const workDir = readTicketWorkDir(ticketDir);
    tickets.push({
      ticketId: name,
      ticketPath: relative(workspaceDir, ticketPath).replaceAll("\\", "/"),
      usageGuidePath: relative(workspaceDir, guidePath).replaceAll("\\", "/"),
      ...(workDir ? { workDir } : {}),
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

export function scanBacklogTickets(ticketsRoot: string, workspaceDir: string): ReviewTicket[] {
  const dir = join(ticketsRoot, "backlog");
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
    if (!existsSync(ticketPath)) continue;
    tickets.push({
      ticketId: name,
      ticketPath: relative(workspaceDir, ticketPath).replaceAll("\\", "/"),
      usageGuidePath: "",
      stamp: `backlog:${mtimeOf(ticketPath)}`,
    });
  }
  return tickets;
}

export function workerTicketMessage(tickets: readonly ReviewTicket[]): string {
  const lines = [
    "你有新的派发工单待执行（你对代码现场拥有实现主权，请先通读工单与其中的原型直链，先调 wb_ticket(action='start') 接单，完成后跑通校验并调 wb_submit 交卷，切勿直接向人类弹窗提问）：",
  ];
  for (const ticket of tickets) {
    lines.push(`- ${ticket.ticketId}: ${ticket.ticketPath}${ticket.workDir ? ` (隔离工作区: ${ticket.workDir})` : ""}`);
  }
  return lines.join("\n");
}

export function ticketMessage(tickets: readonly ReviewTicket[]): string {
  const lines = [
    "Tickets awaiting black-box review (临时黑盒探针请优先写入系统临时目录 %TEMP% 或使用内联命令，避免污染工程仓；若遇第三方写闸门阻拦请立即改内联或上报主控，切勿空转填表):",
  ];
  for (const ticket of tickets) {
    lines.push(`- ${ticket.ticketId}`);
    lines.push(`  ticket: ${ticket.ticketPath}`);
    lines.push(`  usage guide: ${ticket.usageGuidePath}`);
    if (ticket.workDir) lines.push(`  worktree (verify before merge): ${ticket.workDir}`);
  }
  return lines.join("\n");
}

export function rolePrompt(role: RoleProvider, tickets: readonly ReviewTicket[]): string {
  const blocks = [role.promptInjection];
  if (role.rules.length > 0) blocks.push(`Rules:\n${role.rules.map((rule) => `- ${rule}`).join("\n")}`);
  if (tickets.length > 0) blocks.push(ticketMessage(tickets));
  return blocks.join("\n\n");
}
