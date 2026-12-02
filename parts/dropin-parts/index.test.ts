import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
