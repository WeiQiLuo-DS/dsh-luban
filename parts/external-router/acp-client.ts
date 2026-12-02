import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  evaluateAcpPermission,
  readSessionMap,
  writeSessionMap,
  type ApprovalHandler,
} from "./acp-permissions.ts";
import { resolveNodeBinary, updateCachedModels, type CliRouterProfile } from "./profiles.ts";
import { buildChildProxyEnv, normalizeAcpUsage } from "./proxy-env.ts";
import {
  formatAcpToolCall,
  formatAcpToolUpdate,
  type AcpPromptBlock,
  type DshStreamChunk,
} from "./protocol.ts";

export type { ApprovalHandler };

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface AcpSessionEntry {
  key: string;
  proc: ChildProcessWithoutNullStreams;
  nextId: number;
  pending: Map<number, PendingRpc>;
  acpSessionId: string | null;
  currentModel: string | null;
  role: string;
  cwd: string;
  imageSupported: boolean;
  lastUsedAt: number;
  stderrTail: string;
  closed: boolean;
  busy: Promise<void>;
  onUpdate: ((update: Record<string, unknown>) => void) | null;
  activeSignal?: AbortSignal;
}

const IDLE_TTL_MS = 15 * 60_000;

/**
 * Zero-dependency generic ACP (Agent Client Protocol) JSON-RPC 2.0 over stdio client pool.
 * Supports `agy acp`, `gemini --acp`, `claude-agent-acp`, `codex-acp`, `opencode acp`, etc.
 */
export class AcpSessionPool {
  private readonly sessions = new Map<string, AcpSessionEntry>();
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

  private writeJson(entry: AcpSessionEntry, payload: unknown): void {
    if (entry.closed) return;
    try { entry.proc.stdin.write(`${JSON.stringify(payload)}\n`); } catch { /* ignore */ }
  }

