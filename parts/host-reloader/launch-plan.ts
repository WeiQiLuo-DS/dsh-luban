/**
 * Launch plan: the only place that turns "what host am I running in" into
 * "how would I start it again". It never starts anything and never kills anything;
 * an invalid plan is an honest `unsupported-host`, not a guess.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface HostFacts {
  execPath: string;
  execArgv: string[];
  argv: string[];
  cwd: string;
  pid: number;
  electron: boolean;
  origin: string;
  port: number | null;
  profile: string;
}

export interface LaunchPlan extends HostFacts {
  kind: "electron" | "web";
  /** True when `dsh ...` runs inside Electron via ELECTRON_RUN_AS_NODE (not the desktop GUI). */
  cliInsideElectron: boolean;
  /** Only the variables this launch must force/clear; empty means "inherit host env". */
  env: Record<string, string | null>;
  args: string[];
  scriptPath: string;
  createdAt: string;
}

export interface PlanValidation {
  ok: boolean;
  errors: string[];
}

const MAX_ARGS = 64;
const MAX_ARG_LEN = 4096;
const UNSAFE_ARG_RE = /[\r\n\0]/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Parse a port from an origin URL without trusting the caller. */
export function portFromOrigin(origin: string): number | null {
  try {
    const url = new URL(origin);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

/** Accept both a plain facts object (tests / other hosts) and a lazy getter (loader = live truth). */
export function resolveHostFacts(config: Record<string, unknown>): HostFacts {
  let supplied: unknown = config.hostFacts;
  if (typeof config.hostFacts === "function") {
    try {
      supplied = (config.hostFacts as () => unknown)();
    } catch {
      supplied = undefined;
    }
  }
  const record = isRecord(supplied) ? supplied : {};
  const factsSupplied = isRecord(supplied);
  const argv = Array.isArray(record.argv) ? record.argv.filter((a): a is string => typeof a === "string") : [];
  const execArgv = Array.isArray(record.execArgv)
    ? record.execArgv.filter((a): a is string => typeof a === "string")
    : factsSupplied ? [] : process.execArgv.slice();
  const origin = asString(record.origin);
  const explicitPort = Number(record.port);
  const fallbackProfile = asString(config.profile) || process.env.DSH_PROFILE || "default";
  const electron = record.electron === true || (record.electron === undefined && Boolean((process.versions as Record<string, string | undefined>).electron));
  return {
    execPath: asString(record.execPath) || process.execPath,
    execArgv,
    argv: factsSupplied ? argv : process.argv.slice(),
    cwd: asString(record.cwd) || process.cwd(),
    pid: Number.isInteger(Number(record.pid)) && Number(record.pid) > 0 ? Number(record.pid) : process.pid,
    electron,
    origin,
    port: Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535 ? explicitPort : portFromOrigin(origin),
    profile: asString(record.profile) || fallbackProfile,
  };
}

/**
 * Only argv[1] is a path. Flag *values* (`--profile wb-t0012`, `--port 10988`) are opaque
 * strings and must survive byte-identical — resolving them against cwd is how a launch plan
 * turns into a process that can never boot.
 */
const SCRIPT_ENTRY_RE = /\.(?:c|m)?js$|\.(?:exe|asar)$/i;

function isEntryArgument(value: string): boolean {
  if (!value || value.startsWith("-")) return false;
  if (value === "." || value === "..") return true;
  if (/[\\/]/.test(value)) return true;
  return SCRIPT_ENTRY_RE.test(value);
}

/**
 * Electron has two completely different restart semantics:
 *  - official desktop GUI: execPath is `DeepSeek Harness.exe`, argv[1] is the UtilityProcess host
 *    worker (or absent) — relaunch the exe with NO worker args at all;
 *  - CLI-inside-Electron: argv[1] is `.../cli.js` run under ELECTRON_RUN_AS_NODE — relaunch with
 *    the original execArgv + CLI args, forcing ELECTRON_RUN_AS_NODE=1.
 */
const CLI_ENTRY_RE = /[\\/](?:cli|bin)\.(?:c|m)?js$/i;

export interface HostClassification {
  kind: "electron" | "web";
  cliInsideElectron: boolean;
}

export function classifyHost(facts: HostFacts): HostClassification {
  const entry = facts.argv[1] ?? "";
  if (CLI_ENTRY_RE.test(entry) || !facts.electron) {
    return { kind: "web", cliInsideElectron: Boolean(facts.electron) };
  }
  return { kind: "electron", cliInsideElectron: false };
}

/** Keep every token verbatim; only a relative entry script becomes absolute for relaunch. */
export function normalizeLaunchArgs(argv: string[], cwd: string): string[] {
  const args = argv.slice(1);
  if (args.length > 0 && isEntryArgument(args[0]) && !isAbsolute(args[0])) {
    args[0] = resolve(cwd, args[0]);
  }
  return args;
}

function flagValues(args: string[], name: string): Array<{ value: string | null; inline: boolean }> {
  const out: Array<{ value: string | null; inline: boolean }> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === name) {
      const next = args[i + 1];
      out.push({ value: next !== undefined && !next.startsWith("--") ? next : null, inline: false });
    } else if (arg.startsWith(`${name}=`)) {
      out.push({ value: arg.slice(name.length + 1), inline: true });
    }
  }
  return out;
}

const PORT_DIGITS_RE = /^\d{1,5}$/;

