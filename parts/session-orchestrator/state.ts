/**
 * The only persisted state for session-orchestrator:
 * `.workbench/sessions.json` maps sessionId -> { roleId, model snapshot, boundAt }.
 * Writes are atomic (same-directory temp file + rename); corrupt files degrade to empty.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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

  /** Read disk truth; a malformed file is reported but never fatal. */
  load(force = false): SessionState {
    if (this.loaded && !force) return this.state;
    this.loaded = true;
    this.loadError = undefined;
    if (!existsSync(this.path)) {
      this.state = { schemaVersion: 1, sessions: {} };
      return this.state;
    }
    try {
      this.state = parseState(JSON.parse(readFileSync(this.path, "utf8").replace(/^\uFEFF/, "")));
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : String(error);
      this.state = { schemaVersion: 1, sessions: {} };
    }
    return this.state;
  }

  /** Reload latest cross-process state from disk (call inside withLock). */
  reload(): SessionState {
    return this.load(true);
  }

  /** Cross-process workspace lock preventing concurrent double-spawn & rename races. */
  async withLock<T>(work: () => Promise<T>, timeoutMs = 4_000): Promise<T> {
    const lockPath = `${this.path}.lock`;
    mkdirSync(dirname(this.path), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = openSync(lockPath, "wx");
        writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`, "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw error;
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 15_000) {
            rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) break;
        await new Promise((res) => setTimeout(res, 15 + Math.floor(Math.random() * 25)));
      }
    }
    try {
      this.reload();
      return await work();
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
        try { rmSync(lockPath, { force: true }); } catch { /* ignore */ }
      }
    }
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

  /** Backfill model snapshot on an existing binding whose model was previously null (R3). */
  backfillModel(sessionId: string, model: RoleModel | undefined): boolean {
    if (!model) return false;
    const existing = this.load().sessions[sessionId];
    if (!existing || existing.model !== null) return false;
    existing.model = { ...model };
    return true;
  }

  /** Atomic write with Windows EPERM/EBUSY retry and copy fallback (R1). */
  save(): void {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const temp = `${this.path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    const body = `${JSON.stringify(this.state, null, 2)}\n`;
    const sab = new Int32Array(new SharedArrayBuffer(4));
    try {
      writeFileSync(temp, body, { encoding: "utf8", flag: "wx" });
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          renameSync(temp, this.path);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 5) {
            Atomics.wait(sab, 0, 0, 15 * (attempt + 1));
            continue;
          }
          if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
            copyFileSync(temp, this.path);
            rmSync(temp, { force: true });
            return;
          }
          throw err;
        }
      }
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }
}
