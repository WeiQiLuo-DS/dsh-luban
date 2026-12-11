/** Types and channel display helpers for Part 16 · remote-commander. */

export const CHANNEL_LABELS: Record<string, string> = {
  weixin: "微信",
  wechat: "微信",
  qq: "QQ",
  feishu: "飞书",
  lark: "飞书",
  wecom: "企业微信",
  dingtalk: "钉钉",
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
  whatsapp: "WhatsApp",
  matrix: "Matrix",
};

export function channelLabelOf(raw: unknown): string {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (key && CHANNEL_LABELS[key]) || (key || "聊天机器人");
}

export interface DshImBotInfo {
  botId?: string;
  id?: string;
  channel?: string;
  name?: string;
  connected?: boolean;
  status?: string;
}

export interface DshImDescribeResult {
  botId?: string;
  channel?: string;
  connected?: boolean;
  account?: { fingerprint?: string; name?: string };
  capabilities?: string[];
}

export interface DshImTargetInfo {
  targetId?: string;
  id?: string;
  name?: string;
  kind?: string;
  sessionSync?: { enabled?: boolean; state?: string };
}

export interface DshImLike {
  listBots?: () => Promise<DshImBotInfo[]>;
  describeBot?: (botId: string) => Promise<DshImDescribeResult>;
  listTargets?: (botId: string) => Promise<DshImTargetInfo[]>;
  send?: (
    botId: string,
    targetId: string,
    text: string,
    opts?: { format?: "plain" | "markdown" },
  ) => Promise<unknown>;
  bindSession?: (botId: string, targetId: string, sessionId: string) => Promise<unknown>;
  clearSession?: (botId: string, targetId: string) => Promise<unknown>;
  setSessionSync?: (botId: string, targetId: string, enabled: boolean) => Promise<unknown>;
  consumeInbound?: (
    botId: string,
    opts: {
      expectedFingerprint: string;
      signal?: AbortSignal;
      onEvent: (ev: Record<string, unknown>, meta?: { signal?: AbortSignal }) => Promise<{ accepted: boolean }>;
    },
  ) => Promise<(() => void) | void> | (() => void);
  replyChecked?: (
    botId: string,
    replyRoute: unknown,
    text: string,
    opts: { expectedFingerprint: string; format?: "plain" | "markdown" },
  ) => Promise<unknown>;
}

export interface RemoteTargetBinding {
  botId: string;
  targetId: string;
  channel?: string;
  label?: string;
  feishuIntake?: boolean;
}

export interface RemoteNotifyPrefs {
  questions: boolean;
  qaReviews: boolean;
  alerts: boolean;
  restart: boolean;
}

export interface RemoteConfig {
  version: 1;
  enabled: boolean;
  targets: RemoteTargetBinding[];
  webhookUrl: string;
  webhookSecret: string;
  notify: RemoteNotifyPrefs;
  token: string;
  feishuAllowedSenders?: string[];
  lanPort?: number;
  errandRoleId?: string;
  lifeSessions?: Record<string, string>;
  lastLifeMobileSessionId?: string;
  updatedAt: string;
}

export interface DeliveryLogItem {
  at: string;
  kind: string;
  channel: string;
  target: string;
  ok: boolean;
  summary: string;
  hint?: string;
}

export interface RemoteCommandInput {
  channel?: string;
  senderId?: string;
  text: string;
  workspaceDir?: string;
  idempotencyKey?: string;
  requestId?: string;
  mobileSessionId?: string;
  mobileSessionTitle?: string;
  waitMs?: number;
  contextMode?: "life" | "engineering";
  tier?: "auto" | "l1_web" | "errand_no_qa" | "l3_main";
  escalateToMainBrain?: boolean;
  facts?: string[] | Record<string, unknown>;
  ownerQuotes?: string[];
  l1Draft?: string;
  taskId?: string;
  directWorker?: boolean;
  roleId?: string;
  preferFallbackFlash?: boolean;
  skipMobileTools?: boolean;
  userApprovedOnce?: boolean;
  resumeAfterHandoff?: boolean;
}

export type RemoteFailureKind =
  | "phone_offline"
  | "handoff_required"
  | "approval_required"
  | "model_rate_limit"
  | "tool_timeout"
  | "tool_failed"
  | "interrupted"
  | "empty_reply";

export interface RemoteCommandResult {
  ok: boolean;
  mode: "local" | "coordinator" | "life" | "errand" | "duplicate" | "unhandled";
  reply: string;
  action?: string;
  contractVersion?: number;
  effectiveTier?: "l1_web" | "errand_no_qa" | "l3_main";
  ticketId?: string;
  pending?: boolean;
  requestId?: string;
  sessionId?: string;
  sessionScope?: "life" | "coordinator";
  model?: string;
  failureKind?: RemoteFailureKind;
  stepReached?: string;
  humanReason?: string;
  handoffPackage?: Record<string, unknown>;
  approvalId?: string;
  data?: unknown;
}

export type RemoteReplyStatus = "pending" | "done" | "input_required" | "error";

export interface RemoteReplyRecord {
  ok: boolean;
  status: RemoteReplyStatus;
  requestId: string;
  mobileSessionId: string;
  dshSessionId: string;
  sessionScope: "life" | "coordinator";
  reply: string;
  model?: string;
  provider?: string;
  progressText?: string;
  backgroundAppActive?: boolean;
  appName?: string;
  failureKind?: RemoteFailureKind;
  stepReached?: string;
  humanReason?: string;
  handoffPackage?: Record<string, unknown>;
  approvalId?: string;
  createdAt: string;
  completedAt?: string;
}

export interface RemotePublicState {
  contractVersion: number;
  enabled: boolean;
  paused: boolean;
  imAvailable: boolean;
  targets: RemoteTargetBinding[];
  webhookUrl: string;
  hasWebhookSecret: boolean;
  notify: RemoteNotifyPrefs;
  hasToken: boolean;
  tokenHint: string;
  lanPort?: number;
  lanListening?: boolean;
  lanError?: string;
  errandRoleId: string;
  candidateUrls?: string[];
  latestSeq: number;
  mobileDevice?: Record<string, unknown>;
  pendingMobileActions?: Array<Record<string, unknown>>;
  recentDeliveries: DeliveryLogItem[];
  feishuActiveBots: string[];
  commandEndpoint: string;
  mobileUiUrl: string;
  guideEndpoint: string;
  globalPartsDir: string;
  quickExamples: string[];
  updatedAt: string;
}

export interface OpenQuestionSummary {
  questionId: string;
  topic?: string;
  question: string;
  options: string[];
  ticketId?: string;
}

export interface BoardStatusSnapshot {
  inProgress: number;
  inReview: number;
  backlog: number;
  held: number;
  done: number;
  paused: boolean;
  busyWorkers: number;
  questions: OpenQuestionSummary[];
  workspaceName: string;
}
