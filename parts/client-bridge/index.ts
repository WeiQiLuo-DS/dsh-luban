/**
 * 跨端大脑触手（client-bridge）：探测本机外部 AI 客户端的官方技能目录，
 * 一键发放/拔除受管 15 行门铃，并提供内核实时生成的活说明书路由。
 */
import type { PartDefinition, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import {
  inspectTarget,
  inspectTargets,
  linkTarget,
  unlinkTarget,
  BRIDGE_WAKE_PROMPT,
  type BridgeTargetOptions,
  type BridgeTargetReport,
} from "./targets.ts";
import { buildLiveManual, summariseManual, WAKE_PROMPT, type LiveManualTargetSummary } from "./manual.ts";

export * from "./targets.ts";
export * from "./manual.ts";

const PANEL_ID = "client-bridge";
const DEFAULT_API_BASE = "http://127.0.0.1:10977/api/workbench-v2";

type HttpResLike = { statusCode?: number; setHeader?: (key: string, value: string) => void; end?: (body?: string) => void };

function sendJson(res: unknown, status: number, body: unknown): void {
  const httpRes = res as HttpResLike;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}

function sendText(res: unknown, status: number, contentType: string, body: string): void {
  const httpRes = res as HttpResLike;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", `${contentType}; charset=utf-8`);
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(body);
}

const toSummary = (report: BridgeTargetReport): LiveManualTargetSummary => ({
  id: report.id,
  name: report.name,
  status: report.status,
  detected: report.detected,
  skillDir: report.skillDir,
});

export const clientBridgePart: PartDefinition = {
  id: "client-bridge",
  name: "跨端大脑触手",
  summary:
    "零耦合外部客户端桥接零件：探测本机 Antigravity / Claude Code / Codex / OpenCode 与工程 .agents 官方技能目录，一键发放或按托管指纹安全拔除约 15 行门铃 SKILL.md（平时休眠 0 上下文），并内置按真机动态生成的活说明书路由。",
  requires: [],
  provides: ["tool:wb_bridge", "panel:client-bridge", "route:/manual"],
  standalone: true,
  mount(chassis: WorkbenchChassis, env: PartEnv): void {
    const config = env.config ?? {};

    const resolveApiBase = (): string => {
      const fromConfig = typeof config.apiBase === "string" ? config.apiBase.trim() : "";
      if (fromConfig) return fromConfig;
      const getApiBase = typeof config.getApiBase === "function" ? (config.getApiBase as () => string | null) : null;
      let fromHost = "";
      try {
        fromHost = (getApiBase?.() ?? "").trim();
      } catch {
        fromHost = "";
      }
      if (fromHost) return fromHost;
      const fromEnv = typeof process.env.DSH_WORKBENCH_API === "string" ? process.env.DSH_WORKBENCH_API.trim() : "";
      return fromEnv || DEFAULT_API_BASE;
    };

    const targetOptions = (extra: Partial<BridgeTargetOptions> = {}): BridgeTargetOptions => ({
      workspaceDir: env.workspaceDir,
      ...(typeof config.userHomeDir === "string" && config.userHomeDir.trim()
        ? { userHomeDir: config.userHomeDir.trim() }
        : {}),
      ...(typeof config.customDir === "string" && config.customDir.trim() ? { customDir: config.customDir.trim() } : {}),
      config,
      ...extra,
    });

    const manualFor = () => {
      const targets = inspectTargets(targetOptions()).map(toSummary);
      return buildLiveManual({
        chassis,
        workspaceDir: env.workspaceDir,
        apiBase: resolveApiBase(),
        targets,
      });
    };

    chassis.registerPanel({
      id: PANEL_ID,
      title: "跨端大脑触手",
      group: "plugin",
      icon: "🔌",
      whenToShow: "一键将工作台接入本机其他 AI 客户端或查阅内置活说明书时",
      defaultSize: { w: 520, h: 480 },
      minSize: { w: 340, h: 280 },
      render: (ctx) => ({ panelId: PANEL_ID, ctx }),
    });

    chassis.contributeState?.("clientBridge", () => ({
      targets: inspectTargets(targetOptions()),
      wakePrompt: BRIDGE_WAKE_PROMPT,
    }));

    chassis.registerRoute?.(
      "/manual",
      ({ req, res, url }) => {
        const method = String((req as { method?: string } | undefined)?.method ?? "GET").toUpperCase();
        if (method !== "GET") {
          (res as HttpResLike).setHeader?.("allow", "GET");
          sendJson(res, 405, { ok: false, error: `活说明书只支持 GET，收到 ${method}` });
          return;
        }
        const manual = manualFor();
        if (url.searchParams.get("format") === "md") {
          sendText(res, 200, "text/markdown", manual.markdown);
          return;
        }
        sendJson(res, 200, manual);
      },
      { kind: "exact" },
    );

    chassis.registerTool({
      name: "wb_bridge",
      description:
        "跨端大脑触手：探测本机外部 AI 客户端（Antigravity / Claude Code / Codex / OpenCode / 当前工程 .agents）的官方技能目录，一键发放或按托管指纹安全拔除约 15 行门铃技能，并读取内置活说明书。",
      roles: ["coordinator"],
      parameters: {
        action: { type: "string", description: "操作类型：status（探测）| link（发放触手）| unlink（拔除触手）| manual（活说明书）", required: true },
        targetId: {
          type: "string",
          description: "目标客户端 id：antigravity | claude-code | codex-cli | opencode | workspace-agents | custom（status 时可只查单个）",
        },
        customDir: { type: "string", description: "自定义技能目录（targetId=custom 时必填；绝对路径或相对工作区路径）" },
        force: { type: "boolean", description: "检测到手工修改/私货时是否强制覆盖或收回（默认 false，绝不误删）" },
      },
      async execute(args) {
        const action = String(args.action ?? "status").trim();
        const targetId = typeof args.targetId === "string" ? args.targetId.trim() : "";
        const customDir = typeof args.customDir === "string" ? args.customDir.trim() : "";
        const force = args.force === true;

        if (action === "status") {
          const options = targetOptions(customDir ? { customDir } : {});
          const targets = targetId ? [inspectTarget(targetId, options)] : inspectTargets(options);
          return { ok: true, action: "status", targets, wakePrompt: BRIDGE_WAKE_PROMPT };
        }

        if (action === "link" || action === "unlink") {
          if (!targetId) throw new Error(`wb_bridge action=${action} 需要 targetId（可用值：antigravity | claude-code | codex-cli | opencode | workspace-agents | custom）`);
          const options = targetOptions({ targetId, ...(customDir ? { customDir } : {}), force });
          const result = action === "link" ? linkTarget({ ...options, targetId }) : unlinkTarget({ ...options, targetId });
          if (result.ok) {
            chassis.emit("bridge.updated", {
              action,
              targetId,
              status: result.status,
              skillDir: result.target.skillDir,
              at: new Date().toISOString(),
            });
          }
          return result;
        }

        if (action === "manual") {
          return summariseManual(manualFor());
        }

        throw new Error(`wb_bridge 不支持的动作 "${action}"；可选：status | link | unlink | manual`);
      },
    });
  },
};

/** 便于宿主与设置面板复用：唤醒口令常量。 */
export const CLIENT_BRIDGE_WAKE_PROMPT = WAKE_PROMPT;
