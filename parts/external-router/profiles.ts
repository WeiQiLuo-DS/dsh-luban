import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { buildChildProxyEnv } from "./proxy-env.ts";

const execFileAsync = promisify(execFile);

export type CliProtocol = "acp-stdio" | "agy-stream-json" | "claude-stream-json";

const PROCESS_KILL_RE = /(stop-process|taskkill|tskill|pkill|killall|\bkill\b|wmic\s+process.*delete)/i;

/** Shared unconditional process-kill detector enforcing human approval before killing software. */
export function isProcessKillCommand(text: string): boolean {
  return PROCESS_KILL_RE.test(text);
}

export interface CliModelEntry {
  id: string;
  name: string;
  description?: string;
  contextWindow?: number;
  maxTokens?: number;
}

export interface CliRouterProfile {
  /** DSH LLM provider id, e.g. "external-agy". */
  id: string;
  /** Human-readable provider label shown in DSH model picker. */
  name: string;
  /** Absolute path or executable name on PATH. */
  binary: string;
  /** Persistent streaming NDJSON wire protocol. */
  protocol: CliProtocol;
  /** Execution mode passed to CLI (e.g. "auto" for agy). */
  mode?: string;
  /** Extra CLI flags appended on spawn. */
  extraArgs?: string[];
  /** Optional static model catalog; if omitted, discovered dynamically when supported. */
  models?: CliModelEntry[];
  /** Optional badge shown next to each model in DSH picker. */
  badgeText?: string;
  /** Whether to auto-wire workspace MCP config for dsh-workbench-v2. */
  wireWorkbenchMcp?: boolean;
}

const DEFAULT_AGY_FALLBACK_MODELS: CliModelEntry[] = [
  { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)", description: "Antigravity CLI 免API 旗舰推理路由" },
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", description: "Antigravity CLI 免API 强推理路由" },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)", description: "Antigravity CLI 免API 架构路由" },
  { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)", description: "Antigravity CLI 免API 均衡路由" },
  { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", description: "Antigravity CLI 快速路由" },
];

const DEFAULT_CLAUDE_MODELS: CliModelEntry[] = [
  { id: "opus", name: "Claude Opus (CLI)", description: "Claude Code CLI 订阅直连" },
  { id: "sonnet", name: "Claude Sonnet (CLI)", description: "Claude Code CLI 订阅直连" },
];

