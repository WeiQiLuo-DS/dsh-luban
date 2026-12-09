import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { IsolationDriver, IsolationHandle } from "../../core/contracts.ts";

const SHADOW_SKIP = new Set([".git", "node_modules", ".worktrees"]);
const BASELINE_DIR = ".shadow-baselines";

const shouldSkip = (name: string) => SHADOW_SKIP.has(name);
const normPathKey = (target: string): string => {
  const full = resolve(target);
  return process.platform === "win32" ? full.toLowerCase() : full;
};
const baselineFileFor = (workspaceDir: string, workDir: string): string => {
  const key = createHash("sha256").update(normPathKey(workDir)).digest("hex").slice(0, 16);
  return join(workspaceDir, ".workbench", BASELINE_DIR, `${key}.json`);
};

export class ShadowMergeConflictError extends Error {
  readonly conflict = true;
  readonly paths: string[];
  constructor(paths: string[]) {
    super(`shadow-dir 合并冲突（主工程在隔离施工期间已修改同一文件）：${paths.join(", ")}`);
    this.name = "ShadowMergeConflictError";
    this.paths = paths;
  }
}

function isProtectedWorkbenchPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/");
  return (
    norm === "timeline.jsonl" ||
    norm === "review.md" ||
    norm.endsWith("/review.md") ||
    norm === "tickets" ||
    norm.startsWith("tickets/") ||
    norm === ".workbench" ||
    norm.startsWith(".workbench/")
  );
}

async function collectFiles(root: string, rel = "", out = new Map<string, string>()): Promise<Map<string, string>> {
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    if (shouldSkip(entry.name) || entry.isSymbolicLink()) continue;
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (isProtectedWorkbenchPath(relPath)) continue;
    const full = join(root, relPath);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) await collectFiles(root, relPath, out);
    else if (st.isFile()) out.set(relPath, full);
  }
  return out;
}

async function fileHash(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

async function sameContent(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([stat(left), stat(right)]);
  if (a.size !== b.size) return false;
  const [leftBuf, rightBuf] = await Promise.all([readFile(left), readFile(right)]);
  return leftBuf.equals(rightBuf);
}

export interface ShadowBaselineState {
  workspaceDir: string;
  files: Set<string>;
  hashes: Map<string, string>;
  completeHashes?: boolean;
}

export interface ShadowChange {
  kind: "A" | "M" | "D";
  path: string;
}

function readDiskBaseline(workspaceDir: string, workDir: string): ShadowBaselineState | undefined {
  const file = baselineFileFor(workspaceDir, workDir);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as {
      files?: unknown;
      hashes?: Record<string, unknown>;
    };
    const hashes = new Map<string, string>();
    for (const [k, v] of Object.entries(raw.hashes ?? {})) {
      if (typeof v === "string") hashes.set(k, v);
    }
    const files = new Set<string>(
      Array.isArray(raw.files) ? raw.files.filter((x): x is string => typeof x === "string") : [...hashes.keys()],
    );
    return { workspaceDir, files, hashes, completeHashes: true };
  } catch {
    return undefined;
  }
}

async function matchesBaseline(relPath: string, filePath: string, state?: ShadowBaselineState): Promise<boolean> {
  const expected = state?.hashes.get(relPath);
  if (!expected) return false;
  return (await fileHash(filePath)) === expected;
}

