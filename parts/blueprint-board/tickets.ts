import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { WORKBENCH_DIR_NAME, resolveTicketsRoot, type TimelineReaderWriter } from "../../core/contracts.ts";
import { BlueprintStore } from "./blueprint.ts";
import {
  assertTicketId, compileWorkerPacket, readTicketMeta, SAFE_ID, sanitizePrefix,
  TICKET_COLUMNS, validateDependsOn, writeMetaAtomic,
  type DispatchInput, type InterveneDelivery, type InterveneResult, type NodeProgress,
  type PreviewRef, type QuickDispatchInput, type TicketBoardOptions,
  type TicketCard, type TicketColumn, type TicketMeta, type TicketSnapshot,
} from "./ticket-packet.ts";

export { compileWorkerPacket, TICKET_COLUMNS };
export type {
  CompilePacketInput, DispatchInput, InterveneDelivery, InterveneResult,
  NodeProgress, PreviewRef, QuickDispatchInput, TicketBoardOptions,
  TicketCard, TicketColumn, TicketMeta, TicketSnapshot,
} from "./ticket-packet.ts";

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
    const resolvedTickets = opts.ticketsRoot ? resolve(opts.ticketsRoot) : undefined;
    const inferredWs = resolvedTickets
      ? (basename(dirname(resolvedTickets)) === WORKBENCH_DIR_NAME
          ? dirname(dirname(resolvedTickets))
          : dirname(resolvedTickets))
      : process.cwd();
    this.workspaceDir = resolve(opts.workspaceDir ?? opts.root ?? inferredWs);
    this.ticketsRoot = resolvedTickets ?? resolveTicketsRoot(this.workspaceDir);
    this.blueprint = opts.blueprint ?? new BlueprintStore(this.workspaceDir);
    if (!opts.timeline) throw new Error("TicketBoard 需要 timeline 实例");
    this.timeline = opts.timeline;
    this.emit = opts.emit ?? (() => {});
  }

  private rel(path: string): string {
    return relative(this.workspaceDir, path).replaceAll("\\", "/");
  }

  private readMeta(dir: string, ticketId: string): TicketMeta {
    return readTicketMeta(dir, ticketId, this.rel(join(dir, "ticket.md")));
  }

  private locate(ticketId: string): { column: TicketColumn; dir: string } | undefined {
    for (const column of TICKET_COLUMNS) {
      const dir = join(this.ticketsRoot, column, ticketId);
      if (existsSync(dir) && statSync(dir).isDirectory()) return { column, dir };
    }
  }

  private mustFind(ticketId: string): { column: TicketColumn; dir: string } {
    const found = this.locate(assertTicketId(ticketId));
    if (!found) throw new Error(`未知工单：${ticketId}`);
    return found;
  }

  private move(ticketId: string, from: string, to: TicketColumn): string {
    const target = join(this.ticketsRoot, to, ticketId);
    if (existsSync(target)) throw new Error(`工单 ${ticketId} 已存在于 ${to} 列中`);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(from, target);
    const meta = this.readMeta(target, ticketId);
    meta.ticketPath = this.rel(join(target, "ticket.md"));
    writeMetaAtomic(join(target, "meta.json"), meta);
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

  private previewRef(preferredVersionId?: string): PreviewRef | undefined {
    const state = this.blueprint.loadPreview();
    const preferred = typeof preferredVersionId === "string" ? preferredVersionId.trim() : "";
    const fallbackId = state.approvedVersionId ?? state.currentVersionId;
    const version = (preferred ? state.versions.find((v) => v.versionId === preferred) : undefined)
      ?? (fallbackId ? state.versions.find((v) => v.versionId === fallbackId) : undefined);
    return version ? { versionId: version.versionId, filePath: version.filePath, label: version.label, approved: version.versionId === state.approvedVersionId } : undefined;
  }

  private log(action: string, ticketId: string, actor: string, summary: string, to?: string, data: Record<string, unknown> = {}): void {
    this.timeline.append({ kind: "ticket", topic: ticketId, actor, ...(to ? { to } : {}), summary, data: { action, ticketId, ...data } });
  }

  /** Update non-status execution metadata on disk (`meta.json`). */
  updateMeta(ticketId: string, patch: Partial<Omit<TicketMeta, "ticketId">>): TicketMeta {
    const id = assertTicketId(ticketId);
    const found = this.mustFind(id);
    const current = this.readMeta(found.dir, id);
    const next: TicketMeta = {
      ...current,
      ...patch,
      ticketId: id,
      ticketPath: this.rel(join(found.dir, "ticket.md")),
    };
    writeMetaAtomic(join(found.dir, "meta.json"), next);
    return next;
  }

  /** Read the confirmed node from disk and mechanically write the backlog ticket. */
  dispatch(input: DispatchInput): TicketMeta & { dir: string } {
    const nodeId = typeof input?.nodeId === "string" ? input.nodeId.trim() : "";
    const roleId = typeof input?.roleId === "string" ? input.roleId.trim() : "";
    if (!nodeId) throw new Error("dispatch 需要非空的 nodeId");
    if (!roleId) throw new Error("dispatch 需要非空的 roleId");
    const bp = this.blueprint.load();
    const node = bp.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw new Error(`未知的蓝图节点：${nodeId}`);
    const ticketId = this.nextId();
    const actor = input.actor?.trim() || "coordinator";
    const reuseFrom = typeof input.reuseFrom === "string" && input.reuseFrom.trim() ? input.reuseFrom.trim() : undefined;
    const dependsOn = validateDependsOn(ticketId, input.dependsOn);
    const held = input.hold === true ? true : undefined;
    const urgent = input.urgent === true ? true : undefined;
    const dir = join(this.ticketsRoot, "backlog", ticketId);
    const ticketPath = this.rel(join(dir, "ticket.md"));
    const sliceTitle = typeof input?.title === "string" && input.title.trim() ? input.title.trim() : undefined;
    const task = typeof input?.task === "string" && input.task.trim() ? input.task.trim() : undefined;
    const displayTitle = sliceTitle ?? node.title;
    const packet = compileWorkerPacket({
      node, roleId, title: sliceTitle, task, principles: bp.principles,
      previewRef: input.previewRef ?? this.previewRef(node.previewVersionId ?? bp.previewVersionId), extraNote: input.extraNote,
    });
    const meta: TicketMeta = {
      ticketId, nodeId, title: displayTitle, roleId, actor, createdAt: new Date().toISOString(), ticketPath,
      ...(reuseFrom ? { reuseFrom } : {}), ...(held ? { held } : {}), ...(urgent ? { urgent } : {}), ...(dependsOn ? { dependsOn } : {}),
    };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticket.md"), packet, "utf8");
    writeMetaAtomic(join(dir, "meta.json"), meta);
    const logMsg = sliceTitle && sliceTitle !== node.title
      ? `派发蓝图节点「${node.title}」切片「${sliceTitle}」至 ${roleId}`
      : `派发蓝图节点「${node.title}」至 ${roleId}`;
    this.log("dispatch", ticketId, actor, logMsg, roleId, { nodeId, roleId, ...(reuseFrom ? { reuseFrom } : {}), ...(held ? { held } : {}), ...(dependsOn ? { dependsOn } : {}) });
    const payload = { ...meta, dir };
    this.emit("ticket.dispatched", payload);
    return payload;
  }

  /** Lightweight 1-step ticket for quick fixes/tasks without pre-committing a blueprint node. */
  quick(input: QuickDispatchInput): TicketMeta & { dir: string } {
    const title = typeof input?.title === "string" ? input.title.trim() : "";
    const goal = typeof input?.goal === "string" ? input.goal.trim() : "";
    const roleId = typeof input?.roleId === "string" && input.roleId.trim() ? input.roleId.trim() : "worker.dev";
    if (!title) throw new Error("quick 工单需要非空的 title");
    if (!goal) throw new Error("quick 工单需要非空的 goal");
    const ticketId = this.nextId();
    const actor = input.actor?.trim() || "coordinator";
    const reuseFrom = typeof input.reuseFrom === "string" && input.reuseFrom.trim() ? input.reuseFrom.trim() : undefined;
    const dependsOn = validateDependsOn(ticketId, input.dependsOn);
    const held = input.hold === true ? true : undefined;
    const urgent = input.urgent === true ? true : undefined;
    const dir = join(this.ticketsRoot, "backlog", ticketId);
    const ticketPath = this.rel(join(dir, "ticket.md"));
    const verify = typeof input.verifyHint === "string" && input.verifyHint.trim() ? input.verifyHint.trim() : "完成修改后运行真实校验并调 wb_submit 交卷。";
    const note = typeof input.extraNote === "string" && input.extraNote.trim() ? input.extraNote : "";
    const lines = [
      `# 快速工单 · ${title}`,
      `- 角色：\`${roleId}\``,
      `- 模式：\`quick\`（一步轻量直派）`,
      `## 目标\n\n${goal}`,
      `## 验收提示\n\n${verify}`,
      ...(note ? [`## 补充说明\n\n${note}`] : []),
      "",
    ];
    const meta: TicketMeta = {
      ticketId, nodeId: "", title, roleId, actor, createdAt: new Date().toISOString(), ticketPath, quick: true,
      ...(reuseFrom ? { reuseFrom } : {}), ...(held ? { held } : {}), ...(urgent ? { urgent } : {}), ...(dependsOn ? { dependsOn } : {}),
    };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticket.md"), lines.join("\n\n"), "utf8");
    writeMetaAtomic(join(dir, "meta.json"), meta);
    this.log("quick", ticketId, actor, `轻量直派「${title}」至 ${roleId}`, roleId, { quick: true, roleId, ...(reuseFrom ? { reuseFrom } : {}), ...(held ? { held } : {}), ...(dependsOn ? { dependsOn } : {}) });
    const payload = { ...meta, dir };
    this.emit("ticket.dispatched", payload);
    return payload;
  }

  /** Release one held backlog ticket (or all held backlog tickets when omitted). */
  release(ticketId?: string, actor = "coordinator"): { released: string[] } {
    const backlogDir = join(this.ticketsRoot, "backlog");
    const targets = ticketId
      ? [assertTicketId(ticketId)]
      : existsSync(backlogDir)
        ? readdirSync(backlogDir).filter((n) => SAFE_ID.test(n) && statSync(join(backlogDir, n)).isDirectory()).sort()
        : [];
    const released: string[] = [];
    for (const id of targets) {
      const dir = join(backlogDir, id);
      if (!existsSync(dir)) { if (ticketId) throw new Error(`工单 ${id} 不在待派列中`); continue; }
      const meta = this.readMeta(dir, id);
      if (!meta.held && !ticketId) continue;
      if (meta.held) { delete meta.held; writeMetaAtomic(join(dir, "meta.json"), meta); }
      released.push(id);
      this.log("release", id, actor, `开闸放行工单 ${id}`, meta.roleId);
    }
    if (released.length > 0) this.emit("ticket.released", { ticketIds: released, actor });
    return { released };
  }

  start(ticketId: string, actor = "worker"): TicketMeta & { column: "in-progress"; dir: string } {
    const id = assertTicketId(ticketId), found = this.mustFind(id);
    if (found.column === "in-progress") return { ...this.readMeta(found.dir, id), column: "in-progress", dir: found.dir };
    if (found.column !== "backlog") throw new Error(`工单 ${id} 当前位于 ${found.column}，无法开始施工`);
    const dir = this.move(id, found.dir, "in-progress"), meta = this.readMeta(dir, id);
    this.log("start", id, actor, `开始施工 ${id}`, meta.roleId);
    return { ...meta, column: "in-progress", dir };
  }

  submit(ticketId: string, usageGuide: string, actor = "worker"): TicketMeta & { column: "in-review"; dir: string; usageGuidePath: string } {
    const id = assertTicketId(ticketId);
    if (typeof usageGuide !== "string" || !usageGuide.trim()) throw new Error("wb_submit 需要非空的 usageGuide");
    const found = this.mustFind(id);
    if (found.column === "done") throw new Error(`工单 ${id} 已完成，无法重复交卷`);
    writeFileSync(join(found.dir, "usage-guide.md"), usageGuide, "utf8");
    const dir = found.column === "in-review" ? found.dir : this.move(id, found.dir, "in-review"), meta = this.readMeta(dir, id);
    this.log("submit", id, actor, `提交工单 ${id} 进入黑盒待验`, meta.roleId);
    const submitted = { ...meta, column: "in-review" as const, dir, usageGuidePath: this.rel(join(dir, "usage-guide.md")) };
    this.emit("ticket.submitted", { ...submitted });
    return submitted;
  }

  /** Rework keeps the existing primary key and only moves it back to in-progress. */
  rework(ticketId: string, reason: string, actor = "coordinator"): TicketMeta & { column: "in-progress"; dir: string; reason: string } {
    const id = assertTicketId(ticketId);
    if (typeof reason !== "string" || !reason.trim()) throw new Error("rework 需要非空的返工原因 reason");
    const found = this.mustFind(id);
    const dir = found.column === "in-progress" ? found.dir : this.move(id, found.dir, "in-progress");
    const file = join(dir, "ticket.md");
    const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
    const marker = "## 返工记录";
    const lead = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    const entry = `- [${new Date().toISOString()}] ${reason}\n`;
    appendFileSync(file, existing.includes(marker) ? `${lead}${entry}` : `${lead}\n${marker}\n\n${entry}`, "utf8");
    const meta = this.readMeta(dir, id);
    meta.reworkCount = (meta.reworkCount ?? 0) + 1;
    writeMetaAtomic(join(dir, "meta.json"), meta);
    this.log("rework", id, actor, `退回返工 ${id}（第 ${meta.reworkCount} 次）：${reason.trim()}`, meta.roleId);
    const reworked = { ...meta, column: "in-progress" as const, dir, reason: reason.trim() };
    this.emit("ticket.reworked", { ...reworked });
    return reworked;
  }

  /** Mechanically append the user's exact words (with prefix tag) and report live delivery status. */
  async intervene(ticketId: string, text: string, prefix?: string): Promise<InterveneResult> {
    const id = assertTicketId(ticketId);
    if (typeof text !== "string" || !text.trim()) throw new Error("intervene 需要非空的干预内容 text");
    const found = this.mustFind(id);
    const at = new Date().toISOString();
    const tag = sanitizePrefix(prefix);
    const line = `[${tag} | ${at}] ${text}`;
    const file = join(found.dir, "ticket.md");
    const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
    appendFileSync(file, `${existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""}${line}\n`, "utf8");
    const meta = this.readMeta(found.dir, id);
    this.log("intervene", id, "human", line, meta.roleId, { prefix: tag, text });

    const pending: Array<Promise<InterveneDelivery>> = [];
    this.emit("ticket.intervene", {
      event: "ticket.intervene", ticketId: id, nodeId: meta.nodeId, roleId: meta.roleId,
      prefix: tag, text, at, line, ticketPath: meta.ticketPath,
      ack: (receipt: InterveneDelivery | Promise<InterveneDelivery>) => { pending.push(Promise.resolve(receipt)); },
    });

    if (pending.length === 0) {
      return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: false, reason: "已写入工单文件，当前无运行中执行代理可实时推送" };
    }
    const settled = await Promise.all(
      pending.map((p) => p.catch((err) => ({ delivered: false, reason: err instanceof Error ? err.message : String(err) } as InterveneDelivery))),
    );
    const delivered = settled.find((item) => item.delivered);
    if (delivered) {
      return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: true, ...(delivered.sessionId ? { sessionId: delivered.sessionId } : {}) };
    }
    const first = settled[0];
    const reason = first?.reason === "no-active-worker" || !first?.reason
      ? "已写入工单文件，当前无运行中执行代理可实时推送"
      : `已写入工单文件，实时推送未送达（${first.reason}）`;
    return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: false, ...(first?.sessionId ? { sessionId: first.sessionId } : {}), reason };
  }

  /** Scan the four directories live; columns are status, nodeProgress is derived. */
  getSnapshot(): TicketSnapshot {
    const doneIds = new Set<string>(
      existsSync(join(this.ticketsRoot, "done"))
        ? readdirSync(join(this.ticketsRoot, "done")).filter((n) => SAFE_ID.test(n) && statSync(join(this.ticketsRoot, "done", n)).isDirectory())
        : [],
    );
    const scan = (column: TicketColumn): TicketCard[] => {
      const dir = join(this.ticketsRoot, column);
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => SAFE_ID.test(name) && statSync(join(dir, name)).isDirectory())
        .sort()
        .map((name) => {
          const itemDir = join(dir, name);
          const meta = this.readMeta(itemDir, name);
          const deps = Array.isArray(meta.dependsOn) ? meta.dependsOn : undefined;
          const unmet = deps && column !== "done" ? deps.filter((d) => !doneIds.has(d)) : undefined;
          return {
            ticketId: name, nodeId: meta.nodeId, title: meta.title, roleId: meta.roleId,
            createdAt: meta.createdAt, ticketPath: this.rel(join(itemDir, "ticket.md")),
            ...(meta.held ? { held: true } : {}), ...(meta.urgent ? { urgent: true } : {}),
            ...(deps?.length ? { dependsOn: deps } : {}),
            ...(unmet?.length ? { unmetDeps: unmet } : {}),
            ...(meta.workerSessionId ? { workerSessionId: meta.workerSessionId } : {}),
            ...(meta.slotId ? { slotId: meta.slotId } : {}),
            ...(meta.reworkCount ? { reworkCount: meta.reworkCount } : {}),
            ...(existsSync(join(itemDir, "review.md")) ? { hasReview: true } : {}),
          };
        });
    };
    const columns = { backlog: scan("backlog"), inProgress: scan("in-progress"), inReview: scan("in-review"), done: scan("done") };
    const nodeProgress: Record<string, NodeProgress> = {};
    const bump = (cards: TicketCard[], key: "backlog" | "inProgress" | "inReview" | "done") => {
      for (const card of cards) {
        if (!card.nodeId) continue;
        const p = (nodeProgress[card.nodeId] ??= { total: 0, backlog: 0, inProgress: 0, inReview: 0, done: 0, doneRatio: 0 });
        p.total += 1; p[key] += 1;
      }
    };
    for (const key of ["backlog", "inProgress", "inReview", "done"] as const) bump(columns[key], key);
    for (const progress of Object.values(nodeProgress)) progress.doneRatio = progress.total > 0 ? progress.done / progress.total : 0;
    return { columns, nodeProgress };
  }
}
