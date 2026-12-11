/** Single persistent life-session isolation for mobile companion chats (zero .workbench/ contamination). */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { grantUserApprovedOnce } from "../../core/remote-approval.ts";
import type { RouterDeps } from "./auth.ts";
import { toCommandResultFromOutcome } from "./reply-tracker.ts";
import { formatStructuredRemotePrompt } from "./structured.ts";
import type { RemoteCommandInput, RemoteCommandResult } from "./types.ts";

export const LIFE_SESSION_TITLE = "📱 ShellMind 随身大脑";
export const TOPIC_SWITCH_PREFIX = "[📱 手机切换了新对话，请独立回答以下新问题，无需延续上方旧话题]\n\n";

export interface LifeSessionResolution {
  ok: boolean;
  sessionId?: string;
  reused?: boolean;
  lifeWorkspaceDir?: string;
  error?: string;
}

const inflightSpawns = new Map<string, Promise<LifeSessionResolution>>();
const warmedSessions = new Set<string>();

export function stripLifeDraftBoilerplate(raw: string): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return "";
  text = text
    .replace(/\[前序参考草稿（供主脑审视甄别）\]\s*/g, "")
    .replace(/\[端侧参考草稿\]\s*/g, "")
    .replace(/【端侧参考草稿】\s*/g, "")
    .replace(/（仅作参考，请主脑核实后回答）\s*/g, "");
  const filtered = text
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return true;
      if (/^\[?(?:前序状态|端侧状态|错误状态|status|errorCode)[:：\s]/i.test(trimmed)) return false;
      if (/^(?:⚠️|❌)\s*(?:端侧|前序|L1).*(?:失败|超时|未连上|不可用|错误)/i.test(trimmed)) return false;
      return true;
    })
    .join("\n")
    .trim();
  return filtered;
}

