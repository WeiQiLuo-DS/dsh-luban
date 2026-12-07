import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "../../core/kernel.ts";
import { clientBridgePart } from "./index.ts";
import { inspectTargets, linkTarget, resolvePkgRoot, unlinkTarget } from "./targets.ts";

const repoRoot = process.cwd();
const tempDirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-bridge-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    for (let i = 0; i < 6; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        // Windows 上刚写完的文件偶尔短暂占用，重试即可。
      }
    }
  }
});

interface FakeRes {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  setHeader: (key: string, value: string) => void;
  end: (body?: string) => void;
}

const fakeRes = (): FakeRes => ({
  statusCode: 0,
  headers: {},
  body: "",
  setHeader(key: string, value: string) {
    this.headers[key.toLowerCase()] = value;
  },
  end(body?: string) {
    this.body = body ?? "";
  },
});

const skillPath = (home: string) => join(home, ".claude", "skills", "dsh-workbench", "SKILL.md");
const scriptPath = (home: string) => join(home, ".claude", "skills", "dsh-workbench", "scripts", "wb.mjs");
const skillDir = (home: string) => join(home, ".claude", "skills", "dsh-workbench");

const lineCount = (text: string): number => text.split("\n").filter((_line, index, all) => index < all.length - 1).length;

describe("client-bridge targets", () => {
  it("probes the five standard targets inside a fully sandboxed home", () => {
    const home = makeTemp();
    const ws = makeTemp();
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });

    const reports = inspectTargets({ workspaceDir: ws, userHomeDir: home, pkgRoot: repoRoot });
    expect(reports.map((report) => report.id)).toEqual([
      "antigravity",
      "claude-code",
      "codex-cli",
      "opencode",
      "workspace-agents",
    ]);
    const byId = Object.fromEntries(reports.map((report) => [report.id, report]));
    expect(byId.antigravity.detected).toBe(true);
    expect(byId["claude-code"].detected).toBe(true);
    expect(byId["codex-cli"].detected).toBe(true);
    expect(byId.opencode.detected).toBe(false);
    expect(byId["workspace-agents"].detected).toBe(true);
    expect(byId["claude-code"].actor).toBe("external:claude-code");
    expect(byId["claude-code"].skillDir).toBe(skillDir(home));
    expect(byId["workspace-agents"].skillDir).toBe(join(ws, ".agents", "skills", "dsh-workbench"));
    expect(reports.every((report) => report.status === "unlinked")).toBe(true);
  });

  it("resolves pkgRoot by walking up from import.meta.url to the real scripts/wb.mjs", () => {
    const ws = makeTemp();
    const resolved = resolvePkgRoot({ workspaceDir: ws });
    expect(existsSync(join(resolved, "scripts", "wb.mjs"))).toBe(true);
  });

  it("writes a 15-line managed doorbell plus the wb.mjs copy", () => {
    const home = makeTemp();
    const ws = makeTemp();
    mkdirSync(join(home, ".claude"), { recursive: true });

    const result = linkTarget({ workspaceDir: ws, userHomeDir: home, pkgRoot: repoRoot, targetId: "claude-code" });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("linked");
    expect(result.target.detected).toBe(true);

    const markdown = readFileSync(skillPath(home), "utf8");
    expect(markdown).toMatch(/<!-- dsh-workbench-v2:managed v=1 sha256=[0-9a-f]{64} -->/);
    expect(markdown).toContain("bind --workspace");
    expect(markdown).toContain("status");
    expect(markdown).toContain("--hold");
    expect(markdown).toContain("watch --workspace");
    expect(lineCount(markdown)).toBe(15);
    expect(existsSync(scriptPath(home))).toBe(true);

    const report = inspectTargets({ workspaceDir: ws, userHomeDir: home, pkgRoot: repoRoot }).find(
      (item) => item.id === "claude-code",
    )!;
    expect(report.status).toBe("linked");
    expect(report.managed).toBe(true);
    expect(report.version).toBe(1);
    expect(report.files).toEqual({ skill: true, script: true });
  });

  it("refuses to overwrite or delete a hand-written skill without force", () => {
    const home = makeTemp();
    const ws = makeTemp();
    const dir = skillDir(home);
    mkdirSync(dir, { recursive: true });
    const userSkill = "---\nname: mine\ndescription: 我自己手写的技能\n---\n# 私人技能\n";
    writeFileSync(join(dir, "SKILL.md"), userSkill, "utf8");

    const linked = linkTarget({ workspaceDir: ws, userHomeDir: home, pkgRoot: repoRoot, targetId: "claude-code" });
    expect(linked.ok).toBe(false);
    expect(linked.status).toBe("modified");
    expect(linked.message).toContain("force=true");
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe(userSkill);

    const unlinked = unlinkTarget({ workspaceDir: ws, userHomeDir: home, targetId: "claude-code" });
    expect(unlinked.ok).toBe(false);
    expect(existsSync(join(dir, "SKILL.md"))).toBe(true);

    const forced = linkTarget({
      workspaceDir: ws,
      userHomeDir: home,
      pkgRoot: repoRoot,
      targetId: "claude-code",
      force: true,
    });
    expect(forced.ok).toBe(true);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("dsh-workbench-v2:managed");
  });

  it("treats post-link tampering as modified and only force can remove it", () => {
    const home = makeTemp();
    const ws = makeTemp();
    mkdirSync(join(home, ".claude"), { recursive: true });
    expect(linkTarget({ workspaceDir: ws, userHomeDir: home, pkgRoot: repoRoot, targetId: "claude-code" }).ok).toBe(true);

    writeFileSync(skillPath(home), `${readFileSync(skillPath(home), "utf8")}\n我自己加的一行\n`, "utf8");
    const tampered = inspectTargets({ workspaceDir: ws, userHomeDir: home, pkgRoot: repoRoot }).find(
      (item) => item.id === "claude-code",
    )!;
    expect(tampered.status).toBe("modified");
    expect(tampered.managed).toBe(true);
    expect(tampered.reason).toContain("哈希不匹配");

    const refused = unlinkTarget({ workspaceDir: ws, userHomeDir: home, targetId: "claude-code" });
    expect(refused.ok).toBe(false);
    expect(existsSync(skillPath(home))).toBe(true);

    const forced = unlinkTarget({ workspaceDir: ws, userHomeDir: home, targetId: "claude-code", force: true });
    expect(forced.ok).toBe(true);
    expect(existsSync(skillDir(home))).toBe(false);
  });

  it("unlinks with zero residue while leaving the client's own skill root", () => {
    const home = makeTemp();
    const ws = makeTemp();
    mkdirSync(join(home, ".claude"), { recursive: true });
    expect(linkTarget({ workspaceDir: ws, userHomeDir: home, pkgRoot: repoRoot, targetId: "claude-code" }).ok).toBe(true);

    const result = unlinkTarget({ workspaceDir: ws, userHomeDir: home, targetId: "claude-code" });
    expect(result.ok).toBe(true);
    expect(result.removed).toHaveLength(2);
    expect(existsSync(skillPath(home))).toBe(false);
    expect(existsSync(join(skillDir(home), "scripts"))).toBe(false);
    expect(existsSync(skillDir(home))).toBe(false);
    expect(existsSync(join(home, ".claude"))).toBe(true);

    const again = unlinkTarget({ workspaceDir: ws, userHomeDir: home, targetId: "claude-code" });
    expect(again.ok).toBe(true);
    expect(again.removed).toHaveLength(0);
  });

  it("supports targetId=custom with an explicit directory", () => {
    const ws = makeTemp();
    const custom = join(ws, "my-client", "skills", "dsh-workbench");
    const linked = linkTarget({ workspaceDir: ws, userHomeDir: makeTemp(), pkgRoot: repoRoot, targetId: "custom", customDir: custom });
    expect(linked.ok).toBe(true);
    expect(existsSync(join(custom, "SKILL.md"))).toBe(true);
    expect(existsSync(join(custom, "scripts", "wb.mjs"))).toBe(true);

    const unlinked = unlinkTarget({ workspaceDir: ws, targetId: "custom", customDir: custom });
    expect(unlinked.ok).toBe(true);
    expect(existsSync(custom)).toBe(false);
  });
});

