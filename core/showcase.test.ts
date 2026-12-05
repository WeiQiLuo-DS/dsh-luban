import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TicketBoard } from "../parts/blueprint-board/tickets.ts";
import { TimelineStore } from "./timeline.ts";
import {
  HOME_PLACEHOLDER,
  SHOWCASE_GITIGNORE,
  WORKSPACE_PLACEHOLDER,
  buildSanitizerContext,
  curateWorkbenchShowcase,
  listShowcaseFiles,
  sanitizeShowcaseText,
} from "../scripts/curate-showcase.mjs";

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "wb-showcase-"));
  tempDirs.push(dir);
  return dir;
}

const FAKE_HOME = "C:\\Users\\alice";

/** A realistic slice of a machine-local .workbench: curated truth + transient runtime + QA forensics. */
function seedWorkspace(dir: string): void {
  const wb = join(dir, ".workbench");
  mkdirSync(join(wb, "preview"), { recursive: true });
  mkdirSync(join(wb, "tickets", "done", "T-0001", "evidence"), { recursive: true });
  mkdirSync(join(wb, "tickets", "done", "T-0002"), { recursive: true });
  mkdirSync(join(wb, "tickets", "in-progress", "T-0003"), { recursive: true });

  const write = (rel: string, body: string) => writeFileSync(join(dir, rel), body, "utf8");
  const writeJson = (rel: string, value: unknown) => write(rel, `${JSON.stringify(value, null, 2)}\n`);

  // 定稿活蓝图：三类隐私写法都要被清掉（原生反斜杠 / 正斜杠 / 另有 POSIX 主目录）
  writeJson(".workbench/blueprint.json", {
    title: "示范工程",
    overview: `在 ${dir} 里自举建成；作者机器为 ${FAKE_HOME}。`,
    principles: ["真值零转述", "物理能力封闭"],
    nodes: [
      { id: "node-1", title: "台面叠层", summary: `原型见 ${dir.replaceAll("\\", "/")}/sandbox/tabletop-v2-sandbox.html` },
      { id: "node-2", title: "黑盒验收", summary: "报告落在 /home/bob/private/reports 下", parentId: "chapter" },
    ],
    scratchpad: [],
  });

  writeJson(".workbench/preview/versions.json", {
    currentVersionId: "sandbox-v1",
    approvedVersionId: "sandbox-v1",
    versions: [
      { versionId: "sandbox-v1", filePath: "sandbox/tabletop-v2-sandbox.html", label: "已定稿原型", approvedAt: "2026-12-03T05:05:21.690Z", registeredFrom: `${FAKE_HOME}\\proj` },
    ],
  });

  writeJson(".workbench/tickets/done/T-0001/meta.json", {
    ticketId: "T-0001",
    nodeId: "node-1",
    title: "台面叠层",
    roleId: "worker.dev",
    actor: "external:antigravity",
    createdAt: "2026-12-01T00:00:00.000Z",
    ticketPath: ".workbench/tickets/done/T-0001/ticket.md",
    workDir: `${dir}\\.worktrees\\slot-1`,
    isolationDriver: "git-worktree",
    slotId: "slot-1",
  });
  write(
    ".workbench/tickets/done/T-0001/ticket.md",
    ["# 执行工单 · 台面叠层", "", `- 工作区：${dir}`, `- 作者主目录：${FAKE_HOME}`, `- 另一台机器：/Users/carol/src/proj`, ""].join("\n"),
  );
  write(".workbench/tickets/done/T-0001/usage-guide.md", `## 使用说明\n\n在 ${dir} 下运行 npm run verify。\n`);
  write(".workbench/tickets/done/T-0001/review.md", `## QA 报告\n\n实测于 ${dir}\\dist，其余环境 ${FAKE_HOME}\\AppData。\n`);
  writeJson(".workbench/tickets/done/T-0001/evidence/http-report.json", {
    probes: [{ url: "http://127.0.0.1:2023/state", cwd: `${dir}\\.worktrees\\slot-1` }],
  });
  write(".workbench/tickets/done/T-0001/evidence/console-shot.png", "\u0089PNG-not-really-binary-fixture");

  writeJson(".workbench/tickets/done/T-0002/meta.json", {
    ticketId: "T-0002",
    nodeId: "node-2",
    title: "黑盒验收",
    roleId: "worker.dev",
    createdAt: "2026-12-01T01:00:00.000Z",
    ticketPath: ".workbench/tickets/done/T-0002/ticket.md",
    workDir: `${dir}\\.worktrees\\slot-2`,
  });
  write(".workbench/tickets/done/T-0002/ticket.md", `# 执行工单 · 黑盒验收\n\n- 工作区：${dir}\n`);

  // 瞬态运行态：只与单机这一次运行绑定，必须留在版本控制之外
  writeJson(".workbench/sessions.json", { sessions: [{ sessionId: "session-1", cwd: dir }] });
  writeJson(".workbench/watch-cursor.json", { lastSeq: 42, workspace: dir });
  write(".workbench/timeline.jsonl", `${JSON.stringify({ seq: 1, kind: "draft", summary: `${dir} 草稿` })}\n`);

  // 进行中的工单同样是瞬态（本工单自己就是这么被排除的）
  writeJson(".workbench/tickets/in-progress/T-0003/meta.json", { ticketId: "T-0003", nodeId: "node-1", workDir: `${dir}\\.worktrees\\slot-3` });
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(path));
    else if (statSync(path).isFile()) out.push(path);
  }
  return out;
}

