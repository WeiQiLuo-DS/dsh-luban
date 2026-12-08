/** Access gates, JSON body parser, board snapshot reader, and safe public state builder. */
import { basename, join } from "node:path";
import type { WorkbenchChassis } from "../../core/contracts.ts";
import type { RemoteDispatcher } from "./delivery.ts";
import type { FeishuIntakeManager } from "./feishu-intake.ts";
import { isWorkspacePaused, maskToken, type RemoteConfigStore } from "./store.ts";
import type { BoardStatusSnapshot, DshImLike, OpenQuestionSummary, RemotePublicState } from "./types.ts";

export interface ReqLike {
  method?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
  socket?: { remoteAddress?: string };
  connection?: { remoteAddress?: string };
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
}

export interface ResLike {
  statusCode?: number;
  setHeader?: (name: string, value: string) => void;
  end?: (body?: string) => void;
}

export interface RouterDeps {
  chassis: WorkbenchChassis;
  workspaceDir: string;
  homeDir: string;
  store: RemoteConfigStore;
  dispatcher: RemoteDispatcher;
  feishuIntake: FeishuIntakeManager;
  getDshIm: () => DshImLike | null | undefined;
  getCoordinatorSessionId: () => string;
  sendToCoordinator: (sessionId: string, message: string) => Promise<{ ok: boolean; error?: string }>;
  spawnCoordinator?: (opts?: {
    reason?: string;
    wake?: boolean;
    prompt?: string;
    title?: string;
  }) => Promise<{
    ok?: boolean;
    sessionId?: string;
    previousSessionId?: string | null;
    recoverySummary?: string;
    error?: string;
  }>;
  getApiBase: () => string;
}

function headerValue(req: ReqLike, name: string): string {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = headers[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" ? value.trim() : "";
  }
  return "";
}

export function isLoopbackPeer(req: ReqLike): boolean {
  const raw = String(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "").trim();
  if (!raw) return true;
  const addr = raw.replace(/^::ffff:/i, "").toLowerCase();
  return addr === "127.0.0.1" || addr === "::1";
}

function hasProxyHop(req: ReqLike): boolean {
  return ["x-forwarded-for", "x-real-ip", "forwarded"].some((h) => headerValue(req, h) !== "");
}

