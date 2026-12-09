/** IM channel discovery, outbound delivery with anti-spam deduplication, and Feishu intake. */
import { createHmac } from "node:crypto";
import { validateWebhookUrl } from "./auth.ts";
import { formatFriendlyError } from "./formatter.ts";
import type { RemoteConfigStore } from "./store.ts";
import { channelLabelOf, type DshImLike, type RemoteTargetBinding } from "./types.ts";

export interface DiscoveredTarget { targetId: string; name: string; kind: string; sessionSyncEnabled: boolean; sessionSyncState: string; }
export interface DiscoveredBot {
  botId: string; channel: string; channelLabel: string; name: string; connected: boolean;
  supportsBind: boolean; supportsFeishuIntake: boolean; fingerprint: string; targets: DiscoveredTarget[];
}
export interface DiscoveryReport { available: boolean; stage: "no-plugin" | "no-bot" | "no-target" | "ready"; headline: string; steps: string[]; bots: DiscoveredBot[]; }

export async function discoverImChannels(getDshIm: () => DshImLike | null | undefined): Promise<DiscoveryReport> {
  const im = getDshIm?.();
  if (!im || typeof im.listBots !== "function") {
    return {
      available: false,
      stage: "no-plugin",
      headline: "未检测到 dsh-im 示范教具（完全不影响使用其他遥控方式）",
      steps: [
        "1. dsh-im 只是可选内置参考例程；不装它也能直接用「告诉 AI 帮你接」「自带手机网页」或单文件适配器接入任何软件。",
        "2. 如想直接用现成微信 / QQ / 飞书机器人，在 DSH「设置 → 插件」启用 @xmanrui/dsh-im 后点「刷新机器人」即可。",
      ],
      bots: [],
    };
  }

  let rawBots: Awaited<ReturnType<NonNullable<DshImLike["listBots"]>>> = [];
  try {
    rawBots = (await im.listBots()) ?? [];
  } catch {
    rawBots = [];
  }
  const supportsBind = typeof im.bindSession === "function";
  const bots: DiscoveredBot[] = [];

  for (const b of rawBots) {
    const botId = String(b?.botId || b?.id || "").trim();
    if (!botId) continue;
    let channel = String(b?.channel || "").trim();
    let connected = b?.connected !== undefined ? Boolean(b.connected) : (b?.status === "online" || b?.status === "connected");
    let fingerprint = "";
    let caps: string[] = [];
    let botName = String(b?.name || "").trim();

    if (typeof im.describeBot === "function") {
      try {
        const desc = await im.describeBot(botId);
        if (desc?.channel) channel = desc.channel;
        if (typeof desc?.connected === "boolean") connected = desc.connected;
        if (desc?.account?.fingerprint) fingerprint = desc.account.fingerprint;
        if (!botName && desc?.account?.name) botName = desc.account.name;
        if (Array.isArray(desc?.capabilities)) caps = desc.capabilities;
      } catch {
        // Ignore individual describe failures.
      }
    }

    let rawTargets: Awaited<ReturnType<NonNullable<DshImLike["listTargets"]>>> = [];
    if (typeof im.listTargets === "function") {
      try {
        rawTargets = (await im.listTargets(botId)) ?? [];
      } catch {
        rawTargets = [];
      }
    }

    const targets: DiscoveredTarget[] = [];
    for (const t of rawTargets) {
      const targetId = String(t?.targetId || t?.id || "").trim();
      if (!targetId) continue;
      targets.push({
        targetId,
        name: String(t?.name || targetId),
        kind: String(t?.kind || "dm"),
        sessionSyncEnabled: Boolean(t?.sessionSync?.enabled),
        sessionSyncState: String(t?.sessionSync?.state || "off"),
      });
    }

    bots.push({
      botId,
      channel: channel || "im",
      channelLabel: channelLabelOf(channel),
      name: botName || `${channelLabelOf(channel)}机器人`,
      connected,
      supportsBind,
      supportsFeishuIntake:
        Boolean(fingerprint) &&
        typeof im.consumeInbound === "function" &&
        typeof im.replyChecked === "function" &&
        caps.includes("exclusive-text-consumer") &&
        caps.includes("reply-text-checked"),
      fingerprint,
      targets,
    });
  }

  if (bots.length === 0) {
    return {
      available: true,
      stage: "no-bot",
      headline: "还没有绑定微信 / QQ / 飞书机器人",
      steps: [
        "1. 点开 DSH「设置 → IM 机器人」，按提示扫码添加一个微信或 QQ 机器人。",
        "2. 用手机在微信/QQ 里先给那个机器人发一句「你好」。",
        "3. 回到这里点「刷新机器人」，勾选你要收消息的聊天即可。",
      ],
      bots: [],
    };
  }

  const totalTargets = bots.reduce((sum, bot) => sum + bot.targets.length, 0);
  if (totalTargets === 0) {
    return {
      available: true,
      stage: "no-target",
      headline: "机器人已上线，还差最后一步：告诉工作台把通知发给谁",
      steps: [
        "1. 先打开你的微信/QQ，给刚才那个机器人发一句「在吗」。",
        "2. 在「设置 → IM 机器人 → 目标」里点「新建目标」并保存你的微信号/QQ 号。",
        "3. 回到这里点「刷新机器人」，勾选你的聊天并点「发测试消息」。",
      ],
      bots,
    };
  }

  return {
    available: true,
    stage: "ready",
    headline: `已检测到 ${bots.length} 个机器人、${totalTargets} 个可接收通知的联系人`,
    steps: ["勾选你想接收提醒的聊天，点「发测试消息」验证一下就能用啦。"],
    bots,
  };
}

