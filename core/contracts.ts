/**
 * dsh-workbench-v2 core contracts.
 * Four orthogonal interfaces + single self-describing PartDefinition + unified TimelineEvent.
 * Zero external runtime dependencies.
 */

export {
  WORKBENCH_DIR_NAME,
  resolveDshRoot,
  resolveWorkbenchHome,
  resolveWorkbenchDir,
  resolveBlueprintPath,
  resolveTicketsRoot,
  resolvePreviewDir,
  resolvePreviewIndexPath,
} from "./dsh-home.ts";

export interface HostApprovalRequest {
  sessionId?: string;
  toolName: string;
  callId: string;
  reason: string;
  rawInput?: Record<string, unknown>;
  isDangerous: boolean;
  signal?: AbortSignal;
}

export type HostApprovalDecision = "approved" | "rejected" | "cancelled" | "unavailable" | "policy-never";
export type HostApprovalHandler = (req: HostApprovalRequest) => Promise<HostApprovalDecision>;

export interface ToolGuardContext {
  roleCategory?: "coordinator" | "worker" | "qa";
  roleId?: string;
  cwd?: string;
  workspaceDir?: string;
  requestApproval?: HostApprovalHandler;
  signal?: AbortSignal;
}

export interface PanelProvider {
  id: string;
  title: string;
  group: "core" | "plugin" | "settings";
  icon: string;
  whenToShow: string;
  entryUrl?: string;
  focusSchema?: Record<string, string>;
  defaultSize: { w: number; h: number };
  minSize?: { w: number; h: number };
  render: (ctx: Record<string, unknown>) => unknown;
}

export interface RoleProvider {
  id: string;
  extends?: string;
  category: "coordinator" | "worker" | "qa" | "chat";
  name: string;
  icon: string;
  color: string;
  promptInjection: string;
  tools: {
    allow?: string[];
    deny?: string[];
    pythonRuntime?: boolean;
  };
  knowledgeMounts?: string[];
  runtime: {
    driver?: string;
    preset?: string;
    model?: { provider?: string; model: string; reasoningEffort?: string };
    isolation: string;
    preCheck?: string[];
  };
  workflowSteps?: string[];
  rules: string[];
  qaHint: string;
  skipQa?: boolean;
}

export interface AgentSessionHandle {
  sessionId: string;
  driverId: string;
  roleId: string;
  meta?: Record<string, unknown>;
}

export interface RuntimeSessionState {
  cursor: number;
  active: boolean;
  running: boolean;
  queue?: unknown[];
  pendingInput?: unknown;
  notFound?: boolean;
  transientError?: boolean;
}

export interface RuntimeWaitReplyResult {
  reason: string;
  cursor: number;
  reply: string;
  model?: string;
  provider?: string;
  pendingInput?: unknown;
  lastToolError?: string;
  interrupted?: boolean;
  stepSummaries?: string[];
}

/** Generic outbound driver for any agent runtime (built-in DSH session, ACP, CLI, or remote). */
export interface AgentRuntimeDriver {
  id: string;
  name: string;
  isAvailable: () => Promise<boolean> | boolean;
  spawn: (opts: {
    roleId: string;
    title: string;
    cwd: string;
    systemPrompt?: string;
    model?: { provider?: string; model: string; reasoningEffort?: string };
    tools?: { allow?: string[]; deny?: string[] };
    /** Optional local MCP/HTTP endpoint letting a wrapped external harness call DSH's own custom tools. */
    mcpEndpoint?: string;
  }) => Promise<AgentSessionHandle>;
  send: (
    sessionId: string,
    content: string,
    mode?: "queue" | "steer",
  ) => Promise<{ accepted: boolean; reply?: string }>;
  getState?: (sessionId: string) => Promise<RuntimeSessionState | null>;
  waitForReply?: (
    sessionId: string,
    opts?: { afterSeq?: number; timeoutMs?: number; maxMessages?: number; signal?: AbortSignal },
  ) => Promise<RuntimeWaitReplyResult>;
  subscribe?: (
    sessionId: string,
    onEvent: (ev: { type: string; payload: unknown }) => void,
  ) => () => void;
  renameSession?: (sessionId: string, title: string) => Promise<{ ok: boolean; title?: string; error?: string } | void>;
  deleteSession?: (sessionId: string) => Promise<{ ok: boolean; removedDirs?: number; error?: string } | void>;
  stop: (sessionId: string) => Promise<void>;
}

