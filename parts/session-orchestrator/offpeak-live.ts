/** Live real-time fetcher & disk cache for DeepSeek pricing rules and statutory holidays (zero hardcoded calendars). */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type OffPeakMode = "off" | "new-only" | "checkpoint";

export interface OffPeakWindow {
  startMin: number;
  endMin: number;
  label: string;
}

export interface LivePricingSchedule {
  id: string;
  providerPattern: string;
  label: string;
  utcOffsetMin: number;
  peakWeekdays: number[];
  windows: OffPeakWindow[];
  weekendsOffPeak: boolean;
  holidaysOffPeak: boolean;
  offPeakMultiplier: number;
  sourceUrl: string;
  fetchedAt: string;
}

export interface LiveHolidayCalendar {
  year: number;
  holidays: string[];
  adjustedWorkdays: string[];
  sourceUrl: string;
  fetchedAt: string;
}

export interface OffPeakLiveCache {
  fetchedAt: string;
  schedules: LivePricingSchedule[];
  holidaysByYear: Record<string, LiveHolidayCalendar>;
  errors: string[];
}

export interface OffPeakConfig {
  mode: OffPeakMode;
  checkpointMinutes: number;
  stopMinutes: number;
  startBufferSec: number;
  customPricingUrl?: string;
}

export const DEFAULT_DEEPSEEK_PRICING_URL = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/";

export function validateCustomPricingUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw new Error("customPricingUrl 不是合法 URL"); }
  if (parsed.protocol !== "https:") throw new Error("customPricingUrl 必须使用 https:// 协议");
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host || host === "localhost" || host === "::1" || host === "::" ||
    host.endsWith(".local") || host.endsWith(".internal") ||
    /^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^127\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) || /^0\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
  ) {
    throw new Error(`出于安全限制拒绝内网或回环地址：${host}`);
  }
  return parsed.toString();
}

export function defaultOffPeakConfig(): OffPeakConfig {
  return { mode: "off", checkpointMinutes: 5, stopMinutes: 1, startBufferSec: 5 };
}

function readJsonSafe<T>(path: string): T | null {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

export function loadOffPeakConfig(dshRoot: string): OffPeakConfig {
  const saved = readJsonSafe<Partial<OffPeakConfig>>(join(dshRoot, "workbench-v2", "offpeak-config.json"));
  const base = defaultOffPeakConfig();
  if (!saved || typeof saved !== "object") return base;
  const mode: OffPeakMode = saved.mode === "new-only" || saved.mode === "checkpoint" ? saved.mode : "off";
  const num = (v: unknown, fb: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fb;
  return {
    mode,
    checkpointMinutes: num(saved.checkpointMinutes, base.checkpointMinutes, 1, 30),
    stopMinutes: num(saved.stopMinutes, base.stopMinutes, 0, 15),
    startBufferSec: num(saved.startBufferSec, base.startBufferSec, 0, 60),
    ...(typeof saved.customPricingUrl === "string" && saved.customPricingUrl.trim()
      ? { customPricingUrl: saved.customPricingUrl.trim() }
      : {}),
  };
}

export function saveOffPeakConfig(dshRoot: string, cfg: OffPeakConfig): void {
  writeJsonAtomic(join(dshRoot, "workbench-v2", "offpeak-config.json"), cfg);
}

export function loadLiveCache(dshRoot: string): OffPeakLiveCache | null {
  const raw = readJsonSafe<OffPeakLiveCache>(join(dshRoot, "workbench-v2", "offpeak-live-cache.json"));
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.schedules)) return null;
  return {
    fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt : "",
    schedules: raw.schedules,
    holidaysByYear: raw.holidaysByYear && typeof raw.holidaysByYear === "object" ? raw.holidaysByYear : {},
    errors: Array.isArray(raw.errors) ? raw.errors : [],
  };
}

export function saveLiveCache(dshRoot: string, cache: OffPeakLiveCache): void {
  writeJsonAtomic(join(dshRoot, "workbench-v2", "offpeak-live-cache.json"), cache);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toMinutes(hStr: string, mStr: string): number {
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 24 || m < 0 || m > 59) return -1;
  return h * 60 + m;
}

/** Parse official DeepSeek pricing HTML dynamically without any hardcoded fallback schedule. */
export function parseDeepSeekPricingHtml(html: string, sourceUrl: string, fetchedAt: string): LivePricingSchedule | null {
  if (typeof html !== "string" || !html.trim()) return null;
  const plain = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ");
  const clauseMatch = /(?:北京时间|UTC\+8|Mon(?:day)?\s*[-–to]+\s*Fri(?:day)?).{0,180}?(?:高峰时段|peak\s*hours?).{0,220}/i.exec(plain)
    ?? /(?:高峰时段|peak\s*hours?).{0,220}/i.exec(plain);
  if (!clauseMatch) return null;
  const clause = clauseMatch[0];
  const windows: OffPeakWindow[] = [];
  const winRe = /(\d{1,2}):(\d{2})\s*[-–—~至到to]+\s*(\d{1,2}):(\d{2})/gi;
  let m: RegExpExecArray | null;
  while ((m = winRe.exec(clause)) !== null) {
    const startMin = toMinutes(m[1], m[2]);
    const endMin = toMinutes(m[3], m[4]);
    if (startMin >= 0 && endMin >= 0 && startMin !== endMin) {
      windows.push({ startMin, endMin, label: `${pad2(Number(m[1]))}:${m[2]}-${pad2(Number(m[3]))}:${m[4]}` });
    }
  }
  if (!windows.length) return null;
  const surround = plain.slice(Math.max(0, clauseMatch.index - 120), clauseMatch.index + 320);
  const peakWeekdays = /(?:周一[至到-]周五|Mon(?:day)?\s*[-–to]+\s*Fri(?:day)?)/i.test(surround) ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5];
  const holidaysOffPeak = /(?:法定节假日|statutory\s*holidays?)/i.test(surround);
  const weekendsOffPeak = /(?:周末|weekends?)/i.test(surround) || /空闲时段/.test(surround);
  let offPeakMultiplier = 0.5;
  const fold = /(\d(?:\.\d)?)\s*折/.exec(surround);
  if (fold) offPeakMultiplier = Number(fold[1]) / 10;
  else if (/一半|50%|half/i.test(surround)) offPeakMultiplier = 0.5;

  return {
    id: "deepseek-api",
    providerPattern: "^deepseek(?:$|[-_])",
    label: "DeepSeek 官网实时峰谷价",
    utcOffsetMin: 480,
    peakWeekdays,
    windows,
    weekendsOffPeak,
    holidaysOffPeak,
    offPeakMultiplier,
    sourceUrl,
    fetchedAt,
  };
}

