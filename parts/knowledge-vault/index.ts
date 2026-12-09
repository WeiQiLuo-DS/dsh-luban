import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { KnowledgeHit, PartDefinition, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import { computeCorpusFingerprint, ftsSearch, multiTermLikeSearch, type CorpusDirRef } from "./fts.ts";
import { registerVaultTool } from "./tool.ts";

const MEMORY_SOURCE = "builtin.memory";
const DEFAULT_USER_MAX = 4_000, DEFAULT_JOURNAL_MAX = 8_000, DEFAULT_WINDOW_HOURS = 48, DEFAULT_TOP_K = 8;
export type CorpusDir = CorpusDirRef;
export interface BootSnapshotOptions { now?: Date; userMaxChars?: number; journalMaxChars?: number; windowHours?: number }
export interface JournalInput { topic: string; summary: string; tags?: string[]; recordedAt?: string }
export interface JournalEntry { topic: string; summary: string; tags: string[]; recordedAt: string }
interface DocRow { group: string; title: string; body: string; locator: string }

function clip(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  return max === 1 ? "…" : `${text.slice(0, max - 1)}…`;
}
function readText(path: string): string | undefined {
  try { return readFileSync(path, "utf8").replace(/^\uFEFF/, ""); } catch { return undefined; }
}
function titleOf(text: string, fallback: string): string {
  const first = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return first.startsWith("#") ? first.replace(/^#+\s*/, "").trim() || fallback : fallback;
}
function walk(dir: string, visit: (full: string, rel: string) => void, rel = ""): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, visit, next);
      else if (entry.isFile()) visit(full, next);
    }
  } catch { /* missing directory */ }
}

function normalizeCorpusDirs(value: unknown): CorpusDir[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: CorpusDir[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.id !== "string" || !raw.id || typeof raw.dir !== "string" || !raw.dir || seen.has(raw.id)) continue;
    seen.add(raw.id);
    out.push({ id: raw.id, name: typeof raw.name === "string" && raw.name ? raw.name : raw.id, dir: raw.dir });
  }
  return out;
}

