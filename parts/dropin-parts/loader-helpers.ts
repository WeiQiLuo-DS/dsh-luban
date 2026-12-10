/**
 * Helpers for dropin-parts: example templates, Python `# @wb-part` header parsing,
 * and stdin-backed Python subprocess execution.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { RoleToolGrant, ToolParamSpec, WorkbenchChassis, WorkbenchToolDef } from "../../core/contracts.ts";

export interface DropinModule {
  id: string;
  name?: string;
  summary?: string;
  tool?: WorkbenchToolDef;
  tools?: WorkbenchToolDef[];
  roleToolGrants?: RoleToolGrant[];
  mount?: (
    chassis: WorkbenchChassis,
    env: unknown,
  ) => Promise<void | (() => unknown) | { dispose?: () => unknown }> | void | (() => unknown) | { dispose?: () => unknown };
}

export interface ParsedPyHeader {
  id: string;
  name: string;
  summary: string;
  toolName: string;
  func: string;
  roles: Array<"coordinator" | "worker" | "qa">;
  parameters: Record<string, ToolParamSpec>;
}

const VALID_PARAM_TYPES = new Set(["string", "number", "boolean", "object", "array"]);
const VALID_ROLES = new Set(["coordinator", "worker", "qa"]);
const MAX_PY_OUTPUT_BYTES = 4 * 1024 * 1024;
const PY_RUNNER = [
  "import importlib.util, json, sys",
  "payload = json.loads(sys.stdin.read())",
  "spec = importlib.util.spec_from_file_location('wb_dropin', sys.argv[1])",
  "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)",
  "res = getattr(mod, sys.argv[2])(payload['args'], payload['ctx'])",
  "print(json.dumps({'ok': True, 'result': res}, ensure_ascii=False))",
].join("\n");

const EXAMPLE_MJS = `// 15 行单文件零件模板（去掉文件名前的下划线即自动生效，无需编译）
export default {
  id: "demo-wordcount",
  name: "字数统计示例",
  summary: "统计输入文本的字符与行数",
  tool: {
    name: "wb_demo_wordcount",
    description: "统计一段文本的字符数与行数。",
    roles: ["coordinator", "worker"],
    parameters: { text: { type: "string", description: "待统计文本", required: true } },
    async execute(args) {
      const text = String(args.text ?? "");
      return { chars: text.length, lines: text ? text.split(/\\r?\\n/).length : 0 };
    },
  },
};
`;

const EXAMPLE_PY = `# @wb-part id: demo-py-calc
# @wb-part name: Python 轻量计算示例
# @wb-part summary: 把普通 Python 函数自动升格为工作台原生工具（去掉下划线即生效）
# @wb-part tool: wb_demo_py_calc
# @wb-part roles: coordinator, worker
# @wb-part param: expr (string, required) - 四则算术表达式，例如 21 * 2

def run(args, ctx):
    expr = str(args.get("expr", "")).strip()
    if not expr or any(ch not in "0123456789+-*/(). " for ch in expr):
        raise ValueError("仅允许基础四则算术字符")
    return {"expr": expr, "result": eval(expr, {"__builtins__": {}}, {})}
`;

/** Write concise JS and Python drop-in templates into a parts slot directory. */
export function seedDropinExamples(targetDir: string): string[] {
  mkdirSync(targetDir, { recursive: true });
  const created: string[] = [];
  for (const [file, content] of [["_example.mjs", EXAMPLE_MJS], ["_example.py", EXAMPLE_PY]] as const) {
    const dest = join(targetDir, file);
    if (!existsSync(dest)) {
      writeFileSync(dest, content, "utf8");
      created.push(dest);
    }
  }
  return created;
}

/** Parse `# @wb-part key: value` headers from a drop-in Python file. */
export function parsePythonDropinHeader(filePath: string, source: string): ParsedPyHeader | null {
  const meta: Record<string, string> = {};
  const parameters: Record<string, ToolParamSpec> = {};
  let sawTag = false;
  for (const raw of source.split(/\r?\n/).slice(0, 40)) {
    const m = raw.match(/^\s*#\s*@wb-part\s+([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/);
    if (!m) continue;
    sawTag = true;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key !== "param") { meta[key] = val; continue; }
    const pm = val.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\(([^)]*)\))?\s*(?:-\s*(.*))?$/);
    if (!pm) continue;
    const flags = (pm[2] ?? "string").split(",").map((s) => s.trim().toLowerCase());
    const ptype = (VALID_PARAM_TYPES.has(flags[0]) ? flags[0] : "string") as ToolParamSpec["type"];
    const spec: ToolParamSpec = { type: ptype, description: pm[3]?.trim() || pm[1] };
    if (ptype === "array") spec.items = { type: "string" };
    if (flags.includes("required")) spec.required = true;
    parameters[pm[1]] = spec;
  }
  if (!sawTag) return null;
  const stem = basename(filePath, extname(filePath)).replace(/[^a-zA-Z0-9_-]+/g, "-");
  const id = (meta.id || `py-${stem}`).trim();
  const parsedRoles = (meta.roles || "coordinator,worker")
    .split(",").map((r) => r.trim()).filter((r): r is "coordinator" | "worker" | "qa" => VALID_ROLES.has(r));
  return {
    id,
    name: (meta.name || id).trim(),
    summary: (meta.summary || `用户 Python 单文件零件（${basename(filePath)}）`).trim(),
    toolName: (meta.tool || `wb_${id.replace(/[^a-zA-Z0-9_]+/g, "_")}`).trim(),
    func: (meta.func || "run").trim(),
    roles: parsedRoles.length ? parsedRoles : ["coordinator", "worker"],
    parameters,
  };
}

