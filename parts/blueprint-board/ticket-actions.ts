import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TimelineReaderWriter } from "../../core/contracts.ts";
import { BlueprintStore } from "./blueprint.ts";
import {
  assertTicketId, compileWorkerPacket, readTicketMeta, SAFE_ID, sanitizePrefix,
  TICKET_COLUMNS, validateDependsOn, writeMetaAtomic,
  type DispatchInput, type InterveneDelivery, type InterveneResult, type NodeProgress,
  type PreviewRef, type QuickDispatchInput, type TicketCard, type TicketColumn,
  type TicketMeta, type TicketSnapshot,
} from "./ticket-packet.ts";

export interface BoardHelpers {
  workspaceDir: string;
  ticketsRoot: string;
  blueprint: BlueprintStore;
  timeline: TimelineReaderWriter;
  emit: (event: string, payload: unknown) => void;
  rel: (path: string) => string;
  readMeta: (dir: string, ticketId: string) => TicketMeta;
  mustFind: (ticketId: string) => { column: TicketColumn; dir: string };
  move: (ticketId: string, from: string, to: TicketColumn) => string;
  nextId: () => string;
  previewRef: (preferredVersionId?: string) => PreviewRef | undefined;
  log: (action: string, ticketId: string, actor: string, summary: string, to?: string, data?: Record<string, unknown>) => void;
  isRoleSkipQa?: (roleId: string) => boolean;
}

function resolveSkipQa(
  roleId: string,
  explicitSkip?: boolean,
  tier?: string,
  isRoleSkipQa?: (roleId: string) => boolean,
): boolean {
  if (typeof explicitSkip === "boolean") return explicitSkip;
  return Boolean(tier === "errand_no_qa" || (roleId && isRoleSkipQa?.(roleId)));
}

export function dispatchTicket(h: BoardHelpers, input: DispatchInput): TicketMeta & { dir: string } {
  const nodeId = typeof input?.nodeId === "string" ? input.nodeId.trim() : "";
  const roleId = typeof input?.roleId === "string" && input.roleId.trim() ? input.roleId.trim() : "worker.dev";
  if (!nodeId) throw new Error("dispatch 需要非空的 nodeId");
  const bp = h.blueprint.load();
  const node = bp.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) throw new Error(`未知的蓝图节点：${nodeId}`);
  const ticketId = h.nextId();
  const actor = input.actor?.trim() || "coordinator";
  const reuseFrom = typeof input.reuseFrom === "string" && input.reuseFrom.trim() ? input.reuseFrom.trim() : undefined;
  const dependsOn = validateDependsOn(ticketId, input.dependsOn);
  const held = input.hold === true ? true : undefined;
  const urgent = input.urgent === true ? true : undefined;
  const tier = input.tier === "errand_no_qa" ? "errand_no_qa" : undefined;
  const skipQa = resolveSkipQa(roleId, input.skipQa, tier, h.isRoleSkipQa) ? true : undefined;
  const dir = join(h.ticketsRoot, "backlog", ticketId);
  const ticketPath = h.rel(join(dir, "ticket.md"));
  const sliceTitle = typeof input?.title === "string" && input.title.trim() ? input.title.trim() : undefined;
  const task = typeof input?.task === "string" && input.task.trim() ? input.task.trim() : undefined;
  const displayTitle = sliceTitle ?? node.title;
  const packet = compileWorkerPacket({
    node, roleId, title: sliceTitle, task, principles: bp.principles,
    previewRef: input.previewRef ?? h.previewRef(node.previewVersionId ?? bp.previewVersionId), extraNote: input.extraNote,
  });
  const meta: TicketMeta = {
    ticketId, nodeId, title: displayTitle, roleId, actor, createdAt: new Date().toISOString(), ticketPath,
    ...(skipQa ? { skipQa } : {}), ...(tier ? { tier } : {}), ...(reuseFrom ? { reuseFrom } : {}),
    ...(held ? { held } : {}), ...(urgent ? { urgent } : {}), ...(dependsOn ? { dependsOn } : {}),
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), packet, "utf8");
  writeMetaAtomic(join(dir, "meta.json"), meta);
  const logMsg = sliceTitle && sliceTitle !== node.title
    ? `派发蓝图节点「${node.title}」切片「${sliceTitle}」至 ${roleId}`
    : `派发蓝图节点「${node.title}」至 ${roleId}`;
  h.log("dispatch", ticketId, actor, logMsg, roleId, {
    nodeId, roleId, ...(skipQa ? { skipQa } : {}), ...(tier ? { tier } : {}),
    ...(reuseFrom ? { reuseFrom } : {}), ...(held ? { held } : {}), ...(dependsOn ? { dependsOn } : {}),
  });
  const payload = { ...meta, dir };
  h.emit("ticket.dispatched", payload);
  return payload;
}

