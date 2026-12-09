import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TimelineEvent, TimelineEventInput, TimelineReaderWriter } from "./contracts.ts";

/**
 * Append-only bi-temporal project spine (`timeline.jsonl`).
 * Scratchpad drafts, blueprint decisions, cross-agent syncs, rotation handoffs,
 * and activity stream entries are all pure projections of this single log.
 */
export class TimelineStore implements TimelineReaderWriter {
  private readonly filePath: string;
  private listeners = new Set<(event: TimelineEvent) => void>();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  readAll(): TimelineEvent[] {
    if (!existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, "utf8");
    const events: TimelineEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as TimelineEvent;
        if (parsed && typeof parsed === "object" && typeof parsed.seq === "number") {
          events.push(parsed);
        }
      } catch {
        // Skip partial or corrupt trailing JSONL lines without breaking the timeline spine.
      }
    }
    return events;
  }

  readSince(afterSeq: number): TimelineEvent[] {
    return this.readAll().filter((e) => e.seq > afterSeq);
  }

  append(input: TimelineEventInput): TimelineEvent {
    const existing = this.readAll();
    const seq = existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1;
    const now = new Date().toISOString();
    const event: TimelineEvent = {
      ...input,
      id: `ev-${seq}`,
      seq,
      recordedAt: now,
      validFrom: input.validFrom ?? now,
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, JSON.stringify(event) + "\n", "utf8");
    for (const fn of this.listeners) fn(event);
    return event;
  }

  subscribe(fn: (event: TimelineEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Project active unpromoted/undiscarded scratchpad drafts directly from timeline.jsonl. */
  getOpenDrafts(): TimelineEvent[] {
    const all = this.readAll();
    const closedIds = new Set<string>();
    for (const ev of all) {
      if (ev.supersedes) closedIds.add(ev.supersedes);
      if (ev.data && typeof ev.data.closedDraftId === "string") {
        closedIds.add(ev.data.closedDraftId);
      }
    }
    return all.filter((ev) => ev.kind === "draft" && !closedIds.has(ev.id));
  }

  /** Project the latest rotation handoff snapshot for a role. */
  getLatestHandoff(actorRole: string): TimelineEvent | undefined {
    const all = this.readAll();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].kind === "handoff" && all[i].actor === actorRole) return all[i];
    }
    return undefined;
  }

  /** Project cross-agent sync events visible to a target since a given sequence number. */
  getSyncMessagesSince(afterSeq: number, target: string): TimelineEvent[] {
    return this.readSince(afterSeq).filter(
      (ev) =>
        ev.kind === "sync" &&
        ev.actor !== target &&
        (!ev.to || ev.to === "broadcast" || ev.to === target),
    );
  }

  /** Reconstruct full causal history by following `supersedes` links backwards. */
  traceHistory(eventId: string): TimelineEvent[] {
    const byId = new Map(this.readAll().map((e) => [e.id, e]));
    const chain: TimelineEvent[] = [];
    const seen = new Set<string>();
    let cursor = byId.get(eventId);
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      cursor = cursor.supersedes ? byId.get(cursor.supersedes) : undefined;
    }
    return chain;
  }
}
