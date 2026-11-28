/** Native wb_vault tool exposing personal memory + corpus SQLite FTS5 search & journal writes. */
import type { KnowledgeHit, WorkbenchChassis } from "../../core/contracts.ts";

export interface VaultController {
  query: (q: string, opts?: { topK?: number; sourceGroup?: string }) => Promise<KnowledgeHit[]>;
  appendJournal: (entry: { topic: string; summary: string; tags?: string[] }) => Promise<unknown>;
  rebuildIndex: () => Promise<void>;
  getWikiIndex: () => Promise<string>;
  getBootSnapshot: () => Promise<{ userMd: string; recentJournal: string; totalChars: number }>;
}

export function registerVaultTool(chassis: WorkbenchChassis, vault: VaultController): void {
  chassis.registerTool({
    name: "wb_vault",
    description: "检索或写入纯文本知识库（SQLite FTS5 全文搜索 USER.md / wiki / journal 与挂载语料库）。",
    roles: ["coordinator", "worker", "qa"],
    parameters: {
      action: { type: "string", description: "search | write | index", required: true },
      query: { type: "string", description: "Search keywords (search)." },
      topK: { type: "number", description: "Max hits to return (search, default 8)." },
      sourceGroup: { type: "string", description: "Optional source id filter (search)." },
      topic: { type: "string", description: "Short journal topic (write)." },
      summary: { type: "string", description: "Plain-text lesson or decision summary (write)." },
      tags: { type: "array", description: "Optional tag strings (write)." },
    },
    async execute(args) {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (action === "search") {
        const q = typeof args.query === "string" ? args.query.trim() : "";
        if (!q) throw new Error("wb_vault(search) requires a non-empty query");
        const topK = typeof args.topK === "number" && Number.isFinite(args.topK) ? args.topK : undefined;
        const sourceGroup = typeof args.sourceGroup === "string" && args.sourceGroup.trim() ? args.sourceGroup.trim() : undefined;
        const hits = await vault.query(q, { topK, sourceGroup });
        return { query: q, count: hits.length, hits };
      }
      if (action === "write") {
        const topic = typeof args.topic === "string" ? args.topic.trim() : "";
        const summary = typeof args.summary === "string" ? args.summary.trim() : "";
        if (!topic || !summary) throw new Error("wb_vault(write) requires non-empty topic and summary");
        const tags = Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === "string") : [];
        const entry = await vault.appendJournal({ topic, summary, tags });
        await vault.rebuildIndex();
        return { written: true, entry };
      }
      if (action === "index") {
        const [wikiIndex, snapshot] = await Promise.all([vault.getWikiIndex(), vault.getBootSnapshot()]);
        return { wikiIndex, snapshot };
      }
      throw new Error(`Unknown wb_vault action: ${action}`);
    },
  });
}
