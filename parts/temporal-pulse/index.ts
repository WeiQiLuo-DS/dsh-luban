import type {
  PartDefinition,
  TimelineEvent,
  TimelineReaderWriter,
} from "../../core/contracts.ts";

/**
 * Tail-mounted temporal pulse.
 *
 * Time and cross-agent sync data are never written into the system prompt: the
 * tracker renders a tiny `<temporal-pulse>` fragment that the runtime appends to
 * the newest message/tool result instead, keeping the cached prompt prefix stable.
 */

export interface TemporalPulseOptions {
  /** Quiet ticks shorter than this produce no output at all. */
  minIdleNoticeMs?: number;
  /** Open drafts older than this are surfaced as stale. */
  staleDraftMs?: number;
}

interface ActorCursor {
  tick: number;
  lastSeenSeq: number;
  lastTickAt: number;
}

const DEFAULT_MIN_IDLE_NOTICE_MS = 5 * 60_000;
const DEFAULT_STALE_DRAFT_MS = 24 * 3600_000;

/** Format a millisecond span as a compact human duration: 45s / 12m / 3h20m / 2d4h. */
export function formatIdleDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(Number.isFinite(ms) ? ms / 1000 : 0));
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes > 0 ? `${hours}h${restMinutes}m` : `${hours}h`;

  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? `${days}d${restHours}h` : `${days}d`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Treat "@worker-1" and "worker-1" as the same actor. */
function sameActor(left: string, right: string): boolean {
  return left === right || left.replace(/^@/, "") === right.replace(/^@/, "");
}

function isRelevant(event: TimelineEvent, actor: string): boolean {
  if (sameActor(event.actor, actor)) return false;
  if (event.kind === "sync") {
    if (!event.to || event.to === "broadcast") return true;
    return sameActor(event.to, actor);
  }
  return event.kind === "decision" || event.kind === "ticket" || event.kind === "system";
}