export interface IsolationHandle {
  workDir: string;
  driverId: string;
  meta: Record<string, unknown>;
}

export interface IsolationDriver {
  id: string;
  isAvailable: (workspaceDir: string) => Promise<boolean>;
  prepare: (ticketId: string, workspaceDir: string, opts?: { targetWorkDir?: string }) => Promise<IsolationHandle>;
  diff: (workDir: string) => Promise<string>;
  merge: (workDir: string, workspaceDir: string) => Promise<void>;
  cleanup: (workDir: string) => Promise<void>;
}

export interface KnowledgeHit {
  snippet: string;
  source: string;
  locator?: string;
  validFrom?: string;
  score?: number;
}

export interface KnowledgeSource {
  id: string;
  name: string;
  kind: "memory" | "corpus" | "capability";
  getIndex?: () => Promise<string>;
  query: (
    q: string,
    opts?: { topK?: number; asOf?: string; filter?: Record<string, unknown> },
  ) => Promise<KnowledgeHit[]>;
}

export type TimelineKind =
  | "draft"
  | "decision"
  | "sync"
  | "handoff"
  | "ticket"
  | "lesson"
  | "question"
  | "system";

export interface LiveActivityEntry {
  at: string;
  tool: string;
  phase: "start" | "end";
  summary: string;
  ticketId?: string;
}

export interface SessionLiveActivity {
  sessionId: string;
  roleId?: string;
  ticketId?: string;
  activeTool?: { name: string; summary: string; startedAt: string };
  lastTool?: { name: string; summary?: string; finishedAt: string; ok: boolean };
  turnState: "running" | "idle" | "idle_unsubmitted";
  updatedAt: string;
}

export interface TimelineEventInput {
  kind: TimelineKind;
  topic: string;
  actor: string;
  summary: string;
  to?: string;
  validFrom?: string;
  validUntil?: string;
  supersedes?: string;
  whyChanged?: string;
  data?: Record<string, unknown>;
}

export interface TimelineEvent extends TimelineEventInput {
  id: string;
  seq: number;
  recordedAt: string;
  validFrom: string;
}

export interface ToolParamSpec {
  type: "string" | "number" | "boolean" | "object" | "array";
  description: string;
  required?: true;
  items?: Record<string, unknown>;
}

export interface WorkbenchToolDef {
  name: string;
  description: string;
  roles: Array<"coordinator" | "worker" | "qa" | "chat" | string>;
  parameters: Record<string, ToolParamSpec>;
  execute: (
    args: Record<string, unknown>,
    callCtx: { actor?: string; role?: string; roleId?: string; sessionId?: string; cwd?: string; workspaceDir: string },
  ) => Promise<unknown>;
}

export interface PartEnv {
  workspaceDir: string;
  homeDir: string;
  config: Record<string, unknown>;
}

/** Single self-describing source of truth for UI, Coordinator, external agents, and runtime. */
export interface PartMeta {
  id: string;
  name: string;
  summary: string;
  requires: string[];
  provides: string[];
  standalone: boolean;
}

export interface PartDefinition extends PartMeta {
  isReady?: (env: PartEnv) => Promise<boolean> | boolean;
  mount: (chassis: WorkbenchChassis, env: PartEnv) => Promise<void> | void;
}

export interface TimelineReaderWriter {
  append: (input: TimelineEventInput) => TimelineEvent;
  readAll: () => TimelineEvent[];
  readSince: (afterSeq: number) => TimelineEvent[];
}

export interface HttpRouteContext {
  req: unknown;
  res: unknown;
  url: URL;
}

export type RouteHandler = (ctx: HttpRouteContext) => Promise<void> | void;

export interface RegisteredRoute {
  suffix: string;
  handler: RouteHandler;
  kind?: "exact" | "prefix";
}

export interface ToolResultContext {
  sessionId: string;
  actor: string;
  role?: string;
  roleId?: string;
  ticketId?: string;
  toolName: string;
  args?: Record<string, unknown>;
}

export type ToolResultHook = (
  ctx: ToolResultContext,
) => Promise<string | null | void> | string | null | void;

