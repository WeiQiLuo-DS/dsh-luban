import { createHash } from "node:crypto";
import type { CliRouterProfile } from "./profiles.ts";

export interface DshMessageLike {
  id?: string;
  role?: string;
  source?: { kind?: string; [k: string]: unknown };
  content?: unknown;
}

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface DshImageBlockLike {
  type: "image";
  data?: string;
  mimeType?: string;
  mediaType?: string;
  attachment?: { attachmentId?: string; mediaType?: string; name?: string; [k: string]: unknown };
}

/** Extract both text and image blocks from the latest real human turn(s). */
export function extractLatestUserTurn(messages: DshMessageLike[] = []): {
  text: string;
  images: DshImageBlockLike[];
} {
  const texts: string[] = [];
  const images: DshImageBlockLike[] = [];
  const collectFrom = (m: DshMessageLike) => {
    const t = contentToText(m.content);
    if (t) texts.unshift(t);
    if (Array.isArray(m.content)) {
      const found: DshImageBlockLike[] = [];
      for (const b of m.content) {
        if (b && typeof b === "object" && (b as { type?: string }).type === "image") {
          found.push(b as DshImageBlockLike);
        }
      }
      if (found.length) images.unshift(...found);
    }
  };
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === "assistant" && contentToText(m.content)) break;
    if (isRealHumanUserMessage(m)) collectFrom(m);
  }
  if (texts.length === 0 && images.length === 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m?.role === "assistant" && contentToText(m.content)) break;
      if (m?.role === "user") {
        const t = contentToText(m.content);
        if ((t && !SYNTHETIC_USER_TEXT_RE.test(t)) || (Array.isArray(m.content) && m.content.some((b: any) => b?.type === "image"))) {
          collectFrom(m);
          break;
        }
      }
    }
  }
  return { text: texts.join("\n\n"), images };
}

/** Render ACP `tool_call` notification into a crisp white-box line for DSH reasoning block. */
export function formatAcpToolCall(upd: Record<string, unknown>): string {
  const name = String(upd.name ?? "tool");
  const title = typeof upd.title === "string" && upd.title ? upd.title : name;
  const args = (upd.args ?? upd.rawInput) as Record<string, unknown> | undefined;
  const hint =
    [args?.query, args?.action, args?.Path, args?.path, args?.CommandLine, args?.command].find((v): v is string => typeof v === "string" && v.length > 0) ?? "";
  return `\n▶ ${title}${hint ? ` (${hint.slice(0, 90)})` : ""}\n`;
}

/** Render ACP `tool_call_update` completion/failure cleanly without noisy duplicate lines. */
export function formatAcpToolUpdate(upd: Record<string, unknown>): string {
  const status = String(upd.status ?? "");
  const name = String(upd.title ?? upd.name ?? "tool");
  if (status === "completed") return `✓ ${name} 完成\n`;
  if (status === "failed" || status === "error") return `✗ ${name} 失败\n`;
  return "";
}

const HUMAN_SOURCE_KINDS = new Set(["user", "user-question-reply", "im", "qq", "schedule", "goal"]);
const SYNTHETIC_USER_TEXT_RE = /^(?:<system-reminder>|Time sampled while preparing turn\b)/i;

export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const t = (block as { text?: unknown }).text;
      if (typeof t === "string" && t) parts.push(t);
    }
  }
  return parts.join("\n").trim();
}

function hasImageBlock(content: unknown): boolean {
  return Array.isArray(content) && content.some((b) => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "image"));
}

/**
 * Distinguish real human user messages from DSH's synthetic `role: "user"` injections
 * (`dsh-time-context` RequestUserInput with no `id`/`source`, `agent-instructions`,
 * `model-selection`, `working-directory`, `action-cards`, `user-approval`).
 */
export function isRealHumanUserMessage(m: DshMessageLike | undefined | null): boolean {
  if (!m || m.role !== "user") return false;
  const kind = typeof m.source?.kind === "string" ? m.source.kind : "";
  if (kind) {
    if (!HUMAN_SOURCE_KINDS.has(kind)) return false;
  } else if (!m.id) {
    return false;
  }
  const hasImg = hasImageBlock(m.content);
  const txt = contentToText(m.content);
  if (!txt && !hasImg) return false;
  if (txt && SYNTHETIC_USER_TEXT_RE.test(txt) && !hasImg) return false;
  return true;
}

