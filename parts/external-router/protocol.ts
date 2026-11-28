import type { CliRouterProfile } from "./profiles.ts";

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
    totalTokens?: number;
  };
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
