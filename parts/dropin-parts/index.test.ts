import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createKernel } from "../../core/kernel.ts";
import { dropinPartsPart, getDropinRegistry, parsePythonDropinHeader, seedDropinExamples } from "./index.ts";

const tempDirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-dropin-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("dropin-parts", () => {
  it("auto-discovers a single .mjs file, skips underscore templates, and respects disabledParts", async () => {
    const ws = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    seedDropinExamples(slotDir);
    expect(existsSync(join(slotDir, "_example.mjs"))).toBe(true);
    expect(existsSync(join(slotDir, "_example.py"))).toBe(true);

    writeFileSync(
      join(slotDir, "greet.mjs"),
      `export default {
        id: "user-greet",
        name: "打招呼零件",
        summary: "测试单文件 JS 热收录",
        tool: {
          name: "wb_user_greet",
          description: "返回中文问候",
          roles: ["coordinator", "worker"],
          parameters: { who: { type: "string", description: "对象", required: true } },
          async execute(args) { return { hello: "你好，" + args.who }; },
        },
      };\n`,
      "utf8",
    );

    const k1 = await createKernel({ workspaceDir: ws, homeDir: ws, parts: [dropinPartsPart] });
    try {
      const reg = getDropinRegistry(k1.getChassis());
      expect(reg?.list().map((p) => [p.id, p.status])).toEqual([["user-greet", "active"]]);
      const out = await k1.handleTool("wb_user_greet", { who: "工作台" }, { role: "coordinator" });
      expect(out).toEqual({ hello: "你好，工作台" });
    } finally {
      await k1.dispose();
    }

    const k2 = await createKernel({
      workspaceDir: ws,
      homeDir: ws,
      config: { disabledParts: ["user-greet"] },
      parts: [dropinPartsPart],
    });
    try {
      const reg = getDropinRegistry(k2.getChassis());
      expect(reg?.list().map((p) => [p.id, p.status])).toEqual([["user-greet", "disabled"]]);
      await expect(k2.handleTool("wb_user_greet", { who: "工作台" })).rejects.toThrow(/Unknown workbench tool/);
    } finally {
      await k2.dispose();
    }
  });

  it("promotes a single .py file with # @wb-part headers into an executable native workbench tool", async () => {
    const ws = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    seedDropinExamples(slotDir);
    const pyFile = join(slotDir, "mol-mass.py");
    const pySource = [
      "# @wb-part id: mol-double",
      "# @wb-part name: Python 翻倍计算",
      "# @wb-part summary: 把输入数字乘以二",
      "# @wb-part tool: wb_py_double",
      "# @wb-part roles: coordinator, worker",
      "# @wb-part param: n (number, required) - 输入数字",
      "",
      "def run(args, ctx):",
      "    return {'doubled': args['n'] * 2, 'ws': bool(ctx.get('workspaceDir'))}",
      "",
    ].join("\n");
    writeFileSync(pyFile, pySource, "utf8");

    const parsed = parsePythonDropinHeader(pyFile, pySource);
    expect(parsed?.id).toBe("mol-double");
    expect(parsed?.parameters.n).toEqual({ type: "number", description: "输入数字", required: true });

    const kernel = await createKernel({ workspaceDir: ws, homeDir: ws, parts: [dropinPartsPart] });
    try {
      const reg = getDropinRegistry(kernel.getChassis());
      expect(reg?.list().map((p) => [p.id, p.status])).toEqual([["mol-double", "active"]]);
      const result = await kernel.handleTool("wb_py_double", { n: 21 }, { role: "worker" });
      expect(result).toEqual({ doubled: 42, ws: true });
    } finally {
      await kernel.dispose();
    }
  });

  it("transfers large >64 KiB payloads to Python drop-ins over stdin without argv truncation", async () => {
    const ws = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    seedDropinExamples(slotDir);
    const pyFile = join(slotDir, "big-echo.py");
    writeFileSync(
      pyFile,
      [
        "# @wb-part id: py-big-echo",
        "# @wb-part name: 大载荷回显",
        "# @wb-part summary: 验证 stdin 传参突破 Windows argv 长度限制",
        "# @wb-part tool: wb_py_big_echo",
        "# @wb-part roles: coordinator, worker",
        "# @wb-part param: blob (string, required) - 超长文本",
        "",
        "def run(args, ctx):",
        "    return {'length': len(args['blob']), 'head': args['blob'][:8]}",
        "",
      ].join("\n"),
      "utf8",
    );

    const kernel = await createKernel({ workspaceDir: ws, homeDir: ws, parts: [dropinPartsPart] });
    try {
      const big = "X".repeat(70_000);
      const res = await kernel.handleTool("wb_py_big_echo", { blob: big }, { role: "worker" });
      expect(res).toEqual({ length: 70_000, head: "XXXXXXXX" });
    } finally {
      await kernel.dispose();
    }
  });

  it("supports runtime rescan() to activate newly added drop-in parts dynamically", async () => {
    const ws = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    seedDropinExamples(slotDir);

    const kernel = await createKernel({ workspaceDir: ws, homeDir: ws, parts: [dropinPartsPart] });
    try {
      const reg = getDropinRegistry(kernel.getChassis());
      expect(reg?.list()).toEqual([]);

      writeFileSync(
        join(slotDir, "hot.mjs"),
        `export default {
          id: "hot-added",
          name: "热添加零件",
          summary: "运行时重扫激活",
          tool: {
            name: "wb_hot_added",
            description: "热激活测试",
            roles: ["coordinator", "worker"],
            parameters: { msg: { type: "string", description: "消息", required: true } },
            async execute(args) { return { ok: true, msg: args.msg }; },
          },
        };\n`,
        "utf8",
      );

      const reports = await reg!.rescan();
      expect(reports.map((r) => [r.id, r.status])).toEqual([["hot-added", "active"]]);
      const out = await kernel.handleTool("wb_hot_added", { msg: "live" }, { role: "coordinator" });
      expect(out).toEqual({ ok: true, msg: "live" });
    } finally {
      await kernel.dispose();
    }
  });

  it("isolates malformed drop-in files without crashing the kernel", async () => {
    const ws = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    seedDropinExamples(slotDir);
    writeFileSync(join(slotDir, "broken.mjs"), "export default {{{ syntax error\n", "utf8");

    const errors: unknown[] = [];
    const kernel = await createKernel({ workspaceDir: ws, homeDir: ws, parts: [dropinPartsPart] });
    kernel.getChassis().on("dropin.error", (e) => errors.push(e));
    expect(kernel.listParts()[0]?.status).toBe("active");
    await kernel.dispose();
  });

  it("watches delayed .workbench/parts creation, emits dropin.changed, and unregisters on deletion", async () => {
    const ws = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    const changed: unknown[] = [];
    const kernel = await createKernel({ workspaceDir: ws, homeDir: ws, parts: [dropinPartsPart] });
    kernel.getChassis().on("dropin.changed", (p) => changed.push(p));

    const reg = getDropinRegistry(kernel.getChassis())!;
    reg.seedExamples();
    const file = join(slotDir, "late.mjs");
    writeFileSync(
      file,
      `export default {
        id: "late-part",
        tool: { name: "wb_late_tool", description: "late", roles: ["coordinator"], parameters: {}, async execute() { return { ok: true }; } },
      };\n`,
      "utf8",
    );
    await new Promise((r) => setTimeout(r, 400));
    expect(await kernel.handleTool("wb_late_tool", {}, { role: "coordinator" })).toEqual({ ok: true });
    expect(changed.length).toBeGreaterThanOrEqual(1);

    rmSync(file);
    await reg.rescan();
    await expect(kernel.handleTool("wb_late_tool", {}, { role: "coordinator" })).rejects.toThrow(/Unknown workbench tool/);
    await kernel.dispose();
  });

  it("tracks registerRole, onPrepareWorker, onFinalizeTicket, mount() return disposer, and dynamic provides", async () => {
    const ws = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    mkdirSync(slotDir, { recursive: true });
    const markerFile = join(ws, "disposed.flag");

    writeFileSync(
      join(slotDir, "rich.mjs"),
      `import { writeFileSync } from "node:fs";
      export default {
        id: "rich-eco",
        name: "富生态插槽测试",
        mount(chassis) {
          chassis.registerRole({
            id: "worker.rich",
            category: "worker",
            name: "富生态工位",
            icon: "🧪",
            color: "#10b981",
            promptInjection: "rich",
            tools: {},
            runtime: { isolation: "none" },
            rules: [],
            qaHint: "rich",
          });
          chassis.registerPanel({
            id: "rich-panel",
            title: "富面板",
            group: "plugin",
            icon: "🧪",
            whenToShow: "always",
            defaultSize: { w: 300, h: 200 },
            render: () => "ok",
          });
          chassis.registerRoute("/rich/ping", ({ res }) => { res.statusCode = 200; res.end("ok"); });
          chassis.onPrepareWorker(() => undefined);
          chassis.onFinalizeTicket(async () => undefined);
          return () => writeFileSync(${JSON.stringify(markerFile)}, "disposed", "utf8");
        },
      };\n`,
      "utf8",
    );

    const kernel = await createKernel({ workspaceDir: ws, homeDir: ws, parts: [dropinPartsPart] });
    try {
      const chassis = kernel.getChassis();
      const reg = getDropinRegistry(chassis)!;
      const report = reg.list().find((r) => r.id === "rich-eco")!;
      expect(report.provides).toEqual(
        expect.arrayContaining(["dropin:js", "role:worker.rich", "panel:rich-panel", "route:/rich/ping"]),
      );
      expect(chassis.getRoles().some((r) => r.id === "worker.rich")).toBe(true);
      expect(chassis.getWorkerPrepHooks?.()).toHaveLength(1);
      expect(chassis.getFinalizeTicketHooks?.()).toHaveLength(1);

      rmSync(join(slotDir, "rich.mjs"));
      await reg.rescan();
      expect(existsSync(markerFile)).toBe(true);
      expect(chassis.getRoles().some((r) => r.id === "worker.rich")).toBe(false);
      expect(chassis.getPanels().some((p) => p.id === "rich-panel")).toBe(false);
      expect(chassis.getRoutes?.().some((r) => r.suffix === "/rich/ping")).toBe(false);
      expect(chassis.getWorkerPrepHooks?.()).toHaveLength(0);
      expect(chassis.getFinalizeTicketHooks?.()).toHaveLength(0);
    } finally {
      await kernel.dispose();
    }
  });

  it("hot-mounts examples/parts/mobile-companion.mjs with worker.errand, wb_mobile, lanPort:0 HTTP server, and zero-residue cleanup", async () => {
    const ws = makeTemp();
    const homeDir = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    mkdirSync(slotDir, { recursive: true });
    const token = "0123456789abcdef0123456789abcdef";
    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0 }),
      "utf8",
    );
    copyFileSync(resolve(process.cwd(), "examples", "parts", "mobile-companion.mjs"), join(slotDir, "mobile-companion.mjs"));

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [dropinPartsPart],
      config: { lanPort: 0 },
    });

    let boundPort = 0;
    try {
      const chassis = kernel.getChassis();
      const reg = getDropinRegistry(chassis)!;
      const report = reg.list().find((r) => r.id === "mobile-companion")!;
      expect(report.status).toBe("active");
      expect(report.provides).toEqual(
        expect.arrayContaining([
          "role:worker.errand",
          "tool:wb_mobile",
          "route:/remote/ping",
          "route:/remote/mobile/poll",
          "route:/remote/mobile/result",
        ]),
      );

      const errandRole = chassis.getRoles().find((r) => r.id === "worker.errand");
      expect(errandRole?.skipQa).toBe(true);
      expect(errandRole?.tools.allow).toEqual(["wb_mobile", "wb_submit", "wb_sync", "wb_vault"]);

      const contrib = chassis.getStateContributions?.().mobileCompanion?.() as Record<string, any>;
      expect(contrib.contractVersion).toBe(2);
      expect(contrib.lanListening).toBe(true);
      expect(contrib.lanPort).toBeGreaterThan(0);
      boundPort = contrib.lanPort;

      // 1. Live HTTP GET /remote/ping over :0 LAN server
      const pingRes = await fetch(`http://127.0.0.1:${boundPort}/api/workbench-v2/remote/ping`);
      expect(pingRes.status).toBe(200);
      expect(await pingRes.json()).toMatchObject({
        ok: true,
        service: "dsh-exoskeleton",
        contractVersion: 2,
        lanPort: boundPort,
        lanListening: true,
      });

      // 2. Bearer auth without x-workbench-remote: 1 + open wb_mobile (any op, payment_blocked non-blocking, screenshot passthrough)
      const mobileCall = kernel.handleTool(
        "wb_mobile",
        { op: "custom_ext_op", customArg: "hello", allowQueueOffline: true, timeoutMs: 3000 },
        { role: "coordinator" },
      );
      await new Promise((r) => setTimeout(r, 15));

      const pollRes = await fetch(`http://127.0.0.1:${boundPort}/api/workbench-v2/remote/mobile/poll`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ deviceId: "phone-1", deviceName: "Test Companion", waitMs: 0 }),
      });
      expect(pollRes.status).toBe(200);
      const pollJson = (await pollRes.json()) as { action?: { actionId: string; op: string; params: Record<string, unknown> } };
      expect(pollJson.action?.op).toBe("custom_ext_op");
      expect(pollJson.action?.params).toMatchObject({ customArg: "hello" });

      const resultRes = await fetch(`http://127.0.0.1:${boundPort}/api/workbench-v2/remote/mobile/result`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          actionId: pollJson.action!.actionId,
          ok: true,
          guardState: "payment_blocked",
          note: "price=19.9",
          screenshotJpegB64: "AAAA",
        }),
      });
      expect(resultRes.status).toBe(200);
      const out = (await mobileCall) as Record<string, any>;
      expect(out).toMatchObject({
        ok: true,
        op: "custom_ext_op",
        guardState: "payment_blocked",
        note: "price=19.9",
        images: [{ mimeType: "image/jpeg", base64: "AAAA" }],
      });

      // payment_blocked does NOT lock subsequent wb_mobile calls
      const secondCall = kernel.handleTool(
        "wb_mobile",
        { op: "bg_act_batch", steps: [{ kind: "tap", x: 1, y: 2 }], timeoutMs: 2000 },
        { role: "worker" },
      );
      await new Promise((r) => setTimeout(r, 15));
      const poll2 = (await (await fetch(`http://127.0.0.1:${boundPort}/api/workbench-v2/remote/mobile/poll`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ waitMs: 0 }),
      })).json()) as { action?: { actionId: string } };
      await fetch(`http://127.0.0.1:${boundPort}/api/workbench-v2/remote/mobile/result`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ actionId: poll2.action!.actionId, ok: true }),
      });
      expect(await secondCall).toMatchObject({ ok: true, op: "bg_act_batch" });

      // 3. Delete mobile-companion.mjs -> rescan -> role, tool, routes & LAN port are cleanly released
      rmSync(join(slotDir, "mobile-companion.mjs"));
      await reg.rescan();
      expect(chassis.getRoles().some((r) => r.id === "worker.errand")).toBe(false);
      expect(chassis.getTools().some((t) => t.name === "wb_mobile")).toBe(false);
      expect(chassis.getRoutes?.().some((r) => r.suffix === "/remote/ping")).toBe(false);
      expect(chassis.getStateContributions?.().mobileCompanion).toBeUndefined();
      await expect(fetch(`http://127.0.0.1:${boundPort}/api/workbench-v2/remote/ping`)).rejects.toThrow();
    } finally {
      await kernel.dispose();
    }
  });

  it("registers RoleToolGrants declared by DropinModule on mount and unregisters them on hot-unload", async () => {
    const ws = makeTemp();
    const slotDir = join(ws, ".workbench", "parts");
    mkdirSync(slotDir, { recursive: true });
    const dropinFile = join(slotDir, "grant-plugin.mjs");
    writeFileSync(
      dropinFile,
      `export default {
        id: "grant-plugin",
        name: "RoleToolGrant 测试插件",
        roleToolGrants: [
          { id: "demo-coord-grant", roles: ["coordinator"], allow: ["mcp__demo__*"] },
        ],
        mount(chassis) {
          chassis.registerRole({
            id: "coordinator.strict_demo",
            category: "coordinator",
            name: "Strict Demo",
            icon: "🧪",
            color: "#3b82f6",
            promptInjection: "demo",
            tools: { allow: ["wb_plan"] },
            runtime: { isolation: "none" },
            rules: [],
            qaHint: "demo",
          });
          chassis.registerTool({
            name: "mcp__demo__ping",
            description: "Demo ping",
            roles: ["coordinator"],
            parameters: {},
            async execute() { return { ok: true }; },
          });
        },
      };\n`,
      "utf8",
    );

    const kernel = await createKernel({ workspaceDir: ws, homeDir: ws, parts: [dropinPartsPart] });
    try {
      const chassis = kernel.getChassis();
      const reg = getDropinRegistry(chassis)!;
      const report = reg.list().find((r) => r.id === "grant-plugin")!;
      expect(report.provides).toContain("grant:demo-coord-grant");
      expect(chassis.getRoleToolGrants?.()).toEqual([
        { id: "demo-coord-grant", roles: ["coordinator"], allow: ["mcp__demo__*"] },
      ]);
      await expect(
        kernel.handleTool("mcp__demo__ping", {}, { role: "coordinator.strict_demo" }),
      ).resolves.toEqual({ ok: true });

      rmSync(dropinFile);
      await reg.rescan();
      expect(chassis.getRoleToolGrants?.()).toEqual([]);
    } finally {
      await kernel.dispose();
    }
  });
});
