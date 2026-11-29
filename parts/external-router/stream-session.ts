import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { CliRouterProfile } from "./profiles.ts";
import { buildChildProxyEnv } from "./proxy-env.ts";
import {
  buildCliSpawnArgs,
  formatCliPromptLine,
  parseCliEventLine,
  type DshStreamChunk,
} from "./protocol.ts";

export { buildCliSpawnArgs, formatCliPromptLine, type DshStreamChunk };

interface SessionEntry {
  key: string;
  proc: ChildProcessWithoutNullStreams | null;
  conversationId: string | null;
  lastUsedAt: number;
  stderrTail: string;
  lineQueue: string[];
  lineWaiters: Array<(line: string | null) => void>;
  closed: boolean;
  busy: Promise<void>;
}

const IDLE_TTL_MS = 15 * 60_000;

function readConversationMap(storePath: string): Record<string, string> {
  if (!storePath || !existsSync(storePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(storePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeConversationMap(storePath: string, data: Record<string, string>): void {
  try {
    mkdirSync(dirname(storePath), { recursive: true });
    const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    renameSync(tmp, storePath);
  } catch {
    // Best-effort persistence only.
  }
}

/**
 * Pool of persistent external CLI processes mapped 1:1 to DSH conversation keys.
 * Keeps processes warm across turns for KV-cache reuse, persists conversation_id for
 * seamless resume, and tears down cleanly on AbortSignal / dispose.
 */
export class ExternalCliSessionPool {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly convIds: Record<string, string>;
  private readonly storePath: string;
  private readonly reaper: ReturnType<typeof setInterval>;

  constructor(
    private readonly getWorkspaceDir: () => string,
    private readonly getApiBase: () => string | null,
    signal?: AbortSignal,
  ) {
    this.storePath = join(getWorkspaceDir(), ".workbench", "external-router-sessions.json");
    this.convIds = readConversationMap(this.storePath);
    this.reaper = setInterval(() => this.reapIdle(), 60_000);
    this.reaper.unref?.();
    signal?.addEventListener("abort", () => this.dispose(), { once: true });
  }

  hasWarmSession(key: string): boolean {
    const entry = this.sessions.get(key);
    return Boolean(entry && entry.proc && !entry.closed) || Boolean(this.convIds[key]);
  }

  private rememberConvId(key: string, entry: SessionEntry, convId?: string): void {
    if (!convId || entry.conversationId === convId) return;
    entry.conversationId = convId;
    this.convIds[key] = convId;
    writeConversationMap(this.storePath, this.convIds);
  }

  private ensureEntry(key: string, profile: CliRouterProfile, model: string): SessionEntry {
    const existing = this.sessions.get(key);
    if (existing && existing.proc && !existing.closed) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const savedConvId = existing?.conversationId ?? this.convIds[key] ?? null;
    const args = buildCliSpawnArgs(profile, model, savedConvId);
    const apiBase = this.getApiBase();
    const cwd = this.getWorkspaceDir();
    const env = buildChildProxyEnv(process.env, apiBase ? { DSH_WORKBENCH_API: apiBase } : {});
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(profile.binary);
    const proc = isWinBatch
      ? spawn("cmd.exe", ["/d", "/c", profile.binary, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
      : spawn(profile.binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

    const next: SessionEntry = {
      key,
      proc,
      conversationId: savedConvId,
      lastUsedAt: Date.now(),
      stderrTail: "",
      lineQueue: [],
      lineWaiters: [],
      closed: false,
      busy: existing?.busy ?? Promise.resolve(),
    };
    const pushLine = (line: string | null) => {
      if (next.lineWaiters.length > 0) next.lineWaiters.shift()!(line);
      else if (line !== null) next.lineQueue.push(line);
    };
    const rl = createInterface({ input: proc.stdout });
    rl.on("line", (line) => pushLine(line));
    proc.stderr.on("data", (buf) => { next.stderrTail = (next.stderrTail + String(buf)).slice(-1500); });
    const markClosed = () => {
      if (next.closed) return;
      next.closed = true;
      rl.close();
      while (next.lineWaiters.length > 0) next.lineWaiters.shift()!(null);
    };
    proc.on("exit", markClosed);
    proc.on("error", (err) => {
      next.stderrTail = (next.stderrTail + `\n${err.message}`).slice(-1500);
      markClosed();
    });
    this.sessions.set(key, next);
    return next;
  }

  private nextLine(entry: SessionEntry, signal?: AbortSignal): Promise<string | null> {
    if (entry.lineQueue.length > 0) return Promise.resolve(entry.lineQueue.shift()!);
    if (entry.closed) return Promise.resolve(null);
    return new Promise((resolveLine) => {
      const onAbort = () => {
        const idx = entry.lineWaiters.indexOf(wrapped);
        if (idx >= 0) entry.lineWaiters.splice(idx, 1);
        this.killEntry(entry);
        resolveLine(null);
      };
      const wrapped = (line: string | null) => {
        signal?.removeEventListener("abort", onAbort);
        resolveLine(line);
      };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.lineWaiters.push(wrapped);
    });
  }

  async *sendTurn(
    key: string,
    profile: CliRouterProfile,
    model: string,
    prompt: string,
    signal?: AbortSignal,
  ): AsyncGenerator<DshStreamChunk> {
    const entry = this.ensureEntry(key, profile, model);
    let release!: () => void;
    const prev = entry.busy;
    entry.busy = new Promise<void>((res) => { release = res; });
    await prev;

    let blockIdx = -1;
    let activeBlock: { index: number; type: "text" | "reasoning"; text: string } | null = null;
    let emittedText = "";
    let usage: DshStreamChunk["usage"] | undefined;
    let finished = false;

    const closeActive = (): DshStreamChunk | null => {
      if (!activeBlock) return null;
      const done = activeBlock;
      activeBlock = null;
      return { type: "block-end", index: done.index, block: { type: done.type, text: done.text } };
    };
    const ensureBlock = (kind: "text" | "reasoning"): DshStreamChunk[] => {
      const out: DshStreamChunk[] = [];
      if (activeBlock && activeBlock.type !== kind) {
        const closed = closeActive();
        if (closed) out.push(closed);
      }
      if (!activeBlock) {
        blockIdx += 1;
        activeBlock = { index: blockIdx, type: kind, text: "" };
        out.push({ type: "block-start", index: blockIdx, blockType: kind });
      }
      return out;
    };

    try {
      const live = this.ensureEntry(key, profile, model);
      live.lastUsedAt = Date.now();
      live.proc!.stdin.write(`${formatCliPromptLine(profile.protocol, prompt)}\n`);

      while (true) {
        const raw = await this.nextLine(live, signal);
        if (signal?.aborted) {
          const closed = closeActive();
          if (closed) yield closed;
          yield { type: "finish", reason: { kind: "aborted" } };
          finished = true;
          return;
        }
        if (raw === null) break;
        const parsed = parseCliEventLine(profile.protocol, raw);
        if (!parsed) continue;
        this.rememberConvId(key, live, parsed.conversationId);
        if (parsed.usage) usage = parsed.usage;

        if (parsed.reasoningDelta) {
          for (const c of ensureBlock("reasoning")) yield c;
          activeBlock!.text += parsed.reasoningDelta;
          yield { type: "reasoning-delta", index: activeBlock!.index, text: parsed.reasoningDelta };
        }
        if (parsed.textDelta) {
          for (const c of ensureBlock("text")) yield c;
          activeBlock!.text += parsed.textDelta;
          emittedText += parsed.textDelta;
          yield { type: "text-delta", index: activeBlock!.index, text: parsed.textDelta };
        }
        if (parsed.done) {
          if (parsed.error && !emittedText) {
            for (const c of ensureBlock("text")) yield c;
            const note = `[外部路由 ${profile.name} 返回异常] ${parsed.error}`;
            activeBlock!.text += note;
            emittedText += note;
            yield { type: "text-delta", index: activeBlock!.index, text: note };
          } else if (!emittedText && parsed.finalResponse) {
            for (const c of ensureBlock("text")) yield c;
            activeBlock!.text += parsed.finalResponse;
            emittedText += parsed.finalResponse;
            yield { type: "text-delta", index: activeBlock!.index, text: parsed.finalResponse };
          }
          break;
        }
      }

      if (!emittedText) {
        for (const c of ensureBlock("text")) yield c;
        const stderr = live.stderrTail.trim();
        const fallback = stderr.includes("auto-denied") || stderr.includes("permission")
          ? `[外部路由 ${profile.name} 触发权限拦截] 无头模式下有工具被权限策略拦截（如需放行，请检查 ~/.gemini/antigravity-cli/settings.json；杀进程类命令受红线保护必须由人类确认）。\n原始提示：${stderr}`
          : stderr
            ? `[外部路由 ${profile.name} 无正文输出]\n${stderr}`
            : `[外部路由 ${profile.name} 已完成本轮响应]`;
        activeBlock!.text += fallback;
        yield { type: "text-delta", index: activeBlock!.index, text: fallback };
      }
      const closed = closeActive();
      if (closed) yield closed;
      if (usage) yield { type: "usage", usage };
      yield { type: "finish", reason: { kind: "stop" } };
      finished = true;
    } finally {
      release();
      if (!finished && signal?.aborted) this.killEntry(entry);
    }
  }

  private killEntry(entry: SessionEntry): void {
    entry.closed = true;
    try { entry.proc?.stdin.end(); } catch { /* ignore */ }
    try { entry.proc?.kill(); } catch { /* ignore */ }
    entry.proc = null;
  }

  private reapIdle(): void {
    const now = Date.now();
    for (const [key, entry] of this.sessions.entries()) {
      if (now - entry.lastUsedAt > IDLE_TTL_MS) {
        this.killEntry(entry);
        this.sessions.delete(key);
      }
    }
  }

  dispose(): void {
    clearInterval(this.reaper);
    for (const entry of this.sessions.values()) this.killEntry(entry);
    this.sessions.clear();
  }
}
