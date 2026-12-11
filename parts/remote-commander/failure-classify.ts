/** Structured failure classification & handoff extraction for RemoteReplyTracker. */
import { getLatestApprovalForSession } from "../../core/remote-approval.ts";
import type { RemoteCommandResult, RemoteFailureKind, RemoteReplyRecord } from "./types.ts";

export interface ClassifiedFailure {
  failureKind: RemoteFailureKind;
  stepReached: string;
  humanReason: string;
  handoffPackage?: Record<string, unknown>;
  approvalId?: string;
}

function tryExtractHandoffPackage(text: string): Record<string, unknown> | undefined {
  if (!text) return undefined;
  const jsonMatch = /\{[\s\S]*"(?:handoffPackage|guardState|appName|packageName|reason)"[\s\S]*\}/.exec(text);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      if (parsed.handoffPackage && typeof parsed.handoffPackage === "object" && !Array.isArray(parsed.handoffPackage)) {
        return parsed.handoffPackage as Record<string, unknown>;
      }
      if (parsed.guardState === "captcha_or_login" || parsed.guardState === "payment_blocked" || parsed.handoff === true) {
        return parsed;
      }
    } catch { /* fallback below */ }
  }
  return undefined;
}

function extractApprovalId(text: string, dshSessionId: string): string | undefined {
  const match = /\bapprovalId[=:\s"']+(apr-[a-z0-9-]+)/i.exec(text);
  if (match?.[1]) return match[1];
  return getLatestApprovalForSession(dshSessionId)?.approvalId;
}

export function classifyRemoteFailure(opts: {
  reason?: string;
  lastToolError?: string;
  interrupted?: boolean;
  reply?: string;
  stepSummaries?: string[];
  dshSessionId: string;
  pendingInput?: unknown;
}): ClassifiedFailure {
  const err = (opts.lastToolError || "").trim();
  const reply = (opts.reply || "").trim();
  const combined = `${err}\n${reply}`;
  const stepReached =
    (Array.isArray(opts.stepSummaries) && opts.stepSummaries.length > 0 ? opts.stepSummaries[opts.stepSummaries.length - 1] : "") ||
    (err.includes(":") ? err.split(":")[0].trim() : "") ||
    opts.reason ||
    "turn";
  const approvalId = extractApprovalId(combined, opts.dshSessionId);
  const handoffPackage = tryExtractHandoffPackage(combined);

  if (
    /phone_offline|无在线的移动伴侣|伴侣当前未连上|未连接手机伴侣|ECONNREFUSED/i.test(combined)
  ) {
    return {
      failureKind: "phone_offline",
      stepReached,
      humanReason: "手机后台伴侣当前未连上电脑，请先确认手机端开启无线伴侣连接后重试。",
      ...(handoffPackage ? { handoffPackage } : {}),
    };
  }

  if (
    handoffPackage ||
    /handoff_required|bg_handoff_human|captcha_or_login|payment_blocked|验证码|需要登录|人工接管/i.test(combined)
  ) {
    return {
      failureKind: "handoff_required",
      stepReached,
      humanReason: "手机端需要你先处理登录、验证码或人工确认，完成后可继续当前对话。",
      handoffPackage: handoffPackage ?? { reason: err || "需要人工接管登录或验证" },
    };
  }

  if (
    opts.reason === "input-required" ||
    approvalId ||
    /approval_required|防误杀|人类确认|权限拦截|禁止未经人类批准/i.test(combined)
  ) {
    return {
      failureKind: "approval_required",
      stepReached,
      humanReason: err || "电脑端操作需要你确认授权，请在手机或电脑端批准后继续。",
      ...(approvalId ? { approvalId } : {}),
    };
  }

  if (
    /429|rate[_\s-]?limit|quota|RESOURCE_EXHAUSTED|capacity|模型.*(?:限流|超额)|external-agy/i.test(combined)
  ) {
    return {
      failureKind: "model_rate_limit",
      stepReached,
      humanReason: "外勤模型暂时拥堵或额度受限，可一键切换极速备选模型继续。",
    };
  }

  if (/timeout|timed out|ETIMEDOUT|超时/i.test(combined)) {
    return {
      failureKind: "tool_timeout",
      stepReached,
      humanReason: "手机或电脑工具执行超时，请稍后重试或简化任务。",
    };
  }

  if (opts.interrupted) {
    return {
      failureKind: "interrupted",
      stepReached,
      humanReason: "电脑端本次处理已中断，你可以重新发送或切换简化模式。",
    };
  }

  if (err) {
    return {
      failureKind: "tool_failed",
      stepReached,
      humanReason: `工具执行失败：${err.slice(0, 220)}`,
    };
  }

  return {
    failureKind: "empty_reply",
    stepReached,
    humanReason: "电脑端已完成处理，但未返回文本内容。",
  };
}

export function buildCommandResultFromOutcome(
  out: { ok: boolean; pending: boolean; reply?: string; record?: RemoteReplyRecord; error?: string },
  opts: {
    requestId: string;
    sessionId: string;
    sessionScope: "life" | "coordinator";
    effectiveTier?: "l1_web" | "errand_no_qa" | "l3_main";
    fallbackReply?: string;
    pendingReplyText: string;
  },
): RemoteCommandResult {
  const mode = opts.sessionScope === "life" ? "life" : "coordinator";
  const action = opts.sessionScope === "life" ? "life_chat" : "wish";
  const tierField = opts.effectiveTier ? { effectiveTier: opts.effectiveTier } : {};
  if (!out.ok && !out.record) {
    return {
      ok: false, contractVersion: 2, mode: "unhandled", action, ...tierField,
      requestId: opts.requestId, sessionId: opts.sessionId, sessionScope: opts.sessionScope,
      reply: out.error || "发送失败",
    };
  }
  if (out.pending) {
    return {
      ok: true, contractVersion: 2, mode, action, ...tierField,
      pending: true, requestId: opts.requestId, sessionId: opts.sessionId, sessionScope: opts.sessionScope,
      reply: out.reply || opts.pendingReplyText,
    };
  }
  if (out.record) {
    return {
      ok: out.record.status !== "error", contractVersion: 2,
      mode: out.record.status === "error" ? "unhandled" : mode,
      action, ...tierField, pending: false,
      requestId: opts.requestId, sessionId: opts.sessionId, sessionScope: opts.sessionScope,
      reply: out.record.reply,
      ...(out.record.model ? { model: out.record.model } : {}),
      ...(out.record.failureKind ? { failureKind: out.record.failureKind } : {}),
      ...(out.record.stepReached ? { stepReached: out.record.stepReached } : {}),
      ...(out.record.humanReason ? { humanReason: out.record.humanReason } : {}),
      ...(out.record.handoffPackage ? { handoffPackage: out.record.handoffPackage } : {}),
      ...(out.record.approvalId ? { approvalId: out.record.approvalId } : {}),
    };
  }
  return {
    ok: true, contractVersion: 2, mode, action, ...tierField,
    pending: false, requestId: opts.requestId, sessionId: opts.sessionId, sessionScope: opts.sessionScope,
    reply: opts.fallbackReply || "💬 已发送。",
  };
}
