/** Atomic configuration, Bearer token, pause flag, delivery log, and idempotency storage. */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateWebhookUrl } from "./auth.ts";
import {
  DEFAULT_NOTIFY,
  isValidWebhookUrl,
  maskToken,
  normalizeLanPort,
  normalizeLifeSessions,
  normalizeNotify,
  normalizeTargets,
} from "./store-helpers.ts";
import type { DeliveryLogItem, RemoteCommandResult, RemoteConfig } from "./types.ts";

export { isValidWebhookUrl, maskToken };

const MAX_DELIVERIES = 20;
const MAX_IDEMPOTENCY = 200;
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

export function pauseFilePath(workspaceDir: string): string {
  return join(workspaceDir, ".workbench", "paused");
}

export function isWorkspacePaused(workspaceDir: string): boolean {
  try {
    return existsSync(pauseFilePath(workspaceDir));
  } catch {
    return false;
  }
}

export function setWorkspacePaused(workspaceDir: string, paused: boolean, reason = ""): boolean {
  const file = pauseFilePath(workspaceDir);
  if (paused) {
    mkdirSync(dirname(file), { recursive: true });
    const line = `${new Date().toISOString()}${reason ? ` ${reason}` : ""}\n`;
    writeFileSync(file, line, "utf8");
    return true;
  }
  try {
    rmSync(file, { force: true });
  } catch {
    // Ignore missing file on unpause.
  }
  return false;
}

export class RemoteConfigStore {
  readonly filePath: string;
  private config: RemoteConfig;
  private lastMtimeMs = -1;
  private readonly deliveries: DeliveryLogItem[] = [];
  private readonly idempotency = new Map<string, { at: number; result: RemoteCommandResult }>();

  constructor(homeDir: string) {
    this.filePath = join(homeDir, "remote-commander.json");
    this.config = this.loadOrInit();
  }