export function quickTicket(h: BoardHelpers, input: QuickDispatchInput): TicketMeta & { dir: string } {
  const title = typeof input?.title === "string" ? input.title.trim() : "";
  const goal = typeof input?.goal === "string" ? input.goal.trim() : "";
  const roleId = typeof input?.roleId === "string" && input.roleId.trim() ? input.roleId.trim() : "worker.dev";
  if (!title) throw new Error("quick 工单需要非空的 title");
  if (!goal) throw new Error("quick 工单需要非空的 goal");
  const ticketId = h.nextId();
  const actor = input.actor?.trim() || "coordinator";
  const reuseFrom = typeof input.reuseFrom === "string" && input.reuseFrom.trim() ? input.reuseFrom.trim() : undefined;
  const dependsOn = validateDependsOn(ticketId, input.dependsOn);
  const held = input.hold === true ? true : undefined;
  const urgent = input.urgent === true ? true : undefined;
  const tier = input.tier === "errand_no_qa" ? "errand_no_qa" : undefined;
  const skipQa = resolveSkipQa(roleId, input.skipQa, tier, h.isRoleSkipQa) ? true : undefined;
  const dir = join(h.ticketsRoot, "backlog", ticketId);
  const ticketPath = h.rel(join(dir, "ticket.md"));
  const verify = typeof input.verifyHint === "string" && input.verifyHint.trim() ? input.verifyHint.trim() : "完成修改后运行真实校验并调 wb_submit 交卷。";
  const note = typeof input.extraNote === "string" && input.extraNote.trim() ? input.extraNote : "";
  const lines = [
    `# 快速工单 · ${title}`,
    `- 角色：\`${roleId}\`${skipQa ? "（免 QA 直结）" : ""}`,
    `- 模式：\`quick\`（一步轻量直派）`,
    `## 目标\n\n${goal}`,
    `## 验收提示\n\n${verify}`,
    ...(note ? [`## 补充说明\n\n${note}`] : []),
    "",
  ];
  const meta: TicketMeta = {
    ticketId, nodeId: "", title, roleId, actor, createdAt: new Date().toISOString(), ticketPath, quick: true,
    ...(skipQa ? { skipQa } : {}), ...(tier ? { tier } : {}), ...(reuseFrom ? { reuseFrom } : {}),
    ...(held ? { held } : {}), ...(urgent ? { urgent } : {}), ...(dependsOn ? { dependsOn } : {}),
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), lines.join("\n\n"), "utf8");
  writeMetaAtomic(join(dir, "meta.json"), meta);
  h.log("quick", ticketId, actor, `轻量直派「${title}」至 ${roleId}`, roleId, {
    quick: true, roleId, ...(skipQa ? { skipQa } : {}), ...(tier ? { tier } : {}),
    ...(reuseFrom ? { reuseFrom } : {}), ...(held ? { held } : {}), ...(dependsOn ? { dependsOn } : {}),
  });
  const payload = { ...meta, dir };
  h.emit("ticket.dispatched", payload);
  return payload;
}

export function releaseTickets(h: BoardHelpers, ticketId?: string, actor = "coordinator"): { released: string[] } {
  const backlogDir = join(h.ticketsRoot, "backlog");
  const targets = ticketId
    ? [assertTicketId(ticketId)]
    : existsSync(backlogDir)
      ? readdirSync(backlogDir).filter((n) => SAFE_ID.test(n) && statSync(join(backlogDir, n)).isDirectory()).sort()
      : [];
  const released: string[] = [];
  for (const id of targets) {
    const dir = join(backlogDir, id);
    if (!existsSync(dir)) { if (ticketId) throw new Error(`工单 ${id} 不在待派列中`); continue; }
    const meta = h.readMeta(dir, id);
    if (!meta.held && !ticketId) continue;
    if (meta.held) { delete meta.held; writeMetaAtomic(join(dir, "meta.json"), meta); }
    released.push(id);
    h.log("release", id, actor, `开闸放行工单 ${id}`, meta.roleId);
  }
  if (released.length > 0) h.emit("ticket.released", { ticketIds: released, actor });
  return { released };
}

