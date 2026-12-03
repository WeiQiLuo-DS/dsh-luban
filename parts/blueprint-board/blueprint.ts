import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import {
  WORKBENCH_DIR_NAME,
  resolveBlueprintPath,
  resolvePreviewIndexPath,
  type TimelineEvent,
  type TimelineReaderWriter,
} from "../../core/contracts.ts";
import { adoptDraftIntoStore, collectClosedDraftIds, discardDraftInTimeline } from "./blueprint-drafts.ts";

/**
 * Living sectioned design blueprint (overview, principles, sections, notes).
 * Progress is never stored here: `.workbench/tickets/` directories remain the single status source.
 */
export interface BlueprintNote { id: string; text: string; author?: string; at: string; }
export interface BlueprintNode {
  id: string;
  title: string;
  parentId?: string;
  summary?: string;
  form?: string;
  scenario?: string;
  capability?: string;
  previewVersionId?: string;
  dependsOn?: string[];
  notes?: BlueprintNote[];
}
export interface Blueprint {
  version: number;
  updatedAt: string;
  title?: string;
  overview?: string;
  principles?: string[];
  previewVersionId?: string;
  nodes: BlueprintNode[];
}
export interface SetOverviewInput { title?: string; overview?: string; principles?: string[]; previewVersionId?: string; }
export interface AdoptDraftInput { draftId: string; nodeId?: string; mode?: "merge" | "note" | "new"; title?: string; actor?: string; }
export interface CommitDraftInput { draftId?: string; node: BlueprintNode; whyChanged: string; actor: string; }
export interface PreviewVersion { versionId: string; filePath: string; label: string; registeredAt: string; approvedAt?: string; }
export interface PreviewState { currentVersionId: string | null; approvedVersionId: string | null; versions: PreviewVersion[]; }
export type PreviewOp = "register" | "switch" | "approve";
export interface ManagePreviewInput { op: PreviewOp; versionId: string; filePath?: string; label?: string; }
export interface BlueprintStoreOptions { workspaceDir?: string; root?: string; blueprintPath?: string; filePath?: string; }

export const NODE_FIELDS = ["id", "title", "form", "scenario", "capability"] as const;
const TEXT_OPT_FIELDS = ["parentId", "summary", "form", "scenario", "capability", "previewVersionId"] as const;
const DESC_FIELDS = ["summary", "form", "scenario", "capability"] as const;

function sanitizeNotes(rawNotes: unknown): BlueprintNote[] | undefined {
  if (!Array.isArray(rawNotes) || rawNotes.length === 0) return undefined;
  const out: BlueprintNote[] = [];
  for (const item of rawNotes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text) continue;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `N-${out.length + 1}`;
    const at = typeof rec.at === "string" && rec.at.trim() ? rec.at.trim() : new Date().toISOString();
    const author = typeof rec.author === "string" && rec.author.trim() ? rec.author.trim() : undefined;
    out.push({ id, text, ...(author ? { author } : {}), at });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const s = typeof item === "string" ? item.trim() : "";
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out.length > 0 ? out : undefined;
}