/** Plain-text personal memory plus a disposable SQLite FTS5 trigram retrieval index. */
export function createKnowledgeVault(opts: { memoryDir: string; corpusDirs?: CorpusDir[] }) {
  const memoryDir = opts.memoryDir;
  const corpusDirs = opts.corpusDirs ?? [];
  const indexPath = join(memoryDir, "index.sqlite");
  let db: DatabaseSync | undefined;
  let lastFingerprint = "";
  let opChain: Promise<void> = Promise.resolve();

  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = opChain.then(fn, fn);
    opChain = run.then(() => undefined, () => undefined);
    return run;
  };

  function closeHandle(handle?: DatabaseSync): void {
    const target = handle ?? db;
    if (!target) return;
    if (target === db) db = undefined;
    try { target.close(); } catch { /* close is idempotent */ }
  }

  function pushFile(out: DocRow[], full: string, group: string, locator: string): void {
    const text = readText(full);
    if (text === undefined) return;
    out.push({ group, title: titleOf(text, basename(full).replace(/\.[^.]+$/, "")), body: text, locator });
  }

  function collectDocs(): DocRow[] {
    mkdirSync(memoryDir, { recursive: true });
    const out: DocRow[] = [];
    pushFile(out, join(memoryDir, "USER.md"), MEMORY_SOURCE, "USER.md");
    walk(join(memoryDir, "wiki"), (full, rel) => {
      if (/\.md$/i.test(full)) pushFile(out, full, MEMORY_SOURCE, `wiki/${rel}`);
    });
    const journal = readText(join(memoryDir, "journal.jsonl"));
    for (const [index, line] of (journal ?? "").split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
        const topic = typeof rec.topic === "string" ? rec.topic : "";
        const summary = typeof rec.summary === "string" ? rec.summary : "";
        const tags = Array.isArray(rec.tags) ? rec.tags.filter((tag): tag is string => typeof tag === "string") : [];
        out.push({
          group: MEMORY_SOURCE, title: topic || `journal line ${index + 1}`,
          body: [topic, summary, tags.join(" ")].filter(Boolean).join(" · "), locator: `journal.jsonl:${index + 1}`,
        });
      } catch { /* ignore */ }
    }
    for (const corpus of corpusDirs) {
      walk(corpus.dir, (full, rel) => {
        if (/\.(md|txt)$/i.test(full)) pushFile(out, full, corpus.id, rel);
      });
    }
    return out;
  }

  function rebuildIndexSync(): void {
    closeHandle();
    mkdirSync(memoryDir, { recursive: true });
    for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(indexPath + suffix, { force: true });
    const handle = new DatabaseSync(indexPath);
    db = handle;
    handle.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;");
    handle.exec("CREATE TABLE docs (id INTEGER PRIMARY KEY, source_group TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, locator TEXT NOT NULL)");
    let useFts = true;
    try {
      handle.exec("CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='id', tokenize=trigram)");
    } catch { useFts = false; }
    const insertDoc = handle.prepare("INSERT INTO docs (source_group, title, body, locator) VALUES (?, ?, ?, ?)");
    const insertFts = useFts ? handle.prepare("INSERT INTO docs_fts (rowid, title, body) VALUES (?, ?, ?)") : undefined;
    handle.exec("BEGIN");
    try {
      for (const doc of collectDocs()) {
        const result = insertDoc.run(doc.group, doc.title, doc.body, doc.locator);
        insertFts?.run(result.lastInsertRowid, doc.title, doc.body);
      }
      handle.exec("COMMIT");
      lastFingerprint = computeCorpusFingerprint(memoryDir, corpusDirs);
    } catch (error) {
      handle.exec("ROLLBACK");
      throw error;
    } finally { closeHandle(handle); }
  }

  const rebuildIndex = (): Promise<void> => serialized(async () => rebuildIndexSync());

  const query = (q: string, queryOpts: { topK?: number; sourceGroup?: string } = {}): Promise<KnowledgeHit[]> =>
    serialized(async () => {
      const term = (q ?? "").trim();
      if (!term) return [];
      const topK = Math.min(50, Math.max(1, Math.floor(queryOpts.topK ?? DEFAULT_TOP_K) || DEFAULT_TOP_K));
      const fp = computeCorpusFingerprint(memoryDir, corpusDirs);
      if (!existsSync(indexPath) || (lastFingerprint && fp !== lastFingerprint) || !lastFingerprint) rebuildIndexSync();
      const handle = new DatabaseSync(indexPath);
      db = handle;
      try {
        const hits = ftsSearch(handle, term, topK, queryOpts.sourceGroup);
        return hits.length > 0 ? hits : multiTermLikeSearch(handle, term, topK, queryOpts.sourceGroup);
      } finally { closeHandle(handle); }
    });

  async function getBootSnapshot(snapOpts: BootSnapshotOptions = {}): Promise<{ userMd: string; recentJournal: string; totalChars: number }> {
    const now = (snapOpts.now ?? new Date()).getTime();
    const windowHours = snapOpts.windowHours ?? DEFAULT_WINDOW_HOURS;
    const userMd = clip(readText(join(memoryDir, "USER.md")) ?? "", snapOpts.userMaxChars ?? DEFAULT_USER_MAX);
    const cutoff = now - windowHours * 3_600_000;
    const entries: JournalEntry[] = [];
    for (const line of (readText(join(memoryDir, "journal.jsonl")) ?? "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as JournalEntry;
        if (!rec || typeof rec !== "object" || typeof rec.recordedAt !== "string") continue;
        const recorded = Date.parse(rec.recordedAt);
        if (!Number.isFinite(recorded) || recorded < cutoff) continue;
        entries.push({
          topic: String(rec.topic ?? ""), summary: String(rec.summary ?? ""),
          tags: Array.isArray(rec.tags) ? rec.tags.map(String) : [], recordedAt: rec.recordedAt,
        });
      } catch { /* skip malformed historical lines */ }
    }
    entries.sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));
    const picked: string[] = [];
    let budget = snapOpts.journalMaxChars ?? DEFAULT_JOURNAL_MAX;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const line = JSON.stringify(entries[i]);
      const cost = line.length + (picked.length > 0 ? 1 : 0);
      if (cost <= budget) { picked.push(line); budget -= cost; }
      else {
        if (picked.length === 0 && budget > 0) picked.push(clip(line, budget));
        break;
      }
    }
    const recentJournal = picked.reverse().join("\n");
    return { userMd, recentJournal, totalChars: userMd.length + recentJournal.length };
  }

  async function appendJournal(entry: JournalInput): Promise<JournalEntry> {
    if (!entry || typeof entry.topic !== "string" || typeof entry.summary !== "string") {
      throw new TypeError("appendJournal requires topic and summary strings");
    }
    const record: JournalEntry = {
      topic: entry.topic, summary: entry.summary,
      tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === "string") : [],
      recordedAt: entry.recordedAt ?? new Date().toISOString(),
    };
    mkdirSync(memoryDir, { recursive: true });
    const file = join(memoryDir, "journal.jsonl");
    let needsNewline = false;
    try {
      const size = statSync(file).size;
      if (size > 0) {
        const fd = openSync(file, "r");
        try {
          const buf = Buffer.alloc(1);
          readSync(fd, buf, 0, 1, size - 1);
          needsNewline = buf[0] !== 0x0a;
        } finally { closeSync(fd); }
      }
    } catch { /* first entry */ }
    appendFileSync(file, `${needsNewline ? "\n" : ""}${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  async function getWikiIndex(): Promise<string> {
    const entries: Array<[string, string]> = [];
    walk(join(memoryDir, "wiki"), (full, rel) => {
      if (!/\.md$/i.test(full)) return;
      entries.push([`wiki/${rel}`, titleOf(readText(full) ?? "", rel.replace(/\.md$/i, ""))]);
    });
    entries.sort(([a], [b]) => a.localeCompare(b));
    return entries.map(([rel, title]) => `- ${rel} — ${title}`).join("\n");
  }

  return { getBootSnapshot, appendJournal, rebuildIndex, query, getWikiIndex, close: () => closeHandle() };
}

/** Single self-describing part: personal memory + per-corpus knowledge sources. */
export const knowledgeVaultPart: PartDefinition = {
  id: "knowledge-vault",
  name: "纯文本知识库",
  summary: "人类可直接编辑的纯文本记忆（USER.md、wiki 笔记、日志），配合 Node 24 原生 SQLite FTS5 trigram 全文索引与原生 wb_vault 工具。",
  requires: [],
  provides: ["tool:wb_vault", "knowledge:memory", "knowledge:corpus"],
  standalone: true,
  async mount(chassis: WorkbenchChassis, env: PartEnv) {
    const corpusDirs = normalizeCorpusDirs(env.config.corpusDirs);
    const memoryDir = typeof env.config.memoryDir === "string" && env.config.memoryDir.trim()
      ? env.config.memoryDir : join(env.homeDir, "memory");
    const vault = createKnowledgeVault({ memoryDir, corpusDirs });
    registerVaultTool(chassis, vault);
    chassis.contributeBootMemory?.(async () => {
      const snap = await vault.getBootSnapshot({ userMaxChars: 2_000, journalMaxChars: 3_000, windowHours: 168 });
      const parts: string[] = [];
      if (snap.userMd.trim()) parts.push(`个人偏好与规范（USER.md）：\n${snap.userMd.trim()}`);
      if (snap.recentJournal.trim()) parts.push(`近期经验日志（journal）：\n${snap.recentJournal.trim()}`);
      if (parts.length === 0) return "";
      return clip(`[长期记忆与近期经验（启动冻结快照）]\n${parts.join("\n\n")}`, 4_800);
    });
    chassis.registerKnowledge({
      id: MEMORY_SOURCE, name: "Personal Memory", kind: "memory",
      getIndex: () => vault.getWikiIndex(),
      query: (q, sourceOpts) => vault.query(q, { topK: sourceOpts?.topK, sourceGroup: MEMORY_SOURCE }),
    });
    for (const corpus of corpusDirs) {
      chassis.registerKnowledge({
        id: corpus.id, name: corpus.name, kind: "corpus",
        query: (q, sourceOpts) => vault.query(q, { topK: sourceOpts?.topK, sourceGroup: corpus.id }),
      });
    }
    let qaChain: Promise<void> = Promise.resolve();
    const offQa = chassis.on("qa.reviewed", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const rec = payload as Record<string, unknown>;
      const lessonEv = rec.lessonEvent as { summary?: unknown } | undefined;
      const summary = typeof lessonEv?.summary === "string" ? lessonEv.summary.trim() : "";
      if (!summary) return;
      const ticketId = typeof rec.ticketId === "string" && rec.ticketId.trim() ? rec.ticketId.trim() : "qa-lesson";
      const verdict = typeof rec.verdict === "string" && rec.verdict.trim() ? rec.verdict.trim() : "review";
      qaChain = qaChain
        .then(() => vault.appendJournal({ topic: ticketId, summary, tags: ["qa-lesson", verdict] }))
        .then(() => vault.rebuildIndex())
        .catch(() => {});
    });
    const onAbort = () => { offQa(); vault.close(); };
    if (chassis.signal.aborted) onAbort();
    else chassis.signal.addEventListener("abort", onAbort, { once: true });
  },
};
