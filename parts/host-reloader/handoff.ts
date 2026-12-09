/**
 * Restart handoff contract shared by the part (writer) and the host shell (boot reader).
 *
 * The file is plain JSON at the workbench home so a restart survives even though every
 * in-memory flag does not. Only phases that a crashed restart can legitimately leave behind
 * are recoverable; a `completed` file never triggers a second recovery.
 */
import { resolveWorkbenchHome } from "../../core/dsh-home.ts";
import { readJsonFile, writeJsonFile } from "./launch-plan.ts";
import { join } from "node:path";

export type HandoffPhase = "starting" | "ready" | "completed" | "failed";

export interface RestartHandoff {
  runId: string;
  phase: HandoffPhase;
  workspaceDir: string;
  coordinatorSessionId: string | null;
  enableParts: string[];
  requestedAt: string;
  oldPid?: number;
  planPath?: string;
  dryRun?: boolean;
  readyAt?: string;
  completedAt?: string;
}

export const HANDOFF_FILE = "restart-handoff.json";
export const DRY_RUN_FILE = "restart-handoff.dryrun.json";
export const LAUNCH_PLAN_FILE = "launch-plan.json";
export const HANDOFF_MAX_AGE_MS = 15 * 60 * 1000;

export function handoffPath(homeDir: string): string {
  return join(resolveWorkbenchHome(homeDir), HANDOFF_FILE);
}

export function dryRunPath(homeDir: string): string {
  return join(resolveWorkbenchHome(homeDir), DRY_RUN_FILE);
}

export function launchPlanPath(homeDir: string): string {
  return join(resolveWorkbenchHome(homeDir), LAUNCH_PLAN_FILE);
}

const cleanParts = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim()))]
    : [];

/** Write (or patch) the handoff with no BOM; fresh `starting` handoffs reset old completion fields. */
export function writeRestartHandoff(filePath: string, data: Partial<RestartHandoff>): RestartHandoff {
  const existing = readJsonFile<Partial<RestartHandoff>>(filePath) ?? {};
  const isFreshStart = data.phase === "starting" && Boolean(data.runId);
  const previous = isFreshStart ? {} : existing;
  const incomingSid = typeof data.coordinatorSessionId === "string" ? data.coordinatorSessionId.trim() : "";
  const existingSid = typeof existing.coordinatorSessionId === "string" ? existing.coordinatorSessionId.trim() : "";
  const coordinatorSessionId = incomingSid || existingSid || null;
  const merged: RestartHandoff = {
    ...previous,
    ...data,
    runId: String(data.runId ?? previous.runId ?? "").trim(),
    phase: (data.phase ?? previous.phase ?? "starting") as HandoffPhase,
    workspaceDir: String(data.workspaceDir ?? previous.workspaceDir ?? "").trim(),
    coordinatorSessionId,
    enableParts: data.enableParts !== undefined ? cleanParts(data.enableParts) : cleanParts(previous.enableParts),
    requestedAt: String(data.requestedAt ?? previous.requestedAt ?? new Date().toISOString()).trim(),
  };
  writeJsonFile(filePath, merged);
  return merged;
}

export function readRestartHandoff(filePath: string): { ok: boolean; data?: RestartHandoff; error?: string } {
  const data = readJsonFile<RestartHandoff>(filePath);
  if (!data || typeof data !== "object") return { ok: false, error: "handoff 缺失或不是 JSON" };
  return { ok: true, data };
}

export interface RecoveryDecision {
  ok: boolean;
  reason: string;
}

/**
 * Is this leftover handoff one that the booting process should act on?
 * `starting` (script died before the new endpoint answered) and `ready` are the two
 * legitimate leftovers; `completed`/`failed` and anything stale are not.
 */
export function isRecoverableHandoff(data: RestartHandoff | null | undefined, nowMs = Date.now()): RecoveryDecision {
  if (!data || typeof data !== "object") return { ok: false, reason: "missing" };
  if (data.phase === "completed") return { ok: false, reason: "already-completed" };
  if (data.phase !== "starting" && data.phase !== "ready") return { ok: false, reason: `phase:${String(data.phase)}` };
  if (!String(data.runId ?? "").trim()) return { ok: false, reason: "no-run-id" };
  if (!String(data.workspaceDir ?? "").trim()) return { ok: false, reason: "no-workspace" };
  const requestedAt = Date.parse(String(data.requestedAt ?? ""));
  if (!Number.isFinite(requestedAt)) return { ok: false, reason: "bad-requested-at" };
  const age = nowMs - requestedAt;
  if (age < -60_000) return { ok: false, reason: "requested-at-in-future" };
  if (age > HANDOFF_MAX_AGE_MS) return { ok: false, reason: "stale" };
  return { ok: true, reason: "pending" };
}

export function markHandoffCompleted(filePath: string, now = new Date()): RestartHandoff | null {
  const current = readJsonFile<RestartHandoff>(filePath);
  if (!current) return null;
  return writeRestartHandoff(filePath, { ...current, phase: "completed", completedAt: now.toISOString() });
}
