import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootKernel, ALL_PARTS } from "./entry.ts";
import type { AgentRuntimeDriver } from "./contracts.ts";
import { getSessionOrchestrator } from "../parts/session-orchestrator/index.ts";
import { createBootloader } from "../loader/index.js";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["config", "user.name", "wb-e2e"], { cwd: dir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["config", "user.email", "e2e@workbench.local"], { cwd: dir, stdio: "ignore", windowsHide: true });
  writeFileSync(join(dir, "README.md"), "# e2e\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore", windowsHide: true });
}

const tempDirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-v2-e2e-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});

describe("dsh-workbench-v2 full end-to-end integration (all 16 parts)", () => {
  it("runs plan -> surface -> dispatch -> intervene -> sync/pulse -> submit -> blackbox QA -> done", async () => {
    const workspaceDir = makeTemp();
    const homeDir = makeTemp();
    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      timelinePath: join(workspaceDir, ".workbench", "timeline.jsonl"),
      config: { autoConfigureMcp: false },
    });

    try {
      expect(kernel.listParts()).toHaveLength(16);
      const toolNames = kernel.getChassis().getTools().map((t) => t.name);
      expect(toolNames).toEqual(
        expect.arrayContaining(["wb_surface", "wb_plan", "wb_ticket", "wb_submit", "wb_review", "wb_sync", "wb_bridge", "wb_reload", "wb_remote"]),
      );

      // 1. Dynamic surface presentation + pin sovereignty
      await kernel.handleTool("wb_surface", { action: "present", panelId: "blueprint", pinned: true }, { role: "coordinator" });
      await kernel.handleTool("wb_surface", { action: "present", panelId: "task-board" }, { role: "coordinator" });
      const dismissed = (await kernel.handleTool("wb_surface", { action: "dismiss" }, { role: "coordinator" })) as {
        closed: string[];
      };
      expect(dismissed.closed).toEqual(["task-board"]);

      // 2. Draft -> Confirmed Blueprint (Form / Scenario / Capability) -> Preview Approve
      const draft = (await kernel.handleTool(
        "wb_plan",
        { action: "draft", topic: "nmr", summary: "Add NMR peak area table" },
        { actor: "coordinator", role: "coordinator" },
      )) as { id: string };

      await kernel.handleTool(
        "wb_plan",
        {
          action: "commit",
          draftId: draft.id,
          whyChanged: "User approved prototype v1",
          node: {
            id: "node-nmr",
            title: "NMR Peak Area Table",
            form: "Standalone part mounted via PanelProvider",
            scenario: "Chemist drops spectrum file and reads integrated peak ratios",
            capability: "Computes normalized peak areas and renders copyable table",
          },
        },
        { actor: "coordinator", role: "coordinator" },
      );

      mkdirSync(join(workspaceDir, ".workbench", "preview"), { recursive: true });
      writeFileSync(join(workspaceDir, ".workbench", "preview", "v1.html"), "<h1>v1</h1>", "utf8");
      await kernel.handleTool(
        "wb_plan",
        { action: "preview", op: "register", versionId: "v1", filePath: ".workbench/preview/v1.html", label: "Initial" },
        { actor: "coordinator", role: "coordinator" },
      );
      await kernel.handleTool(
        "wb_plan",
        { action: "preview", op: "approve", versionId: "v1" },
        { actor: "coordinator", role: "coordinator" },
      );

      // 3. Zero-translation dispatch + live intervention
      const dispatched = (await kernel.handleTool(
        "wb_ticket",
        { action: "dispatch", nodeId: "node-nmr", roleId: "worker.dev" },
        { actor: "coordinator", role: "coordinator" },
      )) as { ticketId: string };
      expect(dispatched.ticketId).toBeTruthy();

      await kernel.handleTool("wb_ticket", { action: "start", ticketId: dispatched.ticketId }, { actor: "worker-1", role: "coordinator" });
      await kernel.handleTool(
        "wb_ticket",
        { action: "intervene", ticketId: dispatched.ticketId, text: "Include ppm chemical shift column" },
        { actor: "user", role: "coordinator" },
      );

      // 4. Cross-agent sync + tail <sync-pulse>
      await kernel.handleTool(
        "wb_sync",
        { to: "@qa", topic: "nmr", message: "Ready for black-box inspection" },
        { actor: "@worker-1", role: "worker" },
      );
      const qaPulses = await kernel.collectToolResultContexts({ sessionId: "qa-1", actor: "@qa", role: "qa", toolName: "read" });
      expect(qaPulses.join("\n")).toContain("Ready for black-box inspection");

      // 5. Submit -> Black-Box QA Pass (with full prose + lesson pulse)
      await kernel.handleTool(
        "wb_submit",
        { ticketId: dispatched.ticketId, usageGuide: "Open NMR panel and click Integrate." },
        { actor: "@worker-1", role: "worker" },
      );
      await kernel.handleTool(
        "wb_review",
        {
          ticketId: dispatched.ticketId,
          verdict: "pass",
          missingBlocks: [],
          report: "Tested end-to-end as a chemist: dropped spectrum, verified ppm column and peak ratios cleanly.",
          blueprintCheck: "No degradation against blueprint; all three axes delivered.",
          lesson: "Always check ppm shift precision against reference TMS peak.",
        },
        { actor: "@qa", role: "qa" },
      );

      const doneDir = join(workspaceDir, ".workbench", "tickets", "done", dispatched.ticketId);
      expect(existsSync(join(doneDir, "review.md"))).toBe(true);
      expect(readFileSync(join(doneDir, "ticket.md"), "utf8")).toContain("Include ppm chemical shift column");

      // 5b. QA lesson automatically persisted into wb_vault (zero cross-part coupling)
      await new Promise((r) => setTimeout(r, 150));
      const lessonHits = (await kernel.handleTool(
        "wb_vault",
        { action: "search", query: "TMS" },
        { actor: "coordinator", role: "coordinator" },
      )) as { count: number };
      expect(lessonHits.count).toBeGreaterThan(0);

      // 6. Capability confinement on strict DSH mock + QA source firewall
      const deniedCalls: string[][] = [];
      const strictAgent = {
        ctx: {
          tools: {
            view: () => ({ restrictableNames: ["read", "edit", "write", "pwsh", "wb_review", "wb_sync"] }),
            restrict: ({ deny }: { deny?: string[] }) => {
              deniedCalls.push(deny ?? []);
              return () => {};
            },
          },
        },
      };
      const conf = kernel.confineAgent(strictAgent, "qa.blackbox");
      expect(conf.applied).toBe(true);
      expect(deniedCalls[0]).toEqual(expect.arrayContaining(["edit", "write"]));
      expect(deniedCalls[0]).not.toContain("wb_review");
      expect(deniedCalls[0]).not.toContain("read");
      expect(deniedCalls[0]).not.toContain("pwsh");
      const qaSrcBlocked = await kernel.checkToolCall(
        "qa-1",
        "read",
        { file_path: join(workspaceDir, "parts", "blackbox-qa", "index.ts") },
        { roleCategory: "qa", workspaceDir },
      );
      expect(qaSrcBlocked.allow).toBe(false);
      expect(qaSrcBlocked.rule).toBe("qa-source-boundary");
      const qaTicketAllowed = await kernel.checkToolCall(
        "qa-1",
        "read",
        { file_path: join(doneDir, "ticket.md") },
        { roleCategory: "qa", workspaceDir },
      );
      expect(qaTicketAllowed.allow).toBe(true);
    } finally {
      await kernel.dispose();
    }
  });

  it("supports unplugging optional parts cleanly without breaking the core workbench", async () => {
    const workspaceDir = makeTemp();
    const kernel = await bootKernel({
      workspaceDir,
      homeDir: makeTemp(),
      disabledParts: ["python-runtime", "knowledge-vault", "virtual-cursors", "session-orchestrator"],
    });
    try {
      const statuses = Object.fromEntries(kernel.listParts().map((p) => [p.id, p.status]));
      expect(statuses["python-runtime"]).toBe("disabled");
      expect(statuses["knowledge-vault"]).toBe("disabled");
      expect(statuses["virtual-cursors"]).toBe("disabled");
      expect(statuses["session-orchestrator"]).toBe("disabled");
      expect(statuses["blueprint-board"]).toBe("active");
      expect(statuses["blackbox-qa"]).toBe("active");
      expect(ALL_PARTS).toHaveLength(16);
      expect(kernel.getChassis().getTools().map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["wb_surface", "wb_plan", "wb_ticket", "wb_submit", "wb_review", "wb_sync", "wb_bridge", "wb_reload", "wb_remote"]),
      );
    } finally {
      await kernel.dispose();
    }
  });

  it("binds host session lazily without pre-spawning workers, mounts slot-pinned worktrees, and reuses warm workers via reuseFrom", async () => {
    const workspaceDir = makeTemp();
    initGitRepo(workspaceDir);
    const homeDir = makeTemp();
    type RoleModel = { provider?: string; model: string; reasoningEffort?: string };
    const model: RoleModel = { provider: "host-provider", model: "host-model", reasoningEffort: "high" };
    const spawned: Array<{ roleId: string; cwd: string; model?: RoleModel; sessionId: string }> = [];
    const sent: Array<{ sessionId: string; content: string }> = [];
    const fakeDriver: AgentRuntimeDriver = {
      id: "dsh.session",
      name: "Fake host runtime",
      async isAvailable() {
        return true;
      },
      async spawn(opts) {
        const sessionId = `fake-session-${spawned.length + 1}`;
        spawned.push({ roleId: opts.roleId, cwd: opts.cwd, model: opts.model, sessionId });
        return { sessionId, driverId: "dsh.session", roleId: opts.roleId };
      },
      async send(sessionId, content) {
        sent.push({ sessionId, content });
        return { accepted: true };
      },
      async stop() {},
    };

    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      sessionId: "host-session-1",
      model,
      runtimes: [fakeDriver],
    });
    try {
      const engine = getSessionOrchestrator(kernel.getChassis());
      expect(engine).toBeDefined();
      expect(spawned).toHaveLength(0);
      expect(engine!.snapshot().sessions["host-session-1"]).toMatchObject({ roleId: "coordinator", model });
      expect(engine!.getActiveSession("qa.blackbox")).toBeUndefined();

      const t1 = (await kernel.handleTool(
        "wb_ticket",
        { action: "quick", title: "Feature A", goal: "Build feature A cleanly" },
        { actor: "coordinator", role: "coordinator" },
      )) as { ticketId: string };
      await engine!.sync();
      expect(spawned).toHaveLength(1);
      expect(spawned[0].cwd).toContain("slot-");
      const firstSlotCwd = spawned[0].cwd;
      writeFileSync(join(firstSlotCwd, "feature-a.txt"), "feature a\n", "utf8");

      await kernel.handleTool(
        "wb_submit",
        { ticketId: t1.ticketId, usageGuide: "Check feature-a.txt exists" },
        { actor: spawned[0].sessionId, role: "worker" },
      );
      await engine!.sync();
      const rev = (await kernel.handleTool(
        "wb_review",
        { ticketId: t1.ticketId, verdict: "pass", missingBlocks: [], report: "Verified feature A end-to-end.", blueprintCheck: "Matches spec." },
        { actor: "@qa", role: "qa" },
      )) as { moved: boolean };
      expect(rev.moved).toBe(true);
      expect(existsSync(join(workspaceDir, "feature-a.txt"))).toBe(true);
      await engine!.sync();

      const t2 = (await kernel.handleTool(
        "wb_ticket",
        { action: "quick", title: "Feature A Follow-up", goal: "Extend feature A", reuseFrom: t1.ticketId },
        { actor: "coordinator", role: "coordinator" },
      )) as { ticketId: string };
      await engine!.sync();
      expect(spawned).toHaveLength(2); // 1 worker + 1 lazy qa, no second worker spawned!
      expect(sent.some((s) => s.sessionId === "fake-session-1" && s.content.includes(t2.ticketId))).toBe(true);
      expect(existsSync(join(firstSlotCwd, "feature-a.txt"))).toBe(true);
    } finally {
      await kernel.dispose();
    }

    const restarted = await bootKernel({
      workspaceDir,
      homeDir,
      runtimes: [fakeDriver],
    });
    try {
      const engine = getSessionOrchestrator(restarted.getChassis());
      expect(engine!.snapshot().hostAttached).toBe(true);
      expect(engine!.getActiveSession("worker.dev")?.sessionId).toBe("fake-session-1");
    } finally {
      await restarted.dispose();
    }
  }, 15_000);

  it("boots the real built release bundle through the immutable static bootloader", async () => {
    const distDir = join(process.cwd(), "dist");
    if (!existsSync(join(distDir, "active.json"))) return;
    const workspaceDir = makeTemp();
    const loader = createBootloader({ distDir, bootOptions: { workspaceDir, homeDir: makeTemp() } });
    const started = await loader.start();
    expect(started.ok).toBe(true);
    const catalog = (await loader.callTool("wb_surface", { action: "catalog" }, { role: "coordinator" })) as unknown[];
    expect(catalog.length).toBeGreaterThanOrEqual(4);
    const py1 = (await loader.callTool("wb_python", { code: "v2_val = 21 * 2" }, { role: "worker" })) as { ok: boolean };
    const py2 = (await loader.callTool("wb_python", { code: "print(v2_val)" }, { role: "worker" })) as {
      ok: boolean;
      output: string;
    };
    expect(py1.ok).toBe(true);
    expect(py2.ok).toBe(true);
    expect(py2.output.trim()).toBe("42");
    await loader.stop();
  });

  it("serves real disk state + safe /preview route and steers active worker on live intervention", async () => {
    const workspaceDir = makeTemp();
    initGitRepo(workspaceDir);
    const homeDir = makeTemp();
    mkdirSync(join(workspaceDir, ".workbench", "preview"), { recursive: true });
    writeFileSync(join(workspaceDir, ".workbench", "preview", "v1.html"), "<h1>Live Prototype</h1>", "utf8");

    const steered: Array<{ sessionId: string; content: string; mode?: string }> = [];
    const fakeRuntime: AgentRuntimeDriver = {
      id: "dsh.session",
      name: "Fake Steer Runtime",
      isAvailable: () => true,
      async spawn(opts) {
        return { sessionId: `sess-${opts.roleId}`, driverId: "dsh.session", roleId: opts.roleId };
      },
      async send(sessionId, content, mode) {
        steered.push({ sessionId, content, mode });
        return { accepted: true };
      },
      async stop() {},
    };

    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      sessionId: "host-main",
      runtimes: [fakeRuntime],
      config: { autoConfigureMcp: false },
    });

    try {
      await kernel.handleTool("wb_plan", { action: "draft", topic: "ux", summary: "Keep floating drawer compact" }, { actor: "coordinator", role: "coordinator" });
      await kernel.handleTool(
        "wb_plan",
        {
          action: "commit",
          node: { id: "n1", title: "Preview Panel", form: "Glass panel", scenario: "User clicks preview", capability: "Renders iframe" },
        },
        { actor: "coordinator", role: "coordinator" },
      );
      await kernel.handleTool("wb_plan", { action: "preview", op: "register", versionId: "v1", filePath: ".workbench/preview/v1.html", label: "初版" }, { actor: "coordinator", role: "coordinator" });
      await kernel.handleTool("wb_plan", { action: "preview", op: "approve", versionId: "v1" }, { actor: "coordinator", role: "coordinator" });
      const card = (await kernel.handleTool("wb_ticket", { action: "dispatch", nodeId: "n1", roleId: "worker.dev" }, { actor: "coordinator", role: "coordinator" })) as { ticketId: string };
      await getSessionOrchestrator(kernel.getChassis())!.sync();

      // 1. State self-assembly includes real tickets, blueprint, scratchpad, previews, surface
      const state = kernel.getState() as Record<string, any>;
      expect(state.tickets.columns.inProgress.map((t: any) => t.ticketId)).toContain(card.ticketId);
      expect(state.blueprint.nodes.map((n: any) => n.id)).toEqual(["n1"]);
      expect(state.blueprint.scratchpad).toHaveLength(1);
      expect(state.previews.approvedVersionId).toBe("v1");

      // 2. Safe /preview route serves registered HTML and rejects traversal
      const previewRoute = kernel.getRoutes().find((r) => r.suffix === "/preview");
      expect(previewRoute).toBeDefined();
      const okChunks: Array<Buffer | string> = [];
      const okHeaders: Record<string, string> = {};
      const okRes = { statusCode: 0, setHeader: (k: string, v: string) => { okHeaders[k.toLowerCase()] = v; }, end: (b?: Buffer | string) => { if (b) okChunks.push(b); } };
      await previewRoute!.handler({ req: { method: "GET", url: "/api/workbench-v2/preview?versionId=v1" }, res: okRes, url: new URL("http://127.0.0.1/api/workbench-v2/preview?versionId=v1") });
      expect(okRes.statusCode).toBe(200);
      expect(okHeaders["content-type"]).toContain("text/html");
      expect(Buffer.concat(okChunks.map((c) => Buffer.isBuffer(c) ? c : Buffer.from(c))).toString("utf8")).toContain("<h1>Live Prototype</h1>");

      await expect(
        kernel.handleTool("wb_plan", { action: "preview", op: "register", versionId: "evil", filePath: "../../etc/passwd", label: "Escape" }, { actor: "coordinator", role: "coordinator" }),
      ).rejects.toThrow(/越出/);
      const badRes = { statusCode: 0, setHeader: () => {}, end: () => {} };
      await previewRoute!.handler({ req: { method: "GET", url: "/api/workbench-v2/preview/v1/..%2F..%2Fetc%2Fpasswd" }, res: badRes, url: new URL("http://127.0.0.1/api/workbench-v2/preview/v1/..%2F..%2Fetc%2Fpasswd") });
      expect(badRes.statusCode).toBe(403);

      // 3. Live intervention appends to ticket.md AND steers active worker session with honest receipt
      const interveneRes = (await kernel.handleTool(
        "wb_ticket",
        { action: "intervene", ticketId: card.ticketId, text: "按钮改成圆角胶囊" },
        { actor: "user", role: "coordinator" },
      )) as { delivered: boolean };
      expect(interveneRes.delivered).toBe(true);
      const workerSteer = steered.find((s) => s.sessionId === "sess-worker.dev" && s.content.includes("按钮改成圆角胶囊"));
      expect(workerSteer).toBeDefined();
      expect(workerSteer?.mode).toBe("steer");

      // 4. Wave 2: 1-step lightweight quick ticket + native wb_vault + post-execute sync delta
      const quick = (await kernel.handleTool(
        "wb_ticket",
        { action: "quick", title: "修复圆角样式", goal: "把主按钮 border-radius 改为 999px", verifyHint: "截图确认圆角生效" },
        { actor: "coordinator", role: "coordinator" },
      )) as { ticketId: string; quick: boolean };
      expect(quick.quick).toBe(true);
      const quickInProg = join(workspaceDir, ".workbench", "tickets", "in-progress", quick.ticketId, "ticket.md");
      const quickBacklog = join(workspaceDir, ".workbench", "tickets", "backlog", quick.ticketId, "ticket.md");
      expect(readFileSync(existsSync(quickInProg) ? quickInProg : quickBacklog, "utf8")).toContain("999px");

      await kernel.handleTool("wb_vault", { action: "write", topic: "style-rule", summary: "主按钮统一使用 999px 胶囊圆角" }, { actor: "coordinator", role: "coordinator" });
      const vaultHits = (await kernel.handleTool("wb_vault", { action: "search", query: "999px" }, { actor: "worker", role: "worker" })) as { count: number };
      expect(vaultHits.count).toBeGreaterThan(0);

      expect(await kernel.collectToolResultContexts({ sessionId: "s-qa", actor: "@qa", toolName: "read" })).toEqual([]);
      await kernel.handleTool("wb_sync", { to: "@qa", topic: "btn", message: "请验圆角" }, { actor: "@worker", role: "worker" });
      const ctxs = await kernel.collectToolResultContexts({ sessionId: "s-qa", actor: "@qa", toolName: "read" });
      expect(ctxs).toHaveLength(1);
      expect(ctxs[0]).toContain("请验圆角");
      expect(await kernel.collectToolResultContexts({ sessionId: "s-qa", actor: "@qa", toolName: "read" })).toEqual([]);
    } finally {
      await kernel.dispose();
    }
  });

  it("drives full Stage B unattended loop: hold -> release -> prefixed intervene -> dreamContext -> QA lesson -> dependent unlock -> queue wake & defer/resolve", async () => {
    const workspaceDir = makeTemp();
    initGitRepo(workspaceDir);
    const homeDir = makeTemp();
    const sent: Array<{ sessionId: string; content: string; mode: string }> = [];
    const fakeRuntime: AgentRuntimeDriver = {
      id: "dsh.session",
      name: "Stage B Runtime",
      isAvailable: () => true,
      async spawn(opts) {
        return { sessionId: `sess-${opts.roleId}`, driverId: "dsh.session", roleId: opts.roleId };
      },
      async send(sessionId, content, mode = "steer") {
        sent.push({ sessionId, content, mode });
        return { accepted: true };
      },
      async stop() {},
    };
    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      sessionId: "host-coord",
      runtimes: [fakeRuntime],
      readHumanMessages: async () => [{ at: "2026-12-02T11:00:00Z", text: "千万别忘了报错提示要写中文" }],
      config: { autoConfigureMcp: false },
    });

    try {
      const t1 = (await kernel.handleTool(
        "wb_ticket",
        { action: "quick", title: "Step 1", goal: "Build core module", hold: true },
        { actor: "coordinator", role: "coordinator" },
      )) as { ticketId: string };
      const t2 = (await kernel.handleTool(
        "wb_ticket",
        { action: "quick", title: "Step 2", goal: "Build dependent module", hold: true, dependsOn: [t1.ticketId] },
        { actor: "coordinator", role: "coordinator" },
      )) as { ticketId: string };

      const orch = getSessionOrchestrator(kernel.getChassis())!;
      expect((await orch.sync()).held).toEqual([t1.ticketId, t2.ticketId]);
      expect(sent.filter((m) => m.sessionId.includes("worker"))).toHaveLength(0);

      // Release -> T-0001 starts, T-0002 waits on T-0001
      await kernel.handleTool("wb_ticket", { action: "release" }, { actor: "human", role: "coordinator" });
      await orch.sync();
      expect(existsSync(join(workspaceDir, ".workbench", "tickets", "in-progress", t1.ticketId))).toBe(true);
      expect(existsSync(join(workspaceDir, ".workbench", "tickets", "backlog", t2.ticketId))).toBe(true);

      // Prefixed intervene -> written to ticket.md + steered to worker
      await kernel.handleTool(
        "wb_ticket",
        { action: "intervene", ticketId: t1.ticketId, prefix: "紧急纠偏", text: "输入校验加上空字符串检查" },
        { actor: "human", role: "coordinator" },
      );
      const steerMsg = sent.find((m) => m.mode === "steer" && m.content.includes("紧急纠偏"));
      expect(steerMsg?.content).toContain("输入校验加上空字符串检查");

      // Worker submits -> QA gets dreamContext -> QA reviews pass with lesson -> vault & bootMemory populated -> T-0002 unlocks & coordinator queued!
      await kernel.handleTool("wb_submit", { ticketId: t1.ticketId, usageGuide: "Run test()" }, { actor: "worker.dev", role: "worker" });
      await orch.sync();
      const qaPrompt = sent.find((m) => m.sessionId === "sess-qa.blackbox")?.content ?? "";
      expect(qaPrompt).toContain("输入校验加上空字符串检查");
      expect(qaPrompt).toContain("千万别忘了报错提示要写中文");

      await kernel.handleTool(
        "wb_review",
        {
          ticketId: t1.ticketId,
          verdict: "pass",
          missingBlocks: [],
          report: "Core module passed verification.",
          blueprintCheck: "Matches design cleanly.",
          lesson: "EMPTY_INPUT_RULE: validate empty strings upfront",
        },
        { actor: "qa.blackbox", role: "qa" },
      );
      await orch.sync();
      await new Promise((r) => setTimeout(r, 250));

      expect(existsSync(join(workspaceDir, ".workbench", "tickets", "done", t1.ticketId))).toBe(true);
      expect(existsSync(join(workspaceDir, ".workbench", "tickets", "in-progress", t2.ticketId))).toBe(true);
      expect(await kernel.getBootMemory()).toContain("EMPTY_INPUT_RULE");
      const coordWake = sent.find((m) => m.sessionId === "host-coord" && m.mode === "queue");
      expect(coordWake?.content).toContain("1. 验收结论");
      expect(coordWake?.content).toContain("Matches design cleanly.");

      // Defer & resolve question -> coordinator steered
      const q = (await kernel.handleTool(
        "wb_ticket",
        { action: "defer", topic: "cache", question: "Use Redis or in-memory?", ticketId: t2.ticketId },
        { actor: "coordinator", role: "coordinator" },
      )) as { questionId: string };
      expect((kernel.getState().questions as unknown[]).length).toBe(1);
      await kernel.handleTool(
        "wb_ticket",
        { action: "resolve_question", questionId: q.questionId, answer: "In-memory Map is sufficient" },
        { actor: "human", role: "coordinator" },
      );
      expect((kernel.getState().questions as unknown[]).length).toBe(0);
      expect(sent.at(-1)?.content).toContain("In-memory Map is sufficient");
    } finally {
      await kernel.dispose();
    }
  }, 15_000);
});

