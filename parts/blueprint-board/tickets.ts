import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { TimelineReaderWriter } from "../../core/contracts.ts";
import { BlueprintStore, validateNode, type BlueprintNode } from "./blueprint.ts";

/** A prototype preview reference embedded verbatim into a worker packet. */
export interface PreviewRef { versionId: string; filePath: string; label?: string; approved?: boolean; }
export interface CompilePacketInput { node: BlueprintNode; roleId: string; previewRef?: string | PreviewRef; extraNote?: string; }
export interface DispatchInput { nodeId: string; roleId: string; extraNote?: string; actor?: string; previewRef?: string | PreviewRef; }
export interface QuickDispatchInput { title: string; goal: string; roleId?: string; verifyHint?: string; extraNote?: string; actor?: string; }
export interface TicketMeta { ticketId: string; nodeId: string; title: string; roleId: string; actor: string; createdAt: string; ticketPath: string; quick?: boolean; workDir?: string; isolationDriver?: string; }
export interface TicketCard { ticketId: string; nodeId: string; title: string; roleId: string; createdAt: string; ticketPath: string; }
export interface NodeProgress { total: number; backlog: number; inProgress: number; inReview: number; done: number; doneRatio: number; }
export interface TicketSnapshot { columns: { backlog: TicketCard[]; inProgress: TicketCard[]; inReview: TicketCard[]; done: TicketCard[] }; nodeProgress: Record<string, NodeProgress>; }
export interface TicketBoardOptions { workspaceDir?: string; root?: string; ticketsRoot?: string; blueprint?: BlueprintStore; timeline: TimelineReaderWriter; emit?: (event: string, payload: unknown) => void; }

export const TICKET_COLUMNS = ["backlog", "in-progress", "in-review", "done"] as const;
export type TicketColumn = (typeof TICKET_COLUMNS)[number];
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertTicketId(ticketId: string): string {
  if (typeof ticketId !== "string" || !SAFE_ID.test(ticketId)) throw new Error(`Invalid ticketId: ${String(ticketId)}`);
  return ticketId;
}

/** Zero-translation assembly: confirmed three faces, approved prototype link, optional premise. */
export function compileWorkerPacket(input: CompilePacketInput): string {
  const roleId = typeof input?.roleId === "string" ? input.roleId.trim() : "";
  if (!roleId) throw new Error("compileWorkerPacket requires a non-empty roleId");
  const node = validateNode(input.node);
  const note = typeof input.extraNote === "string" && input.extraNote.trim() ? input.extraNote : "（无额外前提）";
  const ref = input.previewRef;
  const preview = !ref
    ? "- 状态：未定稿（暂无原型直链）"
    : typeof ref === "string"
      ? `- 直链：${ref}`
      : [`- 版本：${ref.versionId}`, `- 直链：${ref.filePath}`, ...(ref.label ? [`- 标签：${ref.label}`] : []), `- 状态：${ref.approved ? "已定稿" : "当前版本（未定稿）"}`].join("\n");
  const section = (title: string, body: string) => `## ${title}\n\n${body}`;
  return [
    `# Worker Packet · ${node.title}`,
    `- 节点：\`${node.id}\``,
    `- 角色：\`${roleId}\``,
    section("形状 · Form", node.form),
    section("图景 · Scenario", node.scenario),
    section("功能 · Capability", node.capability),
    section("原型直链", preview),
    section("前提", note),
    "",
  ].join("\n\n");
}

/** Four-directory task board. A ticket's location is its status; no field duplicates it. */
export class TicketBoard {
  readonly workspaceDir: string;
  readonly ticketsRoot: string;
  private readonly blueprint: BlueprintStore;
  private readonly timeline: TimelineReaderWriter;
  private readonly emit: (event: string, payload: unknown) => void;