/** Stable conversation key derived from the first real human user message's immutable DSH id. */
export function extractConversationKey(messages: DshMessageLike[] = []): string {
  const firstUser =
    messages.find((m) => isRealHumanUserMessage(m)) ??
    messages.find((m) => m?.role === "user" && !SYNTHETIC_USER_TEXT_RE.test(contentToText(m.content)));
  if (firstUser && typeof firstUser.id === "string" && firstUser.id.trim()) {
    return firstUser.id.trim();
  }
  const text = firstUser ? contentToText(firstUser.content) : "default";
  return createHash("sha1").update(text.slice(0, 256)).digest("hex").slice(0, 16);
}

/** Extract all real human user message(s) since the last assistant reply, filtering synthetic tail injections. */
export function extractLatestUserText(messages: DshMessageLike[] = []): string {
  const collected: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === "assistant" && contentToText(m.content)) break;
    if (isRealHumanUserMessage(m)) {
      const txt = contentToText(m.content);
      if (txt) collected.unshift(txt);
    }
  }
  if (collected.length > 0) return collected.join("\n\n");
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === "assistant" && contentToText(m.content)) break;
    if (m?.role === "user") {
      const txt = contentToText(m.content);
      if (txt && !SYNTHETIC_USER_TEXT_RE.test(txt)) return txt;
    }
  }
  return "";
}

/** Compact local 0ms title generator for DSH auxiliary `purpose` calls (unwraps DSH JSON framing). */
export function makeDeterministicTitle(messages: DshMessageLike[] = []): string {
  let raw = extractLatestUserText(messages);
  const frameMatch = /^(?:Update|Generate) the session title from this JSON [^:]*:\s*([\s\S]+)$/i.exec(raw.trim());
  if (frameMatch?.[1]) {
    try {
      const parsed = JSON.parse(frameMatch[1]) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === "object" && Array.isArray((parsed as { messages?: unknown }).messages)
          ? (parsed as { messages: unknown[] }).messages : []);
      const texts = list
        .map((item) => (typeof item === "string" ? item : item && typeof item === "object" ? String((item as { text?: unknown; content?: unknown }).text ?? (item as { content?: unknown }).content ?? "") : ""))
        .map((s) => s.replace(/[\r\n]+/g, " ").trim())
        .filter((s) => s.length > 0 && !/^(?:Update|Generate) the session title/i.test(s));
      if (texts.length > 0) raw = texts[0];
    } catch { /* fallback to raw */ }
  }
  const clean = raw.replace(/[\r\n]+/g, " ").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  if (!clean || /^(?:Update|Generate) the session title/i.test(clean)) return "外部路由会话";
  return clean.length <= 20 ? clean : `${clean.slice(0, 19)}…`;
}

export function buildFirstTurnPrompt(workspaceDir: string, messages: DshMessageLike[], latestUser: string): string {
  const dialogue = messages.filter((m) => {
    if (!m) return false;
    if (m.role === "assistant") return Boolean(contentToText(m.content));
    if (m.role === "user") return isRealHumanUserMessage(m);
    return false;
  });
  let priorEnd = dialogue.length;
  while (priorEnd > 0 && dialogue[priorEnd - 1]?.role === "user") priorEnd -= 1;
  const historyLines = dialogue
    .slice(0, priorEnd)
    .slice(-6)
    .map((m) => `[${m.role === "user" ? "用户" : "助手"}] ${contentToText(m.content).slice(0, 400)}`)
    .filter((line) => line.length > 5);
  const header = [
    "[DSH 工作台外部路由桥接上下文]",
    `当前 DSH 项目目录: ${workspaceDir}`,
    "你正作为主控路由器在 DeepSeek Harness (DSH) 桌面端内与人类直接对话。",
    "已通过 MCP 挂载 `dsh-workbench-v2` 工作台工具（wb_plan / wb_ticket / wb_surface / wb_sync / wb_vault 等）：",
    "- 需派发开发任务给 DSH 原生 Worker（Flash Max）时，请调用 `wb_ticket` 建单并启动，或用 `wb_surface` 推送浮动面板；",
    "- 绝对红线：禁止私自结束/杀死任何非 DSH 的用户软件进程，遇到需要关闭任何软件必须先上报人类确认。",
  ].join("\n");
  const priorBlock = historyLines.length > 0 ? `\n\n[切入此路由前的最近对话摘录]\n${historyLines.join("\n")}` : "";
  return `${header}${priorBlock}\n\n[用户当前消息]\n${latestUser}`;
}

export interface DshStreamChunk {
  type: "block-start" | "text-delta" | "reasoning-delta" | "block-end" | "usage" | "finish";
  index?: number;
  blockType?: "text" | "reasoning";
  text?: string;
  block?: { type: "text" | "reasoning"; text: string };
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number; totalTokens?: number };
  reason?: { kind: "stop" | "error" | "aborted" };
}