export async function resolveOrCreateLifeSession(
  _mobileSessionId: string | undefined,
  _mobileSessionTitle: string | undefined,
  deps: RouterDeps,
): Promise<LifeSessionResolution> {
  const dedupeKey = `${deps.store.filePath}::default`;
  const existing = inflightSpawns.get(dedupeKey);
  if (existing) return existing;

  const task = (async (): Promise<LifeSessionResolution> => {
    const lifeWorkspaceDir = join(deps.homeDir, "mobile-life-workspace");
    mkdirSync(lifeWorkspaceDir, { recursive: true });

    const rt = deps.getRuntime?.();
    if (!rt || typeof rt.spawn !== "function") {
      return { ok: false, error: "当前电脑端会话引擎尚未就绪，请先打开或登录 DeepSeek 客户端。" };
    }

    const cachedSid = deps.store.getLifeSessionId("default");
    if (cachedSid) {
      if (typeof rt.getState === "function") {
        let stateCheckError = false;
        let st: Awaited<ReturnType<NonNullable<typeof rt.getState>>> | undefined;
        try {
          st = await rt.getState(cachedSid);
        } catch {
          stateCheckError = true;
        }
        const isExplicitlyNotFound =
          !stateCheckError &&
          (st === null ||
            st?.notFound === true ||
            (st !== undefined && !st.active && st.cursor < 0 && !st.transientError));
        if (!isExplicitlyNotFound) {
          return { ok: true, sessionId: cachedSid, reused: true, lifeWorkspaceDir };
        }
      } else {
        return { ok: true, sessionId: cachedSid, reused: true, lifeWorkspaceDir };
      }
    }

    const hasCompanionBrain = Boolean(deps.chassis.getRoles?.().some((r) => r.id === "companion.brain"));
    try {
      const spawned = await rt.spawn({
        roleId: hasCompanionBrain ? "companion.brain" : "",
        cwd: lifeWorkspaceDir,
        title: LIFE_SESSION_TITLE,
      });
      const newSid = typeof spawned?.sessionId === "string" ? spawned.sessionId.trim() : "";
      if (!newSid) return { ok: false, error: "创建随身大脑会话未返回有效的 sessionId" };
      deps.store.setLifeSessionId("default", newSid);
      return { ok: true, sessionId: newSid, reused: false, lifeWorkspaceDir };
    } catch (err) {
      return {
        ok: false,
        error: `创建随身大脑会话失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  })().finally(() => {
    if (inflightSpawns.get(dedupeKey) === task) inflightSpawns.delete(dedupeKey);
  });

  inflightSpawns.set(dedupeKey, task);
  return task;
}

function hasExplicitStructuredFacts(input: RemoteCommandInput): boolean {
  return Boolean(
    input.facts !== undefined ||
    (Array.isArray(input.ownerQuotes) && input.ownerQuotes.some((q) => String(q ?? "").trim().length > 0)) ||
    (typeof input.l1Draft === "string" && stripLifeDraftBoilerplate(input.l1Draft).length > 0) ||
    (typeof input.taskId === "string" && input.taskId.trim().length > 0),
  );
}

function buildCompanionHeader(input: RemoteCommandInput): string {
  if (input.skipMobileTools === true || input.resumeAfterHandoff === true) {
    return "[ShellMind 随身主脑 · 仅推理总结] 请直接基于已有上下文推理回答，不要再调用 wb_mobile 手机工具。";
  }
  const flashHint = input.preferFallbackFlash === true ? ", preferFallbackFlash: true" : "";
  return `[ShellMind 随身主脑] 直接处理推理与总结；任何手机 App 搜索/比价/订票/多步 UI 操作，严禁自行遍历 UI 树，请单次调用 wb_mobile({ op: "delegate_errand", goal, app${flashHint} }) 委派外勤轻骑执行并汇总摘要。`;
}

export async function dispatchLifePrompt(
  input: RemoteCommandInput,
  opts: { requestId: string; mobileSessionId: string; waitMs: number; effectiveTier?: "l1_web" | "l3_main" },
  deps: RouterDeps,
): Promise<RemoteCommandResult> {
  const life = await resolveOrCreateLifeSession(opts.mobileSessionId, input.mobileSessionTitle, deps);
  if (!life.ok || !life.sessionId) {
    return {
      ok: false, contractVersion: 2, mode: "unhandled", action: "life_chat",
      ...(opts.effectiveTier ? { effectiveTier: opts.effectiveTier } : {}),
      requestId: opts.requestId, sessionScope: "life",
      reply: life.error || "随身大脑会话未就绪",
    };
  }
  const rt = deps.getRuntime?.();
  if (!rt || typeof rt.send !== "function") {
    return {
      ok: false, contractVersion: 2, mode: "unhandled", action: "life_chat",
      ...(opts.effectiveTier ? { effectiveTier: opts.effectiveTier } : {}),
      requestId: opts.requestId, sessionId: life.sessionId, sessionScope: "life",
      reply: "当前电脑端会话引擎尚未就绪。",
    };
  }

  const prevMobileSid = deps.store.getLastLifeMobileSessionId?.() || "";
  const switchedTopic = Boolean(life.reused && prevMobileSid && prevMobileSid !== opts.mobileSessionId);
  deps.store.setLastLifeMobileSessionId?.(opts.mobileSessionId);

  if (input.userApprovedOnce === true) {
    grantUserApprovedOnce(life.sessionId, 1);
  }

  const cleanedDraft = typeof input.l1Draft === "string" ? stripLifeDraftBoilerplate(input.l1Draft) : undefined;
  const cleanedText = stripLifeDraftBoilerplate(input.text);
  const cleanedInput: RemoteCommandInput = {
    ...input,
    text: cleanedText || input.text.trim(),
    ...(cleanedDraft !== undefined ? { l1Draft: cleanedDraft || undefined } : {}),
  };

  const body = hasExplicitStructuredFacts(cleanedInput)
    ? formatStructuredRemotePrompt(cleanedInput)
    : cleanedInput.text.trim();

  const needsHeader =
    !life.reused ||
    !warmedSessions.has(life.sessionId) ||
    switchedTopic ||
    input.skipMobileTools === true ||
    input.resumeAfterHandoff === true ||
    input.preferFallbackFlash === true;
  warmedSessions.add(life.sessionId);

  const prefix = `${switchedTopic ? TOPIC_SWITCH_PREFIX : ""}${needsHeader ? `${buildCompanionHeader(input)}\n\n` : ""}`;
  const cleanPrompt = `${prefix}${body}`.trim();

  if (deps.replyTracker) {
    const out = await deps.replyTracker.dispatchAndWait({
      requestId: opts.requestId,
      mobileSessionId: opts.mobileSessionId,
      dshSessionId: life.sessionId,
      sessionScope: "life",
      waitMs: opts.waitMs,
      rt,
      chassis: deps.chassis,
      prompt: cleanPrompt,
      preferFallbackFlash: input.preferFallbackFlash === true,
      skipMobileTools: input.skipMobileTools === true,
      resumeAfterHandoff: input.resumeAfterHandoff === true,
    });
    return toCommandResultFromOutcome(out, {
      requestId: opts.requestId,
      sessionId: life.sessionId,
      sessionScope: "life",
      effectiveTier: opts.effectiveTier,
      fallbackReply: "💬 已送达随身大脑，稍后可查看回复。",
    });
  }
  try {
    const sent = await rt.send(life.sessionId, cleanPrompt, "queue");
    if (sent.accepted === false) {
      return {
        ok: false, contractVersion: 2, mode: "unhandled", action: "life_chat",
        requestId: opts.requestId, sessionId: life.sessionId, sessionScope: "life",
        reply: sent.reply || "随身大脑会话暂忙",
      };
    }
    return {
      ok: true, contractVersion: 2, mode: "life", action: "life_chat", pending: false,
      requestId: opts.requestId, sessionId: life.sessionId, sessionScope: "life",
      reply: sent.reply?.trim() || "💬 已送达随身大脑。",
    };
  } catch (err) {
    return {
      ok: false, contractVersion: 2, mode: "unhandled", action: "life_chat",
      requestId: opts.requestId, sessionId: life.sessionId, sessionScope: "life",
      reply: `发送失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
