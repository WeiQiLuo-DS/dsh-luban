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
import { resolveNodeBinary, type CliRouterProfile } from "./profiles.ts";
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
    signal?: AbortSignal,
  ) {
    this.storePath = join(getWorkspaceDir(), ".workbench", "external-acp-sessions.json");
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

  private async ensureSession(key: string, profile: CliRouterProfile, model: string): Promise<AcpSessionEntry> {
    const existing = this.sessions.get(key);
    if (existing && !existing.closed && existing.acpSessionId) {
      existing.lastUsedAt = Date.now();
      if (model && existing.currentModel !== model) {
        await this.sendRpc(existing, "session/set_model", { sessionId: existing.acpSessionId, modelId: model }).catch(() => {});
        existing.currentModel = model;
      }
      return existing;
    }

    const cwd = this.getWorkspaceDir();
    const apiBase = this.getApiBase();
    const args = profile.extraArgs?.length ? [...profile.extraArgs] : ["acp", "--stdio"];
    const env = buildChildProxyEnv(process.env, apiBase ? { DSH_WORKBENCH_API: apiBase } : {});
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(profile.binary);
    const proc = isWinBatch
      ? spawn("cmd.exe", ["/d", "/c", profile.binary, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
      : spawn(profile.binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

    const entry: AcpSessionEntry = {
      key, proc, nextId: 0, pending: new Map(), acpSessionId: null, currentModel: null,
      imageSupported: true, lastUsedAt: Date.now(), stderrTail: "", closed: false,
      busy: existing?.busy ?? Promise.resolve(), onUpdate: null,
    };

    const rl = createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
      if (typeof msg.method === "string" && msg.id !== undefined) {
        if (msg.method === "session/request_permission") {
          void evaluateAcpPermission((msg.params as Record<string, unknown>) ?? {}, this.requestApproval, entry.activeSignal).then((res) => {
            this.writeJson(entry, { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: res.optionId } } });
            if (!res.allow && entry.onUpdate) {
              entry.onUpdate({
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: `\n⛔ 已拦截权限请求：${res.name}${res.isKill ? "（触发防误杀软件红线，需人类同意）" : ""}\n` },
              });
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
    proc.stderr.on("data", (buf) => { entry.stderrTail = (entry.stderrTail + String(buf)).slice(-1500); });
    const markClosed = () => {
      if (entry.closed) return;
      entry.closed = true;
      rl.close();
      for (const slot of entry.pending.values()) slot.reject(new Error(`ACP process exited: ${entry.stderrTail.trim() || "EOF"}`));
      entry.pending.clear();
    };
    proc.on("exit", markClosed);
    proc.on("error", (err) => { entry.stderrTail = (entry.stderrTail + `\n${err.message}`).slice(-1500); markClosed(); });
    this.sessions.set(key, entry);

    const init = (await this.sendRpc(entry, "initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "dsh-workbench-v2", version: "0.3.0" },
    })) as Record<string, unknown> | undefined;
    const promptCaps = ((init?.agentCapabilities as Record<string, unknown> | undefined)?.promptCapabilities ?? {}) as Record<string, unknown>;
    if (typeof promptCaps.image === "boolean") entry.imageSupported = promptCaps.image;

    const mcpServers: Array<Record<string, unknown>> = [];
    if (profile.wireWorkbenchMcp !== false && this.bridgeScriptPath && existsSync(this.bridgeScriptPath)) {
      mcpServers.push({
        name: "dsh-workbench-v2",
        command: resolveNodeBinary(),
        args: [this.bridgeScriptPath],
        env: apiBase ? [{ name: "DSH_WORKBENCH_API", value: apiBase }] : [],
      });
    }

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
    entry.currentModel = (created?.models as { currentModelId?: string } | undefined)?.currentModelId ?? null;
    if (model && entry.currentModel !== model) {
      await this.sendRpc(entry, "session/set_model", { sessionId: entry.acpSessionId, modelId: model }).catch(() => {});
      entry.currentModel = model;
    }
    return entry;
  }

  async *sendTurn(
    key: string,
    profile: CliRouterProfile,
    model: string,
    promptBlocks: AcpPromptBlock[],
    signal?: AbortSignal,
  ): AsyncGenerator<DshStreamChunk> {
    const entry = await this.ensureSession(key, profile, model);
    let release!: () => void;
    const prev = entry.busy;
    entry.busy = new Promise<void>((res) => { release = res; });
    await prev;

    const queue: Array<DshStreamChunk | null> = [];
    let wake: (() => void) | null = null;
    const push = (chunk: DshStreamChunk | null) => {
      queue.push(chunk);
      if (wake) { const w = wake; wake = null; w(); }
    };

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
    const ensureBlock = (kind: "text" | "reasoning") => {
      if (active && active.type !== kind) closeActive();
      if (!active) {
        blockIdx += 1;
        active = { index: blockIdx, type: kind, text: "" };
        push({ type: "block-start", index: blockIdx, blockType: kind });
      }
    };
    const onAbort = () => {
      if (entry.acpSessionId) this.writeJson(entry, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: entry.acpSessionId } });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const live = await this.ensureSession(key, profile, model);
      live.lastUsedAt = Date.now();
      live.activeSignal = signal;
      live.onUpdate = (upd) => {
        const kind = String(upd.sessionUpdate ?? "");
        if (kind === "agent_thought_chunk") {
          const text = String((upd.content as { text?: string } | undefined)?.text ?? "");
          if (text) { ensureBlock("reasoning"); active!.text += text; push({ type: "reasoning-delta", index: active!.index, text }); }
        } else if (kind === "tool_call") {
          const id = String(upd.toolCallId ?? "");
          if (id) toolSeen.set(id, String(upd.status ?? "in_progress"));
          const line = formatAcpToolCall(upd);
          if (line) { ensureBlock("reasoning"); active!.text += line; push({ type: "reasoning-delta", index: active!.index, text: line }); }
        } else if (kind === "tool_call_update") {
          const id = String(upd.toolCallId ?? "");
          const status = String(upd.status ?? "");
          if (id && toolSeen.get(id) === status) return;
          if (id) toolSeen.set(id, status);
          const line = formatAcpToolUpdate(upd);
          if (line) { ensureBlock("reasoning"); active!.text += line; push({ type: "reasoning-delta", index: active!.index, text: line }); }
        } else if (kind === "agent_message_chunk") {
          const text = String((upd.content as { text?: string } | undefined)?.text ?? "");
          if (text) { ensureBlock("text"); active!.text += text; emittedText += text; push({ type: "text-delta", index: active!.index, text }); }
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
          if (promptErr && !emittedText) {
            ensureBlock("text");
            const msg = `[外部 ACP 路由 ${profile.name} 调用异常] ${promptErr.message}`;
            active!.text += msg; emittedText += msg;
            push({ type: "text-delta", index: active!.index, text: msg });
          } else if (!emittedText && !signal?.aborted) {
            ensureBlock("text");
            const stop = typeof promptResult?.stopReason === "string" ? promptResult.stopReason : "";
            const msg = stop && stop !== "end_turn"
              ? `[外部 ACP 路由 ${profile.name} 本轮被中止（${stop}），未产出正文回复]`
              : `[外部 ACP 路由 ${profile.name} 已完成本轮响应]`;
            active!.text += msg;
            push({ type: "text-delta", index: active!.index, text: msg });
          }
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
