/** Native wb_vault tool exposing dual-ledger memory (longterm FTS5 + transient scratch notes). */
import type { KnowledgeHit, WorkbenchChassis } from "../../core/contracts.ts";
import type { ScratchNote } from "./scratch-notes.ts";

export interface VaultController {
  query: (q: string, opts?: { topK?: number; sourceGroup?: string }) => Promise<KnowledgeHit[]>;
  appendJournal: (entry: { topic: string; summary: string; tags?: string[]; workspaceKey?: string }) => Promise<unknown>;
  appendNote: (entry: { title: string; content: string; tags?: string[]; ttlHours?: number }) => Promise<ScratchNote>;
  readNotes: () => Promise<ScratchNote[]>;
  rebuildIndex: () => Promise<void>;
  getWikiIndex: () => Promise<string>;
  getBootSnapshot: () => Promise<{ userMd: string; recentJournal: string; totalChars: number }>;
}

export function registerVaultTool(chassis: WorkbenchChassis, vault: VaultController): void {
  chassis.registerTool({
    name: "wb_vault",
    description: "检索或写入双账本纯文本知识库（长期 USER.md/wiki/journal + 短期工作区临时便签 scratch-notes，支持 TTL 自动过期归档）。",
    roles: ["coordinator", "worker", "qa"],
    parameters: {
      action: { type: "string", description: "操作类型：search（检索） | write（写入日志或临时便签） | read_notes（读取未过期临时便签） | index（查看索引摘要）。", required: true },
      query: { type: "string", description: "检索关键词（action=search 时必填）。" },
      topK: { type: "number", description: "最多返回命中条数（action=search 时可选，默认 8）。" },
      sourceGroup: { type: "string", description: "按知识源 ID 过滤（action=search 时可选）。" },
      topic: { type: "string", description: "简短主题或便签标题（action=write 时必填）。" },
      summary: { type: "string", description: "正文经验教训、决策摘要或便签内容（action=write 时必填）。" },
      tags: { type: "array", description: "可选标签字符串数组（action=write 时使用）。", items: { type: "string" } },
      ttlHours: { type: "number", description: "可选：临时便签过期小时数（> 0 或 scope=\"transient\" 时写入短期便签账本，默认 24 小时）。" },
      scope: { type: "string", description: "可选：写入范围 longterm（默认，长期日志） | transient（短期临时便签，不污染启动 KV 缓存）。" },
    },
    async execute(args, callCtx) {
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
        const topic = (typeof args.topic === "string" ? args.topic : typeof args.title === "string" ? args.title : "").trim();
        const summary = (typeof args.summary === "string" ? args.summary : typeof args.content === "string" ? args.content : "").trim();
        if (!topic || !summary) throw new Error("wb_vault(write) 需要非空的 topic 与 summary");
        const tags = Array.isArray(args.tags) ? args.tags.filter((t): t is string => typeof t === "string") : [];
        const rawTtl = typeof args.ttlHours === "number" && Number.isFinite(args.ttlHours) ? args.ttlHours : undefined;
        const scope = args.scope === "transient" ? "transient" : "longterm";
        if (scope === "transient" || (rawTtl !== undefined && rawTtl > 0)) {
          const note = await vault.appendNote({
            title: topic,
            content: summary,
            tags,
            ttlHours: rawTtl !== undefined && rawTtl > 0 ? rawTtl : 24,
          });
          return { written: true, scope: "transient", note };
        }
        const entry = await vault.appendJournal({ topic, summary, tags, workspaceKey: callCtx.workspaceDir });
        await vault.rebuildIndex();
        return { written: true, scope: "longterm", entry };
      }
      if (action === "read_notes") {
        const notes = await vault.readNotes();
        return { count: notes.length, notes };
      }
      if (action === "index") {
        const [wikiIndex, snapshot] = await Promise.all([vault.getWikiIndex(), vault.getBootSnapshot()]);
        return { wikiIndex, snapshot };
      }
      throw new Error(`未知的 wb_vault 操作类型：${action}`);
    },
  });
}
