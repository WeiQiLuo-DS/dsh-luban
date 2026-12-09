import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import {
  formatReviewMarkdown,
  parseReviewMarkdown,
  readTicketMeta,
  requireBlueprintCheckWhenCommitted,
  validateVerdict,
  type BlackboxReview,
  type BlackboxReviewInput,
  type Verdict,
} from "./validator.ts";

export {
  formatReviewMarkdown,
  parseReviewMarkdown,
  validateVerdict,
  type BlackboxReview,
  type BlackboxReviewInput,
  type Verdict,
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

function renameWithRetry(src: string, dest: string): void {
  for (let i = 0; i < 6; i += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && i < 5) {
        const end = Date.now() + 25;
        while (Date.now() < end) { /* short backoff */ }
        continue;
      }
      throw err;
    }
  }
}

interface OutcomeInput {
  input: SubmitBlackboxReviewInput;
  ticketId: string;
  actor: string;
  verdict: Verdict;
  requestedVerdict?: Verdict;
  missingBlocks: string[];
  report: string;
  reviewMarkdown: string;
  reviewPath: string;
  ticketDir: string;
  moved: boolean;
  merged: boolean;
  conflict?: boolean;
  mergeDetail?: string;
  blueprintCheck?: string;
}

function recordAndEmitReview(p: OutcomeInput): SubmitBlackboxReviewResult {
  const { input, ticketId, actor, verdict, requestedVerdict, missingBlocks, report, reviewMarkdown, reviewPath, ticketDir, moved, merged, conflict, mergeDetail, blueprintCheck } = p;
  const summary = conflict !== undefined && verdict === "blocked" && requestedVerdict === "pass"
    ? `QA pass blocked on merge: ${ticketId} kept in in-review`
    : `QA ${verdict}: ${ticketId}${moved ? " moved to done" : " kept in in-review"}`;
  const ticketEvent = input.timeline.append({
    kind: "ticket",
    topic: ticketId,
    actor,
    summary,
    data: {
      ticketId,
      verdict,
      ...(requestedVerdict && requestedVerdict !== verdict ? { requestedVerdict } : {}),
      missingBlocks,
      moved,
      merged,
      ...(conflict !== undefined ? { conflict } : {}),
      ...(mergeDetail ? { mergeDetail } : {}),
      reviewPath,
      ...(blueprintCheck ? { blueprintCheck } : {}),
    },
  });
  const lesson = input.lesson?.trim();
  const lessonEvent = lesson
    ? input.timeline.append({
        kind: "lesson",
        topic: ticketId,
        actor,
        summary: lesson,
        data: { ticketId, verdict, ...(conflict ? { conflict: true } : {}), source: "blackbox-qa" },
      })
    : undefined;
  input.emit("qa.reviewed", {
    ...ticketEvent,
    ticketId,
    verdict,
    ...(requestedVerdict && requestedVerdict !== verdict ? { requestedVerdict } : {}),
    missingBlocks,
    report,
    ...(blueprintCheck ? { blueprintCheck } : {}),
    moved,
    merged,
    ...(conflict !== undefined ? { conflict } : {}),
    ...(mergeDetail ? { mergeDetail } : {}),
    reviewPath,
    event: ticketEvent,
    ...(lessonEvent ? { lessonEvent } : {}),
  });
  return {
    ticketId,
    verdict,
    missingBlocks,
    report,
    reviewMarkdown,
    reviewPath,
    moved,
    merged,
    ...(conflict !== undefined ? { conflict } : {}),
    ...(mergeDetail ? { mergeDetail } : {}),
    ...(blueprintCheck ? { blueprintCheck } : {}),
    ticketDir,
    ticketEvent,
    ...(lessonEvent ? { lessonEvent } : {}),
  };
}

export async function submitBlackboxReview(
  input: SubmitBlackboxReviewInput,
): Promise<SubmitBlackboxReviewResult> {
  if (!input || typeof input !== "object") throw new Error("submitBlackboxReview requires an input object.");
  if (!input.timeline || typeof input.timeline.append !== "function") throw new Error("timeline must provide append().");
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

  const ticketsParent = resolve(ticketsRoot, "..");
  const inferredWorkspace = basename(ticketsParent) === WORKBENCH_DIR_NAME
    ? resolve(ticketsParent, "..")
    : ticketsParent;
  const workspaceDir = input.workspaceDir ? resolve(input.workspaceDir) : inferredWorkspace;
  const meta = readTicketMeta(sourceDir);
  requireBlueprintCheckWhenCommitted(workspaceDir, meta, review.verdict, blueprintCheck);

  const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "qa";
  const markdown = formatReviewMarkdown(review);
  const sourceReviewPath = join(sourceDir, "review.md");
  const prevReview = existsSync(sourceReviewPath) ? readFileSync(sourceReviewPath, "utf8") : undefined;
  writeFileSync(sourceReviewPath, markdown, "utf8");

  let ticketDir = sourceDir;
  if (shouldMove) {
    mkdirSync(doneRoot, { recursive: true });
    // Move to done/ BEFORE finalizeHooks so worktree.merged unlocks dependsOn tickets atomically.
    renameWithRetry(sourceDir, doneDir);
    ticketDir = doneDir;
  }

  let merged = false;
  let mergeDetail: string | undefined;

  if (shouldMove && Array.isArray(input.finalizeHooks) && input.finalizeHooks.length > 0) {
    try {
      for (const hook of input.finalizeHooks) {
        const hookRes = await hook({ ticketId, workspaceDir, ticketDir, meta });
        if (!hookRes) continue;
        if (!hookRes.ok) {
          renameWithRetry(doneDir, sourceDir);
          const conflictNote = `\n\n## 结单合入阻断说明\n\n${hookRes.detail || "主仓合入失败，工单暂留待验区。"}`;
          const blockedReport = `${review.report}${conflictNote}`;
          const blockedMarkdown = formatReviewMarkdown({
            verdict: "blocked",
            missingBlocks: review.missingBlocks,
            report: blockedReport,
          });
          writeFileSync(sourceReviewPath, blockedMarkdown, "utf8");
          return recordAndEmitReview({
            input,
            ticketId,
            actor,
            verdict: "blocked",
            requestedVerdict: review.verdict,
            missingBlocks: review.missingBlocks,
            report: blockedReport,
            reviewMarkdown: blockedMarkdown,
            reviewPath: sourceReviewPath,
            ticketDir: sourceDir,
            moved: false,
            merged: false,
            conflict: Boolean(hookRes.conflict),
            mergeDetail: hookRes.detail,
            blueprintCheck: blueprintCheck || undefined,
          });
        }
        if (hookRes.merged) merged = true;
        if (hookRes.detail) mergeDetail = hookRes.detail;
      }
    } catch (err) {
      if (existsSync(doneDir) && !existsSync(sourceDir)) renameWithRetry(doneDir, sourceDir);
      if (prevReview !== undefined) writeFileSync(sourceReviewPath, prevReview, "utf8");
      else rmSync(sourceReviewPath, { force: true });
      throw err;
    }
  }

  return recordAndEmitReview({
    input,
    ticketId,
    actor,
    verdict: review.verdict,
    missingBlocks: review.missingBlocks,
    report: review.report,
    reviewMarkdown: markdown,
    reviewPath: join(ticketDir, "review.md"),
    ticketDir,
    moved: shouldMove,
    merged,
    mergeDetail,
    blueprintCheck: blueprintCheck || undefined,
  });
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
        missingBlocks: { type: "array", description: "尚未实际跑通的核心路径列表；非空时严禁判 pass。", items: { type: "string" } },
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
