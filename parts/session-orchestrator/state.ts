/**
 * Persisted state for session-orchestrator: `.workbench/sessions.json`.
 * Tracks host coordinator attachment and slot-pinned worker sessions.
 * Writes are atomic; lock timeout throws instead of breaking the lock.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  futimesSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  normalizeModel,
  parseSessionState,
  timeOf,
  toSessionRecord,
  type RoleModel,
  type SessionBinding,
  type SessionState,
} from "./state-model.ts";

export { normalizeModel, toSessionRecord };
export type { RoleModel, SessionBinding, SessionState };

const activeLockTokens = new Set<string>();

function isLockStale(lockPath: string): boolean {
  const st = statSync(lockPath);
  if (Date.now() - st.mtimeMs <= 60_000) return false;
  try {
    const content = readFileSync(lockPath, "utf8").trim();
    const head = content.split(/\s+/)[0] ?? "";
    if (activeLockTokens.has(head)) return false;
    const pid = Number(head.split(":")[0]);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EPERM") return false;
      }
    }
  } catch { /* unreadable -> treat as stale if >60s */ }
  return true;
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
      this.state = parseSessionState(JSON.parse(readFileSync(this.path, "utf8").replace(/^\uFEFF/, "")));
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : String(error);
      this.state = { schemaVersion: 1, sessions: {} };
    }
    return this.state;
  }

  reload(): SessionState {
    return this.load(true);
  }

  /** Cross-process workspace lock; refreshes live mtime and verifies ownership before release. */
  async withLock<T>(work: () => Promise<T>, timeoutMs = 4_000): Promise<T> {
    const lockPath = `${this.path}.lock`;
    mkdirSync(dirname(this.path), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = openSync(lockPath, "wx");
        writeFileSync(fd, `${token} ${new Date().toISOString()}\n`, "utf8");
        activeLockTokens.add(token);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
        try {
          if (isLockStale(lockPath)) rmSync(lockPath, { force: true });
        } catch {
          /* retry after short sleep below */
        }
        if (Date.now() >= deadline) {
          throw new Error(`获取会话状态锁超时（${timeoutMs}ms）：${lockPath}`);
        }
        await new Promise((res) => setTimeout(res, 15 + Math.floor(Math.random() * 25)));
      }
    }
    const heartbeat = setInterval(() => {
      if (fd === undefined) return;
      try {
        const now = new Date();
        futimesSync(fd, now, now);
      } catch { /* ignore */ }
    }, 15_000);
    heartbeat.unref?.();
    try {
      this.reload();
      return await work();
    } finally {
      clearInterval(heartbeat);
      activeLockTokens.delete(token);
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
        try {
          if (readFileSync(lockPath, "utf8").startsWith(`${token} `)) {
            rmSync(lockPath, { force: true });
          }
        } catch { /* ignore */ }
      }
    }
  }

  get error(): string | undefined { return this.loadError; }
  isHostAttached(): boolean { const s = this.load(); return Boolean(s.hostAttached || s.hostSessionId); }
  getHostSessionId(): string | undefined { return this.load().hostSessionId; }
  getLastDreamAt(): string | undefined { return this.load().lastDreamAt; }

  setLastDreamAt(iso: string): void {
    const state = this.load();
    state.lastDreamAt = iso;
  }

  setHostSession(sessionId: string): void {
    const state = this.load();
    state.hostSessionId = sessionId;
    state.hostAttached = true;
  }

  snapshot(): Record<string, SessionBinding> {
    return Object.fromEntries(
      Object.entries(this.load().sessions).map(([sessionId, binding]) => [
        sessionId,
        {
          ...binding,
          model: binding.model ? { ...binding.model } : null,
          ...(binding.completedTickets ? { completedTickets: [...binding.completedTickets] } : {}),
          ...(binding.pendingQueue ? { pendingQueue: [...binding.pendingQueue] } : {}),
        },
      ]),
    );
  }

  getSession(sessionId: string): SessionBinding | undefined { return this.load().sessions[sessionId]; }

  findForRole(roleId: string): { sessionId: string; binding: SessionBinding } | undefined {
    let active: { sessionId: string; binding: SessionBinding } | undefined;
    for (const [sessionId, binding] of Object.entries(this.load().sessions)) {
      if (binding.roleId !== roleId) continue;
      if (!active || timeOf(binding) >= timeOf(active.binding)) active = { sessionId, binding };
    }
    return active;
  }

  listWorkers(): Array<{ sessionId: string; binding: SessionBinding }> {
    return Object.entries(this.load().sessions)
      .filter(([, b]) => Boolean(b.slotId))
      .map(([sessionId, binding]) => ({ sessionId, binding }));
  }

  busyWorkers(): Array<{ sessionId: string; binding: SessionBinding }> {
    return this.listWorkers().filter(({ binding }) => binding.status === "busy");
  }

  nextSlotId(workspaceDir: string): string {
    let max = 0;
    for (const { binding } of this.listWorkers()) {
      const m = /^slot-(\d+)$/.exec(binding.slotId ?? "");
      if (m) max = Math.max(max, Number(m[1]));
    }
    const wtRoot = join(workspaceDir, ".worktrees");
    if (existsSync(wtRoot)) {
      try {
        for (const name of readdirSync(wtRoot)) {
          const m = /^slot-(\d+)$/.exec(name);
          if (m) max = Math.max(max, Number(m[1]));
        }
      } catch { /* ignore */ }
    }
    return `slot-${max + 1}`;
  }

  findActiveWorkerForTicket(ticketId: string): { sessionId: string; binding: SessionBinding } | undefined {
    for (const entry of this.listWorkers()) {
      if (entry.binding.status === "busy" && entry.binding.activeTicketId === ticketId) return entry;
    }
    return undefined;
  }

  findWorkerByTicket(ticketId: string): { sessionId: string; binding: SessionBinding } | undefined {
    for (const entry of this.listWorkers()) {
      const b = entry.binding;
      if (b.activeTicketId === ticketId || b.completedTickets?.includes(ticketId) || b.pendingQueue?.includes(ticketId)) {
        return entry;
      }
    }
    return undefined;
  }

  findLastCompletedWorker(roleId?: string, driverId?: string): { sessionId: string; binding: SessionBinding } | undefined {
    const recency = (b: SessionBinding) => {
      const doneAt = b.lastCompletedAt ? Date.parse(b.lastCompletedAt) : NaN;
      return Number.isFinite(doneAt) ? doneAt : timeOf(b);
    };
    const candidates = this.listWorkers()
      .filter(({ binding }) =>
        (binding.completedTickets?.length ?? 0) > 0 &&
        (!roleId || binding.roleId === roleId) &&
        (!driverId || !binding.driverId || binding.driverId === driverId),
      )
      .sort((a, b) => {
        if (a.binding.status === "idle" && b.binding.status !== "idle") return -1;
        if (a.binding.status !== "idle" && b.binding.status === "idle") return 1;
        return recency(b.binding) - recency(a.binding);
      });
    return candidates[0];
  }

  bind(
    sessionId: string,
    roleId: string,
    model: RoleModel | undefined,
    extra: Partial<Omit<SessionBinding, "roleId" | "model" | "boundAt">> = {},
  ): { binding: SessionBinding; created: boolean } {
    const state = this.load();
    const existing = state.sessions[sessionId];
    if (existing) {
      if (existing.roleId !== roleId) {
        throw new Error(`会话 "${sessionId}" 已绑定到角色 "${existing.roleId}"`);
      }
      return { binding: existing, created: false };
    }
    const binding: SessionBinding = {
      roleId,
      model: model ? { ...model } : null,
      boundAt: new Date().toISOString(),
      ...extra,
    };
    state.sessions[sessionId] = binding;
    return { binding, created: true };
  }

  updateSession(sessionId: string, patch: Partial<SessionBinding>): boolean {
    const existing = this.load().sessions[sessionId];
    if (!existing) return false;
    Object.assign(existing, patch);
    return true;
  }

  removeSession(sessionId: string): SessionBinding | undefined {
    const state = this.load();
    const existing = state.sessions[sessionId];
    if (!existing) return undefined;
    delete state.sessions[sessionId];
    return existing;
  }

  backfillModel(sessionId: string, model: RoleModel | undefined): boolean {
    if (!model) return false;
    const existing = this.load().sessions[sessionId];
    if (!existing || existing.model !== null) return false;
    existing.model = { ...model };
    return true;
  }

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
