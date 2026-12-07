/**
 * 内置活说明书：按当前真机动态汇总已挂载的工具、角色与面板，生成六张场景折叠卡 + 完整 Markdown。
 * 只读、零副作用；外部客户端与设置面板读的是同一份真值。
 */
import type { WorkbenchChassis } from "../../core/contracts.ts";

export interface LiveManualSection {
  id: string;
  /** 场景标题，与前端折叠卡一一对应。 */
  title: string;
  summary: string;
  steps: string[];
}

export interface LiveManualTargetSummary {
  id: string;
  name: string;
  status: string;
  detected: boolean;
  skillDir: string;
}

export interface LiveManualOptions {
  chassis: WorkbenchChassis;
  workspaceDir: string;
  apiBase?: string;
  targets?: LiveManualTargetSummary[];
}

export interface LiveManual {
  ok: true;
  workspaceDir: string;
  apiBase: string;
  wakePrompt: string;
  sections: LiveManualSection[];
  tools: string[];
  roles: string[];
  panels: string[];
  markdown: string;
  generatedAt: string;
}

export const WAKE_PROMPT = "用 dsh-workbench 接管当前项目并开启后台监听";

const clip = (text: string, max = 80): string => {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
};

const oneLine = (items: string[]): string => (items.length > 0 ? items.join(" | ") : "（无）");

