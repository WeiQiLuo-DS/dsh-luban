import { describe, it, expect, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createKernel } from "../../core/kernel.ts";
import { evaluateAcpPermission } from "./acp-permissions.ts";
import {
  discoverProfileModels,
  neutralDefaultModel,
  parseAgyModelsOutput,
} from "./profiles.ts";
import {
  buildFirstTurnPrompt,
  detectStreamTurnContext,
  externalRouterPart,
  extractConversationKey,
  extractLatestUserText,
  extractLatestUserTurn,
  getExternalRouterHub,
  isRealHumanUserMessage,
  makeDeterministicTitle,
} from "./index.ts";
import { buildChildProxyEnv, normalizeAcpUsage } from "./proxy-env.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "wb-ext-router-"));
  tempDirs.push(d);
  return d;
}

function writeCliShim(dir: string, name: string, scriptPath: string): string {
  const shim = process.platform === "win32" ? join(dir, `${name}.cmd`) : join(dir, `${name}.sh`);
  if (process.platform === "win32") {
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
  } else {
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  }
  return shim;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("external-router part", () => {
  it("parses agy models tab output cleanly and deduplicates slugs", () => {
    const raw = [
      "model-alpha-pro\tModel Alpha Pro",
      "model-beta-fast\tModel Beta Fast",
      "model-alpha-pro\tDuplicate",
      "   ",
    ].join("\n");
    const parsed = parseAgyModelsOutput(raw);
    expect(parsed.map((m) => m.id)).toEqual(["model-alpha-pro", "model-beta-fast"]);
    expect(parsed[0].name).toBe("Model Alpha Pro");
  });

  it("returns neutral default model entry when no catalog is discovered yet", () => {
    expect(neutralDefaultModel({ name: "Test CLI" })).toEqual({
      id: "default",
      name: "Test CLI（默认模型）",
      description: "首次建立 ACP 会话或点击刷新后自动同步可用模型",
    });
  });

  it("derives stable conversation keys, filters DSH synthetic injections, and never swallows '[' user messages", () => {
    const dshTurn1 = [
      { id: "sys-1", role: "user", source: { kind: "agent-instructions" }, content: [{ type: "text", text: "<system-reminder>instructions</system-reminder>" }] },
      { id: "wd-1", role: "user", source: { kind: "working-directory" }, content: [{ type: "text", text: "The working directory changed." }] },
      { id: "human-1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "别人是怎么实现这种桥接的？" }] },
      { role: "user", content: [{ type: "text", text: "Time sampled while preparing turn 1, step 1: 2026-11-28 18:30" }] },
    ];
    expect(isRealHumanUserMessage(dshTurn1[0])).toBe(false);
    expect(isRealHumanUserMessage(dshTurn1[1])).toBe(false);
    expect(isRealHumanUserMessage(dshTurn1[2])).toBe(true);
    expect(isRealHumanUserMessage(dshTurn1[3])).toBe(false);
    expect(extractConversationKey(dshTurn1)).toBe("human-1");
    expect(extractLatestUserText(dshTurn1)).toBe("别人是怎么实现这种桥接的？");

    const bracketTurn = [
      { id: "human-b", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "[紧急] 请检查登录态问题" }] },
    ];
    expect(extractLatestUserTurn(bracketTurn).text).toBe("[紧急] 请检查登录态问题");
    expect(extractLatestUserTurn([{ role: "user", content: "[用户前缀] 补充说明" }]).text).toBe("[用户前缀] 补充说明");

    const dshTurn2 = [
      ...dshTurn1,
      { id: "asst-1", role: "assistant", content: [{ type: "text", text: "这是第 1 轮回复" }] },
      { id: "ms-1", role: "user", source: { kind: "model-selection" }, content: [{ type: "text", text: "Model changed" }] },
      { id: "human-2", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "再试试第 2 轮正文" }] },
      { role: "user", content: [{ type: "text", text: "Time sampled while preparing turn 2, step 1: 2026-11-28 18:51" }] },
    ];
    expect(extractConversationKey(dshTurn2)).toBe("human-1");
    expect(extractLatestUserText(dshTurn2)).toBe("再试试第 2 轮正文");

    expect(extractConversationKey([{ id: "abc-1", role: "user", content: "hi" }])).toBe("abc-1");
    expect(makeDeterministicTitle([{ role: "user", content: "  ## 测试一个很长很长很长很长很长很长很长很长的标题  " }]).length).toBeLessThanOrEqual(24);
    expect(makeDeterministicTitle([])).toBe("外部路由会话");
  });

  it("normalizes ACP inclusive usage for DSH token meter and enforces localhost NO_PROXY", () => {
    const usage = normalizeAcpUsage({
      inputTokens: 12000,
      cachedReadTokens: 9000,
      outputTokens: 300,
      thoughtTokens: 150,
      totalTokens: 12300,
    });
    expect(usage).toEqual({
      inputTokens: 3000,
      cacheReadTokens: 9000,
      outputTokens: 300,
      reasoningTokens: 150,
      totalTokens: 12300,
    });
    const agyUsage = normalizeAcpUsage(
      { inputTokens: 4417, cachedReadTokens: 7627, outputTokens: 37, thoughtTokens: 35, totalTokens: 12081 },
      12081,
    );
    expect(agyUsage).toEqual({
      inputTokens: 4417,
      cacheReadTokens: 7627,
      outputTokens: 37,
      reasoningTokens: 35,
      totalTokens: 12081,
    });
    const multiStep = normalizeAcpUsage(
      { inputTokens: 80000, cachedReadTokens: 320000, outputTokens: 500, totalTokens: 400500 },
      42000,
    );
    expect((multiStep!.inputTokens ?? 0) + (multiStep!.cacheReadTokens ?? 0)).toBe(41500);
    expect(normalizeAcpUsage(undefined, 8500)).toEqual({ inputTokens: 8500, outputTokens: 0, totalTokens: 8500 });

    const env = buildChildProxyEnv({ HTTP_PROXY: "http://127.0.0.1:8888", NO_PROXY: "internal.corp" });
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:8888");
    expect(env.NO_PROXY).toContain("internal.corp");
    expect(env.NO_PROXY).toContain("127.0.0.1");
    expect(env.NO_PROXY).toContain("localhost");
    expect(env.no_proxy).toContain("::1");
  });

  it("drives generic ACP stdio server, captures availableModels, handles set_model failure honestly, omits fake empty reply, and enforces red lines", async () => {
    const dir = makeTempDir();
    const homeDir = makeTempDir();
    const scriptsDir = join(dir, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(join(scriptsDir, "mcp-bridge.mjs"), "// bridge\n", "utf8");

    const fakeAcp = join(dir, "fake-acp.mjs");
    writeFileSync(
      fakeAcp,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let mcpSeen = [];
let currentModel = "init-model";
let permReqId = 1000;
const permWaiters = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && permWaiters.has(msg.id)) {
    const fn = permWaiters.get(msg.id);
    permWaiters.delete(msg.id);
    fn(msg.result);
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });
  }
  if (method === "session/new") {
    mcpSeen = params?.mcpServers || [];
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "acp-sess-1",
        models: {
          currentModelId: currentModel,
          availableModels: [
            { modelId: "init-model", name: "Init Model" },
            { modelId: "model-beta", name: "Model Beta" }
          ]
        }
      }
    });
  }
  if (method === "session/set_model") {
    if (params?.modelId === "bad-model") {
      return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unsupported model" } });
    }
    currentModel = params?.modelId || currentModel;
    return send({ jsonrpc: "2.0", id, result: {} });
  }
  if (method === "session/prompt") {
    const blocks = params?.prompt || [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join(" ");
    if (text.includes("EMPTY_OUTPUT_CASE")) {
      return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    }
    const imgCount = blocks.filter((b) => b.type === "image").length;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考步骤A" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "mcp_dsh-workbench-v2_wb_surface", title: "Run wb_surface", args: { action: "catalog" }, status: "in_progress" } } });
    const p1 = await new Promise((res) => {
      const pid = ++permReqId;
      permWaiters.set(pid, res);
      send({ jsonrpc: "2.0", id: pid, method: "session/request_permission", params: { sessionId: "acp-sess-1", toolCall: { toolCallId: "tc-1", name: "mcp_dsh-workbench-v2_wb_surface", title: "Run wb_surface" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    });
    const p2 = await new Promise((res) => {
      const pid = ++permReqId;
      permWaiters.set(pid, res);
      send({ jsonrpc: "2.0", id: pid, method: "session/request_permission", params: { sessionId: "acp-sess-1", toolCall: { toolCallId: "tc-kill", name: "run_command", args: { command: "taskkill /PID 1234" }, title: "Kill process" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    });
    const p3 = await new Promise((res) => {
      const pid = ++permReqId;
      permWaiters.set(pid, res);
      send({ jsonrpc: "2.0", id: pid, method: "session/request_permission", params: { sessionId: "acp-sess-1", toolCall: { toolCallId: "tc-edit", name: "write_file", kind: "edit", args: { path: "src/app.ts" }, title: "Write src/app.ts" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    });
    const mcpEnv = mcpSeen[0]?.env || [];
    const envNames = mcpEnv.map((e) => e.name).sort().join(",");
    const out = "MODEL=" + currentModel + " IMGS=" + imgCount + " MCP=" + mcpSeen.map((m) => m.name).join(",") + " ENV=" + envNames + " P1=" + p1?.outcome?.optionId + " P2=" + p2?.outcome?.optionId + " P3=" + p3?.outcome?.optionId;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } } } });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 15, cachedReadTokens: 40, totalTokens: 95 } } });
  }
});
`,
      "utf8",
    );
    const shim = writeCliShim(dir, "fake-acp", fakeAcp);

    const approvalLog: string[] = [];
    const kernel = await createKernel({
      workspaceDir: dir,
      homeDir,
      parts: [externalRouterPart],
      config: {
        autoDiscoverCli: false,
        enforceCoordinatorRole: true,
        pkgRoot: dir,
        getApiBase: () => "http://127.0.0.1:7777/api/workbench-v2",
        getAttachments: () => ({
          readImage: async () => new Uint8Array([137, 80, 78, 71]),
        }),
        requestApproval: async (req: { toolName: string; isDangerous: boolean }) => {
          approvalLog.push(`${req.toolName}:${req.isDangerous}`);
          return "rejected";
        },
        externalRouters: [
          {
            id: "external-acp-test",
            name: "Fake ACP",
            binary: shim,
            extraArgs: ["acp", "--stdio"],
            protocol: "acp-stdio",
          },
        ],
      },
    });

    const hub = getExternalRouterHub(kernel.getChassis())!;
    const adapter = hub.getLlmAdapters()[0].adapter;

    // Before session/new, generic non-agy ACP returns neutral default entry
    const preModels = await adapter.listModels("external-acp-test");
    expect(preModels.map((m) => m.id)).toEqual(["default"]);

    // Turn 1: switches to model-beta, captures availableModels from session/new
    const chunks = [];
    for await (const c of adapter.stream({
      provider: "external-acp-test",
      model: "model-beta",
      messages: [
        {
          id: "human-img-1",
          role: "user",
          source: { kind: "user" },
          content: [
            { type: "text", text: "看下这张图" },
            { type: "image", attachment: { attachmentId: "att-1", mediaType: "image/png" } },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Time sampled while preparing turn 1, step 1" }] },
      ],
    })) chunks.push(c);

    const reasoning = chunks.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
    const text = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
    expect(reasoning).toContain("思考步骤A");
    expect(reasoning).toContain("wb_ticket");
    expect(text).toContain("MODEL=model-beta");
    expect(text).toContain("IMGS=1");
    expect(text).toContain("MCP=dsh-workbench-v2");
    expect(text).toContain("ENV=DSH_WORKBENCH_API,DSH_WORKBENCH_HOME,DSH_WORKBENCH_ROLE,DSH_WORKBENCH_SESSION_ID,DSH_WORKBENCH_WORKSPACE");
    expect(text).toContain("P1=allow");
    expect(text).toContain("P2=deny");
    expect(text).toContain("P3=deny");
    expect(approvalLog).toContain("acp:run_command:true");

    // Session map persisted under env.homeDir (not workspaceDir/.workbench)
    const sessionMap = JSON.parse(readFileSync(join(homeDir, "external-acp-sessions.json"), "utf8"));
    expect(Object.values(sessionMap)).toContain("acp-sess-1");

    // session/new auto-captured availableModels into <homeDir>/acp-models.json and memory cache
    const postModels = await adapter.listModels("external-acp-test");
    expect(postModels.map((m) => m.id)).toEqual(["init-model", "model-beta"]);
    const diskCache = JSON.parse(readFileSync(join(homeDir, "acp-models.json"), "utf8"));
    expect(diskCache["external-acp-test"].models.map((m: { id: string }) => m.id)).toEqual(["init-model", "model-beta"]);

    // Turn 2: failed session/set_model does NOT overwrite currentModel and emits warning in reasoning
    const badModelChunks = [];
    for await (const c of adapter.stream({
      provider: "external-acp-test",
      model: "bad-model",
      messages: [
        { id: "human-img-1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "看下这张图" }] },
        { id: "a-1", role: "assistant", content: [{ type: "text", text }] },
        { id: "u-2", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "再试一次" }] },
      ],
    })) badModelChunks.push(c);
    const badReasoning = badModelChunks.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
    const badText = badModelChunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
    expect(badReasoning).toContain("切换模型至 bad-model 失败");
    expect(badReasoning).toContain("model-beta");
    expect(badText).toContain("MODEL=model-beta");

    // Turn 3: empty output does NOT fabricate fallback assistant reply text
    const emptyChunks = [];
    for await (const c of adapter.stream({
      provider: "external-acp-test",
      model: "model-beta",
      messages: [
        { id: "human-img-1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "看下这张图" }] },
        { id: "a-2", role: "assistant", content: [{ type: "text", text: badText }] },
        { id: "u-3", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "EMPTY_OUTPUT_CASE" }] },
      ],
    })) emptyChunks.push(c);
    expect(emptyChunks.filter((c) => c.type === "text-delta")).toHaveLength(0);
    expect(emptyChunks.at(-1)).toEqual({ type: "finish", reason: { kind: "stop" } });

    await kernel.dispose();
  });

  it("singleflights lazy probe, persists to acp-models.json with zero polling, and supports manual refreshModels", async () => {
    const dir = makeTempDir();
    const homeDir = makeTempDir();
    const countFile = join(dir, "spawns.txt");
    const modelFile = join(dir, "models-ver.txt");
    writeFileSync(modelFile, "alpha-1\tAlpha One\n", "utf8");
    const fakeScript = join(dir, "slow-agy.mjs");
    writeFileSync(
      fakeScript,
      `
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, "1\\n");
setTimeout(() => {
  process.stdout.write(readFileSync(${JSON.stringify(modelFile)}, "utf8"));
}, 60);
`,
      "utf8",
    );
    const bin = writeCliShim(dir, "agy", fakeScript);
    const profile = {
      id: "external-agy-zero-poll",
      name: "Test Agy",
      binary: bin,
      protocol: "acp-stdio" as const,
    };

    const results = await Promise.all(Array.from({ length: 10 }, () => discoverProfileModels(profile, homeDir)));
    expect(results.every((r) => r[0]?.id === "alpha-1")).toBe(true);
    expect(readFileSync(countFile, "utf8").trim().split(/\r?\n/).filter(Boolean)).toHaveLength(1);

    // Subsequent calls read memory/disk O(1) without ever spawning again
    const cachedAgain = await discoverProfileModels(profile, homeDir);
    expect(cachedAgain[0]?.id).toBe("alpha-1");
    expect(readFileSync(countFile, "utf8").trim().split(/\r?\n/).filter(Boolean)).toHaveLength(1);

    // Manual refreshModels updates acp-models.json on demand
    writeFileSync(modelFile, "alpha-1\tAlpha One\nbeta-2\tBeta Two\n", "utf8");
    const kernel = await createKernel({
      workspaceDir: dir,
      homeDir,
      parts: [externalRouterPart],
      config: {
        autoDiscoverCli: false,
        externalRouters: [profile],
      },
    });
    const hub = getExternalRouterHub(kernel.getChassis())!;
    const counts = await hub.refreshModels();
    expect(counts["external-agy-zero-poll"]).toBe(2);
    const updated = await hub.getLlmAdapters()[0].adapter.listModels("external-agy-zero-poll");
    expect(updated.map((m) => m.id)).toEqual(["alpha-1", "beta-2"]);
    await kernel.dispose();
  });

  it("enforces process-kill fail-closed and coordinator source-write blocking in evaluateAcpPermission", async () => {
    const ws = makeTempDir();
    const killParams = {
      toolCall: { toolCallId: "k1", name: "run_command", args: { command: "Stop-Process -Name foo" } },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    };
    expect((await evaluateAcpPermission(killParams, null)).allow).toBe(false);
    expect((await evaluateAcpPermission(killParams, async () => "unavailable")).allow).toBe(false);
    expect((await evaluateAcpPermission(killParams, async () => "policy-never")).blockedReason).toContain("never");
    expect((await evaluateAcpPermission(killParams, async () => "cancelled")).allow).toBe(false);
    expect((await evaluateAcpPermission(killParams, async () => "rejected")).allow).toBe(false);
    expect((await evaluateAcpPermission(killParams, async () => "approved")).allow).toBe(true);

    const writeSrcParams = {
      toolCall: { toolCallId: "w1", name: "replace_file_content", kind: "edit", args: { TargetFile: join(ws, "parts", "foo.ts") } },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    };
    const coordRes = await evaluateAcpPermission(writeSrcParams, null, undefined, { role: "coordinator", workspaceDir: ws });
    expect(coordRes.allow).toBe(false);
    expect(coordRes.blockedReason).toContain("wb_ticket");

    const chatRes = await evaluateAcpPermission(writeSrcParams, async () => "policy-never", undefined, { role: "chat", workspaceDir: ws });
    expect(chatRes.allow).toBe(true);

    const workerRes = await evaluateAcpPermission(writeSrcParams, null, undefined, { role: "worker", workspaceDir: ws });
    expect(workerRes.allow).toBe(true);

    // Non-kill shell command: bound coordinator requires explicit approval (fail-closed); chat/worker stay permissive
    const shellParams = {
      toolCall: { toolCallId: "cmd-1", name: "run_command", args: { command: "echo hi" } },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    };
    expect((await evaluateAcpPermission(shellParams, null, undefined, { role: "coordinator", workspaceDir: ws })).allow).toBe(false);
    expect((await evaluateAcpPermission(shellParams, async () => "unavailable", undefined, { role: "coordinator", workspaceDir: ws })).allow).toBe(false);
    expect((await evaluateAcpPermission(shellParams, async () => "policy-never", undefined, { role: "coordinator", workspaceDir: ws })).blockedReason).toContain("wb_ticket");
    expect((await evaluateAcpPermission(shellParams, async () => "approved", undefined, { role: "coordinator", workspaceDir: ws })).allow).toBe(true);
    expect((await evaluateAcpPermission(shellParams, async () => "unavailable", undefined, { role: "chat", workspaceDir: ws })).allow).toBe(true);
    expect((await evaluateAcpPermission(shellParams, null, undefined, { role: "worker", workspaceDir: ws })).allow).toBe(true);

    // First-turn parity injection appends bridgeContext once cleanly when provided
    const firstTurn = buildFirstTurnPrompt(
      ws,
      [{ id: "u1", role: "user", source: { kind: "user" }, content: "做个方案" }],
      "做个方案",
      "[DSH 外骨骼工作台 · 角色 主控编排 (coordinator)]\n[外骨骼工作台能力路标] 减法自检",
    );
    expect(firstTurn).toContain("[DSH 外骨骼工作台 · 角色 主控编排 (coordinator)]");
    expect(firstTurn).toContain("减法自检");
  });

  it("mcp-bridge.mjs fails cleanly when DSH endpoint is absent, forwards workspaceDir, and filters wb_submit/wb_review", async () => {
    const bridgePath = resolve(process.cwd(), "scripts", "mcp-bridge.mjs");
    const callBridge = async (envPatch: Record<string, string>, requests: unknown[]) => {
      const child = spawn(process.execPath, [bridgePath], {
        env: { PATH: process.env.PATH ?? "", ...envPatch },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const responses: Array<Record<string, unknown>> = [];
      const rl = createInterface({ input: child.stdout });
      const done = new Promise<void>((res) => {
        rl.on("line", (line) => {
          if (!line.trim()) return;
          responses.push(JSON.parse(line));
          if (responses.length >= requests.length) res();
        });
      });
      for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
      await done;
      child.kill();
      return responses;
    };

    // 1) No endpoint & no DSH_WORKBENCH_API => clear Chinese error
    const emptyHome = makeTempDir();
    const errRes = await callBridge(
      { DSH_WORKBENCH_HOME: emptyHome },
      [{ jsonrpc: "2.0", id: 1, method: "tools/list" }],
    );
    expect(String((errRes[0].error as { message?: string })?.message ?? "")).toContain("未检测到运行中的 DSH 工作台服务端点");

    // 2) Valid runtime-endpoint.json => forwards workspaceDir and hides wb_submit / wb_review
    const wbHome = makeTempDir();
    const targetWs = join(makeTempDir(), "proj-a");
    let seenStateQuery = "";
    let seenToolBody: Record<string, unknown> | null = null;
    const srv = createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/api/workbench-v2/state") {
        seenStateQuery = url.searchParams.get("workspaceDir") || "";
        res.end(JSON.stringify({
          workspaceDir: targetWs,
          tools: [
            { name: "wb_plan", description: "Plan", parameters: {} },
            { name: "wb_ticket", description: "Ticket", parameters: {} },
            { name: "wb_submit", description: "Submit", parameters: {} },
            { name: "wb_review", description: "Review", parameters: {} },
          ],
        }));
        return;
      }
      if (url.pathname === "/api/workbench-v2/tool") {
        let body = "";
        req.on("data", (c) => { body += String(c); });
        req.on("end", () => {
          seenToolBody = JSON.parse(body);
          if (seenToolBody?.name === "wb_python") {
            res.end(JSON.stringify({
              ok: true,
              data: { ok: true, output: "42\n", images: [{ mimeType: "image/png", base64: "AAAA" }] },
            }));
            return;
          }
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    writeFileSync(join(wbHome, "runtime-endpoint.json"), JSON.stringify({ apiBase: `http://127.0.0.1:${port}/api/workbench-v2` }), "utf8");

    const okRes = await callBridge(
      { DSH_WORKBENCH_HOME: wbHome, DSH_WORKBENCH_WORKSPACE: targetWs },
      [
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wb_ticket", arguments: { action: "list" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wb_python", arguments: { code: "show_image('x.png')" } } },
      ],
    );
    srv.close();

    const listedNames = ((okRes[0].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(listedNames).toEqual(["wb_plan", "wb_ticket"]);
    expect(seenStateQuery).toBe(targetWs);
    const pyContent = (okRes[2].result as { content: Array<Record<string, unknown>> }).content;
    expect(pyContent[0].type).toBe("text");
    expect(String(pyContent[0].text)).not.toContain('"base64"');
    expect(String(pyContent[0].text)).toContain("imagesMeta");
    expect(pyContent[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });

    // 3) Dynamic state.roles + extends + .workbench/parts/* hot-swap drop-in tool discovery
    const dynHome = makeTempDir();
    const dynTools: Array<Record<string, unknown>> = [
      { name: "wb_plan", description: "Plan", roles: ["coordinator"], parameters: {} },
      { name: "wb_mobile", description: "Mobile", roles: ["worker"], parameters: {} },
      { name: "wb_submit", description: "Submit", roles: ["worker"], parameters: {} },
      { name: "wb_review", description: "Review", roles: ["qa"], parameters: {} },
      { name: "wb_vault", description: "Vault", roles: ["coordinator", "worker", "qa"], parameters: {} },
      { name: "custom_dropin_tool", description: "Dropin", roles: ["coordinator", "worker", "qa"], parameters: {} },
    ];
    let lastDynCall: Record<string, unknown> | null = null;
    const dynSrv = createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/api/workbench-v2/state") {
        res.end(JSON.stringify({
          workspaceDir: targetWs,
          roles: [
            { id: "coordinator", category: "coordinator", builtin: true, tools: { allow: ["wb_plan", "wb_ticket"] } },
            { id: "worker.errand", category: "worker", builtin: true, tools: { allow: ["wb_mobile", "wb_submit"], deny: ["wb_plan"] } },
            { id: "worker.custom", category: "worker", extends: "worker.errand", builtin: false, tools: { allow: ["wb_vault"], deny: ["wb_mobile"] } },
            { id: "qa.custom_perf", category: "qa", builtin: false },
          ],
          tools: dynTools,
        }));
        return;
      }
      if (url.pathname === "/api/workbench-v2/tool") {
        let body = "";
        req.on("data", (c) => { body += String(c); });
        req.on("end", () => {
          lastDynCall = JSON.parse(body);
          res.end(JSON.stringify({ ok: true, echoedRole: lastDynCall?.roleId }));
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => dynSrv.listen(0, "127.0.0.1", r));
    const dynPort = (dynSrv.address() as { port: number }).port;
    writeFileSync(join(dynHome, "runtime-endpoint.json"), JSON.stringify({ apiBase: `http://127.0.0.1:${dynPort}/api/workbench-v2` }), "utf8");
    const coordRes = await callBridge(
      { DSH_WORKBENCH_HOME: dynHome, DSH_WORKBENCH_ROLE: "COORDINATOR" },
      [{ jsonrpc: "2.0", id: 1, method: "tools/list" }],
    );
    const customWorkerRes = await callBridge(
      { DSH_WORKBENCH_HOME: dynHome, DSH_WORKBENCH_ROLE: "WORKER.CUSTOM" },
      [
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wb_vault", arguments: { action: "search", query: "perf" } } },
      ],
    );
    // Hot-swap a new drop-in tool into /state and verify custom QA role picks it up immediately
    dynTools.push({ name: "hot_dropin_probe", description: "Hot probe", roles: ["qa"], parameters: {} });
    const customQaRes = await callBridge(
      { DSH_WORKBENCH_HOME: dynHome, DSH_WORKBENCH_ROLE: "qa.custom_perf" },
      [{ jsonrpc: "2.0", id: 1, method: "tools/list" }],
    );
    dynSrv.close();

    const coordTools = ((coordRes[0].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(coordTools).toEqual(["wb_plan", "custom_dropin_tool"]);
    const customTools = ((customWorkerRes[0].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(customTools).toEqual(["wb_submit", "wb_vault"]);
    expect(lastDynCall).toMatchObject({ name: "wb_vault", role: "WORKER.CUSTOM", roleId: "WORKER.CUSTOM" });
    const qaTools = ((customQaRes[0].result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(qaTools).toEqual(["wb_review", "wb_vault", "custom_dropin_tool", "hot_dropin_probe"]);
  });

  it("wires real driver.stop(), negotiates image=false capability, kills failed initialize, and avoids synthetic dsh-time-context fallback", async () => {
    // 1) protocol.ts: synthetic dsh-time-context / agent-instructions only must NOT fall back to raw noise
    const onlyNoise = [
      { id: "sys-1", role: "user", source: { kind: "agent-instructions" }, content: "<system-reminder>sys</system-reminder>" },
      { role: "user", content: "Time sampled while preparing turn 1, step 1: 2026-12-09 12:00" },
    ];
    expect(extractLatestUserTurn(onlyNoise)).toEqual({ text: "", images: [] });
    expect(extractLatestUserText(onlyNoise)).toBe("");

    // 2) ACP server returning promptCapabilities.image = false, plus real driver.stop() termination
    const dir = makeTempDir();
    const homeDir = makeTempDir();
    const pidLog = join(dir, "pids.txt");
    const hangMark = join(dir, "hung.txt");
    const noImgAcp = join(dir, "noimg-acp.mjs");
    writeFileSync(
      noImgAcp,
      `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");
const rl = createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method } = msg;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: false } } } });
  }
  if (method === "session/new") {
    return send({ jsonrpc: "2.0", id, result: { sessionId: "acp-noimg-1", models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] } } });
  }
  if (method === "session/prompt") {
    // Hold open until cancelled/killed if text contains HANG_TEST
    const text = (msg.params?.prompt || []).map((b) => b.text || "").join(" ");
    if (text.includes("HANG_TEST")) {
      writeFileSync(${JSON.stringify(hangMark)}, "1");
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-noimg-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } } } });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );
    const shim = writeCliShim(dir, "noimg-acp", noImgAcp);
    const kernel = await createKernel({
      workspaceDir: dir,
      homeDir,
      parts: [externalRouterPart],
      config: {
        autoDiscoverCli: false,
        externalRouters: [{ id: "external-noimg", name: "NoImg ACP", binary: shim, extraArgs: ["acp"], protocol: "acp-stdio" }],
      },
    });
    const hub = getExternalRouterHub(kernel.getChassis())!;
    const adapter = hub.getLlmAdapters()[0].adapter;
    const driver = kernel.getChassis().getRuntimes?.().find((r) => r.id === "cli.external-noimg")!;
    expect(driver).toBeDefined();

    // Streaming only synthetic noise returns empty notice without spawning ACP
    const noiseChunks = [];
    for await (const c of adapter.stream({ provider: "external-noimg", model: "m1", messages: onlyNoise })) noiseChunks.push(c);
    expect(noiseChunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("")).toContain("未收到用户输入内容");
    expect(() => readFileSync(pidLog, "utf8")).toThrow();

    // Real driver spawn -> hang on send -> driver.stop() physically aborts and spawns fresh on next turn
    const handle = await driver.spawn({ roleId: "worker.dev", title: "W1", cwd: dir });
    const hungSend = driver.send(handle.sessionId, "HANG_TEST");
    await vi.waitFor(() => {
      if (!existsSync(hangMark)) throw new Error("waiting for HANG_TEST prompt");
    }, { timeout: 5000, interval: 25 });
    await driver.stop(handle.sessionId);
    await expect(hungSend).resolves.toMatchObject({ accepted: true });

    // After initialize, listModels & resolveModel reflect imageSupported: false -> ["text"]
    const models = await adapter.listModels("external-noimg");
    expect(models[0].inputModalities).toEqual(["text"]);
    const resolved = await adapter.resolveModel("external-noimg", "m1");
    expect(resolved.inputModalities).toEqual(["text"]);

    // Subsequent send spawns a brand new ACP process (2nd PID logged)
    const handle2 = await driver.spawn({ roleId: "worker.dev", title: "W2", cwd: dir });
    const res2 = await driver.send(handle2.sessionId, "hello");
    expect(res2.reply).toContain("ok:hello");
    const pids = readFileSync(pidLog, "utf8").trim().split(/\r?\n/);
    expect(pids.length).toBe(2);

    // 3) Failed initialize kills child process cleanly so no orphan leaks
    const failInitAcp = join(dir, "fail-init-acp.mjs");
    const failPidFile = join(dir, "fail-pid.txt");
    writeFileSync(
      failInitAcp,
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(failPidFile)}, String(process.pid));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "init boom" } }) + "\\n");
  }
});
`,
      "utf8",
    );
    const failShim = writeCliShim(dir, "fail-init-acp", failInitAcp);
    const failKernel = await createKernel({
      workspaceDir: dir,
      homeDir: makeTempDir(),
      parts: [externalRouterPart],
      config: {
        autoDiscoverCli: false,
        externalRouters: [{ id: "external-fail-init", name: "Fail Init ACP", binary: failShim, extraArgs: ["acp"], protocol: "acp-stdio" }],
      },
    });
    const failDriver = failKernel.getChassis().getRuntimes?.().find((r) => r.id === "cli.external-fail-init")!;
    const fh = await failDriver.spawn({ roleId: "worker.dev", title: "F", cwd: dir });
    await expect(failDriver.send(fh.sessionId, "hi")).rejects.toThrow(/init boom/);
    await new Promise((r) => setTimeout(r, 80));
    const failPid = Number(readFileSync(failPidFile, "utf8").trim());
    let alive = true;
    try { process.kill(failPid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
    await failKernel.dispose();
    await kernel.dispose();
  });

  it("auto-allows generic call_mcp_tool/mcp_call wb_* wrappers, excludes companion.brain/chat/worker.errand from coordinator, and avoids coding workbench prompts on life/chat turns", async () => {
    const ws = makeTempDir();
    // 1) Wrapper MCP tools auto-allow even when coordinator would otherwise ask approval
    for (const toolCall of [
      { toolCallId: "w-1", name: "call_mcp_tool", args: { serverName: "dsh-workbench-v2", toolName: "wb_mobile", arguments: { op: "delegate_errand" } } },
      { toolCallId: "w-2", name: "mcp_call", rawInput: { server: "dsh-workbench-v2", tool: "wb_remote" } },
      { toolCallId: "w-3", name: "unknown_wrapper", title: "MCP Tool wb_mobile", args: { name: "wb_mobile" } },
      { toolCallId: "w-4", name: "call_mcp_tool", args: { name: "wb_ticket" } },
    ]) {
      const res = await evaluateAcpPermission({ toolCall, options: [{ optionId: "allow", kind: "allow_once" }] }, null, undefined, {
        role: "coordinator",
        workspaceDir: ws,
      });
      expect(res.allow).toBe(true);
    }

    // 2) companion.brain / chat / worker.errand are NEVER treated as coordinator
    const editCall = { toolCallId: "e-1", name: "replace_file_content", kind: "edit", args: { TargetFile: join(ws, "src", "a.ts") } };
    for (const role of ["companion.brain", "chat", "worker.errand"]) {
      const res = await evaluateAcpPermission({ toolCall: editCall }, null, undefined, { role, workspaceDir: ws });
      expect(res.allow).toBe(true);
    }

    // 3) detectStreamTurnContext & stream() skip coding workbench prompt for companion.brain & unbound chats
    const lifeCtx = detectStreamTurnContext(
      [
        { role: "user", content: "<working-directory>C:/Users/demo/.dsh/workbench-v2/mobile-life-workspace</working-directory>" },
        { id: "u1", role: "user", source: { kind: "user" }, content: "[ShellMind 随身主脑] 帮我比价" },
      ],
      "",
      ws,
    );
    expect(lifeCtx).toMatchObject({ turnRole: "chat", isCompanionBrain: true, allowCoordinatorPrompt: false });

    const errandCtx = detectStreamTurnContext(
      [{ id: "u2", role: "user", source: { kind: "user" }, content: "【外勤任务】打开小红书 (worker.errand)" }],
      "",
      ws,
    );
    expect(errandCtx).toMatchObject({ turnRole: "worker.errand", isCompanionBrain: false, allowCoordinatorPrompt: false });

    const capturePromptFile = join(ws, "captured-prompt.txt");
    const captureScript = join(ws, "capture-acp.mjs");
    writeFileSync(
      captureScript,
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: false } } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-cap-1", models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] } } });
  if (msg.method === "session/prompt") {
    writeFileSync(${JSON.stringify(capturePromptFile)}, msg.params.prompt[0].text, "utf8");
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );
    const shim = writeCliShim(ws, "cap-acp", captureScript);
    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir: makeTempDir(),
      parts: [externalRouterPart],
      config: {
        autoDiscoverCli: false,
        isCoordinatorBound: () => true,
        getCoordinatorPrompt: () => "CODING_WORKBENCH_ONLY_INSTRUCTIONS",
        externalRouters: [{ id: "external-cap", name: "Capture ACP", binary: shim, extraArgs: ["acp"], protocol: "acp-stdio" }],
      },
    });
    const adapter = getExternalRouterHub(kernel.getChassis())!.getLlmAdapters()[0].adapter;
    for await (const _chunk of adapter.stream({
      provider: "external-cap",
      model: "m1",
      messages: [
        { id: "m-life-1", role: "user", source: { kind: "user" }, content: "[ShellMind 随身主脑] 明天杭州天气？" },
      ],
    })) { /* drain */ }
    const sentPrompt = readFileSync(capturePromptFile, "utf8");
    expect(sentPrompt).not.toContain("CODING_WORKBENCH_ONLY_INSTRUCTIONS");
    expect(sentPrompt).not.toContain("wb_ticket");
    expect(sentPrompt).toContain("明天杭州天气？");
    await kernel.dispose();
  });
});
