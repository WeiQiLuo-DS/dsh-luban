import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  WORKBENCH_DIR_NAME,
  resolveTicketsRoot,
  type PartDefinition,
  type PartEnv,
  type TicketFinalizeHook,
  type TimelineEvent,
  type TimelineReaderWriter,
} from "../../core/contracts.ts";

export type Verdict = "pass" | "fail" | "blocked";

export interface BlackboxReviewInput {
  verdict: Verdict;
  missingBlocks?: string[];
  report: string;
  blueprintCheck?: string;
}

export type BlackboxReview = {
  verdict: Verdict;
  missingBlocks: string[];
  report: string;
};

export interface SubmitBlackboxReviewInput extends BlackboxReviewInput {
  ticketsRoot: string;
  timeline: TimelineReaderWriter;
  emit: (event: string, payload: unknown) => void;
  ticketId: string;
  lesson?: string;
  actor?: string;
  workspaceDir?: string;
  finalizeHooks?: TicketFinalizeHook[];
}

export interface SubmitBlackboxReviewResult {
  ticketId: string;
  verdict: Verdict;
  missingBlocks: string[];
  report: string;
  reviewMarkdown: string;
  reviewPath: string;
  moved: boolean;
  merged: boolean;
  conflict?: boolean;
  mergeDetail?: string;
  blueprintCheck?: string;
  ticketDir: string;
  ticketEvent: TimelineEvent;
  lessonEvent?: TimelineEvent;
}

function normalizeMissingBlocks(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("missingBlocks must be an array of strings.");
  return value.map((entry, index) => {
    if (typeof entry !== "string") throw new Error(`missingBlocks[${index}] must be a string.`);
    return entry;
  });
}

export function validateVerdict(input: BlackboxReviewInput): BlackboxReview {
  if (!input || typeof input !== "object") throw new Error("Review input must be an object.");
  const { verdict } = input;
  if (verdict !== "pass" && verdict !== "fail" && verdict !== "blocked") {
    throw new Error(`Invalid verdict ${JSON.stringify(verdict)}: expected "pass", "fail", or "blocked".`);
  }
  if (typeof input.report !== "string" || input.report.trim().length === 0) {
    throw new Error("Review report must be a non-empty user-facing narrative.");
  }
  const missingBlocks = normalizeMissingBlocks(input.missingBlocks);
  if (verdict === "pass" && missingBlocks.length > 0) {
    throw new Error(
      `Cannot mark review as "pass" when missingBlocks is non-empty (${missingBlocks.join(", ")}): ` +
        "untested core paths must block a pass verdict.",
    );
  }
  return { verdict, missingBlocks, report: input.report };
}

export function formatReviewMarkdown(
  input: BlackboxReviewInput | Verdict,
  missingBlocks?: string[],
  report = "",
): string {
  const review = validateVerdict(
    typeof input === "string" ? { verdict: input, missingBlocks, report } : input,
  );
  return `verdict: ${review.verdict}\nmissing_blocks: ${JSON.stringify(review.missingBlocks)}\n\n${review.report}`;
}

const REVIEW_RE =
  /^(?:\uFEFF)?verdict:[ \t]*(pass|fail|blocked)[ \t]*\r?\nmissing_blocks:[ \t]*([^\r\n]*)\r?\n\r?\n([\s\S]*)$/;

export function parseReviewMarkdown(content: string): BlackboxReview {
  if (typeof content !== "string") throw new Error("review.md content must be a string.");
  const match = REVIEW_RE.exec(content);
  if (!match) {
    throw new Error(
      'Invalid review.md: expected "verdict: ..." and "missing_blocks: ..." lines, a blank line, then the full report.',
    );
  }
  let missingBlocks: unknown;
  try {
    missingBlocks = JSON.parse(match[2]);
  } catch {
    throw new Error(`Invalid missing_blocks JSON in review.md: ${match[2]}`);
  }
  return validateVerdict({
    verdict: match[1] as Verdict,
    missingBlocks: missingBlocks as string[],
    report: match[3],
  });
}

