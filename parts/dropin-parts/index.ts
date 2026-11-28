/**
 * dropin-parts: zero-compile single-file hot-discovery slot for user & Flash extensions.
 * Drop one `.mjs`/`.ts` file OR one `.py` file with a 3-line `# @wb-part` header into
 * `<workspace>/.workbench/parts/` (or `<homeDir>/parts/`), and it immediately becomes a
 * native workbench tool & toggleable part in Settings—making native extension easier than
 * taping an external script to the side.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type {
  MountedPartReport,
  PartDefinition,
  PartEnv,
  ToolParamSpec,
  WorkbenchChassis,
  WorkbenchToolDef,
} from "../../core/contracts.ts";

const execFileAsync = promisify(execFile);
const DROPIN_KEY = Symbol.for("dsh-workbench-v2.dropin-parts");
const VALID_PARAM_TYPES = new Set(["string", "number", "boolean", "object", "array"]);
const VALID_ROLES = new Set(["coordinator", "worker", "qa"]);

export interface DropinModule {
  id: string;
  name?: string;
  summary?: string;
  tool?: WorkbenchToolDef;
  tools?: WorkbenchToolDef[];
  mount?: (chassis: WorkbenchChassis, env: PartEnv) => Promise<void> | void;
}

export interface DropinRegistry {
  dirs: string[];
  list: () => MountedPartReport[];
  seedExamples: (targetDir?: string) => string[];
}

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
    allowed = set("0123456789+-*/(). ")
    if not expr or any(ch not in allowed for ch in expr):
        raise ValueError("仅允许基础四则算术字符")
    return {"expr": expr, "result": eval(expr, {"__builtins__": {}}, {})}
`;

/** Write concise 15-line JS and Python drop-in templates into a parts slot directory. */
export function seedDropinExamples(targetDir: string): string[] {
  mkdirSync(targetDir, { recursive: true });
  const created: string[] = [];
  for (const [file, content] of [
    ["_example.mjs", EXAMPLE_MJS],
    ["_example.py", EXAMPLE_PY],
  ] as const) {
    const dest = join(targetDir, file);
    if (!existsSync(dest)) {
      writeFileSync(dest, content, "utf8");
      created.push(dest);
    }
  }
  return created;
}

interface ParsedPyHeader {
  id: string;
  name: string;
  summary: string;
  toolName: string;
  func: string;
  roles: Array<"coordinator" | "worker" | "qa">;
  parameters: Record<string, ToolParamSpec>;
}

/** Parse `# @wb-part key: value` headers from a drop-in Python file. */
export function parsePythonDropinHeader(filePath: string, source: string): ParsedPyHeader | null {
  const lines = source.split(/\r?\n/).slice(0, 40);
  const meta: Record<string, string> = {};
  const parameters: Record<string, ToolParamSpec> = {};
  let sawTag = false;
  for (const raw of lines) {
    const m = raw.match(/^\s*#\s*@wb-part\s+([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/);
    if (!m) continue;
    sawTag = true;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "param") {
      const pm = val.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\(([^)]*)\))?\s*(?:-\s*(.*))?$/);
      if (pm) {
        const pname = pm[1];
        const flags = (pm[2] ?? "string").split(",").map((s) => s.trim().toLowerCase());
        const ptype = (VALID_PARAM_TYPES.has(flags[0]) ? flags[0] : "string") as ToolParamSpec["type"];
        const spec: ToolParamSpec = { type: ptype, description: pm[3]?.trim() || pname };
        if (flags.includes("required")) spec.required = true;
        parameters[pname] = spec;
      }
    } else {
      meta[key] = val;
    }
  }
  if (!sawTag) return null;
  const stem = basename(filePath, extname(filePath)).replace(/[^a-zA-Z0-9_-]+/g, "-");
  const id = (meta.id || `py-${stem}`).trim();
  const safeTool = `wb_${id.replace(/[^a-zA-Z0-9_]+/g, "_")}`;
  const toolName = (meta.tool || safeTool).trim();
  const parsedRoles = (meta.roles || "coordinator,worker")
    .split(",")
    .map((r) => r.trim())
    .filter((r): r is "coordinator" | "worker" | "qa" => VALID_ROLES.has(r));
  return {
    id,
    name: (meta.name || id).trim(),
    summary: (meta.summary || `用户 Python 单文件零件（${basename(filePath)}）`).trim(),
    toolName,
    func: (meta.func || "run").trim(),
    roles: parsedRoles.length ? parsedRoles : ["coordinator", "worker"],
    parameters,
  };
}

async function runPythonDropin(
  filePath: string,
  funcName: string,
  args: Record<string, unknown>,
  callCtx: { actor?: string; role?: string; workspaceDir: string },
  pythonBin: string,
  timeoutMs: number,
): Promise<unknown> {
  const runner = [
    "import importlib.util, json, sys",
    "payload = json.loads(sys.argv[3])",
    "spec = importlib.util.spec_from_file_location('wb_dropin', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)",
    "fn = getattr(mod, sys.argv[2])",
    "res = fn(payload['args'], payload['ctx'])",
    "print(json.dumps({'ok': True, 'result': res}, ensure_ascii=False))",
  ].join("\n");
  const payload = JSON.stringify({ args, ctx: callCtx });
  const candidates = pythonBin ? [pythonBin] : process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let lastErr: unknown;
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ["-c", runner, filePath, funcName, payload], {
        cwd: callCtx.workspaceDir,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      const lines = stdout.trim().split(/\r?\n/);
      const lastLine = lines[lines.length - 1] ?? "";
      const parsed = JSON.parse(lastLine) as { result?: unknown };
      return parsed.result;
    } catch (err) {
      lastErr = err;
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  }
  throw lastErr ?? new Error("Python runtime not found for drop-in part");
}

