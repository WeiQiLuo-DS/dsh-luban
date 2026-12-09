import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { resolveWorkbenchHome } from "../../core/contracts.ts";
import type { CliModelEntry, CliRouterProfile } from "./profiles.ts";
import { buildChildProxyEnv } from "./proxy-env.ts";

const execFileAsync = promisify(execFile);

interface StoredProfileModels {
  binary: string;
  models: CliModelEntry[];
  updatedAt: string;
  imageSupported?: boolean;
}

export type AcpModelsStore = Record<string, StoredProfileModels>;

const storesByHome = new Map<string, AcpModelsStore>();
const inFlightProbes = new Map<string, Promise<CliModelEntry[]>>();

export function neutralDefaultModel(profile: Pick<CliRouterProfile, "name">): CliModelEntry {
  return {
    id: "default",
    name: `${profile.name}（默认模型）`,
    description: "首次建立 ACP 会话或点击刷新后自动同步可用模型",
  };
}

export function normalizeModelList(rawModels: unknown[]): CliModelEntry[] {
  const seen = new Set<string>();
  const out: CliModelEntry[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const rawId = typeof m.id === "string" ? m.id : typeof m.modelId === "string" ? m.modelId : "";
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawName = typeof m.name === "string" && m.name.trim() ? m.name.trim() : id;
    out.push({
      id,
      name: rawName,
      ...(typeof m.description === "string" && m.description.trim() ? { description: m.description.trim() } : {}),
      ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
      ...(typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}),
    });
  }
  return out;
}

/** Load `<homeDir>/acp-models.json` synchronously once into the zero-polling memory cache. */
export function initModelCache(homeDir?: string): AcpModelsStore {
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const existing = storesByHome.get(resolvedHome);
  if (existing) return existing;
  const filePath = join(resolvedHome, "acp-models.json");
  let loaded: AcpModelsStore = {};
  if (existsSync(filePath)) {
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) loaded = raw as AcpModelsStore;
    } catch { /* ignore malformed cache */ }
  }
  storesByHome.set(resolvedHome, loaded);
  return loaded;
}

function writeModelStore(resolvedHome: string, store: AcpModelsStore): void {
  try {
    const filePath = join(resolvedHome, "acp-models.json");
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch { /* best-effort persistence */ }
}

/** Update the in-memory and disk model catalog for a profile (e.g. from ACP `session/new`). */
export function updateCachedModels(
  homeDir: string | undefined,
  profileId: string,
  binary: string,
  rawModels: unknown[],
  imageSupported?: boolean,
): CliModelEntry[] {
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const store = initModelCache(resolvedHome);
  const existing = store[profileId];
  const models = normalizeModelList(rawModels);
  const imgCap = imageSupported ?? (existing?.binary === binary ? existing.imageSupported : undefined);
  store[profileId] = {
    binary,
    models,
    updatedAt: new Date().toISOString(),
    ...(imgCap !== undefined ? { imageSupported: imgCap } : {}),
  };
  writeModelStore(resolvedHome, store);
  return models;
}

/** Cache negotiated ACP promptCapabilities.image for listModels/resolveModel. */
export function updateCachedCapabilities(
  homeDir: string | undefined,
  profileId: string,
  binary: string,
  imageSupported: boolean,
): void {
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const store = initModelCache(resolvedHome);
  const existing = store[profileId];
  store[profileId] = {
    binary,
    models: existing?.binary === binary ? existing.models : [],
    updatedAt: new Date().toISOString(),
    imageSupported,
  };
  writeModelStore(resolvedHome, store);
}

/** Read cached or profile-declared image modality support (`undefined` before first handshake). */
export function getCachedImageSupport(profile: CliRouterProfile, homeDir?: string): boolean | undefined {
  if (typeof profile.imageSupported === "boolean") return profile.imageSupported;
  const store = initModelCache(resolveWorkbenchHome(homeDir));
  const cached = store[profile.id];
  return cached && cached.binary === profile.binary ? cached.imageSupported : undefined;
}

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

function isAgyProfile(profile: CliRouterProfile): boolean {
  return profile.id === "external-agy" || /agy(\.exe|\.cmd)?$/i.test(profile.binary);
}

async function probeAgyModels(profile: CliRouterProfile): Promise<CliModelEntry[]> {
  try {
    const { stdout } = await execFileAsync(profile.binary, ["models"], {
      timeout: 25_000,
      windowsHide: true,
      shell: /\.cmd$/i.test(profile.binary),
      env: buildChildProxyEnv(),
      encoding: "utf8",
    });
    return parseAgyModelsOutput(stdout);
  } catch {
    return [];
  }
}

/**
 * Return models for a profile with zero background polling:
 * - O(1) memory hit once loaded from `<homeDir>/acp-models.json`
 * - At most one single-flight lazy probe when neither memory nor disk has an entry yet.
 */
export async function discoverProfileModels(profile: CliRouterProfile, homeDir?: string): Promise<CliModelEntry[]> {
  if (profile.models && profile.models.length > 0) return profile.models;
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const store = initModelCache(resolvedHome);
  const cached = store[profile.id];
  if (cached && cached.binary === profile.binary && Array.isArray(cached.models)) {
    return cached.models.length > 0 ? cached.models : [neutralDefaultModel(profile)];
  }
  if (!isAgyProfile(profile)) return [neutralDefaultModel(profile)];

  const key = `${resolvedHome}::${profile.id}::${profile.binary}`;
  const pending = inFlightProbes.get(key);
  if (pending) return pending;

  const job = (async (): Promise<CliModelEntry[]> => {
    const parsed = await probeAgyModels(profile);
    updateCachedModels(resolvedHome, profile.id, profile.binary, parsed);
    return parsed.length > 0 ? parsed : [neutralDefaultModel(profile)];
  })().finally(() => {
    inFlightProbes.delete(key);
  });
  inFlightProbes.set(key, job);
  return job;
}

/** Manually refresh models for a profile on user request (bypasses existing cache). */
export async function refreshProfileModels(homeDir: string | undefined, profile: CliRouterProfile): Promise<CliModelEntry[]> {
  if (profile.models && profile.models.length > 0) return profile.models;
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const store = initModelCache(resolvedHome);
  if (isAgyProfile(profile)) {
    const parsed = await probeAgyModels(profile);
    if (parsed.length > 0) {
      updateCachedModels(resolvedHome, profile.id, profile.binary, parsed);
      return parsed;
    }
  }
  const cached = store[profile.id];
  if (cached && cached.binary === profile.binary && cached.models.length > 0) {
    return cached.models;
  }
  return [neutralDefaultModel(profile)];
}