function readTicketMeta(ticketDir: string): Record<string, unknown> | undefined {
  const metaPath = join(ticketDir, "meta.json");
  if (!existsSync(metaPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function submitBlackboxReview(
  input: SubmitBlackboxReviewInput,
): Promise<SubmitBlackboxReviewResult> {
  if (!input || typeof input !== "object") {
    throw new Error("submitBlackboxReview requires an input object.");
  }
  if (!input.timeline || typeof input.timeline.append !== "function") {
    throw new Error("timeline must provide append().");
  }
  if (typeof input.emit !== "function") throw new Error("emit must be a function.");
  if (typeof input.ticketsRoot !== "string" || input.ticketsRoot.trim().length === 0) {
    throw new Error("ticketsRoot must be a non-empty path.");
  }
  const ticketId = typeof input.ticketId === "string" ? input.ticketId.trim() : "";
  if (!ticketId || ticketId === "." || ticketId === ".." || /[\\/]/.test(ticketId) || ticketId.includes("\0")) {
    throw new Error(`Invalid ticketId ${JSON.stringify(input.ticketId)}: expected a single directory name.`);
  }
  const baseReview = validateVerdict(input);
  const blueprintCheck = typeof input.blueprintCheck === "string" ? input.blueprintCheck.trim() : "";
  const fullReport = blueprintCheck
    ? `${baseReview.report}\n\n## 蓝图滑坡核查与缺口评估\n\n${blueprintCheck}`
    : baseReview.report;
  const review: BlackboxReview = { ...baseReview, report: fullReport };

  const ticketsRoot = resolve(input.ticketsRoot);
  const inReviewRoot = join(ticketsRoot, "in-review");
  const doneRoot = join(ticketsRoot, "done");
  const sourceDir = join(inReviewRoot, ticketId);
  const doneDir = join(doneRoot, ticketId);
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`Ticket "${ticketId}" not found in ${inReviewRoot}.`);
  }

  const shouldMove = review.verdict === "pass";
  if (shouldMove && existsSync(doneDir)) {
    throw new Error(`Cannot move ticket "${ticketId}" to ${doneRoot}: destination already exists.`);
  }

  const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "qa";
  let merged = false;
  let mergeDetail: string | undefined;

  if (shouldMove && Array.isArray(input.finalizeHooks) && input.finalizeHooks.length > 0) {
    const ticketsParent = resolve(ticketsRoot, "..");
    const inferredWorkspace = basename(ticketsParent) === WORKBENCH_DIR_NAME
      ? resolve(ticketsParent, "..")
      : ticketsParent;
    const workspaceDir = input.workspaceDir ? resolve(input.workspaceDir) : inferredWorkspace;
    const meta = readTicketMeta(sourceDir);
    for (const hook of input.finalizeHooks) {
      const hookRes = await hook({ ticketId, workspaceDir, ticketDir: sourceDir, meta });
      if (!hookRes) continue;
      if (!hookRes.ok) {
        const conflictNote = `\n\n## 结单合入阻断说明\n\n${hookRes.detail || "主仓合入失败，工单暂留待验区。"}`;
        const blockedReport = `${review.report}${conflictNote}`;
        const blockedMarkdown = formatReviewMarkdown({ ...review, report: blockedReport });
        const reviewPath = join(sourceDir, "review.md");
        writeFileSync(reviewPath, blockedMarkdown, "utf8");
        const ticketEvent = input.timeline.append({
          kind: "ticket",
          topic: ticketId,
          actor,
          summary: `QA pass blocked on merge: ${ticketId} kept in in-review`,
          data: {
            ticketId,
            verdict: review.verdict,
            missingBlocks: review.missingBlocks,
            moved: false,
            merged: false,
            conflict: Boolean(hookRes.conflict),
            mergeDetail: hookRes.detail,
            reviewPath,
          },
        });
        return {
          ticketId,
          verdict: review.verdict,
          missingBlocks: review.missingBlocks,
          report: blockedReport,
          reviewMarkdown: blockedMarkdown,
          reviewPath,
          moved: false,
          merged: false,
          conflict: Boolean(hookRes.conflict),
          mergeDetail: hookRes.detail,
          ticketDir: sourceDir,
          ticketEvent,
          ...(blueprintCheck ? { blueprintCheck } : {}),
        };
      }
      if (hookRes.merged) merged = true;
      if (hookRes.detail) mergeDetail = hookRes.detail;
    }
  }

  const markdown = formatReviewMarkdown(review);
  writeFileSync(join(sourceDir, "review.md"), markdown, "utf8");
  let ticketDir = sourceDir;
  if (shouldMove) {
    mkdirSync(doneRoot, { recursive: true });
    renameSync(sourceDir, doneDir);
    ticketDir = doneDir;
  }
  const reviewPath = join(ticketDir, "review.md");

  const ticketEvent = input.timeline.append({
    kind: "ticket",
    topic: ticketId,
    actor,
    summary: `QA ${review.verdict}: ${ticketId}${shouldMove ? " moved to done" : " kept in in-review"}`,
    data: {
      ticketId,
      verdict: review.verdict,
      missingBlocks: review.missingBlocks,
      moved: shouldMove,
      merged,
      reviewPath,
      ...(blueprintCheck ? { blueprintCheck } : {}),
    },
  });

  const lesson = input.lesson?.trim();
  let lessonEvent: TimelineEvent | undefined;
  if (lesson) {
    lessonEvent = input.timeline.append({
      kind: "lesson",
      topic: ticketId,
      actor,
      summary: lesson,
      data: { ticketId, verdict: review.verdict, source: "blackbox-qa" },
    });
  }

  input.emit("qa.reviewed", {
    ...ticketEvent,
    ticketId,
    verdict: review.verdict,
    missingBlocks: review.missingBlocks,
    report: review.report,
    ...(blueprintCheck ? { blueprintCheck } : {}),
    moved: shouldMove,
    merged,
    reviewPath,
    event: ticketEvent,
    ...(lessonEvent ? { lessonEvent } : {}),
  });

  return {
    ticketId,
    verdict: review.verdict,
    missingBlocks: review.missingBlocks,
    report: review.report,
    reviewMarkdown: markdown,
    reviewPath,
    moved: shouldMove,
    merged,
    ...(mergeDetail ? { mergeDetail } : {}),
    ...(blueprintCheck ? { blueprintCheck } : {}),
    ticketDir,
    ticketEvent,
    ...(lessonEvent ? { lessonEvent } : {}),
  };
}

function ticketsRootFor(env: PartEnv): string {
  const configured = env.config.ticketsRoot;
  if (typeof configured === "string" && configured.trim()) {
    return isAbsolute(configured) ? configured : resolve(env.workspaceDir, configured);
  }
  return resolveTicketsRoot(env.workspaceDir);
}

export const blackboxQaPart: PartDefinition = {
  id: "blackbox-qa",
  name: "黑盒 QA 验收",
  summary:
    "常驻黑盒验收流：禁止读源码、真机实测用户体验、对照蓝图核查滑坡缺口，并在 pass 时先合入主仓再结单。",
  requires: [],
  provides: ["tool:wb_review", "qa:blackbox-review"],
  standalone: true,
  mount(chassis, env) {
    const ticketsRoot = ticketsRootFor(env);
    chassis.registerTool({
      name: "wb_review",
      description:
        "黑盒 QA 验收代理的唯一出口：在隔离环境中以真实用户视角实测后提交完整验收报告。须回答三件事：① 真机可用性结论（verdict）；② 用户视角体验与复现步骤（report）；③ 对照定稿蓝图核查是否滑坡降级及尚缺拼图（blueprintCheck）。仅靠 Mock 替身或存在未测核心路径时严禁判 pass。",
      roles: ["qa"],
      parameters: {
        ticketId: { type: "string", description: "待验收工单 ID（位于 .workbench/tickets/in-review/ 下）。", required: true },
        verdict: { type: "string", description: '验收结论：仅允许 "pass"、"fail" 或 "blocked"。', required: true },
        missingBlocks: { type: "array", description: "尚未实际跑通的核心路径列表；非空时严禁判 pass。" },
        report: { type: "string", description: "真实用户视角的完整体验与问题复现报告（严禁截断）。", required: true },
        blueprintCheck: {
          type: "string",
          description: "对照定稿蓝图核查工单是否存在滑坡降级，以及蓝图还缺哪些拼图。",
        },
        lesson: { type: "string", description: "可选的跨工单可复用经验教训脉冲。" },
      },
      async execute(args, callCtx) {
        return submitBlackboxReview({
          ticketsRoot,
          workspaceDir: callCtx.workspaceDir,
          timeline: chassis.timeline,
          emit: chassis.emit,
          finalizeHooks: chassis.getFinalizeTicketHooks?.(),
          ticketId: args.ticketId as string,
          verdict: args.verdict as Verdict,
          missingBlocks: args.missingBlocks as string[] | undefined,
          report: args.report as string,
          blueprintCheck: args.blueprintCheck as string | undefined,
          lesson: args.lesson as string | undefined,
          actor: callCtx.actor,
        });
      },
    });
  },
};
