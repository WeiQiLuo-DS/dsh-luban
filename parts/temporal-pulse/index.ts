import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  PartDefinition,
  PartEnv,
  TimelineEvent,
  TimelineReaderWriter,
} from "../../core/contracts.ts";

/**
 * Tail-mounted cross-agent sync pulse.
 * Emits 0 bytes ("") when there are no unread `wb_sync` messages so prompt prefix cache stays intact.
 */
export interface SyncRecipientContext {
  sessionId?: string;
  actor?: string;
  role?: string;
  roleId?: string;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function stripAt(value: string): string {
  return value.trim().replace(/^@+/, "").toLowerCase();
}

function normalizeRecipient(target: string | SyncRecipientContext): {
  cursorKey: string;
  selfTokens: string[];
  matchTokens: string[];
} {
  if (typeof target === "string") {
    const clean = target.trim();
    const token = clean ? [stripAt(clean)] : [];
    return { cursorKey: clean || "default", selfTokens: token, matchTokens: token };
  }
  const sessionId = target.sessionId?.trim() || "";
  const actor = target.actor?.trim() || "";
  const role = target.role?.trim() || "";
  const roleId = target.roleId?.trim() || "";
  const cursorKey = sessionId || actor || roleId || role || "default";
  const selfTokens = [sessionId, actor].filter(Boolean).map(stripAt);
  const matchTokens = [sessionId, actor, roleId, role].filter(Boolean).map(stripAt);
  return { cursorKey, selfTokens, matchTokens };
}

function isRelevantSync(
  event: TimelineEvent,
  selfTokens: readonly string[],
  matchTokens: readonly string[],
): boolean {
  if (event.kind !== "sync") return false;
  const sender = stripAt(event.actor);
  if (sender && selfTokens.includes(sender)) return false;
  if (!event.to) return true;
  const to = stripAt(event.to);
  if (!to || to === "broadcast" || to === "all") return true;
  return matchTokens.includes(to);
}

function maxSeq(events: TimelineEvent[]): number {
  let max = 0;
  for (const event of events) if (event.seq > max) max = event.seq;
  return max;
}

function renderEvent(event: TimelineEvent): string {
  const to = event.to ? ` to="${escapeXml(event.to)}"` : "";
  return (
    `<event seq="${event.seq}" kind="${event.kind}" actor="${escapeXml(event.actor)}"` +
    `${to} topic="${escapeXml(event.topic)}">${escapeXml(event.summary)}</event>`
  );
}

export class TemporalPulseTracker {
  private readonly timeline: TimelineReaderWriter;
  private readonly cursorStorePath?: string;
  private readonly cursors = new Map<string, number>();

  constructor(timeline: TimelineReaderWriter, cursorStorePath?: string) {
    this.timeline = timeline;
    this.cursorStorePath = cursorStorePath;
    if (cursorStorePath && existsSync(cursorStorePath)) {
      try {
        const raw = JSON.parse(readFileSync(cursorStorePath, "utf8")) as Record<string, unknown>;
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "number" && Number.isFinite(v)) this.cursors.set(k, v);
        }
      } catch { /* start clean */ }
    }
  }

  private persistCursors(): void {
    if (!this.cursorStorePath) return;
    try {
      mkdirSync(dirname(this.cursorStorePath), { recursive: true });
      writeFileSync(this.cursorStorePath, JSON.stringify(Object.fromEntries(this.cursors), null, 2), "utf8");
    } catch { /* best-effort */ }
  }

  buildSyncDelta(target: string | SyncRecipientContext): string {
    const { cursorKey, selfTokens, matchTokens } = normalizeRecipient(target);
    const hasCursor = this.cursors.has(cursorKey);
    const all = this.timeline.readAll();
    const latestSeq = maxSeq(all);
    // Avoid replaying ancient history when persisted cursors don't exist yet for a brand-new cursorStore session,
    // while still honoring in-memory test usage where cursorStorePath is omitted (lastSeenSeq defaults to 0).
    const lastSeenSeq = hasCursor ? (this.cursors.get(cursorKey) ?? 0) : 0;
    const unread = this.timeline
      .readSince(lastSeenSeq)
      .filter((ev) => isRelevantSync(ev, selfTokens, matchTokens))
      .sort((a, b) => a.seq - b.seq);
    this.cursors.set(cursorKey, Math.max(lastSeenSeq, latestSeq));
    this.persistCursors();
    if (unread.length === 0) return "";
    return ["<sync-pulse>", ...unread.map(renderEvent), "</sync-pulse>"].join("\n");
  }

  buildPulse(target: string | SyncRecipientContext): string {
    return this.buildSyncDelta(target);
  }
}

export const temporalPulsePart: PartDefinition = {
  id: "temporal-pulse",
  name: "跨代理同步脉冲",
  summary:
    "挂接 DSH 原生 tools/post-execute 仅在有未读 wb_sync 跨代理消息时尾部追加 <sync-pulse>（静默时严格 0 字节，按会话 ID 独立游标）。",
  requires: [],
  provides: ["tool:wb_sync", "timeline:sync"],
  standalone: true,
  mount(chassis, env?: PartEnv) {
    const cursorFile = env?.workspaceDir ? join(env.workspaceDir, ".workbench", "sync-cursors.json") : undefined;
    const tracker = new TemporalPulseTracker(chassis.timeline, cursorFile);
    chassis.onToolResult?.((ctx) => tracker.buildSyncDelta(ctx));
    chassis.registerTool({
      name: "wb_sync",
      description: "向共享时间线发送一条跨代理同步消息（支持定向 @角色 / @会话ID 或全员广播）。",
      roles: ["coordinator", "worker", "qa"],
      parameters: {
        to: {
          type: "string",
          description: '目标接收者，例如 "@coordinator"、"@qa"、会话 ID 或 "broadcast"（默认 "broadcast"）。',
        },
        topic: { type: "string", description: "同步消息的简短主题键。", required: true },
        message: { type: "string", description: "发送给目标代理的同步正文内容。", required: true },
      },
      async execute(args, callCtx) {
        const topic = typeof args.topic === "string" ? args.topic : "";
        const message = typeof args.message === "string" ? args.message : "";
        if (!topic.trim() || !message.trim()) {
          throw new Error("wb_sync 需要非空的 topic 与 message");
        }
        const actor = callCtx.actor?.trim() || callCtx.sessionId?.trim() || "system";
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
