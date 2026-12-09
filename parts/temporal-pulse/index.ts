import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  PartDefinition,
  PartEnv,
  TimelineEvent,
  TimelineReaderWriter,
} from "../../core/contracts.ts";
import {
  isRelevantSync,
  normalizeRecipient,
  renderSyncEvent,
  type RecipientIdentity,
  type SyncRecipientContext,
} from "./addressing.ts";

export { matchRecipient, type RecipientIdentity, type SyncRecipientContext } from "./addressing.ts";

/**
 * Tail-mounted cross-agent sync pulse.
 * Emits 0 bytes ("") when there are no unread `wb_sync` messages so prompt prefix cache stays intact.
 */
function maxSeq(events: TimelineEvent[]): number {
  let max = 0;
  for (const event of events) if (event.seq > max) max = event.seq;
  return max;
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

  buildSyncDelta(target: string | RecipientIdentity): string {
    const { cursorKey, identity } = normalizeRecipient(target);
    const hasCursor = this.cursors.has(cursorKey);
    const all = this.timeline.readAll();
    const latestSeq = maxSeq(all);
    // Avoid replaying ancient history when persisted cursors don't exist yet for a brand-new cursorStore session,
    // while still honoring in-memory test usage where cursorStorePath is omitted (lastSeenSeq defaults to 0).
    const lastSeenSeq = hasCursor ? (this.cursors.get(cursorKey) ?? 0) : 0;
    const unread = this.timeline
      .readSince(lastSeenSeq)
      .filter((ev) => isRelevantSync(ev, identity))
      .sort((a, b) => a.seq - b.seq);
    this.cursors.set(cursorKey, Math.max(lastSeenSeq, latestSeq));
    this.persistCursors();
    if (unread.length === 0) return "";
    return ["<sync-pulse>", ...unread.map(renderSyncEvent), "</sync-pulse>"].join("\n");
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
      description: "向共享时间线发送一条跨代理同步消息（支持定向 @角色 / @工单 / @会话ID / @human 或全员广播）。",
      roles: ["coordinator", "worker", "qa"],
      parameters: {
        to: {
          type: "string",
          description: '目标接收者，例如 "@coordinator"、"@qa"、"@worker.dev"、"@T-0001"、"@human"、会话 ID 或 "broadcast"（默认 "broadcast"）。',
        },
        topic: { type: "string", description: "同步消息的简短主题键。", required: true },
        message: { type: "string", description: "发送给目标代理的同步正文内容。", required: true },
        ticketId: { type: "string", description: "可选：关联工单主键（如 T-0001）。" },
        urgent: { type: "boolean", description: "可选：设为 true 时对忙碌中的目标代理立即插话唤醒。" },
        needDecision: { type: "boolean", description: "可选：设为 true 时自动登记为待裁决问题，供主控或人类拍板。" },
        options: {
          type: "array",
          description: "可选：供裁决参考的候选选项列表。",
          items: { type: "string" },
        },
        data: { type: "object", description: "可选：附加结构化元数据对象。" },
      },
      async execute(args, callCtx) {
        const topic = typeof args.topic === "string" ? args.topic : "";
        const message = typeof args.message === "string" ? args.message : "";
        if (!topic.trim() || !message.trim()) {
          throw new Error("wb_sync 需要非空的 topic 与 message");
        }
        const actor = callCtx.actor?.trim() || callCtx.sessionId?.trim() || "system";
        const fromSessionId = callCtx.sessionId?.trim() || undefined;
        const fromRole = callCtx.roleId?.trim() || callCtx.role?.trim() || undefined;
        const requestedTo = typeof args.to === "string" ? args.to.trim() : "";
        const to = requestedTo || "broadcast";
        const ticketId = typeof args.ticketId === "string" && args.ticketId.trim() ? args.ticketId.trim() : undefined;
        const urgent = typeof args.urgent === "boolean" ? args.urgent : undefined;
        const needDecision = typeof args.needDecision === "boolean" ? args.needDecision : undefined;
        const options = Array.isArray(args.options)
          ? args.options.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
          : undefined;
        const rawData = args.data && typeof args.data === "object" && !Array.isArray(args.data)
          ? { ...(args.data as Record<string, unknown>) }
          : {};
        const data: Record<string, unknown> = {
          ...rawData,
          ...(ticketId ? { ticketId } : {}),
          ...(urgent !== undefined ? { urgent } : {}),
          ...(needDecision !== undefined ? { needDecision } : {}),
          ...(options && options.length > 0 ? { options } : {}),
          ...(fromSessionId ? { fromSessionId } : {}),
          ...(fromRole ? { fromRole } : {}),
        };
        const event = chassis.timeline.append({
          kind: "sync",
          actor,
          to,
          topic,
          summary: message,
          ...(Object.keys(data).length > 0 ? { data } : {}),
        });
        chassis.emit("agent.sync", {
          ...event,
          actor,
          fromSessionId,
          fromRole,
          to,
          topic,
          message,
          ticketId,
          urgent,
          needDecision,
          options,
          data: event.data ?? {},
          ts: event.recordedAt,
        });
        return event;
      },
    });
  },
};