function findOnPath(names: string[]): string | null {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const sep = process.platform === "win32" ? ";" : ":";
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = join(trimmed, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Locate the official `agy` CLI binary without shelling out. */
export function resolveAgyBinary(): string | null {
  const envBin = process.env.DSH_AGY_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    candidates.push(join(localApp, "agy", "bin", "agy.exe"));
    candidates.push(join(homedir(), ".local", "bin", "agy.exe"));
  } else {
    candidates.push(join(homedir(), ".local", "bin", "agy"));
    candidates.push("/usr/local/bin/agy");
    candidates.push("/opt/homebrew/bin/agy");
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return findOnPath(process.platform === "win32" ? ["agy.exe", "agy.cmd"] : ["agy"]);
}

/** Locate Claude Code CLI if installed locally. */
export function resolveClaudeBinary(): string | null {
  const envBin = process.env.DSH_CLAUDE_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  return findOnPath(process.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"]);
}

function normalizeUserProfile(raw: unknown): CliRouterProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : id;
  const binary = typeof obj.binary === "string" ? obj.binary.trim() : "";
  const protocol: CliProtocol =
    obj.protocol === "claude-stream-json"
      ? "claude-stream-json"
      : obj.protocol === "agy-stream-json"
        ? "agy-stream-json"
        : "acp-stdio";
  if (!id || !binary) return null;
  const models = Array.isArray(obj.models)
    ? obj.models
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object"))
        .map((m) => ({
          id: typeof m.id === "string" ? m.id.trim() : "",
          name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : String(m.id ?? ""),
          ...(typeof m.description === "string" ? { description: m.description } : {}),
          ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
          ...(typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}),
        }))
        .filter((m) => m.id.length > 0)
    : undefined;
  return {
    id,
    name: name || id,
    binary,
    protocol,
    ...(typeof obj.mode === "string" && obj.mode.trim() ? { mode: obj.mode.trim() } : {}),
    ...(Array.isArray(obj.extraArgs) ? { extraArgs: obj.extraArgs.filter((x): x is string => typeof x === "string") } : {}),
    ...(models && models.length > 0 ? { models } : {}),
    ...(typeof obj.badgeText === "string" ? { badgeText: obj.badgeText } : {}),
    wireWorkbenchMcp: obj.wireWorkbenchMcp !== false,
  };
}

/** Auto-detect installed local agent CLIs and merge any user-configured profiles. */
export function discoverLocalCliProfiles(userConfigured?: unknown): CliRouterProfile[] {
  const byId = new Map<string, CliRouterProfile>();
  const agyBin = resolveAgyBinary();
  if (agyBin) {
    byId.set("external-agy", {
      id: "external-agy",
      name: "Antigravity ACP (免API)",
      binary: agyBin,
      protocol: "acp-stdio",
      extraArgs: ["acp", "--stdio"],
      badgeText: "ACP·免API",
      wireWorkbenchMcp: true,
    });
  }
  const claudeBin = resolveClaudeBinary();
  if (claudeBin) {
    byId.set("external-claude", {
      id: "external-claude",
      name: "Claude Code CLI (订阅直连)",
      binary: claudeBin,
      protocol: "claude-stream-json",
      models: DEFAULT_CLAUDE_MODELS,
      badgeText: "CLI",
      wireWorkbenchMcp: true,
    });
  }
  if (Array.isArray(userConfigured)) {
    for (const raw of userConfigured) {
      const p = normalizeUserProfile(raw);
      if (p) byId.set(p.id, p);
    }
  }
  return [...byId.values()];
}

const MODEL_DISCOVERY_KEY = Symbol.for("dsh-workbench-v2.model-discovery-cache");
type DiscoveryBag = { cache: Map<string, { expiresAt: number; models: CliModelEntry[] }>; inFlight: Map<string, Promise<CliModelEntry[]>> };
const discoveryState: DiscoveryBag = ((globalThis as Record<symbol, unknown>)[MODEL_DISCOVERY_KEY] as DiscoveryBag | undefined) ??
  (((globalThis as Record<symbol, unknown>)[MODEL_DISCOVERY_KEY] = { cache: new Map(), inFlight: new Map() }) as DiscoveryBag);
const { cache: modelCache, inFlight: inFlightDiscovery } = discoveryState;
const MODEL_CACHE_TTL_MS = 5 * 60_000;
const FALLBACK_CACHE_TTL_MS = 15_000;

/** Parse `agy models` tab-separated output (`slug\tDisplay Name`). */
export function parseAgyModelsOutput(stdout: string): CliModelEntry[] {
  const seen = new Set<string>();
  const models: CliModelEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\t+/);
    const id = (parts[0] ?? "").trim();
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = (parts[1] ?? id).trim() || id;
    models.push({ id, name, description: "Antigravity CLI 本地账号直连（免海外 API Key）" });
  }
  return models;
}

/** Discover available models with singleflight dedup + TTL cache (prevents process storms). */
export async function discoverProfileModels(profile: CliRouterProfile): Promise<CliModelEntry[]> {
  if (profile.models && profile.models.length > 0) return profile.models;
  const cached = modelCache.get(profile.id);
  if (cached && Date.now() < cached.expiresAt) return cached.models;
  const pending = inFlightDiscovery.get(profile.id);
  if (pending) return pending;
  if (profile.protocol === "acp-stdio" || profile.protocol === "agy-stream-json") {
    if (profile.id === "external-agy" || /agy(\.exe|\.cmd)?$/i.test(profile.binary)) {
      const job = (async (): Promise<CliModelEntry[]> => {
        try {
          const { stdout } = await execFileAsync(profile.binary, ["models"], {
            timeout: 25_000,
            windowsHide: true,
            shell: /\.cmd$/i.test(profile.binary),
            env: buildChildProxyEnv(),
            encoding: "utf8",
          });
          const parsed = parseAgyModelsOutput(stdout);
          if (parsed.length > 0) {
            modelCache.set(profile.id, { expiresAt: Date.now() + MODEL_CACHE_TTL_MS, models: parsed });
            return parsed;
          }
        } catch { /* fallback below */ }
        modelCache.set(profile.id, { expiresAt: Date.now() + FALLBACK_CACHE_TTL_MS, models: DEFAULT_AGY_FALLBACK_MODELS });
        return DEFAULT_AGY_FALLBACK_MODELS;
      })().finally(() => { inFlightDiscovery.delete(profile.id); });
      inFlightDiscovery.set(profile.id, job);
      return job;
    }
    return [{ id: "default", name: `${profile.name} (Default)`, description: "通用 ACP 引擎默认模型" }];
  }
  return DEFAULT_CLAUDE_MODELS;
}

