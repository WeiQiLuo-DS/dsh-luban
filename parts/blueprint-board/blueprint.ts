import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { TimelineEvent, TimelineReaderWriter } from "../../core/contracts.ts";

/**
 * Confirmed design truth. `blueprint.json` stores only user-approved nodes,
 * each locked by the three positive faces. Progress is never stored here: the
 * four ticket directories are the single status source.
 */
export interface BlueprintNode { id: string; title: string; form: string; scenario: string; capability: string; }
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
    throw new TypeError("Blueprint node must be an object");
  }
  const raw = value as Record<string, unknown>;
  const node = {} as BlueprintNode;
  for (const field of NODE_FIELDS) {
    const text = raw[field];
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error(`Blueprint node requires a non-empty "${field}" string`);
    }
    node[field] = text;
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
    this.blueprintPath = resolve(explicit ?? join(workspace ?? process.cwd(), "blueprint.json"));
    this.workspaceDir = workspace ? resolve(workspace) : dirname(this.blueprintPath);
    this.previewPath = join(this.workspaceDir, "preview", "versions.json");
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

  /** Upsert one confirmed node and atomically rewrite `blueprint.json`. */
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
        ? `Committed blueprint node "${node.title}": ${whyChanged}`
        : `Committed blueprint node "${node.title}"`,
      ...(draftId ? { supersedes: draftId } : {}),
      ...(whyChanged ? { whyChanged } : {}),
      data: { nodeId: node.id, title: node.title, form: node.form, scenario: node.scenario, capability: node.capability },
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
    if (!versionId) throw new Error("managePreview requires a non-empty versionId");
    const state = this.loadPreview();
    const existing = state.versions.find((version) => version.versionId === versionId);
    const now = new Date().toISOString();

    if (input.op === "register") {
      if (existing) {
        if (input.filePath?.trim()) existing.filePath = input.filePath;
        if (input.label?.trim()) existing.label = input.label;
      } else {
        state.versions.push({
          versionId,
          filePath: input.filePath?.trim() || `preview/${versionId}`,
          label: input.label?.trim() || versionId,
          registeredAt: now,
        });
      }
    } else if (input.op === "switch") {
      if (!existing) throw new Error(`Unknown preview version: ${versionId}`);
      state.currentVersionId = versionId;
    } else if (input.op === "approve") {
      if (!existing) throw new Error(`Unknown preview version: ${versionId}`);
      state.currentVersionId = versionId;
      state.approvedVersionId = versionId;
      existing.approvedAt = now;
    } else {
      throw new Error(`Unknown preview op: ${String(input.op)}`);
    }

    writeJsonAtomic(this.previewPath, state);
    return state;
  }
}
