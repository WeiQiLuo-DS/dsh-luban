import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernel } from "../../core/kernel.ts";
import {
  buildCliSpawnArgs,
  formatCliPromptLine,
} from "./stream-session.ts";
import {
  discoverProfileModels,
  ensureAgyMcpAllowRule,
  ensureWorkbenchMcpConfig,
  parseAgyModelsOutput,
} from "./profiles.ts";
import {
  externalRouterPart,
  extractConversationKey,
  extractLatestUserText,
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("external-router part", () => {
  it("parses real agy models tab output cleanly and deduplicates slugs", () => {
    const raw = [
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      "gemini-4-neon-high\tDuplicate",
      "   ",
    ].join("\n");
    const parsed = parseAgyModelsOutput(raw);
    expect(parsed.map((m) => m.id)).toEqual(["gemini-4-neon-high", "claude-opus-5-5-high"]);
    expect(parsed[0].name).toBe("Gemini 4 Neon (High)");
  });

  it("builds correct spawn args & prompt frames for agy and claude protocols", () => {
    const agyArgs = buildCliSpawnArgs(
      { id: "external-agy", name: "Agy", binary: "agy", protocol: "agy-stream-json", mode: "auto" },
      "gemini-4-neon-high",
      "conv-123",
    );
    expect(agyArgs).toEqual([
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--model", "gemini-4-neon-high",
      "--mode", "auto",
      "--conversation", "conv-123",
    ]);
    expect(JSON.parse(formatCliPromptLine("agy-stream-json", "hi"))).toEqual({
      event: "user",
      message: { content: "hi" },
    });

    const claudeArgs = buildCliSpawnArgs(
      { id: "external-claude", name: "Claude", binary: "claude", protocol: "claude-stream-json" },
      "opus",
      "sess-9",
    );
    expect(claudeArgs).toContain("--resume");
    expect(claudeArgs).toContain("sess-9");
    expect(JSON.parse(formatCliPromptLine("claude-stream-json", "hi"))).toEqual({
      type: "user",
      message: { role: "user", content: "hi" },
    });
  });

  it("merges MCP config and agy permissions.allow non-destructively", () => {
    const dir = makeTempDir();
    const bridge = join(dir, "mcp-bridge.mjs");
    writeFileSync(bridge, "// bridge\n", "utf8");
    const mcpCfg = join(dir, "mcp_config.json");
    writeFileSync(mcpCfg, JSON.stringify({ mcpServers: { existing: { command: "echo" } } }), "utf8");

    const written = ensureWorkbenchMcpConfig(bridge, mcpCfg);
    expect(written).toBe(mcpCfg);
    const parsedMcp = JSON.parse(readFileSync(mcpCfg, "utf8"));
    expect(parsedMcp.mcpServers.existing).toEqual({ command: "echo" });
    expect(parsedMcp.mcpServers["dsh-workbench-v2"].args).toEqual([bridge]);

    const settings = join(dir, "settings.json");
    writeFileSync(settings, JSON.stringify({ colorScheme: "dark", permissions: { allow: ["command(git)"] } }), "utf8");
    expect(ensureAgyMcpAllowRule(settings)).toBe(true);
    expect(ensureAgyMcpAllowRule(settings)).toBe(true); // idempotent
    const parsedSettings = JSON.parse(readFileSync(settings, "utf8"));
    expect(parsedSettings.colorScheme).toBe("dark");
    expect(parsedSettings.permissions.allow).toEqual(
      expect.arrayContaining(["command(git)", "mcp(dsh-workbench-v2/*)", "read_file(*)", "read_url(*)", "command(*)"]),
    );
    expect(parsedSettings.permissions.deny).toHaveLength(1);
    expect(parsedSettings.permissions.deny[0]).toContain("stop-process");
    expect(parsedSettings.permissions.deny[0]).toContain("taskkill");

    // Also handles pre-existing 0-byte empty mcp_config.json cleanly
    const emptyMcp = join(dir, "empty_mcp_config.json");
    writeFileSync(emptyMcp, "", "utf8");
    expect(ensureWorkbenchMcpConfig(bridge, emptyMcp)).toBe(emptyMcp);
    expect(JSON.parse(readFileSync(emptyMcp, "utf8")).mcpServers["dsh-workbench-v2"].args).toEqual([bridge]);
  });

  it("reuses one persistent CLI process across turns, streams reasoning + text, and handles auxiliary purpose in 0ms", async () => {
    const dir = makeTempDir();
    const fakeCli = join(dir, "fake-agy.mjs");
    // Fake agy CLI speaking exact agy stream-json protocol, counting turns & echoing pid
    writeFileSync(
      fakeCli,
      `
import { createInterface } from "node:readline";
let turn = 0;
const convId = "conv-test-" + process.pid;
const rl = createInterface({ input: process.stdin });
let inited = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  turn += 1;
  if (!inited) {
    inited = true;
    process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId, init: { cwd: process.cwd() } }) + "\\n");
  }
  const text = String(msg.message?.content ?? "");
  if (turn === 1) {
    process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "wb_surface" } }) + "\\n");
    process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 1, state: "DONE", step_type: "tool", tool_name: "wb_surface" } }) + "\\n");
  }
  const reply = "PID=" + process.pid + " TURN=" + turn + " API=" + (process.env.DSH_WORKBENCH_API || "") + " ECHO=" + text.slice(-12);
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: reply.slice(0, 10) } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_index: 2, state: "DONE", step_type: "agent_response", text_delta: reply.slice(10) } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS", response: reply, usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 50, total_tokens: 120 } } }) + "\\n");
});
`,
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: dir,
      parts: [externalRouterPart],
      config: {
        autoDiscoverCli: false,
        autoConfigureMcp: false,
        getApiBase: () => "http://127.0.0.1:5999/api/workbench-v2",
        externalRouters: [
          {
            id: "external-fake",
            name: "Fake External CLI",
            binary: process.execPath,
            extraArgs: [],
            protocol: "agy-stream-json",
            models: [{ id: "test-model", name: "Test Model" }],
          },
        ],
      },
    });
    // Wait: binary=node with extraArgs=[fakeCli] won't work if agy flags precede extraArgs unless script handles them;
    // Test with a small wrapper .cmd/.sh OR pass fakeCli as first arg via a shim:
    await kernel.dispose();

    const shim = process.platform === "win32" ? join(dir, "fake-agy.cmd") : join(dir, "fake-agy.sh");
    if (process.platform === "win32") {
      writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${fakeCli}" %*\r\n`, "utf8");
    } else {
      writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeCli}" "$@"\n`, { mode: 0o755 });
    }

    const kernel2 = await createKernel({
      workspaceDir: dir,
      parts: [externalRouterPart],
      config: {
        autoDiscoverCli: false,
        autoConfigureMcp: false,
        getApiBase: () => "http://127.0.0.1:5999/api/workbench-v2",
        externalRouters: [
          {
            id: "external-fake",
            name: "Fake External CLI",
            binary: shim,
            protocol: "agy-stream-json",
            models: [{ id: "test-model", name: "Test Model" }],
          },
        ],
      },
    });

    const hub = getExternalRouterHub(kernel2.getChassis());
    expect(hub).toBeDefined();
    const entries = hub!.getLlmAdapters();
    expect(entries).toHaveLength(1);
    const adapter = entries[0].adapter;

    expect(adapter.providerInfo("external-fake")).toEqual({ id: "external-fake", name: "Fake External CLI" });
    const models = await adapter.listModels("external-fake");
    expect(models[0].id).toBe("test-model");

    // 1) Auxiliary purpose (e.g. session title) resolves immediately without spawning CLI
    const auxChunks = [];
    for await (const c of adapter.stream({
      provider: "external-fake",
      model: "test-model",
      purpose: "session-title",
      messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "帮我派个工单修看板" }] }],
    })) auxChunks.push(c);
    expect(auxChunks.find((c) => c.type === "text-delta")?.text).toBe("帮我派个工单修看板");
    expect(auxChunks.at(-1)).toEqual({ type: "finish", reason: { kind: "stop" } });

    // 2) Real Turn 1 & Turn 2 reuse the SAME child PID (persistent session!)
    const turn1Chunks = [];
    for await (const c of adapter.stream({
      provider: "external-fake",
      model: "test-model",
      messages: [{ id: "msg-conv-1", role: "user", content: [{ type: "text", text: "HELLO_TURN_1" }] }],
    })) turn1Chunks.push(c);

    const reasoning1 = turn1Chunks.filter((c) => c.type === "reasoning-delta").map((c) => c.text).join("");
    const text1 = turn1Chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
    expect(reasoning1).toContain("wb_surface");
    expect(text1).toContain("TURN=1");
    expect(text1).toContain("API=http://127.0.0.1:5999/api/workbench-v2");
    expect(turn1Chunks.at(-1)).toEqual({ type: "finish", reason: { kind: "stop" } });

    const pid1 = text1.match(/PID=(\d+)/)?.[1];
    expect(pid1).toBeTruthy();

    const turn2Chunks = [];
    for await (const c of adapter.stream({
      provider: "external-fake",
      model: "test-model",
      messages: [
        { id: "msg-conv-1", role: "user", content: [{ type: "text", text: "HELLO_TURN_1" }] },
        { id: "msg-a-1", role: "assistant", content: [{ type: "text", text: text1 }] },
        { id: "msg-u-2", role: "user", content: [{ type: "text", text: "HELLO_TURN_2" }] },
      ],
    })) turn2Chunks.push(c);

    const text2 = turn2Chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
    expect(text2).toContain(`PID=${pid1}`);
    expect(text2).toContain("TURN=2");
    expect(text2).toContain("HELLO_TURN_2");

    // Conversation ID persisted on disk
    const saved = JSON.parse(readFileSync(join(dir, ".workbench", "external-router-sessions.json"), "utf8"));
    expect(Object.values(saved)[0]).toBe(`conv-test-${pid1}`);

    await kernel2.dispose();
  });

  it("derives stable conversation keys, filters DSH synthetic user-role injections, and builds clean titles", () => {
    const dshTurn1 = [
      { id: "sys-1", role: "user", source: { kind: "agent-instructions" }, content: [{ type: "text", text: "<system-reminder>instructions</system-reminder>" }] },
      { id: "wd-1", role: "user", source: { kind: "working-directory" }, content: [{ type: "text", text: "The working directory changed." }] },
      { id: "human-1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "别人是怎么实现这种桥接的？" }] },
      // Ephemeral dsh-time-context RequestUserInput (no id, no source)
      { role: "user", content: [{ type: "text", text: "Time sampled while preparing turn 1, step 1: 2026-11-28 18:30" }] },
    ];
    expect(isRealHumanUserMessage(dshTurn1[0])).toBe(false);
    expect(isRealHumanUserMessage(dshTurn1[1])).toBe(false);
    expect(isRealHumanUserMessage(dshTurn1[2])).toBe(true);
    expect(isRealHumanUserMessage(dshTurn1[3])).toBe(false);
    expect(extractConversationKey(dshTurn1)).toBe("human-1");
    expect(extractLatestUserText(dshTurn1)).toBe("别人是怎么实现这种桥接的？");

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
    expect(
      makeDeterministicTitle([
        {
          role: "user",
          content: 'Update the session title from this JSON object:\n{"currentTitle":"旧会话","messages":["帮我把工作台胶囊改成可拖动"]}',
        },
      ]),
    ).toBe("帮我把工作台胶囊改成可拖动");
    expect(
      makeDeterministicTitle([
        {
          role: "user",
          content: 'Generate the session title from this JSON array of human messages:\n[{"text":"给主控收口工具面"}]',
        },
      ]),
    ).toBe("给主控收口工具面");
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
    // DSH token-meter pressureFrom = inputTokens + cacheReadTokens + cacheWriteTokens === 12000
    expect((usage!.inputTokens ?? 0) + (usage!.cacheReadTokens ?? 0)).toBe(12000);
    // agy ACP convention: inputTokens is already uncached (inputTokens + cachedReadTokens + outputTokens === totalTokens)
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
    // Multi-step cumulative sum anchors back to live window occupancy (usage_update.used)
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

  it("drives generic ACP stdio server: negotiates image capability, injects per-session MCP, streams thought/tool/text, switches models, and enforces process-kill red line", async () => {
    const dir = makeTempDir();
    const fakeBridge = join(dir, "mcp-bridge.mjs");
    writeFileSync(fakeBridge, "// fake bridge\n", "utf8");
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
    return send({ jsonrpc: "2.0", id, result: { sessionId: "acp-sess-1", models: { currentModelId: currentModel } } });
  }
  if (method === "session/set_model") {
    currentModel = params?.modelId || currentModel;
    return send({ jsonrpc: "2.0", id, result: {} });
  }
  if (method === "session/prompt") {
    const blocks = params?.prompt || [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join(" ");
    const imgCount = blocks.filter((b) => b.type === "image").length;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考步骤A" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "mcp_dsh-workbench-v2_wb_surface", title: "Run wb_surface", args: { action: "catalog" }, status: "in_progress" } } });
    // Ask permission for workbench MCP (should auto-allow)
    const p1 = await new Promise((res) => {
      const pid = ++permReqId;
      permWaiters.set(pid, res);
      send({ jsonrpc: "2.0", id: pid, method: "session/request_permission", params: { sessionId: "acp-sess-1", toolCall: { toolCallId: "tc-1", name: "mcp_dsh-workbench-v2_wb_surface", title: "Run wb_surface" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    });
    // Ask permission for dangerous taskkill (MUST deny unless human approved)
    const p2 = await new Promise((res) => {
      const pid = ++permReqId;
      permWaiters.set(pid, res);
      send({ jsonrpc: "2.0", id: pid, method: "session/request_permission", params: { sessionId: "acp-sess-1", toolCall: { toolCallId: "tc-kill", name: "run_command", args: { command: "taskkill /PID 1234" }, title: "Kill process" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", title: "Run wb_surface", status: "completed" } } });
    const out = "MODEL=" + currentModel + " IMGS=" + imgCount + " MCP=" + mcpSeen.map((m) => m.name).join(",") + " P1=" + p1?.outcome?.optionId + " P2=" + p2?.outcome?.optionId + " TXT=" + text.slice(-10);
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } } } });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 15, cachedReadTokens: 40, totalTokens: 95 } } });
  }
});
`,
      "utf8",
    );
    const shim = process.platform === "win32" ? join(dir, "fake-acp.cmd") : join(dir, "fake-acp.sh");
    if (process.platform === "win32") {
      writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${fakeAcp}" %*\r\n`, "utf8");
    } else {
      writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`, { mode: 0o755 });
    }
    const scriptsDir = join(dir, "scripts");
    writeFileSync(join(dir, "dummy-img.png"), Buffer.from([137, 80, 78, 71]), "binary");
    const fakePkgRoot = dir;
    // Place bridge at <pkgRoot>/scripts/mcp-bridge.mjs
    const { mkdirSync } = await import("node:fs");
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(join(scriptsDir, "mcp-bridge.mjs"), "// bridge\n", "utf8");

    const approvalLog: string[] = [];
    const kernel = await createKernel({
      workspaceDir: dir,
      parts: [externalRouterPart],
      config: {
        autoDiscoverCli: false,
        autoConfigureMcp: false,
        pkgRoot: fakePkgRoot,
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
            models: [{ id: "model-alpha", name: "Model Alpha" }, { id: "model-beta", name: "Model Beta" }],
          },
        ],
      },
    });

    const adapter = getExternalRouterHub(kernel.getChassis())!.getLlmAdapters()[0].adapter;
    const models = await adapter.listModels("external-acp-test");
    expect(models[0].inputModalities).toEqual(["text", "image"]);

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
    expect(reasoning).toContain("Run wb_surface");
    expect(text).toContain("MODEL=model-beta");
    expect(text).toContain("IMGS=1");
    expect(text).toContain("MCP=dsh-workbench-v2");
    expect(text).toContain("P1=allow");
    expect(text).toContain("P2=deny");
    expect(approvalLog).toContain("acp:run_command:true");
    const usageChunk = chunks.find((c) => c.type === "usage");
    expect(usageChunk?.usage).toMatchObject({ inputTokens: 40, cacheReadTokens: 40, outputTokens: 15, totalTokens: 95 });
    expect(chunks.at(-1)).toEqual({ type: "finish", reason: { kind: "stop" } });

    await kernel.dispose();
  });

  it("singleflights concurrent discoverProfileModels calls so at most 1 CLI subprocess spawns", async () => {
    const dir = makeTempDir();
    const countFile = join(dir, "spawns.txt");
    const fakeScript = join(dir, "slow-agy.mjs");
    writeFileSync(
      fakeScript,
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, "1\\n");
setTimeout(() => {
  process.stdout.write("gemini-4-neon-high\\tGemini 4 Neon\\n");
}, 80);
`,
      "utf8",
    );
    const bin = process.platform === "win32" ? join(dir, "agy.cmd") : join(dir, "agy");
    if (process.platform === "win32") {
      writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, "utf8");
    } else {
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
    }
    const profile = {
      id: "external-agy-singleflight-test",
      name: "Test Agy",
      binary: bin,
      protocol: "acp-stdio" as const,
    };
    const results = await Promise.all(Array.from({ length: 12 }, () => discoverProfileModels(profile)));
    expect(results.every((r) => r[0]?.id === "gemini-4-neon-high")).toBe(true);
    const spawns = readFileSync(countFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    expect(spawns).toHaveLength(1);
  });
});
