/** Pure core /remote/* HTTP gateway: zero-LLM local commands, generic quick-worker & structured pass-through. */
import { basename, join } from "node:path";
import type { HttpRouteContext } from "../../core/contracts.ts";
import {
  buildPublicState, checkRemoteAccess, readBoardSnapshot, readJsonBody, sendJson,
  type ReqLike, type ResLike, type RouterDeps,
} from "./auth.ts";
import { bindChatToSession, discoverImChannels } from "./delivery.ts";
import { clipText, formatHelpCard, formatStatusCard, formatTestCard } from "./formatter.ts";
import { buildRemoteGuide, seedRemoteAdapterExample } from "./guide.ts";
import { renderMobileRemoteHtml } from "./mobile-ui.ts";
import { parseRemoteCommand, resolveOptionAnswer } from "./parser.ts";
import { deliverOrAutoSpawnWish, runReincarnateCommand } from "./reincarnate.ts";
import { maskToken, setWorkspacePaused } from "./store.ts";
import type { RemoteCommandInput, RemoteCommandResult } from "./types.ts";

export type { RouterDeps } from "./auth.ts";
export { buildPublicState, checkRemoteAccess, isLoopbackPeer, isPrivateOrLoopbackPeer, readBoardSnapshot } from "./auth.ts";