function buildSections(ctx: {
  workspaceDir: string;
  apiBase: string;
  tools: string[];
  roles: string[];
  panels: string[];
  targets: LiveManualTargetSummary[];
}): LiveManualSection[] {
  const linked = ctx.targets.filter((t) => t.status === "linked").map((t) => t.name);
  const detected = ctx.targets.filter((t) => t.detected && t.status !== "linked").map((t) => t.name);
  const toolHint = ctx.tools.slice(0, 6).join("、") || "wb_surface、wb_plan、wb_ticket";

  return [
    {
      id: "quickstart",
      title: "30 秒看懂工作台",
      summary: "右下角胶囊抽屉是总入口：打开面板看真机状态，把一句话丢给主控就开工；不需要翻 README 或找隐藏目录。",
      steps: [
        `点右下角胶囊 →「原型沙盘 / 蓝图与草稿本 / 任务看板 / 实时事件流」；当前已挂载面板：${oneLine(ctx.panels)}`,
        "把要做的事用中文说一句，主控会先给图景、再拆单，而不是直接闷头改代码。",
        `常用工具：${toolHint}（共 ${ctx.tools.length} 个，随时可插拔）。`,
        "所有状态来自磁盘真值：工单、蓝图、验收结论都能在面板里点开看，不靠聊天记录回忆。",
      ],
    },
    {
      id: "blueprint-sandbox",
      title: "大工程：沙盘与活蓝图怎么配合",
      summary: "整体交互终态归「原型沙盘」（像售楼处沙盘一样可点），模块终态与硬边界归「活蓝图」，具体改哪几个文件归工单切片。",
      steps: [
        "先在沙盘里把终态做成可交互原型，人类点着看、当场拍板；未定稿的讨论留在草稿本，不污染蓝图正文。",
        "拍板后 `wb_plan action=commit` 落成三面蓝图节点（form / scenario / capability），它就是防失忆的设计真值。",
        "`wb_ticket action=dispatch nodeId=<章节>` 把章节拆成施工切片；大工程可 `dispatch --hold` 攒齐后 `wb_ticket action=release` 统一开闸。",
        "施工中人类随时插话：`wb_ticket action=intervene` 会同时写进工单正文并 steer 到正在干活的执行代理。",
      ],
    },
    {
      id: "quick-ticket",
      title: "日常一句话快单怎么甩",
      summary: "80% 的修补不需要仪式：一句话就是一张单，零前置、零蓝图，直接派给执行代理。",
      steps: [
        "直接说「把主按钮改成 999px 胶囊圆角」这类单点需求，主控走 `wb_ticket action=quick` 一步落单。",
        `也可以自己动手：\`node scripts/wb.mjs quick <标题> <目标> --workspace ${ctx.workspaceDir}\`。`,
        "交卷前执行代理必须跑通 typecheck 与测试；`wb_submit` 之后黑盒 QA 先测真机可用性，再对照蓝图判是否滑坡降级。",
        "验收结论与教训会沉淀进纯文本知识库，新会话启动时一次性冻结注入。",
      ],
    },
    {
      id: "client-bridge",
      title: "跨端外接怎么一键闭环",
      summary: `在别的 AI 客户端里也能遥控本工作台：只往它的官方 skills/ 目录写一份约 15 行受管门铃，平时休眠不占上下文。已接入：${oneLine(linked)}；已检测待接入：${oneLine(detected)}。`,
      steps: [
        "在「跨端大脑触手」面板点「一键接入」，或调 `wb_bridge action=link targetId=claude-code`；写入受管 SKILL.md + scripts/wb.mjs 副本。",
        `去外部客户端粘贴唤醒口令：「${WAKE_PROMPT}」。`,
        "门铃教会外部代理四步闭环：bind 绑定工作区 → plan 对齐沙盘与活蓝图 → quick/dispatch 派单 → watch 后台挂起接住反馈。",
        "想卸载时点「一键拔除」（`wb_bridge action=unlink`）：先验托管指纹，未被改动就连空目录 0 残留清理；发现你的私货则温柔拦下。",
        `活说明书随时可取：GET ${ctx.apiBase}/manual 或 \`wb_bridge action=manual\`。`,
      ],
    },
    {
      id: "dropin-part",
      title: "怎么丢一个单文件给工作台长出新工具",
      summary: "不用改宿主、不用重新打包：把一个 .mjs（或带 # @wb-part 头的 .py）丢进 .workbench/parts/，工作台自动长出工具与面板。",
      steps: [
        "在工程里新建 `.workbench/parts/<你的零件>.mjs`，`export default` 一个带 id / name / summary / tool 的对象（槽内有 15 行样板）。",
        "重启工作台或触发热收录后，`wb_surface action=catalog` 就能看到新工具；它和内置工具一样受角色边界约束。",
        "装错或不要了：删文件即零残留退场，或在「设置 → 工作台」里停用该零件。",
        "需要接外部模型或外部 Harness 时，走通用 ACP stdio 插槽（external-router）或原生 ctx.llm.registerAdapter，不必造第二宿主。",
      ],
    },
    {
      id: "model-onboarding",
      title: "装机模型引导：让 AI 自动检索本机 ACP 与外部 API Key",
      summary: "不维护会过时的厂商死名单：装好后让当前对话的 AI 按本引导实时检索本机环境，把可用的 ACP 客户端与外部 API Key 渠道汇入下拉选项。",
      steps: [
        `先查现状：GET ${ctx.apiBase}/config 读取 \`availableModelGroups\` 与 \`hostLlmProviders\`，看清 DSH 当前已就绪的渠道与模型下拉清单。`,
        "再做开放式本机探测（铁律：绝不读取、打印或上传密钥明文）：在 PATH 与常见软件目录排查支持 ACP stdio 的本地 CLI（看 `--help` 是否含 `acp` / `--stdio`），同时只盘点外部模型 API Key 环境变量名（如 `*_API_KEY`、`*_TOKEN`）。",
        `把新发现接入下拉选项：经人类同意后，将支持 ACP 的命令行按通用合同写入 \`~/.dsh/workbench-v2/config.json\` 的 \`externalRouters\`（\`{ id, name, binary, extraArgs: ["acp", "--stdio"] }\`，或 POST ${ctx.apiBase}/config），再调 POST ${ctx.apiBase}/models/refresh 刷新；检测到外部 API Key 则引导用户在 DSH 原生模型设置中启用对应渠道。`,
        "最后配角色分工：让用户在「设置 → 工作台 → 角色模型分工」全部用下拉勾选（或写入 `roleModels` 的 `{ provider, model }`），建议强思考模型当主控、便宜快速模型跑开发/科研与黑盒 QA；配置失效时派单会自动回退默认模型。",
      ],
    },
  ];
}

