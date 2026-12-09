/** Structured remote payload formatting helpers for Part 16 · remote-commander. */
import type { RemoteCommandInput } from "./types.ts";

export function formatStructuredRemotePrompt(input: RemoteCommandInput): string {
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

export function hasStructuredFields(input: RemoteCommandInput): boolean {
  return Boolean(
    input.escalateToMainBrain || input.directWorker || input.roleId || (input.tier && input.tier !== "auto") ||
    input.contextMode || input.facts !== undefined || input.ownerQuotes !== undefined || input.l1Draft !== undefined,
  );
}
