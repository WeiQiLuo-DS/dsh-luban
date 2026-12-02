import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { IsolationDriver, IsolationHandle } from "../../core/contracts.ts";

const SHADOW_SKIP = new Set([".git", "node_modules", ".worktrees"]);

const shouldSkip = (name: string) => SHADOW_SKIP.has(name);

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
    if (shouldSkip(entry.name)) continue;
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await collectFiles(root, relPath, out);
    else out.set(relPath, join(root, relPath));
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
}

export interface ShadowChange {
  kind: "A" | "M" | "D";
  path: string;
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
  return {
    id,
    async isAvailable() {
      return true;
    },
    restoreBaseline(workDir, workspaceDir, baselineFiles) {
      if (baselines.has(workDir)) return;
      baselines.set(workDir, {
        workspaceDir,
        files: new Set(baselineFiles),
        hashes: new Map(),
      });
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
            const rel = relative(workspaceDir, src);
            return rel === "" || !rel.split(/[\\/]/).some(shouldSkip);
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
      baselines.set(workDir, { workspaceDir, files: new Set(baselineFiles), hashes });
      return { workDir, driverId: id, meta: { workspaceDir, ticketId, baselineFiles } };
    },
    async diff(workDir) {
      const state = baselines.get(workDir);
      if (!state) throw new Error(`未知的 shadow-dir 工作目录：${workDir}`);
      return (await shadowChanges(workDir, state.workspaceDir, state))
        .map((change) => `${change.kind} ${change.path}`)
        .join("\n");
    },
    async merge(workDir, workspaceDir) {
      const changes = await shadowChanges(workDir, workspaceDir, baselines.get(workDir));
      for (const change of changes.filter((c) => c.kind === "D")) {
        await rm(join(workspaceDir, change.path), { recursive: true, force: true });
      }
      for (const change of changes.filter((c) => c.kind !== "D")) {
        const dest = join(workspaceDir, change.path);
        await mkdir(dirname(dest), { recursive: true });
        await rm(dest, { recursive: true, force: true });
        await copyFile(join(workDir, change.path), dest);
      }
    },
    async cleanup(workDir) {
      baselines.delete(workDir);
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
