/** Pure normalization & validation helpers for RemoteConfigStore. */
import type { RemoteNotifyPrefs, RemoteTargetBinding } from "./types.ts";

export const LEGACY_PRIMARY_LIFE_SESSION_ID = "session-23a627cb-6fad-4d2b-9c27-78d54fa9368f";

export const DEFAULT_NOTIFY: RemoteNotifyPrefs = {
  questions: true,
  qaReviews: true,
  alerts: true,
  restart: true,
};

export function normalizeLifeSessions(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>)
    .map(([k, v]) => [k.trim(), typeof v === "string" ? v.trim() : ""] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0);
  if (entries.length === 0) return undefined;
  const def = entries.find(([k]) => k === "default")?.[1];
  const legacy = entries.find(([, v]) => v === LEGACY_PRIMARY_LIFE_SESSION_ID)?.[1];
  const picked = def || legacy || entries[entries.length - 1][1];
  return picked ? { default: picked } : undefined;
}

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

export function normalizeTargets(raw: unknown): RemoteTargetBinding[] {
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

export function normalizeNotify(raw: unknown, fallback: RemoteNotifyPrefs): RemoteNotifyPrefs {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    questions: typeof rec.questions === "boolean" ? rec.questions : fallback.questions,
    qaReviews: typeof rec.qaReviews === "boolean" ? rec.qaReviews : fallback.qaReviews,
    alerts: typeof rec.alerts === "boolean" ? rec.alerts : fallback.alerts,
    restart: typeof rec.restart === "boolean" ? rec.restart : fallback.restart,
  };
}

export function normalizeLanPort(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || (raw !== 0 && (raw < 1024 || raw > 65535))) {
    throw new Error("lanPort 必须是 0 或 1024..65535 之间的整数");
  }
  return raw;
}
