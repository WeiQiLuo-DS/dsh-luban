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
  });
});
