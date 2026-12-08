/**
 * Part 16 · remote-commander.
 *
 * Novice-first mobile & IM remote control gateway + dsh-im 9-channel bridge.
 * Exposes standard /api/workbench-v2/remote/* routes, noise-filtered milestone
 * notifications, plain Chinese + bare-digit quick commands, and `wb_remote`.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PartDefinition, PartEnv, ToolParamSpec, WorkbenchChassis } from "../../core/contracts.ts";
import { bindChatToSession, discoverImChannels, RemoteDispatcher } from "./delivery.ts";
import { bindMilestoneNotifications } from "./events.ts";
import { FeishuIntakeManager } from "./feishu-intake.ts";
import { formatTestCard } from "./formatter.ts";
import { buildRemoteGuide, seedRemoteAdapterExample } from "./guide.ts";
import {
  buildPublicState,
  executeRemoteCommand,
  readBoardSnapshot,
  registerRemoteRoutes,
  type RouterDeps,
} from "./router.ts";
import { RemoteConfigStore, setWorkspacePaused } from "./store.ts";
import type { DshImLike } from "./types.ts";

export * from "./types.ts";
export * from "./store.ts";
export * from "./formatter.ts";
export * from "./parser.ts";
export * from "./reincarnate.ts";
export * from "./delivery.ts";
export * from "./feishu-intake.ts";
export * from "./events.ts";
export * from "./guide.ts";
export * from "./router.ts";
export * from "./mobile-ui.ts";

const PANEL_ID = "remote-commander";
const PARAMETERS: Record<string, ToolParamSpec> = {
  action: {
    type: "string",
    description:
      "操作类型：guide（优先调用：读取本机探测与小白引导剧本）| seed_adapter（生成单文件教具样板到全局槽）| status（查配置与状态）| discover（查可选 dsh-im 机器人）| configure（开启/暂停或勾选目标/Webhook）| test（发测试消息）| bind_chat（绑定聊天到主控）| pause | resume | command | reincarnate（主控转生换新会话）| rotate_token",
    required: true,
  },
  enabled: { type: "boolean", description: "开启或关闭手机消息提醒（configure 时使用）" },
  targets: { type: "array", description: "推送目标数组 [{ botId, targetId, channel, label, feishuIntake }]（configure 时使用）" },
  notify: { type: "object", description: "四类提醒开关 { questions, qaReviews, alerts, restart }（configure 时使用）" },
  webhookUrl: { type: "string", description: "可选外部 Webhook 网址（configure 时使用）" },
  webhookSecret: { type: "string", description: "可选 Webhook 签名密钥（configure 时使用）" },
  botId: { type: "string", description: "目标机器人 ID（test / bind_chat 时使用）" },
  targetId: { type: "string", description: "目标联系人 ID（test / bind_chat 时使用）" },
  text: { type: "string", description: "远程指令文本，如「进度」「1」「新建：xxx」（command 时使用）" },
  template: { type: "string", description: "教具模板类型 push | bot | all（seed_adapter 时使用）" },
  scope: { type: "string", description: "生成位置 global（默认，全局跨项目槽）| workspace（seed_adapter 时使用）" },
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
    "零配置对接本机 dsh-im 微信/QQ/飞书九渠道与标准 /remote/* 远程接口，提供 4 类防刷屏关键节点通知、纯中文+数字快捷拍板、轻量手机遥控页与小白友好配置面板。",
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
    "route:/remote/token",
    "route:/remote/ui",
    "route:/remote/guide",
    "route:/remote/seed-adapter",
    "event:remote.notify",
  ],
  standalone: true,
  mount(chassis: WorkbenchChassis, env: PartEnv): void {
    const config = env.config ?? {};
    const store = new RemoteConfigStore(env.homeDir);
    const feishuIntake = new FeishuIntakeManager();

    const getDshIm = (): DshImLike | null => {
      if (config.dshIm && typeof config.dshIm === "object") return config.dshIm as DshImLike;
      if (typeof config.getDshIm === "function") {
        try {
          return ((config.getDshIm as () => DshImLike | null | undefined)() ?? null);
        } catch {
          return null;
        }
      }
      return null;
    };

    const getApiBase = (): string => {
      if (typeof config.apiBase === "string" && config.apiBase.trim()) return config.apiBase.trim();
      if (typeof config.getApiBase === "function") {
        try {
          const base = (config.getApiBase as () => string | null | undefined)();
          if (typeof base === "string" && base.trim()) return base.trim();
        } catch {
          // Ignore host base lookup failure.
        }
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
        } catch {
          // Ignore lookup error.
        }
      }
      return "";
    };

    const sendToCoordinator = async (sessionId: string, message: string): Promise<{ ok: boolean; error?: string }> => {
      if (sessionId.startsWith("external:")) {
        chassis.timeline.append({
          kind: "sync",
          topic: "remote-wish",
          actor: "human:remote",
          to: "@coordinator",
          summary: message,
        });
        chassis.emit("agent.sync", { to: "@coordinator", topic: "remote-wish", summary: message, at: new Date().toISOString() });
        return { ok: true };
      }
      const rt = config.sessionRuntime as { send?: (sid: string, msg: string, mode?: string) => Promise<{ accepted?: boolean; reason?: string }> } | undefined;
      if (!rt || typeof rt.send !== "function") {
        return { ok: false, error: "当前环境尚未就绪" };
      }
      try {
        const res = await rt.send(sessionId, message, "queue");
        return res?.accepted === false ? { ok: false, error: res.reason || "会话暂忙" } : { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    };

    const dispatcher = new RemoteDispatcher({
      store,
      getDshIm,
      fetchImpl: typeof config.remoteFetch === "function" ? (config.remoteFetch as typeof fetch) : undefined,
      onNotify: (ev) => {
        chassis.emit("remote.notify", { event: "remote.notify", ...ev });
      },
    });

    const spawnCoordinator = typeof config.spawnCoordinator === "function"
      ? (opts?: { reason?: string; wake?: boolean; prompt?: string; title?: string }) =>
          (config.spawnCoordinator as (o?: Record<string, unknown>) => Promise<Record<string, unknown>>)(opts)
      : undefined;

    const routerDeps: RouterDeps = {
      chassis,
      workspaceDir: env.workspaceDir,
      homeDir: env.homeDir,
      store,
      dispatcher,
      feishuIntake,
      getDshIm,
      getCoordinatorSessionId,
      sendToCoordinator,
      spawnCoordinator,
      getApiBase,
    };

    registerRemoteRoutes(routerDeps);
    chassis.contributeState?.("remoteCommander", () => buildPublicState(routerDeps));

    chassis.registerPanel({
      id: PANEL_ID,
      title: "手机遥控",
      group: "plugin",
      icon: "📱",
      whenToShow: "想通过微信/QQ/飞书或手机网页远程看进度、拍板问题、接收完成通知时",
      defaultSize: { w: 455, h: 520 },
      render: () => {
        const s = buildPublicState(routerDeps);
        const snap = readBoardSnapshot(chassis, env.workspaceDir);
        return `手机遥控：${s.enabled ? `已开启（${s.targets.length} 个目标）` : "未开启"}｜进行中 ${snap.inProgress} / 待拍板 ${snap.questions.length}`;
      },
    });

    const syncFeishu = () =>
      feishuIntake.sync({
        enabled: store.getConfig().enabled,
        targets: store.getConfig().targets,
        getDshIm,
        signal: chassis.signal,
        onCommand: async (text, senderId, idKey) =>
          (await executeRemoteCommand({ channel: "feishu", senderId, text, idempotencyKey: idKey }, routerDeps)).reply,
      });

    void syncFeishu();

    const disposeEvents = bindMilestoneNotifications({
      chassis,
      workspaceDir: env.workspaceDir,
      store,
      dispatcher,
    });

    chassis.signal.addEventListener(
      "abort",
      () => {
        feishuIntake.dispose();
        disposeEvents();
      },
      { once: true },
    );

    chassis.registerTool({
      name: "wb_remote",
      description:
        "工作台通用远程指挥插座（不绑定特定软件）：用户想用任何工具远程看进度/收提醒时，请先调 guide 获取本机探测与小白 2 问引导剧本，再按需配 Webhook、可选 dsh-im 示范教具，或调 seed_adapter 往全局槽生成单文件适配器。",
      roles: ["coordinator"],
      parameters: PARAMETERS,
      execute: async (args, callCtx) => {
        const action = typeof args.action === "string" ? args.action.trim() : "status";
        if (action === "guide") {
          return {
            ok: true,
            ...buildRemoteGuide({ getDshIm, getApiBase, homeDir: env.homeDir, workspaceDir: env.workspaceDir }),
          };
        }
        if (action === "seed_adapter") {
          const template = args.template === "push" || args.template === "bot" ? args.template : "all";
          const targetDir = args.scope === "workspace"
            ? join(env.workspaceDir, ".workbench", "parts")
            : join(env.homeDir, "parts");
          return { ok: true, ...seedRemoteAdapterExample({ targetDir, template, force: args.force === true }) };
        }
        if (action === "discover") {
          return { ok: true, ...(await discoverImChannels(getDshIm)) };
        }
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
          const res = await dispatcher.notify({
            kind: "test",
            text: formatTestCard(basename(env.workspaceDir)),
            force: true,
            targets,
          });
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
          const text = typeof args.text === "string" ? args.text : "帮助";
          return executeRemoteCommand(
            { channel: "tool", senderId: callCtx.actor || "local", text },
            routerDeps,
          );
        }
        if (action === "reincarnate") {
          const text = typeof args.text === "string" && args.text.trim() ? `主控转生：${args.text.trim()}` : "主控转生";
          return executeRemoteCommand(
            { channel: "tool", senderId: callCtx.actor || "human", text },
            routerDeps,
          );
        }
        if (action === "rotate_token") {
          const token = store.rotateToken();
          chassis.emit("remote.updated", { at: new Date().toISOString() });
          return { ok: true, token, state: buildPublicState(routerDeps) };
        }
        return {
          ok: true,
          state: buildPublicState(routerDeps),
          board: readBoardSnapshot(chassis, env.workspaceDir),
          hasWorkbench: existsSync(join(env.workspaceDir, ".workbench")),
        };
      },
    });
  },
};