async function shadowChanges(
  workDir: string,
  workspaceDir: string,
  state?: ShadowBaselineState,
): Promise<ShadowChange[]> {
  const [shadow, workspace] = await Promise.all([collectFiles(workDir), collectFiles(workspaceDir)]);
  const changes: ShadowChange[] = [];
  for (const [relPath, shadowPath] of shadow) {
    const workspacePath = workspace.get(relPath);
    if (!workspacePath) {
      if (!state?.files.has(relPath) || !(await matchesBaseline(relPath, shadowPath, state))) {
        changes.push({ kind: "A", path: relPath });
      }
    } else if (!(await sameContent(workspacePath, shadowPath))) {
      if (state?.hashes && (await matchesBaseline(relPath, shadowPath, state))) {
        continue;
      }
      changes.push({ kind: "M", path: relPath });
    }
  }
  if (state) {
    for (const relPath of workspace.keys()) {
      if (!shadow.has(relPath) && state.files.has(relPath) && !isProtectedWorkbenchPath(relPath)) {
        changes.push({ kind: "D", path: relPath });
      }
    }
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface ShadowDriverInternal extends IsolationDriver {
  restoreBaseline: (workDir: string, workspaceDir: string, baselineFiles: string[]) => void;
}

export function createShadowDirDriver(): ShadowDriverInternal {
  const id = "shadow-dir";
  const baselines = new Map<string, ShadowBaselineState>();
  const loadState = (workDir: string, workspaceDir: string): ShadowBaselineState | undefined => {
    const k = normPathKey(workDir);
    const cur = baselines.get(k);
    if (cur && (cur.completeHashes || cur.hashes.size > 0)) return cur;
    const disk = readDiskBaseline(workspaceDir, workDir);
    if (disk) {
      baselines.set(k, disk);
      return disk;
    }
    return cur;
  };
  return {
    id,
    async isAvailable() {
      return true;
    },
    restoreBaseline(workDir, workspaceDir, baselineFiles) {
      const k = normPathKey(workDir);
      const cur = baselines.get(k);
      if (cur && cur.completeHashes) return;
      const disk = readDiskBaseline(workspaceDir, workDir);
      if (disk) {
        baselines.set(k, disk);
        return;
      }
      if (!cur) {
        baselines.set(k, {
          workspaceDir,
          files: new Set(baselineFiles),
          hashes: new Map(),
          completeHashes: false,
        });
      }
    },
    async prepare(ticketId, workspaceDir, opts): Promise<IsolationHandle> {
      let workDir: string;
      const requestedTarget = opts?.targetWorkDir?.trim();
      if (requestedTarget) {
        workDir = isAbsolute(requestedTarget) ? resolve(requestedTarget) : resolve(workspaceDir, requestedTarget);
        if (existsSync(workDir)) {
          if (readdirSync(workDir).length === 0) {
            await rm(workDir, { recursive: true, force: true });
          } else {
            throw new Error(`目标目录已存在非空残留文件，无法创建 shadow-dir 隔离工作区：${workDir}`);
          }
        }
        await mkdir(workDir, { recursive: true });
      } else {
        workDir = await mkdtemp(join(tmpdir(), "dsh-shadow-"));
      }
      try {
        await cp(workspaceDir, workDir, {
          recursive: true,
          filter: (src) => {
            const rel = relative(workspaceDir, src).replaceAll("\\", "/");
            if (rel === "") return true;
            try {
              if (lstatSync(src).isSymbolicLink()) return false;
            } catch {
              return false;
            }
            if (rel.split("/").some(shouldSkip)) return false;
            return !isProtectedWorkbenchPath(rel);
          },
        });
      } catch (err) {
        await rm(workDir, { recursive: true, force: true });
        throw err;
      }
      const collected = await collectFiles(workDir);
      const hashes = new Map<string, string>();
      for (const [relPath, fullPath] of collected) {
        hashes.set(relPath, await fileHash(fullPath));
      }
      const baselineFiles = [...collected.keys()].sort();
      baselines.set(normPathKey(workDir), { workspaceDir, files: new Set(baselineFiles), hashes, completeHashes: true });
      const bFile = baselineFileFor(workspaceDir, workDir);
      mkdirSync(dirname(bFile), { recursive: true });
      writeFileSync(bFile, JSON.stringify({ files: baselineFiles, hashes: Object.fromEntries(hashes) }), "utf8");
      return { workDir, driverId: id, meta: { workspaceDir, ticketId, baselineFiles } };
    },
    async diff(workDir) {
      const state = baselines.get(normPathKey(workDir));
      if (!state) throw new Error(`未知的 shadow-dir 工作目录：${workDir}`);
      return (await shadowChanges(workDir, state.workspaceDir, state))
        .map((change) => `${change.kind} ${change.path}`)
        .join("\n");
    },
    async merge(workDir, workspaceDir) {
      const state = loadState(workDir, workspaceDir);
      const [shadow, workspace] = await Promise.all([collectFiles(workDir), collectFiles(workspaceDir)]);
      const allPaths = new Set<string>([...(state ? state.files : []), ...shadow.keys(), ...workspace.keys()]);
      const hasFullBase = Boolean(state && (state.completeHashes || state.hashes.size > 0 || state.files.size === 0));
      const conflicts: string[] = [];
      const toCopy: string[] = [];
      const toDelete: string[] = [];
      for (const relPath of [...allPaths].sort()) {
        if (isProtectedWorkbenchPath(relPath)) continue;
        const workerHash = shadow.has(relPath) ? await fileHash(shadow.get(relPath)!) : undefined;
        const mainHash = workspace.has(relPath) ? await fileHash(workspace.get(relPath)!) : undefined;
        if (workerHash === mainHash) continue;
        if (hasFullBase && state) {
          const baseHash = state.hashes.get(relPath);
          if (workerHash === baseHash) continue; // worker did not touch it; preserve main
          if (mainHash !== baseHash) { conflicts.push(relPath); continue; }
          if (workerHash === undefined) toDelete.push(relPath);
          else toCopy.push(relPath);
        } else {
          conflicts.push(relPath);
        }
      }
      if (conflicts.length > 0) throw new ShadowMergeConflictError(conflicts);
      for (const relPath of toDelete) {
        await rm(join(workspaceDir, relPath), { recursive: true, force: true });
      }
      for (const relPath of toCopy) {
        const dest = join(workspaceDir, relPath);
        await mkdir(dirname(dest), { recursive: true });
        await rm(dest, { recursive: true, force: true });
        await copyFile(join(workDir, relPath), dest);
      }
    },
    async cleanup(workDir) {
      const k = normPathKey(workDir);
      const wsDir = baselines.get(k)?.workspaceDir;
      baselines.delete(k);
      if (wsDir) await rm(baselineFileFor(wsDir, workDir), { force: true }).catch(() => {});
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

export function createNoneDriver(): IsolationDriver {
  return {
    id: "none",
    async isAvailable() {
      return true;
    },
    async prepare(ticketId, workspaceDir) {
      return { workDir: workspaceDir, driverId: "none", meta: { ticketId } };
    },
    async diff() {
      return "";
    },
    async merge() {},
    async cleanup() {},
  };
}
