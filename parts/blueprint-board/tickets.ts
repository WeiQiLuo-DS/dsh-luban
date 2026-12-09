import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { WORKBENCH_DIR_NAME, resolveTicketsRoot, type TimelineReaderWriter } from "../../core/contracts.ts";
import { BlueprintStore } from "./blueprint.ts";
import {
  buildBoardSnapshot, dispatchTicket, interveneTicket, quickTicket,
  releaseTickets, reworkTicket, startTicket, submitTicket, type BoardHelpers,
} from "./ticket-actions.ts";
import {
  assertTicketId, compileWorkerPacket, readTicketMeta,
  TICKET_COLUMNS, writeMetaAtomic,
  type DispatchInput, type InterveneResult,
  type PreviewRef, type QuickDispatchInput, type TicketBoardOptions,
  type TicketColumn, type TicketMeta, type TicketSnapshot,
} from "./ticket-packet.ts";

export { compileWorkerPacket, TICKET_COLUMNS };
export type {
  CompilePacketInput, DispatchInput, InterveneDelivery, InterveneResult,
  NodeProgress, PreviewRef, QuickDispatchInput, TicketBoardOptions,
  TicketCard, TicketColumn, TicketMeta, TicketSnapshot, TicketTier,
} from "./ticket-packet.ts";

/** Four-directory task board. A ticket's location is its status; no field duplicates it. */
export class TicketBoard {
  readonly workspaceDir: string;
  readonly ticketsRoot: string;
  private readonly blueprint: BlueprintStore;
  private readonly timeline: TimelineReaderWriter;
  private readonly emit: (event: string, payload: unknown) => void;
  private readonly isRoleSkipQa?: (roleId: string) => boolean;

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
    this.isRoleSkipQa = opts.isRoleSkipQa;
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

  private helpers(): BoardHelpers {
    return {
      workspaceDir: this.workspaceDir,
      ticketsRoot: this.ticketsRoot,
      blueprint: this.blueprint,
      timeline: this.timeline,
      emit: this.emit,
      rel: (p) => this.rel(p),
      readMeta: (d, id) => this.readMeta(d, id),
      mustFind: (id) => this.mustFind(id),
      move: (id, from, to) => this.move(id, from, to),
      nextId: () => this.nextId(),
      previewRef: (v) => this.previewRef(v),
      log: (a, id, ac, s, to, d) => this.log(a, id, ac, s, to, d),
      isRoleSkipQa: this.isRoleSkipQa,
    };
  }

  /** Update non-status execution metadata on disk (`meta.json`). */
  updateMeta(ticketId: string, patch: Partial<Omit<TicketMeta, "ticketId">>): TicketMeta {
    const id = assertTicketId(ticketId);
    const found = this.mustFind(id);
    const current = this.readMeta(found.dir, id);
    const next: TicketMeta = { ...current, ...patch, ticketId: id, ticketPath: this.rel(join(found.dir, "ticket.md")) };
    writeMetaAtomic(join(found.dir, "meta.json"), next);
    return next;
  }

  dispatch(input: DispatchInput): TicketMeta & { dir: string } { return dispatchTicket(this.helpers(), input); }
  quick(input: QuickDispatchInput): TicketMeta & { dir: string } { return quickTicket(this.helpers(), input); }
  release(ticketId?: string, actor = "coordinator"): { released: string[] } { return releaseTickets(this.helpers(), ticketId, actor); }
  start(ticketId: string, actor = "worker"): TicketMeta & { column: "in-progress"; dir: string } { return startTicket(this.helpers(), ticketId, actor); }
  submit(ticketId: string, usageGuide: string, actor = "worker"): TicketMeta & { column: "in-review" | "done"; dir: string; usageGuidePath: string } {
    return submitTicket(this.helpers(), ticketId, usageGuide, actor);
  }
  rework(ticketId: string, reason: string, actor = "coordinator"): TicketMeta & { column: "in-progress"; dir: string; reason: string } {
    return reworkTicket(this.helpers(), ticketId, reason, actor);
  }
  intervene(ticketId: string, text: string, prefix?: string): Promise<InterveneResult> {
    return interveneTicket(this.helpers(), ticketId, text, prefix);
  }
  getSnapshot(): TicketSnapshot { return buildBoardSnapshot(this.helpers()); }
}