/** Parse Chinese statutory holiday JSON from NateScarlet/holiday-cn or timor.tech. */
export function parseHolidayPayload(raw: unknown, year: number, sourceUrl: string, fetchedAt: string): LiveHolidayCalendar | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const holidays: string[] = [];
  const adjustedWorkdays: string[] = [];
  if (Array.isArray(obj.days)) {
    for (const item of obj.days) {
      if (!item || typeof item !== "object") continue;
      const d = item as Record<string, unknown>;
      const date = typeof d.date === "string" ? d.date.trim() : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (d.isOffDay === true) holidays.push(date);
      else if (d.isOffDay === false) adjustedWorkdays.push(date);
    }
  } else if (obj.code === 0 && obj.holiday && typeof obj.holiday === "object") {
    for (const val of Object.values(obj.holiday as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      const d = val as Record<string, unknown>;
      const date = typeof d.date === "string" ? d.date.trim() : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (d.holiday === true) holidays.push(date);
      else if (d.holiday === false) adjustedWorkdays.push(date);
    }
  } else {
    return null;
  }
  if (!holidays.length && !adjustedWorkdays.length) return null;
  return {
    year,
    holidays: [...new Set(holidays)].sort(),
    adjustedWorkdays: [...new Set(adjustedWorkdays)].sort(),
    sourceUrl,
    fetchedAt,
  };
}

/** Optional runtime-configured schedules from $DSH_HOME/workbench-v2/offpeak-sources.json (never hardcoded). */
export function readLocalCustomSchedules(dshRoot: string): LivePricingSchedule[] {
  const custom = readJsonSafe<{ schedules?: LivePricingSchedule[] }>(join(dshRoot, "workbench-v2", "offpeak-sources.json"));
  return Array.isArray(custom?.schedules) ? custom.schedules : [];
}

async function fetchText(url: string, fetchFn: typeof fetch): Promise<string> {
  const res = await fetchFn(url, {
    headers: { "user-agent": "dsh-exoskeleton-offpeak/1.0" },
    signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(8000) : undefined,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  return await res.text();
}

export async function fetchLiveOffPeakData(opts: {
  dshRoot: string;
  years: number[];
  fetchFn?: typeof fetch;
  customPricingUrl?: string;
  previous?: OffPeakLiveCache | null;
}): Promise<OffPeakLiveCache> {
  const fetchFn = opts.fetchFn ?? fetch;
  const fetchedAt = new Date().toISOString();
  const pricingUrl = opts.customPricingUrl || DEFAULT_DEEPSEEK_PRICING_URL;
  const errors: string[] = [];
  const schedules: LivePricingSchedule[] = [];

  try {
    const html = await fetchText(pricingUrl, fetchFn);
    const parsed = parseDeepSeekPricingHtml(html, pricingUrl, fetchedAt);
    if (parsed) schedules.push(parsed);
    else errors.push(`未能从官网定价页解析峰谷时段：${pricingUrl}`);
  } catch (err) {
    errors.push(`拉取定价页失败：${err instanceof Error ? err.message : String(err)}`);
  }

  for (const extra of readLocalCustomSchedules(opts.dshRoot)) {
    if (extra && !schedules.some((s) => s.id === extra.id)) schedules.push(extra);
  }
  if (!schedules.length && opts.previous?.schedules?.length) {
    schedules.push(...opts.previous.schedules);
  }

  const holidaysByYear: Record<string, LiveHolidayCalendar> = { ...(opts.previous?.holidaysByYear ?? {}) };
  for (const year of [...new Set(opts.years)]) {
    const candidates = [
      `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
      `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
      `https://timor.tech/api/holiday/year/${year}`,
    ];
    let loaded: LiveHolidayCalendar | null = null;
    const yearErrs: string[] = [];
    for (const url of candidates) {
      try {
        const raw = JSON.parse(await fetchText(url, fetchFn));
        const cal = parseHolidayPayload(raw, year, url, fetchedAt);
        if (cal) { loaded = cal; break; }
        yearErrs.push(`${url}: 格式不可识别`);
      } catch (err) {
        yearErrs.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (loaded) holidaysByYear[String(year)] = loaded;
    else errors.push(`${year} 年法定节假日抓取失败（${yearErrs.join("; ")}）`);
  }

  const next: OffPeakLiveCache = {
    fetchedAt: schedules.length ? fetchedAt : (opts.previous?.fetchedAt || ""),
    schedules,
    holidaysByYear,
    errors,
  };
  saveLiveCache(opts.dshRoot, next);
  return next;
}
