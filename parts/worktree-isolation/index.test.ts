import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkbenchChassis } from "../../core/contracts.ts";
import {
  DEFAULT_INLINE_LIMIT,
  captureOutput,
  createGitWorktreeDriver,
  createNoneDriver,
  createShadowDirDriver,
  runWithCapture,
  safeMergeWorktree,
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
  // Keep worktree checkouts byte-for-byte identical across host Git configs
  // (e.g. a system-level core.autocrlf=true would turn "two\n" into "two\r\n").
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "tracked.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "initial");
  return repo;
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

    // 1. Clean merge path
    const clean = await driver.prepare("T-clean", repo);
    writeFileSync(join(clean.workDir, "feature.txt"), "ok\n");
    const cleanRes = await safeMergeWorktree(driver, clean.workDir, repo);
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.merged).toBe(true);
    expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("ok\n");
    expect(existsSync(clean.workDir)).toBe(false);

    // 2. Conflict path: divergent edit to tracked.txt in main and worktree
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
  it("copies the workspace, reports added/modified/deleted paths, merges, and cleans up", async () => {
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
    expect(driver.id).toBe("shadow-dir");
    expect(await driver.isAvailable(workspace)).toBe(true);

    const handle = await driver.prepare("shadow/ticket", workspace);
    expect(handle.driverId).toBe("shadow-dir");
    expect(handle.workDir).not.toBe(workspace);
    expect(existsSync(join(handle.workDir, "keep.txt"))).toBe(true);
    expect(existsSync(join(handle.workDir, ".git"))).toBe(false);
    expect(existsSync(join(handle.workDir, "node_modules"))).toBe(false);
    expect(existsSync(join(handle.workDir, ".worktrees"))).toBe(false);

    writeFileSync(join(handle.workDir, "modify.txt"), "after\n");
    writeFileSync(join(handle.workDir, "added.txt"), "new\n");
    rmSync(join(handle.workDir, "delete.txt"));

    const diff = await driver.diff(handle.workDir);
    expect(diff.split("\n").sort()).toEqual(["A added.txt", "D delete.txt", "M modify.txt"]);

    await driver.merge(handle.workDir, workspace);
    expect(readFileSync(join(workspace, "modify.txt"), "utf8")).toBe("after\n");
    expect(readFileSync(join(workspace, "added.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(workspace, "delete.txt"))).toBe(false);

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

describe("captureOutput", () => {
  it("returns small valid UTF-8 inline without touching disk", () => {
    const dir = join(makeTemp("dsh-w1-capture-"), "nested", "captures");
    const small = captureOutput("héllo", dir);
    expect(small).toEqual({ spilled: false, inlineText: "héllo", bytes: 6 });
    expect(existsSync(dir)).toBe(false);

    const boundary = captureOutput("x".repeat(DEFAULT_INLINE_LIMIT), dir);
    expect(boundary.spilled).toBe(false);
    expect(boundary.bytes).toBe(DEFAULT_INLINE_LIMIT);
    expect(existsSync(dir)).toBe(false);
  });

  it("spills output larger than 16 KiB to a lossless log file", () => {
    const dir = join(makeTemp("dsh-w1-capture-"), "captures");
    const large = "a".repeat(DEFAULT_INLINE_LIMIT + 1);
    const result = captureOutput(large, dir);
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error("expected spilled capture");
    expect(result.bytes).toBe(DEFAULT_INLINE_LIMIT + 1);
    expect(result.path).toMatch(/capture-[0-9a-f]+\.log$/);
    expect(result.notice).toContain(result.path);
    expect(readFileSync(result.path, "utf8")).toBe(large);
  });

  it("spills malformed UTF-8 bytes without corrupting the payload", () => {
    const dir = join(makeTemp("dsh-w1-capture-"), "captures");
    const invalid = Buffer.from([0x66, 0x6f, 0x80, 0x6f]);
    const result = captureOutput(invalid, dir);
    expect(result.spilled).toBe(true);
    if (!result.spilled) throw new Error("expected spilled capture");
    expect(result.bytes).toBe(invalid.byteLength);
    expect(readFileSync(result.path).equals(invalid)).toBe(true);
  });

  it("honours a custom inline limit", () => {
    const dir = join(makeTemp("dsh-w1-capture-"), "captures");
    expect(captureOutput("abcd", dir).spilled).toBe(false);
    expect(captureOutput("abcd", dir, 3).spilled).toBe(true);
  });
});

describe("runWithCapture", () => {
  it("merges stdout/stderr and reports the exit code", async () => {
    const dir = makeTemp("dsh-w1-run-");
    const script = "process.stdout.write('captured');process.stderr.write('!')";
    const result = await runWithCapture(`"${process.execPath}" -e "${script}"`, {
      cwd: dir,
      captureDir: join(dir, "captures"),
    });
    expect(result.exitCode).toBe(0);
    expect(result.spilled).toBe(false);
    if (result.spilled) throw new Error("expected inline capture");
    expect(result.inlineText).toContain("captured");
    expect(result.inlineText).toContain("!");
  });
});

describe("worktreeIsolationPart", () => {
  it("self-describes and registers all three drivers", () => {
    const registered: string[] = [];
    const chassis = {
      registerIsolation: (driver: { id: string }) => registered.push(driver.id),
    } as unknown as WorkbenchChassis;
    expect(worktreeIsolationPart.id).toBe("worktree-isolation");
    expect(worktreeIsolationPart.standalone).toBe(true);
    worktreeIsolationPart.mount(chassis, { workspaceDir: "", homeDir: "", config: {} });
    expect(registered).toEqual(["git-worktree", "shadow-dir", "none"]);
  });
});
