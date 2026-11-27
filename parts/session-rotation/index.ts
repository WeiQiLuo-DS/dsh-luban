import type { PartDefinition, TimelineEventInput, TimelineReaderWriter, WorkbenchChassis } from "../../core/contracts.ts";

/** Lossless idle-boundary session rotation with role-scoped bootstrap packs. */

export type RotationRole = "coordinator" | "qa";
export type PressureReason = "pressure-threshold" | "below-threshold" | "unavailable";
export type CreatedSession = string | { id?: string; sessionId?: string };

export interface PressureThresholds { coordinator?: number; qa?: number }
export interface PressureInput { role: RotationRole; pressureTokens?: number | null; contextWindow?: number | null; thresholds?: PressureThresholds }
export interface PressureDecision { rotate: boolean; ratio: number | null; reason: PressureReason }

export interface BootstrapTruth {
  blueprint?: unknown;
  openDrafts?: unknown;
  boardSummary?: unknown;
  approvedPreview?: unknown;
  latestHandoff?: unknown;
  extraNotes?: string | string[];
}
export interface BootstrapPack extends BootstrapTruth { role: RotationRole }
export type BootstrapPackInput = BootstrapPack;

export interface RotationAdapter {
  collectHandoff?: (oldSessionId: string, role: RotationRole, reason?: string) => Promise<unknown> | unknown;
  createSession: (
    role: RotationRole,
    pack: BootstrapPack,
    context?: { reason: string; oldSessionId?: string },
  ) => Promise<CreatedSession> | CreatedSession;
  applyRestriction?: (newSessionId: string, role: RotationRole, pack?: BootstrapPack) => Promise<void> | void;
  archiveSession?: (oldSessionId: string, role?: RotationRole) => Promise<void> | void;
}

export interface RotationEngineOptions {
  timeline: TimelineReaderWriter;
  emit: (event: string, payload: unknown) => void;
  adapter: RotationAdapter;
  readTruth: (role: RotationRole) => BootstrapTruth | Promise<BootstrapTruth>;
}
export interface RotateInput { role: RotationRole; reason: string; oldSessionId?: string; handoffTimeoutMs?: number }
export interface RotationResult {
  role: RotationRole;
  reason: string;
  oldSessionId?: string;
  newSessionId: string;
  pack: BootstrapPack;
  handoffDegraded: boolean;
}

export const DEFAULT_PRESSURE_THRESHOLDS: Readonly<Record<RotationRole, number>> = Object.freeze({
  coordinator: 0.65,
  qa: 0.75,
});
export const DEFAULT_HANDOFF_TIMEOUT_MS = 30_000;
export const DEFAULT_ROTATION_CONFIG = Object.freeze({
  thresholds: DEFAULT_PRESSURE_THRESHOLDS,
  handoffTimeoutMs: DEFAULT_HANDOFF_TIMEOUT_MS,
});

const UNAVAILABLE: PressureDecision = { rotate: false, ratio: null, reason: "unavailable" };
const QA_FORBIDDEN_FIELDS = new Set(["sourceFiles", "codeDiff"]);

/** Pure waterline check; missing or invalid telemetry never trips rotation. */
export function shouldRotateByPressure(input: PressureInput): PressureDecision {
  const pressure = input.pressureTokens;
  const window = input.contextWindow;
  if (typeof pressure !== "number" || !Number.isFinite(pressure) || pressure < 0) return UNAVAILABLE;
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return UNAVAILABLE;
  const threshold = input.thresholds?.[input.role] ?? DEFAULT_PRESSURE_THRESHOLDS[input.role];
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0) return UNAVAILABLE;
  const ratio = pressure / window;
  return ratio >= threshold
    ? { rotate: true, ratio, reason: "pressure-threshold" }
    : { rotate: false, ratio, reason: "below-threshold" };
}

/** Deep-copy while physically removing source-bearing fields (QA zero-source guarantee). */
function withoutSource(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (Array.isArray(value)) {
    const cached = seen.get(value);
    if (cached) return cached;
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(withoutSource(item, seen));
    return out;
  }
  if (value && typeof value === "object") {
    const cached = seen.get(value);
    if (cached) return cached;
    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [key, entry] of Object.entries(value)) {
      if (!QA_FORBIDDEN_FIELDS.has(key)) out[key] = withoutSource(entry, seen);
    }
    return out;
  }
  return value;
}

/** Mechanically assemble the role-scoped pack from the given disk truth. */
export function assembleBootstrapPack(input: BootstrapPackInput): BootstrapPack {
  if (input.role === "qa") {
    return withoutSource({
      role: "qa",
      blueprint: input.blueprint,
      approvedPreview: input.approvedPreview,
      latestHandoff: input.latestHandoff,
    }) as BootstrapPack;
  }
  const pack: BootstrapPack = {
    role: "coordinator",
    blueprint: input.blueprint,
    openDrafts: input.openDrafts,
    boardSummary: input.boardSummary,
    latestHandoff: input.latestHandoff,
  };
  if (input.extraNotes !== undefined) pack.extraNotes = input.extraNotes;
  return pack;
}

