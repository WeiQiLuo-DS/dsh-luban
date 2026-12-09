import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { HostApprovalDecision, HostApprovalHandler, HostApprovalRequest } from "../../core/contracts.ts";
import { isProcessKillCommand } from "./profiles.ts";

export type ApprovalRequestInput = HostApprovalRequest;
export type ApprovalDecision = HostApprovalDecision;
export type ApprovalHandler = HostApprovalHandler;

const SAFE_AUTO_TOOLS = new Set([
  "read_file", "view_file", "view_file_outline", "view_code_item",
  "list_dir", "find_by_name", "grep_search", "search_web", "read_url",
  "read_url_content", "list_resources", "read_resource",
]);

const WRITE_EDIT_TOOL_RE =
  /^(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch|create_file|delete_file|remove_file|write|edit|patch|notebook_edit)$/i;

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
  for (const k of ["command", "CommandLine", "commandLine", "shell_command", "cmd", "script", "code"]) {
    if (typeof args[k] === "string") parts.push(args[k] as string);
  }
  for (const k of ["args", "argv"]) {
    const val = args[k];
    if (Array.isArray(val)) parts.push(val.map((v) => String(v ?? "")).join(" "));
    else if (typeof val === "string") parts.push(val);
  }
  if (typeof toolCall.title === "string") parts.push(toolCall.title);
  return parts.join(" ");
}

function extractTargetPaths(toolCall: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc === "object" && typeof (loc as { path?: unknown }).path === "string") {
        const p = ((loc as { path: string }).path).trim();
        if (p) paths.push(p);
      }
    }
  }
  const args = (toolCall.args ?? toolCall.rawInput ?? {}) as Record<string, unknown>;
  for (const k of ["path", "Path", "file_path", "filePath", "TargetFile", "target_file", "AbsolutePath"]) {
    if (typeof args[k] === "string" && (args[k] as string).trim()) {
      paths.push((args[k] as string).trim());
    }
  }
  return paths;
}

function isCoordinatorBlockedWrite(
  toolCall: Record<string, unknown>,
  name: string,
  workspaceDir?: string,
): boolean {
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : "";
  const isWriteTool = kind === "edit" || kind === "delete" || kind === "move" || WRITE_EDIT_TOOL_RE.test(name);
  if (!isWriteTool) return false;
  const paths = extractTargetPaths(toolCall);
  if (paths.length === 0) return true;
  const wsResolved = workspaceDir ? resolve(workspaceDir) : "";
  return paths.some((p) => {
    const norm = (wsResolved ? resolve(wsResolved, p) : p).replace(/\\/g, "/").toLowerCase();
    if (wsResolved) {
      const wsNorm = wsResolved.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
      if (!norm.startsWith(`${wsNorm}/`) && norm !== wsNorm) return false;
      const rel = norm.slice(wsNorm.length + 1);
      return !rel.startsWith(".workbench/");
    }
    return !norm.includes("/.workbench/");
  });
}

/**
 * 4-tier ACP permission evaluator:
 * 1) Process-kill red line: ALWAYS requires explicit human "approved" via DSH native approval card (fail-closed).
 * 2) Workbench MCP tools: smooth auto-allow.
 * 3) Coordinator file-write confinement: block direct project source writes and guide to `wb_ticket`.
 * 4) Safe read/search tools auto-allow; other write/exec tools route through DSH native approval card.
 */
export async function evaluateAcpPermission(
  params: Record<string, unknown>,
  requestApproval: ApprovalHandler | null,
  signal?: AbortSignal,
  opts?: { role?: string; workspaceDir?: string },
): Promise<{ allow: boolean; optionId: string; name: string; isKill: boolean; blockedReason?: string }> {
  const toolCall = (params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {}) as Record<string, unknown>;
  const options = Array.isArray(params.options)
    ? (params.options as Array<{ optionId?: string; kind?: string; name?: string }>)
    : [];
  const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
  const name = String(toolCall.name ?? toolCall.title ?? "tool");
  const callId = String(toolCall.toolCallId ?? "acp-perm");
  const cmdText = extractCommandText(toolCall);
  const isKill = isProcessKillCommand(cmdText);
  const isWbMcp = toolName.startsWith("mcp_dsh-workbench-v2_");
  const isSafeRead = SAFE_AUTO_TOOLS.has(name) || toolCall.kind === "read" || toolCall.kind === "search";
  const isCoordinator = opts?.role === "coordinator" || Boolean(opts?.role?.startsWith("coordinator."));

  let allow = false;
  let blockedReason: string | undefined;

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
    if (!allow) {
      blockedReason = decision === "policy-never"
        ? "当前会话为 never 审批策略无法弹窗确认，已按防误杀红线默认拦截"
        : "触发防误杀软件红线，需人类明确同意";
    }
  } else if (isWbMcp) {
    allow = true;
  } else if (isCoordinator && isCoordinatorBlockedWrite(toolCall, name, opts?.workspaceDir)) {
    allow = false;
    blockedReason = "主控（Coordinator）禁止直接修改项目源码，请改用 wb_ticket 派发给 Worker 执行";
  } else if (isSafeRead) {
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
    if (isCoordinator) {
      allow = decision === "approved";
      if (!allow) {
        blockedReason = "主控（Coordinator）禁止未经人类批准直接执行本机命令，请改用 wb_ticket 派发给 Worker 执行";
      }
    } else {
      allow = decision === "approved" || decision === "unavailable" || decision === "policy-never";
    }
  } else if (isCoordinator) {
    allow = false;
    blockedReason = "主控（Coordinator）禁止未经人类批准直接执行本机命令，请改用 wb_ticket 派发给 Worker 执行";
  } else {
    allow = true;
  }

  return { allow, optionId: pickOptionId(options, allow), name, isKill, ...(blockedReason ? { blockedReason } : {}) };
}
