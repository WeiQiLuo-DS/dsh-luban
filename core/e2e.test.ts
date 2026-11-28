import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootKernel, ALL_PARTS } from "./entry.ts";
import type { AgentRuntimeDriver } from "./contracts.ts";
import { getSessionOrchestrator } from "../parts/session-orchestrator/index.ts";
import { createBootloader } from "../loader/index.js";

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

describe("dsh-workbench-v2 full end-to-end integration (all 14 parts)", () => {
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
      expect(kernel.listParts()).toHaveLength(14);
      const toolNames = kernel.getChassis().getTools().map((t) => t.name);
      expect(toolNames).toEqual(
        expect.arrayContaining(["wb_surface", "wb_plan", "wb_ticket", "wb_submit", "wb_review", "wb_sync"]),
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

      await kernel.handleTool(
        "wb_plan",
        { action: "preview", op: "register", versionId: "v1", filePath: "preview/v1.html", label: "Initial" },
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

      await kernel.handleTool("wb_ticket", { action: "start", ticketId: dispatched.ticketId }, { actor: "worker-1" });
      await kernel.handleTool(
        "wb_ticket",
        { action: "intervene", ticketId: dispatched.ticketId, text: "Include ppm chemical shift column" },
        { actor: "user" },
      );

      // 4. Cross-agent sync + tail <temporal-pulse>
      await kernel.handleTool(
        "wb_sync",
        { to: "@qa", topic: "nmr", message: "Ready for black-box inspection" },
        { actor: "@worker-1", role: "worker" },
      );
      const qaPulse = kernel.buildPulse("@qa", new Date());
      expect(qaPulse).toContain("Ready for black-box inspection");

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
          lesson: "Always check ppm shift precision against reference TMS peak.",
        },
        { actor: "@qa", role: "qa" },
      );

      const doneDir = join(workspaceDir, "tickets", "done", dispatched.ticketId);
      expect(existsSync(join(doneDir, "review.md"))).toBe(true);
      expect(readFileSync(join(doneDir, "ticket.md"), "utf8")).toContain("Include ppm chemical shift column");

      // 6. Capability confinement on strict DSH mock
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
      expect(deniedCalls[0]).toEqual(expect.arrayContaining(["read", "edit", "write", "pwsh"]));
      expect(deniedCalls[0]).not.toContain("wb_review");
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
      expect(ALL_PARTS).toHaveLength(14);
      expect(kernel.getChassis().getTools().map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["wb_surface", "wb_plan", "wb_ticket", "wb_submit", "wb_review", "wb_sync"]),
      );
    } finally {
      await kernel.dispose();
    }
  });

  it("binds the injected host session, spawns the worker once, and restores without respawning", async () => {
    const workspaceDir = makeTemp();
    const homeDir = makeTemp();
    type RoleModel = { provider?: string; model: string; reasoningEffort?: string };
    const model: RoleModel = { provider: "host-provider", model: "host-model", reasoningEffort: "high" };
    const fakeDriver = (spawned: Array<{ roleId: string; model?: RoleModel }>): AgentRuntimeDriver => ({
      id: "dsh.session",
      name: "Fake host runtime",
      async isAvailable() {
        return true;
      },
      async spawn(opts) {
        spawned.push({ roleId: opts.roleId, model: opts.model });
        return { sessionId: `fake-session-${spawned.length}`, driverId: "dsh.session", roleId: opts.roleId };
      },
      async send() {
        return { accepted: true };
      },
      async stop() {},
    });

    const firstSpawns: Array<{ roleId: string; model?: RoleModel }> = [];
    const kernel = await bootKernel({
      workspaceDir,
      homeDir,
      sessionId: "host-session-1",
      model,
      runtimes: [fakeDriver(firstSpawns)],
    });
    try {
      const engine = getSessionOrchestrator(kernel.getChassis());
      expect(engine).toBeDefined();
      expect(firstSpawns).toEqual([{ roleId: "worker.dev", model }]);
      expect(engine!.snapshot().sessions["host-session-1"]).toMatchObject({ roleId: "coordinator", model });
      expect(engine!.getActiveSession("worker.dev")?.sessionId).toBe("fake-session-1");
      expect(engine!.getActiveSession("qa.blackbox")).toBeUndefined();
      const sessionEvents = kernel
        .getChassis()
        .timeline.readAll()
        .filter((event) => event.topic === "session.bound" || event.topic === "session.spawned");
      expect(sessionEvents.map((event) => event.topic)).toEqual(
        expect.arrayContaining(["session.bound", "session.spawned"]),
      );
    } finally {
      await kernel.dispose();
    }

    const restartSpawns: Array<{ roleId: string; model?: RoleModel }> = [];
    const restarted = await bootKernel({
      workspaceDir,
      homeDir,
      sessionId: "host-session-1",
      model,
      runtimes: [fakeDriver(restartSpawns)],
    });
    try {
      expect(restartSpawns).toHaveLength(0);
      expect(getSessionOrchestrator(restarted.getChassis())!.getActiveSession("worker.dev")?.sessionId).toBe(
        "fake-session-1",
      );
    } finally {
      await restarted.dispose();
    }
  });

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
    const homeDir = makeTemp();
    mkdirSync(join(workspaceDir, "preview"), { recursive: true });
    writeFileSync(join(workspaceDir, "preview", "v1.html"), "<h1>Live Prototype</h1>", "utf8");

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
      await kernel.handleTool("wb_plan", { action: "preview", op: "register", versionId: "v1", filePath: "preview/v1.html", label: "初版" }, { actor: "coordinator", role: "coordinator" });
      await kernel.handleTool("wb_plan", { action: "preview", op: "approve", versionId: "v1" }, { actor: "coordinator", role: "coordinator" });
      const card = (await kernel.handleTool("wb_ticket", { action: "dispatch", nodeId: "n1", roleId: "worker.dev" }, { actor: "coordinator", role: "coordinator" })) as { ticketId: string };

      // 1. State self-assembly includes real tickets, blueprint, scratchpad, previews, surface
      const state = kernel.getState() as Record<string, any>;
      expect(state.tickets.columns.backlog.map((t: any) => t.ticketId)).toContain(card.ticketId);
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

      await kernel.handleTool("wb_plan", { action: "preview", op: "register", versionId: "evil", filePath: "../../etc/passwd", label: "Escape" }, { actor: "coordinator", role: "coordinator" });
      const badRes = { statusCode: 0, setHeader: () => {}, end: () => {} };
      await previewRoute!.handler({ req: { method: "GET", url: "/api/workbench-v2/preview?versionId=evil" }, res: badRes, url: new URL("http://127.0.0.1/api/workbench-v2/preview?versionId=evil") });
      expect(badRes.statusCode).toBe(403);

      // 3. Live intervention appends to ticket.md AND steers active worker session
      await kernel.handleTool("wb_ticket", { action: "intervene", ticketId: card.ticketId, text: "按钮改成圆角胶囊" }, { actor: "user", role: "coordinator" });
      await new Promise((r) => setTimeout(r, 20));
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
      expect(readFileSync(join(workspaceDir, "tickets", "backlog", quick.ticketId, "ticket.md"), "utf8")).toContain("999px");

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
});