describe("client-bridge part", () => {
  it("serves the live manual as JSON, as markdown, and rejects non-GET", async () => {
    const ws = makeTemp();
    const home = makeTemp();
    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir: home,
      parts: [clientBridgePart],
      config: { userHomeDir: home, pkgRoot: repoRoot },
    });
    try {
      const route = kernel.getChassis().getRoutes!().find((item) => item.suffix === "/manual")!;
      expect(route).toBeDefined();

      const jsonRes = fakeRes();
      await route.handler({
        req: { method: "GET" },
        res: jsonRes,
        url: new URL("http://127.0.0.1/api/workbench-v2/manual"),
      });
      expect(jsonRes.statusCode).toBe(200);
      const payload = JSON.parse(jsonRes.body) as {
        ok: boolean;
        sections: Array<{ id: string; steps: string[] }>;
        tools: string[];
        wakePrompt: string;
        markdown: string;
      };
      expect(payload.ok).toBe(true);
      expect(payload.sections).toHaveLength(6);
      expect(payload.sections.map((section) => section.id)).toEqual([
        "quickstart",
        "blueprint-sandbox",
        "quick-ticket",
        "client-bridge",
        "dropin-part",
        "model-onboarding",
      ]);
      expect(payload.sections.every((section) => section.steps.length >= 3)).toBe(true);
      expect(payload.tools).toContain("wb_bridge");
      expect(payload.wakePrompt).toBe("用 dsh-workbench 接管当前项目并开启后台监听");
      expect(payload.markdown).toContain("内置活说明书");
      expect(payload.markdown).toContain("装机模型引导");
      expect(payload.markdown).toContain("externalRouters");

      const mdRes = fakeRes();
      await route.handler({
        req: { method: "GET" },
        res: mdRes,
        url: new URL("http://127.0.0.1/api/workbench-v2/manual?format=md"),
      });
      expect(mdRes.statusCode).toBe(200);
      expect(mdRes.headers["content-type"]).toContain("text/markdown");
      expect(mdRes.body).toContain("## 5. 怎么丢一个单文件给工作台长出新工具");
      expect(mdRes.body).toContain("wb_bridge");

      const badRes = fakeRes();
      await route.handler({
        req: { method: "POST" },
        res: badRes,
        url: new URL("http://127.0.0.1/api/workbench-v2/manual"),
      });
      expect(badRes.statusCode).toBe(405);
      expect(badRes.headers.allow).toBe("GET");
    } finally {
      await kernel.dispose();
    }
  });

  it("exposes clientBridge state, drives link/unlink via wb_bridge, and emits bridge.updated", async () => {
    const ws = makeTemp();
    const home = makeTemp();
    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir: home,
      parts: [clientBridgePart],
      config: { userHomeDir: home, pkgRoot: repoRoot },
    });
    const events: Array<Record<string, unknown>> = [];
    kernel.getChassis().on("bridge.updated", (payload) => events.push(payload as Record<string, unknown>));
    try {
      const state = kernel.getChassis().getStateContributions!().clientBridge() as {
        targets: Array<{ id: string }>;
        wakePrompt: string;
      };
      expect(state.targets).toHaveLength(5);
      expect(state.wakePrompt).toContain("dsh-workbench");

      const status = (await kernel.handleTool("wb_bridge", { action: "status" }, { role: "coordinator" })) as {
        ok: boolean;
        targets: unknown[];
      };
      expect(status.ok).toBe(true);
      expect(status.targets).toHaveLength(5);

      const linked = (await kernel.handleTool(
        "wb_bridge",
        { action: "link", targetId: "workspace-agents" },
        { role: "coordinator" },
      )) as { ok: boolean; status: string };
      expect(linked.ok).toBe(true);
      expect(linked.status).toBe("linked");
      expect(existsSync(join(ws, ".agents", "skills", "dsh-workbench", "SKILL.md"))).toBe(true);
      expect(events.at(-1)).toMatchObject({ action: "link", targetId: "workspace-agents", status: "linked" });

      const manual = (await kernel.handleTool("wb_bridge", { action: "manual" }, { role: "coordinator" })) as {
        ok: boolean;
        markdown: string;
        sections: unknown[];
      };
      expect(manual.ok).toBe(true);
      expect(manual.sections).toHaveLength(6);
      expect(manual.markdown).toContain("跨端外接触手状态");
      expect(manual.markdown).toContain("装机模型引导");

      const unlinked = (await kernel.handleTool(
        "wb_bridge",
        { action: "unlink", targetId: "workspace-agents" },
        { role: "coordinator" },
      )) as { ok: boolean; removed: string[] };
      expect(unlinked.ok).toBe(true);
      expect(unlinked.removed).toHaveLength(2);
      expect(events.at(-1)).toMatchObject({ action: "unlink", targetId: "workspace-agents" });

      await expect(kernel.handleTool("wb_bridge", { action: "status" }, { role: "worker" })).rejects.toThrow(
        /not available to role/,
      );
      await expect(kernel.handleTool("wb_bridge", { action: "explode" }, { role: "coordinator" })).rejects.toThrow(
        /不支持的动作/,
      );
      await expect(kernel.handleTool("wb_bridge", { action: "link" }, { role: "coordinator" })).rejects.toThrow(
        /需要 targetId/,
      );
    } finally {
      await kernel.dispose();
    }
  });

  it("unregisters the tool and route when the part is disabled", async () => {
    const ws = makeTemp();
    const home = makeTemp();
    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir: home,
      parts: [clientBridgePart],
      disabledParts: ["client-bridge"],
      config: { userHomeDir: home, pkgRoot: repoRoot },
    });
    try {
      expect(kernel.listParts().map((part) => part.status)).toEqual(["disabled"]);
      expect(kernel.getChassis().getTools()).toHaveLength(0);
      expect(kernel.getChassis().getRoutes!()).toHaveLength(0);
      expect(kernel.getChassis().getPanels()).toHaveLength(0);
      await expect(kernel.handleTool("wb_bridge", { action: "status" }, { role: "coordinator" })).rejects.toThrow(
        /Unknown workbench tool/,
      );
    } finally {
      await kernel.dispose();
    }
  });
});
