/**
 * execution-guard: zero-bureaucracy mechanical safeguards.
 * Only 3 hard mechanical checks:
 *   1. Absolute process-kill gate: ANY attempt to kill any process requires real-time
 *      human approval via host `requestApproval` (fail-closed otherwise).
 *   2. QA Black-Box Source Firewall: QA roles cannot read/search project source paths.
 *   3. Pre-write real syntax check (.json / .js / .mjs / .cjs / .py): blocks broken syntax only.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { resolveWorkbenchDir, type PartDefinition, type ToolGuardContext, type WorkbenchChassis } from "../../core/contracts.ts";

const GUARD_KEY = Symbol.for("dsh-workbench-v2.execution-guard");

const SHELL_TOOLS = new Set([
  "bash", "pwsh", "powershell", "shell", "ops_bash", "run_command", "exec", "exec_command", "terminal",
  "terminal_send", "terminal_signal", "terminal_close", "run_code", "script",
]);
const WRITE_TOOLS = new Set([
  "write", "edit", "write_file", "edit_file", "create_file", "apply_patch", "multi_edit", "ops_write", "str_replace_editor",
]);
const QA_INSPECT_TOOLS = new Set(["read", "read_file", "view_file", "grep", "glob", "search_files", "str_replace_editor"]);
const KILL_CMD_RE = /\b(stop-process|taskkill|tskill|pkill|killall|spps|pskill)\b|(^|[\s;&|(])kill\s+(-\d+|-[A-Z]+|\d+|\$[A-Za-z_]\w*)|\.kill\s*\(|\bwmic\b[\s\S]*\bprocess\b[\s\S]*\b(?:delete|call\s+terminate)\b|invoke-cimmethod[\s\S]*\bterminate\b|\bterminateprocess\b|\b(?:os|process)\.kill\s*\(/i;
const QA_SHELL_READ_RE = /\b(?:get-content|gc|cat|type|more|less|head|tail|findstr|rg|grep|select-string|open\s*\(|readfilesync|read_file|path\s*\()\b/i;
const QA_SOURCE_PATH_RE = /(?:^|[\s"'`(/\\])(?:parts|core|loader|scripts|src)(?:[/\\]|$)|\bpackage\.json\b|\btsconfig[^/\s]*\.json\b|\.tsx?\b/i;
const CODE_EXTS = new Set([".json", ".js", ".mjs", ".cjs", ".py"]);
const QA_BLOCK_REASON =
  "黑盒 QA 物理边界：禁止读取业务源码目录，请仅查看 .workbench/（工单、蓝图、原型预览）或运行隔离测试环境。";

export interface GuardDecision {
  allow: boolean;
  rule?: "process-kill" | "qa-source-boundary" | "syntax-error";
  mode?: "warn" | "deny";
  reason?: string;
}

export interface ExecutionGuardOptions {
  deferRepeatToHost?: boolean;
}

export const RECOVERY_MESSAGE =
  "检测到上次会话因异常重启被中断，请继续未完成的工作。若存在结果未知的工具调用，先核查实际磁盘状态后再决定是否继续。";

function shellText(args: Record<string, unknown>): string {
  for (const key of ["command", "cmd", "commandLine", "CommandLine", "shell_command", "script", "scripts", "code", "text"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

function normalizedKillScanText(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "terminal_signal") {
    const sig = String(args.signal ?? args.sig ?? "");
    return sig ? `kill -${sig}` : "";
  }
  if (!SHELL_TOOLS.has(toolName) && toolName !== "wb_python") return "";
  const raw = shellText(args);
  return raw ? raw.replace(/`/g, "") : "";
}

function normCase(p: string): string {
  const n = normalize(p);
  return process.platform === "win32" ? n.toLowerCase() : n;
}

function isInside(target: string, base: string): boolean {
  const rel = relative(normCase(base), normCase(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isAllowedQaPath(rawTarget: string, wsRoot: string): boolean {
  const tempRoot = resolve(tmpdir());
  const candidates = [isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(wsRoot, rawTarget)];
  if (existsSync(candidates[0])) {
    try {
      candidates.push(realpathSync(candidates[0]));
    } catch {
      return false;
    }
  }
  const workbenchDir = resolveWorkbenchDir(wsRoot);

  for (const candidate of candidates) {
    if (isInside(candidate, wsRoot)) {
      if (!isInside(candidate, workbenchDir)) return false;
    } else if (!isInside(candidate, tempRoot)) {
      return false;
    }
  }
  return true;
}

function checkQaSourceBoundary(toolName: string, args: Record<string, unknown>, guardCtx?: ToolGuardContext): GuardDecision | null {
  if (guardCtx?.roleCategory !== "qa") return null;
  if (SHELL_TOOLS.has(toolName) || toolName === "wb_python") {
    const cmd = shellText(args);
    if (cmd && QA_SHELL_READ_RE.test(cmd) && QA_SOURCE_PATH_RE.test(cmd)) {
      return { allow: false, rule: "qa-source-boundary", mode: "deny", reason: QA_BLOCK_REASON };
    }
    return null;
  }
  if (!QA_INSPECT_TOOLS.has(toolName)) return null;
  if (toolName === "str_replace_editor" && String(args.command ?? "") !== "view") return null;
  const wsRoot = resolve(guardCtx.workspaceDir || process.cwd());
  const rawArg = args.file_path ?? args.path ?? args.Path ?? args.dir ?? "";
  let rawTarget = typeof rawArg === "string" ? rawArg.trim() : "";
  const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
  if (pattern && pattern.includes("..")) {
    return { allow: false, rule: "qa-source-boundary", mode: "deny", reason: QA_BLOCK_REASON };
  }
  if (!rawTarget && (toolName === "glob" || toolName === "grep" || toolName === "search_files")) {
    if (pattern && !pattern.startsWith("*")) rawTarget = pattern.split(/[*?{[]/, 1)[0] || ".";
    else rawTarget = ".";
  }
  if (!rawTarget) rawTarget = ".";
  if (!isAllowedQaPath(rawTarget, wsRoot)) {
    return { allow: false, rule: "qa-source-boundary", mode: "deny", reason: QA_BLOCK_REASON };
  }
  return null;
}

function runCheck(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolveDone) => {
    execFile(cmd, args, { timeout: 6000, windowsHide: true, env }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (!err || code === "ENOENT" || code === 9009) {
        resolveDone(null);
        return;
      }
      resolveDone((stderr || stdout || err.message || "语法错误").trim());
    });
  });
}

/** Pre-write syntax check: blocks genuine syntax errors only; zero friction on valid files. */
export async function checkSyntaxBeforeWrite(
  toolName: string,
  args: Record<string, unknown>,
  guardCtx?: Pick<ToolGuardContext, "cwd" | "workspaceDir">,
): Promise<string | null> {
  if (!WRITE_TOOLS.has(toolName)) return null;
  const rawFp = String(args.file_path ?? args.path ?? args.Path ?? "");
  const ext = extname(rawFp).toLowerCase();
  if (!rawFp || !CODE_EXTS.has(ext)) return null;
  const baseDir = guardCtx?.cwd || guardCtx?.workspaceDir || process.cwd();
  const fp = isAbsolute(rawFp) ? rawFp : resolve(baseDir, rawFp);

  let content: string | null = null;
  if (typeof args.content === "string") content = args.content;
  else if (typeof args.Content === "string") content = args.Content;
  else if (typeof args.file_text === "string") content = args.file_text;
  else if (typeof args.old_string === "string" && typeof args.new_string === "string") {
    try {
      const before = readFileSync(fp, "utf8");
      if (!before.includes(args.old_string)) return null;
      content = args.replace_all === true
        ? before.split(args.old_string).join(args.new_string)
        : before.replace(args.old_string, () => args.new_string as string);
    } catch {
      return null;
    }
  }
  if (content === null || Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024) return null;

  if (ext === ".json") {
    if (/tsconfig[^/\\]*\.json$/i.test(fp)) return null;
    try {
      JSON.parse(content);
      return null;
    } catch (e) {
      return `JSON 语法错误：${e instanceof Error ? e.message : String(e)}`;
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "wb-syntax-"));
  const file = join(dir, `check${ext}`);
  try {
    writeFileSync(file, content, "utf8");
    if (ext === ".py") return await runCheck(process.env.DSH_PYTHON || "python", ["-m", "py_compile", file]);
    return await runCheck(process.execPath, ["--check", file], { ...process.env, ELECTRON_RUN_AS_NODE: "1" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export class ExecutionGuard {
  constructor(_opts: ExecutionGuardOptions = {}) {}

  /** Inspect one tool call before execution. Returns allow:false only on real mechanical violations. */
  async checkToolCall(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown> = {},
    guardCtx?: ToolGuardContext,
  ): Promise<GuardDecision> {
    const sid = sessionId || "default";
    const name = String(toolName || "");

    // 1. Absolute process-kill safety gate (real-time human approval required; fail-closed otherwise)
    const cmd = normalizedKillScanText(name, args);
    if (cmd && KILL_CMD_RE.test(cmd)) {
        const reason = `【防误杀硬红线】检测到终止进程命令，必须经人类当场确认：${cmd.slice(0, 200)}`;
        if (guardCtx?.requestApproval) {
          try {
            const decision = await guardCtx.requestApproval({
              sessionId: sid,
              toolName: name,
              callId: `kill-${Date.now()}`,
              reason,
              rawInput: args,
              isDangerous: true,
              signal: guardCtx.signal,
            });
            if (decision === "approved") return { allow: true };
            const detail = decision === "policy-never"
              ? "【防误杀硬红线】当前会话审批策略为 never（无法弹出宿主确认卡片），已默认拦截终止进程命令；如需放行请切回 ask 审批模式或由人类手动执行。"
              : `【防误杀硬红线】终止进程请求未获人类批准（${decision}），命令已拦截。`;
            return {
              allow: false,
              rule: "process-kill",
              mode: "deny",
              reason: detail,
            };
          } catch {
            return {
              allow: false,
              rule: "process-kill",
              mode: "deny",
              reason: "【防误杀硬红线】人类审批弹窗调用异常，已默认拦截终止进程命令。",
            };
          }
        }
        return {
          allow: false,
          rule: "process-kill",
          mode: "deny",
          reason: "【防误杀硬红线】检测到试图关闭/结束系统进程的命令，必须经人类实时审批确认后方可执行。",
        };
    }

    // 2. Black-box QA source firewall
    const qaDecision = checkQaSourceBoundary(name, args, guardCtx);
    if (qaDecision) return qaDecision;

    // 3. Real syntax check before writing code files (.json / .js / .mjs / .cjs / .py)
    const syntaxErr = await checkSyntaxBeforeWrite(name, args, guardCtx);
    if (syntaxErr) {
      return {
        allow: false,
        rule: "syntax-error",
        mode: "deny",
        reason: `【写前语法检查】写入被拒：${syntaxErr.split(/\r?\n/).slice(0, 6).join("\n")}`,
      };
    }

    return { allow: true };
  }

  /** Detect whether a DSH session ended with an interrupted turn after crash/restart. */
  isInterruptedSession(events: ReadonlyArray<{ type?: string; reason?: string }>): boolean {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev?.type === "turn/end") return ev.reason === "interrupted";
    }
    return false;
  }
}

export function getExecutionGuard(chassis: WorkbenchChassis): ExecutionGuard | undefined {
  return (chassis as unknown as Record<symbol, unknown>)[GUARD_KEY] as ExecutionGuard | undefined;
}

export const executionGuardPart: PartDefinition = {
  id: "execution-guard",
  name: "轻量机械防线",
  summary: "纯机械护栏：防误杀人类实时审批红线、黑盒 QA 源码物理边界与写前真语法检查。",
  requires: [],
  provides: ["guard:process-kill", "guard:qa-boundary", "guard:syntax", "guard:restart-recover"],
  standalone: true,
  mount(chassis: WorkbenchChassis, env) {
    const guard = new ExecutionGuard({ deferRepeatToHost: env?.config?.deferRepeatToHost === true });
    (chassis as unknown as Record<symbol, unknown>)[GUARD_KEY] = guard;
    chassis.signal.addEventListener("abort", () => {
      delete (chassis as unknown as Record<symbol, unknown>)[GUARD_KEY];
    }, { once: true });
  },
};