  constructor(
    options: TicketBoardOptions | string,
    blueprint?: BlueprintStore,
    timeline?: TimelineReaderWriter,
    emit?: (event: string, payload: unknown) => void,
  ) {
    const opts: TicketBoardOptions =
      typeof options === "string"
        ? { workspaceDir: options, blueprint, timeline: timeline as TimelineReaderWriter, emit }
        : options;
    const workspace = opts.workspaceDir ?? opts.root ?? (opts.ticketsRoot ? dirname(resolve(opts.ticketsRoot)) : process.cwd());
    this.workspaceDir = resolve(workspace);
    this.ticketsRoot = opts.ticketsRoot ? resolve(opts.ticketsRoot) : join(this.workspaceDir, "tickets");
    this.blueprint = opts.blueprint ?? new BlueprintStore(this.workspaceDir);
    if (!opts.timeline) throw new Error("TicketBoard requires a timeline");
    this.timeline = opts.timeline;
    this.emit = opts.emit ?? (() => {});
  }

  private rel(path: string): string {
    return relative(this.workspaceDir, path).replaceAll("\\", "/");
  }

  private readMeta(dir: string, ticketId: string): TicketMeta {
    const fallback: TicketMeta = { ticketId, nodeId: "", title: ticketId, roleId: "", actor: "", createdAt: "", ticketPath: this.rel(join(dir, "ticket.md")) };
    try {
      return { ...fallback, ...(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Partial<TicketMeta>) };
    } catch {
      return fallback;
    }
  }

  private locate(ticketId: string): { column: TicketColumn; dir: string } | undefined {
    for (const column of TICKET_COLUMNS) {
      const dir = join(this.ticketsRoot, column, ticketId);
      if (existsSync(dir) && statSync(dir).isDirectory()) return { column, dir };
    }
  }

  private mustFind(ticketId: string): { column: TicketColumn; dir: string } {
    const found = this.locate(assertTicketId(ticketId));
    if (!found) throw new Error(`Unknown ticket: ${ticketId}`);
    return found;
  }

