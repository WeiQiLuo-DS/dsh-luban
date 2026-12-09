/** Blackbox review validation, markdown serialization, and blueprint check gate. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

export function readTicketMeta(ticketDir: string): Record<string, unknown> | undefined {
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

export function requireBlueprintCheckWhenCommitted(
  workspaceDir: string,
  meta: Record<string, unknown> | undefined,
  verdict: Verdict,
  blueprintCheck: string,
): void {
  if (verdict !== "pass") return;
  const nodeId = typeof meta?.nodeId === "string" ? meta.nodeId.trim() : "";
  if (!nodeId) return;
  const bpPath = join(workspaceDir, ".workbench", "blueprint.json");
  if (!existsSync(bpPath)) return;
  try {
    const bp = JSON.parse(readFileSync(bpPath, "utf8")) as { nodes?: Array<{ id?: string }> };
    const hasCommitted = Array.isArray(bp?.nodes) && bp.nodes.some((n) => n?.id === nodeId);
    if (hasCommitted && blueprintCheck.trim().length < 10) {
      throw new Error(
        `工单关联了定稿蓝图章节 "${nodeId}"，判 "pass" 前必须填写至少 10 字的 blueprintCheck（对照蓝图核查无滑坡降级及尚缺拼图）。`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("blueprintCheck")) throw err;
  }
}
