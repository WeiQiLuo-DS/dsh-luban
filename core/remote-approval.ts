/**
 * Shared mobile approval registry & active mobile turn context.
 * Lives in core/ so external-router and remote-commander stay decoupled.
 */
import { randomUUID } from "node:crypto";

export type MobileApprovalDecision = "approved" | "rejected";

export interface PendingMobileApproval {
  approvalId: string;
  sessionId: string;
  toolName: string;
  reason: string;
  callId?: string;
  createdAt: string;
  status: "pending" | MobileApprovalDecision | "expired";
  resolve: (decision: MobileApprovalDecision) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ActiveMobileTurn {
  requestId: string;
  mobileSessionId: string;
  dshSessionId: string;
  preferFallbackFlash?: boolean;
  skipMobileTools?: boolean;
  resumeAfterHandoff?: boolean;
  startedAt: string;
}

interface RemoteBridgeStore {
  approvals: Map<string, PendingMobileApproval>;
  recentDecisions: Map<string, { decision: MobileApprovalDecision; sessionId: string; atMs: number }>;
  approvedOnceSessions: Map<string, { remaining: number; atMs: number }>;
  activeTurns: Map<string, ActiveMobileTurn>;
  turnPreferFlash: Map<string, boolean>;
  emitApproval?: (payload: Record<string, unknown>) => void;
}

const REGISTRY_KEY = Symbol.for("dsh-workbench-v2.remote-approval-registry");
const DECISION_TTL_MS = 10 * 60 * 1000;

function getStore(): RemoteBridgeStore {
  const g = globalThis as Record<symbol, RemoteBridgeStore | undefined>;
  if (!g[REGISTRY_KEY]) {
    g[REGISTRY_KEY] = {
      approvals: new Map(),
      recentDecisions: new Map(),
      approvedOnceSessions: new Map(),
      activeTurns: new Map(),
      turnPreferFlash: new Map(),
    };
  }
  return g[REGISTRY_KEY]!;
}

function pruneExpired(store: RemoteBridgeStore, now = Date.now()): void {
  for (const [id, rec] of store.recentDecisions) {
    if (now - rec.atMs > DECISION_TTL_MS) store.recentDecisions.delete(id);
  }
  for (const [sid, rec] of store.approvedOnceSessions) {
    if (now - rec.atMs > DECISION_TTL_MS || rec.remaining <= 0) store.approvedOnceSessions.delete(sid);
  }
}

export function setMobileApprovalEmitter(fn: ((payload: Record<string, unknown>) => void) | undefined): void {
  getStore().emitApproval = fn;
}

export function registerActiveMobileTurn(turn: ActiveMobileTurn): () => void {
  const store = getStore();
  store.activeTurns.set(turn.dshSessionId, turn);
  if (turn.preferFallbackFlash) store.turnPreferFlash.set(turn.dshSessionId, true);
  return () => {
    if (store.activeTurns.get(turn.dshSessionId)?.requestId === turn.requestId) {
      store.activeTurns.delete(turn.dshSessionId);
      store.turnPreferFlash.delete(turn.dshSessionId);
    }
  };
}

export function getActiveMobileTurn(sessionId?: string): ActiveMobileTurn | undefined {
  const store = getStore();
  if (sessionId && store.activeTurns.has(sessionId)) {
    return store.activeTurns.get(sessionId);
  }
  let latest: ActiveMobileTurn | undefined;
  for (const t of store.activeTurns.values()) latest = t;
  return latest;
}

export function shouldPreferFallbackFlashForTurn(sessionId?: string): boolean {
  const store = getStore();
  if (sessionId && store.turnPreferFlash.get(sessionId)) return true;
  for (const v of store.turnPreferFlash.values()) {
    if (v) return true;
  }
  return false;
}

export function grantUserApprovedOnce(sessionId: string, count = 1): void {
  const clean = sessionId.trim();
  if (!clean) return;
  const store = getStore();
  pruneExpired(store);
  const cur = store.approvedOnceSessions.get(clean)?.remaining ?? 0;
  store.approvedOnceSessions.set(clean, { remaining: cur + Math.max(1, count), atMs: Date.now() });
}

export function consumeUserApprovedOnce(sessionId?: string): boolean {
  const store = getStore();
  pruneExpired(store);
  const clean = typeof sessionId === "string" ? sessionId.trim() : "";
  const tryKey = (key: string): boolean => {
    const rec = store.approvedOnceSessions.get(key);
    if (!rec || rec.remaining <= 0) return false;
    rec.remaining -= 1;
    if (rec.remaining <= 0) store.approvedOnceSessions.delete(key);
    return true;
  };
  if (clean && tryKey(clean)) return true;
  if (clean) {
    for (const [k, t] of store.activeTurns) {
      if (t.requestId === clean || t.mobileSessionId === clean || clean.endsWith(`:${k}`)) {
        if (tryKey(k)) return true;
      }
    }
  }
  return false;
}

export function createMobileApprovalRequest(opts: {
  sessionId: string;
  toolName: string;
  reason: string;
  callId?: string;
  timeoutMs?: number;
}): { approvalId: string; promise: Promise<MobileApprovalDecision | "timeout"> } {
  const store = getStore();
  pruneExpired(store);
  const approvalId = `apr-${randomUUID().slice(0, 10)}`;
  const timeoutMs = Math.max(500, opts.timeoutMs ?? 60_000);
  const turn = getActiveMobileTurn(opts.sessionId);
  let resolveOuter!: (v: MobileApprovalDecision | "timeout") => void;
  const promise = new Promise<MobileApprovalDecision | "timeout">((resolve) => {
    resolveOuter = resolve;
  });
  const entry: PendingMobileApproval = {
    approvalId,
    sessionId: opts.sessionId,
    toolName: opts.toolName,
    reason: opts.reason,
    ...(opts.callId ? { callId: opts.callId } : {}),
    createdAt: new Date().toISOString(),
    status: "pending",
    resolve: (decision) => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.status = decision;
      store.approvals.delete(approvalId);
      store.recentDecisions.set(approvalId, { decision, sessionId: opts.sessionId, atMs: Date.now() });
      resolveOuter(decision);
    },
  };
  entry.timer = setTimeout(() => {
    if (entry.status !== "pending") return;
    entry.status = "expired";
    store.approvals.delete(approvalId);
    resolveOuter("timeout");
  }, timeoutMs);
  entry.timer.unref?.();
  store.approvals.set(approvalId, entry);