/** Validate a blueprint section; omits empty/unknown keys (`status` is never persisted). */
export function validateNode(value: unknown): BlueprintNode {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("蓝图节点必须是 JSON 对象");
  }
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!id) throw new Error('蓝图节点缺少非空字段 "id"');
  if (!title) throw new Error('蓝图节点缺少非空字段 "title"');
  const node: BlueprintNode = { id, title };
  for (const field of TEXT_OPT_FIELDS) {
    const text = raw[field];
    if (typeof text === "string" && text.trim().length > 0) {
      node[field] = field === "parentId" || field === "previewVersionId" ? text.trim() : text;
    }
  }
  if (!DESC_FIELDS.some((f) => typeof node[f] === "string" && node[f]!.trim().length > 0)) {
    throw new Error("蓝图节点缺少描述内容（至少填写 summary 或 form/scenario/capability 之一）");
  }
  const deps = sanitizeStringList(raw.dependsOn);
  if (deps) node.dependsOn = deps.filter((d) => d !== id);
  if (node.dependsOn && node.dependsOn.length === 0) delete node.dependsOn;
  const notes = sanitizeNotes(raw.notes);
  if (notes) node.notes = notes;
  return node;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export class BlueprintStore {
  readonly workspaceDir: string;
  readonly blueprintPath: string;
  readonly previewPath: string;

  constructor(source: string | BlueprintStoreOptions = process.cwd()) {
    const opts: BlueprintStoreOptions =
      typeof source === "string"
        ? source.endsWith(".json")
          ? { blueprintPath: source }
          : { workspaceDir: source }
        : source;
    const explicit = opts.blueprintPath ?? opts.filePath;
    const workspace = opts.workspaceDir ?? opts.root;
    const resolvedExplicit = explicit ? resolve(explicit) : undefined;
    const inferredWorkspace = resolvedExplicit
      ? (basename(dirname(resolvedExplicit)) === WORKBENCH_DIR_NAME
          ? dirname(dirname(resolvedExplicit))
          : dirname(resolvedExplicit))
      : process.cwd();
    this.workspaceDir = resolve(workspace ?? inferredWorkspace);
    this.blueprintPath = resolvedExplicit ?? resolveBlueprintPath(this.workspaceDir);
    this.previewPath = resolvePreviewIndexPath(this.workspaceDir);
  }

  /** Read living blueprint truth. A missing file is a valid empty blueprint. */
  load(): Blueprint {
    if (!existsSync(this.blueprintPath)) return { version: 1, updatedAt: "", nodes: [] };
    const raw = readJson(this.blueprintPath);
    const obj = raw && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const nodes = (Array.isArray(raw) ? raw : obj.nodes) as unknown;
    const bp: Blueprint = {
      version: typeof obj.version === "number" ? obj.version : 1,
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
      nodes: Array.isArray(nodes) ? nodes.map(validateNode) : [],
    };
    if (typeof obj.title === "string" && obj.title.trim()) bp.title = obj.title.trim();
    if (typeof obj.overview === "string" && obj.overview.trim()) bp.overview = obj.overview.trim();
    const principles = sanitizeStringList(obj.principles);
    if (principles) bp.principles = principles;
    if (typeof obj.previewVersionId === "string" && obj.previewVersionId.trim()) bp.previewVersionId = obj.previewVersionId.trim();
    return bp;
  }

  private save(next: Blueprint): Blueprint {
    writeJsonAtomic(this.blueprintPath, next);
    return next;
  }

  getNode(nodeId: string): BlueprintNode | undefined {
    return this.load().nodes.find((node) => node.id === nodeId);
  }

  setOverview(input: SetOverviewInput): Blueprint {
    const cur = this.load();
    const next: Blueprint = { ...cur, version: cur.version + 1, updatedAt: new Date().toISOString() };
    if (input.title !== undefined) {
      const t = typeof input.title === "string" ? input.title.trim() : "";
      if (t) next.title = t; else delete next.title;
    }
    if (input.overview !== undefined) {
      const o = typeof input.overview === "string" ? input.overview.trim() : "";
      if (o) next.overview = o; else delete next.overview;
    }
    if (input.principles !== undefined) {
      const p = sanitizeStringList(input.principles);
      if (p) next.principles = p; else delete next.principles;
    }
    if (input.previewVersionId !== undefined) {
      const pv = typeof input.previewVersionId === "string" ? input.previewVersionId.trim() : "";
      if (pv) next.previewVersionId = pv; else delete next.previewVersionId;
    }
    return this.save(next);
  }

  /** Upsert one section in-place, preserving existing inline notes if omitted. */
  addNode(value: BlueprintNode): Blueprint {
    const rawHasNotes = Boolean(value && typeof value === "object" && "notes" in value && value.notes !== undefined);
    const node = validateNode(value);
    const current = this.load();
    const idx = current.nodes.findIndex((existing) => existing.id === node.id);
    const existing = idx >= 0 ? current.nodes[idx] : undefined;
    if (!rawHasNotes && existing?.notes?.length) node.notes = existing.notes;
    const nodes = [...current.nodes];
    if (idx >= 0) nodes[idx] = node;
    else nodes.push(node);
    return this.save({ ...current, version: current.version + 1, updatedAt: new Date().toISOString(), nodes });
  }

  removeNode(nodeId: string): { removed: boolean; blueprint: Blueprint } {
    const id = typeof nodeId === "string" ? nodeId.trim() : "";
    if (!id) throw new Error("removeNode 需要非空的 nodeId");
    const current = this.load();
    const filtered = current.nodes.filter((n) => n.id !== id).map((n) => {
      if (n.parentId !== id) return n;
      const copy = { ...n };
      delete copy.parentId;
      return copy;
    });
    if (filtered.length === current.nodes.length) return { removed: false, blueprint: current };
    const next = this.save({ ...current, version: current.version + 1, updatedAt: new Date().toISOString(), nodes: filtered });
    return { removed: true, blueprint: next };
  }

  annotateNode(nodeId: string, text: string, author = "human"): { node: BlueprintNode; note: BlueprintNote } {
    const id = typeof nodeId === "string" ? nodeId.trim() : "";
    const clean = typeof text === "string" ? text.trim() : "";
    if (!id) throw new Error("annotateNode 需要非空的 nodeId");
    if (!clean) throw new Error("批注内容不能为空");
    const current = this.load();
    const idx = current.nodes.findIndex((n) => n.id === id);
    if (idx < 0) throw new Error(`未知的蓝图节点：${id}`);
    const note: BlueprintNote = {
      id: `N-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      text: clean,
      author: author.trim() || "human",
      at: new Date().toISOString(),
    };
    const prev = current.nodes[idx];
    const updated: BlueprintNode = { ...prev, notes: [...(prev.notes ?? []), note] };
    const nodes = [...current.nodes];
    nodes[idx] = updated;
    this.save({ ...current, version: current.version + 1, updatedAt: new Date().toISOString(), nodes });
    return { node: updated, note };
  }

  /** Promote draft into blueprint and auto-close any open drafts with matching topic. */
  commitDraft(timeline: TimelineReaderWriter, input: CommitDraftInput): TimelineEvent {
    const node = validateNode(input.node);
    this.addNode(node);
    const whyChanged = typeof input.whyChanged === "string" ? input.whyChanged.trim() : "";
    const explicitDraftId = typeof input.draftId === "string" && input.draftId.trim() ? input.draftId.trim() : undefined;
    const events = timeline.readAll();
    const closed = collectClosedDraftIds(events);
    const matchingIds = events
      .filter((ev) => ev.kind === "draft" && !closed.has(ev.id) && (ev.topic === node.id || ev.id === explicitDraftId))
      .map((ev) => ev.id);
    const draftId = explicitDraftId ?? (matchingIds.length === 1 ? matchingIds[0] : undefined);
    return timeline.append({
      kind: "decision",
      topic: node.id,
      actor: input.actor?.trim() || "coordinator",
      summary: whyChanged ? `更新蓝图「${node.title}」：${whyChanged}` : `更新蓝图「${node.title}」`,
      ...(draftId ? { supersedes: draftId } : {}),
      ...(whyChanged ? { whyChanged } : {}),
      data: {
        nodeId: node.id,
        title: node.title,
        ...(node.summary ? { summary: node.summary } : {}),
        ...(node.previewVersionId ? { previewVersionId: node.previewVersionId } : {}),
        ...(matchingIds.length > 0 ? { closedDraftIds: matchingIds } : {}),
      },
    });
  }

  adoptDraft(
    timeline: TimelineReaderWriter,
    input: AdoptDraftInput,
  ): { node: BlueprintNode; draftId: string; mode: "merge" | "note" | "new"; event: TimelineEvent } {
    return adoptDraftIntoStore(this, timeline, input);
  }

  discardDraft(timeline: TimelineReaderWriter, draftId: string, actor = "human"): { discarded: true; draftId: string; event: TimelineEvent } {
    return discardDraftInTimeline(timeline, draftId, actor);
  }

  loadPreview(): PreviewState {
    if (!existsSync(this.previewPath)) return { currentVersionId: null, approvedVersionId: null, versions: [] };
    const raw = (readJson(this.previewPath) ?? {}) as Partial<PreviewState>;
    return {
      currentVersionId: typeof raw.currentVersionId === "string" ? raw.currentVersionId : null,
      approvedVersionId: typeof raw.approvedVersionId === "string" ? raw.approvedVersionId : null,
      versions: Array.isArray(raw.versions) ? raw.versions : [],
    };
  }

  /** Register, switch, or approve a prototype preview version. */
  managePreview(input: ManagePreviewInput): PreviewState {
    const versionId = typeof input?.versionId === "string" ? input.versionId.trim() : "";
    if (!versionId) throw new Error("managePreview 需要非空的 versionId");
    const state = this.loadPreview();
    const existing = state.versions.find((version) => version.versionId === versionId);
    const now = new Date().toISOString();
    if (input.op === "register") {
      const rawFile = (input.filePath?.trim() || existing?.filePath || "").trim();
      if (!rawFile) throw new Error("注册原型预览必须提供有效的 filePath");
      if (!/^https?:\/\//i.test(rawFile)) {
        const abs = isAbsolute(rawFile) ? resolve(rawFile) : resolve(this.workspaceDir, rawFile);
        const rel = relative(this.workspaceDir, abs);
        if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`预览文件路径越出工作区边界，无法注册：${rawFile}`);
        if (!existsSync(abs)) throw new Error(`预览文件不存在，无法注册：${rawFile}`);
      }
      if (existing) {
        existing.filePath = rawFile;
        if (input.label?.trim()) existing.label = input.label.trim();
      } else {
        state.versions.push({ versionId, filePath: rawFile, label: input.label?.trim() || versionId, registeredAt: now });
      }
    } else if (input.op === "switch") {
      if (!existing) throw new Error(`未知的预览版本：${versionId}`);
      state.currentVersionId = versionId;
    } else if (input.op === "approve") {
      if (!existing) throw new Error(`未知的预览版本：${versionId}`);
      state.currentVersionId = versionId;
      state.approvedVersionId = versionId;
      existing.approvedAt = now;
    } else {
      throw new Error(`未知的预览操作：${String(input.op)}`);
    }
    writeJsonAtomic(this.previewPath, state);
    return state;
  }
}