function resolveDropinDirs(env: PartEnv): string[] {
  const configured = env.config.dropinDirs;
  if (Array.isArray(configured)) {
    return configured.filter((d): d is string => typeof d === "string" && d.trim().length > 0);
  }
  return [join(env.workspaceDir, ".workbench", "parts"), join(env.homeDir, "parts")];
}

export function getDropinRegistry(chassis: WorkbenchChassis): DropinRegistry | undefined {
  return (chassis as unknown as Record<symbol, unknown>)[DROPIN_KEY] as DropinRegistry | undefined;
}

async function mountDropinFile(
  filePath: string,
  chassis: WorkbenchChassis,
  env: PartEnv,
  disabled: Set<string>,
  reports: MountedPartReport[],
): Promise<void> {
  const ext = extname(filePath).toLowerCase();
  const base = basename(filePath);
  if (base.startsWith("_") || base.startsWith(".") || base.includes(".test.")) return;

  if (ext === ".py") {
    const header = parsePythonDropinHeader(filePath, readFileSync(filePath, "utf8"));
    if (!header) return;
    const meta = {
      id: header.id,
      name: header.name,
      summary: header.summary,
      requires: ["python"],
      provides: [`tool:${header.toolName}`, "dropin:python"],
      standalone: true,
    };
    if (disabled.has(header.id)) {
      reports.push({ ...meta, status: "disabled" });
      return;
    }
    const pythonBin = typeof env.config.pythonBin === "string" ? env.config.pythonBin : "";
    const timeoutMs = typeof env.config.dropinTimeoutMs === "number" ? env.config.dropinTimeoutMs : 30_000;
    chassis.registerTool({
      name: header.toolName,
      description: `${header.name}：${header.summary}`,
      roles: header.roles,
      parameters: header.parameters,
      execute: (args, callCtx) => runPythonDropin(filePath, header.func, args, callCtx, pythonBin, timeoutMs),
    });
    reports.push({ ...meta, status: "active" });
    return;
  }

  if (ext === ".mjs" || ext === ".ts") {
    const mtime = Math.trunc(statSync(filePath).mtimeMs);
    const mod = (await import(`${pathToFileURL(filePath).href}?dropin=${mtime}`)) as { default?: DropinModule };
    const def = mod.default;
    if (!def || typeof def !== "object" || typeof def.id !== "string" || !def.id.trim()) return;
    const tools = [...(def.tool ? [def.tool] : []), ...(Array.isArray(def.tools) ? def.tools : [])];
    const meta = {
      id: def.id.trim(),
      name: (def.name || def.id).trim(),
      summary: (def.summary || `用户单文件零件（${base}）`).trim(),
      requires: [],
      provides: [...tools.map((t) => `tool:${t.name}`), "dropin:js"],
      standalone: true,
    };
    if (disabled.has(meta.id)) {
      reports.push({ ...meta, status: "disabled" });
      return;
    }
    for (const tool of tools) chassis.registerTool(tool);
    if (typeof def.mount === "function") await def.mount(chassis, env);
    reports.push({ ...meta, status: "active" });
  }
}

export const dropinPartsPart: PartDefinition = {
  id: "dropin-parts",
  name: "单文件热收录零件槽",
  summary: "自动发现 .workbench/parts/ 下的单文件 .mjs/.ts 与带声明头的 .py，零编译直接升格为工作台原生工具与可开关零件。",
  requires: [],
  provides: ["parts:dropin-js", "parts:dropin-python"],
  standalone: true,
  async mount(chassis: WorkbenchChassis, env: PartEnv) {
    const dirs = resolveDropinDirs(env);
    const disabled = new Set(
      Array.isArray(env.config.disabledParts)
        ? env.config.disabledParts.filter((x): x is string => typeof x === "string")
        : [],
    );
    const reports: MountedPartReport[] = [];
    const seenIds = new Set<string>();

    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      let entries: string[] = [];
      try {
        entries = readdirSync(dir).sort((a, b) => a.localeCompare(b));
      } catch {
        continue;
      }
      for (const name of entries) {
        const full = join(dir, name);
        try {
          if (!statSync(full).isFile()) continue;
          const before = reports.length;
          await mountDropinFile(full, chassis, env, disabled, reports);
          if (reports.length > before) {
            const added = reports[reports.length - 1];
            if (seenIds.has(added.id)) reports.pop();
            else seenIds.add(added.id);
          }
        } catch (err) {
          chassis.emit("dropin.error", { file: full, message: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    const registry: DropinRegistry = {
      dirs,
      list: () => reports.map((r) => ({ ...r })),
      seedExamples: (targetDir?: string) => seedDropinExamples(targetDir ?? dirs[0]),
    };
    (chassis as unknown as Record<symbol, unknown>)[DROPIN_KEY] = registry;
  },
};