export interface WorkerPrepInput {
  ticketId: string;
  roleId: string;
  isolation: string;
  workspaceDir: string;
  slotDir?: string;
  reuseFrom?: string;
}

export interface WorkerPrepResult {
  workDir: string;
  driverId: string;
  branch?: string;
  meta?: Record<string, unknown>;
  cleanup?: () => Promise<void>;
}

export type WorkerPrepHook = (
  input: WorkerPrepInput,
) => Promise<WorkerPrepResult | undefined> | WorkerPrepResult | undefined;

export interface TicketFinalizeInput {
  ticketId: string;
  workspaceDir: string;
  ticketDir: string;
  meta?: Record<string, unknown>;
}

export interface TicketFinalizeResult {
  ok: boolean;
  merged?: boolean;
  conflict?: boolean;
  branch?: string;
  workDir?: string;
  detail?: string;
}

export type TicketFinalizeHook = (
  input: TicketFinalizeInput,
) => Promise<TicketFinalizeResult | undefined>;

export interface RoleToolGrant {
  id: string;
  roles: string[];
  allow: string[];
}

export interface WorkbenchChassis {
  readonly signal: AbortSignal;
  readonly timeline: TimelineReaderWriter;
  registerPanel: (panel: PanelProvider) => void;
  unregisterPanel?: (panelId: string) => void;
  registerRole: (role: RoleProvider) => void;
  /** Drop a hot-loaded custom role so a deleted role stops appearing in state and menus. */
  unregisterRole?: (roleId: string) => void;
  registerRoleToolGrant?: (grant: RoleToolGrant) => void;
  unregisterRoleToolGrant?: (grantId: string) => void;
  getRoleToolGrants?: () => RoleToolGrant[];
  registerRuntime?: (driver: AgentRuntimeDriver) => void;
  registerIsolation: (driver: IsolationDriver) => void;
  registerKnowledge: (source: KnowledgeSource) => void;
  registerTool: (tool: WorkbenchToolDef) => void;
  unregisterTool?: (name: string) => void;
  contributeState?: (key: string, fn: () => unknown) => void;
  uncontributeState?: (key: string) => void;
  getStateContributions?: () => Record<string, () => unknown>;
  registerRoute?: (suffix: string, handler: RouteHandler, opts?: { kind?: "exact" | "prefix" }) => void;
  unregisterRoute?: (suffix: string) => void;
  getRoutes?: () => RegisteredRoute[];
  onToolResult?: (hook: ToolResultHook) => () => void;
  getToolResultHooks?: () => ToolResultHook[];
  onPrepareWorker?: (hook: WorkerPrepHook) => () => void;
  getWorkerPrepHooks?: () => WorkerPrepHook[];
  onFinalizeTicket?: (hook: TicketFinalizeHook) => () => void;
  getFinalizeTicketHooks?: () => TicketFinalizeHook[];
  contributeBootMemory?: (provider: () => Promise<string>) => void;
  getBootMemory?: () => Promise<string>;
  getSessionFeed?: (sessionId: string) => LiveActivityEntry[];
  getHostSessionTurnState?: (sessionId: string) => "running" | "idle" | "unknown";
  getLiveActivity?: () => Record<string, SessionLiveActivity>;
  readHumanMessages?: (sessionId: string, sinceIso?: string, maxChars?: number) => Promise<Array<{ at: string; text: string }>>;
  emit: (event: string, payload: unknown) => void;
  on: (event: string, listener: (payload: unknown) => void) => () => void;
  getPanels: () => PanelProvider[];
  getRoles: () => RoleProvider[];
  getRuntimes?: () => AgentRuntimeDriver[];
  getIsolations: () => IsolationDriver[];
  getKnowledgeSources: () => KnowledgeSource[];
  getTools: () => WorkbenchToolDef[];
}

export interface MountedPartReport extends PartMeta {
  status: "active" | "disabled" | "not-ready";
}

export interface KernelRuntime {
  handleTool: (
    name: string,
    args: Record<string, unknown>,
    callCtx?: { actor?: string; role?: string; roleId?: string; sessionId?: string; cwd?: string },
  ) => Promise<unknown>;
  listParts: () => MountedPartReport[];
  getChassis: () => WorkbenchChassis;
  getBootMemory?: () => Promise<string>;
  getLiveActivity?: () => Record<string, SessionLiveActivity>;
  dispose: () => Promise<void>;
}
