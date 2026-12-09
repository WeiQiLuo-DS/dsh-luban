import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TimelineReaderWriter } from "../../core/contracts.ts";
import { BlueprintStore, validateNode, type BlueprintNode } from "./blueprint.ts";

/** A prototype preview reference embedded verbatim into a worker packet. */
export interface PreviewRef { versionId: string; filePath: string; label?: string; approved?: boolean; }
export interface CompilePacketInput { node: BlueprintNode; roleId: string; title?: string; task?: string; principles?: string[]; previewRef?: string | PreviewRef; extraNote?: string; }
export type TicketTier = "standard" | "errand_no_qa";
export interface DispatchInput { nodeId: string; roleId?: string; title?: string; task?: string; extraNote?: string; actor?: string; previewRef?: string | PreviewRef; reuseFrom?: string; hold?: boolean; urgent?: boolean; dependsOn?: string[]; skipQa?: boolean; tier?: TicketTier; }
export interface QuickDispatchInput { title: string; goal: string; roleId?: string; verifyHint?: string; extraNote?: string; actor?: string; reuseFrom?: string; hold?: boolean; urgent?: boolean; dependsOn?: string[]; skipQa?: boolean; tier?: TicketTier; }
export interface TicketMeta {
  ticketId: string;
  nodeId: string;
  title: string;
  roleId: string;
  actor: string;
  createdAt: string;
  ticketPath: string;
  quick?: boolean;
  skipQa?: boolean;
  tier?: TicketTier;
  reuseFrom?: string;
  hold?: boolean;
  held?: boolean;
  urgent?: boolean;
  dependsOn?: string[];
  reworkCount?: number;
  workDir?: string;
  branch?: string;
  slotId?: string;
  isolationDriver?: string;
  workerSessionId?: string;
}
export interface TicketCard {
  ticketId: string;
  nodeId: string;
  title: string;
  roleId: string;
  createdAt: string;
  ticketPath: string;
  held?: boolean;
  urgent?: boolean;
  skipQa?: boolean;
  tier?: TicketTier;
  dependsOn?: string[];
  unmetDeps?: string[];
  workerSessionId?: string;
  slotId?: string;
  reworkCount?: number;
  hasReview?: boolean;
}
export interface NodeProgress { total: number; backlog: number; inProgress: number; inReview: number; done: number; doneRatio: number; }
export interface TicketSnapshot { columns: { backlog: TicketCard[]; inProgress: TicketCard[]; inReview: TicketCard[]; done: TicketCard[] }; nodeProgress: Record<string, NodeProgress>; }
export interface TicketBoardOptions { workspaceDir?: string; root?: string; ticketsRoot?: string; blueprint?: BlueprintStore; timeline: TimelineReaderWriter; emit?: (event: string, payload: unknown) => void; isRoleSkipQa?: (roleId: string) => boolean; }
export interface InterveneDelivery { delivered: boolean; sessionId?: string; reason?: string; }
export interface InterveneResult extends InterveneDelivery { ticketId: string; at: string; line: string; ticketPath: string; }

export const TICKET_COLUMNS = ["backlog", "in-progress", "in-review", "done"] as const;
export type TicketColumn = (typeof TICKET_COLUMNS)[number];
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertTicketId(ticketId: string): string {
  if (typeof ticketId !== "string" || !SAFE_ID.test(ticketId)) throw new Error(`非法的工单主键 ticketId：${String(ticketId)}`);
  return ticketId;
}

export function validateDependsOn(selfId: string | undefined, deps: unknown): string[] | undefined {
  if (deps === undefined || deps === null) return undefined;
  if (!Array.isArray(deps)) throw new Error("dependsOn 必须是工单 ID 字符串数组");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of deps) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id || !SAFE_ID.test(id)) throw new Error(`dependsOn 包含非法工单 ID：${String(item)}`);
    if (selfId && id === selfId) throw new Error(`工单 ${selfId} 不能依赖自身`);
    if (!seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out.length > 0 ? out : undefined;
}

export function sanitizePrefix(prefix?: string): string {
  const clean = typeof prefix === "string" ? prefix.replace(/[\[\]\r\n]/g, "").trim() : "";
  return clean ? clean.slice(0, 24) : "用户追加";
}

export function writeMetaAtomic(metaPath: string, meta: TicketMeta): void {
  const clean = { ...meta } as Record<string, unknown>;
  delete clean.status;
  const temp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(clean, null, 2)}\n`, "utf8");
  renameSync(temp, metaPath);
}

export function readTicketMeta(dir: string, ticketId: string, ticketPath: string): TicketMeta {
  const fallback: TicketMeta = { ticketId, nodeId: "", title: ticketId, roleId: "", actor: "", createdAt: "", ticketPath };
  try {
    return { ...fallback, ...(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Partial<TicketMeta>) };
  } catch {
    return fallback;
  }
}

/** Zero-translation assembly: blueprint context/principles/notes, slice task, prototype link, premise. */
export function compileWorkerPacket(input: CompilePacketInput): string {
  const roleId = typeof input?.roleId === "string" ? input.roleId.trim() : "";
  if (!roleId) throw new Error("compileWorkerPacket 需要非空的 roleId");
  const node = validateNode(input.node);
  const heading = typeof input.title === "string" && input.title.trim() ? input.title.trim() : node.title;
  const taskText = typeof input.task === "string" && input.task.trim() ? input.task.trim() : "";
  const note = typeof input.extraNote === "string" && input.extraNote.trim() ? input.extraNote : "（无额外前提）";
  const ref = input.previewRef;
  const preview = !ref
    ? "- 状态：未定稿（暂无原型直链）"
    : typeof ref === "string"
      ? `- 直链：${ref}`
      : [`- 版本：${ref.versionId}`, `- 直链：${ref.filePath}`, ...(ref.label ? [`- 标签：${ref.label}`] : []), `- 状态：${ref.approved ? "已定稿" : "当前版本（未定稿）"}`].join("\n");
  const section = (title: string, body: string) => `## ${title}\n\n${body}`;
  const principles = Array.isArray(input.principles) ? input.principles.filter((p) => typeof p === "string" && p.trim()) : [];
  const notesText = Array.isArray(node.notes) && node.notes.length > 0
    ? node.notes.map((n) => `- [${n.author || "human"}] ${n.text}`).join("\n")
    : "";
  const blocks = [
    `# 执行工单 · ${heading}`,
    `- 节点：\`${node.id}\`${heading !== node.title ? `（所属蓝图：${node.title}）` : ""}`,
    `- 角色：\`${roleId}\``,
  ];
  if (principles.length > 0) blocks.push(section("全局设计红线", principles.map((p) => `- ${p}`).join("\n")));
  if (node.summary?.trim()) blocks.push(section("所属蓝图章节", node.summary.trim()));
  if (node.form?.trim()) blocks.push(section("形状 · Form", node.form));
  if (node.scenario?.trim()) blocks.push(section("图景 · Scenario", node.scenario));
  if (node.capability?.trim()) blocks.push(section("功能 · Capability", node.capability));
  if (notesText) blocks.push(section("蓝图批注与原话", notesText));
  if (taskText) blocks.push(section("本单施工任务", taskText));
  blocks.push(section("原型直链", preview), section("前提", note), "");
  return blocks.join("\n\n");
}