function formatStructuredRemotePrompt(input: RemoteCommandInput): string {
  const quotes = Array.isArray(input.ownerQuotes) ? input.ownerQuotes.map((q) => String(q ?? "").trim()).filter(Boolean) : [];
  const factLines = Array.isArray(input.facts)
    ? input.facts.map((f) => `- ${String(f ?? "").trim()}`).filter((s) => s.length > 2)
    : input.facts && typeof input.facts === "object"
      ? Object.entries(input.facts).map(([k, v]) => `- ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      : [];
  const rawDraft = typeof input.l1Draft === "string" ? input.l1Draft.trim() : "";
  const blocks: string[] = [];
  if (input.taskId) blocks.push(`关联任务单号：${input.taskId}`);
  if (quotes.length > 0) blocks.push(`【机主原话】\n${quotes.map((q) => `> ${q}`).join("\n")}`);
  else if (input.text.trim()) blocks.push(`【机主原话】\n> ${input.text.trim()}`);
  if (factLines.length > 0) blocks.push(`【现场事实】\n${factLines.join("\n")}`);
  if (rawDraft) blocks.push(`【端侧参考草稿】\n${rawDraft}`);
  if (quotes.length > 0 && input.text.trim() && !quotes.includes(input.text.trim())) blocks.push(`【补充说明】\n${input.text.trim()}`);
  return blocks.join("\n\n").trim() || input.text.trim();
}

function hasStructuredFields(input: RemoteCommandInput): boolean {
  return Boolean(
    input.escalateToMainBrain || input.directWorker || input.roleId || (input.tier && input.tier !== "auto") ||
    input.contextMode || input.facts !== undefined || input.ownerQuotes !== undefined || input.l1Draft !== undefined,
  );
}

export async function executeRemoteCommand(input: RemoteCommandInput, deps: RouterDeps): Promise<RemoteCommandResult> {
  const idKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  if (idKey) {
    const cached = deps.store.getCachedCommand(idKey);
    if (cached) return cached;
  }

  const snap = readBoardSnapshot(deps.chassis, deps.workspaceDir);
  const actor = input.senderId?.trim() || input.channel?.trim() || "remote";
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const tool = deps.chassis.getTools().find((t) => t.name === name);
    if (!tool) throw new Error(`工具 ${name} 当前未启用`);
    return tool.execute(args, { actor, role: "coordinator", workspaceDir: deps.workspaceDir });
  };

  let result: RemoteCommandResult;
  if (input.directWorker || input.tier === "errand_no_qa") {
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
  } else if (input.escalateToMainBrain || (input.tier && input.tier !== "auto")) {
    const prompt = formatStructuredRemotePrompt(input);
    const res = await deliverOrAutoSpawnWish(prompt, actor, deps);
    result = { ...res, contractVersion: 2, effectiveTier: input.tier === "l1_web" ? "l1_web" : "l3_main" };
  } else {
    const parsed = parseRemoteCommand(input.text, snap.questions);
    if (parsed.kind === "help") {
      result = { ok: true, mode: "local", action: "help", reply: formatHelpCard() };
    } else if (parsed.kind === "status") {
      result = { ok: true, mode: "local", action: "status", reply: formatStatusCard(snap), data: snap };
    } else if (parsed.kind === "pause") {
      setWorkspacePaused(deps.workspaceDir, true, `remote:${actor}`);
      deps.chassis.emit("remote.updated", { paused: true, at: new Date().toISOString() });
      result = {
        ok: true, mode: "local", action: "pause", data: { paused: true },
        reply: "⏸ 已暂停自动往下派单！正在做的任务会安全收尾，新任务会先排队等你恢复（发「继续」即可开闸）。",
      };
    } else if (parsed.kind === "resume") {
      setWorkspacePaused(deps.workspaceDir, false);
      deps.chassis.emit("remote.updated", { paused: false, at: new Date().toISOString() });
      result = {
        ok: true, mode: "local", action: "resume", data: { paused: false },
        reply: snap.held > 0 ? `▶ 已恢复自动派单（另有 ${snap.held} 个手动暂存任务保持待确认状态）。` : "▶ 已恢复自动派单，工作台继续往前推。",
      };
    } else if (parsed.kind === "restart") {
      try {
        const reloadRes = (await callTool("wb_reload", { mode: "auto" })) as Record<string, unknown>;
        if (reloadRes && reloadRes.ok === false) {
          result = { ok: false, mode: "local", action: "restart", reply: `暂时无法重启：${String(reloadRes.error || reloadRes.reason || "当前宿主环境不支持")}`, data: reloadRes };
        } else {
          const tier = String(reloadRes?.tier || reloadRes?.mode || "hot");
          result = {
            ok: true, mode: "local", action: "restart", data: reloadRes,
            reply: tier === "hot" ? "♻️ 已执行无感热更新，工作台不用重启就已是最新状态。" : "🟡 已预约无打扰静默重启，等当前代理和电脑操作空闲几秒后就会自动重启并向你报平安。",
          };
        }
      } catch (err) {
        result = { ok: false, mode: "local", action: "restart", reply: `暂时无法重启：${err instanceof Error ? err.message : String(err)}` };
      }
    } else if (parsed.kind === "ticket") {
      try {
        const title = clipText(parsed.text, 28) || "手机新增任务";
        const created = (await callTool("wb_ticket", { action: "quick", title, goal: parsed.text })) as Record<string, unknown>;
        const tid = String(created?.ticketId || "");
        result = {
          ok: true, mode: "local", action: "ticket", data: created,
          reply: snap.paused ? `📝 已记入暂存队列（${tid || title}），等你发「继续」就会立刻安排 AI 开始做。` : `🚀 已新建任务 ${tid ? `（${tid}）` : ""} 并送入执行队列！做好或验收时会提醒你。`,
        };
      } catch (err) {
        result = { ok: false, mode: "local", action: "ticket", reply: `记任务失败：${err instanceof Error ? err.message : String(err)}` };
      }
    } else if (parsed.kind === "reply") {
      if (snap.questions.length === 0) {
        result = { ok: true, mode: "local", action: "reply", reply: "✅ 目前没有待拍板的问题，直接发「新建：你的想法」即可加任务。" };
      } else {
        const target = parsed.questionRef
          ? snap.questions.find((q) => q.questionId === parsed.questionRef)
          : parsed.index ? snap.questions[parsed.index - 1] : snap.questions.length === 1 ? snap.questions[0] : undefined;
        if (!target) {
          const list = snap.questions.map((q, i) => `${i + 1}. ${clipText(q.question, 60)}`).join("\n");
          result = { ok: false, mode: "unhandled", action: "reply", reply: `当前有 ${snap.questions.length} 个问题在等拍板，请带题号回复（比如「1 选2」）：\n${list}` };
        } else {
          try {
            const answer = resolveOptionAnswer(target, parsed.answer);
            const resolved = await callTool("wb_ticket", { action: "resolve_question", questionId: target.questionId, answer });
            result = { ok: true, mode: "local", action: "reply", reply: `👍 已收到你的决定：「${clipText(answer, 60)}」，已转告 AI 继续往下做！`, data: resolved };
          } catch (err) {
            result = { ok: false, mode: "unhandled", action: "reply", reply: `裁决提交失败（可能该问题已被关闭）：${err instanceof Error ? err.message : String(err)}` };
          }
        }
      }
    } else if (parsed.kind === "reincarnate") {
      result = await runReincarnateCommand(parsed.note, actor, deps);
    } else if (hasStructuredFields(input)) {
      const prompt = formatStructuredRemotePrompt(input);
      const res = await deliverOrAutoSpawnWish(prompt, actor, deps);
      result = { ...res, contractVersion: 2 };
    } else {
      result = await deliverOrAutoSpawnWish(parsed.text, actor, deps);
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
      ...(events !== undefined ? { events } : {}),
      board: readBoardSnapshot(chassis, deps.workspaceDir),
    });
  }));

  mountRoute("/remote/discover", guardGet(async (ctx) => {
    sendJson(ctx.res as ResLike, 200, { ok: true, ...(await discoverImChannels(deps.getDshIm)) });
  }));

  mountRoute("/remote/guide", guardGet((ctx) => {
    const guide = buildRemoteGuide({ getDshIm: deps.getDshIm, getApiBase: deps.getApiBase, homeDir: deps.homeDir, workspaceDir: deps.workspaceDir });
    const res = ctx.res as ResLike;
    if (ctx.url?.searchParams?.get("format") === "markdown") {
      res.statusCode = 200; res.setHeader?.("content-type", "text/markdown; charset=utf-8"); res.setHeader?.("cache-control", "no-store");
      res.end?.(guide.markdown);
      return;
    }
    sendJson(res, 200, { ok: true, ...guide });
  }));

  mountRoute("/remote/seed-adapter", guardPost({ loopbackOnly: true }, (body, ctx) => {
    const t = body.template;
    const template = t === "push" || t === "bot" || t === "companion" ? t : "all";
    const targetDir = body.scope === "workspace" ? join(deps.workspaceDir, ".workbench", "parts") : join(deps.homeDir, "parts");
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
    const out = await executeRemoteCommand({
      channel: typeof body.channel === "string" ? body.channel : "http",
      senderId: typeof body.senderId === "string" ? body.senderId : "remote",
      text: typeof body.text === "string" ? body.text : "",
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
      contextMode: body.contextMode === "life" || body.contextMode === "engineering" ? body.contextMode : undefined,
      tier: body.tier === "auto" || body.tier === "l1_web" || body.tier === "errand_no_qa" || body.tier === "l3_main" ? body.tier : undefined,
      escalateToMainBrain: body.escalateToMainBrain === true,
      facts: body.facts as RemoteCommandInput["facts"],
      ownerQuotes: Array.isArray(body.ownerQuotes) ? body.ownerQuotes.map((q) => String(q)) : undefined,
      l1Draft: typeof body.l1Draft === "string" ? body.l1Draft : undefined,
      taskId: typeof body.taskId === "string" ? body.taskId : undefined,
      directWorker: body.directWorker === true,
      ...(typeof body.roleId === "string" && body.roleId.trim() ? { roleId: body.roleId.trim() } : {}),
    }, deps);
    sendJson(ctx.res as ResLike, 200, out);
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