describe("host-reloader wired through the real kernel (T-0012)", () => {
  it("registers wb_reload + the gated /reload route, and dryRun never writes a real handoff", async () => {
    const workspaceDir = makeTemp();
    const homeDir = makeTemp();
    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      timelinePath: join(workspaceDir, ".workbench", "timeline.jsonl"),
      config: {
        pkgRoot: process.cwd(),
        hostFacts: {
          execPath: process.execPath,
          argv: ["node", "dsh", "web", "--port", "4322"],
          cwd: process.cwd(),
          pid: process.pid,
          electron: false,
          origin: "http://127.0.0.1:4322",
          port: 4322,
          profile: "e2e",
        },
        getShellDirty: () => true,
        getBusySnapshot: () => ({ sessionsBusy: 0, jobsBusy: 0 }),
        getCoordinatorSessionId: () => "sess-e2e",
      },
    });
    try {
      const status = (await kernel.handleTool("wb_reload", { mode: "status" }, { role: "coordinator" })) as Record<string, unknown>;
      expect(status).toMatchObject({ ok: true, shellDirty: true, phase: "idle" });

      const dry = (await kernel.handleTool(
        "wb_reload",
        { mode: "restart", dryRun: true, enableParts: ["python-runtime"] },
        { role: "coordinator" },
      )) as Record<string, unknown>;
      expect(dry).toMatchObject({ ok: true, dryRun: true, phase: "dry-run" });
      expect(existsSync(join(homeDir, "restart-handoff.json"))).toBe(false);
      expect(existsSync(join(homeDir, "restart-handoff.dryrun.json"))).toBe(true);
      expect(existsSync(join(homeDir, "launch-plan.json"))).toBe(false);

      // Workers may never drive a host restart.
      await expect(kernel.handleTool("wb_reload", { mode: "status" }, { role: "worker" })).rejects.toThrow(/not available/);

      // The part route is really mounted on the kernel and refuses a missing gate header.
      const route = kernel.getRoutes().find((entry) => entry.suffix === "/reload");
      expect(route).toBeTruthy();
      const res = {
        statusCode: 0,
        body: "",
        setHeader: () => {},
        end: (chunk?: string) => {
          res.body = chunk ?? "";
        },
      };
      await route!.handler({
        req: { method: "POST", headers: { host: "127.0.0.1:4322" }, socket: { remoteAddress: "127.0.0.1" }, body: { mode: "hot" } },
        res,
        url: new URL("http://127.0.0.1:4322/"),
      });
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ error: "forbidden" });
    } finally {
      await kernel.dispose();
    }
  }, 15_000);
});
