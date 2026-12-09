import { join } from "node:path";
import { readSessionMap, writeSessionMap, type ApprovalHandler } from "./acp-permissions.ts";
import {
  attachAcpStdoutReader, buildAcpMcpServers, killAcpEntry, sendAcpRpc, spawnAcpProcess, writeAcpJson,
  type AcpSessionEntry,
} from "./acp-proc.ts";
import { updateCachedCapabilities, updateCachedModels, type CliRouterProfile } from "./profiles.ts";
import { normalizeAcpUsage } from "./proxy-env.ts";
import { formatAcpToolCall, formatAcpToolUpdate, type AcpPromptBlock, type DshStreamChunk } from "./protocol.ts";

export type { ApprovalHandler };

const IDLE_TTL_MS = 15 * 60_000;

/**
 * Zero-dependency generic ACP (Agent Client Protocol) JSON-RPC 2.0 over stdio client pool.
 * Supports `agy acp`, `gemini --acp`, `claude-agent-acp`, `codex-acp`, `opencode acp`, etc.
 */
export class AcpSessionPool {
  private readonly sessions = new Map<string, AcpSessionEntry>();
  private readonly inflightInit = new Map<string, Promise<AcpSessionEntry>>();
  private readonly savedIds: Record<string, string>;
  private readonly storePath: string;
  private readonly reaper: ReturnType<typeof setInterval>;

  constructor(
    private readonly getWorkspaceDir: () => string,
    private readonly getApiBase: () => string | null,
    private readonly bridgeScriptPath: string,
    private readonly requestApproval: ApprovalHandler | null,
    private readonly homeDir: string,
    signal?: AbortSignal,
  ) {
    this.storePath = join(this.homeDir, "external-acp-sessions.json");
    this.savedIds = readSessionMap(this.storePath);
    this.reaper = setInterval(() => this.reapIdle(), 60_000);
    this.reaper.unref?.();
    signal?.addEventListener("abort", () => this.dispose(), { once: true });
  }

  hasWarmSession(key: string): boolean {
    const entry = this.sessions.get(key);
    return Boolean(entry && !entry.closed && entry.acpSessionId);
  }

  closeSession(key: string): void {
    const entry = this.sessions.get(key);
    if (!entry) return;
    this.sessions.delete(key);
    killAcpEntry(entry);
  }

