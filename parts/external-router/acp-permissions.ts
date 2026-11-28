import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isProcessKillCommand } from "./profiles.ts";

export interface ApprovalRequestInput {
  toolName: string;
  callId: string;
  reason: string;
  rawInput?: Record<string, unknown>;
  isDangerous: boolean;
  signal?: AbortSignal;
}

export type ApprovalDecision = "approved" | "rejected" | "cancelled" | "unavailable";
export type ApprovalHandler = (req: ApprovalRequestInput) => Promise<ApprovalDecision>;

const SAFE_AUTO_TOOLS = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item",
  "list_dir", "find_by_name", "grep_search", "search_web", "read_url",
  "read_url_content", "list_resources", "read_resource",
]);

export function readSessionMap(storePath: string): Record<string, string> {
  if (!storePath || !existsSync(storePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(storePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function writeSessionMap(storePath: string, data: Record<string, string>): void {
  try {
    mkdirSync(dirname(storePath), { recursive: true });
    const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    renameSync(tmp, storePath);
  } catch { /* best-effort */ }
}

export function pickOptionId(
  options: Array<{ optionId?: string; kind?: string; name?: string }>,
  allow: boolean,
): string {
  if (allow) {
    const hit = options.find((o) => o.kind === "allow_once" || o.kind === "allow_always" || o.optionId === "allow");
    return hit?.optionId ?? options[0]?.optionId ?? "allow";
  }
  const hit = options.find((o) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId === "deny" || o.optionId === "reject");
  return hit?.optionId ?? options[options.length - 1]?.optionId ?? "deny";
}

function extractCommandText(toolCall: Record<string, unknown>): string {
  const args = (toolCall.args ?? toolCall.rawInput ?? {}) as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of ["command", "CommandLine", "cmd", "script", "code"]) {
    if (typeof args[k] === "string") parts.push(args[k] as string);
  }
  if (typeof toolCall.title === "string") parts.push(toolCall.title);
  return parts.join(" ");
}

/**
 * 3-tier ACP permission evaluator:
 * 1) Process-kill red line: ALWAYS requires explicit human "approved" via DSH native approval card (fail-closed).
 * 2) Workbench MCP tools & safe read/search tools: smooth auto-allow.
 * 3) Other write/exec tools: routes through DSH native approval card when interactive.
 */
export async function evaluateAcpPermission(
  params: Record<string, unknown>,
  requestApproval: ApprovalHandler | null,
  signal?: AbortSignal,
): Promise<{ allow: boolean; optionId: string; name: string; isKill: boolean }> {
  const toolCall = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
  const options = Array.isArray(params.options)
    ? (params.options as Array<{ optionId?: string; kind?: string; name?: string }>)
    : [];
  const name = String(toolCall.name ?? toolCall.title ?? "tool");
  const callId = String(toolCall.toolCallId ?? "acp-perm");
  const cmdText = extractCommandText(toolCall);
  const isKill = isProcessKillCommand(cmdText);
  const isWbMcp = name.startsWith("mcp_dsh-workbench-v2_") || name.includes("dsh-workbench-v2");
  const isSafeRead = SAFE_AUTO_TOOLS.has(name) || toolCall.kind === "read" || toolCall.kind === "search";

  let allow = false;
  if (isKill) {
    const decision = requestApproval
      ? await requestApproval({
          toolName: `acp:${name}`,
          callId,
          reason: `【防误杀红线】外部 ACP 代理请求执行可能终止进程的命令，必须由人类确认：${cmdText.slice(0, 220)}`,
          rawInput: (toolCall.args ?? toolCall.rawInput) as Record<string, unknown> | undefined,
          isDangerous: true,
          signal,
        }).catch(() => "unavailable" as const)
      : "unavailable";
    allow = decision === "approved";
  } else if (isWbMcp || isSafeRead) {
    allow = true;
  } else if (requestApproval) {
    const title = typeof toolCall.title === "string" && toolCall.title ? toolCall.title : name;
    const decision = await requestApproval({
      toolName: `acp:${name}`,
      callId,
      reason: `外部 ACP 代理请求执行：${title}${cmdText ? ` (${cmdText.slice(0, 180)})` : ""}`,
      rawInput: (toolCall.args ?? toolCall.rawInput) as Record<string, unknown> | undefined,
      isDangerous: false,
      signal,
    }).catch(() => "unavailable" as const);
    allow = decision === "approved" || decision === "unavailable";
  } else {
    allow = true;
  }

  return { allow, optionId: pickOptionId(options, allow), name, isKill };
}