  private sendRpc(entry: AcpSessionEntry, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (entry.closed) return Promise.reject(new Error(`ACP process closed before ${method}`));
    const id = ++entry.nextId;
    return new Promise((resolve, reject) => {
      entry.pending.set(id, { resolve, reject });
      try {
        entry.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        entry.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private attachStdoutReader(entry: AcpSessionEntry): void {
    const rl = createInterface({ input: entry.proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
      if (typeof msg.method === "string" && msg.id !== undefined) {
        if (msg.method === "session/request_permission") {
          const p = (msg.params as Record<string, unknown>) ?? {};
          void evaluateAcpPermission(p, this.requestApproval, entry.activeSignal, { role: entry.role, workspaceDir: entry.cwd }).then((res) => {
            this.writeJson(entry, { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: res.optionId } } });
            if (!res.allow && entry.onUpdate) {
              const reason = res.blockedReason ? `（${res.blockedReason}）` : "";
              entry.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `\n⛔ 已拦截权限请求：${res.name}${reason}\n` } });
            }
          });
        } else {
          this.writeJson(entry, { jsonrpc: "2.0", id: msg.id, result: {} });
        }
        return;
      }
      if (msg.id !== undefined && entry.pending.has(Number(msg.id))) {
        const slot = entry.pending.get(Number(msg.id))!;
        entry.pending.delete(Number(msg.id));
        if (msg.error) {
          const e = msg.error as { message?: string; code?: number };
          slot.reject(new Error(`ACP error (${e.code ?? "?"}): ${e.message ?? JSON.stringify(msg.error)}`));
        } else slot.resolve(msg.result);
        return;
      }
      if (msg.method === "session/update") {
        const upd = (msg.params as { update?: Record<string, unknown> } | undefined)?.update;
        if (upd && entry.onUpdate) entry.onUpdate(upd);
      }
    });
    entry.proc.stderr.on("data", (buf) => { entry.stderrTail = (entry.stderrTail + String(buf)).slice(-1500); });
    const markClosed = () => {
      if (entry.closed) return;
      entry.closed = true;
      rl.close();
      for (const slot of entry.pending.values()) slot.reject(new Error(`ACP process exited: ${entry.stderrTail.trim() || "EOF"}`));
      entry.pending.clear();
    };
    entry.proc.on("exit", markClosed);
    entry.proc.on("error", (err) => { entry.stderrTail = (entry.stderrTail + `\n${err.message}`).slice(-1500); markClosed(); });
  }

  private buildMcpServers(profile: CliRouterProfile, cwd: string, apiBase: string | null): Array<Record<string, unknown>> {
    if (profile.wireWorkbenchMcp === false || !this.bridgeScriptPath || !existsSync(this.bridgeScriptPath)) return [];
    const env: Array<{ name: string; value: string }> = [
      { name: "DSH_WORKBENCH_WORKSPACE", value: cwd },
      { name: "DSH_WORKBENCH_HOME", value: this.homeDir },
    ];
    if (apiBase) env.push({ name: "DSH_WORKBENCH_API", value: apiBase });
    return [{ name: "dsh-workbench-v2", command: resolveNodeBinary(), args: [this.bridgeScriptPath], env }];
  }

  private async ensureSession(key: string, profile: CliRouterProfile, role = "coordinator", cwdOverride?: string): Promise<AcpSessionEntry> {
    const existing = this.sessions.get(key);
    if (existing && !existing.closed && existing.acpSessionId) {
      existing.lastUsedAt = Date.now();
      existing.role = role;
      return existing;
    }

    const cwd = cwdOverride || this.getWorkspaceDir();
    const apiBase = this.getApiBase();
    const args = profile.extraArgs?.length ? [...profile.extraArgs] : ["acp", "--stdio"];
    const extraEnv: Record<string, string> = { DSH_WORKBENCH_WORKSPACE: cwd, DSH_WORKBENCH_HOME: this.homeDir };
    if (apiBase) extraEnv.DSH_WORKBENCH_API = apiBase;
    const env = buildChildProxyEnv(process.env, extraEnv);
    const proc = process.platform === "win32" && /\.(cmd|bat)$/i.test(profile.binary)
      ? spawn("cmd.exe", ["/d", "/c", profile.binary, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
      : spawn(profile.binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

    const entry: AcpSessionEntry = {
      key, proc, nextId: 0, pending: new Map(), acpSessionId: null, currentModel: null,
      role, cwd, imageSupported: true, lastUsedAt: Date.now(), stderrTail: "", closed: false,
      busy: existing?.busy ?? Promise.resolve(), onUpdate: null,
    };
    this.attachStdoutReader(entry);
    this.sessions.set(key, entry);

    const init = (await this.sendRpc(entry, "initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "dsh-workbench-v2", version: "0.3.0" },
    })) as Record<string, unknown> | undefined;
    const promptCaps = ((init?.agentCapabilities as Record<string, unknown> | undefined)?.promptCapabilities ?? {}) as Record<string, unknown>;
    if (typeof promptCaps.image === "boolean") entry.imageSupported = promptCaps.image;

    const mcpServers = this.buildMcpServers(profile, cwd, apiBase);
    const savedId = this.savedIds[key];
    let created: Record<string, unknown> | undefined;
    if (savedId) {
      try {
        created = (await this.sendRpc(entry, "session/load", { sessionId: savedId, cwd, mcpServers })) as Record<string, unknown>;
        entry.acpSessionId = savedId;
      } catch { created = undefined; }
    }
    if (!entry.acpSessionId) {
      created = (await this.sendRpc(entry, "session/new", { cwd, mcpServers })) as Record<string, unknown>;
      const sid = typeof created?.sessionId === "string" ? created.sessionId : "";
      if (!sid) throw new Error("ACP session/new returned no sessionId");
      entry.acpSessionId = sid;
      this.savedIds[key] = sid;
      writeSessionMap(this.storePath, this.savedIds);
    }
    const modelsInfo = created?.models as { currentModelId?: string; availableModels?: unknown[] } | undefined;
    entry.currentModel = modelsInfo?.currentModelId ?? null;
    if (Array.isArray(modelsInfo?.availableModels) && modelsInfo.availableModels.length > 0) {
      updateCachedModels(this.homeDir, profile.id, profile.binary, modelsInfo.availableModels);
    }
    return entry;
  }

  private async syncSessionModel(entry: AcpSessionEntry, model: string): Promise<string | null> {
    if (!model || model === "default" || !entry.acpSessionId || entry.currentModel === model) return null;
    try {
      await this.sendRpc(entry, "session/set_model", { sessionId: entry.acpSessionId, modelId: model });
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
    const onAbort = () => {
      if (entry.acpSessionId) this.writeJson(entry, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: entry.acpSessionId } });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const live = await this.ensureSession(key, profile, role, cwdOverride);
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
      const rpcPromise = this.sendRpc(live, "session/prompt", { sessionId: live.acpSessionId!, prompt: filteredPrompt })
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

  private killEntry(entry: AcpSessionEntry): void {
    entry.closed = true;
    try { entry.proc.stdin.end(); } catch { /* ignore */ }
    try { entry.proc.kill(); } catch { /* ignore */ }
  }

  private reapIdle(): void {
    const now = Date.now();
    for (const [key, entry] of this.sessions.entries()) {
      if (now - entry.lastUsedAt > IDLE_TTL_MS) { this.killEntry(entry); this.sessions.delete(key); }
    }
  }

  dispose(): void {
    clearInterval(this.reaper);
    for (const entry of this.sessions.values()) this.killEntry(entry);
    this.sessions.clear();
  }
}
