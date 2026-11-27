import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { IsolationDriver, IsolationHandle, PartDefinition } from "../../core/contracts.ts";

export { captureOutput, DEFAULT_INLINE_LIMIT, runWithCapture } from "./capture.ts";
export type {
  CaptureResult,
  InlineCaptureResult,
  RunCaptureOptions,
  RunCaptureResult,
  SpilledCaptureResult,
} from "./capture.ts";

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCommand(file: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    );
  });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runCommand("git", args, cwd);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`git ${args.join(" ")} failed (${result.code}): ${detail}`);
  }
  return result.stdout;
}

function safeTicketId(ticketId: string): string {
  const safe = ticketId
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80);
  return safe || "ticket";
}

async function availableBranch(workspaceDir: string, base: string): Promise<string> {
  let branch = base;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const found = await runCommand("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], workspaceDir);
    if (found.code !== 0) return branch;
    branch = `${base}-${randomBytes(3).toString("hex")}`;
  }
  throw new Error(`Unable to allocate a branch name for ${base}`);
}

export function createGitWorktreeDriver(): IsolationDriver {
  const id = "git-worktree";
  return {
    id,
    async isAvailable(workspaceDir) {
      try {
        const result = await git(workspaceDir, ["rev-parse", "--is-inside-work-tree"]);
        return result.trim() === "true";
      } catch {
        return false;
      }
    },
    async prepare(ticketId, workspaceDir): Promise<IsolationHandle> {
      const safe = safeTicketId(ticketId);
      const workDir = join(workspaceDir, ".worktrees", safe);
      if (existsSync(workDir)) throw new Error(`Worktree already exists: ${workDir}`);
      await mkdir(join(workspaceDir, ".worktrees"), { recursive: true });
      const branch = await availableBranch(workspaceDir, `worktree/${safe}`);
      await git(workspaceDir, ["worktree", "add", "-b", branch, workDir, "HEAD"]);
      return { workDir, driverId: id, meta: { branch, workspaceDir, ticketId } };
    },
    async diff(workDir) {
      const status = (await git(workDir, ["status", "--short"])).trimEnd();
      const patch = (await git(workDir, ["diff", "HEAD"])).trimEnd();
      return [status, patch].filter(Boolean).join("\n");
    },
    async merge(workDir, workspaceDir) {
      const branch = (await git(workDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      if (!branch || branch === "HEAD") throw new Error("Cannot merge a detached worktree HEAD");
      await git(workDir, ["add", "-A"]);
      const staged = await runCommand("git", ["diff", "--cached", "--quiet"], workDir);
      if (staged.code === 1) {
        await git(workDir, [
          "-c", "user.name=dsh-workbench",
          "-c", "user.email=dsh@workbench.local",
          "commit", "-m", `worktree isolation: ${branch}`,
        ]);
      } else if (staged.code !== 0) {
        throw new Error(`Unable to inspect staged changes: ${staged.stderr.trim()}`);
      }
      const target = (await git(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      if (!target || target === "HEAD") throw new Error("Cannot merge into a detached workspace HEAD");
      await git(workspaceDir, ["merge", "--no-edit", branch]);
    },
    async cleanup(workDir) {
      if (!existsSync(workDir)) return;
      const common = (
        await git(workDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      ).trim();
      const mainRoot = isAbsolute(common) ? dirname(common) : dirname(resolve(workDir, common));
      await git(mainRoot, ["worktree", "remove", "--force", workDir]);
    },
  };
}

const SHADOW_SKIP = new Set([".git", "node_modules", ".worktrees"]);

const shouldSkip = (name: string) => SHADOW_SKIP.has(name);

async function collectFiles(root: string, rel = "", out = new Map<string, string>()): Promise<Map<string, string>> {
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    if (shouldSkip(entry.name)) continue;
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await collectFiles(root, relPath, out);
    else out.set(relPath, join(root, relPath));
  }
  return out;
}

async function sameContent(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([stat(left), stat(right)]);
  if (a.size !== b.size) return false;
  const [leftBuf, rightBuf] = await Promise.all([readFile(left), readFile(right)]);
  return leftBuf.equals(rightBuf);
}

interface ShadowChange {
  kind: "A" | "M" | "D";
  path: string;
}

async function shadowChanges(workDir: string, workspaceDir: string): Promise<ShadowChange[]> {
  const [shadow, workspace] = await Promise.all([collectFiles(workDir), collectFiles(workspaceDir)]);
  const changes: ShadowChange[] = [];
  for (const [relPath, shadowPath] of shadow) {
    const workspacePath = workspace.get(relPath);
    if (!workspacePath) changes.push({ kind: "A", path: relPath });
    else if (!(await sameContent(workspacePath, shadowPath))) changes.push({ kind: "M", path: relPath });
  }
  for (const relPath of workspace.keys()) {
    if (!shadow.has(relPath)) changes.push({ kind: "D", path: relPath });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function createShadowDirDriver(): IsolationDriver {
  const id = "shadow-dir";
  const origins = new Map<string, string>();
  return {
    id,
    async isAvailable() {
      return true;
    },
    async prepare(ticketId, workspaceDir): Promise<IsolationHandle> {
      const workDir = await mkdtemp(join(tmpdir(), "dsh-shadow-"));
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
      origins.set(workDir, workspaceDir);
      return { workDir, driverId: id, meta: { workspaceDir, ticketId } };
    },
    async diff(workDir) {
      const workspaceDir = origins.get(workDir);
      if (!workspaceDir) throw new Error(`Unknown shadow workdir: ${workDir}`);
      return (await shadowChanges(workDir, workspaceDir))
        .map((change) => `${change.kind} ${change.path}`)
        .join("\n");
    },
    async merge(workDir, workspaceDir) {
      const changes = await shadowChanges(workDir, workspaceDir);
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
      origins.delete(workDir);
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

export const worktreeIsolationPart: PartDefinition = {
  id: "worktree-isolation",
  name: "Worktree Isolation",
  summary: "Git worktree, shadow-directory, and shared-workspace isolation drivers.",
  requires: [],
  provides: ["isolation:git-worktree", "isolation:shadow-dir", "isolation:none"],
  standalone: true,
  mount(chassis) {
    chassis.registerIsolation(createGitWorktreeDriver());
    chassis.registerIsolation(createShadowDirDriver());
    chassis.registerIsolation(createNoneDriver());
  },
};
