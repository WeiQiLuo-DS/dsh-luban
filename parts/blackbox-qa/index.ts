import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { PartDefinition, PartEnv, TimelineEvent, TimelineReaderWriter } from "../../core/contracts.ts";

export type Verdict = "pass" | "fail" | "blocked";

export interface BlackboxReviewInput {
  verdict: Verdict;
  missingBlocks?: string[];
  report: string;
}

export type BlackboxReview = Required<BlackboxReviewInput>;

export interface SubmitBlackboxReviewInput extends BlackboxReviewInput {
  ticketsRoot: string;
  timeline: TimelineReaderWriter;
  emit: (event: string, payload: unknown) => void;
  ticketId: string;
  lesson?: string;
  actor?: string;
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

export function submitBlackboxReview(input: SubmitBlackboxReviewInput) {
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
  const review = validateVerdict(input);
  const ticketsRoot = resolve(input.ticketsRoot);
  const inReviewRoot = join(ticketsRoot, "in-review");
  const doneRoot = join(ticketsRoot, "done");
  const sourceDir = join(inReviewRoot, ticketId);
  const doneDir = join(doneRoot, ticketId);
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`Ticket "${ticketId}" not found in ${inReviewRoot}.`);
  }

  const moving = review.verdict === "pass";
  if (moving && existsSync(doneDir)) {
    throw new Error(`Cannot move ticket "${ticketId}" to ${doneRoot}: destination already exists.`);
  }

  const markdown = formatReviewMarkdown(review);
  writeFileSync(join(sourceDir, "review.md"), markdown, "utf8");
  let ticketDir = sourceDir;
  if (moving) {
    mkdirSync(doneRoot, { recursive: true });
    renameSync(sourceDir, doneDir);
    ticketDir = doneDir;
  }
  const reviewPath = join(ticketDir, "review.md");

  const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "qa";
  const ticketEvent = input.timeline.append({
    kind: "ticket",
    topic: ticketId,
    actor,
    summary: `QA ${review.verdict}: ${ticketId}${moving ? " moved to done" : " kept in in-review"}`,
    data: {
      ticketId,
      verdict: review.verdict,
      missingBlocks: review.missingBlocks,
      moved: moving,
      reviewPath,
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
    moved: moving,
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
    moved: moving,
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
  return join(env.workspaceDir, "tickets");
}

export const blackboxQaPart: PartDefinition = {
  id: "blackbox-qa",
  name: "Blackbox QA",
  summary:
    "Resident black-box QA pipeline: user-perspective review.md, hard pass gate, and automatic done/ archival.",
  requires: [],
  provides: ["tool:wb_review", "qa:blackbox-review"],
  standalone: true,
  mount(chassis, env) {
    const ticketsRoot = ticketsRootFor(env);
    chassis.registerTool({
      name: "wb_review",
      description:
        "The QA agent's only exit: submit a long user-perspective review of real black-box usage. " +
        "Any untested core path in missingBlocks forbids pass; pass archives the ticket under tickets/done.",
      roles: ["qa"],
      parameters: {
        ticketId: { type: "string", description: "Ticket id under tickets/in-review/.", required: true },
        verdict: { type: "string", description: 'One of "pass", "fail", or "blocked".', required: true },
        missingBlocks: { type: "array", description: "Core paths not exercised; non-empty forbids pass." },
        report: { type: "string", description: "Full user-perspective narrative; never truncated.", required: true },
        lesson: { type: "string", description: "Optional cross-ticket lesson pulse." },
      },
      async execute(args, callCtx) {
        return submitBlackboxReview({
          ticketsRoot,
          timeline: chassis.timeline,
          emit: chassis.emit,
          ticketId: args.ticketId as string,
          verdict: args.verdict as Verdict,
          missingBlocks: args.missingBlocks as string[] | undefined,
          report: args.report as string,
          lesson: args.lesson as string | undefined,
          actor: callCtx.actor,
        });
      },
    });
  },
};