function buildMarkdown(input: {
  workspaceDir: string;
  apiBase: string;
  tools: string[];
  roles: string[];
  panels: string[];
  targets: LiveManualTargetSummary[];
  sections: LiveManualSection[];
  generatedAt: string;
}): string {
  const lines: string[] = [
    "# DSH Workbench v2 · 内置活说明书（Live Kernel Manual）",
    "",
    `> 内核实时生成于 ${input.generatedAt}：工具、角色、面板均来自当前真机，不是手写快照。`,
    "",
    `- 工作区：\`${input.workspaceDir}\``,
    `- 接口：\`${input.apiBase}\`（自动从 runtime-endpoint.json 发现）`,
    `- 唤醒口令：\`${WAKE_PROMPT}\``,
    `- 已挂载角色（${input.roles.length}）：${oneLine(input.roles)}`,
    `- 已挂载工具（${input.tools.length}）：${oneLine(input.tools)}`,
    `- 已挂载面板（${input.panels.length}）：${oneLine(input.panels)}`,
  ];

  if (input.targets.length > 0) {
    lines.push("", "## 跨端外接触手状态");
    for (const target of input.targets) {
      const state = target.status === "linked" ? "已接入" : target.status === "modified" ? "检测到手动修改" : target.detected ? "已检测到目录" : "未检测到目录";
      lines.push(`- ${target.name}：${state} · \`${target.skillDir}\``);
    }
  }

  lines.push("", "## 外部贴身管家三步闭环");
  lines.push(
    `1. \`node scripts/wb.mjs bind --workspace <dir>\`  以 external 主控身份绑定当前工程`,
    `2. \`node scripts/wb.mjs quick <标题> <目标>\` 或 \`node scripts/wb.mjs dispatch <章节id> --hold\`  落盘工单，按需 \`release\` 开闸`,
    `3. \`node scripts/wb.mjs watch --workspace <dir>\`  静默忽略中间信息，仅在里程碑完成 / 异常 / 人类拍板时唤醒`,
  );

  input.sections.forEach((section, index) => {
    lines.push("", `## ${index + 1}. ${section.title}`, "", section.summary, "");
    for (const step of section.steps) lines.push(`- ${step}`);
  });

  lines.push("", "---", "本说明书随零件挂载实时变化；停用零件后对应工具与面板会自动消失。");
  return lines.join("\n") + "\n";
}

/** 汇总当前真机的工具、角色、面板与跨端状态，产出活说明书。 */
export function buildLiveManual(opts: LiveManualOptions): LiveManual {
  const tools = opts.chassis.getTools().map((tool) => tool.name).sort();
  const roles = opts.chassis.getRoles().map((role) => role.id).sort();
  const panels = opts.chassis.getPanels().map((panel) => panel.id).sort();
  const targets = (opts.targets ?? []).map((target) => ({ ...target }));
  const apiBase = (opts.apiBase ?? "").trim() || "http://127.0.0.1:10977/api/workbench-v2";
  const sections = buildSections({
    workspaceDir: opts.workspaceDir,
    apiBase,
    tools,
    roles,
    panels,
    targets,
  });
  const generatedAt = new Date().toISOString();
  const markdown = buildMarkdown({
    workspaceDir: opts.workspaceDir,
    apiBase,
    tools,
    roles,
    panels,
    targets,
    sections,
    generatedAt,
  });

  return {
    ok: true,
    workspaceDir: opts.workspaceDir,
    apiBase,
    wakePrompt: WAKE_PROMPT,
    sections,
    tools,
    roles,
    panels,
    markdown,
    generatedAt,
  };
}

/** 供工具返回的紧凑摘要：不重复整份 Markdown。 */
export function summariseManual(manual: LiveManual): Record<string, unknown> {
  return {
    ok: true,
    workspaceDir: manual.workspaceDir,
    apiBase: manual.apiBase,
    wakePrompt: manual.wakePrompt,
    tools: manual.tools,
    roles: manual.roles,
    panels: manual.panels,
    sections: manual.sections.map((section) => ({
      id: section.id,
      title: section.title,
      summary: clip(section.summary, 120),
      stepCount: section.steps.length,
    })),
    markdown: manual.markdown,
  };
}