  private move(ticketId: string, from: string, to: TicketColumn): string {
    const target = join(this.ticketsRoot, to, ticketId);
    if (existsSync(target)) throw new Error(`Ticket already exists in ${to}: ${ticketId}`);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(from, target);
    const meta = this.readMeta(target, ticketId);
    meta.ticketPath = this.rel(join(target, "ticket.md"));
    writeFileSync(join(target, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    return target;
  }

  private nextId(): string {
    let max = 0;
    for (const column of TICKET_COLUMNS) {
      const dir = join(this.ticketsRoot, column);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) if (/^T-(\d+)$/.test(name)) max = Math.max(max, Number(name.slice(2)));
    }
    return `T-${String(max + 1).padStart(4, "0")}`;
  }

  private previewRef(): PreviewRef | undefined {
    const state = this.blueprint.loadPreview();
    const versionId = state.approvedVersionId ?? state.currentVersionId;
    const version = versionId ? state.versions.find((candidate) => candidate.versionId === versionId) : undefined;
    return version ? { versionId: version.versionId, filePath: version.filePath, label: version.label, approved: version.versionId === state.approvedVersionId } : undefined;
  }

  private log(action: string, ticketId: string, actor: string, summary: string, to?: string, data: Record<string, unknown> = {}): void {
    this.timeline.append({ kind: "ticket", topic: ticketId, actor, ...(to ? { to } : {}), summary, data: { action, ticketId, ...data } });
  }

  /** Read the confirmed node from disk and mechanically write the backlog ticket. */
  dispatch(input: DispatchInput): TicketMeta & { dir: string } {
    const nodeId = typeof input?.nodeId === "string" ? input.nodeId.trim() : "";
    const roleId = typeof input?.roleId === "string" ? input.roleId.trim() : "";
    if (!nodeId) throw new Error("dispatch requires a non-empty nodeId");
    if (!roleId) throw new Error("dispatch requires a non-empty roleId");
    const node = this.blueprint.getNode(nodeId);
    if (!node) throw new Error(`Unknown blueprint node: ${nodeId}`);
    const ticketId = this.nextId();
    const dir = join(this.ticketsRoot, "backlog", ticketId);
    mkdirSync(dir, { recursive: true });
    const ticketPath = this.rel(join(dir, "ticket.md"));
    const packet = compileWorkerPacket({
      node,
      roleId,
      previewRef: input.previewRef ?? this.previewRef(),
      extraNote: input.extraNote,
    });
    writeFileSync(join(dir, "ticket.md"), packet, "utf8");
    const actor = input.actor?.trim() || "coordinator";
    const meta: TicketMeta = { ticketId, nodeId, title: node.title, roleId, actor, createdAt: new Date().toISOString(), ticketPath };
    writeFileSync(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    const fields = { ticketId, nodeId, title: node.title, roleId, form: node.form, scenario: node.scenario, capability: node.capability };
    for (const [field, value] of Object.entries(fields)) {
      this.emit("ticket.draft.field", { event: "ticket.draft.field", ticketId, nodeId, roleId, field, value, fields, ticketPath, at: meta.createdAt });
    }
    this.emit("agent.cursor", { event: "agent.cursor", ticketId, nodeId, roleId, agent: roleId, anchor: "ticket.md", ticketPath, at: meta.createdAt });
    this.log("dispatch", ticketId, actor, `Dispatched "${node.title}" to ${roleId}`, roleId, { nodeId, roleId });
    return { ...meta, dir };
  }

  /** Lightweight 1-step ticket for quick fixes/tasks without pre-committing a blueprint node. */
  quick(input: QuickDispatchInput): TicketMeta & { dir: string } {
    const title = typeof input?.title === "string" ? input.title.trim() : "";
    const goal = typeof input?.goal === "string" ? input.goal.trim() : "";
    const roleId = typeof input?.roleId === "string" && input.roleId.trim() ? input.roleId.trim() : "worker.dev";
    if (!title) throw new Error("quick ticket requires a non-empty title");
    if (!goal) throw new Error("quick ticket requires a non-empty goal");
    const ticketId = this.nextId();
    const dir = join(this.ticketsRoot, "backlog", ticketId);
    mkdirSync(dir, { recursive: true });
    const ticketPath = this.rel(join(dir, "ticket.md"));
    const verify = typeof input.verifyHint === "string" && input.verifyHint.trim() ? input.verifyHint.trim() : "完成修改后运行真实校验并调 wb_submit 交卷。";
    const note = typeof input.extraNote === "string" && input.extraNote.trim() ? input.extraNote.trim() : "";
    const lines = [
      `# Quick Ticket · ${title}`,
      `- 角色：\`${roleId}\``,
      `- 模式：\`quick\`（一步轻量直派）`,
      `## 目标\n\n${goal}`,
      `## 验收提示\n\n${verify}`,
      ...(note ? [`## 补充说明\n\n${note}`] : []),
      "",
    ];
    writeFileSync(join(dir, "ticket.md"), lines.join("\n\n"), "utf8");
    const actor = input.actor?.trim() || "coordinator";
    const meta: TicketMeta = { ticketId, nodeId: "", title, roleId, actor, createdAt: new Date().toISOString(), ticketPath, quick: true };
    writeFileSync(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    const fields = { ticketId, title, roleId, goal, verifyHint: verify };
    for (const [field, value] of Object.entries(fields)) {
      this.emit("ticket.draft.field", { event: "ticket.draft.field", ticketId, roleId, field, value, fields, ticketPath, at: meta.createdAt });
    }
    this.emit("agent.cursor", { event: "agent.cursor", ticketId, roleId, agent: roleId, anchor: "ticket.md", ticketPath, at: meta.createdAt });
    this.log("quick", ticketId, actor, `Quick-dispatched "${title}" to ${roleId}`, roleId, { quick: true, roleId });
    return { ...meta, dir };
  }

  start(ticketId: string, actor = "worker"): TicketMeta & { column: "in-progress"; dir: string } {
    const id = assertTicketId(ticketId), found = this.mustFind(id);
    if (found.column === "in-progress") return { ...this.readMeta(found.dir, id), column: "in-progress", dir: found.dir };
    if (found.column !== "backlog") throw new Error(`Cannot start a ticket in ${found.column}: ${id}`);
    const dir = this.move(id, found.dir, "in-progress"), meta = this.readMeta(dir, id);
    this.log("start", id, actor, `Started ${id}`, meta.roleId);
    return { ...meta, column: "in-progress", dir };
  }

  submit(ticketId: string, usageGuide: string, actor = "worker"): TicketMeta & { column: "in-review"; dir: string; usageGuidePath: string } {
    const id = assertTicketId(ticketId);
    if (typeof usageGuide !== "string" || !usageGuide.trim()) throw new Error("submit requires a non-empty usageGuide");
    const found = this.mustFind(id);
    if (found.column === "done") throw new Error(`Cannot submit a completed ticket: ${id}`);
    writeFileSync(join(found.dir, "usage-guide.md"), usageGuide, "utf8");
    const dir = found.column === "in-review" ? found.dir : this.move(id, found.dir, "in-review"), meta = this.readMeta(dir, id);
    this.log("submit", id, actor, `Submitted ${id} for review`, meta.roleId);
    return { ...meta, column: "in-review", dir, usageGuidePath: this.rel(join(dir, "usage-guide.md")) };
  }

  /** Rework keeps the existing primary key and only moves it back to in-progress. */
  rework(ticketId: string, reason: string, actor = "coordinator"): TicketMeta & { column: "in-progress"; dir: string; reason: string } {
    const id = assertTicketId(ticketId);
    if (typeof reason !== "string" || !reason.trim()) throw new Error("rework requires a non-empty reason");
    const found = this.mustFind(id);
    const dir = found.column === "in-progress" ? found.dir : this.move(id, found.dir, "in-progress");
    const file = join(dir, "ticket.md");
    const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
    const marker = "## 返工记录";
    const lead = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    const entry = `- [${new Date().toISOString()}] ${reason}\n`;
    appendFileSync(file, existing.includes(marker) ? `${lead}${entry}` : `${lead}\n${marker}\n\n${entry}`, "utf8");
    const meta = this.readMeta(dir, id);
    this.log("rework", id, actor, `Rework requested for ${id}: ${reason.trim()}`, meta.roleId);
    return { ...meta, column: "in-progress", dir, reason: reason.trim() };
  }

  /** Mechanically append the user's exact words; no paraphrase, no overwrite. */
  intervene(ticketId: string, text: string): { ticketId: string; at: string; line: string; ticketPath: string } {
    const id = assertTicketId(ticketId);
    if (typeof text !== "string" || !text.trim()) throw new Error("intervene requires a non-empty text");
    const found = this.mustFind(id);
    const at = new Date().toISOString();
    const line = `[用户追加 | ${at}] ${text}`;
    const file = join(found.dir, "ticket.md");
    const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
    appendFileSync(file, `${existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""}${line}\n`, "utf8");
    const meta = this.readMeta(found.dir, id);
    this.emit("ticket.intervene", { event: "ticket.intervene", ticketId: id, nodeId: meta.nodeId, roleId: meta.roleId, text, at, line, ticketPath: meta.ticketPath });
    return { ticketId: id, at, line, ticketPath: meta.ticketPath };
  }

  /** Scan the four directories live; columns are status, nodeProgress is derived. */
  getSnapshot(): TicketSnapshot {
    const scan = (column: TicketColumn): TicketCard[] => {
      const dir = join(this.ticketsRoot, column);
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => SAFE_ID.test(name) && statSync(join(dir, name)).isDirectory())
        .sort()
        .map((name) => {
          const meta = this.readMeta(join(dir, name), name);
          return { ticketId: name, nodeId: meta.nodeId, title: meta.title, roleId: meta.roleId, createdAt: meta.createdAt, ticketPath: this.rel(join(dir, name, "ticket.md")) };
        });
    };
    const columns = { backlog: scan("backlog"), inProgress: scan("in-progress"), inReview: scan("in-review"), done: scan("done") };
    const nodeProgress: Record<string, NodeProgress> = {};
    const bump = (cards: TicketCard[], key: "backlog" | "inProgress" | "inReview" | "done") => {
      for (const card of cards) {
        if (!card.nodeId) continue;
        const progress = (nodeProgress[card.nodeId] ??= { total: 0, backlog: 0, inProgress: 0, inReview: 0, done: 0, doneRatio: 0 });
        progress.total += 1; progress[key] += 1;
      }
    };
    bump(columns.backlog, "backlog");
    bump(columns.inProgress, "inProgress");
    bump(columns.inReview, "inReview");
    bump(columns.done, "done");
    for (const progress of Object.values(nodeProgress)) progress.doneRatio = progress.total > 0 ? progress.done / progress.total : 0;
    return { columns, nodeProgress };
  }
}
