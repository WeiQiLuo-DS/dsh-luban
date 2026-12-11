/** Self-describing live guide, local environment probe, and single-file teaching adapter seeder. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DshImLike } from "./types.ts";

export interface RemoteEnvironmentProbe {
  imAvailable: boolean;
  apiBase: string;
  lanAddresses: Array<{ address: string; family: string; tailscaleOrCgnat: boolean }>;
  detectedTunnels: string[];
  globalPartsDir: string;
  workspacePartsDir: string;
}

const PUSH_TEMPLATE = `/**
 * 单向手机推送教具（示例）：收到工作台过滤后的关键里程碑，转发到 Bark / Server酱 / ntfy / 钉钉飞书群机器人。
 * 用法：把本文件改名为 remote-push.mjs（去掉开头的 _example-）放到全局零件目录即可零编译生效。
 */
export default {
  id: "custom-remote-push",
  name: "自定义单向手机推送",
  summary: "把工作台关键提醒（拍板/完成/告警/重启）转发到任意第三方推送工具。",
  mount(chassis) {
    // 填你自己的推送链接（比如 Bark / ntfy / 钉钉群机器人 Webhook）
    const PUSH_URL = process.env.MY_REMOTE_PUSH_URL || "";

    const off = chassis.on("remote.notify", async (ev) => {
      if (!PUSH_URL || !ev || !ev.text) return;
      try {
        await fetch(PUSH_URL, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ title: "外骨骼工作台提醒", body: ev.text, text: ev.text, kind: ev.kind }),
        });
      } catch {
        // 推送失败不影响工作台主流程
      }
    });
    chassis.signal.addEventListener("abort", off, { once: true });
  },
};
`;

const BOT_TEMPLATE = `/**
 * 双向手机遥控教具（示例）：收消息调用 wb_remote(command)，发通知监听 remote.notify。
 * 用法：把本文件改名为 remote-bot.mjs（去掉开头的 _example-），AI 替你填好对应平台的收发逻辑即可。
 */
