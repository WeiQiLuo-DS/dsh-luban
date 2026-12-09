/** Public types shared by the session-orchestrator engine, spawner, and part. */
import type { AgentRuntimeDriver, RoleProvider, TimelineReaderWriter, WorkerPrepHook } from "../../core/contracts.ts";
import type { RoleModel, SessionBinding } from "./state.ts";

export interface OffPeakGateHook {
  checkTicket: (ticket: ReviewTicket, roleModel?: RoleModel, roleId?: string) => { deferred: boolean; reason?: string; nextSwitchAt?: number };
}

export interface SessionOrchestratorOptions {
  workspaceDir: string;
  config?: Record<string, unknown>;
  timeline: TimelineReaderWriter;
  getRoles: () => RoleProvider[];
  getRuntimes?: () => AgentRuntimeDriver[];
  registerRuntime?: (driver: AgentRuntimeDriver) => void;
  getWorkerPrepHooks?: () => WorkerPrepHook[];
  getBootMemory?: () => Promise<string>;
  readHumanMessages?: (sessionId: string, sinceIso?: string, maxChars?: number) => Promise<Array<{ at: string; text: string }>>;
  getHostSessionTurnState?: (sessionId: string) => "running" | "idle" | "unknown";
  hasActiveTool?: (sessionId: string) => boolean;
  emit?: (event: string, payload: unknown) => void;
  offpeakGate?: OffPeakGateHook;
  signal?: AbortSignal;
}

export interface EnsureInput {
  /** Host-injected session id (session created / project opened). */
  sessionId?: string;
  /** The host's current model; inherited by roles without an explicit model. */
  model?: RoleProvider["runtime"]["model"];
}

export interface SessionRecord {
  roleId: string;
  sessionId: string;
  driverId?: string;
  model: RoleModel | null;
  slotId?: string;
  slotDir?: string;
  status?: "busy" | "idle";
  activeTicketId?: string;
  completedTickets?: string[];
  pendingQueue?: string[];
}

export type FailurePhase = "bind" | "state" | "role" | "driver" | "available" | "spawn" | "notify" | "isolation";

export interface SessionFailure {
  roleId: string;
  phase: FailurePhase;
  message: string;
  driverId?: string;
  sessionId?: string;
  ticketId?: string;
}

export interface EnsureResult {
  ok: boolean;
  degraded: boolean;
  hostAttached: boolean;
  bound: SessionRecord[];
  spawned: SessionRecord[];
  reused: SessionRecord[];
  failed: SessionFailure[];
  recoverySummary?: string;
}

export interface SyncResult {
  qaSessionId?: string;
  spawned: SessionRecord[];
  notified: string[];
  queued?: string[];
  held?: string[];
  waiting?: string[];
  deferredOffpeak?: string[];
  failed: SessionFailure[];
}

export interface ReviewTicket {
  ticketId: string;
  ticketPath: string;
  usageGuidePath: string;
  roleId?: string;
  title?: string;
  reuseFrom?: string;
  held?: boolean;
  urgent?: boolean;
  skipQa?: boolean;
  tier?: string;
  dependsOn?: string[];
  slotId?: string;
  branch?: string;
  isolationDriver?: string;
  /** Optional isolated worktree directory where worker builds and QA verifies before merge. */
  workDir?: string;
  /**
   * True when review.md already exists and is at least as new as usage-guide.md: the ticket
   * already carries the latest verdict, so a restart/sync must not re-dispatch it to QA.
   */
  reviewFresh?: boolean;
  /** File mtimes: a reworked or re-submitted ticket looks new again. */
  stamp: string;
}

export interface OrchestratorSnapshot {
  hostAttached: boolean;
  hostSessionId?: string;
  statePath: string;
  sessions: Record<string, SessionBinding>;
}