function spawnPythonWithStdin(
  bin: string,
  pyArgs: string[],
  stdinText: string,
  cwd: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, pyArgs, {
      cwd,
      stdio: "pipe",
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });
    let stdout = "", stderr = "", totalBytes = 0, settled = false;
    const finish = (err?: Error, out?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out ?? "");
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* exited */ }
      finish(new Error(`Python 外挂零件执行超时（>${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_PY_OUTPUT_BYTES) {
        try { child.kill(); } catch { /* exited */ }
        finish(new Error("Python 外挂零件输出超出 4 MiB 上限"));
        return;
      }
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-8192); });
    child.on("error", (err) => finish(err));
    child.stdin.on("error", () => { /* ignore EPIPE if child exited early */ });
    child.on("close", (code) => {
      if (code !== 0) {
        const err = new Error(stderr.trim() || `Python 外挂零件退出码 ${code}`) as Error & { code?: number | string };
        if (code === 9009) err.code = 9009;
        finish(err);
      } else finish(undefined, stdout);
    });
    child.stdin.end(stdinText, "utf8");
  });
}

/** Register validated RoleToolGrants declared by a drop-in module on trackedChassis. */
export function registerDropinGrants(
  grants: unknown,
  chassis: WorkbenchChassis,
  dynamicProvides?: Set<string>,
  disposers?: Array<() => void>,
): void {
  if (!Array.isArray(grants)) return;
  for (const raw of grants) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const roles = Array.isArray(rec.roles)
      ? rec.roles.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => r.trim())
      : [];
    const allow = Array.isArray(rec.allow)
      ? rec.allow.filter((a): a is string => typeof a === "string" && a.trim().length > 0).map((a) => a.trim())
      : [];
    if (!id || roles.length === 0) continue;
    const clean: RoleToolGrant = { id, roles, allow };
    chassis.registerRoleToolGrant?.(clean);
    dynamicProvides?.add(`grant:${id}`);
    if (!chassis.registerRoleToolGrant && disposers) {
      disposers.push(() => chassis.unregisterRoleToolGrant?.(id));
    }
  }
}

/** Execute a drop-in Python tool passing args & callCtx via stdin (safe for >64 KiB payloads). */
export async function runPythonDropin(
  filePath: string,
  funcName: string,
  args: Record<string, unknown>,
  callCtx: { actor?: string; role?: string; sessionId?: string; cwd?: string; workspaceDir: string },
  pythonBin: string,
  timeoutMs: number,
): Promise<unknown> {
  const payload = JSON.stringify({ args, ctx: callCtx });
  const candidates = pythonBin ? [pythonBin] : process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let lastErr: unknown;
  for (const bin of candidates) {
    try {
      const stdout = await spawnPythonWithStdin(bin, ["-c", PY_RUNNER, filePath, funcName], payload, callCtx.workspaceDir, timeoutMs);
      const lines = stdout.trim().split(/\r?\n/);
      return (JSON.parse(lines[lines.length - 1] ?? "") as { result?: unknown }).result;
    } catch (err) {
      lastErr = err;
      const code = (err as { code?: unknown })?.code;
      if (code !== "ENOENT" && code !== 9009) throw err;
    }
  }
  throw lastErr ?? new Error("未找到可用的 Python 运行时以执行外挂零件");
}
