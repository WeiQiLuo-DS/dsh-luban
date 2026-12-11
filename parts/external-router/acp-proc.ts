import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { evaluateAcpPermission, type ApprovalHandler } from "./acp-permissions.ts";
import { resolveNodeBinary, type CliRouterProfile } from "./profiles.ts";
import { buildChildProxyEnv } from "./proxy-env.ts";

export interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export interface AcpSessionEntry {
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
  closeReader?: () => void;
}

export function writeAcpJson(entry: AcpSessionEntry, payload: unknown): void {
  if (entry.closed) return;
  try { entry.proc.stdin.write(`${JSON.stringify(payload)}\n`); } catch { /* ignore */ }
}

export function sendAcpRpc(entry: AcpSessionEntry, method: string, params: Record<string, unknown>): Promise<unknown> {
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

export function attachAcpStdoutReader(entry: AcpSessionEntry, requestApproval: ApprovalHandler | null): void {
  const rl = createInterface({ input: entry.proc.stdout });
  entry.closeReader = () => rl.close();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(trimmed) as Record<string, unknown>; } catch { return; }
    if (typeof msg.method === "string" && msg.id !== undefined) {
      if (msg.method === "session/request_permission") {
        const p = (msg.params as Record<string, unknown>) ?? {};
        void evaluateAcpPermission(p, requestApproval, entry.activeSignal, {
          role: entry.role,
          workspaceDir: entry.cwd,
          sessionId: entry.key,
        }).then((res) => {
          writeAcpJson(entry, { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: res.optionId } } });
          if (!res.allow && entry.onUpdate) {
            const reason = res.blockedReason ? `（${res.blockedReason}）` : "";
            entry.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `\n⛔ 已拦截权限请求：${res.name}${reason}\n` } });
          }
        });
      } else {
        writeAcpJson(entry, { jsonrpc: "2.0", id: msg.id, result: {} });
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

export function buildAcpMcpServers(
  profile: CliRouterProfile,
  bridgeScriptPath: string,
  homeDir: string,
  cwd: string,
  apiBase: string | null,
  role: string,
  sessionKey: string,
): Array<Record<string, unknown>> {
  if (profile.wireWorkbenchMcp === false || !bridgeScriptPath || !existsSync(bridgeScriptPath)) return [];
  const env: Array<{ name: string; value: string }> = [
    { name: "DSH_WORKBENCH_WORKSPACE", value: cwd },
    { name: "DSH_WORKBENCH_HOME", value: homeDir },
    { name: "DSH_WORKBENCH_ROLE", value: role },
    { name: "DSH_WORKBENCH_SESSION_ID", value: sessionKey },
  ];
  if (apiBase) env.push({ name: "DSH_WORKBENCH_API", value: apiBase });
  return [{ name: "dsh-workbench-v2", command: resolveNodeBinary(), args: [bridgeScriptPath], env }];
}

export function spawnAcpProcess(
  profile: CliRouterProfile,
  cwd: string,
  homeDir: string,
  apiBase: string | null,
  role: string,
  sessionKey: string,
): ChildProcessWithoutNullStreams {
  const args = profile.extraArgs?.length ? [...profile.extraArgs] : ["acp", "--stdio"];
  const extraEnv: Record<string, string> = {
    DSH_WORKBENCH_WORKSPACE: cwd,
    DSH_WORKBENCH_HOME: homeDir,
    DSH_WORKBENCH_ROLE: role,
    DSH_WORKBENCH_SESSION_ID: sessionKey,
  };
  if (apiBase) extraEnv.DSH_WORKBENCH_API = apiBase;
  const env = buildChildProxyEnv(process.env, extraEnv);
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(profile.binary)
    ? spawn("cmd.exe", ["/d", "/c", profile.binary, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    : spawn(profile.binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}

export function killAcpEntry(entry: AcpSessionEntry, reason = "ACP session stopped"): void {
  const wasClosed = entry.closed;
  entry.closed = true;
  entry.onUpdate = null;
  if (!wasClosed) {
    entry.closeReader?.();
    for (const slot of entry.pending.values()) slot.reject(new Error(reason));
    entry.pending.clear();
  }
  try { entry.proc.stdin.end(); } catch { /* ignore */ }
  const pid = entry.proc.pid;
  try { entry.proc.kill(); } catch { /* ignore */ }
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try { execFile("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true }, () => {}); } catch { /* ignore */ }
  }
}
