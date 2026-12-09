/** Parse beginner-friendly Chinese phrases, bare digits, and slash commands. */
import type { OpenQuestionSummary } from "./types.ts";

export type ParsedCommand =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "restart" }
  | { kind: "ticket"; text: string; urgent?: boolean }
  | { kind: "draft"; text: string }
  | { kind: "reply"; questionRef?: string; index?: number; answer: string; explicit: boolean }
  | { kind: "reincarnate"; note?: string }
  | { kind: "wish"; text: string };

const HELP_SET = new Set(["/help", "help", "/wb", "wb", "帮助", "菜单", "指令", "怎么用", "命令", "快捷指令"]);
const STATUS_SET = new Set(["/status", "status", "/s", "进度", "状态", "看看进度", "查进度", "查看进度", "在干嘛", "做到哪了", "情况"]);
const PAUSE_SET = new Set(["/pause", "pause", "暂停", "先停一下", "暂停派单", "别派单了", "停一下"]);
const RESUME_SET = new Set(["/resume", "resume", "继续", "恢复", "开闸", "恢复派单", "继续干活"]);
const RESTART_SET = new Set(["/restart", "restart", "重启", "重启一下", "静默重启"]);
const REINCARNATE_SET = new Set(["/reincarnate", "reincarnate", "/rebirth", "转生", "主控转生", "换主控", "换新主控", "新开主控", "重置主控"]);
const YES_WORDS = new Set(["同意", "好", "好的", "通过", "可以", "行", "确定", "批准", "采用", "就这个", "ok", "yes", "y"]);
const NO_WORDS = new Set(["拒绝", "不同意", "否", "取消", "算了", "不行", "跳过", "no", "n"]);

function stripTrailingPunct(text: string): string {
  return text.trim().replace(/[。！？!?,，、；;.\s]+$/g, "");
}

export function parseRemoteCommand(
  rawText: string,
  openQuestions: readonly OpenQuestionSummary[] = [],
): ParsedCommand {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return { kind: "help" };

  const clean = stripTrailingPunct(trimmed);
  const lower = clean.toLowerCase();

  if (HELP_SET.has(lower)) return { kind: "help" };
  if (STATUS_SET.has(lower)) return { kind: "status" };
  if (PAUSE_SET.has(lower)) return { kind: "pause" };
  if (RESUME_SET.has(lower)) return { kind: "resume" };
  if (RESTART_SET.has(lower)) return { kind: "restart" };
  if (REINCARNATE_SET.has(lower)) return { kind: "reincarnate" };

  const reincarnateMatch = /^(?:\/reincarnate|\/rebirth|主控转生|转生|换新主控|重置主控)(?:\s*[:：]\s*|\s+)(.+)$/is.exec(trimmed);
  if (reincarnateMatch && reincarnateMatch[1].trim()) {
    return { kind: "reincarnate", note: reincarnateMatch[1].trim() };
  }

  const urgentMatch = /^(?:\/urgent|急单|加急)(?:\s*[:：]\s*|\s+)(.+)$/is.exec(trimmed)
    || /^⚡(?:\s*[:：]\s*|\s*)(.+)$/is.exec(trimmed);
  if (urgentMatch && urgentMatch[1].trim()) {
    return { kind: "ticket", text: urgentMatch[1].trim(), urgent: true };
  }

  const draftMatch = /^(?:\/draft|草稿|灵感|便签)(?:\s*[:：]\s*|\s+)(.+)$/is.exec(trimmed);
  if (draftMatch && draftMatch[1].trim()) {
    return { kind: "draft", text: draftMatch[1].trim() };
  }

  const ticketMatch = /^(?:\/ticket|\/todo|新建|待办|许愿|加个任务|加任务)(?:\s*[:：]\s*|\s+)(.+)$/is.exec(trimmed);
  if (ticketMatch) {
    const body = ticketMatch[1].trim();
    if (body) return { kind: "ticket", text: body };
  }

  // Explicit slash reply: `/reply Q-1 同意` or `/decide 1 2`
  const slashReply = /^\/(?:reply|decide)\s+(\S+)\s+(.+)$/is.exec(trimmed);
  if (slashReply) {
    const ref = slashReply[1].trim();
    const ans = slashReply[2].trim();
    const num = /^\d+$/.test(ref) ? Number(ref) : undefined;
    return {
      kind: "reply",
      ...(num ? { index: num } : { questionRef: ref }),
      answer: ans,
      explicit: true,
    };
  }
  const slashSingleReply = /^\/(?:reply|decide)\s+(.+)$/is.exec(trimmed);
  if (slashSingleReply) {
    return {
      kind: "reply",
      answer: slashSingleReply[1].trim(),
      explicit: true,
    };
  }

  // Indexed Chinese shorthand: `1 选2`, `2：同意`, or `1 同意`
  const indexedZh = /^(\d{1,2})\s*(?:号|题)?\s*(?:选|[:：]|\s+)\s*(.+)$/is.exec(clean);
  if (indexedZh) {
    return {
      kind: "reply",
      index: Number(indexedZh[1]),
      answer: indexedZh[2].trim(),
      explicit: true,
    };
  }

  // Only treat bare digits / short confirm words as `reply` when questions are actually waiting!
  if (openQuestions.length > 0) {
    const bareNum = /^(\d{1,2})$/.exec(clean);
    if (bareNum) {
      return { kind: "reply", answer: bareNum[1], explicit: false };
    }
    const pickNum = /^(?:选|第)\s*(\d{1,2})\s*个?$/.exec(clean);
    if (pickNum) {
      return { kind: "reply", answer: pickNum[1], explicit: false };
    }
    if (YES_WORDS.has(lower) || NO_WORDS.has(lower)) {
      return { kind: "reply", answer: clean, explicit: false };
    }
  }

  return { kind: "wish", text: trimmed };
}

export function resolveOptionAnswer(question: OpenQuestionSummary, rawAnswer: string): string {
  const clean = rawAnswer.trim();
  const options = Array.isArray(question.options) ? question.options : [];
  if (options.length === 0) return clean;

  if (/^\d{1,2}$/.test(clean)) {
    const idx = Number(clean);
    if (idx >= 1 && idx <= options.length) {
      return options[idx - 1];
    }
  }
  const pick = /^(?:选|第)\s*(\d{1,2})\s*个?$/.exec(clean);
  if (pick) {
    const idx = Number(pick[1]);
    if (idx >= 1 && idx <= options.length) {
      return options[idx - 1];
    }
  }
  return clean;
}