  private syncFromDisk(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const mtime = statSync(this.filePath).mtimeMs;
      if (mtime !== this.lastMtimeMs) this.config = this.loadOrInit();
    } catch { /* keep memory copy */ }
  }

  private loadOrInit(): RemoteConfig {
    let parsed: Record<string, unknown> = {};
    let loadedFromDisk = false;
    if (existsSync(this.filePath)) {
      try {
        this.lastMtimeMs = statSync(this.filePath).mtimeMs;
        const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
          loadedFromDisk = true;
        }
      } catch {
        parsed = {};
      }
    }
    const existingToken = typeof parsed.token === "string" ? parsed.token.trim() : "";
    const token = existingToken || randomBytes(16).toString("hex");
    let webhookUrl = "";
    if (typeof parsed.webhookUrl === "string" && parsed.webhookUrl.trim()) {
      try { webhookUrl = validateWebhookUrl(parsed.webhookUrl); } catch { webhookUrl = ""; }
    }
    const feishuAllowedSenders = Array.isArray(parsed.feishuAllowedSenders)
      ? parsed.feishuAllowedSenders.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
      : undefined;
    let lanPort: number | undefined;
    try { lanPort = normalizeLanPort(parsed.lanPort); } catch { lanPort = undefined; }
    const errandRoleId = typeof parsed.errandRoleId === "string" && parsed.errandRoleId.trim() ? parsed.errandRoleId.trim() : undefined;
    const lifeSessions = normalizeLifeSessions(parsed.lifeSessions);
    const lastLifeMobileSessionId =
      typeof parsed.lastLifeMobileSessionId === "string" && parsed.lastLifeMobileSessionId.trim()
        ? parsed.lastLifeMobileSessionId.trim()
        : undefined;
    const hadLegacyLifeKeys = Boolean(
      parsed.lifeSessions &&
      typeof parsed.lifeSessions === "object" &&
      !Array.isArray(parsed.lifeSessions) &&
      Object.keys(parsed.lifeSessions as Record<string, unknown>).some((k) => k !== "default"),
    );
    const cfg: RemoteConfig = {
      version: 1,
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : false,
      targets: normalizeTargets(parsed.targets),
      webhookUrl,
      webhookSecret: typeof parsed.webhookSecret === "string" ? parsed.webhookSecret : "",
      notify: normalizeNotify(parsed.notify, DEFAULT_NOTIFY),
      token,
      ...(feishuAllowedSenders?.length ? { feishuAllowedSenders } : {}),
      ...(lanPort !== undefined ? { lanPort } : {}),
      ...(errandRoleId ? { errandRoleId } : {}),
      ...(lifeSessions ? { lifeSessions } : {}),
      ...(lastLifeMobileSessionId ? { lastLifeMobileSessionId } : {}),
      updatedAt: typeof parsed.updatedAt === "string" && parsed.updatedAt ? parsed.updatedAt : new Date().toISOString(),
    };
    if (!loadedFromDisk || !existingToken || hadLegacyLifeKeys) {
      this.saveConfig(cfg);
    }
    return cfg;
  }

  private saveConfig(cfg: RemoteConfig): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    renameSync(tmp, this.filePath);
    try { this.lastMtimeMs = statSync(this.filePath).mtimeMs; } catch { /* ignore */ }
  }

  getConfig(): RemoteConfig {
    this.syncFromDisk();
    return {
      ...this.config,
      targets: this.config.targets.map((t) => ({ ...t })),
      notify: { ...this.config.notify },
      ...(this.config.feishuAllowedSenders ? { feishuAllowedSenders: [...this.config.feishuAllowedSenders] } : {}),
      ...(this.config.lifeSessions ? { lifeSessions: { ...this.config.lifeSessions } } : {}),
    };
  }

  updateConfig(patch: {
    enabled?: unknown;
    targets?: unknown;
    webhookUrl?: unknown;
    webhookSecret?: unknown;
    notify?: unknown;
    feishuAllowedSenders?: unknown;
    lanPort?: unknown;
    errandRoleId?: unknown;
  }): RemoteConfig {
    this.syncFromDisk();
    const cur = this.config;
    let webhookUrl = cur.webhookUrl;
    if (typeof patch.webhookUrl === "string") {
      webhookUrl = validateWebhookUrl(patch.webhookUrl);
    }
    const feishuAllowedSenders = patch.feishuAllowedSenders !== undefined
      ? (Array.isArray(patch.feishuAllowedSenders)
          ? patch.feishuAllowedSenders.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
          : undefined)
      : cur.feishuAllowedSenders;
    const lanPort = patch.lanPort !== undefined ? normalizeLanPort(patch.lanPort) : cur.lanPort;
    const errandRoleId = patch.errandRoleId !== undefined
      ? (typeof patch.errandRoleId === "string" && patch.errandRoleId.trim() ? patch.errandRoleId.trim() : undefined)
      : cur.errandRoleId;
    const next: RemoteConfig = {
      version: 1,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
      targets: patch.targets !== undefined ? normalizeTargets(patch.targets) : cur.targets.map((t) => ({ ...t })),
      webhookUrl,
      webhookSecret: typeof patch.webhookSecret === "string" ? patch.webhookSecret.trim() : cur.webhookSecret,
      notify: patch.notify !== undefined ? normalizeNotify(patch.notify, cur.notify) : { ...cur.notify },
      token: cur.token,
      ...(feishuAllowedSenders?.length ? { feishuAllowedSenders } : {}),
      ...(lanPort !== undefined ? { lanPort } : {}),
      ...(errandRoleId ? { errandRoleId } : {}),
      ...(cur.lifeSessions ? { lifeSessions: { ...cur.lifeSessions } } : {}),
      ...(cur.lastLifeMobileSessionId ? { lastLifeMobileSessionId: cur.lastLifeMobileSessionId } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.saveConfig(next);
    this.config = next;
    return this.getConfig();
  }

  getLifeSessionId(_mobileSessionId?: string): string {
    this.syncFromDisk();
    return this.config.lifeSessions?.default || "";
  }

  setLifeSessionId(_mobileSessionId: string | undefined, dshSessionId: string): void {
    this.syncFromDisk();
    const sid = dshSessionId.trim();
    if (!sid) return;
    const next: RemoteConfig = { ...this.config, lifeSessions: { default: sid }, updatedAt: new Date().toISOString() };
    this.saveConfig(next);
    this.config = next;
  }

  getLastLifeMobileSessionId(): string {
    this.syncFromDisk();
    return this.config.lastLifeMobileSessionId || "";
  }

  setLastLifeMobileSessionId(mobileSessionId?: string): void {
    this.syncFromDisk();
    const clean = typeof mobileSessionId === "string" ? mobileSessionId.trim() : "";
    if (!clean || clean === this.config.lastLifeMobileSessionId) return;
    const next: RemoteConfig = { ...this.config, lastLifeMobileSessionId: clean, updatedAt: new Date().toISOString() };
    this.saveConfig(next);
    this.config = next;
  }

  revealToken(): string {
    this.syncFromDisk();
    return this.config.token;
  }

  rotateToken(): string {
    this.syncFromDisk();
    const token = randomBytes(16).toString("hex");
    const next: RemoteConfig = {
      ...this.config,
      token,
      updatedAt: new Date().toISOString(),
    };
    this.saveConfig(next);
    this.config = next;
    return token;
  }

  verifyToken(candidate: string): boolean {
    this.syncFromDisk();
    const clean = candidate.trim();
    const expected = this.config.token;
    if (!clean || !expected) return false;
    const a = Buffer.from(clean, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  recordDelivery(item: DeliveryLogItem): void {
    this.deliveries.unshift(item);
    if (this.deliveries.length > MAX_DELIVERIES) {
      this.deliveries.length = MAX_DELIVERIES;
    }
  }

  getRecentDeliveries(): DeliveryLogItem[] {
    return this.deliveries.map((d) => ({ ...d }));
  }

  getCachedCommand(key: string): RemoteCommandResult | undefined {
    const clean = key.trim();
    if (!clean) return undefined;
    const hit = this.idempotency.get(clean);
    if (!hit) return undefined;
    if (Date.now() - hit.at > IDEMPOTENCY_TTL_MS) {
      this.idempotency.delete(clean);
      return undefined;
    }
    return {
      ...hit.result,
      mode: "duplicate",
    };
  }

  rememberCommand(key: string, result: RemoteCommandResult): void {
    const clean = key.trim();
    if (!clean) return;
    if (this.idempotency.size >= MAX_IDEMPOTENCY) {
      const oldest = this.idempotency.keys().next().value;
      if (oldest) this.idempotency.delete(oldest);
    }
    this.idempotency.set(clean, { at: Date.now(), result });
  }
}
