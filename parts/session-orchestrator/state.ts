/**
 * The only persisted state for session-orchestrator:
 * `.workbench/sessions.json` maps sessionId -> { roleId, model snapshot, boundAt }.
 * Writes are atomic (same-directory temp file + rename); corrupt files degrade to empty.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RoleProvider } from "../../core/contracts.ts";
import type { SessionRecord } from "./types.ts";

export type RoleModel = NonNullable<RoleProvider["runtime"]["model"]>;

export interface SessionBinding {
  roleId: string;
  model: RoleModel | null;
  boundAt: string;
}

export interface SessionState {
  schemaVersion: 1;
  sessions: Record<string, SessionBinding>;
}

/** Project a binding into the public record shape (model snapshot stays immutable). */
export function toSessionRecord(
  binding: SessionBinding,
  sessionId: string,
  driverId?: string,
): SessionRecord {
  return {
    roleId: binding.roleId,
    sessionId,
    ...(driverId ? { driverId } : {}),
    model: binding.model ? { ...binding.model } : null,
  };
}

/** Accept only a complete model object; never invent a provider/model name. */
export function normalizeModel(value: unknown): RoleModel | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.model !== "string" || !raw.model.trim()) return undefined;
  const model: RoleModel = { model: raw.model.trim() };
  if (typeof raw.provider === "string" && raw.provider.trim()) model.provider = raw.provider.trim();
  if (typeof raw.reasoningEffort === "string" && raw.reasoningEffort.trim()) {
    model.reasoningEffort = raw.reasoningEffort.trim();
  }
  return model;
}

function parseState(raw: unknown): SessionState {
  const sessions: Record<string, SessionBinding> = {};
  const source =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).sessions
      : undefined;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return { schemaVersion: 1, sessions };
  }
  for (const [sessionId, entry] of Object.entries(source as Record<string, unknown>)) {
    if (!sessionId.trim() || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.roleId !== "string" || !record.roleId.trim()) continue;
    if (typeof record.boundAt !== "string" || !record.boundAt.trim()) continue;
    sessions[sessionId] = {
      roleId: record.roleId.trim(),
      model: normalizeModel(record.model) ?? null,
      boundAt: record.boundAt,
    };
  }
  return { schemaVersion: 1, sessions };
}

function timeOf(binding: SessionBinding): number {
  const value = Date.parse(binding.boundAt);
  return Number.isFinite(value) ? value : 0;
}

export class SessionStateStore {
  readonly path: string;
  private state: SessionState = { schemaVersion: 1, sessions: {} };
  private loaded = false;
  private loadError: string | undefined;

  constructor(workspaceDir: string) {
    this.path = join(workspaceDir, ".workbench", "sessions.json");
  }

  /** Read disk truth once; a malformed file is reported but never fatal. */
  load(): SessionState {
    if (this.loaded) return this.state;
    this.loaded = true;
    if (!existsSync(this.path)) return this.state;
    try {
      this.state = parseState(JSON.parse(readFileSync(this.path, "utf8").replace(/^\uFEFF/, "")));
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : String(error);
      this.state = { schemaVersion: 1, sessions: {} };
    }
    return this.state;
  }

  get error(): string | undefined {
    return this.loadError;
  }

  snapshot(): Record<string, SessionBinding> {
    return Object.fromEntries(
      Object.entries(this.load().sessions).map(([sessionId, binding]) => [
        sessionId,
        { ...binding, model: binding.model ? { ...binding.model } : null },
      ]),
    );
  }

  getSession(sessionId: string): SessionBinding | undefined {
    return this.load().sessions[sessionId];
  }

  /** The newest binding for a role is that role's active session. */
  findForRole(roleId: string): { sessionId: string; binding: SessionBinding } | undefined {
    let active: { sessionId: string; binding: SessionBinding } | undefined;
    for (const [sessionId, binding] of Object.entries(this.load().sessions)) {
      if (binding.roleId !== roleId) continue;
      if (!active || timeOf(binding) >= timeOf(active.binding)) active = { sessionId, binding };
    }
    return active;
  }

  /** Add a binding unless the same session is already bound (idempotent). */
  bind(
    sessionId: string,
    roleId: string,
    model: RoleModel | undefined,
  ): { binding: SessionBinding; created: boolean } {
    const state = this.load();
    const existing = state.sessions[sessionId];
    if (existing) {
      if (existing.roleId !== roleId) {
        throw new Error(`Session "${sessionId}" is already bound to role "${existing.roleId}"`);
      }
      return { binding: existing, created: false };
    }
    const binding: SessionBinding = {
      roleId,
      model: model ? { ...model } : null,
      boundAt: new Date().toISOString(),
    };
    state.sessions[sessionId] = binding;
    return { binding, created: true };
  }

  /** Atomic write: temp file in the same directory, then rename over the target. */
  save(): void {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const temp = `${this.path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      renameSync(temp, this.path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }
}
