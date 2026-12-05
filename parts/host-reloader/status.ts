/**
 * One canonical status view for `wb_reload`, `GET /reload/state`, and the SSE event.
 * Kept separate so the scheduler stays under the part LOC budget.
 */
import type { BusySnapshot } from "./idle.ts";
import type { LaunchPlan } from "./launch-plan.ts";
import { dryRunPath, handoffPath, launchPlanPath } from "./handoff.ts";
import { isoOrNull, type ReloadMode, type ReloadPhase } from "./types.ts";

export interface StatusInput {
  now: number;
  phase: ReloadPhase;
  tier: "hot" | "restart" | null;
  mode: ReloadMode;
  shellDirty: boolean;
  clientHash: string;
  quietWindowSec: number;
  countdownSec: number;
  enableParts: string[];
  dryRun: boolean;
  armedAt: number | null;
  countingUntil: number | null;
  lastActivityAt: number | null;
  busy: BusySnapshot;
  plan: LaunchPlan | null;
  homeDir: string;
  runId: string | null;
  lastError: string | null;
}

export function renderStatus(input: StatusInput): Record<string, unknown> {
  return {
    ok: true,
    phase: input.phase,
    tier: input.tier,
    mode: input.mode,
    shellDirty: input.shellDirty,
    clientBundleHash: input.clientHash,
    hotReady: Boolean(input.clientHash),
    quietWindowSec: input.quietWindowSec,
    countdownSec: input.countdownSec,
    enableParts: [...input.enableParts],
    dryRun: input.dryRun,
    armedAt: isoOrNull(input.armedAt),
    countingUntil: isoOrNull(input.countingUntil),
    lastUserActivityAt: isoOrNull(input.lastActivityAt),
    quietForMs: input.lastActivityAt === null ? null : Math.max(0, input.now - input.lastActivityAt),
    busy: input.busy,
    plan: input.plan,
    handoffPath: handoffPath(input.homeDir),
    dryRunPreviewPath: dryRunPath(input.homeDir),
    launchPlanPath: launchPlanPath(input.homeDir),
    runId: input.runId,
    lastError: input.lastError,
    at: isoOrNull(input.now),
  };
}
