import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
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
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
};

/** Project open (unclosed) scratchpad drafts directly from timeline.jsonl. */
export function collectOpenDrafts(timeline: TimelineReaderWriter): TimelineEvent[] {
  const all = timeline.readAll();
  const closed = new Set<string>();
  for (const ev of all) {
    if (ev.supersedes) closed.add(ev.supersedes);
    const closedId = ev.data?.closedDraftId;
    if (typeof closedId === "string" && closedId) closed.add(closedId);
    const closedIds = ev.data?.closedDraftIds;
    if (Array.isArray(closedIds)) {
      for (const id of closedIds) if (typeof id === "string" && id) closed.add(id);
    }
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

function hasUnsafeSegment(raw: string): boolean {
  return raw.includes("\0") || raw.split(/[\\/]/).some((seg) => seg === "..");
}

function parsePreviewTail(pathname: string, versions: readonly { versionId: string }[]): {
  pathVersionId?: string;
  pathAsset?: string;
  malformed?: boolean;
  traversal?: boolean;
} {
  const idx = pathname.indexOf("/preview");
  if (idx < 0) return {};
  const tail = pathname.slice(idx + "/preview".length);
  if (!tail || tail === "/") return {};
  const segments = tail.slice(1).split("/").filter(Boolean);
  if (segments.length === 0) return {};
  const decoded: string[] = [];
  for (const seg of segments) {
    try {
      const value = decodeURIComponent(seg);
      if (hasUnsafeSegment(value) || value.includes("\\")) return { traversal: true };
      decoded.push(value);
    } catch {
      return { malformed: true };
    }
  }
  if (versions.some((v) => v.versionId === decoded[0])) {
    return {
      pathVersionId: decoded[0],
      ...(decoded.length > 1 ? { pathAsset: decoded.slice(1).join("/") } : {}),
    };
  }
  return { pathAsset: decoded.join("/") };
}

function isSensitivePath(workspaceRoot: string, targetPath: string): boolean {
  const rel = relative(workspaceRoot, targetPath).replaceAll("\\", "/");
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return true;
  const lower = rel.toLowerCase();
  if (lower === ".git" || lower.startsWith(".git/")) return true;
  if (lower === ".env" || /(^|\/)\.env($|\.)/.test(lower)) return true;
  if (lower === ".workbench" || (lower.startsWith(".workbench/") && !lower.startsWith(".workbench/preview/"))) return true;
  return false;
}

function readHeader(headers: Record<string, unknown> | undefined, name: string): string {
  if (!headers) return "";
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = headers[key];
    const val = Array.isArray(raw) ? raw[0] : raw;
    return typeof val === "string" ? val.trim() : "";
  }
  return "";
}

function parseByteRange(rawHeader: string, totalSize: number): { start: number; end: number } | null {
  if (totalSize <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rawHeader.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) return null;
  return { start, end };
}

function readFileSlice(resolved: string, start: number, end: number): Buffer {
  const len = end - start + 1;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(resolved, "r");
  try {
    let offset = 0;
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === len ? buf : buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function sendPreviewBytes(
  httpReq: { headers?: Record<string, unknown> },
  httpRes: {
    statusCode: number;
    setHeader?: (k: string, v: string) => void;
    end?: (body?: Buffer | string) => void;
  },
  resolved: string,
  isHead = false,
): void {
  const ext = extname(resolved).toLowerCase();
  const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";
  const totalSize = statSync(resolved).size;
  httpRes.setHeader?.("content-type", contentType);
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.setHeader?.("x-content-type-options", "nosniff");
  httpRes.setHeader?.("accept-ranges", "bytes");

  const rangeHeader = readHeader(httpReq?.headers, "range");
  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, totalSize);
    if (!parsed) {
      httpRes.statusCode = 416;
      httpRes.setHeader?.("content-range", `bytes */${totalSize}`);
      httpRes.end?.();
      return;
    }
    const slice = readFileSlice(resolved, parsed.start, parsed.end);
    httpRes.statusCode = 206;
    httpRes.setHeader?.("content-range", `bytes ${parsed.start}-${parsed.start + slice.length - 1}/${totalSize}`);
    httpRes.setHeader?.("content-length", String(slice.length));
    httpRes.end?.(isHead ? undefined : slice);
    return;
  }

  httpRes.statusCode = 200;
  httpRes.setHeader?.("content-length", String(totalSize));
  httpRes.end?.(isHead ? undefined : readFileSync(resolved));
}

/**
 * Safe read-only preview endpoint (`GET /api/workbench-v2/preview?versionId=...`).
 * Serves registered preview entries and relative static assets inside the preview
 * directory while strictly blocking directory traversal outside workspaceDir/preview.
 */
export function createPreviewRouteHandler(
  workspaceDir: string,
  blueprint: BlueprintStore,
): RouteHandler {
  return ({ req, res, url }) => {
    const httpReq = req as { method?: string; headers?: Record<string, unknown> };
    const httpRes = res as {
      statusCode: number;
      setHeader?: (k: string, v: string) => void;
      end?: (body?: Buffer | string) => void;
    };
    const method = (httpReq?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      httpRes.setHeader?.("allow", "GET, HEAD");
      sendStatus(httpRes, 405, `不允许使用 ${method} 方法访问预览路由`);
      return;
    }

    const state = blueprint.loadPreview();
    const tail = parsePreviewTail(url.pathname, state.versions);
    if (tail.traversal) {
      sendStatus(httpRes, 403, "禁止越权访问预览目录之外的路径");
      return;
    }
    if (tail.malformed) {
      sendStatus(httpRes, 400, "非法的预览资源路径编码");
      return;
    }

    const requestedId = url.searchParams.get("versionId")?.trim() || tail.pathVersionId || "";
    const targetId = requestedId || state.approvedVersionId || state.currentVersionId || state.versions.at(-1)?.versionId || "";
    const version = targetId ? state.versions.find((v) => v.versionId === targetId) : undefined;
    if (!version) {
      sendStatus(httpRes, 404, targetId ? `未找到预览版本：${targetId}` : "当前尚未注册任何预览版本");
      return;
    }

    const rawPath = version.filePath.trim();
    if (!rawPath || /^https?:\/\//i.test(rawPath)) {
      sendStatus(httpRes, 400, "外部 URL 预览不通过本地 /preview 路由提供");
      return;
    }
    const entryResolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceDir, rawPath);
    if (!isContained(workspaceDir, entryResolved)) {
      sendStatus(httpRes, 403, "预览文件路径越出工作区边界");
      return;
    }

    if (!existsSync(entryResolved)) {
      sendStatus(httpRes, 404, `磁盘上未找到预览入口：${rawPath}`);
      return;
    }

    const queryAsset = url.searchParams.get("asset")?.trim() || url.searchParams.get("file")?.trim() || "";
    const relAsset = queryAsset || tail.pathAsset || "";
    let resolved = entryResolved;
    if (relAsset) {
      if (isAbsolute(relAsset) || hasUnsafeSegment(relAsset)) {
        sendStatus(httpRes, 403, "静态资源路径越出预览目录边界");
        return;
      }
      const entryDir = statSync(entryResolved).isDirectory() ? entryResolved : dirname(entryResolved);
      resolved = resolve(entryDir, relAsset);
      if (!isContained(entryDir, resolved) || !isContained(workspaceDir, resolved)) {
        sendStatus(httpRes, 403, "静态资源路径越出预览目录边界");
        return;
      }
    }

    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      sendStatus(httpRes, 404, `磁盘上未找到预览文件：${relAsset || rawPath}`);
      return;
    }

    const realWs = realpathSync(workspaceDir);
    const realEntry = realpathSync(entryResolved);
    const realTarget = realpathSync(resolved);
    const realEntryDir = statSync(realEntry).isDirectory() ? realEntry : dirname(realEntry);
    if (!isContained(realWs, realEntry) || !isContained(realWs, realTarget) || (relAsset && !isContained(realEntryDir, realTarget))) {
      sendStatus(httpRes, 403, "预览资源通过链接越出工作区或预览目录边界");
      return;
    }
    if (isSensitivePath(realWs, realTarget)) {
      sendStatus(httpRes, 403, "禁止通过预览路由读取工作区敏感文件");
      return;
    }

    sendPreviewBytes(httpReq, httpRes, resolved, method === "HEAD");
  };
}
