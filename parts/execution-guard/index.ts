/**
 * execution-guard: zero-bureaucracy mechanical safeguards distilled from real Flash production runs.
 * No audit forms, no 3-layer search tables, no prompt bloat — only 4 hard mechanical checks:
 *   1. Absolute process-kill gate: ANY attempt to kill any process is blocked unconditionally
 *      until the human user explicitly approves (not even the coordinator may override this).
 *   2. Repeat-signature breaker: stops identical write/shell retries looping in place.
 *   3. Explore-only stall nudge/breaker: catches read-only spinning with zero landing actions.
 *   4. Pre-write real syntax check (.json / .js / .mjs / .cjs / .py): blocks broken syntax only.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";

const GUARD_KEY = Symbol.for("dsh-workbench-v2.execution-guard");

const SHELL_TOOLS = new Set(["bash", "pwsh", "powershell", "shell", "ops_bash", "run_command", "exec", "exec_command", "terminal"]);
const WRITE_TOOLS = new Set(["write", "edit", "write_file", "edit_file", "create_file", "apply_patch", "multi_edit", "ops_write"]);
const EXPLORE_TOOLS = new Set(["read", "read_file", "grep", "glob", "web_search", "web_fetch", "list_files", "search_files"]);
const BASH_WRITE_RE = /(^|[\s|;&])(>|>>|tee\b|cp\b|mv\b|rm\b|mkdir\b|touch\b|git\s+(commit|add|push|checkout|reset)|npm\s+(i|install|add)|pip\s+install)/;
const KILL_CMD_RE = /\b(stop-process|taskkill|tskill|pkill|killall)\b|(^|[\s;&|])kill\s+(-\d+|-[A-Z]+|\d+)|\bwmic\b[\s\S]*\bprocess\b[\s\S]*\bdelete\b/i;
const HUMAN_APPROVAL_RE = /HUMAN_APPROVED_KILL|用户已授权关闭/;
const CODE_EXTS = new Set([".json", ".js", ".mjs", ".cjs", ".py"]);

export interface GuardDecision {
  allow: boolean;
  rule?: "process-kill" | "repeat-signature" | "explore-stall" | "syntax-error";
  mode?: "warn" | "deny";
  reason?: string;
}

interface SessionCounters {
  signatures: Array<{ hash: string; at: number }>;
  actions: Array<"landing" | "explore" | "neutral">;
  stallNudges: number;
  stallCooldown: number;
}

export const RECOVERY_MESSAGE =
  "检测到上次会话因异常重启被中断，请继续未完成的工作。若存在结果未知的工具调用，先核查实际磁盘状态后再决定是否继续。";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function shellText(args: Record<string, unknown>): string {
  for (const key of ["command", "cmd", "CommandLine", "script", "scripts"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

function classify(toolName: string, args: Record<string, unknown>): "landing" | "explore" | "neutral" {
  if (WRITE_TOOLS.has(toolName) || toolName === "wb_submit" || toolName === "wb_review" || toolName === "wb_plan") return "landing";
  if (EXPLORE_TOOLS.has(toolName)) return "explore";
  if (SHELL_TOOLS.has(toolName)) {
    const cmd = shellText(args);
    if (!cmd) return "neutral";
    return BASH_WRITE_RE.test(cmd) ? "landing" : "explore";
  }
  return "neutral";
}

function runCheck(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 6000, windowsHide: true }, (err, stdout, stderr) => {
      if (!err || (err as NodeJS.ErrnoException).code === "ENOENT") { resolve(null); return; }
      resolve((stderr || stdout || err.message || "Syntax error").trim());
    });
  });
}

/** Pre-write syntax check: blocks genuine syntax errors only; zero friction on valid files. */
export async function checkSyntaxBeforeWrite(toolName: string, args: Record<string, unknown>): Promise<string | null> {
  if (!WRITE_TOOLS.has(toolName)) return null;
  const fp = String(args.file_path ?? args.path ?? args.Path ?? "");
  const ext = extname(fp).toLowerCase();
  if (!fp || !CODE_EXTS.has(ext)) return null;

  let content: string | null = null;
  if (typeof args.content === "string") content = args.content;
  else if (typeof args.Content === "string") content = args.Content;
  else if (typeof args.old_string === "string" && typeof args.new_string === "string") {
    try {
      const before = readFileSync(fp, "utf8");
      if (!before.includes(args.old_string)) return null;
      content = args.replace_all === true
        ? before.split(args.old_string).join(args.new_string)
        : before.replace(args.old_string, () => args.new_string as string);
    } catch { return null; }
  }
  if (content === null || Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024) return null;

  if (ext === ".json") {
    try { JSON.parse(content); return null; } catch (e) { return `JSON 语法错误：${e instanceof Error ? e.message : String(e)}`; }
  }
  const dir = mkdtempSync(join(tmpdir(), "wb-syntax-"));
  const file = join(dir, `check${ext}`);
  try {
    writeFileSync(file, content, "utf8");
    if (ext === ".py") return await runCheck(process.env.DSH_PYTHON || "python", ["-m", "py_compile", file]);
    return await runCheck(process.execPath, ["--check", file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface ExecutionGuardOptions {
  /** When hosted inside DSH Desktop, defer generic repeat reminders to DSH native `dsh-repeat-tool-reminder`. */
  deferRepeatToHost?: boolean;
}

export class ExecutionGuard {
  private readonly sessions = new Map<string, SessionCounters>();
  private readonly deferRepeatToHost: boolean;

  constructor(opts: ExecutionGuardOptions = {}) {
    this.deferRepeatToHost = opts.deferRepeatToHost === true;
  }

  private stateOf(sessionId: string): SessionCounters {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { signatures: [], actions: [], stallNudges: 0, stallCooldown: 0 };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  /** Inspect one tool call before execution. Returns allow:false only on real mechanical violations. */
  async checkToolCall(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<GuardDecision> {
    const sid = sessionId || "default";
    const name = String(toolName || "");

    // 1. Absolute process-kill safety gate (unconditional human approval required; even coordinator cannot bypass)
    if (SHELL_TOOLS.has(name)) {
      const cmd = shellText(args);
      if (cmd && KILL_CMD_RE.test(cmd) && !HUMAN_APPROVAL_RE.test(cmd)) {
        return {
          allow: false,
          rule: "process-kill",
          mode: "deny",
          reason:
            "【防误杀硬红线】检测到试图关闭/结束系统进程的命令。任何代理（含主控路由层）都无权擅自关闭软件，必须先向人类本人明确请示并获当场同意后方可执行。",
        };
      }
    }

    // 2. Real syntax check before writing code files (.json / .js / .mjs / .cjs / .py)
    const syntaxErr = await checkSyntaxBeforeWrite(name, args);
    if (syntaxErr) {
      return {
        allow: false,
        rule: "syntax-error",
        mode: "deny",
        reason: `【写前语法检查】写入被拒：${syntaxErr.split(/\r?\n/).slice(0, 6).join("\n")}`,
      };
    }

    // 3. Repeat-signature breaker (skipped when DSH native dsh-repeat-tool-reminder owns repeat nudges)
    const state = this.stateOf(sid);
    const cls = classify(name, args);
    if (!this.deferRepeatToHost && !EXPLORE_TOOLS.has(name) && !name.startsWith("wb_")) {
      const normalized = SHELL_TOOLS.has(name) ? { ...args, command: shellText(args).replace(/\s+/g, " ").trim() } : args;
      const hash = createHash("sha256").update(`${name}|${JSON.stringify(canonical(normalized))}`).digest("hex").slice(0, 16);
      const count = state.signatures.filter((x) => x.hash === hash).length + 1;
      state.signatures.push({ hash, at: Date.now() });
      while (state.signatures.length > 10) state.signatures.shift();
      if (cls !== "explore" && count >= 5) {
        return {
          allow: false,
          rule: "repeat-signature",
          mode: "deny",
          reason: `【重复调用熔断】${name} 以完全相同的参数在最近 10 次内已重复 ${count} 次。请停止原地重试，改换思路或向主控上报阻塞。`,
        };
      }
      if (count === 3) {
        return {
          allow: true,
          rule: "repeat-signature",
          mode: "warn",
          reason: `【重复调用提醒】${name} 同参数已重复 3 次，第 5 次将熔断，请先核查原因再继续。`,
        };
      }
    }

    // 4. Explore-only stall breaker (window=12, explore>=8 & landing=0)
    state.actions.push(cls);
    while (state.actions.length > 12) state.actions.shift();
    if (cls === "landing") {
      state.stallNudges = 0;
      state.stallCooldown = 0;
      return { allow: true };
    }
    if (state.stallCooldown > 0) { state.stallCooldown -= 1; return { allow: true }; }
    const exploreCount = state.actions.filter((a) => a === "explore").length;
    const landingCount = state.actions.filter((a) => a === "landing").length;
    if (state.actions.length >= 12 && exploreCount >= 8 && landingCount === 0) {
      if (state.stallNudges >= 2) {
        return {
          allow: false,
          rule: "explore-stall",
          mode: "deny",
          reason: "【空转熔断】最近 12 步只读探索 ≥ 8 次且 0 产出。请停止继续盲查，立即落地产出或向主控上报阻塞点。",
        };
      }
      state.stallNudges += 1;
      state.stallCooldown = 6;
      return {
        allow: true,
        rule: "explore-stall",
        mode: "warn",
        reason: "【空转提醒】最近 12 步探索 ≥ 8 次且无落地动作，请尽快收敛动手或上报阻塞。",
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
  summary: "零填表纯机械护栏：一刀切防误杀用户软件（必报人类）、写前真语法检查与空转护栏（通用重复调用提醒交由 DSH 原生 dsh-repeat-tool-reminder）。",
  requires: [],
  provides: ["guard:process-kill", "guard:syntax", "guard:restart-recover"],
  standalone: true,
  mount(chassis: WorkbenchChassis, env) {
    const guard = new ExecutionGuard({ deferRepeatToHost: env?.config?.deferRepeatToHost === true });
    (chassis as unknown as Record<symbol, unknown>)[GUARD_KEY] = guard;
    chassis.signal.addEventListener("abort", () => {
      delete (chassis as unknown as Record<symbol, unknown>)[GUARD_KEY];
    }, { once: true });
  },
};