function eventTimeMs(event: TimelineEvent): number {
  const parsed = Date.parse(event.validFrom || event.recordedAt);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function maxSeq(events: TimelineEvent[]): number {
  let max = 0;
  for (const event of events) if (event.seq > max) max = event.seq;
  return max;
}

function closedDraftIds(events: TimelineEvent[]): Set<string> {
  const closed = new Set<string>();
  for (const event of events) {
    if (event.supersedes) closed.add(event.supersedes);
    const closedDraftId = event.data?.closedDraftId;
    if (typeof closedDraftId === "string") closed.add(closedDraftId);
  }
  return closed;
}

function renderEvent(event: TimelineEvent): string {
  const to = event.to ? ` to="${escapeXml(event.to)}"` : "";
  return (
    `<event seq="${event.seq}" kind="${event.kind}" actor="${escapeXml(event.actor)}"` +
    `${to} topic="${escapeXml(event.topic)}">${escapeXml(event.summary)}</event>`
  );
}

function renderDraft(draft: TimelineEvent, nowMs: number): string {
  const recordedAt = eventTimeMs(draft);
  const age = formatIdleDuration(Number.isNaN(recordedAt) ? 0 : nowMs - recordedAt);
  return (
    `<draft id="${escapeXml(draft.id)}" actor="${escapeXml(draft.actor)}"` +
    ` topic="${escapeXml(draft.topic)}" age="${age}">${escapeXml(draft.summary)}</draft>`
  );
}

export class TemporalPulseTracker {
  private readonly timeline: TimelineReaderWriter;
  private readonly minIdleNoticeMs: number;
  private readonly staleDraftMs: number;
  private readonly cursors = new Map<string, ActorCursor>();

  constructor(timeline: TimelineReaderWriter, opts: TemporalPulseOptions = {}) {
    this.timeline = timeline;
    this.minIdleNoticeMs = opts.minIdleNoticeMs ?? DEFAULT_MIN_IDLE_NOTICE_MS;
    this.staleDraftMs = opts.staleDraftMs ?? DEFAULT_STALE_DRAFT_MS;
  }

  buildPulse(actor: string, now: Date = new Date()): string {
    const nowMs = now.getTime();
    let cursor = this.cursors.get(actor);
    if (!cursor) {
      cursor = { tick: 0, lastSeenSeq: 0, lastTickAt: nowMs };
      this.cursors.set(actor, cursor);
    }

    const idleMs = Math.max(0, nowMs - cursor.lastTickAt);
    const all = this.timeline.readAll();
    const events = this.timeline
      .readSince(cursor.lastSeenSeq)
      .filter((event) => isRelevant(event, actor))
      .sort((left, right) => left.seq - right.seq);
    const closed = closedDraftIds(all);
    const staleDrafts = all.filter((event) => {
      if (event.kind !== "draft" || closed.has(event.id)) return false;
      const recordedAt = eventTimeMs(event);
      return !Number.isNaN(recordedAt) && nowMs - recordedAt > this.staleDraftMs;
    });

    cursor.lastSeenSeq = Math.max(cursor.lastSeenSeq, maxSeq(all));
    cursor.lastTickAt = nowMs;
    cursor.tick += 1;

    const tick = cursor.tick;
    const nowIso = now.toISOString();
    const idle = formatIdleDuration(idleMs);

    if (events.length === 0 && staleDrafts.length === 0) {
      return idleMs < this.minIdleNoticeMs
        ? ""
        : `<temporal-pulse tick="${tick}" now="${nowIso}" idle="${idle}" />`;
    }

    const lines = [`<temporal-pulse tick="${tick}" now="${nowIso}" idle="${idle}">`, "<events>"];
    for (const event of events) lines.push(renderEvent(event));
    lines.push("</events>");
    if (staleDrafts.length > 0) {
      lines.push("<stale-drafts>");
      for (const draft of staleDrafts) lines.push(renderDraft(draft, nowMs));
      lines.push("</stale-drafts>");
    }
    lines.push("</temporal-pulse>");
    return lines.join("\n");
  }

  /**
   * Slim DSH-native delta: returns ONLY unread cross-agent `wb_sync` events
   * (clock ownership is deferred to DSH's native `dsh-time-context`).
   * Emits 0 bytes ("") when nothing is unread so prompt prefix cache stays intact.
   */
  buildSyncDelta(actor: string): string {
    const key = actor.trim() || "default";
    let cursor = this.cursors.get(key);
    if (!cursor) {
      cursor = { tick: 0, lastSeenSeq: 0, lastTickAt: Date.now() };
      this.cursors.set(key, cursor);
    }
    const all = this.timeline.readAll();
    const unread = this.timeline
      .readSince(cursor.lastSeenSeq)
      .filter((ev) => ev.kind === "sync" && isRelevant(ev, key))
      .sort((a, b) => a.seq - b.seq);
    cursor.lastSeenSeq = Math.max(cursor.lastSeenSeq, maxSeq(all));
    cursor.tick += 1;
    if (unread.length === 0) return "";
    return ["<sync-pulse>", ...unread.map(renderEvent), "</sync-pulse>"].join("\n");
  }
}

export const temporalPulsePart: PartDefinition = {
  id: "temporal-pulse",
  name: "跨代理同步脉冲",
  summary: "挂接 DSH 原生 tools/post-execute 仅在有未读 wb_sync 跨代理消息时尾部追加增量（静默时 0 字节，时钟交由 DSH 原生 dsh-time-context）。",
  requires: [],
  provides: ["tool:wb_sync", "timeline:sync", "pulse:temporal"],
  standalone: true,
  mount(chassis) {
    const tracker = new TemporalPulseTracker(chassis.timeline);
    chassis.onToolResult?.((ctx) => tracker.buildSyncDelta(ctx.actor || ctx.sessionId));
    chassis.registerTool({
      name: "wb_sync",
      description:
        "Append a cross-agent sync pulse to the shared timeline (directed or broadcast).",
      roles: ["coordinator", "worker", "qa"],
      parameters: {
        to: {
          type: "string",
          description: 'Target actor, e.g. "@worker-2". Defaults to "broadcast".',
        },
        topic: {
          type: "string",
          description: "Short topic key for the sync.",
          required: true,
        },
        message: {
          type: "string",
          description: "Message to deliver to the target actor(s).",
          required: true,
        },
      },
      async execute(args, callCtx) {
        const topic = typeof args.topic === "string" ? args.topic : "";
        const message = typeof args.message === "string" ? args.message : "";
        if (!topic.trim() || !message.trim()) {
          throw new Error("wb_sync requires non-empty topic and message");
        }
        const actor = callCtx.actor?.trim() || "system";
        const requestedTo = typeof args.to === "string" ? args.to.trim() : "";
        const to = requestedTo || "broadcast";
        const event = chassis.timeline.append({
          kind: "sync",
          actor,
          to,
          topic,
          summary: message,
        });
        chassis.emit("agent.sync", event);
        return event;
      },
    });
  },
};