export function startTicket(h: BoardHelpers, ticketId: string, actor = "worker"): TicketMeta & { column: "in-progress"; dir: string } {
  const id = assertTicketId(ticketId), found = h.mustFind(id);
  if (found.column === "in-progress") {
    const meta = h.readMeta(found.dir, id);
    if (!meta.workerSessionId && !meta.slotId) {
      h.emit("ticket.started", {
        ticketId: id,
        roleId: meta.roleId,
        ...(meta.reuseFrom ? { reuseFrom: meta.reuseFrom } : {}),
        ...(meta.urgent ? { urgent: true } : {}),
        ...(meta.skipQa ? { skipQa: true } : {}),
        ...(meta.tier ? { tier: meta.tier } : {}),
        actor,
        dir: found.dir,
      });
    }
    return { ...meta, column: "in-progress", dir: found.dir };
  }
  if (found.column !== "backlog") throw new Error(`工单 ${id} 当前位于 ${found.column}，无法开始施工`);
  const preMeta = h.readMeta(found.dir, id);
  const deps = Array.isArray(preMeta.dependsOn) ? preMeta.dependsOn : [];
  if (deps.length > 0) {
    const unmet = deps.filter((d) => {
      const doneDir = join(h.ticketsRoot, "done", d);
      return !existsSync(doneDir) || !statSync(doneDir).isDirectory();
    });
    if (unmet.length > 0) {
      throw new Error(`工单 ${id} 前置依赖尚未完成（${unmet.join(", ")}），无法开始施工`);
    }
  }
  if (preMeta.held) { delete preMeta.held; writeMetaAtomic(join(found.dir, "meta.json"), preMeta); }
  const dir = h.move(id, found.dir, "in-progress"), meta = h.readMeta(dir, id);
  h.log("start", id, actor, `开始施工 ${id}`, meta.roleId);
  h.emit("ticket.started", {
    ticketId: id,
    roleId: meta.roleId,
    ...(meta.reuseFrom ? { reuseFrom: meta.reuseFrom } : {}),
    ...(meta.urgent ? { urgent: true } : {}),
    ...(meta.skipQa ? { skipQa: true } : {}),
    ...(meta.tier ? { tier: meta.tier } : {}),
    actor,
    dir,
  });
  return { ...meta, column: "in-progress", dir };
}

export function submitTicket(
  h: BoardHelpers,
  ticketId: string,
  usageGuide: string,
  actor = "worker",
): TicketMeta & { column: "in-review" | "done"; dir: string; usageGuidePath: string } {
  const id = assertTicketId(ticketId);
  if (typeof usageGuide !== "string" || !usageGuide.trim()) throw new Error("wb_submit 需要非空的 usageGuide");
  const found = h.mustFind(id);
  if (found.column === "done") throw new Error(`工单 ${id} 已完成，无法重复交卷`);
  const beforeMeta = h.readMeta(found.dir, id);
  const fastSettle = Boolean(
    beforeMeta.skipQa === true ||
    beforeMeta.tier === "errand_no_qa" ||
    (beforeMeta.roleId && h.isRoleSkipQa?.(beforeMeta.roleId)),
  );
  writeFileSync(join(found.dir, "usage-guide.md"), usageGuide, "utf8");
  if (fastSettle) {
    const dir = h.move(id, found.dir, "done"), meta = h.readMeta(dir, id);
    const usageGuidePath = h.rel(join(dir, "usage-guide.md"));
    const conclusion = usageGuide.slice(0, 1500);
    h.log("complete", id, actor, `外勤免审结单 ${id}：${usageGuide.trim().slice(0, 120)}`, meta.roleId, {
      ticketId: id, roleId: meta.roleId, skipQa: true, conclusion,
    });
    const completed = { ...meta, column: "done" as const, dir, usageGuidePath, skipQa: true, conclusion };
    h.emit("ticket.completed", { ...completed });
    return completed;
  }
  const dir = found.column === "in-review" ? found.dir : h.move(id, found.dir, "in-review"), meta = h.readMeta(dir, id);
  h.log("submit", id, actor, `提交工单 ${id} 进入黑盒待验`, meta.roleId);
  const submitted = { ...meta, column: "in-review" as const, dir, usageGuidePath: h.rel(join(dir, "usage-guide.md")) };
  h.emit("ticket.submitted", { ...submitted });
  return submitted;
}