export default {
  id: "custom-remote-bot",
  name: "自定义双向手机遥控器",
  summary: "将任意聊天工具或网页端连接到工作台一进一出标准插座。",
  mount(chassis, env) {
    async function runInbound(text, senderId = "phone") {
      const tool = chassis.getTools().find((t) => t.name === "wb_remote");
      if (!tool) return "工作台尚未就绪";
      const res = await tool.execute(
        { action: "command", text, senderId },
        { actor: senderId, role: "coordinator", workspaceDir: env.workspaceDir },
      );
      return (res && res.reply) || "已完成";
    }

    const off = chassis.on("remote.notify", async (ev) => {
      if (!ev || !ev.text) return;
      // 在这里把 ev.text 发往你的手机机器人；收到手机回复后调用 await runInbound(userText)
      void runInbound;
    });
    chassis.signal.addEventListener("abort", off, { once: true });
  },
};
`;

function isTailscaleCgnat(ip: string): boolean {
  const m = /^100\.(\d+)\./.exec(ip);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}

function scanPathBinaries(names: string[]): string[] {
  const rawPath = process.env.PATH || "";
  const dirs = rawPath.split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd"] : [""];
  const found: string[] = [];
  for (const name of names) {
    const hit = dirs.some((d) => exts.some((ext) => existsSync(join(d, `${name}${ext}`))));
    if (hit) found.push(name);
  }
  return found;
}

export function probeLocalEnvironment(opts: {
  getDshIm: () => DshImLike | null | undefined;
  getApiBase: () => string;
  homeDir: string;
  workspaceDir: string;
}): RemoteEnvironmentProbe {
  const im = opts.getDshIm?.();
  const imAvailable = Boolean(im && (typeof im.send === "function" || typeof im.listBots === "function"));
  const apiBase = (opts.getApiBase() || "/api/workbench-v2").replace(/\/+$/, "");

  const lanAddresses: RemoteEnvironmentProbe["lanAddresses"] = [];
  try {
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const info of entries ?? []) {
        if (!info || info.internal || info.family !== "IPv4") continue;
        if (info.address.startsWith("127.") || info.address.startsWith("169.254.")) continue;
        lanAddresses.push({
          address: info.address,
          family: "IPv4",
          tailscaleOrCgnat: isTailscaleCgnat(info.address),
        });
      }
    }
  } catch {
    // Ignore interface enumeration failures in restricted sandboxes.
  }

  return {
    imAvailable,
    apiBase,
    lanAddresses,
    detectedTunnels: scanPathBinaries(["tailscale", "cloudflared", "ngrok"]),
    globalPartsDir: join(opts.homeDir, "parts"),
    workspacePartsDir: join(opts.workspaceDir, ".workbench", "parts"),
  };
}

export function buildRemoteGuide(opts: {
  getDshIm: () => DshImLike | null | undefined;
  getApiBase: () => string;
  homeDir: string;
  workspaceDir: string;
  getMobileSlice?: () => Record<string, unknown> | undefined;
}) {
  const env = probeLocalEnvironment(opts);
  const mobileSlice = (() => {
    try { return opts.getMobileSlice?.(); } catch { return undefined; }
  })();
  const mobileDevice = mobileSlice?.mobileDevice && typeof mobileSlice.mobileDevice === "object"
    ? (mobileSlice.mobileDevice as Record<string, unknown>)
    : undefined;
  const companionManifest = mobileDevice?.manifest && typeof mobileDevice.manifest === "object"
    ? (mobileDevice.manifest as Record<string, unknown>)
    : undefined;
  const companionSummary = mobileSlice?.companionSummary ?? (mobileSlice
    ? {
        lanListening: Boolean(mobileSlice.lanListening),
        ...(typeof mobileSlice.lanPort === "number" ? { lanPort: mobileSlice.lanPort } : {}),
        ...(typeof mobileSlice.lanFallbackFrom === "number" ? { lanFallbackFrom: mobileSlice.lanFallbackFrom } : {}),
        online: Boolean(mobileDevice?.online),
        ...(typeof mobileDevice?.deviceId === "string" ? { deviceId: mobileDevice.deviceId } : {}),
      }
    : undefined);

  const agentInterviewScript = [
    "你正在帮一位零代码基础的新手配置工作台手机遥控，请严格按下面 4 步对话：",
    "第 1 步｜用大白话问最多 2 个问题：① 平时手机最顺手用什么？（无线移动伴侣客户端 / 微信 / QQ / 飞书 / Telegram / 钉钉群 / Bark / 快捷指令 / 浏览器）② 只要「做完提醒我」，还是要「随时发话遥控或让手机副屏跑外勤」？",
    "第 2 步｜根据本机探测结果挑选最省事的一条路：要连无线移动伴侣客户端直接调 wb_remote({ action: 'seed_adapter', template: 'companion', scope: 'global' }) 一键装入伴侣零件（访问 /remote/mobile/* 也会自动懒挂载）；单向提醒优先配 Webhook（已放开局域网/私网地址）或单文件教具；跨公网优先 Tailscale。",
    `第 3 步｜全程由你代劳落地：把个人通用适配器或 mobile-companion.mjs 放进全局槽 ${env.globalPartsDir}（跨项目自动生效、不污染当前工程代码），不要让小白手动改 JSON。`,
    "第 4 步｜收尾闭环：调用 wb_remote(test) 发一条测试通知，或让用户在手机端探测 /remote/ping 或回一句「进度」亲眼看到结果。",
  ];

  const socketContract = {
    inbound: {
      http: `POST ${env.apiBase}/remote/command`,
      skill: `GET ${env.apiBase}/remote/skill.md（支持 ?token= / Bearer / 回环免密，输出动态工具清单与伴侣 manifest）`,
      mcp: `POST ${env.apiBase}/remote/mcp（Streamable HTTP JSON-RPC 2.0，支持 ?role=<roleId> 按 builtin 动态放行）`,
      state: `GET ${env.apiBase}/remote/state?sinceSeq=<n>（含 lanMobileUiUrl、companionSummary、manifest 与增量 seq 事件）`,
      discover: `POST ${env.apiBase}/remote/mobile/discover（首次访问 /remote/mobile/* 自动懒挂载；支持 UDP :8954、mDNS _dsh-exoskeleton._tcp.local.、Tailscale、子网广播与 ADB）`,
      artifact: `POST ${env.apiBase}/remote/mobile/artifact（支持手机实拍/截图落盘、wb_mobile registerPreview 自动透传 includeScreenshot 入 /preview）`,
      auth: "本机回环请求直接放行（无需额外 X-Workbench-* 自定义头，有浏览器 Origin 时校验同源）；跨设备带 `Authorization: Bearer <token>` 或 `?token=`（/remote/skill.md & /remote/mcp）",
      body: { channel: "string", senderId: "string", text: "进度 | 1 | 新建：xxx | 急单：xxx（豁免峰谷） | 草稿：xxx（落蓝图草稿本） | 暂停 | 继续 | 重启 | 主控转生", idempotencyKey: "optional string" },
      inProcess: "wb_remote({ action: 'command', text })",
    },
    outbound: {
      inProcessEvent: "chassis.on('remote.notify', ({ kind, text, payload, at }) => ...)",
      sse: `GET ${env.apiBase}/events (event: remote.notify)`,
      webhook: "POST <webhookUrl>（支持公网及局域网/私网地址；Header: X-Workbench-Event，可选 X-Workbench-Signature sha256）",
      note: "remote.notify 已完成 4 类降噪筛选、3 秒去重、返工≥2次阈值过滤与人话排版，外部适配器直接转发 ev.text 即可。",
    },
    sandboxAndVault: {
      preview: `GET ${env.apiBase}/preview（真同源沙盘：无 CSP sandbox/脚本注入，支持 ES Modules、localStorage 与 .mp4 206 Range 流式拖动）`,
      vault: "wb_vault(action='write', ttlHours=24, scope='transient') 写入短期项目便签，不污染冻结 USER.md",
      dialogue: `POST/GET ${env.apiBase}/dialogue | POST ${env.apiBase}/sessions/recycle | wb_sync(@T-xxxx/@qa/@coordinator)`,
    },
  };

  const scenarios = [
    {
      id: "mobile-companion",
      title: "1. 无线移动伴侣一键接入（多工作区共享 :8952 + :8953 免防火墙直连 + /remote/mcp）",
      fitFor: "想让电脑和手机副屏双向闭环（@coordinator/@worker/@qa 动态放行 wb_mobile、实拍 includeScreenshot 直达沙盘、免 QA 直结）的用户。",
      steps: [
        "在「📱 手机遥控」点「📋 复制 AI 接入引导卡」获取 /remote/skill.md 与 /remote/mcp，或点「🧩 一键装入无线移动伴侣扩展零件」（访问 /remote/mobile/* 也会自动零点击懒挂载）",
        "免改内核热挂载多工作区共享 :8952 多租户网关（遇 EADDRINUSE 自动顺延 8955..8962->0 并报 lanFallbackFrom）、UDP :8954、mDNS _dsh-exoskeleton._tcp.local.、:8953 反向引擎、wb_mobile 与 worker.errand",
        "点「🔍 扫描局域网手机」走统一 /remote/mobile/discover（found/phoneHost/pairError/devices），自动串联 UDP、mDNS、Tailscale 100.64.0.0/10、ADB 回环（127.0.0.1:18953）与 DHCP 换 IP 自愈",
      ],
    },
    {
      id: "builtin-dsh-im",
      title: "2. 内置示范教具（dsh-im 九渠道）",
      fitFor: "已经装了 @xmanrui/dsh-im（微信 / QQ / 飞书等）的用户，开箱勾选即用。",
      steps: ["在工作台「📱 手机遥控」勾选联系人", "点「发测试消息」确认收到", "需要双向回复时点「连到当前对话」"],
    },
    {
      id: "one-way-push",
      title: "3. 单向通知（Bark / Server酱 / ntfy / 局域网或钉钉企微群 Webhook）",
      fitFor: "只想做完、卡住时手机震一下提醒的用户（支持本机与局域网私网 Webhook）。",
      steps: ["有现成 Webhook 直接填网址或让 AI 调用 wb_remote(configure)", "格式特殊就用 seed_adapter 生成单文件推送模板放到全局零件目录"],
    },
    {
      id: "ios-shortcuts",
      title: "4. iPhone 快捷指令 / Siri 语音遥控",
      fitFor: "苹果手机用户想喊一句 Siri 查进度或新建任务。",
      steps: ["配合 Tailscale/局域网地址指向 POST /remote/command", "带 Bearer 密钥和 text 字段，AI 可直接把返回值念出来"],
    },
    {
      id: "mobile-web",
      title: "5. 免装任何软件的手机网页教具",
      fitFor: "同一个 Wi-Fi 或开启了 Tailscale，手机浏览器直接点开使用。",
      steps: [`访问 ${env.apiBase}/remote/ui（/remote/state 提供真实局域网 lanMobileUiUrl）`, "点击「📱 手机扫码」用零依赖纯 ES5 SVG 二维码（37-a-qr-svg.js）扫码即开，首次粘贴访问密钥即可"],
    },
    {
      id: "custom-dropin",
      title: "6. 任意第三方软件（AI 热插拔单文件适配器）",
      fitFor: "Telegram Bot、Discord、邮件、Home Assistant 音箱或其他小众工具。",
      steps: [`由 AI 调用 wb_remote(seed_adapter) 放入 ${env.globalPartsDir}`, "按平台收发格式补齐 10~20 行代码并去掉 _example- 前缀立即热生效"],
    },
  ];

  const companionLines = companionSummary || companionManifest
    ? [
        "",
        "## 当前已挂载无线移动伴侣状态",
        ...(companionSummary ? [`- 伴侣摘要：\`${JSON.stringify(companionSummary)}\``] : []),
        ...(companionManifest ? [`- 伴侣能力清单：\`${JSON.stringify(companionManifest)}\``] : []),
      ]
    : [];

  const markdown = [
    "# DSH 外骨骼工作台 · 手机遥控活接入指南（Agent 引导版）",
    "",
    `- 本机接口地址：\`${env.apiBase}\``,
    `- dsh-im 示范教具可用：${env.imAvailable ? "是" : "否（完全不影响使用其他方式）"}`,
    `- 个人全局零件目录（推荐放适配器 / mobile-companion.mjs）：\`${env.globalPartsDir}\``,
    `- 局域网 / Tailscale 地址：${env.lanAddresses.map((x) => x.address).join(", ") || "未检测到外网网卡"}`,
    `- 自描述接入协议：\`GET ${env.apiBase}/remote/skill.md\` ｜ Streamable HTTP MCP：\`POST ${env.apiBase}/remote/mcp\``,
    ...companionLines,
    "",
    "## AI 引导小白对话剧本",
    ...agentInterviewScript.map((s) => `- ${s}`),
    "",
    "## 六条常见接入路子",
    ...scenarios.flatMap((s) => [`### ${s.title}`, `- 适合谁：${s.fitFor}`, ...s.steps.map((st) => `  - ${st}`)]),
    "",
  ].join("\n");

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: env,
    ...(companionSummary ? { companionSummary } : {}),
    ...(companionManifest ? { mobileDevice: { manifest: companionManifest } } : {}),
    agentInterviewScript,
    socketContract,
    scenarios,
    markdown,
  };
}

function resolveCompanionTemplatePath(pkgRoot?: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(typeof pkgRoot === "string" && pkgRoot.trim() ? [join(pkgRoot.trim(), "examples", "parts", "mobile-companion.mjs")] : []),
    resolve(here, "..", "..", "examples", "parts", "mobile-companion.mjs"),
    resolve(here, "..", "examples", "parts", "mobile-companion.mjs"),
    resolve(here, "..", "..", "..", "examples", "parts", "mobile-companion.mjs"),
    join(process.cwd(), "examples", "parts", "mobile-companion.mjs"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("未找到官方无线伴侣零件模板 examples/parts/mobile-companion.mjs");
}

export function seedRemoteAdapterExample(opts: {
  targetDir: string;
  template?: "push" | "bot" | "companion" | "all";
  force?: boolean;
  pkgRoot?: string;
}): { written: string[]; skipped: string[]; targetDir: string; nextStep: string } {
  const mode = opts.template ?? "all";
  const force = opts.force === true;
  mkdirSync(opts.targetDir, { recursive: true });
  const files: Array<{ name: string; content: string }> = [];
  if (mode === "companion") {
    files.push({
      name: "mobile-companion.mjs",
      content: readFileSync(resolveCompanionTemplatePath(opts.pkgRoot), "utf8"),
    });
  } else {
    if (mode === "push" || mode === "all") files.push({ name: "_example-remote-push.mjs", content: PUSH_TEMPLATE });
    if (mode === "bot" || mode === "all") files.push({ name: "_example-remote-bot.mjs", content: BOT_TEMPLATE });
  }

  const written: string[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    const dest = join(opts.targetDir, f.name);
    if (existsSync(dest) && !force) {
      skipped.push(dest);
      continue;
    }
    writeFileSync(dest, f.content, "utf8");
    written.push(dest);
  }
  return {
    written,
    skipped,
    targetDir: opts.targetDir,
    nextStep: mode === "companion"
      ? "已将无线移动伴侣生态零件 mobile-companion.mjs 写入零件目录，dropin-parts 将自动热挂载 worker.errand、wb_mobile 与 :8952 局域网网关（端口占用自动顺延 8955..8962->0），并开启 UDP :8954 与 mDNS 自动发现。"
      : "默认以 _example- 开头处于休眠教学状态；填好你自己的推送或机器人逻辑并去掉 _example- 前缀，工作台就会自动热加载。",
  };
}