export interface ParsedCliEvent {
  conversationId?: string;
  reasoningDelta?: string;
  textDelta?: string;
  usage?: DshStreamChunk["usage"];
  done?: boolean;
  error?: string;
  finalResponse?: string;
}

/** Build spawn args for a persistent NDJSON external CLI session. */
export function buildCliSpawnArgs(profile: CliRouterProfile, model: string, conversationId: string | null): string[] {
  if (profile.protocol === "claude-stream-json") {
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
    if (model) args.push("--model", model);
    if (conversationId) args.push("--resume", conversationId);
    if (profile.extraArgs?.length) args.push(...profile.extraArgs);
    return args;
  }
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
  if (model) args.push("--model", model);
  if (profile.mode) args.push("--mode", profile.mode);
  if (conversationId) args.push("--conversation", conversationId);
  if (profile.extraArgs?.length) args.push(...profile.extraArgs);
  return args;
}

/** Serialize one prompt line for the profile's stdin NDJSON wire format. */
export function formatCliPromptLine(protocol: CliRouterProfile["protocol"], content: string): string {
  if (protocol === "claude-stream-json") {
    return JSON.stringify({ type: "user", message: { role: "user", content } });
  }
  return JSON.stringify({ event: "user", message: { content } });
}

function describeToolStep(su: Record<string, unknown>): string {
  const tool =
    (typeof su.tool_name === "string" && su.tool_name) ||
    (typeof su.tool === "string" && su.tool) ||
    (typeof su.name === "string" && su.name) ||
    "tool";
  const state = typeof su.state === "string" ? su.state : "";
  return state === "DONE" ? `✓ ${tool} 完成\n` : `⚙ 调用工具: ${tool}...\n`;
}

/** Parse one stdout NDJSON line from an external CLI into protocol-neutral deltas. */
export function parseCliEventLine(protocol: CliRouterProfile["protocol"], rawLine: string): ParsedCliEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (protocol === "agy-stream-json") {
    const evType = ev.event;
    if (evType === "init" && typeof ev.conversation_id === "string" && ev.conversation_id) {
      return { conversationId: ev.conversation_id };
    }
    if (evType === "step_update" && ev.step_update && typeof ev.step_update === "object") {
      const su = ev.step_update as Record<string, unknown>;
      const out: ParsedCliEvent = {};
      if (typeof su.conversation_id === "string" && su.conversation_id) out.conversationId = su.conversation_id;
      if (su.step_type === "tool") out.reasoningDelta = describeToolStep(su);
      else if (su.step_type === "agent_response" && typeof su.text_delta === "string" && su.text_delta.length > 0) {
        out.textDelta = su.text_delta;
      }
      return out;
    }
    if (evType === "result" && ev.result && typeof ev.result === "object") {
      const res = ev.result as Record<string, unknown>;
      const out: ParsedCliEvent = { done: true };
      if (typeof res.conversation_id === "string" && res.conversation_id) out.conversationId = res.conversation_id;
      const u = res.usage as Record<string, unknown> | undefined;
      if (u && typeof u === "object") {
        const inputTokens = Number(u.input_tokens ?? 0);
        const outputTokens = Number(u.output_tokens ?? 0);
        const cacheReadTokens = Number(u.cache_read_tokens ?? 0);
        out.usage = {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          totalTokens: Number(u.total_tokens ?? inputTokens + outputTokens),
        };
      }
      if (res.status !== "SUCCESS") {
        out.error = typeof res.error === "string" && res.error ? res.error : `External CLI status: ${String(res.status)}`;
      } else if (typeof res.response === "string" && res.response.length > 0) {
        out.finalResponse = res.response;
      }
      return out;
    }
    return null;
  }

  // claude-stream-json compatibility
  const out: ParsedCliEvent = {};
  if (typeof ev.session_id === "string" && ev.session_id) out.conversationId = ev.session_id;
  if (ev.type === "assistant" && ev.message && typeof ev.message === "object") {
    const content = (ev.message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const text = content
        .filter((p): p is { type: string; text?: string } => Boolean(p && typeof p === "object" && (p as { type?: string }).type === "text"))
        .map((p) => String(p.text ?? ""))
        .join("");
      if (text) out.textDelta = text;
    }
    return out;
  }
  if (ev.type === "result") {
    out.done = true;
    if (typeof ev.result === "string" && ev.result) out.finalResponse = ev.result;
    return out;
  }
  return out.conversationId ? out : null;
}
