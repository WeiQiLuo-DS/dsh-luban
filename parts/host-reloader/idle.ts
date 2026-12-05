/**
 * Pure double-idle judgments: agent/job busy counts, on-disk ticket columns, and the quiet window.
 * Kept free of timers and process state so the scheduler and its tests share one definition.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

export interface BusySnapshot {
  sessions: number;
  jobs: number;
  inProgress: number;
  inReview: number;
}

export interface IdleVerdict {
  ok: boolean;
  reasons: string[];
  busy: BusySnapshot;
  quietForMs: number;
}

/** Count real ticket directories, not a possibly-stale board cache. */
export function countBusyTickets(workspaceDir: string): { inProgress: number; inReview: number } {
  const read = (name: string): number => {
    try {
      return readdirSync(join(workspaceDir, ".workbench", "tickets", name), { withFileTypes: true }).filter((e) => e.isDirectory()).length;
    } catch {
      return 0;
    }
  };
  return { inProgress: read("in-progress"), inReview: read("in-review") };
}

/** Accept a session map from the orchestrator or pre-counted numbers from another host. */
export function normalizeBusy(raw: unknown): { sessions: number; jobs: number } {
  if (!raw || typeof raw !== "object") return { sessions: 0, jobs: 0 };
  const rec = raw as Record<string, unknown>;
  const sessionsMap = rec.sessions && typeof rec.sessions === "object" && !Array.isArray(rec.sessions) ? rec.sessions : null;
  const fromMap = sessionsMap
    ? Object.values(sessionsMap as Record<string, unknown>).filter(
        (binding) => binding && typeof binding === "object" && (binding as Record<string, unknown>).status === "busy",
      ).length
    : 0;
  const count = (value: unknown): number => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
  };
  return { sessions: count(rec.sessionsBusy) || fromMap, jobs: count(rec.jobsBusy) };
}

export function evaluateIdle(
  busy: BusySnapshot,
  lastActivityAt: number | null,
  quietWindowSec: number,
  now: number,
): IdleVerdict {
  const reasons: string[] = [];
  if (busy.sessions > 0) reasons.push(`sessions=${busy.sessions}`);
  if (busy.jobs > 0) reasons.push(`jobs=${busy.jobs}`);
  if (busy.inProgress > 0) reasons.push(`in-progress=${busy.inProgress}`);
  if (busy.inReview > 0) reasons.push(`in-review=${busy.inReview}`);
  const quietForMs = lastActivityAt === null ? Number.MAX_SAFE_INTEGER : Math.max(0, now - lastActivityAt);
  if (quietForMs < quietWindowSec * 1000) reasons.push(`quiet=${Math.floor(quietForMs / 1000)}s`);
  return { ok: reasons.length === 0, reasons, busy, quietForMs };
}

/**
 * Ticket columns are process-wide: when the loader supplies an aggregate getter, use it;
 * otherwise fall back to this kernel's own workspace.
 */
export function readTicketBusy(
  config: Record<string, unknown>,
  workspaceDir: string,
): { inProgress: number; inReview: number } {
  const getter = config.getTicketBusy;
  if (typeof getter === "function") {
    try {
      const raw = (getter as () => unknown)();
      if (raw && typeof raw === "object") {
        const rec = raw as Record<string, unknown>;
        const count = (value: unknown): number => {
          const num = Number(value);
          return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
        };
        return { inProgress: count(rec.inProgress), inReview: count(rec.inReview) };
      }
    } catch {
      // Fall back to the local workspace rather than blocking on a bad getter.
    }
  }
  return countBusyTickets(workspaceDir);
}

export function readBusySnapshot(config: Record<string, unknown>, workspaceDir: string): BusySnapshot {
  let counts = { sessions: 0, jobs: 0 };
  const getter = config.getBusySnapshot;
  if (typeof getter === "function") {
    try {
      counts = normalizeBusy((getter as () => unknown)());
    } catch {
      // Cannot prove idle -> do not claim it.
      counts = { sessions: 1, jobs: 0 };
    }
  }
  return { sessions: counts.sessions, jobs: counts.jobs, ...readTicketBusy(config, workspaceDir) };
}
