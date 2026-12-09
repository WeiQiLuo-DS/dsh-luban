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
    description: "检索或写入纯文本知识库（基于 SQLite FTS5 全文搜索 USER.md、wiki 笔记、经验日志与挂载语料库）。",
    roles: ["coordinator", "worker", "qa"],
    parameters: {
      action: { type: "string", description: "操作类型：search（检索） | write（写入日志） | index（查看索引摘要）。", required: true },
      query: { type: "string", description: "检索关键词（action=search 时必填）。" },
      topK: { type: "number", description: "最多返回命中条数（action=search 时可选，默认 8）。" },
      sourceGroup: { type: "string", description: "按知识源 ID 过滤（action=search 时可选）。" },
      topic: { type: "string", description: "日志简短主题（action=write 时必填）。" },
      summary: { type: "string", description: "纯文本经验教训或决策摘要（action=write 时必填）。" },
      tags: { type: "array", description: "可选标签字符串数组（action=write 时使用）。", items: { type: "string" } },
    },
    async execute(args) {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (action === "search") {
        const q = typeof args.query === "string" ? args.query.trim() : "";
        if (!q) throw new Error("wb_vault(search) 需要非空的 query 检索词");
        const topK = typeof args.topK === "number" && Number.isFinite(args.topK) ? args.topK : undefined;
        const sourceGroup = typeof args.sourceGroup === "string" && args.sourceGroup.trim() ? args.sourceGroup.trim() : undefined;
        const hits = await vault.query(q, { topK, sourceGroup });
        return { query: q, count: hits.length, hits };
      }
      if (action === "write") {
        const topic = typeof args.topic === "string" ? args.topic.trim() : "";
        const summary = typeof args.summary === "string" ? args.summary.trim() : "";
        if (!topic || !summary) throw new Error("wb_vault(write) 需要非空的 topic 与 summary");
        const tags = Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === "string") : [];
        const entry = await vault.appendJournal({ topic, summary, tags });
        await vault.rebuildIndex();
        return { written: true, entry };
      }
      if (action === "index") {
        const [wikiIndex, snapshot] = await Promise.all([vault.getWikiIndex(), vault.getBootSnapshot()]);
        return { wikiIndex, snapshot };
      }
      throw new Error(`未知的 wb_vault 操作类型：${action}`);
    },
  });
}