export function isValidPortValue(value: string): boolean {
  if (!PORT_DIGITS_RE.test(value)) return false;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

const PROFILE_PATH_RE = /[\\/:]/;

/** A path where a port/profile belongs is a plan that must not be launched. */
function validateFlagValues(args: string[]): string[] {
  const errors: string[] = [];
  for (const entry of flagValues(args, "--port")) {
    if (entry.value === null) errors.push("--port 缺少取值");
    else if (!isValidPortValue(entry.value)) errors.push(`--port 必须是 1..65535 的纯数字端口，实际为 "${entry.value}"`);
  }
  for (const entry of flagValues(args, "--profile")) {
    if (entry.value === null || !entry.value.trim()) errors.push("--profile 缺少非空取值");
    else if (PROFILE_PATH_RE.test(entry.value)) errors.push(`--profile 不能包含路径分隔符（/ \\ :），实际为 "${entry.value}"`);
  }
  return errors;
}

export function buildLaunchPlan(facts: HostFacts, scriptPath: string, now = new Date()): LaunchPlan {
  const classified = classifyHost(facts);
  const cwd = isAbsolute(facts.cwd) ? facts.cwd : resolve(facts.cwd || process.cwd());
  let args: string[];
  let env: Record<string, string | null>;
  if (classified.kind === "web") {
    args = [...facts.execArgv, ...normalizeLaunchArgs(facts.argv, cwd)];
    if (!args.includes("--no-open")) args.push("--no-open");
    env = classified.cliInsideElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
  } else {
    /* A desktop GUI relaunch must never inherit UtilityProcess internals (--expose-internals,
       a host worker script, ...): those are exactly what makes the relaunched app unusable. */
    args = [];
    env = { ELECTRON_RUN_AS_NODE: null };
  }
  let port = facts.port;
  const portFromArgs = flagValues(args, "--port")
    .map((entry) => entry.value)
    .find((value): value is string => value !== null && isValidPortValue(value));
  if (classified.kind === "web" && portFromArgs !== undefined) port = Number(portFromArgs);
  return {
    ...facts,
    kind: classified.kind,
    cliInsideElectron: classified.cliInsideElectron,
    env,
    cwd,
    args,
    port,
    scriptPath,
    createdAt: now.toISOString(),
  };
}

/** Everything a wrong plan could break, checked before anything is killed or spawned. */
export function validateLaunchPlan(plan: LaunchPlan | null): PlanValidation {
  const errors: string[] = [];
  if (!plan) return { ok: false, errors: ["unsupported-host: 既不是官方桌面端也不是 dsh web 启动"] };
  if (!plan.execPath || !isAbsolute(plan.execPath)) errors.push("execPath 必须是绝对路径");
  else if (!existsSync(plan.execPath)) errors.push(`execPath 不存在：${plan.execPath}`);
  if (!plan.cwd || !isAbsolute(plan.cwd)) errors.push("cwd 必须是绝对路径");
  else {
    try {
      if (!statSync(plan.cwd).isDirectory()) errors.push(`cwd 不是目录：${plan.cwd}`);
    } catch {
      errors.push(`cwd 不可访问：${plan.cwd}`);
    }
  }
  if (!Number.isInteger(plan.pid) || plan.pid <= 0) errors.push("pid 非法");
  if (plan.args.length > MAX_ARGS) errors.push(`参数过多（>${MAX_ARGS}）`);
  /* Never existsSync an argv entry: a CLI entry may live inside app.asar, where it is false. */
  for (const arg of plan.args) {
    if (typeof arg !== "string") errors.push("参数必须是字符串");
    else if (arg.length > MAX_ARG_LEN) errors.push("单个参数过长");
    else if (UNSAFE_ARG_RE.test(arg)) errors.push("参数含换行或 NUL，拒绝拼接");
  }
  errors.push(...validateFlagValues(plan.args));
  if (plan.kind === "electron" && plan.args.length > 0) {
    errors.push("官方桌面端 GUI 不得携带 UtilityProcess 内部参数（args 必须为空数组）");
  }
  if (plan.kind === "electron" && plan.env?.ELECTRON_RUN_AS_NODE !== null) {
    errors.push("官方桌面端启动必须清除 ELECTRON_RUN_AS_NODE");
  }
  if (plan.kind === "web" && plan.cliInsideElectron && plan.env?.ELECTRON_RUN_AS_NODE !== "1") {
    errors.push("CLI-inside-Electron 计划必须设置 ELECTRON_RUN_AS_NODE=1");
  }
  if (plan.kind === "web" && !plan.args.some((arg) => !arg.startsWith("-"))) {
    errors.push("web 计划缺少入口脚本（args 中没有任何非 flag 项）");
  }
  if (plan.kind === "web" && !(Number.isInteger(plan.port) && (plan.port ?? 0) > 0)) {
    errors.push("web 模式需要合法端口（1-65535）");
  }
  if (!plan.scriptPath || !isAbsolute(plan.scriptPath)) errors.push("重启脚本路径必须是绝对路径");
  else if (!existsSync(plan.scriptPath)) errors.push(`重启脚本不存在：${plan.scriptPath}`);
  return { ok: errors.length === 0, errors };
}

/** No-BOM, atomic JSON write: a half-written plan must never be read as truth. */
export function writeJsonFile(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as T;
  } catch {
    return null;
  }
}

/** `pkgRoot/scripts/silent-restart.ps1`, resolved once so plan and handoff agree. */
export function resolveRestartScript(config: Record<string, unknown>): string {
  const root = asString(config.pkgRoot) || process.cwd();
  return join(root, "scripts", "silent-restart.ps1");
}
