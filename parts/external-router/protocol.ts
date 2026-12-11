import { createHash } from "node:crypto";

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

export interface DshStreamChunk {
  type: "block-start" | "text-delta" | "reasoning-delta" | "block-end" | "usage" | "finish";
  index?: number;
  blockType?: "text" | "reasoning";
  text?: string;
  block?: { type: "text" | "reasoning"; text: string };
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
  };
  reason?: { kind: "stop" | "error" | "aborted" };
}

const HUMAN_SOURCE_KINDS = new Set(["user", "user-question-reply", "im", "qq", "schedule", "goal"]);
const SYNTHETIC_TEXT_RE = /^(?:\s*Time sampled while preparing turn\b|\s*<(?:dsh-time-context|system-reminder)\b)/i;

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
  return Boolean(contentToText(m.content) || hasImageBlock(m.content));
}

function isSyntheticDshInjection(m: DshMessageLike | undefined | null): boolean {
  if (!m || m.role !== "user") return false;
  const kind = typeof m.source?.kind === "string" ? m.source.kind : "";
  if (kind) return !HUMAN_SOURCE_KINDS.has(kind);
  if (m.id) return false;
  return SYNTHETIC_TEXT_RE.test(contentToText(m.content));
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
      if (m?.role === "user" && !isSyntheticDshInjection(m) && (contentToText(m.content) || hasImageBlock(m.content))) {
        collectFrom(m);
        break;
      }
    }
  }
  return { text: texts.join("\n\n"), images };
}

/** Stable conversation key derived from the first real human user message's immutable DSH id. */
export function extractConversationKey(messages: DshMessageLike[] = []): string {
  const firstUser =
    messages.find((m) => isRealHumanUserMessage(m)) ??
    messages.find((m) => m?.role === "user" && !isSyntheticDshInjection(m) && Boolean(contentToText(m.content) || hasImageBlock(m.content)));
  if (firstUser && typeof firstUser.id === "string" && firstUser.id.trim()) {
    return firstUser.id.trim();
  }
  const text = firstUser ? contentToText(firstUser.content) : "default";
  return createHash("sha1").update(text.slice(0, 256)).digest("hex").slice(0, 16);
}

/** Extract all real human user message(s) since the last assistant reply. */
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
    if (m?.role === "user" && !isSyntheticDshInjection(m)) {
      const txt = contentToText(m.content);
      if (txt) return txt;
    }
  }
  return "";
}

/** Compact local 0ms title generator for DSH auxiliary `purpose` calls. */
export function makeDeterministicTitle(messages: DshMessageLike[] = []): string {
  const raw = extractLatestUserText(messages);
  const clean = raw.replace(/[\r\n]+/g, " ").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  if (!clean) return "外部路由会话";
  return clean.length <= 20 ? clean : `${clean.slice(0, 19)}…`;
}

/** Render ACP `tool_call` notification into a crisp white-box line for DSH reasoning block. */
export function formatAcpToolCall(upd: Record<string, unknown>): string {
  const name = String(upd.name ?? "tool");
  const title = typeof upd.title === "string" && upd.title ? upd.title : name;
  const args = (upd.args ?? upd.rawInput) as Record<string, unknown> | undefined;
  const hint =
    [args?.query, args?.action, args?.Path, args?.path, args?.CommandLine, args?.command].find(
      (v): v is string => typeof v === "string" && v.length > 0,
    ) ?? "";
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

export function detectStreamTurnContext(
  messages: DshMessageLike[] = [],
  systemPrompt = "",
  defaultWorkspaceDir = "",
): {
  turnRole: string;
  isCompanionBrain: boolean;
  allowCoordinatorPrompt: boolean;
  workspaceDir: string;
} {
  const texts: string[] = [];
  if (typeof systemPrompt === "string" && systemPrompt.trim()) texts.push(systemPrompt);
  let sessionWsDir = "";
  for (const m of messages) {
    if (!m) continue;
    const t = contentToText(m.content);
    if (t) texts.push(t);
    if (!sessionWsDir && m.role === "user" && !isRealHumanUserMessage(m) && t) {
      const tagMatch = /<working-directory>\s*([^<\r\n]+?)\s*<\/working-directory>/i.exec(t);
      const lineMatch = /(?:^|\n)\s*(?:Working directory|当前工作目录|cwd)\s*[:：]\s*([^\r\n<]+)/i.exec(t);
      const raw = (tagMatch?.[1] || lineMatch?.[1] || "").trim();
      if (raw) sessionWsDir = raw;
    }
  }
  const joined = texts.join("\n");
  const isCompanionBrain =
    joined.includes("[ShellMind 随身主脑]") ||
    joined.includes("📱 ShellMind") ||
    /\bcompanion\.brain\b/i.test(joined) ||
    /[\\/]mobile-life-workspace(?:[\\/\s"']|$)/i.test(joined);
  if (isCompanionBrain) {
    return {
      turnRole: "chat",
      isCompanionBrain: true,
      allowCoordinatorPrompt: false,
      workspaceDir: sessionWsDir || defaultWorkspaceDir,
    };
  }
  const isErrandWorker =
    /\bworker\.errand\b/i.test(joined) ||
    /[\\/]mobile-errand-tmp(?:[\\/\s"']|$)/i.test(joined);
  if (isErrandWorker) {
    return {
      turnRole: "worker.errand",
      isCompanionBrain: false,
      allowCoordinatorPrompt: false,
      workspaceDir: sessionWsDir || defaultWorkspaceDir,
    };
  }
  const nonCoordMatch = /\[DSH 外骨骼工作台 · 角色 [^\]]*\(((?:worker|qa)\.[^)\s]+)\)\]/.exec(joined);
  if (nonCoordMatch?.[1]) {
    return {
      turnRole: nonCoordMatch[1],
      isCompanionBrain: false,
      allowCoordinatorPrompt: false,
      workspaceDir: sessionWsDir || defaultWorkspaceDir,
    };
  }
  return {
    turnRole: "auto",
    isCompanionBrain: false,
    allowCoordinatorPrompt: true,
    workspaceDir: sessionWsDir || defaultWorkspaceDir,
  };
}

export function buildFirstTurnPrompt(
  workspaceDir: string,
  messages: DshMessageLike[],
  latestUser: string,
  bridgeContext = "",
): string {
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
    "[DSH 外骨骼工作台外部路由桥接上下文]",
    `当前 DSH 项目目录: ${workspaceDir}`,
    "你正作为主控路由器在 DeepSeek Harness (DSH) 桌面端内与人类直接对话。",
    "已通过 MCP 挂载 `dsh-workbench-v2` 工作台工具（wb_plan / wb_ticket / wb_surface / wb_sync / wb_vault 等）：",
    "- 涉及需求设计与拆单时，先读 wb_plan(overview) 对照总纲红线做减法自检；需派发开发任务时，调 `wb_ticket` 建单启动，或用 `wb_surface` 推送面板；",
    "- 绝对红线：禁止私自结束/杀死任何非 DSH 的用户软件进程，遇到需要关闭任何软件必须先上报人类确认。",
  ].join("\n");
  const contextBlock = bridgeContext.trim() ? `\n\n${bridgeContext.trim()}` : "";
  const priorBlock = historyLines.length > 0 ? `\n\n[切入此路由前的最近对话摘录]\n${historyLines.join("\n")}` : "";
  return `${header}${contextBlock}${priorBlock}\n\n[用户当前消息]\n${latestUser}`;
}