export async function bindChatToSession(
  getDshIm: () => DshImLike | null | undefined,
  botId: string,
  targetId: string,
  sessionId: string,
): Promise<{ ok: boolean; message: string }> {
  const im = getDshIm?.();
  if (!im) {
    return { ok: false, message: "暂未检测到 IM 机器人服务，请确认已开启 dsh-im 插件。" };
  }
  if (!sessionId.trim()) {
    return { ok: false, message: "当前工作区还没绑定主控对话，请先在 DSH 里点「让工作台接管项目」。" };
  }
  if (typeof im.bindSession !== "function") {
    return {
      ok: false,
      message: "当前聊天通道不支持一键自动绑定，请直接在手机聊天里发送 /session 命令切换到当前项目会话。",
    };
  }
  try {
    await im.bindSession(botId, targetId, sessionId);
    if (typeof im.setSessionSync === "function") {
      try {
        await im.setSessionSync(botId, targetId, true);
      } catch {
        // Optional best-effort sync toggle.
      }
    }
    return { ok: true, message: "绑定成功！现在手机上发来的消息会直接送给当前工作区主控 AI。" };
  } catch (err) {
    const friendly = formatFriendlyError(err);
    return { ok: false, message: `${friendly.message}。${friendly.hint}` };
  }
}

export type RemoteNotifyHook = (ev: {
  kind: string;
  text: string;
  payload: Record<string, unknown>;
  at: string;
  force: boolean;
}) => void;

export class RemoteDispatcher {
  private readonly store: RemoteConfigStore;
  private readonly getDshIm: () => DshImLike | null | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly onNotify?: RemoteNotifyHook;
  private readonly recentKeys = new Map<string, number>();

  constructor(opts: {
    store: RemoteConfigStore;
    getDshIm: () => DshImLike | null | undefined;
    fetchImpl?: typeof fetch;
    onNotify?: RemoteNotifyHook;
  }) {
    this.store = opts.store;
    this.getDshIm = opts.getDshIm;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.onNotify = opts.onNotify;
  }

