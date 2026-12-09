/**
 * Safe verify-then-merge with conflict guard for git-worktree & shadow-dir isolation.
 * Tests merges with `git merge --no-commit --no-ff` and cleanly aborts on conflict so
 * the main workspace is never left dirty or half-merged.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { IsolationDriver } from "../../core/contracts.ts";

export interface SafeMergeOutcome {
  ok: boolean;
  merged: boolean;
  conflict?: boolean;
  branch?: string;
  workDir: string;
  detail?: string;
}

function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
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

/**
 * Safely merge an isolated worktree into workspaceDir.
 * - On clean merge: commits the merge and cleans up workDir.
 * - On conflict: runs `git merge --abort`, preserves workDir, and returns `{ ok: false, conflict: true }`.
 */
export async function safeMergeWorktree(
  driver: IsolationDriver,
  workDir: string,
  workspaceDir: string,
): Promise<SafeMergeOutcome> {
  if (driver.id === "none") {
    return { ok: true, merged: false, workDir };
  }
  if (driver.id !== "git-worktree") {
    try {
      await driver.merge(workDir, workspaceDir);
      await driver.cleanup(workDir);
      return { ok: true, merged: true, workDir };
    } catch (err) {
      const isConflict = Boolean(err && typeof err === "object" && (err as { conflict?: unknown }).conflict === true);
      return {
        ok: false,
        merged: false,
        ...(isConflict ? { conflict: true } : {}),
        workDir,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (!existsSync(workDir)) {
    return { ok: false, merged: false, workDir, detail: `Worktree directory missing: ${workDir}` };
  }

  const branchRes = await runGit(workDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.stdout.trim();
  if (branchRes.code !== 0 || !branch || branch === "HEAD") {
    return { ok: false, merged: false, workDir, detail: "Cannot merge detached worktree HEAD" };
  }

  // Commit any uncommitted worker edits inside the worktree first (excluding .workbench & .worktrees).
  const addRes = await runGit(workDir, ["add", "-A", "--", ".", ":!.workbench", ":!.worktrees"]);
  if (addRes.code !== 0) {
    return { ok: false, merged: false, branch, workDir, detail: addRes.stderr.trim() || addRes.stdout.trim() };
  }
  await runGit(workDir, ["reset", "-q", "HEAD", "--", ".workbench", ".worktrees"]).catch(() => {});
  const staged = await runGit(workDir, ["diff", "--cached", "--quiet"]);
  if (staged.code === 1) {
    const commitRes = await runGit(workDir, [
      "-c", "user.name=dsh-workbench",
      "-c", "user.email=dsh@workbench.local",
      "commit", "-m", `worktree isolation: ${branch}`,
    ]);
    if (commitRes.code !== 0) {
      return { ok: false, merged: false, branch, workDir, detail: commitRes.stderr.trim() || commitRes.stdout.trim() };
    }
  }

  // Dry-run merge with --no-commit --no-ff so conflicts abort cleanly without polluting main workspace.
  const mergeRes = await runGit(workspaceDir, ["merge", "--no-commit", "--no-ff", branch]);
  if (mergeRes.code !== 0) {
    await runGit(workspaceDir, ["merge", "--abort"]).catch(() => {});
    const detail = (mergeRes.stderr || mergeRes.stdout || "Merge conflict").trim();
    return { ok: false, merged: false, conflict: true, branch, workDir, detail };
  }

  // Never commit .workbench/ temp QA artifacts or .worktrees/ into main branch merges.
  await runGit(workspaceDir, ["reset", "-q", "HEAD", "--", ".workbench", ".worktrees"]).catch(() => {});

  // Check if MERGE_HEAD exists (already up-to-date won't have MERGE_HEAD).
  const mergeHead = await runGit(workspaceDir, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  if (mergeHead.code === 0) {
    const finalize = await runGit(workspaceDir, [
      "-c", "user.name=dsh-workbench",
      "-c", "user.email=dsh@workbench.local",
      "commit", "-m", `merge(worktree): ${branch}`,
    ]);
    if (finalize.code !== 0) {
      await runGit(workspaceDir, ["merge", "--abort"]).catch(() => {});
      return { ok: false, merged: false, branch, workDir, detail: finalize.stderr.trim() || finalize.stdout.trim() };
    }
  }

  await driver.cleanup(workDir).catch(() => {});
  await runGit(workspaceDir, ["worktree", "prune"]).catch(() => {});
  if (branch.startsWith("worktree/")) {
    await runGit(workspaceDir, ["branch", "-D", branch]).catch(() => {});
  }
  return { ok: true, merged: true, branch, workDir };
}
