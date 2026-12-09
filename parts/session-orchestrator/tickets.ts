/** Disk ticket scanner, metadata helpers, recovery summary, and clean Chinese prompts. */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { resolveBlueprintPath, type RoleProvider, type TimelineReaderWriter } from "../../core/contracts.ts";
import type { ReviewTicket } from "./types.ts";

const SAFE_TICKET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const COLUMNS = ["backlog", "in-progress", "in-review", "done"] as const;

export function readTicketMetaRecord(ticketDir: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(readFileSync(join(ticketDir, "meta.json"), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function strField(rec: Record<string, unknown>, key: string): string | undefined {
  const val = rec[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function mtimeOf(path: string): string {
  try {
    return String(statSync(path).mtimeMs);
  } catch {
    return "missing";
  }
}

function mtimeMsOf(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

export function locateTicketDir(
  ticketsRoot: string,
  ticketId: string,
): { column: (typeof COLUMNS)[number]; dir: string } | undefined {
  if (!SAFE_TICKET.test(ticketId)) return undefined;
  for (const column of COLUMNS) {
    const dir = join(ticketsRoot, column, ticketId);
    if (existsSync(dir) && statSync(dir).isDirectory()) return { column, dir };
  }
  return undefined;
}

export function updateTicketMeta(
  ticketsRoot: string,
  workspaceDir: string,
  ticketId: string,
  patch: Record<string, unknown>,
): void {
  const found = locateTicketDir(ticketsRoot, ticketId);
  if (!found) return;
  const metaPath = join(found.dir, "meta.json");
  const current = readTicketMetaRecord(found.dir);
  const next = {
    ...current,
    ...patch,
    ticketId,
    ticketPath: relative(workspaceDir, join(found.dir, "ticket.md")).replaceAll("\\", "/"),
  };
  delete (next as Record<string, unknown>).status;
  const temp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(temp, metaPath);
}

export function moveTicketToInProgress(ticketsRoot: string, workspaceDir: string, ticketId: string): boolean {
  const src = join(ticketsRoot, "backlog", ticketId);
  const dst = join(ticketsRoot, "in-progress", ticketId);
  if (!existsSync(src) || existsSync(dst)) return false;
  mkdirSync(dirname(dst), { recursive: true });
  renameSync(src, dst);
  updateTicketMeta(ticketsRoot, workspaceDir, ticketId, {});
  return true;
}

export function moveTicketToBacklog(ticketsRoot: string, workspaceDir: string, ticketId: string): boolean {
  const src = join(ticketsRoot, "in-progress", ticketId);
  const dst = join(ticketsRoot, "backlog", ticketId);
  if (!existsSync(src) || existsSync(dst)) return false;
  mkdirSync(dirname(dst), { recursive: true });
  renameSync(src, dst);
  updateTicketMeta(ticketsRoot, workspaceDir, ticketId, {});
  return true;
}

function scanColumn(
  ticketsRoot: string,
  workspaceDir: string,
  column: "backlog" | "in-review",
): ReviewTicket[] {
  const dir = join(ticketsRoot, column);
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
    if (column === "backlog" && (!existsSync(ticketPath) || !existsSync(join(ticketDir, "meta.json")))) continue;
    const guidePath = join(ticketDir, "usage-guide.md");
    const reviewMtime = column === "in-review" ? mtimeMsOf(join(ticketDir, "review.md")) : undefined;
    const guideMtime = column === "in-review" ? mtimeMsOf(guidePath) : undefined;
    const meta = readTicketMetaRecord(ticketDir);
    const workDir = strField(meta, "workDir");
    const roleId = strField(meta, "roleId");
    const title = strField(meta, "title");
    const reuseFrom = strField(meta, "reuseFrom");
    const branch = strField(meta, "branch");
    const slotId = strField(meta, "slotId");
    const isolationDriver = strField(meta, "isolationDriver");
    const held = meta.held === true;
    const urgent = meta.urgent === true;
    const skipQa = meta.skipQa === true;
    const tier = strField(meta, "tier");
    const dependsOn = Array.isArray(meta.dependsOn)
      ? meta.dependsOn.filter((d): d is string => typeof d === "string" && d.trim().length > 0).map((d) => d.trim())
      : undefined;
    tickets.push({
      ticketId: name,
      ticketPath: relative(workspaceDir, ticketPath).replaceAll("\\", "/"),
      usageGuidePath: column === "in-review" ? relative(workspaceDir, guidePath).replaceAll("\\", "/") : "",
      ...(roleId ? { roleId } : {}),
      ...(title ? { title } : {}),
      ...(reuseFrom ? { reuseFrom } : {}),
      ...(held ? { held: true } : {}),
      ...(urgent ? { urgent: true } : {}),
      ...(skipQa ? { skipQa: true } : {}),
      ...(tier ? { tier } : {}),
      ...(dependsOn?.length ? { dependsOn } : {}),
      ...(branch ? { branch } : {}),
      ...(slotId ? { slotId } : {}),
      ...(isolationDriver ? { isolationDriver } : {}),
      ...(workDir ? { workDir } : {}),
      ...(reviewMtime !== undefined && (guideMtime === undefined || reviewMtime >= guideMtime)
        ? { reviewFresh: true }
        : {}),
      stamp: column === "backlog"
        ? `backlog:${mtimeOf(ticketPath)}:${reuseFrom ?? ""}:${held ? "1" : "0"}:${urgent ? "1" : "0"}:${dependsOn?.join(",") ?? ""}`
        : `${mtimeOf(ticketPath)}:${mtimeOf(guidePath)}`,
    });
  }
  return tickets;
}

export const scanReviewTickets = (ticketsRoot: string, workspaceDir: string): ReviewTicket[] =>
  scanColumn(ticketsRoot, workspaceDir, "in-review");

export const scanBacklogTickets = (ticketsRoot: string, workspaceDir: string): ReviewTicket[] =>
  existsSync(join(workspaceDir, ".workbench", "paused")) ? [] : scanColumn(ticketsRoot, workspaceDir, "backlog");

export function workerTicketMessage(tickets: readonly ReviewTicket[]): string {
  const lines = [
    "你有新的派发工单待执行（工单已自动置入 in-progress，请通读工单与原型直链，在所属隔离工作区完成实现与校验后调 wb_submit 交卷，切勿向人类弹窗提问）：",
  ];
  for (const ticket of tickets) {
    lines.push(`- ${ticket.ticketId}: ${ticket.ticketPath}${ticket.workDir ? `（隔离工作区：${ticket.workDir}）` : ""}`);
  }
  return lines.join("\n");
}

export function reworkTicketMessage(ticketId: string, reason: string, workDir?: string): string {
  return [
    `工单 ${ticketId} 已退回返工（请继续在原工作区修复并重新调 wb_submit 提交）：`,
    `- 返工原因：${reason}`,
    ...(workDir ? [`- 隔离工作区：${workDir}`] : []),
  ].join("\n");
}

export function ticketMessage(tickets: readonly ReviewTicket[], dreamContext?: string): string {
  const lines = ["以下工单已提交，请执行黑盒验收并调用 wb_review 提交验收结论："];
  for (const ticket of tickets) {
    lines.push(`- ${ticket.ticketId}`);
    lines.push(`  工单文档：${ticket.ticketPath}`);
    lines.push(`  使用说明：${ticket.usageGuidePath}`);
    lines.push("  定稿蓝图：.workbench/blueprint.json");
    if (ticket.workDir) lines.push(`  待验隔离工作区（合入前验收）：${ticket.workDir}`);
  }
  if (dreamContext && dreamContext.trim()) {
    lines.push("");
    lines.push(dreamContext.trim());
  }
  lines.push("");
  lines.push("验收二步法：① 先在隔离工作区真机黑盒实测产物可用性；② 再阅读上述纠偏与 .workbench/blueprint.json，把可复用经验写入 wb_review(lesson)，并在 blueprintCheck 说明是否滑坡或缺少拼图。");
  return lines.join("\n");
}

export function rolePrompt(
  role: RoleProvider,
  tickets: readonly ReviewTicket[],
  extraSummary?: string,
  dreamContext?: string,
): string {
  const blocks = [role.promptInjection];
  if (role.rules.length > 0) blocks.push(`规则：\n${role.rules.map((rule) => `- ${rule}`).join("\n")}`);
  if (extraSummary) blocks.push(extraSummary);
  if (tickets.length > 0) blocks.push(ticketMessage(tickets, dreamContext));
  return blocks.join("\n\n");
}

export function buildDiskRecoveryContext(
  workspaceDir: string,
  ticketsRoot: string,
  timeline: TimelineReaderWriter,
): string {
  let nodeCount = 0;
  const bpPath = resolveBlueprintPath(workspaceDir);
  if (existsSync(bpPath)) {
    try {
      const bp = JSON.parse(readFileSync(bpPath, "utf8")) as { nodes?: unknown[] };
      if (Array.isArray(bp.nodes)) nodeCount = bp.nodes.length;
    } catch { /* ignore */ }
  }
  const all = timeline.readAll();
  const closed = new Set<string>();
  for (const ev of all) {
    if (ev.supersedes) closed.add(ev.supersedes);
    if (typeof ev.data?.closedDraftId === "string" && ev.data.closedDraftId) closed.add(ev.data.closedDraftId);
  }
  const openDrafts = all.filter((ev) => ev.kind === "draft" && !closed.has(ev.id)).length;
  const counts: Record<string, number> = {};
  for (const col of COLUMNS) {
    const dir = join(ticketsRoot, col);
    try {
      counts[col] = existsSync(dir) && statSync(dir).isDirectory()
        ? readdirSync(dir).filter((name) => SAFE_TICKET.test(name)).length
        : 0;
    } catch {
      counts[col] = 0;
    }
  }
  return `磁盘真值摘要：已定稿蓝图节点 ${nodeCount} 个，未关闭草稿 ${openDrafts} 条，工单分布 待派=${counts.backlog} / 施工中=${counts["in-progress"]} / 待验=${counts["in-review"]} / 已完成=${counts.done}。`;
}