export function reworkTicket(h: BoardHelpers, ticketId: string, reason: string, actor = "coordinator"): TicketMeta & { column: "in-progress"; dir: string; reason: string } {
  const id = assertTicketId(ticketId);
  if (typeof reason !== "string" || !reason.trim()) throw new Error("rework 需要非空的返工原因 reason");
  const found = h.mustFind(id);
  const dir = found.column === "in-progress" ? found.dir : h.move(id, found.dir, "in-progress");
  const file = join(dir, "ticket.md");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const marker = "## 返工记录";
  const lead = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  const entry = `- [${new Date().toISOString()}] ${reason}\n`;
  appendFileSync(file, existing.includes(marker) ? `${lead}${entry}` : `${lead}\n${marker}\n\n${entry}`, "utf8");
  const meta = h.readMeta(dir, id);
  meta.reworkCount = (meta.reworkCount ?? 0) + 1;
  writeMetaAtomic(join(dir, "meta.json"), meta);
  h.log("rework", id, actor, `退回返工 ${id}（第 ${meta.reworkCount} 次）：${reason.trim()}`, meta.roleId);
  const reworked = { ...meta, column: "in-progress" as const, dir, reason: reason.trim() };
  h.emit("ticket.reworked", { ...reworked });
  return reworked;
}

export async function interveneTicket(h: BoardHelpers, ticketId: string, text: string, prefix?: string): Promise<InterveneResult> {
  const id = assertTicketId(ticketId);
  if (typeof text !== "string" || !text.trim()) throw new Error("intervene 需要非空的干预内容 text");
  const found = h.mustFind(id);
  const at = new Date().toISOString();
  const tag = sanitizePrefix(prefix);
  const line = `[${tag} | ${at}] ${text}`;
  const file = join(found.dir, "ticket.md");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  appendFileSync(file, `${existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""}${line}\n`, "utf8");
  const meta = h.readMeta(found.dir, id);
  h.log("intervene", id, "human", line, meta.roleId, { prefix: tag, text });
  const pending: Array<Promise<InterveneDelivery>> = [];
  h.emit("ticket.intervene", {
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
  if (delivered) return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: true, ...(delivered.sessionId ? { sessionId: delivered.sessionId } : {}) };
  const first = settled[0];
  const reason = first?.reason === "no-active-worker" || !first?.reason
    ? "已写入工单文件，当前无运行中执行代理可实时推送"
    : `已写入工单文件，实时推送未送达（${first.reason}）`;
  return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: false, ...(first?.sessionId ? { sessionId: first.sessionId } : {}), reason };
}

export function buildBoardSnapshot(h: BoardHelpers): TicketSnapshot {
  const doneIds = new Set<string>(
    existsSync(join(h.ticketsRoot, "done"))
      ? readdirSync(join(h.ticketsRoot, "done")).filter((n) => SAFE_ID.test(n) && statSync(join(h.ticketsRoot, "done", n)).isDirectory())
      : [],
  );
  const scan = (column: TicketColumn): TicketCard[] => {
    const dir = join(h.ticketsRoot, column);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => SAFE_ID.test(name) && statSync(join(dir, name)).isDirectory())
      .sort()
      .map((name) => {
        const itemDir = join(dir, name);
        const meta = h.readMeta(itemDir, name);
        const deps = Array.isArray(meta.dependsOn) ? meta.dependsOn : undefined;
        const unmet = deps && column !== "done" ? deps.filter((d) => !doneIds.has(d)) : undefined;
        return {
          ticketId: name, nodeId: meta.nodeId, title: meta.title, roleId: meta.roleId,
          createdAt: meta.createdAt, ticketPath: h.rel(join(itemDir, "ticket.md")),
          ...(meta.held ? { held: true } : {}), ...(meta.urgent ? { urgent: true } : {}),
          ...(meta.skipQa ? { skipQa: true } : {}), ...(meta.tier ? { tier: meta.tier } : {}),
          ...(deps?.length ? { dependsOn: deps } : {}), ...(unmet?.length ? { unmetDeps: unmet } : {}),
          ...(meta.workerSessionId ? { workerSessionId: meta.workerSessionId } : {}),
          ...(meta.slotId ? { slotId: meta.slotId } : {}), ...(meta.reworkCount ? { reworkCount: meta.reworkCount } : {}),
          ...(existsSync(join(itemDir, "review.md")) ? { hasReview: true } : {}),
        };
      });
  };
  const columns = { backlog: scan("backlog"), inProgress: scan("in-progress"), inReview: scan("in-review"), done: scan("done") };
  const nodeProgress: Record<string, NodeProgress> = {};
  for (const key of ["backlog", "inProgress", "inReview", "done"] as const) {
    for (const card of columns[key]) {
      if (!card.nodeId) continue;
      const p = (nodeProgress[card.nodeId] ??= { total: 0, backlog: 0, inProgress: 0, inReview: 0, done: 0, doneRatio: 0 });
      p.total += 1; p[key] += 1;
    }
  }
  for (const progress of Object.values(nodeProgress)) progress.doneRatio = progress.total > 0 ? progress.done / progress.total : 0;
  return { columns, nodeProgress };
}
