import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  discoverProfileModels,
  getCachedImageSupport,
  initModelCache,
  neutralDefaultModel,
  normalizeModelList,
  parseAgyModelsOutput,
  refreshProfileModels,
  updateCachedCapabilities,
  updateCachedModels,
} from "./model-cache.ts";

export {
  discoverProfileModels,
  getCachedImageSupport,
  initModelCache,
  neutralDefaultModel,
  parseAgyModelsOutput,
  refreshProfileModels,
  updateCachedCapabilities,
  updateCachedModels,
};

export type CliProtocol = "acp-stdio";

const PROCESS_KILL_RE = /(stop-process|\bspps\b|taskkill|tskill|pkill|killall|\bkill\b|wmic\s+process.*delete|\.kill\s*\()/i;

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
  /** Unified ACP over stdio protocol. */
  protocol: CliProtocol;
  /** Execution mode passed to CLI if applicable. */
  mode?: string;
  /** Extra CLI flags appended on spawn. */
  extraArgs?: string[];
  /** Optional static model catalog; if omitted, discovered dynamically when supported. */
  models?: CliModelEntry[];
  /** Optional badge shown next to each model in DSH picker. */
  badgeText?: string;
  /** Whether to auto-wire workspace MCP config for dsh-workbench-v2. */
  wireWorkbenchMcp?: boolean;
  /** Cached image modality capability negotiated via ACP `initialize`. */
  imageSupported?: boolean;
}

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

function resolveCliBinary(
  envVar: string,
  pathNames: string[],
  winCandidates: string[],
  unixCandidates: string[],
): string | null {
  const envBin = process.env[envVar]?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const candidates = process.platform === "win32" ? winCandidates : unixCandidates;
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return findOnPath(pathNames);
}

/** Locate the official `agy` CLI binary across GUI-stripped environments without shelling out. */
export function resolveAgyBinary(): string | null {
  const home = homedir();
  const localApp = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
  return resolveCliBinary(
    "DSH_AGY_BIN",
    process.platform === "win32" ? ["agy.exe", "agy.cmd"] : ["agy"],
    [
      join(localApp, "agy", "bin", "agy.exe"),
      join(localApp, "Programs", "agy", "agy.exe"),
      join(home, ".local", "bin", "agy.exe"),
      join(appData, "npm", "agy.cmd"),
    ],
    [
      join(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      join(home, ".npm-global", "bin", "agy"),
    ],
  );
}

/** Locate Claude Code / Claude ACP CLI across common Windows/macOS/Linux install paths. */
export function resolveClaudeBinary(): string | null {
  const home = homedir();
  const localApp = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
  return resolveCliBinary(
    "DSH_CLAUDE_BIN",
    process.platform === "win32" ? ["claude-agent-acp.cmd", "claude.exe", "claude.cmd"] : ["claude-agent-acp", "claude"],
    [
      join(appData, "npm", "claude-agent-acp.cmd"),
      join(appData, "npm", "claude.cmd"),
      join(appData, "npm", "claude.exe"),
      join(home, ".local", "bin", "claude.exe"),
      join(localApp, "Programs", "claude", "claude.exe"),
    ],
    [
      join(home, ".local", "bin", "claude-agent-acp"),
      join(home, ".local", "bin", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      join(home, ".npm-global", "bin", "claude"),
    ],
  );
}

function normalizeUserProfile(raw: unknown): CliRouterProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : id;
  const binary = typeof obj.binary === "string" ? obj.binary.trim() : "";
  if (!id || !binary) return null;
  const models = Array.isArray(obj.models) ? normalizeModelList(obj.models) : undefined;
  return {
    id,
    name: name || id,
    binary,
    protocol: "acp-stdio",
    ...(typeof obj.mode === "string" && obj.mode.trim() ? { mode: obj.mode.trim() } : {}),
    ...(Array.isArray(obj.extraArgs) ? { extraArgs: obj.extraArgs.filter((x): x is string => typeof x === "string") } : {}),
    ...(models && models.length > 0 ? { models } : {}),
    ...(typeof obj.badgeText === "string" ? { badgeText: obj.badgeText } : {}),
    wireWorkbenchMcp: obj.wireWorkbenchMcp !== false,
  };
}

/** Auto-detect installed local ACP CLIs and merge any user-configured profiles. */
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
      name: "Claude Code ACP",
      binary: claudeBin,
      protocol: "acp-stdio",
      extraArgs: /claude-agent-acp/i.test(claudeBin) ? [] : ["acp", "--stdio"],
      badgeText: "ACP",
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

/** Resolve real Node.js binary (never Electron's `DeepSeek Harness.exe` process.execPath). */
export function resolveNodeBinary(): string {
  const found = findOnPath(process.platform === "win32" ? ["node.exe"] : ["node"]);
  if (found) return found;
  const base = process.execPath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (base === "node" || base === "node.exe") return process.execPath;
  return "node";
}
