/**
 * Part 16 · remote-commander.
 * Pure remote command & notification gateway: dsh-im 9-channel bridge, Webhook,
 * mobile web UI, Feishu intake, and wb_remote.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentRuntimeDriver, PartDefinition, PartEnv, ToolParamSpec, WorkbenchChassis } from "../../core/contracts.ts";
import { bindChatToSession, discoverImChannels, RemoteDispatcher } from "./delivery.ts";
import { ensureCompanionMounted, registerLazyMobilePrefix } from "./companion-lazy.ts";
import { bindMilestoneNotifications } from "./events.ts";
import { FeishuIntakeManager } from "./feishu-intake.ts";
import { formatTestCard } from "./formatter.ts";
import { buildRemoteGuide, seedRemoteAdapterExample } from "./guide.ts";
import { RemoteReplyTracker } from "./reply-tracker.ts";
import { buildPublicState, executeRemoteCommand, readBoardSnapshot, registerRemoteRoutes, type RouterDeps } from "./router.ts";
import { registerSelfDescribeRoutes } from "./self-describe.ts";
import { RemoteConfigStore, setWorkspacePaused } from "./store.ts";
import type { DshImLike } from "./types.ts";

export * from "./types.ts";
export * from "./store.ts";
export * from "./formatter.ts";
export * from "./parser.ts";
export * from "./reincarnate.ts";
export * from "./life-session.ts";
export * from "./life-cleanup.ts";
export * from "./failure-classify.ts";
export * from "./reply-tracker.ts";
export * from "./delivery.ts";
export * from "./feishu-intake.ts";
export * from "./events.ts";
export * from "./guide.ts";
export * from "./router.ts";
export * from "./mobile-ui.ts";
export * from "./companion-lazy.ts";
export * from "./self-describe.ts";

const PANEL_ID = "remote-commander";
const PARAMETERS: Record<string, ToolParamSpec> = {
  action: {
    type: "string",
    description:
      "操作类型：guide | seed_adapter | status | discover | configure | test | bind_chat | pause | resume | command | reincarnate | rotate_token",
    required: true,
  },
  enabled: { type: "boolean", description: "开启或关闭手机遥控与远程通知（configure 时使用）" },
  lanPort: { type: "number", description: "可选：无线伴侣网关端口（0 为系统随机分配，或 1024..65535；configure 时使用）" },
  errandRoleId: { type: "string", description: "可选：外勤直派默认角色 ID（默认 worker.errand；configure 时使用）" },
  targets: {
    type: "array",
    description: "推送目标数组 [{ botId, targetId, channel, label, feishuIntake }]（configure 时使用）",
    items: { type: "object", additionalProperties: true },
  },
  notify: { type: "object", description: "四类提醒开关 { questions, qaReviews, alerts, restart }（configure 时使用）" },
  webhookUrl: { type: "string", description: "可选外部 Webhook 网址（configure 时使用）" },
  webhookSecret: { type: "string", description: "可选 Webhook 签名密钥（configure 时使用）" },
  botId: { type: "string", description: "目标机器人 ID（test / bind_chat 时使用）" },
  targetId: { type: "string", description: "目标联系人 ID（test / bind_chat 时使用）" },
  text: { type: "string", description: "远程指令文本，如「进度」「1」「新建：xxx」（command 时使用）" },
  template: { type: "string", description: "教具模板类型 push | bot | companion | all（seed_adapter 时使用）" },
  scope: { type: "string", description: "生成位置 global | workspace（seed_adapter 时使用）" },
  force: { type: "boolean", description: "是否覆盖已有样板文件（seed_adapter 时使用）" },
};

function readBoundSessionFromDisk(workspaceDir: string): string {
  try {
    const raw = JSON.parse(readFileSync(join(workspaceDir, ".workbench", "sessions.json"), "utf8"));
    return typeof raw?.hostSessionId === "string" ? raw.hostSessionId.trim() : "";
  } catch {
    return "";
  }
}

export const remoteCommanderPart: PartDefinition = {
  id: PANEL_ID,
  name: "手机遥控与远程通知",
  summary:
    "通用远程指令与通知总线（Webhook、手机网页、dsh-im 渠道桥、结构化快单直派与单文件适配器热插槽）。",
  requires: [],
  provides: [
    "tool:wb_remote",
    "panel:remote-commander",
    "route:/remote/state",
    "route:/remote/config",
    "route:/remote/discover",
    "route:/remote/test",
    "route:/remote/bind",
    "route:/remote/command",
    "route:/remote/replies",
    "route:/remote/approve",
    "route:/remote/life-session/cleanup",
    "route:/remote/token",
    "route:/remote/ui",
    "route:/remote/guide",
    "route:/remote/seed-adapter",
    "route:/remote/skill.md",
    "route:/remote/mcp",
    "route:/remote/mobile",
    "route:/remote/companion/install",
    "event:remote.notify",
    "event:remote.reply",
    "event:remote.progress",
    "event:remote.approval",
  ],
  standalone: true,
  mount(chassis: WorkbenchChassis, env: PartEnv): void {
    const config = env.config ?? {};
    const store = new RemoteConfigStore(env.homeDir);
    const feishuIntake = new FeishuIntakeManager();
    const pkgRoot = typeof config.pkgRoot === "string" ? config.pkgRoot : undefined;

    const getDshIm = (): DshImLike | null => {
      if (config.dshIm && typeof config.dshIm === "object") return config.dshIm as DshImLike;
      if (typeof config.getDshIm === "function") {
        try { return (config.getDshIm as () => DshImLike | null | undefined)() ?? null; } catch { return null; }
      }
      return null;
    };

    const getApiBase = (): string => {
      if (typeof config.apiBase === "string" && config.apiBase.trim()) return config.apiBase.trim();
      if (typeof config.getApiBase === "function") {
        try {
          const base = (config.getApiBase as () => string | null | undefined)();
          if (typeof base === "string" && base.trim()) return base.trim();
        } catch { /* ignore */ }
      }
      return "/api/workbench-v2";
    };

    const getCoordinatorSessionId = (): string => {
      const disk = readBoundSessionFromDisk(env.workspaceDir);
      if (disk) return disk;
      if (typeof config.getCoordinatorSessionId === "function") {
        try {
          const sid = (config.getCoordinatorSessionId as () => string | null | undefined)();
          if (typeof sid === "string" && sid.trim()) return sid.trim();
        } catch { /* ignore */ }
      }
      return "";
    };

    const getRuntime = (): AgentRuntimeDriver | undefined => {
      const direct = config.sessionRuntime as AgentRuntimeDriver | undefined;
      if (direct && typeof direct.send === "function") return direct;
      return [...(chassis.getRuntimes?.() ?? [])].find((d) => typeof d.send === "function");
    };

    const sendToCoordinator = async (sessionId: string, message: string): Promise<{ ok: boolean; error?: string }> => {
      if (sessionId.startsWith("external:")) {
        chassis.timeline.append({ kind: "sync", topic: "remote-wish", actor: "human:remote", to: "@coordinator", summary: message });
        chassis.emit("agent.sync", { to: "@coordinator", topic: "remote-wish", summary: message, at: new Date().toISOString() });
        return { ok: true };
      }
      const rt = getRuntime();
      if (!rt || typeof rt.send !== "function") return { ok: false, error: "当前环境尚未就绪" };
      try {
        const res = (await rt.send(sessionId, message, "queue")) as { accepted?: boolean; reason?: string; reply?: string } | undefined;
        return res?.accepted === false ? { ok: false, error: res.reason || res.reply || "会话暂忙" } : { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    };

    const dispatcher = new RemoteDispatcher({
      store,
      getDshIm,
      fetchImpl: typeof config.remoteFetch === "function" ? (config.remoteFetch as typeof fetch) : undefined,
      onNotify: (ev) => chassis.emit("remote.notify", { event: "remote.notify", ...ev }),
    });
    const replyTracker = new RemoteReplyTracker();

    const spawnCoordinator = typeof config.spawnCoordinator === "function"
      ? (opts?: { reason?: string; wake?: boolean; prompt?: string; title?: string }) =>
          (config.spawnCoordinator as (o?: Record<string, unknown>) => Promise<Record<string, unknown>>)(opts)
      : undefined;

    const routerDeps: RouterDeps = {
      chassis,
      workspaceDir: env.workspaceDir,
      homeDir: env.homeDir,
      pkgRoot,
      store,
      dispatcher,
      feishuIntake,
      getDshIm,
      getCoordinatorSessionId,
      getRuntime,
      replyTracker,
      sendToCoordinator,
      spawnCoordinator,
      getApiBase,
    };

    registerRemoteRoutes(routerDeps);
    registerLazyMobilePrefix(routerDeps);
    registerSelfDescribeRoutes(routerDeps);
    chassis.contributeState?.("remoteCommander", () => buildPublicState(routerDeps));

    chassis.registerPanel({
      id: PANEL_ID,
      title: "手机遥控",
      group: "plugin",
      icon: "📱",
      whenToShow: "想通过无线移动伴侣、微信/QQ/飞书或手机网页远程看进度、拍板与外勤跑腿时",
      defaultSize: { w: 455, h: 520 },
      render: () => {
        const s = buildPublicState(routerDeps);
        const snap = readBoardSnapshot(chassis, env.workspaceDir);
        return `手机遥控：${s.enabled ? "已开启" : "未开启"}｜进行中 ${snap.inProgress} / 待拍板 ${snap.questions.length}`;
      },
    });

    const syncFeishu = () =>
      feishuIntake.sync({
        enabled: store.getConfig().enabled,
        targets: store.getConfig().targets,
        allowedSenders: store.getConfig().feishuAllowedSenders,
        getDshIm,
        signal: chassis.signal,
        onCommand: async (text, senderId, idKey) =>
          (await executeRemoteCommand({ channel: "feishu", senderId, text, idempotencyKey: idKey }, routerDeps)).reply,
      });

    void syncFeishu();
    const disposeEvents = bindMilestoneNotifications({ chassis, workspaceDir: env.workspaceDir, store, dispatcher });
    const offProgress = chassis.on("remote.progress", (ev) => {
      if (!ev || typeof ev !== "object") return;
      const rec = ev as Record<string, unknown>;
      const reqId = typeof rec.requestId === "string" ? rec.requestId.trim() : "";
      if (!reqId) return;
      replyTracker.updateProgress(reqId, {
        ...(typeof rec.stepText === "string" ? { progressText: rec.stepText } : {}),
        ...(typeof rec.backgroundAppActive === "boolean" ? { backgroundAppActive: rec.backgroundAppActive } : {}),
        ...(typeof rec.appName === "string" ? { appName: rec.appName } : {}),
      });
    });

    chassis.signal.addEventListener("abort", () => {
      offProgress();
      feishuIntake.dispose();
      disposeEvents();
    }, { once: true });

    chassis.registerTool({
      name: "wb_remote",
      description:
        "工作台通用远程指挥插座（支持 dsh-im、Webhook、手机网页与单文件生态适配器，如 companion 移动伴侣）。",
      roles: ["coordinator"],
      parameters: PARAMETERS,
      execute: async (args, callCtx) => {
        const action = typeof args.action === "string" ? args.action.trim() : "status";
        if (action === "guide") {
          const getMobileSlice = () => chassis.getStateContributions?.()?.mobileCompanion?.() as Record<string, unknown> | undefined;
          return { ok: true, ...buildRemoteGuide({ getDshIm, getApiBase, homeDir: env.homeDir, workspaceDir: env.workspaceDir, getMobileSlice }) };
        }
        if (action === "seed_adapter") {
          const t = args.template;
          const template = t === "push" || t === "bot" || t === "companion" ? t : "all";
          const targetDir = args.scope === "workspace" ? join(env.workspaceDir, ".workbench", "parts") : join(env.homeDir, "parts");
          if (template === "companion") {
            return await ensureCompanionMounted(routerDeps, { force: true, targetDir });
          }
          return { ok: true, ...seedRemoteAdapterExample({ targetDir, template, force: args.force === true, pkgRoot }) };
        }
        if (action === "discover") return { ok: true, ...(await discoverImChannels(getDshIm)) };
        if (action === "configure") {
          const next = store.updateConfig(args);
          await syncFeishu();
          chassis.emit("remote.updated", { at: next.updatedAt });
          return { ok: true, state: buildPublicState(routerDeps) };
        }
        if (action === "test") {
          const cfg = store.getConfig();
          const botId = typeof args.botId === "string" ? args.botId.trim() : "";
          const targetId = typeof args.targetId === "string" ? args.targetId.trim() : "";
          const targets = botId && targetId ? [{ botId, targetId }] : cfg.targets;
          if (targets.length === 0 && !cfg.webhookUrl) {
            return { ok: false, message: "还没选择推送给哪个聊天，请先点 discover 查看可用目标或用 configure 选中一个。" };
          }
          const res = await dispatcher.notify({ kind: "test", text: formatTestCard(basename(env.workspaceDir)), force: true, targets });
          return { ok: res.sentCount > 0 && res.failedCount === 0, ...res, state: buildPublicState(routerDeps) };
        }
        if (action === "bind_chat") {
          const botId = typeof args.botId === "string" ? args.botId.trim() : "";
          const targetId = typeof args.targetId === "string" ? args.targetId.trim() : "";
          if (!botId || !targetId) return { ok: false, message: "请传入 botId 和 targetId。" };
          return bindChatToSession(getDshIm, botId, targetId, getCoordinatorSessionId());
        }
        if (action === "pause") {
          setWorkspacePaused(env.workspaceDir, true, "tool:wb_remote");
          chassis.emit("remote.updated", { paused: true, at: new Date().toISOString() });
          return { ok: true, paused: true, state: buildPublicState(routerDeps) };
        }
        if (action === "resume") {
          setWorkspacePaused(env.workspaceDir, false);
          chassis.emit("remote.updated", { paused: false, at: new Date().toISOString() });
          return { ok: true, paused: false, state: buildPublicState(routerDeps) };
        }
        if (action === "command") {
          return executeRemoteCommand({ channel: "tool", senderId: callCtx.actor || "local", text: typeof args.text === "string" ? args.text : "帮助" }, routerDeps);
        }
        if (action === "reincarnate") {
          const text = typeof args.text === "string" && args.text.trim() ? `主控转生：${args.text.trim()}` : "主控转生";
          return executeRemoteCommand({ channel: "tool", senderId: callCtx.actor || "human", text }, routerDeps);
        }
        if (action === "rotate_token") {
          const token = store.rotateToken();
          chassis.emit("remote.updated", { at: new Date().toISOString() });
          return { ok: true, token, state: buildPublicState(routerDeps) };
        }
        return {
          ok: true, state: buildPublicState(routerDeps),
          board: readBoardSnapshot(chassis, env.workspaceDir), hasWorkbench: existsSync(join(env.workspaceDir, ".workbench")),
        };
      },
    });
  },
};