  try {
    store.emitApproval?.({
      approvalId,
      sessionId: opts.sessionId,
      ...(turn ? { requestId: turn.requestId, mobileSessionId: turn.mobileSessionId } : {}),
      toolName: opts.toolName,
      reason: opts.reason,
      createdAt: entry.createdAt,
    });
  } catch { /* ignore listener errors */ }

  return { approvalId, promise };
}

export function resolveMobileApproval(
  approvalId: string,
  decision: MobileApprovalDecision,
): { ok: boolean; found: boolean; approvalId: string; decision: MobileApprovalDecision; sessionId?: string } {
  const cleanId = approvalId.trim();
  const store = getStore();
  pruneExpired(store);
  const pending = store.approvals.get(cleanId);
  if (pending) {
    const sid = pending.sessionId;
    if (decision === "approved") grantUserApprovedOnce(sid, 1);
    pending.resolve(decision);
    return { ok: true, found: true, approvalId: cleanId, decision, sessionId: sid };
  }
  const active = [...store.activeTurns.values()][0];
  store.recentDecisions.set(cleanId, { decision, sessionId: active?.dshSessionId || "", atMs: Date.now() });
  if (decision === "approved" && active?.dshSessionId) {
    grantUserApprovedOnce(active.dshSessionId, 1);
  }
  return { ok: true, found: false, approvalId: cleanId, decision, ...(active?.dshSessionId ? { sessionId: active.dshSessionId } : {}) };
}

export function getLatestApprovalForSession(sessionId?: string): { approvalId: string; toolName: string; reason: string } | undefined {
  const store = getStore();
  for (const item of store.approvals.values()) {
    if (!sessionId || item.sessionId === sessionId) {
      return { approvalId: item.approvalId, toolName: item.toolName, reason: item.reason };
    }
  }
  return undefined;
}
