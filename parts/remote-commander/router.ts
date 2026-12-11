/** Pure core /remote/* HTTP gateway: zero-LLM local commands, isolated life session & reply tracking. */
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { HttpRouteContext } from "../../core/contracts.ts";
import {
  buildPublicState, checkRemoteAccess, readBoardSnapshot, readJsonBody, sendJson,
  type ReqLike, type ResLike, type RouterDeps,
} from "./auth.ts";
import { ensureCompanionMounted } from "./companion-lazy.ts";
import { bindChatToSession, discoverImChannels } from "./delivery.ts";
import { clipText, formatTestCard } from "./formatter.ts";
import { buildRemoteGuide, seedRemoteAdapterExample } from "./guide.ts";
import { handleRemoteApproveRequest, runLifeSessionCleanup } from "./life-cleanup.ts";
import { dispatchLifePrompt } from "./life-session.ts";
import { executeLocalParsedCommand } from "./local-verbs.ts";
import { renderMobileRemoteHtml } from "./mobile-ui.ts";
import { parseRemoteCommand } from "./parser.ts";
import { dispatchCoordinatorPrompt } from "./reincarnate.ts";
import { maskToken } from "./store.ts";
import { formatStructuredRemotePrompt, hasStructuredFields } from "./structured.ts";
import type { RemoteCommandInput, RemoteCommandResult } from "./types.ts";

export type { RouterDeps } from "./auth.ts";
export { buildPublicState, checkRemoteAccess, isLoopbackPeer, isPrivateOrLoopbackPeer, readBoardSnapshot } from "./auth.ts";

