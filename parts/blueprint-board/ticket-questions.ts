/** Pending human arbitration questions backed by timeline.jsonl supersedes projection (+ questions.json mirror). */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWorkbenchDir, type TimelineEvent, type TimelineReaderWriter } from "../../core/contracts.ts";

export interface PendingQuestion {
  questionId: string;
  eventId: string;
  topic: string;
  question: string;
  options: string[];
  ticketId?: string;
  createdAt: string;
  actor: string;
  askedBy?: string;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function syncQuestionsFile(workspaceDir: string | undefined, timeline: TimelineReaderWriter): void {
  if (!workspaceDir) return;
  try {
    const wbDir = resolveWorkbenchDir(workspaceDir);
    mkdirSync(wbDir, { recursive: true });
    const target = join(wbDir, "questions.json");
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(projectPendingQuestions(timeline), null, 2)}\n`, "utf8");
    try {
      renameSync(tmp, target);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  } catch { /* best-effort mirror */ }
}

/** Scan timeline.jsonl for open `question` events not yet closed by a `decision`. */
export function projectPendingQuestions(timeline: TimelineReaderWriter): PendingQuestion[] {
  const events = timeline.readAll();
  const closedIds = new Set<string>();
  for (const ev of events) {
    if (ev.kind !== "decision") continue;
    if (ev.supersedes) closedIds.add(ev.supersedes);
    const data = asRecord(ev.data);
    if (typeof data.questionId === "string" && data.questionId.trim()) closedIds.add(data.questionId.trim());
  }
  const open: PendingQuestion[] = [];
  for (const ev of events) {
    if (ev.kind !== "question") continue;
    const data = asRecord(ev.data);
    const qid = typeof data.questionId === "string" && data.questionId.trim() ? data.questionId.trim() : ev.id;
    if (closedIds.has(ev.id) || closedIds.has(qid)) continue;
    const options = Array.isArray(data.options)
      ? data.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
      : [];
    const askedBy = str(data.askedBy) || ev.actor;
    open.push({
      questionId: qid,
      eventId: ev.id,
      topic: ev.topic,
      question: typeof data.question === "string" && data.question.trim() ? data.question : ev.summary,
      options,
      ...(typeof data.ticketId === "string" && data.ticketId.trim() ? { ticketId: data.ticketId.trim() } : {}),
      createdAt: ev.recordedAt,
      actor: ev.actor,
      askedBy,
    });
  }
  return open;
}

/** Record an unresolved ambiguity for arbitration without blocking parallel tickets. */
export function deferQuestion(
  timeline: TimelineReaderWriter,
  emit: (event: string, payload: unknown) => void,
  input: { topic?: unknown; question?: unknown; options?: unknown; ticketId?: unknown; actor?: string; workspaceDir?: string },
): PendingQuestion & { event: TimelineEvent } {
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question) throw new Error("wb_ticket(defer) 需要非空的 question 问题文本");
  const topic = typeof input.topic === "string" && input.topic.trim() ? input.topic.trim() : "arbitration";
  const ticketId = typeof input.ticketId === "string" && input.ticketId.trim() ? input.ticketId.trim() : undefined;
  const options = Array.isArray(input.options)
    ? input.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0).map((o) => o.trim())
    : [];
  const questionId = `Q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const actor = input.actor?.trim() || "coordinator";
  const data = { questionId, topic, question, options, askedBy: actor, ...(ticketId ? { ticketId } : {}), resolved: false };
  const event = timeline.append({ kind: "question", topic, actor, summary: question, data });
  syncQuestionsFile(input.workspaceDir, timeline);
  emit("question.opened", {
    event: "question.opened",
    questionId,
    eventId: event.id,
    topic,
    question,
    options,
    askedBy: actor,
    ...(ticketId ? { ticketId } : {}),
    at: event.recordedAt,
    actor,
  });
  return {
    questionId,
    eventId: event.id,
    topic,
    question,
    options,
    ...(ticketId ? { ticketId } : {}),
    createdAt: event.recordedAt,
    actor,
    askedBy: actor,
    event,
  };
}

/** Record human/coordinator's answer, close the pending question via `supersedes`, and notify orchestrator. */
export function resolveQuestion(
  timeline: TimelineReaderWriter,
  emit: (event: string, payload: unknown) => void,
  input: { questionId?: unknown; answer?: unknown; actor?: string; workspaceDir?: string },
): { resolved: true; questionId: string; answer: string; ticketId?: string; event: TimelineEvent } {
  const questionId = typeof input.questionId === "string" ? input.questionId.trim() : "";
  const answer = typeof input.answer === "string" ? input.answer.trim() : "";
  if (!questionId) throw new Error("wb_ticket(resolve_question) 需要非空的 questionId");
  if (!answer) throw new Error("wb_ticket(resolve_question) 需要非空的 answer 裁决内容");
  const open = projectPendingQuestions(timeline);
  const target = open.find((q) => q.questionId === questionId || q.eventId === questionId);
  if (!target) throw new Error(`未找到待裁决问题：${questionId}`);
  const actor = input.actor?.trim() || "human";
  const event = timeline.append({
    kind: "decision",
    topic: target.topic,
    actor,
    summary: `人类裁决 [${target.questionId}]：${answer}`,
    supersedes: target.eventId,
    data: { questionId: target.questionId, answer, resolved: true, ...(target.ticketId ? { ticketId: target.ticketId } : {}) },
  });
  syncQuestionsFile(input.workspaceDir, timeline);
  emit("question.resolved", {
    event: "question.resolved",
    questionId: target.questionId,
    topic: target.topic,
    question: target.question,
    answer,
    ...(target.ticketId ? { ticketId: target.ticketId } : {}),
    at: event.recordedAt,
    actor,
  });
  return { resolved: true, questionId: target.questionId, answer, ...(target.ticketId ? { ticketId: target.ticketId } : {}), event };
}

/** Auto-open a pending decision question when an agent emits `wb_sync(needDecision: true)` without an existing questionId. */
export function handleSyncQuestionEvent(
  timeline: TimelineReaderWriter,
  emit: (event: string, payload: unknown) => void,
  payload: unknown,
  workspaceDir?: string,
): (PendingQuestion & { event: TimelineEvent }) | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;
  const data = asRecord(rec.data);
  const needDecision = rec.needDecision === true || data.needDecision === true;
  if (!needDecision) return null;
  if (data.isReply === true || data.autoCaptured === true) return null;
  if (str(data.questionId) || str(rec.questionId)) return null;
  const question = str(rec.message) || str(rec.summary) || str(data.question);
  if (!question) return null;
  const topic = str(rec.topic) || str(data.topic) || "arbitration";
  const ticketId = str(rec.ticketId) || str(data.ticketId) || undefined;
  const options = Array.isArray(rec.options) ? rec.options : data.options;
  const actor = str(rec.actor) || str(rec.fromRole) || "agent";
  return deferQuestion(timeline, emit, { topic, question, options, ticketId, actor, workspaceDir });
}
