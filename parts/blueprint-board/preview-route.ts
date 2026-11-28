import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve, sep } from "node:path";
import type { RouteHandler, TimelineEvent, TimelineReaderWriter } from "../../core/contracts.ts";
import type { BlueprintStore } from "./blueprint.ts";

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
};

/** Project open (unclosed) scratchpad drafts directly from timeline.jsonl. */
export function collectOpenDrafts(timeline: TimelineReaderWriter): TimelineEvent[] {
  const all = timeline.readAll();
  const closed = new Set<string>();
  for (const ev of all) {
    if (ev.supersedes) closed.add(ev.supersedes);
    const closedId = ev.data?.closedDraftId;
    if (typeof closedId === "string" && closedId) closed.add(closedId);
  }
  return all.filter((ev) => ev.kind === "draft" && !closed.has(ev.id));
}

function sendStatus(res: any, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(JSON.stringify({ error: message }));
}

function isContained(rootDir: string, candidatePath: string): boolean {
  const root = resolve(rootDir);
  const full = resolve(candidatePath);
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normFull = process.platform === "win32" ? full.toLowerCase() : full;
  if (normFull === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normFull.startsWith(prefix);
}

/**
 * Safe read-only preview endpoint (`GET /api/workbench-v2/preview?versionId=...`).
 * Serves ONLY registered preview versions contained inside workspaceDir.
 */
export function createPreviewRouteHandler(
  workspaceDir: string,
  blueprint: BlueprintStore,
): RouteHandler {
  return ({ req, res, url }) => {
    const httpReq = req as { method?: string };
    const httpRes = res as {
      statusCode: number;
      setHeader?: (k: string, v: string) => void;
      end?: (body?: Buffer | string) => void;
    };
    const method = (httpReq?.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      httpRes.setHeader?.("allow", "GET");
      sendStatus(httpRes, 405, `Method ${method} not allowed`);
      return;
    }

    const state = blueprint.loadPreview();
    const requestedId = url.searchParams.get("versionId")?.trim() || "";
    const targetId = requestedId || state.approvedVersionId || state.currentVersionId || state.versions.at(-1)?.versionId || "";
    const version = targetId ? state.versions.find((v) => v.versionId === targetId) : undefined;
    if (!version) {
      sendStatus(httpRes, 404, targetId ? `Preview version not found: ${targetId}` : "No registered preview version");
      return;
    }

    const rawPath = version.filePath.trim();
    if (!rawPath || /^https?:\/\//i.test(rawPath)) {
      sendStatus(httpRes, 400, "External URL previews are not served through local /preview");
      return;
    }
    const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceDir, rawPath);
    if (!isContained(workspaceDir, resolved)) {
      sendStatus(httpRes, 403, "Preview file escapes workspace boundary");
      return;
    }
    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      sendStatus(httpRes, 404, `Preview file missing on disk: ${rawPath}`);
      return;
    }

    const ext = extname(resolved).toLowerCase();
    const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";
    const bytes = readFileSync(resolved);
    httpRes.statusCode = 200;
    httpRes.setHeader?.("content-type", contentType);
    httpRes.setHeader?.("cache-control", "no-store");
    httpRes.setHeader?.("x-content-type-options", "nosniff");
    httpRes.end?.(bytes);
  };
}