  async notify(opts: {
    kind: string;
    dedupeKey?: string;
    text: string;
    payload?: Record<string, unknown>;
    force?: boolean;
    targets?: RemoteTargetBinding[];
  }): Promise<{ sentCount: number; failedCount: number; broadcasted: boolean }> {
    const cfg = this.store.getConfig();
    if (!opts.force && !cfg.enabled) {
      return { sentCount: 0, failedCount: 0, broadcasted: false };
    }
    if (!opts.force && opts.dedupeKey) {
      const now = Date.now();
      const prev = this.recentKeys.get(opts.dedupeKey) ?? 0;
      if (now - prev < 3000) return { sentCount: 0, failedCount: 0, broadcasted: false };
      this.recentKeys.set(opts.dedupeKey, now);
      if (this.recentKeys.size > 100) {
        const first = this.recentKeys.keys().next().value;
        if (first) this.recentKeys.delete(first);
      }
    }
    try {
      this.onNotify?.({
        kind: opts.kind,
        text: opts.text,
        payload: opts.payload ?? {},
        at: new Date().toISOString(),
        force: Boolean(opts.force),
      });
    } catch {
      // Custom adapter failure must never break delivery.
    }

    const targets = opts.targets ?? cfg.targets;
    const im = this.getDshIm?.();
    let sentCount = 0;
    let failedCount = 0;

    for (const t of targets) {
      const ch = channelLabelOf(t.channel);
      const label = t.label || t.targetId;
      if (!im || typeof im.send !== "function") {
        failedCount += 1;
        this.store.recordDelivery({
          at: new Date().toISOString(),
          kind: opts.kind,
          channel: ch,
          target: label,
          ok: false,
          summary: `${ch}插件未就绪，暂未发出`,
          hint: "请确认已启用 dsh-im 并重新加载。",
        });
        continue;
      }
      try {
        await im.send(t.botId, t.targetId, opts.text, { format: "plain" });
        sentCount += 1;
        this.store.recordDelivery({
          at: new Date().toISOString(),
          kind: opts.kind,
          channel: ch,
          target: label,
          ok: true,
          summary: `已发送到 ${ch}（${label}）`,
        });
      } catch (err) {
        failedCount += 1;
        const friendly = formatFriendlyError(err, t.channel);
        this.store.recordDelivery({
          at: new Date().toISOString(),
          kind: opts.kind,
          channel: ch,
          target: label,
          ok: false,
          summary: friendly.message,
          hint: friendly.hint,
        });
      }
    }

    if (cfg.webhookUrl && typeof this.fetchImpl === "function") {
      try {
        const safeUrl = validateWebhookUrl(cfg.webhookUrl, Boolean(cfg.allowPrivateWebhook));
        const body = JSON.stringify({
          event: opts.kind,
          text: opts.text,
          payload: opts.payload ?? {},
          at: new Date().toISOString(),
        });
        const headers: Record<string, string> = {
          "content-type": "application/json; charset=utf-8",
          "x-workbench-event": opts.kind,
        };
        if (cfg.webhookSecret) {
          headers["x-workbench-signature"] = `sha256=${createHmac("sha256", cfg.webhookSecret).update(body, "utf8").digest("hex")}`;
        }
        const res = await this.fetchImpl(safeUrl, {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(8000) : undefined,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        sentCount += 1;
        this.store.recordDelivery({
          at: new Date().toISOString(),
          kind: opts.kind,
          channel: "Webhook",
          target: cfg.webhookUrl,
          ok: true,
          summary: "已推送到外部 Webhook",
        });
      } catch (err) {
        failedCount += 1;
        this.store.recordDelivery({
          at: new Date().toISOString(),
          kind: opts.kind,
          channel: "Webhook",
          target: cfg.webhookUrl,
          ok: false,
          summary: `Webhook 推送失败（${err instanceof Error ? err.message : String(err)}）`,
          hint: "请检查网址是否正确或服务是否在线。",
        });
      }
    }
    return { sentCount, failedCount, broadcasted: true };
  }
}
