/**
 * Shared scheduler vocabulary: modes, phases, request shape, and the small pure helpers that
 * both the controller and its callers need. Keeping them here keeps the controller under the
 * 350-line part budget without hiding behavior.
 */
import type { WorkbenchChassis } from "../../core/contracts.ts";

export type ReloadPhase = "idle" | "armed" | "counting" | "restarting" | "dry-run" | "failed";
export type ReloadMode = "auto" | "hot" | "restart" | "status" | "cancel";

export interface ReloadRequest {
  mode?: string;
  quietWindowSec?: number;
  countdownSec?: number;
  enableParts?: string[];
  dryRun?: boolean;
}

export interface ReloaderOptions {
  workspaceDir: string;
  homeDir: string;
  config: Record<string, unknown>;
  chassis: Pick<WorkbenchChassis, "signal" | "emit">;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (id: unknown) => void;
  spawnFn?: (command: string, args: string[], options: Record<string, unknown>) => { pid?: number; unref?: () => void };
  platform?: string;
}

export const DEFAULT_QUIET_SEC = 8;
export const DEFAULT_COUNTDOWN_SEC = 5;
export const TICK_MS = 1000;
export const MODES: ReloadMode[] = ["auto", "hot", "restart", "status", "cancel"];

export function normalizeReloadMode(value: unknown): ReloadMode {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "auto";
  return (MODES.includes(raw as ReloadMode) ? raw : "auto") as ReloadMode;
}

export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export function cleanPartIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((p): p is string => typeof p === "string" && Boolean(p.trim())).map((p) => p.trim()))];
}
