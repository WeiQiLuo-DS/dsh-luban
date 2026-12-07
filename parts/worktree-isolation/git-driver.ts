import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { IsolationDriver, IsolationHandle } from "../../core/contracts.ts";

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runCommand(file: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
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
    throw new Error(`git ${args.join(" ")} 失败 (${result.code}): ${detail}`);
  }
  return result.stdout;
}

export function normPath(target: string): string {
  const full = resolve(target);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

export function samePath(left: string, right: string): boolean {
  return normPath(left) === normPath(right);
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
  throw new Error(`无法为 ${base} 分配可用分支名`);
}

async function listRegisteredWorktrees(workspaceDir: string): Promise<Map<string, string>> {
  const result = await runCommand("git", ["worktree", "list", "--porcelain"], workspaceDir);
  const map = new Map<string, string>();
  if (result.code !== 0) return map;
  let currentPath = "";
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentPath = "";
      continue;
    }
    if (line.startsWith("worktree ")) {
      currentPath = normPath(line.slice("worktree ".length));
      map.set(currentPath, "");
    } else if (line.startsWith("branch ") && currentPath) {
      map.set(currentPath, line.slice("branch ".length).replace(/^refs\/heads\//, ""));
    }
  }
  return map;
}

async function ensureLocalWorktreeExclude(workspaceDir: string): Promise<void> {
  try {
    const common = (await git(workspaceDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    const excludeFile = join(isAbsolute(common) ? common : resolve(workspaceDir, common), "info", "exclude");
    await mkdir(dirname(excludeFile), { recursive: true });
    const content = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
    if (!/(^|\r?\n)\.worktrees\/?(\r?\n|$)/.test(content)) {
      appendFileSync(excludeFile, `${content.length > 0 && !content.endsWith("\n") ? "\n" : ""}.worktrees/\n`, "utf8");
    }
  } catch { /* best-effort local exclude */ }
}

/**
 * A slot directory is only wipe-able when it is a strict descendant of a `.worktrees/` directory.
 * This is the last line of defence against a buggy caller handing us the real repository root.
 */
function resolveUnderWorktrees(target: string): string | undefined {
  const full = resolve(target);
  const segments = full.split(/[\\/]+/).filter(Boolean);
  let index = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i].toLowerCase() === ".worktrees") { index = i; break; }
  }
  if (index <= 0 || index >= segments.length - 1) return undefined;
  return full;
}

/** Remove a symlink/junction entry itself, never the directory it points at. */
function removeLinkEntry(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    try { rmdirSync(path); } catch { /* already gone */ }
  }
}

function unlinkLinksRecursively(dirPath: string): void {
  let stat;
  try { stat = lstatSync(dirPath); } catch { return; }
  if (stat.isSymbolicLink()) {
    removeLinkEntry(dirPath);
    return;
  }
  if (!stat.isDirectory()) return;
  let names: string[];
  try { names = readdirSync(dirPath); } catch { return; }
  for (const name of names) unlinkLinksRecursively(join(dirPath, name));
}

function wipeEntry(path: string): void {
  let stat;
  try { stat = lstatSync(path); } catch { return; }
  if (stat.isSymbolicLink()) { removeLinkEntry(path); return; }
  if (stat.isDirectory()) {
    let names: string[];
    try { names = readdirSync(path); } catch { return; }
    for (const name of names) wipeEntry(join(path, name));
    try { rmdirSync(path); } catch { /* ignore */ }
    return;
  }
  try { unlinkSync(path); } catch { /* ignore */ }
}

/**
 * Wipe a stale `.worktrees/<slot>` directory (untracked leftovers, nested node_modules, or
 * Windows directory junctions created by package managers). Junctions are removed as link
 * entries via lstat so the real repository's node_modules is never followed or touched.
 */
export function wipeSlotDir(target: string): void {
  const full = resolveUnderWorktrees(target);
  if (!full) {
    throw new Error(`拒绝清理非 .worktrees/ 槽位路径（防越界）：${target}`);
  }
  let stat;
  try { stat = lstatSync(full); } catch { return; }
  if (stat.isSymbolicLink()) { removeLinkEntry(full); return; }
  if (!stat.isDirectory()) {
    try { unlinkSync(full); } catch { /* ignore */ }
    return;
  }
  for (const name of readdirSync(full)) wipeEntry(join(full, name));
  try { rmdirSync(full); } catch { /* ignore */ }
}

export function isWorktreeSlotPath(target: string): boolean {
  return resolveUnderWorktrees(target) !== undefined;
}

