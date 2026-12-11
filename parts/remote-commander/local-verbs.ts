/** Zero-LLM local workbench command handlers for Part 16 · remote-commander. */
import type { RouterDeps } from "./auth.ts";
import { clipText, formatHelpCard, formatStatusCard } from "./formatter.ts";
import { resolveOptionAnswer, type ParsedCommand } from "./parser.ts";
import { runReincarnateCommand } from "./reincarnate.ts";
import { setWorkspacePaused } from "./store.ts";
import type { BoardStatusSnapshot, RemoteCommandResult } from "./types.ts";

export async function executeLocalParsedCommand(
  parsed: Exclude<ParsedCommand, { kind: "wish" }>,
  snap: BoardStatusSnapshot,
  actor: string,
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  deps: RouterDeps,
): Promise<RemoteCommandResult> {
  if (parsed.kind === "help") return { ok: true, mode: "local", action: "help", reply: formatHelpCard() };
  if (parsed.kind === "status") return { ok: true, mode: "local", action: "status", reply: formatStatusCard(snap), data: snap };
  if (parsed.kind === "pause") {
    setWorkspacePaused(deps.workspaceDir, true, `remote:${actor}`);
    deps.chassis.emit("remote.updated", { paused: true, at: new Date().toISOString() });
    return {
      ok: true, mode: "local", action: "pause", data: { paused: true },
      reply: "⏸ 已暂停自动往下派单！正在做的任务会安全收尾，新任务会先排队等你恢复（发「继续」即可开闸）。",
    };
  }
  if (parsed.kind === "resume") {
    setWorkspacePaused(deps.workspaceDir, false);
    deps.chassis.emit("remote.updated", { paused: false, at: new Date().toISOString() });
    return {
      ok: true, mode: "local", action: "resume", data: { paused: false },
      reply: snap.held > 0 ? `▶ 已恢复自动派单（另有 ${snap.held} 个手动暂存任务保持待确认状态）。` : "▶ 已恢复自动派单，工作台继续往前推。",
    };
  }
  if (parsed.kind === "restart") {
    try {
      const reloadRes = (await callTool("wb_reload", { mode: "auto" })) as Record<string, unknown>;
      if (reloadRes && reloadRes.ok === false) {
        return { ok: false, mode: "local", action: "restart", reply: `暂时无法重启：${String(reloadRes.error || reloadRes.reason || "当前宿主环境不支持")}`, data: reloadRes };
      }
      const tier = String(reloadRes?.tier || reloadRes?.mode || "hot");
      return {
        ok: true, mode: "local", action: "restart", data: reloadRes,
        reply: tier === "hot" ? "♻️ 已执行无感热更新，工作台不用重启就已是最新状态。" : "🟡 已预约无打扰静默重启，等当前代理和电脑操作空闲几秒后就会自动重启并向你报平安。",
      };
    } catch (err) {
      return { ok: false, mode: "local", action: "restart", reply: `暂时无法重启：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (parsed.kind === "ticket") {
    try {
      const title = clipText(parsed.text, 28) || "手机新增任务";
      const urgent = parsed.urgent === true;
      const created = (await callTool("wb_ticket", {
        action: "quick", title, goal: parsed.text, ...(urgent ? { urgent: true } : {}),
      })) as Record<string, unknown>;
      const tid = String(created?.ticketId || "");
      return {
        ok: true, mode: "local", action: "ticket", data: created,
        reply: snap.paused
          ? `📝 已记入暂存队列（${tid || title}），等你发「继续」就会立刻安排 AI 开始做。`
          : `${urgent ? "⚡ 已加急派单" : "🚀 已新建任务"} ${tid ? `（${tid}）` : ""} 并送入执行队列！${urgent ? "（豁免峰谷限流）" : "做好或验收时会提醒你。"}`,
      };
    } catch (err) {
      return { ok: false, mode: "local", action: "ticket", reply: `记任务失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (parsed.kind === "draft") {
    try {
      const drafted = (await callTool("wb_plan", {
        action: "draft", text: parsed.text, summary: parsed.text, topic: "mobile-idea",
      })) as Record<string, unknown>;
      return {
        ok: true, mode: "local", action: "draft", data: drafted,
        reply: `💡 已记入桌面端「蓝图草稿箱」（${clipText(parsed.text, 36)}），可在蓝图面板随时收录或派单。`,
      };
    } catch (err) {
      return { ok: false, mode: "local", action: "draft", reply: `记草稿失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (parsed.kind === "reply") {
    if (snap.questions.length === 0) {
      return { ok: true, mode: "local", action: "reply", reply: "✅ 目前没有待拍板的问题，直接发「新建：你的想法」即可加任务。" };
    }
    const target = parsed.questionRef
      ? snap.questions.find((q) => q.questionId === parsed.questionRef)
      : parsed.index ? snap.questions[parsed.index - 1] : snap.questions.length === 1 ? snap.questions[0] : undefined;
    if (!target) {
      const list = snap.questions.map((q, i) => `${i + 1}. ${clipText(q.question, 60)}`).join("\n");
      return { ok: false, mode: "unhandled", action: "reply", reply: `当前有 ${snap.questions.length} 个问题在等拍板，请带题号回复（比如「1 选2」）：\n${list}` };
    }
    try {
      const answer = resolveOptionAnswer(target, parsed.answer);
      const resolved = await callTool("wb_ticket", { action: "resolve_question", questionId: target.questionId, answer });
      return { ok: true, mode: "local", action: "reply", reply: `👍 已收到你的决定：「${clipText(answer, 60)}」，已转告 AI 继续往下做！`, data: resolved };
    } catch (err) {
      return { ok: false, mode: "unhandled", action: "reply", reply: `裁决提交失败（可能该问题已被关闭）：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  return runReincarnateCommand(parsed.note, actor, deps);
}
