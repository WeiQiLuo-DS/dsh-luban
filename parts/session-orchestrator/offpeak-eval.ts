/** Pure role-aware peak/off-peak phase evaluator using only live-fetched schedules & calendars. */
import type { LiveHolidayCalendar, LivePricingSchedule, OffPeakConfig, OffPeakLiveCache } from "./offpeak-live.ts";

export interface RoleGateEvaluation {
  status: "off" | "flat" | "offpeak" | "buffer" | "peak" | "unavailable";
  canDispatch: boolean;
  reason?: string;
  nextSwitchAt?: number;
  msUntilSwitch?: number;
  schedule?: LivePricingSchedule;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function calendarParts(atMs: number, utcOffsetMin: number): {
  year: number;
  month: number;
  day: number;
  weekday: number;
  minuteOfDay: number;
  dateKey: string;
} {
  const shifted = new Date(atMs + utcOffsetMin * MINUTE_MS);
  const rawDay = shifted.getUTCDay();
  const weekday = rawDay === 0 ? 7 : rawDay;
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  return {
    year,
    month,
    day,
    weekday,
    minuteOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
  };
}

export function matchLiveSchedule(
  model: { provider?: string; model?: string } | undefined,
  schedules: readonly LivePricingSchedule[] | undefined,
): LivePricingSchedule | undefined {
  const provider = String(model?.provider || "").trim().toLowerCase();
  const modelId = String(model?.model || "").trim().toLowerCase();
  const target = provider || modelId;
  if (!target || !schedules?.length) return undefined;
  return schedules.find((s) => {
    try {
      return new RegExp(s.providerPattern, "i").test(target);
    } catch {
      return false;
    }
  });
}

/** True only for time-of-day billed providers (never blocks fixed/subscription ACP models). */
export function isPeakEligibleModel(
  model: { provider?: string; model?: string } | undefined,
  schedules?: readonly LivePricingSchedule[],
): boolean {
  if (matchLiveSchedule(model, schedules)) return true;
  const provider = String(model?.provider || "").trim().toLowerCase();
  const modelId = String(model?.model || "").trim().toLowerCase();
  const target = provider || modelId;
  return /^deepseek(?:$|[-_])/.test(target);
}

/** Check whether a specific epoch instant sits inside the schedule's peak windows. */
export function isPeakInstant(
  atMs: number,
  schedule: LivePricingSchedule,
  calendar?: LiveHolidayCalendar,
): boolean {
  const parts = calendarParts(atMs, schedule.utcOffsetMin);
  if (schedule.holidaysOffPeak && calendar?.holidays.includes(parts.dateKey)) return false;
  const isAdjustedWorkday = Boolean(calendar?.adjustedWorkdays.includes(parts.dateKey));
  const isWeekend = parts.weekday === 6 || parts.weekday === 7;
  if (isWeekend && schedule.weekendsOffPeak && !isAdjustedWorkday) return false;
  if (!isAdjustedWorkday && !schedule.peakWeekdays.includes(parts.weekday)) return false;

  const min = parts.minuteOfDay;
  return schedule.windows.some((w) =>
    w.startMin <= w.endMin ? min >= w.startMin && min < w.endMin : min >= w.startMin || min < w.endMin,
  );
}

/** Scan forward up to 14 days along exact window & midnight boundaries to find next phase transition. */
export function findNextPhaseChange(
  atMs: number,
  schedule: LivePricingSchedule,
  holidaysByYear: Record<string, LiveHolidayCalendar>,
): { nextSwitchAt: number; msUntilSwitch: number } {
  const nowParts = calendarParts(atMs, schedule.utcOffsetMin);
  const calNow = holidaysByYear[String(nowParts.year)];
  const currentPeak = isPeakInstant(atMs, schedule, calNow);
  const offsetMs = schedule.utcOffsetMin * MINUTE_MS;
  const midnight = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day) - offsetMs;
  const candidates = new Set<number>();
  for (let d = -1; d <= 14; d += 1) {
    const base = midnight + d * DAY_MS;
    candidates.add(base);
    for (const w of schedule.windows) {
      candidates.add(base + w.startMin * MINUTE_MS);
      candidates.add(base + w.endMin * MINUTE_MS);
    }
  }
  const sorted = [...candidates].sort((a, b) => a - b);
  for (const ts of sorted) {
    if (ts <= atMs + 500) continue;
    const p = calendarParts(ts, schedule.utcOffsetMin);
    if (isPeakInstant(ts, schedule, holidaysByYear[String(p.year)]) !== currentPeak) {
      return { nextSwitchAt: ts, msUntilSwitch: Math.max(0, ts - atMs) };
    }
  }
  return { nextSwitchAt: atMs + 12 * 60 * MINUTE_MS, msUntilSwitch: 12 * 60 * MINUTE_MS };
}

/** Evaluate whether a worker role model may dispatch right now under fail-closed live rules. */
export function evaluateRoleGate(
  nowMs: number,
  model: { provider?: string; model?: string } | undefined,
  cache: OffPeakLiveCache | null,
  config: OffPeakConfig,
): RoleGateEvaluation {
  if (config.mode === "off") return { status: "off", canDispatch: true };
  if (!isPeakEligibleModel(model, cache?.schedules)) {
    return { status: "flat", canDispatch: true };
  }
  const schedule = matchLiveSchedule(model, cache?.schedules);
  if (!schedule || !schedule.windows.length) {
    return {
      status: "unavailable",
      canDispatch: false,
      reason: "实时峰谷定价尚未拉取成功，已安全暂缓峰谷计价角色派单（请点刷新或使用⚡急单）",
    };
  }
  const nowParts = calendarParts(nowMs, schedule.utcOffsetMin);
  const holidaysByYear = cache?.holidaysByYear ?? {};
  const yearCal = holidaysByYear[String(nowParts.year)];
  if (schedule.holidaysOffPeak && !yearCal) {
    return {
      status: "unavailable",
      canDispatch: false,
      schedule,
      reason: `${nowParts.year} 年法定节假日尚未拉取成功，已安全暂缓派单以防误判调休/节假日`,
    };
  }

  const peakNow = isPeakInstant(nowMs, schedule, yearCal);
  const next = findNextPhaseChange(nowMs, schedule, holidaysByYear);
  if (peakNow) {
    return {
      status: "peak",
      canDispatch: false,
      schedule,
      nextSwitchAt: next.nextSwitchAt,
      msUntilSwitch: next.msUntilSwitch,
      reason: `当前处于 ${schedule.label} 峰时，等待进入谷价自动开闸`,
    };
  }

  const bufMs = Math.max(0, config.startBufferSec) * 1000;
  if (bufMs > 0) {
    const prevParts = calendarParts(nowMs - bufMs, schedule.utcOffsetMin);
    if (isPeakInstant(nowMs - bufMs, schedule, holidaysByYear[String(prevParts.year)])) {
      const prevChange = findNextPhaseChange(nowMs - bufMs, schedule, holidaysByYear);
      const readyAt = prevChange.nextSwitchAt + bufMs;
      return {
        status: "buffer",
        canDispatch: false,
        schedule,
        nextSwitchAt: readyAt,
        msUntilSwitch: Math.max(0, readyAt - nowMs),
        reason: `刚切入谷价，防时钟漂移缓冲 ${config.startBufferSec} 秒后开闸`,
      };
    }
  }

  return {
    status: "offpeak",
    canDispatch: true,
    schedule,
    nextSwitchAt: next.nextSwitchAt,
    msUntilSwitch: next.msUntilSwitch,
  };
}
