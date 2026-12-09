import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkbenchChassis, WorkerPrepHook, WorkerPrepResult } from "../../core/contracts.ts";
import { createKernel } from "../../core/kernel.ts";
import {
  createGitWorktreeDriver,
  createNoneDriver,
  createShadowDirDriver,
  isWorktreeSlotPath,
  safeMergeWorktree,
  wipeSlotDir,
  worktreeIsolationPart,
} from "./index.ts";

const temps: string[] = [];
const makeTemp = (prefix = "dsh-w1-") => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const initRepo = () => {
  const repo = makeTemp("dsh-w1-git-");
  git(repo, "init");
  git(repo, "config", "user.name", "Test Agent");
  git(repo, "config", "user.email", "agent@test.local");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "tracked.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "initial");
  return repo;
};

/** Windows needs a directory junction (no admin rights); other platforms use a dir symlink. */
const makeDirLink = (target: string, link: string): void => {
  if (process.platform === "win32") symlinkSync(target, link, "junction");
  else symlinkSync(target, link, "dir");
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("git-worktree isolation driver", () => {
  it("prepares a real worktree, reports its diff, merges into the main repo, and cleans up", async () => {
    const repo = initRepo();
    const driver = createGitWorktreeDriver();
    expect(driver.id).toBe("git-worktree");
    expect(await driver.isAvailable(repo)).toBe(true);
    expect(await driver.isAvailable(makeTemp())).toBe(false);

    const handle = await driver.prepare("ticket/one", repo);
    expect(handle.driverId).toBe("git-worktree");
    expect(handle.workDir).toBe(join(repo, ".worktrees", "ticket-one"));
    expect(existsSync(join(handle.workDir, "tracked.txt"))).toBe(true);

    writeFileSync(join(handle.workDir, "tracked.txt"), "two\n");
    writeFileSync(join(handle.workDir, "added.txt"), "brand new\n");
    const diff = await driver.diff(handle.workDir);
    expect(diff).toContain("tracked.txt");
    expect(diff).toContain("added.txt");
    expect(diff).toContain("+two");

    await driver.merge(handle.workDir, repo);
    expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("two\n");
    expect(readFileSync(join(repo, "added.txt"), "utf8")).toBe("brand new\n");

    await driver.cleanup(handle.workDir);
    expect(existsSync(handle.workDir)).toBe(false);
  }, 15_000);

  it("supports targetWorkDir slot mounting, cleans empty leftovers, and rejects occupied or non-git dirs", async () => {
    const nonGit = makeTemp("dsh-w1-nongit-");
    const driver = createGitWorktreeDriver();
    await expect(driver.prepare("T-1", nonGit, { targetWorkDir: join(nonGit, ".worktrees", "slot-1") })).rejects.toThrow(
      /Git 仓库/,
    );

    const repo = initRepo();
    const slotDir = join(repo, ".worktrees", "slot-1");
    mkdirSync(slotDir, { recursive: true }); // empty leftover dir should be cleaned safely
    const handle = await driver.prepare("T-0001", repo, { targetWorkDir: slotDir });
    expect(handle.workDir).toBe(slotDir);
    expect(existsSync(join(slotDir, "tracked.txt"))).toBe(true);

    // Occupied by active worktree should throw clearly
    await expect(driver.prepare("T-0002", repo, { targetWorkDir: slotDir })).rejects.toThrow(/占用/);
    await driver.cleanup(slotDir);
  }, 15_000);

  it("wipes stale slot leftovers (nested dirs + Windows junction) without touching the junction target", async () => {
    const repo = initRepo();
    const realTarget = makeTemp("dsh-w1-realnm-");
    mkdirSync(join(realTarget, "pkg"), { recursive: true });
    writeFileSync(join(realTarget, "sentinel.txt"), "precious\n");
    writeFileSync(join(realTarget, "pkg", "index.js"), "real dependency\n");

    const slotDir = join(repo, ".worktrees", "slot-wipe");
    mkdirSync(join(slotDir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(slotDir, "stale-untracked.txt"), "junk\n");
    writeFileSync(join(slotDir, "node_modules", "pkg", "index.js"), "junk\n");
    mkdirSync(join(slotDir, "nested"), { recursive: true });
    makeDirLink(realTarget, join(slotDir, "node_modules-link"));
    makeDirLink(realTarget, join(slotDir, "nested", "deep-link"));

    const driver = createGitWorktreeDriver();
    const handle = await driver.prepare("T-wipe", repo, { targetWorkDir: slotDir });
    expect(handle.workDir).toBe(slotDir);
    expect(existsSync(join(slotDir, "tracked.txt"))).toBe(true);
    expect(existsSync(join(slotDir, "stale-untracked.txt"))).toBe(false);
    expect(existsSync(join(slotDir, "node_modules-link"))).toBe(false);
    expect(existsSync(join(slotDir, "nested", "deep-link"))).toBe(false);
    expect(existsSync(join(realTarget, "sentinel.txt"))).toBe(true);
    expect(readFileSync(join(realTarget, "sentinel.txt"), "utf8")).toBe("precious\n");
    expect(readFileSync(join(realTarget, "pkg", "index.js"), "utf8")).toBe("real dependency\n");

    await driver.cleanup(slotDir);
    expect(existsSync(slotDir)).toBe(false);
    expect(readFileSync(join(realTarget, "sentinel.txt"), "utf8")).toBe("precious\n");
  }, 15_000);

  it("cleanup removes a worktree holding a directory junction while leaving its target intact", async () => {
    const repo = initRepo();
    const realTarget = makeTemp("dsh-w1-realnm2-");
    writeFileSync(join(realTarget, "sentinel.txt"), "survive me\n");

    const driver = createGitWorktreeDriver();
    const slotDir = join(repo, ".worktrees", "slot-junction");
    const handle = await driver.prepare("T-junction", repo, { targetWorkDir: slotDir });
    mkdirSync(join(handle.workDir, "node_modules-real"), { recursive: true });
    writeFileSync(join(handle.workDir, "node_modules-real", "dep.js"), "dep\n");
    makeDirLink(realTarget, join(handle.workDir, "node_modules"));

    await driver.cleanup(slotDir);
    expect(existsSync(slotDir)).toBe(false);
    expect(readFileSync(join(realTarget, "sentinel.txt"), "utf8")).toBe("survive me\n");
  }, 15_000);

  it("refuses to wipe outside .worktrees and exposes the slot-path guard", () => {
    const repo = initRepo();
    expect(isWorktreeSlotPath(join(repo, ".worktrees", "slot-1"))).toBe(true);
    expect(isWorktreeSlotPath(join(repo, ".worktrees"))).toBe(false);
    expect(isWorktreeSlotPath(repo)).toBe(false);
    expect(() => wipeSlotDir(repo)).toThrow(/拒绝清理非 \.worktrees/);
    const victim = join(repo, "must-stay.txt");
    writeFileSync(victim, "keep\n");
    expect(() => wipeSlotDir(victim)).toThrow(/拒绝清理/);
    expect(readFileSync(victim, "utf8")).toBe("keep\n");
  });

  it("allocates a fresh branch when the same ticket id is prepared again", async () => {
    const repo = initRepo();
    const driver = createGitWorktreeDriver();
    const first = await driver.prepare("retry", repo);
    await driver.cleanup(first.workDir);

    const second = await driver.prepare("retry", repo);
    expect(second.workDir).toBe(join(repo, ".worktrees", "retry"));
    expect(second.meta.branch).not.toBe(first.meta.branch);
    await driver.cleanup(second.workDir);
  }, 15_000);

  it("safeMergeWorktree commits clean merges and aborts cleanly without polluting main on conflict", async () => {
    const repo = initRepo();
    const driver = createGitWorktreeDriver();

    const clean = await driver.prepare("T-clean", repo);
    writeFileSync(join(clean.workDir, "feature.txt"), "ok\n");
    const cleanRes = await safeMergeWorktree(driver, clean.workDir, repo);
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.merged).toBe(true);
    expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("ok\n");
    expect(existsSync(clean.workDir)).toBe(false);

    const conflict = await driver.prepare("T-conflict", repo);
    writeFileSync(join(conflict.workDir, "tracked.txt"), "worker-edit\n");
    writeFileSync(join(repo, "tracked.txt"), "main-edit\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "main edit");

    const badRes = await safeMergeWorktree(driver, conflict.workDir, repo);
    expect(badRes.ok).toBe(false);
    expect(badRes.conflict).toBe(true);
    expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("main-edit\n");
    expect(git(repo, "status", "--short").trim()).toBe("");
    expect(existsSync(conflict.workDir)).toBe(true);
    await driver.cleanup(conflict.workDir);
  }, 15_000);
});

describe("shadow-dir isolation driver", () => {
  it("copies workspace, propagates worker changes, and never deletes files added to workspaceDir after snapshot", async () => {
    const workspace = makeTemp("dsh-w1-shadow-");
    mkdirSync(join(workspace, ".git"));
    mkdirSync(join(workspace, "node_modules"));
    mkdirSync(join(workspace, ".worktrees"));
    writeFileSync(join(workspace, ".git", "config"), "ignored");
    writeFileSync(join(workspace, "node_modules", "dep.js"), "ignored");
    writeFileSync(join(workspace, ".worktrees", "old.txt"), "ignored");
    writeFileSync(join(workspace, "keep.txt"), "same\n");
    writeFileSync(join(workspace, "modify.txt"), "before\n");
    writeFileSync(join(workspace, "delete.txt"), "remove me\n");

    const driver = createShadowDirDriver();
    const handle = await driver.prepare("shadow/ticket", workspace);
    expect(Array.isArray(handle.meta.baselineFiles)).toBe(true);
    expect(handle.meta.baselineFiles).toContain("delete.txt");

    // Files created in main workspaceDir AFTER snapshot must NEVER be deleted by shadow merge
    mkdirSync(join(workspace, ".workbench", "tickets", "in-review", "T-1"), { recursive: true });
    writeFileSync(join(workspace, ".workbench", "tickets", "in-review", "T-1", "review.md"), "verdict: pass\n");
    writeFileSync(join(workspace, "timeline.jsonl"), "{\"id\":\"1\"}\n");
    writeFileSync(join(workspace, "concurrent-main.txt"), "keep me\n");

    writeFileSync(join(handle.workDir, "modify.txt"), "after\n");
    writeFileSync(join(handle.workDir, "added.txt"), "new\n");
    rmSync(join(handle.workDir, "delete.txt"));

    const diff = await driver.diff(handle.workDir);
    expect(diff.split("\n").sort()).toEqual(["A added.txt", "D delete.txt", "M modify.txt"]);

    await driver.merge(handle.workDir, workspace);
    expect(readFileSync(join(workspace, "modify.txt"), "utf8")).toBe("after\n");
    expect(readFileSync(join(workspace, "added.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(workspace, "delete.txt"))).toBe(false);
    expect(existsSync(join(workspace, ".workbench", "tickets", "in-review", "T-1", "review.md"))).toBe(true);
    expect(existsSync(join(workspace, "timeline.jsonl"))).toBe(true);
    expect(existsSync(join(workspace, "concurrent-main.txt"))).toBe(true);

    await driver.cleanup(handle.workDir);
    expect(existsSync(handle.workDir)).toBe(false);
  });
});

describe("none isolation driver", () => {
  it("returns the original workspace unchanged", async () => {
    const workspace = makeTemp("dsh-w1-none-");
    const driver = createNoneDriver();
    expect(driver.id).toBe("none");
    expect(await driver.isAvailable(workspace)).toBe(true);
    const handle = await driver.prepare("ticket", workspace);
    expect(handle.workDir).toBe(workspace);
    expect(await driver.diff(handle.workDir)).toBe("");
    await driver.merge(handle.workDir, workspace);
    await driver.cleanup(handle.workDir);
    expect(existsSync(workspace)).toBe(true);
  });
});

describe("worktreeIsolationPart", () => {
  it("registers all three drivers", () => {
    const registered: string[] = [];
    const chassis = {
      registerIsolation: (driver: { id: string }) => registered.push(driver.id),
    } as unknown as WorkbenchChassis;
    expect(worktreeIsolationPart.id).toBe("worktree-isolation");
    expect(worktreeIsolationPart.standalone).toBe(true);
    worktreeIsolationPart.mount(chassis, { workspaceDir: "", homeDir: "", config: {} });
    expect(registered).toEqual(["git-worktree", "shadow-dir", "none"]);
  });

  it("throws a clear Chinese error instead of falling back when git-worktree is unavailable", async () => {
    const nonGit = makeTemp("dsh-w1-nofallback-");
    const kernel = await createKernel({
      workspaceDir: nonGit,
      timelinePath: join(nonGit, ".workbench", "timeline.jsonl"),
      parts: [worktreeIsolationPart],
    });
    try {
      const hook = kernel.getChassis().getWorkerPrepHooks!()[0];
      await expect(
        hook({
          ticketId: "T-0001",
          roleId: "worker.dev",
          isolation: "git-worktree",
          workspaceDir: nonGit,
          slotDir: join(nonGit, ".worktrees", "slot-1"),
        }),
      ).rejects.toThrow(/git-worktree.*拒绝降级/);
    } finally {
      await kernel.dispose();
    }
  });

  it("finalizes via onFinalizeTicket across hot reloads and handles merge conflicts cleanly", async () => {
    const repo = initRepo();
    const slotDir = join(repo, ".worktrees", "slot-1");
    const kernel1 = await createKernel({
      workspaceDir: repo,
      timelinePath: join(repo, ".workbench", "timeline.jsonl"),
      parts: [worktreeIsolationPart],
    });
    let prepRes!: WorkerPrepResult;
    try {
      const prep = kernel1.getChassis().getWorkerPrepHooks!()[0];
      prepRes = (await prep({
        ticketId: "T-0001",
        roleId: "worker.dev",
        isolation: "git-worktree",
        workspaceDir: repo,
        slotDir,
      }))!;
      expect(prepRes.workDir).toBe(slotDir);
      writeFileSync(join(slotDir, "feat.txt"), "hello\n");
    } finally {
      await kernel1.dispose();
    }

    // Simulate hot reload: fresh kernel with empty activeHandles reconstructs from ticket meta.json
    const ticketDir = join(repo, ".workbench", "tickets", "in-review", "T-0001");
    mkdirSync(ticketDir, { recursive: true });
    writeFileSync(
      join(ticketDir, "meta.json"),
      JSON.stringify({
        ticketId: "T-0001",
        workDir: prepRes.workDir,
        branch: prepRes.branch,
        isolationDriver: prepRes.driverId,
      }),
    );

    const kernel2 = await createKernel({
      workspaceDir: repo,
      timelinePath: join(repo, ".workbench", "timeline.jsonl"),
      parts: [worktreeIsolationPart],
    });
    try {
      const events: Array<{ event: string; payload: unknown }> = [];
      kernel2.getChassis().on("worktree.merged", (p) => events.push({ event: "worktree.merged", payload: p }));
      const finalize = kernel2.getChassis().getFinalizeTicketHooks!()[0];
      const out = await finalize({ ticketId: "T-0001", workspaceDir: repo, ticketDir });
      expect(out).toMatchObject({ ok: true, merged: true, branch: prepRes.branch });
      expect(readFileSync(join(repo, "feat.txt"), "utf8")).toBe("hello\n");
      expect(existsSync(slotDir)).toBe(false);
      expect(events).toHaveLength(1);
    } finally {
      await kernel2.dispose();
    }
  }, 15_000);

  it("shadow-dir aborts on 3-way conflict without overwriting main, and preserves main edits across reload", async () => {
    const ws = makeTemp("dsh-shadow-ws-");
    writeFileSync(join(ws, "shared.txt"), "baseline\n", "utf8");
    writeFileSync(join(ws, "other.txt"), "orig\n", "utf8");

    const d1 = createShadowDirDriver();
    const prep = await d1.prepare("T-0100", ws);
    writeFileSync(join(prep.workDir, "shared.txt"), "worker change\n", "utf8");
    writeFileSync(join(ws, "shared.txt"), "human change\n", "utf8");

    const conflictOutcome = await safeMergeWorktree(d1, prep.workDir, ws);
    expect(conflictOutcome).toMatchObject({ ok: false, merged: false, conflict: true });
    expect(readFileSync(join(ws, "shared.txt"), "utf8")).toBe("human change\n");
    expect(existsSync(prep.workDir)).toBe(true);
    await d1.cleanup(prep.workDir);

    // Untouched file edited by human + worker edits another file -> survives driver reload via disk baseline
    const d2 = createShadowDirDriver();
    const prep2 = await d2.prepare("T-0101", ws);
    writeFileSync(join(ws, "shared.txt"), "human v2\n", "utf8");
    writeFileSync(join(prep2.workDir, "other.txt"), "worker other\n", "utf8");

    const d3 = createShadowDirDriver();
    d3.restoreBaseline(prep2.workDir, ws, (prep2.meta.baselineFiles as string[]) ?? []);
    const cleanOutcome = await safeMergeWorktree(d3, prep2.workDir, ws);
    expect(cleanOutcome).toMatchObject({ ok: true, merged: true });
    expect(readFileSync(join(ws, "shared.txt"), "utf8")).toBe("human v2\n");
    expect(readFileSync(join(ws, "other.txt"), "utf8")).toBe("worker other\n");
    expect(existsSync(join(ws, ".workbench", ".shadow-baselines"))).toBe(true);
  });

  it("skips directory symlinks/junctions in shadow-dir without Windows EISDIR crashes and excludes .workbench from safeMergeWorktree", async () => {
    const ws = makeTemp("dsh-shadow-symlink-");
    const targetDir = makeTemp("dsh-shadow-link-target-");
    writeFileSync(join(targetDir, "ext.txt"), "external\n", "utf8");
    writeFileSync(join(ws, "real.txt"), "hello\n", "utf8");
    makeDirLink(targetDir, join(ws, "linked-dir"));

    const driver = createShadowDirDriver();
    const prep = await driver.prepare("T-sym", ws);
    expect(existsSync(join(prep.workDir, "real.txt"))).toBe(true);
    expect(existsSync(join(prep.workDir, "linked-dir"))).toBe(false);
    writeFileSync(join(prep.workDir, "real.txt"), "updated\n", "utf8");
    // Also place a symlink inside workDir to verify collectFiles skips it cleanly without EISDIR
    makeDirLink(targetDir, join(prep.workDir, "worker-link"));
    await driver.merge(prep.workDir, ws);
    expect(readFileSync(join(ws, "real.txt"), "utf8")).toBe("updated\n");
    await driver.cleanup(prep.workDir);

    // safeMergeWorktree excludes .workbench/ QA temp artifacts and deletes worktree/<ticketId> branch
    const repo = initRepo();
    const gitDriver = createGitWorktreeDriver();
    const handle = await gitDriver.prepare("T-qa-art", repo);
    const branch = String(handle.meta.branch);
    mkdirSync(join(handle.workDir, ".workbench", "qa-temp"), { recursive: true });
    writeFileSync(join(handle.workDir, ".workbench", "qa-temp", "trace.log"), "temp qa\n", "utf8");
    writeFileSync(join(handle.workDir, "code.ts"), "export const ok = true;\n", "utf8");

    const res = await safeMergeWorktree(gitDriver, handle.workDir, repo);
    expect(res).toMatchObject({ ok: true, merged: true, branch });
    expect(readFileSync(join(repo, "code.ts"), "utf8")).toBe("export const ok = true;\n");
    expect(git(repo, "ls-files", ".workbench").trim()).toBe("");
    expect(git(repo, "branch", "--list", branch).trim()).toBe("");
  }, 15_000);
});