async function prepareTargetDir(workspaceDir: string, workDir: string): Promise<void> {
  await runCommand("git", ["worktree", "prune"], workspaceDir).catch(() => {});
  const registered = await listRegisteredWorktrees(workspaceDir);
  if (registered.has(normPath(workDir))) {
    throw new Error(`工作目录已被活跃的 Git worktree 占用：${workDir}`);
  }
  if (existsSync(workDir)) {
    if (isWorktreeSlotPath(workDir)) {
      wipeSlotDir(workDir);
      if (existsSync(workDir)) {
        throw new Error(`无法彻底清空槽位残留（可能被进程占用）：${workDir}`);
      }
    } else if (readdirSync(workDir).length === 0) {
      await rm(workDir, { recursive: true, force: true });
    } else {
      throw new Error(`工作目录已存在非空残留文件，无法挂载 Git worktree：${workDir}`);
    }
  }
  await ensureLocalWorktreeExclude(workspaceDir);
  await mkdir(dirname(workDir), { recursive: true });
}

export async function tryAttachBranch(
  ticketId: string,
  workspaceDir: string,
  branch: string,
  targetWorkDir: string,
): Promise<IsolationHandle | undefined> {
  const refCheck = await runCommand("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], workspaceDir);
  if (refCheck.code !== 0) return undefined;
  const workDir = isAbsolute(targetWorkDir) ? resolve(targetWorkDir) : resolve(workspaceDir, targetWorkDir);
  const registered = await listRegisteredWorktrees(workspaceDir);
  if ([...registered.values()].includes(branch)) return undefined;
  await prepareTargetDir(workspaceDir, workDir);
  await git(workspaceDir, ["worktree", "add", workDir, branch]);
  return { workDir, driverId: "git-worktree", meta: { branch, workspaceDir, ticketId } };
}

export function createGitWorktreeDriver(): IsolationDriver {
  const id = "git-worktree";
  const checkRepo = async (workspaceDir: string): Promise<boolean> => {
    try {
      const result = await git(workspaceDir, ["rev-parse", "--is-inside-work-tree"]);
      return result.trim() === "true";
    } catch {
      return false;
    }
  };
  return {
    id,
    isAvailable: checkRepo,
    async prepare(ticketId, workspaceDir, opts): Promise<IsolationHandle> {
      if (!(await checkRepo(workspaceDir))) {
        throw new Error(`工作区不是有效的 Git 仓库，无法创建 git-worktree 隔离环境：${workspaceDir}`);
      }
      const safe = safeTicketId(ticketId);
      const target = opts?.targetWorkDir?.trim();
      const workDir = target
        ? (isAbsolute(target) ? resolve(target) : resolve(workspaceDir, target))
        : join(workspaceDir, ".worktrees", safe);
      await prepareTargetDir(workspaceDir, workDir);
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
      if (!branch || branch === "HEAD") throw new Error("无法合并游离 HEAD 的 worktree");
      await git(workDir, ["add", "-A"]);
      const staged = await runCommand("git", ["diff", "--cached", "--quiet"], workDir);
      if (staged.code === 1) {
        await git(workDir, [
          "-c", "user.name=dsh-workbench",
          "-c", "user.email=dsh@workbench.local",
          "commit", "-m", `worktree isolation: ${branch}`,
        ]);
      } else if (staged.code !== 0) {
        throw new Error(`无法检查暂存区变更：${staged.stderr.trim()}`);
      }
      const target = (await git(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      if (!target || target === "HEAD") throw new Error("无法向游离 HEAD 的主工作区合并");
      await git(workspaceDir, ["merge", "--no-edit", branch]);
    },
    async cleanup(workDir) {
      if (!existsSync(workDir)) return;
      let mainRoot = "";
      try {
        const common = (
          await git(workDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
        ).trim();
        mainRoot = isAbsolute(common) ? dirname(common) : dirname(resolve(workDir, common));
      } catch { /* not a registered worktree (stale leftover) */ }
      if (mainRoot && samePath(workDir, mainRoot)) {
        throw new Error("拒绝清理主工作区根目录");
      }
      // Remove junctions/symlinks as link entries BEFORE git worktree remove: older Git for Windows
      // (e.g. 2.40.x) recurses into directory junctions and deletes files inside shared targets.
      unlinkLinksRecursively(workDir);
      let removeError: unknown;
      if (mainRoot) {
        try {
          await git(mainRoot, ["worktree", "remove", "--force", workDir]);
        } catch (error) {
          removeError = error;
        }
      }
      // `git worktree remove` can bail out on Windows when locked node_modules remain.
      // Fall back to a link-aware wipe, then prune the now-dead worktree registration.
      if (existsSync(workDir) && isWorktreeSlotPath(workDir)) {
        wipeSlotDir(workDir);
        if (mainRoot) await runCommand("git", ["worktree", "prune"], mainRoot).catch(() => {});
      }
      if (existsSync(workDir)) throw removeError ?? new Error(`无法清理隔离工作区：${workDir}`);
    },
  };
}
