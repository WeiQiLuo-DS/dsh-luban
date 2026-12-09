/** Joint Contract v2: 4-tier routing (L0/L1/L2/L3), engineering no-downgrade rule, and dual-track anti-anchoring ledger. */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RouterDeps } from "./auth.ts";
import { clipText } from "./formatter.ts";
import { deliverOrAutoSpawnWish } from "./reincarnate.ts";
import type { RemoteCommandInput, RemoteCommandResult } from "./types.ts";

export function hasBoundEngineeringRepo(workspaceDir: string): boolean {
  if (existsSync(join(workspaceDir, ".git"))) return true;
  const bpPath = join(workspaceDir, ".workbench", "blueprint.json");
  if (!existsSync(bpPath)) return false;
  try {
    const raw = JSON.parse(readFileSync(bpPath, "utf8")) as { nodes?: unknown[] };
    return Array.isArray(raw?.nodes) && raw.nodes.length > 0;
  } catch {
    return false;
  }
}

function appendDualLedger(
  workspaceDir: string,
  entry: Record<string, unknown>,
): void {
  const file = join(workspaceDir, ".workbench", "dual-ledger.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, "utf8");
}

function formatFactsLines(facts: RemoteCommandInput["facts"]): string[] {
  if (!facts) return [];
  if (Array.isArray(facts)) return facts.map((f) => `- ${String(f ?? "").trim()}`).filter((s) => s.length > 2);
  if (typeof facts === "object") {
    return Object.entries(facts).map(([k, v]) => `- ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  return [];
}

function buildPurifiedOwnerPrompt(input: RemoteCommandInput, stripDraft: boolean): { prompt: string; strippedL1Draft: boolean } {
  const quotes = Array.isArray(input.ownerQuotes)
    ? input.ownerQuotes.map((q) => String(q ?? "").trim()).filter(Boolean)
    : [];
  const factLines = formatFactsLines(input.facts);
  const rawDraft = typeof input.l1Draft === "string" ? input.l1Draft.trim() : "";
  const strippedL1Draft = stripDraft && rawDraft.length > 0;
  const blocks: string[] = [];
  if (input.escalateToMainBrain) {
    blocks.push(strippedL1Draft ? "[跨级上呈 · 已物理剥离 L1 草稿建议（仅保留机主原话与客观事实）]" : "[跨级上呈 · 升入 L3 主控]");
  }
  if (input.taskId) blocks.push(`关联任务单号：${input.taskId}`);
  if (quotes.length > 0) {
    blocks.push(`【机主原话】\n${quotes.map((q) => `> ${q}`).join("\n")}`);
  } else if (input.text.trim()) {
    blocks.push(`【机主原话】\n> ${input.text.trim()}`);
  }
  if (factLines.length > 0) blocks.push(`【客观事实清单】\n${factLines.join("\n")}`);
  if (!stripDraft && rawDraft) blocks.push(`【L1 参考草稿】\n${rawDraft}`);
  if (quotes.length > 0 && input.text.trim() && !quotes.includes(input.text.trim())) {
    blocks.push(`【补充说明】\n${input.text.trim()}`);
  }
  return { prompt: blocks.join("\n\n").trim() || input.text.trim(), strippedL1Draft };
}

export function shouldRouteJointV2(input: RemoteCommandInput): boolean {
  return Boolean(
    input.tier ||
    input.contextMode ||
    input.escalateToMainBrain ||
    input.stripL1DraftAdvice !== undefined ||
    input.directWorker ||
    input.facts !== undefined ||
    input.ownerQuotes !== undefined ||
    input.l1Draft !== undefined,
  );
}

export async function executeJointV2Command(
  input: RemoteCommandInput,
  actor: string,
  deps: RouterDeps,
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<RemoteCommandResult> {
  const isEngineering = input.contextMode === "engineering" || (input.contextMode !== "life" && hasBoundEngineeringRepo(deps.workspaceDir));
  let downgradedRefused = false;
  let effectiveTier: "l1_web" | "errand_no_qa" | "l3_main" =
    input.directWorker || input.tier === "errand_no_qa"
      ? "errand_no_qa"
      : input.tier === "l1_web"
        ? "l1_web"
        : "l3_main";

  if (effectiveTier === "l1_web" && isEngineering) {
    effectiveTier = "l3_main";
    downgradedRefused = true;
  }

  const stripDraft = input.stripL1DraftAdvice === true || (input.escalateToMainBrain === true && input.stripL1DraftAdvice !== false);
  const { prompt, strippedL1Draft } = buildPurifiedOwnerPrompt(input, stripDraft);

  try {
    appendDualLedger(deps.workspaceDir, {
      track: "owner_facts",
      actor,
      contextMode: input.contextMode || (isEngineering ? "engineering" : "life"),
      effectiveTier,
      downgradedRefused,
      strippedL1Draft,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      text: input.text,
      ...(input.ownerQuotes ? { ownerQuotes: input.ownerQuotes } : {}),
      ...(input.facts ? { facts: input.facts } : {}),
    });
    if (typeof input.l1Draft === "string" && input.l1Draft.trim()) {
      appendDualLedger(deps.workspaceDir, {
        track: "l1_web_draft",
        actor,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        l1Draft: input.l1Draft.trim(),
        strippedOnEscalation: stripDraft,
      });
    }
  } catch { /* best-effort ledger persistence */ }

  if (effectiveTier === "errand_no_qa") {
    try {
      const title = clipText(input.text || (Array.isArray(input.ownerQuotes) ? input.ownerQuotes[0] : "") || "手机外勤任务", 32);
      const created = (await callTool("wb_ticket", {
        action: "quick",
        title,
        goal: prompt,
        roleId: input.roleId?.trim() || deps.store.getConfig().errandRoleId || "worker.errand",
        skipQa: true,
        tier: "errand_no_qa",
        urgent: true,
      })) as Record<string, unknown>;
      const ticketId = typeof created?.ticketId === "string" ? created.ticketId : "";
      return {
        ok: true,
        contractVersion: 2,
        mode: "errand",
        action: "errand_ticket",
        effectiveTier: "errand_no_qa",
        strippedL1Draft,
        ...(downgradedRefused ? { downgradedRefused: true } : {}),
        ...(ticketId ? { ticketId } : {}),
        reply: `🏃 已直派外勤轻骑单${ticketId ? `（${ticketId}）` : ""}（免 QA 快速结单），完成后立即回传结构化结论。`,
        data: created,
      };
    } catch (err) {
      return {
        ok: false,
        contractVersion: 2,
        mode: "unhandled",
        action: "errand_ticket",
        effectiveTier: "errand_no_qa",
        strippedL1Draft,
        reply: `外勤派单失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const res = await deliverOrAutoSpawnWish(prompt, actor, deps);
  return {
    ...res,
    contractVersion: 2,
    effectiveTier,
    strippedL1Draft,
    ...(downgradedRefused ? { downgradedRefused: true } : {}),
  };
}
