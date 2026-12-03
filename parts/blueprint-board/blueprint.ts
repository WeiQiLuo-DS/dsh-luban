import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  WORKBENCH_DIR_NAME,
  resolveBlueprintPath,
  resolvePreviewIndexPath,
  type TimelineEvent,
  type TimelineReaderWriter,
} from "../../core/contracts.ts";

/**
 * Confirmed design truth. `.workbench/blueprint.json` stores only user-approved nodes,
 * each locked by the three positive faces. Progress is never stored here: the
 * four ticket directories under `.workbench/tickets/` are the single status source.
 */
export interface BlueprintNode { id: string; title: string; form: string; scenario: string; capability: string; previewVersionId?: string; }
export interface Blueprint { version: number; updatedAt: string; nodes: BlueprintNode[]; }
export interface CommitDraftInput { draftId?: string; node: BlueprintNode; whyChanged: string; actor: string; }
export interface PreviewVersion { versionId: string; filePath: string; label: string; registeredAt: string; approvedAt?: string; }
export interface PreviewState { currentVersionId: string | null; approvedVersionId: string | null; versions: PreviewVersion[]; }
export type PreviewOp = "register" | "switch" | "approve";
export interface ManagePreviewInput { op: PreviewOp; versionId: string; filePath?: string; label?: string; }
export interface BlueprintStoreOptions { workspaceDir?: string; root?: string; blueprintPath?: string; filePath?: string; }

export const NODE_FIELDS = ["id", "title", "form", "scenario", "capability"] as const;

/** Validate the three faces; unknown keys (including `status`) are dropped. */
export function validateNode(value: unknown): BlueprintNode {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("蓝图节点必须是 JSON 对象");
  }
  const raw = value as Record<string, unknown>;
  const node = {} as BlueprintNode;
  for (const field of NODE_FIELDS) {
    const text = raw[field];
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error(`蓝图节点缺少非空字段 "${field}"`);
    }
    node[field] = text;
  }
  if (typeof raw.previewVersionId === "string" && raw.previewVersionId.trim().length > 0) {
    node.previewVersionId = raw.previewVersionId.trim();
  }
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

  /** Read confirmed truth. A missing file is a valid empty blueprint. */
  load(): Blueprint {
    if (!existsSync(this.blueprintPath)) return { version: 1, updatedAt: "", nodes: [] };
    const raw = readJson(this.blueprintPath);
    const object = raw && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const nodes = (Array.isArray(raw) ? raw : object.nodes) as unknown;
    return {
      version: typeof object.version === "number" ? object.version : 1,
      updatedAt: typeof object.updatedAt === "string" ? object.updatedAt : "",
      nodes: Array.isArray(nodes) ? nodes.map(validateNode) : [],
    };
  }

  getNode(nodeId: string): BlueprintNode | undefined {
    return this.load().nodes.find((node) => node.id === nodeId);
  }

  /** Upsert one confirmed node and atomically rewrite `.workbench/blueprint.json`. */
  addNode(value: BlueprintNode): Blueprint {
    const node = validateNode(value);
    const current = this.load();
    const nodes = current.nodes.filter((existing) => existing.id !== node.id);
    nodes.push(node);
    const next: Blueprint = { version: current.version + 1, updatedAt: new Date().toISOString(), nodes };
    writeJsonAtomic(this.blueprintPath, next);
    return next;
  }

  /**
   * Promote a scratchpad draft into confirmed truth. `supersedes: draftId` is
   * also how the timeline projects the original draft as closed.
   */
  commitDraft(timeline: TimelineReaderWriter, input: CommitDraftInput): TimelineEvent {
    const node = validateNode(input.node);
    this.addNode(node);
    const whyChanged = typeof input.whyChanged === "string" ? input.whyChanged.trim() : "";
    const draftId = typeof input.draftId === "string" && input.draftId.trim() ? input.draftId.trim() : undefined;
    return timeline.append({
      kind: "decision",
      topic: node.id,
      actor: input.actor?.trim() || "coordinator",
      summary: whyChanged
        ? `定稿蓝图节点「${node.title}」：${whyChanged}`
        : `定稿蓝图节点「${node.title}」`,
      ...(draftId ? { supersedes: draftId } : {}),
      ...(whyChanged ? { whyChanged } : {}),
      data: {
        nodeId: node.id,
        title: node.title,
        form: node.form,
        scenario: node.scenario,
        capability: node.capability,
        ...(node.previewVersionId ? { previewVersionId: node.previewVersionId } : {}),
      },
    });
  }

  loadPreview(): PreviewState {
    if (!existsSync(this.previewPath)) {
      return { currentVersionId: null, approvedVersionId: null, versions: [] };
    }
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
        if (rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error(`预览文件路径越出工作区边界，无法注册：${rawFile}`);
        }
        if (!existsSync(abs)) {
          throw new Error(`预览文件不存在，无法注册：${rawFile}`);
        }
      }
      if (existing) {
        existing.filePath = rawFile;
        if (input.label?.trim()) existing.label = input.label.trim();
      } else {
        state.versions.push({
          versionId,
          filePath: rawFile,
          label: input.label?.trim() || versionId,
          registeredAt: now,
        });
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