/** Resolve real Node.js binary (never Electron's `DeepSeek Harness.exe` process.execPath). */
export function resolveNodeBinary(): string {
  const found = findOnPath(process.platform === "win32" ? ["node.exe"] : ["node"]);
  if (found) return found;
  const base = process.execPath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (base === "node" || base === "node.exe") return process.execPath;
  return "node";
}

/** Wire dsh-workbench-v2's stdio MCP bridge into legacy non-ACP Antigravity CLI config. */
export function ensureWorkbenchMcpConfig(
  bridgeScriptPath: string,
  configPath = join(homedir(), ".gemini", "config", "mcp_config.json"),
): string | null {
  if (!bridgeScriptPath || !existsSync(bridgeScriptPath)) return null;
  try {
    const cfgPath = resolve(configPath);
    let doc: Record<string, unknown> = {};
    if (existsSync(cfgPath)) {
      const raw = readFileSync(cfgPath, "utf8").trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
          else return null;
        } catch {
          return null; // Never overwrite malformed user config.
        }
      }
    }
    const servers =
      doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
        ? { ...(doc.mcpServers as Record<string, unknown>) }
        : {};
    const desired = {
      command: resolveNodeBinary(),
      args: [resolve(bridgeScriptPath)],
    };
    const prev = servers["dsh-workbench-v2"] as Record<string, unknown> | undefined;
    if (prev && prev.command === desired.command && JSON.stringify(prev.args) === JSON.stringify(desired.args)) {
      return cfgPath;
    }
    servers["dsh-workbench-v2"] = desired;
    mkdirSync(dirname(cfgPath), { recursive: true });
    const tmp = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...doc, mcpServers: servers }, null, 2) + "\n", "utf8");
    renameSync(tmp, cfgPath);
    return cfgPath;
  } catch {
    return null;
  }
}

/** Default safe allow rules for headless Antigravity CLI routing inside DSH. */
export const AGY_HEADLESS_ALLOW_RULES = [
  "mcp(dsh-workbench-v2/*)",
  "read_file(*)",
  "read_url(*)",
  "command(*)",
] as const;

/**
 * Unconditional deny rule (Deny > Allow in Antigravity CLI) enforcing the user's red line:
 * never kill/terminate user software processes without explicit human approval.
 */
export const AGY_PROCESS_KILL_DENY_RULES = [
  "command(regex:(?i).*(stop-process|taskkill|tskill|pkill|killall|\\bkill\\b|wmic\\s+process.*delete).*) ",
].map((s) => s.trim());

/**
 * Non-destructively ensure headless Antigravity CLI has the required `permissions.allow`
 * rules (workbench MCP, file read, web read, commands) paired with unconditional
 * `permissions.deny` blocking process-killing commands (Deny > Allow).
 */
export function ensureAgyMcpAllowRule(
  settingsPath = join(homedir(), ".gemini", "antigravity-cli", "settings.json"),
): boolean {
  try {
    let doc: Record<string, unknown> = {};
    if (existsSync(settingsPath)) {
      const raw = readFileSync(settingsPath, "utf8").trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
        else return false;
      }
    }
    const perms =
      doc.permissions && typeof doc.permissions === "object" && !Array.isArray(doc.permissions)
        ? { ...(doc.permissions as Record<string, unknown>) }
        : {};
    const allow = Array.isArray(perms.allow) ? [...perms.allow] : [];
    const deny = Array.isArray(perms.deny) ? [...perms.deny] : [];
    let changed = false;
    for (const r of AGY_HEADLESS_ALLOW_RULES) {
      if (!allow.includes(r)) { allow.push(r); changed = true; }
    }
    for (const r of AGY_PROCESS_KILL_DENY_RULES) {
      if (!deny.includes(r)) { deny.push(r); changed = true; }
    }
    if (!changed) return true;
    perms.allow = allow;
    perms.deny = deny;
    mkdirSync(dirname(settingsPath), { recursive: true });
    const tmp = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...doc, permissions: perms }, null, 2) + "\n", "utf8");
    renameSync(tmp, settingsPath);
    return true;
  } catch {
    return false;
  }
}
