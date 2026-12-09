/** Feishu/Lark exclusive text consumer lifecycle (deduplicated + replyChecked). */
import type { DshImLike, RemoteTargetBinding } from "./types.ts";

export class FeishuIntakeManager {
  private readonly disposers = new Map<string, () => void>();
  private readonly seenMessages = new Map<string, number>();

  activeBots(): string[] {
    return [...this.disposers.keys()];
  }

  dispose(): void {
    for (const fn of this.disposers.values()) {
      try { fn(); } catch { /* ignore */ }
    }
    this.disposers.clear();
  }

  async sync(opts: {
    enabled: boolean;
    targets: RemoteTargetBinding[];
    allowedSenders?: string[];
    getDshIm: () => DshImLike | null | undefined;
    signal?: AbortSignal;
    onCommand: (text: string, senderId: string, idKey: string) => Promise<string>;
  }): Promise<void> {
    this.dispose();
    if (!opts.enabled) return;
    const im = opts.getDshIm?.();
    if (!im || typeof im.consumeInbound !== "function" || typeof im.describeBot !== "function") return;
    const botIds = [...new Set(opts.targets.filter((t) => t.feishuIntake === true).map((t) => t.botId))];
    const allowSet = Array.isArray(opts.allowedSenders) && opts.allowedSenders.length > 0
      ? new Set(opts.allowedSenders.map((s) => s.trim()).filter(Boolean))
      : null;

    for (const botId of botIds) {
      try {
        const desc = await im.describeBot(botId);
        const fp = desc?.account?.fingerprint || "";
        const caps = Array.isArray(desc?.capabilities) ? desc.capabilities : [];
        if (!fp || !caps.includes("exclusive-text-consumer") || !caps.includes("reply-text-checked")) continue;
        const release = await im.consumeInbound(botId, {
          expectedFingerprint: fp,
          signal: opts.signal,
          onEvent: async (ev) => {
            const msgId = String(ev?.eventId || ev?.messageId || "");
            if (msgId) {
              const prev = this.seenMessages.get(msgId) ?? 0;
              if (Date.now() - prev < 5 * 60 * 1000) return { accepted: true };
              this.seenMessages.set(msgId, Date.now());
            }
            const text = String(ev?.text ?? "").trim();
            const senderId = String(ev?.senderId || ev?.actorId || "feishu-user");
            if (allowSet && !allowSet.has(senderId)) return { accepted: true };
            if (!text) return { accepted: true };
            const reply = await opts.onCommand(text, senderId, msgId ? `feishu:${msgId}` : "");
            if (reply && typeof im.replyChecked === "function" && ev?.reply !== undefined) {
              await im.replyChecked(botId, ev.reply, reply, { expectedFingerprint: fp, format: "plain" });
            }
            return { accepted: true };
          },
        });
        if (typeof release === "function") {
          this.disposers.set(botId, release);
        }
      } catch {
        // Never break host mount if a Feishu bot is offline or not external-consumer.
      }
    }
  }
}
