/** Transient workspace scratch notes (dual-ledger: never pollutes USER.md or boot KV cache). */
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KnowledgeHit } from "../../core/contracts.ts";

export interface ScratchNote { id: string; title: string; content: string; tags: string[]; createdAt: string; expiresAt: string }
export interface ScratchNoteInput { title: string; content: string; tags?: string[]; ttlHours?: number; now?: Date }

const NOTES_FILE = "scratch-notes.jsonl";
const ARCHIVE_FILE = "scratch-archive.jsonl";
const DEFAULT_TTL_HOURS = 24;

export function resolveScratchDir(workspaceDir?: string, memoryDir?: string): string {
  return typeof workspaceDir === "string" && workspaceDir.trim()
    ? join(workspaceDir.trim(), ".workbench", "memory")
    : (memoryDir ?? ".");
}

function appendJsonlLines(file: string, records: readonly unknown[]): void {
  if (records.length === 0) return;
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
  } catch { /* new file */ }
  appendFileSync(file, `${needsNewline ? "\n" : ""}${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function parseNotesFile(file: string): ScratchNote[] {
  if (!existsSync(file)) return [];
  let text = "";
  try { text = readFileSync(file, "utf8").replace(/^\uFEFF/, ""); } catch { return []; }
  const out: ScratchNote[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as Partial<ScratchNote>;
      if (!rec || typeof rec !== "object" || typeof rec.id !== "string") continue;
      out.push({
        id: rec.id,
        title: typeof rec.title === "string" ? rec.title : "",
        content: typeof rec.content === "string" ? rec.content : "",
        tags: Array.isArray(rec.tags) ? rec.tags.filter((t): t is string => typeof t === "string") : [],
        createdAt: typeof rec.createdAt === "string" ? rec.createdAt : "",
        expiresAt: typeof rec.expiresAt === "string" ? rec.expiresAt : "",
      });
    } catch { /* ignore malformed lines */ }
  }
  return out;
}

export function appendScratchNote(scratchDir: string, input: ScratchNoteInput): ScratchNote {
  if (!input || typeof input.title !== "string" || typeof input.content !== "string") {
    throw new TypeError("appendScratchNote requires title and content strings");
  }
  const now = input.now ?? new Date();
  const ttlHours = typeof input.ttlHours === "number" && Number.isFinite(input.ttlHours) && input.ttlHours > 0
    ? input.ttlHours : DEFAULT_TTL_HOURS;
  const note: ScratchNote = {
    id: `note-${now.getTime()}-${randomUUID().slice(0, 8)}`,
    title: input.title,
    content: input.content,
    tags: Array.isArray(input.tags) ? input.tags.filter((t) => typeof t === "string") : [],
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlHours * 3_600_000).toISOString(),
  };
  mkdirSync(scratchDir, { recursive: true });
  appendJsonlLines(join(scratchDir, NOTES_FILE), [note]);
  return note;
}

export function readScratchNotes(scratchDir: string, opts: { now?: Date } = {}): ScratchNote[] {
  const notesFile = join(scratchDir, NOTES_FILE);
  const all = parseNotesFile(notesFile);
  if (all.length === 0) return [];
  const nowMs = (opts.now ?? new Date()).getTime();
  const active: ScratchNote[] = [];
  const expired: ScratchNote[] = [];
  for (const note of all) {
    const exp = Date.parse(note.expiresAt);
    if (!Number.isFinite(exp) || exp <= nowMs) expired.push(note);
    else active.push(note);
  }
  if (expired.length > 0) {
    mkdirSync(scratchDir, { recursive: true });
    appendJsonlLines(join(scratchDir, ARCHIVE_FILE), expired);
    const tmp = `${notesFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, active.length > 0 ? `${active.map((n) => JSON.stringify(n)).join("\n")}\n` : "", "utf8");
    renameSync(tmp, notesFile);
  }
  return active;
}

function highlightSnippet(text: string, terms: string[]): string {
  const flat = text.replace(/\s+/g, " ").trim();
  for (const t of terms) {
    const idx = flat.toLowerCase().indexOf(t.toLowerCase());
    if (idx >= 0) {
      const start = Math.max(0, idx - 40);
      const end = Math.min(flat.length, idx + t.length + 80);
      return `${start > 0 ? "…" : ""}${flat.slice(start, idx)}[${flat.slice(idx, idx + t.length)}]${flat.slice(idx + t.length, end)}${end < flat.length ? "…" : ""}`;
    }
  }
  return flat.length <= 160 ? flat : `${flat.slice(0, 159)}…`;
}

export function searchScratchNotes(scratchDir: string, query: string, opts: { topK?: number; now?: Date } = {}): KnowledgeHit[] {
  const term = (query ?? "").trim();
  if (!term) return [];
  const active = readScratchNotes(scratchDir, { now: opts.now });
  if (active.length === 0) return [];
  const tokens = term.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const terms = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))];
  const needles = terms.length > 0 ? terms : [term];
  const topK = Math.min(50, Math.max(1, Math.floor(opts.topK ?? 8) || 8));

  const hits: KnowledgeHit[] = [];
  for (const note of active) {
    const hay = `${note.title}\n${note.content}\n${note.tags.join(" ")}`.toLowerCase();
    if (!needles.every((n) => hay.includes(n.toLowerCase()))) continue;
    const titleHit = needles.some((n) => note.title.toLowerCase().includes(n.toLowerCase()));
    hits.push({
      snippet: highlightSnippet(`${note.title} · ${note.content}`, [term, ...needles]),
      source: "transient.notes",
      locator: `${NOTES_FILE}:${note.id}`,
      validFrom: note.createdAt,
      score: titleHit ? 0.9 : 0.7,
    });
  }
  return hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, topK);
}
