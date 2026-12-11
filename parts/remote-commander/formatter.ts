/** Warm, jargon-free Chinese cards and actionable hints for beginners. */
import { channelLabelOf, type BoardStatusSnapshot, type OpenQuestionSummary } from "./types.ts";

export function clipText(raw: unknown, max = 160): string {
  const flat = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function formatFriendlyError(err: unknown, channel?: string): { message: string; hint: string } {
  const code =
    err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const text = `${code} ${raw}`.toLowerCase();
  const chName = channelLabelOf(channel);

  if (text.includes("ret=-2") || text.includes("prepare failed") || text.includes("context_token")) {
    return {
      message: `${chName}主动发送被平台拦截`,
      hint: `请先打开手机${chName}，给机器人随便发一句话（比如「在吗」），然后再点「发测试消息」。`,
    };
  }
  if (text.includes("bot-not-connected") || text.includes("not connected") || text.includes("offline")) {
    return {
      message: `${chName}机器人当前离线`,
      hint: `请在 DSH 左上角或「设置 → IM 机器人」确认该${chName}机器人已扫码登录且显示在线。`,
    };
  }
  if (text.includes("unknown-bot") || text.includes("unknown-target")) {
    return {
      message: `找不到对应的${chName}联系人或机器人`,
      hint: "可能被删掉或重新配对过，请点击「刷新机器人」后重新勾选目标。",
    };
  }
  if (text.includes("target-rejected") || text.includes("invalid-target")) {
    return {
      message: `${chName}目标编号不对或没有发言权限`,
      hint: "建议在 IM 设置页先点「测试」通过后，再回到工作台勾选。",
    };
  }
  if (text.includes("timeout") || text.includes("abort")) {
    return {
      message: `${chName}发送超时`,
      hint: "请检查电脑网络是否正常后重试。",
    };
  }
  return {
    message: `${chName}消息暂未送达`,
    hint: "请确认机器人在线且最近曾给机器人发过消息。",
  };
}

export function formatHelpCard(): string {
  return [
    "📱 DSH 外骨骼工作台手机指令速查（直接发人话就行）：",
    "• 进度 —— 看看还有几个任务在做、有没有需要你拍板的事",
    "• 1 或 2 —— 只有一个待拍板问题时，直接回数字即可拍板",
    "• 新建：把按钮调大 —— 记一个新需求或待办",
    "• 暂停 / 继续 —— 暂停或恢复自动往下派单",
    "• 重启 —— 等大家手头空闲后无打扰重启",
    "• 主控转生 —— 换全新干净主控会话（自动从磁盘继承蓝图与工单）",
    "• 其他任何话 —— 直接转达给主控 AI，像平时许愿一样安排任务",
  ].join("\n");
}

export function formatStatusCard(snap: BoardStatusSnapshot): string {
  const stateTag = snap.paused ? "⏸ 自动派单已暂停" : "▶ 自动运行中";
  const lines = [
    `📊 ${snap.workspaceName || "DSH 外骨骼工作台"} · ${stateTag}`,
    `• 正在干活：${snap.inProgress} 个（活跃代理 ${snap.busyWorkers} 个）`,
    `• 等验收：${snap.inReview} 个`,
    `• 排队中：${snap.backlog} 个${snap.held > 0 ? `（含暂存 ${snap.held} 个）` : ""}`,
    `• 已完成：${snap.done} 个`,
  ];
  if (snap.questions.length > 0) {
    lines.push("");
    lines.push(`🔔 有 ${snap.questions.length} 个问题需要你拍板：`);
    snap.questions.slice(0, 5).forEach((q, idx) => {
      lines.push(`${idx + 1}. ${clipText(q.question, 90)}`);
      if (q.options.length > 0) {
        lines.push(`   选项：${q.options.map((o, i) => `[${i + 1}] ${clipText(o, 36)}`).join("  ")}`);
      }
    });
    if (snap.questions.length === 1) {
      lines.push("👉 直接回复数字 1 / 2 或打字告诉我你的决定就行。");
    } else {
      lines.push("👉 请回复「1 选2」或「1 你的想法」指定要拍板哪一题。");
    }
  } else {
    lines.push("");
    lines.push("✅ 目前没有卡住需要你拍板的问题。想加任务可直接发「新建：你的想法」。");
  }
  return lines.join("\n");
}

export function formatQuestionCard(q: OpenQuestionSummary, index = 1, total = 1): string {
  const lines = [`📌 需要你拍板${q.ticketId ? `（${q.ticketId}）` : ""}`];
  lines.push(clipText(q.question, 220));
  if (q.options.length > 0) {
    lines.push("");
    q.options.forEach((opt, i) => {
      lines.push(`${i + 1}. ${clipText(opt, 80)}`);
    });
  }
  lines.push("");
  if (total <= 1) {
    lines.push(
      q.options.length > 0
        ? "👉 直接回复数字（比如 1）就能拍板，也可以直接打字说你的想法。"
        : "👉 直接回复你的决定就行，AI 收到后会自动继续干活。",
    );
  } else {
    lines.push(
      `👉 当前共有 ${total} 个待拍板问题，这是第 ${index} 个；请回复「${index} 选1」或「${index} 你的决定」。`,
    );
  }
  return lines.join("\n");
}

export function formatQaReviewCard(payload: Record<string, unknown>): string {
  const ticketId = typeof payload.ticketId === "string" && payload.ticketId ? payload.ticketId : "当前任务";
  const verdict = String(payload.verdict || "").toLowerCase();
  const report = clipText(payload.report, 180);
  if (verdict === "pass") {
    return [
      `✅ 任务完成（${ticketId}）`,
      report ? `验收说明：${report}` : "黑盒实测已通过，代码已安全合并。",
      "👉 回复「进度」可看全局看板。",
    ].join("\n");
  }
  const missing = Array.isArray(payload.missingBlocks) && payload.missingBlocks.length > 0
    ? `缺口：${payload.missingBlocks.map((m) => clipText(m, 50)).join("；")}`
    : "";
  return [
    `🔁 验收未通过，已打回修改（${ticketId}）`,
    missing || (report ? `原因：${report}` : "执行代理正在根据验收意见继续修改。"),
  ].join("\n");
}

export function formatAlertCard(
  kind: "session.failed" | "worktree.conflict" | "ticket.reworked",
  payload: Record<string, unknown>,
): string {
  const ticketId = typeof payload.ticketId === "string" && payload.ticketId ? payload.ticketId : "";
  const prefix = ticketId ? `（${ticketId}）` : "";
  if (kind === "worktree.conflict") {
    return [
      `⚠️ 代码合并遇到冲突${prefix}`,
      clipText(payload.reason || payload.summary || "两个任务改到了同一处文件，主控正在协调处理。", 160),
      "👉 若希望先停下看一眼，可回复「暂停」。",
    ].join("\n");
  }
  if (kind === "ticket.reworked") {
    const reason = clipText(payload.reason, 160);
    return [
      `⚠️ 任务多次返工提醒${prefix}`,
      reason ? `原因：${reason}` : "该任务已连续打回修改，建议关注进展或补充要求。",
    ].join("\n");
  }
  return [
    `⚠️ 代理运行出现异常${prefix}`,
    clipText(payload.message || payload.detail || payload.error || payload.reason || payload.summary || "任务执行意外中断。", 160),
    "👉 可回复「进度」查看现状，或「继续」尝试恢复。",
  ].join("\n");
}

export function formatRestartCard(payload: Record<string, unknown>): string {
  const apiBase = typeof payload.apiBase === "string" ? payload.apiBase : "";
  let portHint = "";
  if (apiBase) {
    try {
      const port = new URL(apiBase).port;
      if (port) portHint = `（端口 ${port}）`;
    } catch {
      // Ignore malformed url.
    }
  }
  return `🟢 重启完成${portHint}，外骨骼工作台已恢复正常，可以继续给 AI 安排任务。`;
}

export function formatTestCard(workspaceName: string): string {
  return [
    `👋 来自「${workspaceName || "DSH 外骨骼工作台"}」的测试消息！`,
    "如果你看到这句话，说明电脑端已经能主动给手机发消息了。",
    "试试回复「进度」或「帮助」（注意：微信/QQ 需把聊天绑定到主控会话才能直接收回复）。",
  ].join("\n");
}