function readTextAssets(dir: string): Array<{ path: string; text: string }> {
  return walkFiles(join(dir, ".workbench"))
    .filter((path) => /\.(json|md)$/i.test(path))
    .map((path) => ({ path: relative(dir, path).replaceAll("\\", "/"), text: readFileSync(path, "utf8") }));
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

describe("curateWorkbenchShowcase (showcase hardening)", () => {
  it("keeps the script parseable by node --check", () => {
    const script = join(process.cwd(), "scripts", "curate-showcase.mjs");
    expect(() => execFileSync(process.execPath, ["--check", script], { stdio: ["ignore", "pipe", "pipe"] })).not.toThrow();
  });

  it("writes the precise layered ignore rules that separate living showcase from transient runtime", () => {
    const dir = makeWorkspace();
    seedWorkspace(dir);
    writeFileSync(join(dir, ".gitignore"), "node_modules/\ndist/\n.workbenches/\n", "utf8");

    const summary = curateWorkbenchShowcase(dir, { homeDir: FAKE_HOME });

    expect(summary.gitignoreChanged).toBe(true);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(SHOWCASE_GITIGNORE);
    // 逐条语义：排除瞬态，再放行活体示范，再排除取证目录
    for (const rule of [".workbench/*", "!.workbench/blueprint.json", "!.workbench/preview/", "!.workbench/tickets/", ".workbench/tickets/*", "!.workbench/tickets/done/", ".workbench/tickets/done/*/evidence/"]) {
      expect(SHOWCASE_GITIGNORE).toContain(rule);
    }
    // 放行必须紧跟排除，顺序即语义
    expect(SHOWCASE_GITIGNORE.indexOf("!.workbench/blueprint.json")).toBeGreaterThan(SHOWCASE_GITIGNORE.indexOf(".workbench/*"));
    expect(SHOWCASE_GITIGNORE.indexOf("!.workbench/tickets/done/")).toBeGreaterThan(SHOWCASE_GITIGNORE.indexOf(".workbench/tickets/*"));
  });

  it("clears 100% of Windows/POSIX privacy paths across blueprint, preview and done tickets", () => {
    const dir = makeWorkspace();
    seedWorkspace(dir);

    const summary = curateWorkbenchShowcase(dir, { homeDir: FAKE_HOME });

    expect(summary.blockedFiles).toEqual([]);
    expect(summary.filesChanged).toBeGreaterThan(0);
    expect(summary.replacements).toBeGreaterThan(0);

    // 只有将被版本化的定稿资产才要求零残留；瞬态运行态本就排除在仓库之外。
    const targets = new Set(listShowcaseFiles(join(dir, ".workbench")).map((path) => relative(dir, path).replaceAll("\\", "/")));
    const assets = readTextAssets(dir).filter((asset) => targets.has(asset.path));
    expect(assets.length).toBeGreaterThan(0);
    const forbidden = [dir, dir.replaceAll("\\", "/"), FAKE_HOME, FAKE_HOME.replaceAll("\\", "/"), "/home/bob", "/Users/carol"];
    for (const asset of assets) {
      for (const needle of forbidden) {
        expect(asset.text, `${asset.path} 仍残留隐私路径 ${needle}`).not.toContain(needle);
      }
      // JSON 转义形态同样不能残留
      expect(asset.text).not.toMatch(/(?:C:\\\\?Users|\\Users\\(?:alice|carol))/i);
      expect(asset.text).not.toMatch(/\/home\/(?:bob|carol)\b/);
    }

    // 工作区路径落成 <workspace>，主目录落成 ~
    const blueprint = readFileSync(join(dir, ".workbench", "blueprint.json"), "utf8");
    expect(blueprint).toContain(WORKSPACE_PLACEHOLDER);
    expect(blueprint).toContain(HOME_PLACEHOLDER);
    expect(blueprint).toContain("示范工程");

    const meta = JSON.parse(readFileSync(join(dir, ".workbench", "tickets", "done", "T-0001", "meta.json"), "utf8"));
    expect(meta.workDir).toBe(`${WORKSPACE_PLACEHOLDER}\\.worktrees\\slot-1`);
    // 蓝图仍然完好：节点数与语义字段不变
    const parsed = JSON.parse(blueprint);
    expect(parsed.nodes).toHaveLength(2);
    expect(parsed.principles).toEqual(["真值零转述", "物理能力封闭"]);
  });

  it("keeps TicketBoard able to read done tickets and nodeProgress after curation", () => {
    const dir = makeWorkspace();
    seedWorkspace(dir);
    curateWorkbenchShowcase(dir, { homeDir: FAKE_HOME });

    const board = new TicketBoard({
      workspaceDir: dir,
      ticketsRoot: join(dir, ".workbench", "tickets"),
      timeline: new TimelineStore(join(dir, ".workbench", "timeline.jsonl")),
    });
    const snapshot = board.getSnapshot();

    expect(snapshot.columns.done.map((card) => card.ticketId)).toEqual(["T-0001", "T-0002"]);
    expect(snapshot.columns.done.map((card) => card.title)).toEqual(["台面叠层", "黑盒验收"]);
    expect(snapshot.columns.backlog).toEqual([]);
    expect(snapshot.columns.inProgress.map((card) => card.ticketId)).toEqual(["T-0003"]);
    expect(snapshot.nodeProgress["node-1"]).toMatchObject({ total: 2, done: 1, inProgress: 1, doneRatio: 0.5 });
    expect(snapshot.nodeProgress["node-2"]).toMatchObject({ total: 1, done: 1, doneRatio: 1 });
    // 工单正文仍可定位（路径是仓库相对路径，指向真实文件）
    expect(snapshot.columns.done[0].ticketPath).toBe(".workbench/tickets/done/T-0001/ticket.md");
    expect(statSync(join(dir, snapshot.columns.done[0].ticketPath)).isFile()).toBe(true);
  });

  it("versions the curated truth in git while transient runtime and evidence/ stay ignored", () => {
    const dir = makeWorkspace();
    seedWorkspace(dir);
    curateWorkbenchShowcase(dir, { homeDir: FAKE_HOME });

    git(dir, ["init"]);
    git(dir, ["config", "user.email", "showcase@workbench.local"]);
    git(dir, ["config", "user.name", "showcase"]);
    git(dir, ["add", "-A"]);
    const tracked = git(dir, ["status", "--porcelain"])
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.slice(3).replaceAll("\\", "/"));

    // 活体示范：定稿蓝图 / 原型 / done 文本资产
    expect(tracked).toContain(".gitignore");
    expect(tracked).toContain(".workbench/blueprint.json");
    expect(tracked).toContain(".workbench/preview/versions.json");
    expect(tracked).toContain(".workbench/tickets/done/T-0001/meta.json");
    expect(tracked).toContain(".workbench/tickets/done/T-0001/ticket.md");
    expect(tracked).toContain(".workbench/tickets/done/T-0001/review.md");
    expect(tracked).toContain(".workbench/tickets/done/T-0002/ticket.md");

    // 瞬态运行态与取证目录：一张都不能进
    expect(tracked).not.toContain(".workbench/sessions.json");
    expect(tracked).not.toContain(".workbench/watch-cursor.json");
    expect(tracked).not.toContain(".workbench/timeline.jsonl");
    expect(tracked.filter((path) => path.includes("/in-progress/"))).toEqual([]);
    expect(tracked.filter((path) => path.includes("/evidence/"))).toEqual([]);
    expect(tracked.filter((path) => path.endsWith(".png"))).toEqual([]);
  });

  it("is idempotent and honors dry-run without touching disk", () => {
    const dir = makeWorkspace();
    seedWorkspace(dir);
    const first = curateWorkbenchShowcase(dir, { homeDir: FAKE_HOME });
    expect(first.filesChanged).toBeGreaterThan(0);

    const second = curateWorkbenchShowcase(dir, { homeDir: FAKE_HOME });
    expect(second.filesChanged).toBe(0);
    expect(second.replacements).toBe(0);
    expect(second.gitignoreChanged).toBe(false);

    const fresh = makeWorkspace();
    seedWorkspace(fresh);
    const before = readFileSync(join(fresh, ".workbench", "blueprint.json"), "utf8");
    const dry = curateWorkbenchShowcase(fresh, { homeDir: FAKE_HOME, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.filesChanged).toBeGreaterThan(0);
    expect(readFileSync(join(fresh, ".workbench", "blueprint.json"), "utf8")).toBe(before);
  });

  it("only lists blueprint, preview/versions.json and done/ text assets as curation targets", () => {
    const dir = makeWorkspace();
    seedWorkspace(dir);
    const targets = listShowcaseFiles(join(dir, ".workbench")).map((path) => relative(dir, path).replaceAll("\\", "/")).sort();

    expect(targets).toEqual([
      ".workbench/blueprint.json",
      ".workbench/preview/versions.json",
      ".workbench/tickets/done/T-0001/evidence/http-report.json",
      ".workbench/tickets/done/T-0001/meta.json",
      ".workbench/tickets/done/T-0001/review.md",
      ".workbench/tickets/done/T-0001/ticket.md",
      ".workbench/tickets/done/T-0001/usage-guide.md",
      ".workbench/tickets/done/T-0002/meta.json",
      ".workbench/tickets/done/T-0002/ticket.md",
    ]);
  });

  it("replaces every path spelling of one location with a single placeholder", () => {
    const dir = "C:\\Users\\alice\\proj";
    const context = buildSanitizerContext(dir, "C:\\Users\\alice");
    const jsonForm = JSON.stringify(dir).slice(1, -1); // 文件里真实出现的双反斜杠转义形态
    const sample = [`raw ${dir}`, `posix ${dir.replaceAll("\\", "/")}`, `json ${jsonForm}`].join("\n");

    const { text, replacements } = sanitizeShowcaseText(sample, context);

    expect(text).not.toContain("alice");
    expect(replacements).toBe(3);
    expect(text.match(new RegExp(WORKSPACE_PLACEHOLDER, "g"))?.length).toBe(3);
  });
});