function handoffEvent(role: RotationRole, oldSessionId: string | undefined, reason: string, value: unknown): TimelineEventInput {
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const summary = typeof record?.summary === "string" ? record.summary : typeof value === "string" ? value : `Rotation handoff for ${role}`;
  const data = record?.data && typeof record.data === "object" && !Array.isArray(record.data)
    ? (record.data as Record<string, unknown>) : { handoff: value };
  return { kind: "handoff", actor: role, topic: "session.rotation", summary, data: { ...data, role, oldSessionId, reason } };
}

function latestHandoffFrom(timeline: TimelineReaderWriter, role: RotationRole): unknown {
  if (typeof timeline.readAll !== "function") return undefined;
  const events = timeline.readAll();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].kind === "handoff" && events[i].actor === role) return events[i];
  }
  return undefined;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`handoff collection timed out after ${timeoutMs}ms`)), timeoutMs);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function sessionIdOf(value: CreatedSession): string {
  const id = typeof value === "string" ? value : value?.id ?? value?.sessionId;
  if (typeof id !== "string" || !id.trim()) throw new Error("createSession must return a non-empty session id");
  return id;
}

/** Four-step engine: collect handoff (degradable), read truth, create/confine, switch pointer. */
export class RotationEngine {
  private readonly active = new Map<RotationRole, string>();

  constructor(private readonly options: RotationEngineOptions) {}

  getActiveSession(role: RotationRole): string | undefined {
    return this.active.get(role);
  }

  async rotate(input: RotateInput): Promise<RotationResult> {
    const { timeline, emit, adapter, readTruth } = this.options;
    const { role, reason } = input;
    const oldSessionId = input.oldSessionId ?? this.active.get(role);
    const requestedTimeout = input.handoffTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS;
    const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout >= 0
      ? requestedTimeout : DEFAULT_HANDOFF_TIMEOUT_MS;
    let handoffDegraded = false;
    let collected: unknown;

    // Step 1: bounded live handoff. Any throw/timeout degrades, never blocks Step 2–4.
    if (adapter.collectHandoff) {
      try {
        collected = await withTimeout(
          Promise.resolve(adapter.collectHandoff(oldSessionId ?? "", role, reason)),
          timeoutMs,
        );
        timeline.append(handoffEvent(role, oldSessionId, reason, collected));
      } catch {
        handoffDegraded = true;
      }
    }

    // Step 2: disk truth is authoritative; fall back to the timeline snapshot.
    const truth = (await readTruth(role)) ?? {};
    const latestHandoff = truth.latestHandoff !== undefined
      ? truth.latestHandoff : collected !== undefined ? collected : latestHandoffFrom(timeline, role);
    const pack = assembleBootstrapPack({
      role,
      blueprint: truth.blueprint,
      openDrafts: truth.openDrafts,
      boardSummary: truth.boardSummary,
      approvedPreview: truth.approvedPreview,
      latestHandoff,
      extraNotes: truth.extraNotes,
    });

    // Step 3: create the fresh session, then immediately confine it and inject the pack.
    const context = { reason, oldSessionId };
    const newSessionId = sessionIdOf(await adapter.createSession(role, pack, context));
    if (adapter.applyRestriction) await adapter.applyRestriction(newSessionId, role, pack);

    // Step 4: atomically move the pointer before announcing the switch.
    this.active.set(role, newSessionId);
    timeline.append({
      kind: "system",
      actor: role,
      topic: "session.rotation",
      summary: `${role} session rotated (${reason}): ${oldSessionId ?? "none"} -> ${newSessionId}`,
      data: { role, reason, oldSessionId, newSessionId, handoffDegraded },
    });
    const result: RotationResult = { role, reason, oldSessionId, newSessionId, pack, handoffDegraded };
    if (typeof emit === "function") emit("session.rotated", result);
    if (oldSessionId && adapter.archiveSession) {
      try {
        await adapter.archiveSession(oldSessionId, role);
      } catch {
        // Archiving is post-switch cleanup and must never undo a safe rotation.
      }
    }
    return result;
  }
}

export interface SessionRotationPartDefinition extends PartDefinition {
  readonly defaults: typeof DEFAULT_ROTATION_CONFIG;
}

export const sessionRotationPart: SessionRotationPartDefinition = {
  id: "session-rotation",
  name: "Session Rotation",
  summary: "Lossless idle-boundary session rotation: bounded handoff, role-scoped bootstrap packs, atomic pointer switch.",
  requires: [],
  provides: ["rotation:pressure", "rotation:bootstrap", "rotation:engine"],
  standalone: true,
  defaults: DEFAULT_ROTATION_CONFIG,
  mount(chassis: WorkbenchChassis) {
    if (typeof chassis.emit !== "function") return;
    chassis.emit("part.session-rotation.ready", {
      part: {
        id: sessionRotationPart.id,
        name: sessionRotationPart.name,
        summary: sessionRotationPart.summary,
        requires: sessionRotationPart.requires,
        provides: sessionRotationPart.provides,
        standalone: sessionRotationPart.standalone,
      },
      defaults: DEFAULT_ROTATION_CONFIG,
    });
  },
};