  async stopSession(key: string): Promise<void> {
    const entry = this.sessions.get(key);
    if (!entry) return;
    this.sessions.delete(key);
    if (entry.acpSessionId && !entry.closed) {
      writeAcpJson(entry, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: entry.acpSessionId } });
    }
    killAcpEntry(entry, "ACP session stopped");
  }

  private async ensureSession(key: string, profile: CliRouterProfile, role = "coordinator", cwdOverride?: string): Promise<AcpSessionEntry> {
    const cwd = cwdOverride || this.getWorkspaceDir();
    const existing = this.sessions.get(key);
    if (existing && !existing.closed && existing.acpSessionId) {
      if (existing.cwd === cwd) {
        existing.lastUsedAt = Date.now();
        existing.role = role;
        return existing;
      }
      this.closeSession(key);
    }

    const inflight = this.inflightInit.get(key);
    if (inflight) return inflight;

    const initTask = (async () => {
      const apiBase = this.getApiBase();
      const proc = spawnAcpProcess(profile, cwd, this.homeDir, apiBase, role, key);
      const entry: AcpSessionEntry = {
        key, proc, nextId: 0, pending: new Map(), acpSessionId: null, currentModel: null,
        role, cwd, imageSupported: true, lastUsedAt: Date.now(), stderrTail: "", closed: false,
        busy: Promise.resolve(), onUpdate: null,
      };
      attachAcpStdoutReader(entry, this.requestApproval);
      this.sessions.set(key, entry);

      try {
        const init = (await sendAcpRpc(entry, "initialize", {
          protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "dsh-workbench-v2", version: "0.3.0" },
        })) as Record<string, unknown> | undefined;
        if (entry.closed || this.sessions.get(key) !== entry) throw new Error("ACP session stopped during initialize");
        const agentCaps = init?.agentCapabilities as Record<string, unknown> | undefined;
        const promptCaps = agentCaps?.promptCapabilities as Record<string, unknown> | undefined;
        if (promptCaps !== undefined) {
          entry.imageSupported = promptCaps.image === true;
          profile.imageSupported = entry.imageSupported;
          updateCachedCapabilities(this.homeDir, profile.id, profile.binary, entry.imageSupported);
        }

        const mcpServers = buildAcpMcpServers(profile, this.bridgeScriptPath, this.homeDir, cwd, apiBase, role, key);
        const savedId = this.savedIds[key];
        let created: Record<string, unknown> | undefined;
        if (savedId) {
          try {
            created = (await sendAcpRpc(entry, "session/load", { sessionId: savedId, cwd, mcpServers })) as Record<string, unknown>;
            entry.acpSessionId = savedId;
          } catch { created = undefined; }
        }
        if (!entry.acpSessionId) {
          created = (await sendAcpRpc(entry, "session/new", { cwd, mcpServers })) as Record<string, unknown>;
          const sid = typeof created?.sessionId === "string" ? created.sessionId : "";
          if (!sid) throw new Error("ACP session/new returned no sessionId");
          entry.acpSessionId = sid;
          this.savedIds[key] = sid;
          writeSessionMap(this.storePath, this.savedIds);
        }
        if (entry.closed || this.sessions.get(key) !== entry) throw new Error("ACP session stopped during handshake");
        const modelsInfo = created?.models as { currentModelId?: string; availableModels?: unknown[] } | undefined;
        entry.currentModel = modelsInfo?.currentModelId ?? null;
        if (Array.isArray(modelsInfo?.availableModels) && modelsInfo.availableModels.length > 0) {
          updateCachedModels(this.homeDir, profile.id, profile.binary, modelsInfo.availableModels, entry.imageSupported);
        }
        return entry;
      } catch (err) {
        if (this.sessions.get(key) === entry) this.sessions.delete(key);
        killAcpEntry(entry, err instanceof Error ? err.message : String(err));
        throw err;
      }
    })();

    this.inflightInit.set(key, initTask);
    try { return await initTask; } finally { this.inflightInit.delete(key); }
  }

  private async syncSessionModel(entry: AcpSessionEntry, model: string): Promise<string | null> {
    if (!model || model === "default" || !entry.acpSessionId || entry.currentModel === model) return null;
    try {
      await sendAcpRpc(entry, "session/set_model", { sessionId: entry.acpSessionId, modelId: model });
      entry.currentModel = model;
      return null;
    } catch (err) {
      return `\n⚠ 切换模型至 ${model} 失败（保留当前模型 ${entry.currentModel ?? "默认"}）：${err instanceof Error ? err.message : String(err)}\n`;
    }
  }

  async *sendTurn(
    key: string,
    profile: CliRouterProfile,
    model: string,
    promptBlocks: AcpPromptBlock[],
    signal?: AbortSignal,
    role = "coordinator",
    cwdOverride?: string,
  ): AsyncGenerator<DshStreamChunk> {
    const entry = await this.ensureSession(key, profile, role, cwdOverride);
    let release!: () => void;
    const prev = entry.busy;
    entry.busy = new Promise<void>((res) => { release = res; });
    await prev;

    const queue: Array<DshStreamChunk | null> = [];
    let wake: (() => void) | null = null;
    const push = (chunk: DshStreamChunk | null) => { queue.push(chunk); if (wake) { const w = wake; wake = null; w(); } };

    let blockIdx = -1;
    let active: { index: number; type: "text" | "reasoning"; text: string } | null = null;
    let emittedText = "";
    let lastUsageUsed = 0;
    const toolSeen = new Map<string, string>();
    const closeActive = () => {
      if (!active) return;
      const done = active;
      active = null;
      push({ type: "block-end", index: done.index, block: { type: done.type, text: done.text } });
    };
    const emitDelta = (kind: "text" | "reasoning", text: string) => {
      if (!text) return;
      if (active && active.type !== kind) closeActive();
      if (!active) { blockIdx += 1; active = { index: blockIdx, type: kind, text: "" }; push({ type: "block-start", index: blockIdx, blockType: kind }); }
      active.text += text;
      if (kind === "text") emittedText += text;
      push({ type: kind === "text" ? "text-delta" : "reasoning-delta", index: active.index, text });
    };
    let live = entry;
    const onAbort = () => {
      if (live.acpSessionId && !live.closed) {
        writeAcpJson(live, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: live.acpSessionId } });
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (signal?.aborted) {
        push({ type: "finish", reason: { kind: "aborted" } });
        yield queue.shift()!;
        return;
      }
      live = await this.ensureSession(key, profile, role, cwdOverride);
      if (signal?.aborted) {
        onAbort();
        push({ type: "finish", reason: { kind: "aborted" } });
        yield queue.shift()!;
        return;
      }
      live.lastUsedAt = Date.now();
      live.activeSignal = signal;
      const modelWarn = await this.syncSessionModel(live, model);
      if (modelWarn) emitDelta("reasoning", modelWarn);

      live.onUpdate = (upd) => {
        const kind = String(upd.sessionUpdate ?? "");
        if (kind === "agent_thought_chunk") {
          emitDelta("reasoning", String((upd.content as { text?: string } | undefined)?.text ?? ""));
        } else if (kind === "tool_call") {
          const id = String(upd.toolCallId ?? "");
          if (id) toolSeen.set(id, String(upd.status ?? "in_progress"));
          emitDelta("reasoning", formatAcpToolCall(upd));
        } else if (kind === "tool_call_update") {
          const id = String(upd.toolCallId ?? "");
          const status = String(upd.status ?? "");
          if (id && toolSeen.get(id) === status) return;
          if (id) toolSeen.set(id, status);
          emitDelta("reasoning", formatAcpToolUpdate(upd));
        } else if (kind === "agent_message_chunk") {
          emitDelta("text", String((upd.content as { text?: string } | undefined)?.text ?? ""));
        } else if (kind === "usage_update") {
          const used = Number(upd.used ?? 0);
          if (Number.isFinite(used) && used > 0) lastUsageUsed = used;
        }
      };

      const filteredPrompt = live.imageSupported
        ? promptBlocks
        : promptBlocks.map((b) => (b.type === "image" ? { type: "text" as const, text: "[当前 ACP 引擎未声明图片模态，已跳过附件]" } : b));

      let promptErr: Error | null = null;
      let promptResult: Record<string, unknown> | undefined;
      const rpcPromise = sendAcpRpc(live, "session/prompt", { sessionId: live.acpSessionId!, prompt: filteredPrompt })
        .then((res) => { promptResult = res as Record<string, unknown>; })
        .catch((err) => { promptErr = err instanceof Error ? err : new Error(String(err)); })
        .finally(() => {
          live.onUpdate = null;
          live.activeSignal = undefined;
          if (promptErr && !emittedText) emitDelta("text", `[外部 ACP 路由 ${profile.name} 调用异常] ${promptErr.message}`);
          closeActive();
          const usage = normalizeAcpUsage(promptResult?.usage as Record<string, unknown> | undefined, lastUsageUsed);
          if (usage) push({ type: "usage", usage });
          push({ type: "finish", reason: { kind: signal?.aborted ? "aborted" : "stop" } });
          push(null);
        });

      while (true) {
        if (queue.length === 0) await new Promise<void>((res) => { wake = res; });
        const item = queue.shift();
        if (item === null || item === undefined) break;
        yield item;
      }
      await rpcPromise;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release();
    }
  }

  private reapIdle(): void {
    const now = Date.now();
    for (const [key, entry] of this.sessions.entries()) {
      if (entry.onUpdate !== null) continue;
      if (now - entry.lastUsedAt > IDLE_TTL_MS) { killAcpEntry(entry); this.sessions.delete(key); }
    }
  }

  dispose(): void {
    clearInterval(this.reaper);
    for (const entry of this.sessions.values()) killAcpEntry(entry);
    this.sessions.clear();
  }
}
