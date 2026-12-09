/**
 * Part 16 · remote-commander.
 * Wireless LAN/Hotspot mobile companion gateway, Joint Contract v2,
 * dsh-im 9-channel bridge, wb_remote, and wb_mobile (worker.errand).
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PartDefinition, PartEnv, ToolParamSpec, WorkbenchChassis } from "../../core/contracts.ts";
import { bindChatToSession, discoverImChannels, RemoteDispatcher } from "./delivery.ts";
import { bindMilestoneNotifications } from "./events.ts";
import { FeishuIntakeManager } from "./feishu-intake.ts";
import { formatTestCard } from "./formatter.ts";
import { buildRemoteGuide, seedRemoteAdapterExample } from "./guide.ts";
import { getLanServerStatus, syncLanRemoteServer, unregisterLanRemoteWorkspace } from "./lan-server.ts";
import { MobileCompanionHub } from "./mobile-hub.ts";
import { buildPublicState, executeRemoteCommand, readBoardSnapshot, registerRemoteRoutes, type RouterDeps } from "./router.ts";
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
export * from "./lan-server.ts";
export * from "./mobile-hub.ts";
export * from "./dual-ledger.ts";

const PANEL_ID = "remote-commander";
const PARAMETERS: Record<string, ToolParamSpec> = {
  action: {
    type: "string",
    description:
      "操作类型：guide | seed_adapter | status | discover | configure | test | bind_chat | pause | resume | command | reincarnate | rotate_token",
    required: true,
  },
  enabled: { type: "boolean", description: "开启或关闭手机遥控与无线伴侣网关（configure 时使用）" },
  lanPort: { type: "number", description: "可选：无线伴侣网关端口（0 为系统随机分配，或 1024..65535；configure 时使用）" },
  errandRoleId: { type: "string", description: "可选：外勤直派默认角色 ID（默认 worker.errand；configure 时使用）" },
  targets: { type: "array", description: "推送目标数组 [{ botId, targetId, channel, label, feishuIntake }]（configure 时使用）" },
  notify: { type: "object", description: "四类提醒开关 { questions, qaReviews, alerts, restart }（configure 时使用）" },
  webhookUrl: { type: "string", description: "可选外部 Webhook 网址（configure 时使用）" },
  webhookSecret: { type: "string", description: "可选 Webhook 签名密钥（configure 时使用）" },
  botId: { type: "string", description: "目标机器人 ID（test / bind_chat 时使用）" },
  targetId: { type: "string", description: "目标联系人 ID（test / bind_chat 时使用）" },
  text: { type: "string", description: "远程指令文本，如「进度」「1」「新建：xxx」（command 时使用）" },
  template: { type: "string", description: "教具模板类型 push | bot | all（seed_adapter 时使用）" },
  scope: { type: "string", description: "生成位置 global | workspace（seed_adapter 时使用）" },
  force: { type: "boolean", description: "是否覆盖已有样板文件（seed_adapter 时使用）" },
};

const MOBILE_PARAMETERS: Record<string, ToolParamSpec> = {
  op: {
    type: "string",
    description: "外勤操作：bg_open | bg_snapshot | bg_act_batch | bg_recipe | bg_handoff_human | bg_close",
    required: true,
  },
  packageName: { type: "string", description: "目标 Android 包名（bg_open 时使用）" },
  steps: { type: "array", description: "批量 UI 操作步骤数组（bg_act_batch 时使用）" },
  recipeId: { type: "string", description: "本地经验配方 ID（bg_recipe 时使用）" },
  reason: { type: "string", description: "请求机主接管的原因说明（bg_handoff_human 时使用）" },
  ticketId: { type: "string", description: "关联工单号（可选）" },
  readOnly: { type: "boolean", description: "可选：标记自定义操作为只读，在 payment_blocked 状态下仍允许安全采集" },
  timeoutMs: { type: "number", description: "等待手机回传超时毫秒（默认 25000，上限 45000）" },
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
    "全无线移动伴侣网关与 Joint Contract v2 协同总线（L0-L3 四级分级、双轨防锚定账本、wb_mobile 外勤副屏）+ dsh-im 渠道桥。",
  requires: [],
  provides: [
    "tool:wb_remote",
    "tool:wb_mobile",
    "panel:remote-commander",
    "route:/remote/ping",
    "route:/remote/state",
    "route:/remote/config",
    "route:/remote/discover",
    "route:/remote/test",
    "route:/remote/bind",
    "route:/remote/command",
    "route:/remote/token",
    "route:/remote/mobile/poll",
    "route:/remote/mobile/result",
    "route:/remote/ui",
    "route:/remote/guide",
    "route:/remote/seed-adapter",
    "event:remote.notify",
    "event:mobile.updated",
  ],
  standalone: true,
  mount(chassis: WorkbenchChassis, env: PartEnv): void {
    const config = env.config ?? {};
    const store = new RemoteConfigStore(env.homeDir);
    const feishuIntake = new FeishuIntakeManager();
    const mobileHub = new MobileCompanionHub(chassis);
    const disableLan = config.disableLanServer === true;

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

    const sendToCoordinator = async (sessionId: string, message: string): Promise<{ ok: boolean; error?: string }> => {
      if (sessionId.startsWith("external:")) {
        chassis.timeline.append({ kind: "sync", topic: "remote-wish", actor: "human:remote", to: "@coordinator", summary: message });
        chassis.emit("agent.sync", { to: "@coordinator", topic: "remote-wish", summary: message, at: new Date().toISOString() });
        return { ok: true };
      }
      const rt = (config.sessionRuntime as { send?: (sid: string, msg: string, mode?: string) => Promise<{ accepted?: boolean; reason?: string }> } | undefined)
        ?? [...(chassis.getRuntimes?.() ?? [])].find((d) => typeof d.send === "function");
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

    const spawnCoordinator = typeof config.spawnCoordinator === "function"
      ? (opts?: { reason?: string; wake?: boolean; prompt?: string; title?: string }) =>
          (config.spawnCoordinator as (o?: Record<string, unknown>) => Promise<Record<string, unknown>>)(opts)
      : undefined;

    let routeEntries: Array<{ suffix: string; handler: (ctx: { req: unknown; res: unknown; url: URL }) => Promise<void> | void }> = [];
    const syncLan = () => {
      const effectivePort = typeof config.lanPort === "number"
        ? config.lanPort
        : (store.getConfig().lanPort ?? (Number(process.env.DSH_WORKBENCH_LAN_PORT) || 8952));
      void syncLanRemoteServer({
        entry: {
          workspaceDir: env.workspaceDir,
          enabled: store.getConfig().enabled,
          dispatch: async (suffix, req, res, url) => {
            const matched = routeEntries.find((r) => r.suffix === suffix);
            if (!matched) return false;
            await matched.handler({ req, res, url });
            return true;
          },
        },
        lanPort: effectivePort,
        disableLanServer: disableLan,
      }).catch(() => {});
    };

    const routerDeps: RouterDeps = {
      chassis,
      workspaceDir: env.workspaceDir,
      homeDir: env.homeDir,
      store,
      dispatcher,
      feishuIntake,
      mobileHub,
      getDshIm,
      getCoordinatorSessionId,
      sendToCoordinator,
      spawnCoordinator,
      getApiBase,
      getLanStatus: () => getLanServerStatus(),
      onConfigUpdated: () => syncLan(),
    };

    routeEntries = registerRemoteRoutes(routerDeps);
    syncLan();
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
        return `手机遥控：${s.enabled ? `已开启（:${s.lanPort}）` : "未开启"}｜进行中 ${snap.inProgress} / 待拍板 ${snap.questions.length}`;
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

    chassis.signal.addEventListener("abort", () => {
      feishuIntake.dispose();
      disposeEvents();
      mobileHub.dispose();
      void unregisterLanRemoteWorkspace(env.workspaceDir, disableLan);
    }, { once: true });

    chassis.registerTool({
      name: "wb_remote",
      description:
        "工作台通用远程指挥插座（支持全无线移动伴侣配对、dsh-im、Webhook 与脚本适配器）。",
      roles: ["coordinator"],
      parameters: PARAMETERS,
      execute: async (args, callCtx) => {
        const action = typeof args.action === "string" ? args.action.trim() : "status";
        if (action === "guide") {
          return { ok: true, ...buildRemoteGuide({ getDshIm, getApiBase, homeDir: env.homeDir, workspaceDir: env.workspaceDir }) };
        }
        if (action === "seed_adapter") {
          const template = args.template === "push" || args.template === "bot" ? args.template : "all";
          const targetDir = args.scope === "workspace" ? join(env.workspaceDir, ".workbench", "parts") : join(env.homeDir, "parts");
          return { ok: true, ...seedRemoteAdapterExample({ targetDir, template, force: args.force === true }) };
        }
        if (action === "discover") return { ok: true, ...(await discoverImChannels(getDshIm)) };
        if (action === "configure") {
          const next = store.updateConfig(args);
          syncLan();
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

    chassis.registerTool({
      name: "wb_mobile",
      description: "外勤轻骑（worker.errand）专用手机副屏操纵工具，经无线伴侣网关驱动移动设备离屏副屏执行多步跑腿与比价。",
      roles: ["worker"],
      parameters: MOBILE_PARAMETERS,
      execute: (args, callCtx) => mobileHub.executeTool(args, callCtx),
    });
  },
};
