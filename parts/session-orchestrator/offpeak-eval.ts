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
  const isDefaultHostModel = !provider && !modelId;
  const target = provider || modelId || "deepseek-host";
  if (!schedules?.length) return undefined;
  const matched = schedules.find((s) => {
    try {
      return new RegExp(s.providerPattern, "i").test(target);
    } catch {
      return false;
    }
  });
  return matched ?? (isDefaultHostModel ? schedules[0] : undefined);
}

/** True for time-of-day billed providers AND default native unset DeepSeek model (never blocks fixed ACP models). */
export function isPeakEligibleModel(
  model: { provider?: string; model?: string } | undefined,
  schedules?: readonly LivePricingSchedule[],
): boolean {
  if (matchLiveSchedule(model, schedules)) return true;
  const provider = String(model?.provider || "").trim().toLowerCase();
  const modelId = String(model?.model || "").trim().toLowerCase();
  const target = provider || modelId;
  if (!target) return true;
  return /^deepseek(?:$|[-_])/.test(target);
}

function isPeakCalendarDay(atMs: number, schedule: LivePricingSchedule, calendar?: LiveHolidayCalendar): boolean {
  const parts = calendarParts(atMs, schedule.utcOffsetMin);
  if (schedule.holidaysOffPeak && calendar?.holidays.includes(parts.dateKey)) return false;
  const isAdjustedWorkday = Boolean(calendar?.adjustedWorkdays.includes(parts.dateKey));
  const isWeekend = parts.weekday === 6 || parts.weekday === 7;
  if (isWeekend && schedule.weekendsOffPeak && !isAdjustedWorkday) return false;
  if (!isAdjustedWorkday && !schedule.peakWeekdays.includes(parts.weekday)) return false;
  return true;
}

/** Check whether a specific epoch instant sits inside the schedule's peak windows (handles cross-midnight windows). */
export function isPeakInstant(
  atMs: number,
  schedule: LivePricingSchedule,
  calendar?: LiveHolidayCalendar,
  yesterdayCalendar?: LiveHolidayCalendar,
): boolean {
  const parts = calendarParts(atMs, schedule.utcOffsetMin);
  const min = parts.minuteOfDay;
  const todayOk = isPeakCalendarDay(atMs, schedule, calendar);
  const yestCal = yesterdayCalendar ?? calendar;
  const yesterdayOk = isPeakCalendarDay(atMs - DAY_MS, schedule, yestCal);

  return schedule.windows.some((w) => {
    const endMin = w.endMin > 1440 ? w.endMin - 1440 : w.endMin;
    if (w.endMin <= 1440 && w.startMin <= w.endMin) return todayOk && min >= w.startMin && min < w.endMin;
    if (min >= w.startMin) return todayOk;
    if (min < endMin) return yesterdayOk;
    return false;
  });
}

/** Scan forward up to 14 days along exact window & midnight boundaries to find next phase transition. */
export function findNextPhaseChange(
  atMs: number,
  schedule: LivePricingSchedule,
  holidaysByYear: Record<string, LiveHolidayCalendar>,
): { nextSwitchAt: number; msUntilSwitch: number } {
  const nowParts = calendarParts(atMs, schedule.utcOffsetMin);
  const calNow = holidaysByYear[String(nowParts.year)];
  const calYest = holidaysByYear[String(calendarParts(atMs - DAY_MS, schedule.utcOffsetMin).year)];
  const currentPeak = isPeakInstant(atMs, schedule, calNow, calYest);
  const offsetMs = schedule.utcOffsetMin * MINUTE_MS;
  const midnight = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day) - offsetMs;
  const candidates = new Set<number>();
  for (let d = -1; d <= 14; d += 1) {
    const base = midnight + d * DAY_MS;
    candidates.add(base);
    for (const w of schedule.windows) {
      candidates.add(base + w.startMin * MINUTE_MS);
      const endMin = w.endMin > 1440 ? w.endMin - 1440 : w.endMin;
      candidates.add(base + endMin * MINUTE_MS);
    }
  }
  const sorted = [...candidates].sort((a, b) => a - b);
  for (const ts of sorted) {
    if (ts <= atMs) continue;
    const p = calendarParts(ts, schedule.utcOffsetMin);
    const yp = calendarParts(ts - DAY_MS, schedule.utcOffsetMin);
    if (isPeakInstant(ts, schedule, holidaysByYear[String(p.year)], holidaysByYear[String(yp.year)]) !== currentPeak) {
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

  const yestCal = holidaysByYear[String(calendarParts(nowMs - DAY_MS, schedule.utcOffsetMin).year)];
  const peakNow = isPeakInstant(nowMs, schedule, yearCal, yestCal);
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
    const prevYest = calendarParts(nowMs - bufMs - DAY_MS, schedule.utcOffsetMin);
    if (isPeakInstant(nowMs - bufMs, schedule, holidaysByYear[String(prevParts.year)], holidaysByYear[String(prevYest.year)])) {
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

  const stopWindowMs = config.mode === "checkpoint" ? Math.max(0, config.stopMinutes) * MINUTE_MS : 0;
  if (stopWindowMs > 0 && next.msUntilSwitch <= stopWindowMs) {
    const resume = findNextPhaseChange(next.nextSwitchAt + 1000, schedule, holidaysByYear);
    return {
      status: "buffer",
      canDispatch: false,
      schedule,
      nextSwitchAt: resume.nextSwitchAt,
      msUntilSwitch: Math.max(0, resume.nextSwitchAt - nowMs),
      reason: `临近峰价前 ${config.stopMinutes} 分钟暂停线，已暂缓新单派发`,
    };
  }

  return {
    status: "offpeak",
    canDispatch: true,
    schedule,
    nextSwitchAt: next.nextSwitchAt,
    msUntilSwitch: next.msUntilSwitch,
  };
}