export async function executeRemoteCommand(input: RemoteCommandInput, deps: RouterDeps): Promise<RemoteCommandResult> {
  const idKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  if (idKey) {
    const cached = deps.store.getCachedCommand(idKey);
    if (cached) return cached;
  }

  const snap = readBoardSnapshot(deps.chassis, deps.workspaceDir);
  const actor = input.senderId?.trim() || input.channel?.trim() || "remote";
  const requestId = typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : randomUUID();
  const mobileSessionId = typeof input.mobileSessionId === "string" && input.mobileSessionId.trim() ? input.mobileSessionId.trim() : "default";
  const rawWait = typeof input.waitMs === "number" && Number.isFinite(input.waitMs)
    ? input.waitMs
    : input.channel === "shellmind" ? 10_000 : 0;
  const waitMs = Math.min(25_000, Math.max(0, Math.floor(rawWait)));
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const tool = deps.chassis.getTools().find((t) => t.name === name);
    if (!tool) throw new Error(`工具 ${name} 当前未启用`);
    return tool.execute(args, { actor, role: "coordinator", workspaceDir: deps.workspaceDir });
  };

  const parsed = parseRemoteCommand(input.text, snap.questions);
  const hasText = input.text.trim().length > 0;
  const isExplicitVerb =
    parsed.kind !== "wish" &&
    (hasText || (!input.directWorker && input.tier !== "errand_no_qa" && !hasStructuredFields(input))) &&
    !(parsed.kind === "reply" && !parsed.explicit && input.contextMode === "life");

  let result: RemoteCommandResult;
  if (isExplicitVerb) {
    result = await executeLocalParsedCommand(parsed, snap, actor, callTool, deps);
  } else if (input.directWorker || input.tier === "errand_no_qa") {
    const prompt = formatStructuredRemotePrompt(input);
    const title = clipText(input.text || (Array.isArray(input.ownerQuotes) ? input.ownerQuotes[0] : "") || "远程快单任务", 32);
    const roleId = input.roleId?.trim() || deps.store.getConfig().errandRoleId || "worker.errand";
    try {
      const created = (await callTool("wb_ticket", {
        action: "quick", title, goal: prompt, roleId, skipQa: true, urgent: true,
      })) as Record<string, unknown>;
      const ticketId = typeof created?.ticketId === "string" ? created.ticketId : "";
      result = {
        ok: true, contractVersion: 2, mode: "errand", action: "errand_ticket", effectiveTier: "errand_no_qa",
        ...(ticketId ? { ticketId } : {}),
        reply: `🏃 已直派快单${ticketId ? `（${ticketId}）` : ""}（免 QA 快速结单），完成后立即回传结论。`,
        data: created,
      };
    } catch (err) {
      result = {
        ok: false, contractVersion: 2, mode: "unhandled", action: "errand_ticket", effectiveTier: "errand_no_qa",
        reply: `快单直派失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else {
    const effectiveTier = (input.escalateToMainBrain || (input.tier && input.tier !== "auto"))
      ? (input.tier === "l1_web" ? "l1_web" : "l3_main")
      : undefined;
    const isLifeRoute = input.contextMode === "life" || (input.channel === "shellmind" && input.contextMode !== "engineering");
    if (isLifeRoute) {
      result = await dispatchLifePrompt(input, { requestId, mobileSessionId, waitMs, effectiveTier }, deps);
    } else {
      const structured = hasStructuredFields(input);
      const prompt = structured ? formatStructuredRemotePrompt(input) : (parsed.kind === "wish" ? parsed.text : input.text.trim());
      const trackReply = Boolean(
        input.channel === "shellmind" || input.waitMs !== undefined || input.requestId !== undefined || input.contextMode === "engineering",
      );
      result = await dispatchCoordinatorPrompt(prompt, actor, {
        requestId, mobileSessionId, waitMs, trackReply, contractV2: structured, effectiveTier,
      }, deps);
    }
  }

  if (idKey && result.ok) deps.store.rememberCommand(idKey, result);
  return result;
}

export function registerRemoteRoutes(deps: RouterDeps): Array<{ suffix: string; handler: (ctx: HttpRouteContext) => Promise<void> | void }> {
  const { chassis, store } = deps;
  const registered: Array<{ suffix: string; handler: (ctx: HttpRouteContext) => Promise<void> | void }> = [];
  const mountRoute = (suffix: string, handler: (ctx: HttpRouteContext) => Promise<void> | void) => {
    registered.push({ suffix, handler });
    chassis.registerRoute?.(suffix, handler);
  };
  const methodOf = (req: ReqLike) => String(req?.method ?? "GET").toUpperCase();

  const guardGet = (fn: (ctx: HttpRouteContext) => Promise<void> | void) => async (ctx: HttpRouteContext) => {
    const req = ctx.req as ReqLike;
    const res = ctx.res as ResLike;
    if (methodOf(req) !== "GET") { res.setHeader?.("allow", "GET"); sendJson(res, 405, { ok: false, error: "请求方式不对，请使用 GET。" }); return; }
    const gate = checkRemoteAccess(req, store);
    if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
    await fn(ctx);
  };

  const guardPost = (
    opts: { loopbackOnly?: boolean; maxBytes?: number },
    fn: (body: Record<string, unknown>, ctx: HttpRouteContext) => Promise<void> | void,
  ) => async (ctx: HttpRouteContext) => {
    const req = ctx.req as ReqLike;
    const res = ctx.res as ResLike;
    if (methodOf(req) !== "POST") { res.setHeader?.("allow", "POST"); sendJson(res, 405, { ok: false, error: "请求方式不对，请使用 POST。" }); return; }
    const gate = checkRemoteAccess(req, store, { loopbackOnly: opts.loopbackOnly });
    if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
    let body: Record<string, unknown> = {};
    try { body = await readJsonBody(req, opts.maxBytes); } catch (err) {
      const msg = err instanceof Error ? err.message : "请求体不是合法 JSON";
      sendJson(res, msg.includes("上限") ? 413 : 400, { ok: false, error: msg });
      return;
    }
    await fn(body, ctx);
  };

  mountRoute("/remote/state", guardGet((ctx) => {
    const pub = buildPublicState(deps);
    const rawSince = ctx.url?.searchParams?.get("sinceSeq");
    const sinceSeq = rawSince !== null && rawSince !== undefined && rawSince !== "" ? Number(rawSince) : NaN;
    const events = Number.isFinite(sinceSeq) ? (chassis.timeline.readSince?.(sinceSeq) ?? []) : undefined;
    sendJson(ctx.res as ResLike, 200, {
      ok: true,
      ...pub,
      ...(events !== undefined ? { events, timeline: events } : {}),
      board: readBoardSnapshot(chassis, deps.workspaceDir),
    });
  }));

  mountRoute("/remote/discover", guardGet(async (ctx) => {
    sendJson(ctx.res as ResLike, 200, { ok: true, ...(await discoverImChannels(deps.getDshIm)) });
  }));

  mountRoute("/remote/guide", guardGet((ctx) => {
    const getMobileSlice = () => chassis.getStateContributions?.()?.mobileCompanion?.() as Record<string, unknown> | undefined;
    const guide = buildRemoteGuide({ getDshIm: deps.getDshIm, getApiBase: deps.getApiBase, homeDir: deps.homeDir, workspaceDir: deps.workspaceDir, getMobileSlice });
    const res = ctx.res as ResLike;
    if (ctx.url?.searchParams?.get("format") === "markdown") {
      res.statusCode = 200; res.setHeader?.("content-type", "text/markdown; charset=utf-8"); res.setHeader?.("cache-control", "no-store");
      res.end?.(guide.markdown);
      return;
    }
    sendJson(res, 200, { ok: true, ...guide });
  }));

  mountRoute("/remote/seed-adapter", guardPost({ loopbackOnly: true }, async (body, ctx) => {
    const t = body.template;
    const template = t === "push" || t === "bot" || t === "companion" ? t : "all";
    const targetDir = body.scope === "workspace" ? join(deps.workspaceDir, ".workbench", "parts") : join(deps.homeDir, "parts");
    if (template === "companion") {
      const mounted = await ensureCompanionMounted(deps, { force: true, targetDir });
      sendJson(ctx.res as ResLike, mounted.ok ? 200 : 500, mounted);
      return;
    }
    sendJson(ctx.res as ResLike, 200, {
      ok: true,
      ...seedRemoteAdapterExample({ targetDir, template, force: body.force === true, pkgRoot: deps.pkgRoot }),
    });
  }));

  mountRoute("/remote/ui", (ctx) => {
    const req = ctx.req as ReqLike;
    const res = ctx.res as ResLike;
    if (methodOf(req) !== "GET") { sendJson(res, 405, { ok: false, error: "仅支持 GET" }); return; }
    res.statusCode = 200; res.setHeader?.("content-type", "text/html; charset=utf-8"); res.setHeader?.("cache-control", "no-store");
    res.end?.(renderMobileRemoteHtml("/api/workbench-v2"));
  });

  mountRoute("/remote/config", guardPost({ loopbackOnly: true }, async (body, ctx) => {
    let next;
    try { next = store.updateConfig(body); } catch (err) {
      sendJson(ctx.res as ResLike, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    deps.onConfigUpdated?.(next.enabled);
    await deps.feishuIntake.sync({
      enabled: next.enabled, targets: next.targets, allowedSenders: next.feishuAllowedSenders,
      getDshIm: deps.getDshIm, signal: chassis.signal,
      onCommand: async (text, senderId, idKey) => (await executeRemoteCommand({ channel: "feishu", senderId, text, idempotencyKey: idKey }, deps)).reply,
    });
    chassis.emit("remote.updated", { at: next.updatedAt });
    sendJson(ctx.res as ResLike, 200, { ok: true, state: buildPublicState(deps) });
  }));

  mountRoute("/remote/test", guardPost({ loopbackOnly: true }, async (body, ctx) => {
    const cfg = store.getConfig();
    const botId = typeof body.botId === "string" ? body.botId.trim() : "";
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
    const targets = botId && targetId
      ? [{ botId, targetId, channel: typeof body.channel === "string" ? body.channel : undefined, label: typeof body.label === "string" ? body.label : undefined }]
      : cfg.targets;
    const text = formatTestCard(basename(deps.workspaceDir));
    if (targets.length === 0 && !cfg.webhookUrl) {
      await deps.dispatcher.notify({ kind: "test", text, force: true, targets: [] });
      chassis.emit("remote.updated", { at: new Date().toISOString() });
      sendJson(ctx.res as ResLike, 200, {
        ok: body.allowBroadcastOnly === true, broadcasted: true, sentCount: 0, failedCount: 0,
        message: "已发出测试事件（remote.notify）；若希望发到手机，请勾选微信/QQ 目标或让 AI 帮你接上你的推送软件。", state: buildPublicState(deps),
      });
      return;
    }
    const res = await deps.dispatcher.notify({ kind: "test", text, force: true, targets });
    chassis.emit("remote.updated", { at: new Date().toISOString() });
    const lastFail = store.getRecentDeliveries().find((d) => !d.ok);
    sendJson(ctx.res as ResLike, 200, {
      ok: res.sentCount > 0 && res.failedCount === 0, ...res,
      message: res.failedCount === 0 ? `测试消息已发出（共 ${res.sentCount} 个渠道），去手机看一眼吧！` : `${lastFail?.summary || "有渠道暂未送达"}：${lastFail?.hint || ""}`.trim(),
      state: buildPublicState(deps),
    });
  }));

  mountRoute("/remote/bind", guardPost({ loopbackOnly: true }, async (body, ctx) => {
    const botId = typeof body.botId === "string" ? body.botId.trim() : "";
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
    if (!botId || !targetId) { sendJson(ctx.res as ResLike, 400, { ok: false, message: "需要指定机器人和聊天目标。" }); return; }
    sendJson(ctx.res as ResLike, 200, await bindChatToSession(deps.getDshIm, botId, targetId, deps.getCoordinatorSessionId().trim()));
  }));

  mountRoute("/remote/command", guardPost({}, async (body, ctx) => {
    const rawWait = typeof body.waitMs === "number" ? body.waitMs : typeof body.waitMs === "string" && body.waitMs.trim() ? Number(body.waitMs) : undefined;
    const out = await executeRemoteCommand({
      channel: typeof body.channel === "string" ? body.channel : "http",
      senderId: typeof body.senderId === "string" ? body.senderId : "remote",
      text: typeof body.text === "string" ? body.text : "",
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
      requestId: typeof body.requestId === "string" ? body.requestId : undefined,
      mobileSessionId: typeof body.mobileSessionId === "string" ? body.mobileSessionId : undefined,
      mobileSessionTitle: typeof body.mobileSessionTitle === "string" ? body.mobileSessionTitle : undefined,
      waitMs: typeof rawWait === "number" && Number.isFinite(rawWait) ? rawWait : undefined,
      contextMode: body.contextMode === "life" || body.contextMode === "engineering" ? body.contextMode : undefined,
      tier: body.tier === "auto" || body.tier === "l1_web" || body.tier === "errand_no_qa" || body.tier === "l3_main" ? body.tier : undefined,
      escalateToMainBrain: body.escalateToMainBrain === true,
      facts: body.facts as RemoteCommandInput["facts"],
      ownerQuotes: Array.isArray(body.ownerQuotes) ? body.ownerQuotes.map((q) => String(q)) : undefined,
      l1Draft: typeof body.l1Draft === "string" ? body.l1Draft : undefined,
      taskId: typeof body.taskId === "string" ? body.taskId : undefined,
      directWorker: body.directWorker === true,
      ...(typeof body.roleId === "string" && body.roleId.trim() ? { roleId: body.roleId.trim() } : {}),
      ...(body.preferFallbackFlash === true ? { preferFallbackFlash: true } : {}),
      ...(body.skipMobileTools === true ? { skipMobileTools: true } : {}),
      ...(body.userApprovedOnce === true ? { userApprovedOnce: true } : {}),
      ...(body.resumeAfterHandoff === true ? { resumeAfterHandoff: true } : {}),
    }, deps);
    sendJson(ctx.res as ResLike, 200, out);
  }));

  mountRoute("/remote/approve", guardPost({}, (body, ctx) => {
    handleRemoteApproveRequest(body, deps, ctx.req as ReqLike, ctx.res as ResLike);
  }));

  mountRoute("/remote/life-session/cleanup", guardPost({}, async (body, ctx) => {
    sendJson(ctx.res as ResLike, 200, await runLifeSessionCleanup(body, deps));
  }));

  mountRoute("/remote/replies", guardGet((ctx) => {
    const reqId = ctx.url?.searchParams?.get("requestId")?.trim() || "";
    if (reqId) {
      const item = deps.replyTracker?.get(reqId) ?? null;
      sendJson(ctx.res as ResLike, 200, { ok: true, status: item ? item.status : "not_found", item });
      return;
    }
    const mobileSessionId = ctx.url?.searchParams?.get("mobileSessionId")?.trim() || undefined;
    const since = ctx.url?.searchParams?.get("since")?.trim() || undefined;
    sendJson(ctx.res as ResLike, 200, { ok: true, items: deps.replyTracker?.list({ mobileSessionId, since }) ?? [] });
  }));

  mountRoute("/remote/token", guardPost({ loopbackOnly: true }, (body, ctx) => {
    const action = typeof body.action === "string" ? body.action.trim() : "reveal";
    const token = action === "rotate" ? store.rotateToken() : store.revealToken();
    if (action === "rotate") chassis.emit("remote.updated", { at: new Date().toISOString() });
    const pub = buildPublicState(deps);
    sendJson(ctx.res as ResLike, 200, {
      ok: true, action, token, tokenHint: maskToken(token), contractVersion: 2,
      ...(pub.lanPort !== undefined ? { lanPort: pub.lanPort } : {}),
      ...(pub.lanListening !== undefined ? { lanListening: pub.lanListening } : {}),
      ...(pub.candidateUrls ? { candidateUrls: pub.candidateUrls } : {}),
    });
  }));

  return registered;
}
