/** SQLite FTS5 trigram + multi-term CJK-safe LIKE retrieval & corpus fingerprint tracking. */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { KnowledgeHit } from "../../core/contracts.ts";

export interface CorpusDirRef { id: string; name: string; dir: string }

function clip(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  return max === 1 ? "…" : `${text.slice(0, max - 1)}…`;
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function splitTerms(query: string): string[] {
  const tokens = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const clean = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))];
  return clean.length > 0 ? clean : (query.trim() ? [query.trim()] : []);
}

export function ftsMatchTrigram(query: string): string {
  const terms = splitTerms(query).filter((t) => t.length >= 3);
  if (terms.length === 0) return "";
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
}

export function makeSnippet(text: string, term: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const terms = splitTerms(term);
  for (const t of [term.trim(), ...terms]) {
    if (!t) continue;
    const at = flat.toLowerCase().indexOf(t.toLowerCase());
    if (at >= 0) {
      const start = Math.max(0, at - 40);
      const end = Math.min(flat.length, at + t.length + 80);
      return `${start > 0 ? "…" : ""}${flat.slice(start, at)}[${flat.slice(at, at + t.length)}]${flat.slice(at + t.length, end)}${end < flat.length ? "…" : ""}`;
    }
  }
  return clip(flat, 160);
}

export function ftsSearch(db: DatabaseSync, term: string, topK: number, group?: string): KnowledgeHit[] {
  const match = ftsMatchTrigram(term);
  if (!match) return [];
  try {
    const rows = db.prepare(
      `SELECT d.source_group AS source_group, d.locator AS locator,
              snippet(docs_fts, 1, '[', ']', '…', 24) AS snippet, bm25(docs_fts) AS rank
       FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid
       WHERE docs_fts MATCH ? AND (? IS NULL OR d.source_group = ?)
       ORDER BY rank LIMIT ?`,
    ).all(match, group ?? null, group ?? null, topK);
    return rows.map((row) => {
      const rank = Number(row.rank ?? 0);
      return {
        snippet: String(row.snippet ?? ""),
        source: String(row.source_group ?? ""),
        locator: String(row.locator ?? ""),
        score: rank < 0 ? -rank : 0.5,
      };
    });
  } catch {
    return [];
  }
}

export function multiTermLikeSearch(db: DatabaseSync, term: string, topK: number, group?: string): KnowledgeHit[] {
  const terms = splitTerms(term);
  if (terms.length === 0) return [];
  const clauses = terms.map(() => "(body LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')").join(" AND ");
  const params: Array<string | number | null> = [group ?? null, group ?? null];
  for (const t of terms) {
    const pat = `%${escapeLike(t)}%`;
    params.push(pat, pat);
  }
  params.push(topK);
  const rows = db.prepare(
    `SELECT source_group, locator, title, body FROM docs
     WHERE (? IS NULL OR source_group = ?) AND ${clauses}
     ORDER BY id LIMIT ?`,
  ).all(...params);
  return rows.map((row) => ({
    snippet: makeSnippet(String(row.body ?? row.title ?? ""), term),
    source: String(row.source_group ?? ""),
    locator: String(row.locator ?? ""),
    score: 0.5,
  }));
}

function walkStat(dir: string, filterExt: RegExp | null, acc: { count: number; maxMtime: number; totalBytes: number }): void {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walkStat(full, filterExt, acc);
      else if (entry.isFile() && (!filterExt || filterExt.test(entry.name))) {
        const st = statSync(full);
        acc.count += 1;
        acc.totalBytes += st.size;
        if (st.mtimeMs > acc.maxMtime) acc.maxMtime = st.mtimeMs;
      }
    }
  } catch { /* ignore */ }
}

export interface CorpusStats {
  count: number;
  maxMtimeMs: number;
  totalBytes: number;
  fingerprint: string;
}

export function computeCorpusStats(memoryDir: string, corpusDirs: readonly CorpusDirRef[]): CorpusStats {
  const acc = { count: 0, maxMtime: 0, totalBytes: 0 };
  for (const fixed of [join(memoryDir, "USER.md"), join(memoryDir, "journal.jsonl"), join(memoryDir, "lessons.jsonl")]) {
    if (existsSync(fixed)) {
      try {
        const st = statSync(fixed);
        acc.count += 1;
        acc.totalBytes += st.size;
        if (st.mtimeMs > acc.maxMtime) acc.maxMtime = st.mtimeMs;
      } catch { /* ignore */ }
    }
  }
  walkStat(join(memoryDir, "wiki"), /\.md$/i, acc);
  walkStat(join(memoryDir, "lessons"), /\.(md|txt|jsonl)$/i, acc);
  for (const c of corpusDirs) walkStat(c.dir, /\.(md|txt)$/i, acc);
  const fingerprint = `${acc.count}:${Math.round(acc.maxMtime)}:${acc.totalBytes}`;
  return { count: acc.count, maxMtimeMs: acc.maxMtime, totalBytes: acc.totalBytes, fingerprint };
}

export function computeCorpusFingerprint(memoryDir: string, corpusDirs: readonly CorpusDirRef[]): string {
  return computeCorpusStats(memoryDir, corpusDirs).fingerprint;
}
