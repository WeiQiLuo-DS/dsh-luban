/** Dedicated clean life-session isolation for mobile companion chats (zero .workbench/ contamination). */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RouterDeps } from "./auth.ts";
import { clipText } from "./formatter.ts";
import { toCommandResultFromOutcome } from "./reply-tracker.ts";
import { formatStructuredRemotePrompt } from "./structured.ts";
import type { RemoteCommandInput, RemoteCommandResult } from "./types.ts";

export interface LifeSessionResolution {
  ok: boolean;
  sessionId?: string;
  reused?: boolean;
  lifeWorkspaceDir?: string;
  error?: string;
}

const inflightSpawns = new Map<string, Promise<LifeSessionResolution>>();

export async function resolveOrCreateLifeSession(
  mobileSessionId: string | undefined,
  mobileSessionTitle: string | undefined,
  deps: RouterDeps,
): Promise<LifeSessionResolution> {
  const key = (typeof mobileSessionId === "string" ? mobileSessionId.trim() : "") || "default";
  const dedupeKey = `${deps.store.filePath}::${key}`;
  const existing = inflightSpawns.get(dedupeKey);
  if (existing) return existing;

  const task = (async (): Promise<LifeSessionResolution> => {
    const lifeWorkspaceDir = join(deps.homeDir, "mobile-life-workspace");
    mkdirSync(lifeWorkspaceDir, { recursive: true });

    const rt = deps.getRuntime?.();
    if (!rt || typeof rt.spawn !== "function") {
      return { ok: false, error: "当前电脑端会话引擎尚未就绪，请先打开或登录 DeepSeek 客户端。" };
    }

    const cachedSid = deps.store.getLifeSessionId(key);
    if (cachedSid) {
      if (typeof rt.getState === "function") {
        const st = await rt.getState(cachedSid).catch(() => null);
        if (st && (st.active || st.cursor >= 0)) {
          return { ok: true, sessionId: cachedSid, reused: true, lifeWorkspaceDir };
        }
      } else {
        return { ok: true, sessionId: cachedSid, reused: true, lifeWorkspaceDir };
      }
    }

    const cleanTitle = typeof mobileSessionTitle === "string" ? mobileSessionTitle.trim() : "";
    const title = cleanTitle ? `📱 ShellMind · ${clipText(cleanTitle, 24)}` : "📱 ShellMind 随身大脑";
    try {
      const spawned = await rt.spawn({ roleId: "", cwd: lifeWorkspaceDir, title });
      const newSid = typeof spawned?.sessionId === "string" ? spawned.sessionId.trim() : "";
      if (!newSid) return { ok: false, error: "创建随身大脑会话未返回有效的 sessionId" };
      deps.store.setLifeSessionId(key, newSid);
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
    (typeof input.l1Draft === "string" && input.l1Draft.trim().length > 0) ||
    (typeof input.taskId === "string" && input.taskId.trim().length > 0),
  );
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
  const cleanPrompt = hasExplicitStructuredFacts(input)
    ? formatStructuredRemotePrompt(input)
    : input.text.trim();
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
