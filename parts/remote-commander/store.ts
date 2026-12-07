/** Atomic configuration, Bearer token, pause flag, delivery log, and idempotency storage. */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  DeliveryLogItem,
  RemoteCommandResult,
  RemoteConfig,
  RemoteNotifyPrefs,
  RemoteTargetBinding,
} from "./types.ts";

const DEFAULT_NOTIFY: RemoteNotifyPrefs = {
  questions: true,
  qaReviews: true,
  alerts: true,
  restart: true,
};

const MAX_DELIVERIES = 20;
const MAX_IDEMPOTENCY = 200;
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

export function maskToken(token: string): string {
  const clean = token.trim();
  if (!clean) return "";
  return clean.length <= 4 ? "••••" : `••••${clean.slice(-4)}`;
}

export function isValidWebhookUrl(raw: string): boolean {
  const clean = raw.trim();
  if (!clean) return true;
  try {
    const parsed = new URL(clean);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeTargets(raw: unknown): RemoteTargetBinding[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RemoteTargetBinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const botId = typeof rec.botId === "string" ? rec.botId.trim() : "";
    const targetId = typeof rec.targetId === "string" ? rec.targetId.trim() : "";
    if (!botId || !targetId) continue;
    const key = `${botId}::${targetId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const channel = typeof rec.channel === "string" && rec.channel.trim() ? rec.channel.trim() : undefined;
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
    const feishuIntake = typeof rec.feishuIntake === "boolean" ? rec.feishuIntake : undefined;
    out.push({
      botId,
      targetId,
      ...(channel ? { channel } : {}),
      ...(label ? { label } : {}),
      ...(feishuIntake !== undefined ? { feishuIntake } : {}),
    });
  }
  return out;
}

function normalizeNotify(raw: unknown, fallback: RemoteNotifyPrefs): RemoteNotifyPrefs {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    questions: typeof rec.questions === "boolean" ? rec.questions : fallback.questions,
    qaReviews: typeof rec.qaReviews === "boolean" ? rec.qaReviews : fallback.qaReviews,
    alerts: typeof rec.alerts === "boolean" ? rec.alerts : fallback.alerts,
    restart: typeof rec.restart === "boolean" ? rec.restart : fallback.restart,
  };
}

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
  private readonly deliveries: DeliveryLogItem[] = [];
  private readonly idempotency = new Map<string, { at: number; result: RemoteCommandResult }>();

  constructor(homeDir: string) {
    this.filePath = join(homeDir, "remote-commander.json");
    this.config = this.loadOrInit();
  }

  private loadOrInit(): RemoteConfig {
    let parsed: Record<string, unknown> = {};
    let loadedFromDisk = false;
    if (existsSync(this.filePath)) {
      try {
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
    const webhookUrl =
      typeof parsed.webhookUrl === "string" && isValidWebhookUrl(parsed.webhookUrl)
        ? parsed.webhookUrl.trim()
        : "";
    const cfg: RemoteConfig = {
      version: 1,
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : false,
      targets: normalizeTargets(parsed.targets),
      webhookUrl,
      webhookSecret: typeof parsed.webhookSecret === "string" ? parsed.webhookSecret : "",
      notify: normalizeNotify(parsed.notify, DEFAULT_NOTIFY),
      token,
      updatedAt: typeof parsed.updatedAt === "string" && parsed.updatedAt ? parsed.updatedAt : new Date().toISOString(),
    };
    if (!loadedFromDisk || !existingToken) {
      this.saveConfig(cfg);
    }
    return cfg;
  }

  private saveConfig(cfg: RemoteConfig): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    renameSync(tmp, this.filePath);
  }

  getConfig(): RemoteConfig {
    return {
      ...this.config,
      targets: this.config.targets.map((t) => ({ ...t })),
      notify: { ...this.config.notify },
    };
  }

  updateConfig(patch: {
    enabled?: unknown;
    targets?: unknown;
    webhookUrl?: unknown;
    webhookSecret?: unknown;
    notify?: unknown;
  }): RemoteConfig {
    const cur = this.config;
    let webhookUrl = cur.webhookUrl;
    if (typeof patch.webhookUrl === "string") {
      if (!isValidWebhookUrl(patch.webhookUrl)) {
        throw new Error("推送地址格式不对，请填写以 http:// 或 https:// 开头的完整网址（或留空）。");
      }
      webhookUrl = patch.webhookUrl.trim();
    }
    const next: RemoteConfig = {
      version: 1,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
      targets: patch.targets !== undefined ? normalizeTargets(patch.targets) : cur.targets.map((t) => ({ ...t })),
      webhookUrl,
      webhookSecret: typeof patch.webhookSecret === "string" ? patch.webhookSecret.trim() : cur.webhookSecret,
      notify: patch.notify !== undefined ? normalizeNotify(patch.notify, cur.notify) : { ...cur.notify },
      token: cur.token,
      updatedAt: new Date().toISOString(),
    };
    this.saveConfig(next);
    this.config = next;
    return this.getConfig();
  }

  revealToken(): string {
    return this.config.token;
  }

  rotateToken(): string {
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
