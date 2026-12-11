/** Coordinator reincarnation & unattended remote auto-spawn handlers. */
import { bindChatToSession } from "./delivery.ts";
import type { RouterDeps } from "./auth.ts";
import { toCommandResultFromOutcome } from "./reply-tracker.ts";
import type { RemoteCommandResult } from "./types.ts";

export async function rebindImTargets(sid: string, deps: RouterDeps): Promise<void> {
  const targets = deps.store.getConfig().targets;
  for (const t of targets) {
    await bindChatToSession(deps.getDshIm, t.botId, t.targetId, sid).catch(() => {});
  }
}

export async function ensureCoordinatorSession(deps: RouterDeps): Promise<{
  ok: boolean;
  sessionId?: string;
  autoSpawned?: boolean;
  recoverySummary?: string;
}> {
  let sid = deps.getCoordinatorSessionId().trim();
  let autoSpawned = false;
  let recovery = "";

  if (!sid && typeof deps.spawnCoordinator === "function") {
    try {
      const sp = await deps.spawnCoordinator({ reason: "remote-auto-start", wake: false });
      if (sp && sp.ok !== false && typeof sp.sessionId === "string" && sp.sessionId.trim()) {
        sid = sp.sessionId.trim();
        autoSpawned = true;
        recovery = typeof sp.recoverySummary === "string" ? sp.recoverySummary : "";
      }
    } catch {
      /* fall through to friendly prompt */
    }
  }
  if (!sid) return { ok: false };
  return { ok: true, sessionId: sid, autoSpawned, recoverySummary: recovery };
}

export async function runReincarnateCommand(
  note: string | undefined,
  actor: string,
  deps: RouterDeps,
): Promise<RemoteCommandResult> {
  if (typeof deps.spawnCoordinator !== "function") {
    return {
      ok: false,
      mode: "unhandled",
      action: "reincarnate",
      reply: "当前宿主环境暂不支持自动拉起新主控，请在电脑端新建对话后绑定。",
    };
  }
  let sp: Awaited<ReturnType<NonNullable<RouterDeps["spawnCoordinator"]>>>;
  try {
    sp = await deps.spawnCoordinator({ reason: "remote-reincarnate", wake: false });
  } catch (err) {
    return {
      ok: false,
      mode: "unhandled",
      action: "reincarnate",
      reply: `主控转生失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!sp || sp.ok === false || typeof sp.sessionId !== "string" || !sp.sessionId.trim()) {
    return {
      ok: false,
      mode: "unhandled",
      action: "reincarnate",
      reply: `主控转生失败：${sp?.error || "未能创建新会话"}`,
    };
  }
  const sid = sp.sessionId.trim();
  const rec = sp.recoverySummary?.trim() || "空白开局";
  const prompt = note
    ? `[主控转生交接 · 来自 ${actor}] 你是刚转生接棒的新主控会话。台面磁盘恢复摘要：${rec}。\n用户最新交代：${note}`
    : `[主控转生交接 · 来自 ${actor}] 你是刚转生接棒的新主控会话（上下文全新干净）。台面磁盘恢复摘要：${rec}。请简短报到并继续跟进台面事项。`;
  await deps.sendToCoordinator(sid, prompt);
  await rebindImTargets(sid, deps);
  return {
    ok: true,
    mode: "coordinator",
    action: "reincarnate",
    reply: "♻️ 已完成主控转生！新主控会话已接管台面蓝图与工单，桌面窗口已自动切入新对话。",
    data: {
      sessionId: sid,
      previousSessionId: sp.previousSessionId ?? null,
      recoverySummary: rec,
    },
  };
}

export async function deliverOrAutoSpawnWish(
  wishText: string,
  actor: string,
  deps: RouterDeps,
): Promise<RemoteCommandResult> {
  const ensured = await ensureCoordinatorSession(deps);
  if (!ensured.ok || !ensured.sessionId) {
    return {
      ok: false,
      mode: "unhandled",
      action: "wish",
      reply: `目前还没有开启工作台总控对话。想记为待办可以直接发「新建：${wishText.slice(0, 24)}」，或在电脑端先开启工作台。`,
    };
  }
  const sid = ensured.sessionId;
  const autoSpawned = Boolean(ensured.autoSpawned);
  const recovery = ensured.recoverySummary ?? "";

  const forwarded = await deps.sendToCoordinator(sid, `[来自手机远程消息 · ${actor}] ${wishText}`);
  if (autoSpawned) await rebindImTargets(sid, deps);
  if (!forwarded.ok) {
    return {
      ok: false,
      mode: "unhandled",
      action: "wish",
      reply: `暂时联系不上总控 AI（${forwarded.error || "会话忙"}）。你也可以发「新建：xxx」直接排进任务队列。`,
    };
  }

  return {
    ok: true,
    mode: "coordinator",
    action: "wish",
    sessionId: sid,
    sessionScope: "coordinator",
    reply: autoSpawned
      ? "🚀 当前工程尚未开启主控，已自动拉起新主控会话并转达你的需求！"
      : "💬 已把你的话转达给总控 AI，有结果会第一时间通知你。",
    ...(autoSpawned ? { data: { sessionId: sid, autoSpawned: true, recoverySummary: recovery } } : {}),
  };
}

export async function dispatchCoordinatorPrompt(
  prompt: string,
  actor: string,
  opts: {
    requestId: string;
    mobileSessionId: string;
    waitMs: number;
    trackReply: boolean;
    contractV2: boolean;
    effectiveTier?: "l1_web" | "l3_main";
  },
  deps: RouterDeps,
): Promise<RemoteCommandResult> {
  const rt = deps.getRuntime?.();
  if (opts.trackReply && deps.replyTracker && rt && typeof rt.waitForReply === "function") {
    const ensured = await ensureCoordinatorSession(deps);
    if (ensured.ok && ensured.sessionId && !ensured.sessionId.startsWith("external:")) {
      const sid = ensured.sessionId;
      const out = await deps.replyTracker.dispatchAndWait({
        requestId: opts.requestId,
        mobileSessionId: opts.mobileSessionId,
        dshSessionId: sid,
        sessionScope: "coordinator",
        waitMs: opts.waitMs,
        rt,
        chassis: deps.chassis,
        sendFn: () => deps.sendToCoordinator(sid, `[来自手机远程消息 · ${actor}] ${prompt}`),
      });
      if (ensured.autoSpawned) await rebindImTargets(sid, deps);
      return toCommandResultFromOutcome(out, {
        requestId: opts.requestId,
        sessionId: sid,
        sessionScope: "coordinator",
        effectiveTier: opts.effectiveTier,
        fallbackReply: "💬 已把你的话转达给总控 AI，有结果会第一时间通知你。",
      });
    }
  }
  const res = await deliverOrAutoSpawnWish(prompt, actor, deps);
  return {
    ...res,
    ...(opts.contractV2 || opts.effectiveTier ? { contractVersion: 2 } : {}),
    ...(opts.effectiveTier ? { effectiveTier: opts.effectiveTier } : {}),
  };
}