function checkSameHostOrigin(req: ReqLike): boolean {
  const origin = headerValue(req, "origin");
  if (!origin) return true;
  if (origin === "null") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = headerValue(req, "host");
    return Boolean(host) && parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function checkRemoteAccess(
  req: ReqLike,
  store: RemoteConfigStore,
  opts: { requireWriteHeader?: boolean; loopbackOnly?: boolean } = {},
): { ok: boolean; status: number; message: string } {
  const auth = headerValue(req, "authorization");
  if (/^Bearer\s+/i.test(auth)) {
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (opts.loopbackOnly && (!isLoopbackPeer(req) || hasProxyHop(req))) {
      return { ok: false, status: 403, message: "出于安全保护，查看或重置访问密钥只能在本机电脑操作。" };
    }
    if (store.verifyToken(token)) return { ok: true, status: 200, message: "ok" };
    return { ok: false, status: 401, message: "访问密钥不对，请在电脑端「手机遥控」里复制最新的密钥。" };
  }

  if (!isLoopbackPeer(req) || hasProxyHop(req)) {
    return { ok: false, status: 401, message: "需要访问密钥：请在手机页面输入电脑工作台里的访问密钥。" };
  }
  if (!checkSameHostOrigin(req)) {
    return { ok: false, status: 403, message: "请求来源不匹配，请从工作台本机页面重试。" };
  }
  if (opts.requireWriteHeader && headerValue(req, "x-workbench-remote") !== "1") {
    return { ok: false, status: 403, message: "缺少安全校验请求头，请从工作台界面重试。" };
  }
  return { ok: true, status: 200, message: "ok" };
}

export function sendJson(res: ResLike, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(JSON.stringify(body ?? null));
}

export async function readJsonBody(req: ReqLike): Promise<Record<string, unknown>> {
  let text = "";
  if (req.body !== undefined) {
    text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  } else if (typeof req?.[Symbol.asyncIterator] === "function") {
    for await (const chunk of req as AsyncIterable<unknown>) {
      text += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    }
  }
  if (!text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("请求内容格式不对，请传 JSON 对象。");
  }
  return parsed as Record<string, unknown>;
}

export function readBoardSnapshot(chassis: WorkbenchChassis, workspaceDir: string): BoardStatusSnapshot {
  const contributions = chassis.getStateContributions?.() ?? {};
  let rawTickets: Record<string, unknown> = {};
  let rawQuestions: unknown = [];
  try {
    if (typeof contributions.tickets === "function") rawTickets = (contributions.tickets() as Record<string, unknown>) ?? {};
  } catch { /* ignore */ }
  try {
    if (typeof contributions.questions === "function") rawQuestions = contributions.questions();
  } catch { /* ignore */ }

  const cols = (rawTickets?.columns && typeof rawTickets.columns === "object"
    ? rawTickets.columns
    : {}) as Record<string, unknown[]>;
  const counts = (rawTickets?.counts && typeof rawTickets.counts === "object"
    ? rawTickets.counts
    : {}) as Record<string, number>;
  const backlogList = Array.isArray(cols.backlog) ? cols.backlog : [];
  const inProgressList = Array.isArray(cols.inProgress) ? cols.inProgress : [];
  const inReviewList = Array.isArray(cols.inReview) ? cols.inReview : [];
  const doneList = Array.isArray(cols.done) ? cols.done : [];
  const held = backlogList.filter((t) => t && typeof t === "object" && (t as { held?: unknown }).held === true).length;
  const busyWorkers = inProgressList.filter(
    (t) => Boolean(t && typeof t === "object" && (t as { workerSessionId?: unknown }).workerSessionId),
  ).length;

  const questions: OpenQuestionSummary[] = Array.isArray(rawQuestions)
    ? rawQuestions
        .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
        .map((q) => ({
          questionId: String(q.questionId || q.eventId || ""),
          topic: typeof q.topic === "string" ? q.topic : undefined,
          question: String(q.question || ""),
          options: Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === "string") : [],
          ticketId: typeof q.ticketId === "string" ? q.ticketId : undefined,
        }))
        .filter((q) => q.questionId && q.question)
    : [];

  return {
    inProgress: typeof counts.inProgress === "number" ? counts.inProgress : inProgressList.length,
    inReview: typeof counts.inReview === "number" ? counts.inReview : inReviewList.length,
    backlog: typeof counts.backlog === "number" ? counts.backlog : backlogList.length,
    held,
    done: typeof counts.done === "number" ? counts.done : doneList.length,
    paused: isWorkspacePaused(workspaceDir),
    busyWorkers,
    questions,
    workspaceName: basename(workspaceDir) || workspaceDir,
  };
}

export function buildPublicState(deps: RouterDeps): RemotePublicState {
  const cfg = deps.store.getConfig();
  const apiBase = (deps.getApiBase() || "/api/workbench-v2").replace(/\/+$/, "");
  const im = deps.getDshIm?.();
  return {
    enabled: cfg.enabled,
    paused: isWorkspacePaused(deps.workspaceDir),
    imAvailable: Boolean(im && (typeof im.send === "function" || typeof im.listBots === "function")),
    targets: cfg.targets,
    webhookUrl: cfg.webhookUrl,
    hasWebhookSecret: Boolean(cfg.webhookSecret),
    notify: cfg.notify,
    hasToken: Boolean(cfg.token),
    tokenHint: maskToken(cfg.token),
    recentDeliveries: deps.store.getRecentDeliveries(),
    feishuActiveBots: deps.feishuIntake.activeBots(),
    commandEndpoint: `${apiBase}/remote/command`,
    mobileUiUrl: `${apiBase}/remote/ui`,
    guideEndpoint: `${apiBase}/remote/guide`,
    globalPartsDir: join(deps.homeDir, "parts"),
    quickExamples: ["进度", "1", "新建：把确认按钮改成绿色", "暂停", "继续", "重启"],
    updatedAt: cfg.updatedAt,
  };
}
