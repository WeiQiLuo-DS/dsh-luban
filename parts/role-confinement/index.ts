/** role-confinement: inheritable role tree plus physical DSH tool-space confinement. */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PartDefinition, PartEnv, RoleProvider, WorkbenchChassis } from "../../core/contracts.ts";
const MAX_RULES = 8;
const CATEGORIES = ["coordinator", "worker", "qa"] as const;
type Category = (typeof CATEGORIES)[number];
type ToolRestriction = { deny?: string[]; allow?: string[] };
type AgentLike = { ctx?: { tools?: { view?: (scope: unknown) => { restrictableNames?: Iterable<string> } | undefined; restrict?: (filter: ToolRestriction) => unknown } } };
export interface ConfinementResult { applied: boolean; denied: string[]; skipped: string[]; disposable?: unknown }
function uniq(values: Iterable<string>): string[] {
  return [...new Set([...values].map((value) => value.trim()).filter(Boolean))];
}
function mergeList(parent?: readonly string[], child?: readonly string[]): string[] {
  return uniq([...(parent ?? []), ...(child ?? [])]);
}
function mergeRoles(parent: RoleProvider | undefined, child: RoleProvider): RoleProvider {
  const tools: RoleProvider["tools"] = {};
  const allow = mergeList(parent?.tools.allow, child.tools.allow);
  const deny = mergeList(parent?.tools.deny, child.tools.deny);
  if (allow.length) tools.allow = allow;
  if (deny.length) tools.deny = deny;
  const pythonRuntime = child.tools.pythonRuntime ?? parent?.tools.pythonRuntime;
  if (pythonRuntime !== undefined) tools.pythonRuntime = pythonRuntime;
  const runtime = { isolation: child.runtime.isolation } as RoleProvider["runtime"];
  const preset = child.runtime.preset ?? parent?.runtime.preset;
  const preCheck = child.runtime.preCheck ?? parent?.runtime.preCheck;
  const model = child.runtime.model ?? parent?.runtime.model;
  const driver = child.runtime.driver ?? parent?.runtime.driver;
  if (preset !== undefined) runtime.preset = preset;
  if (preCheck !== undefined) runtime.preCheck = [...preCheck];
  if (model !== undefined) runtime.model = { ...model };
  if (driver !== undefined) runtime.driver = driver;
  const result: RoleProvider = {
    id: child.id,
    category: child.category,
    name: child.name,
    icon: child.icon,
    color: child.color,
    promptInjection: child.promptInjection,
    tools,
    runtime,
    rules: uniq([...(parent?.rules ?? []), ...child.rules]).slice(0, MAX_RULES),
    qaHint: child.qaHint,
  };
  if (child.extends) result.extends = child.extends;
  const mounts = mergeList(parent?.knowledgeMounts, child.knowledgeMounts);
  if (mounts.length) result.knowledgeMounts = mounts;
  const steps = child.workflowSteps ?? parent?.workflowSteps;
  if (steps !== undefined) result.workflowSteps = [...steps];
  return result;
}
function resolve(roleId: string, allRoles: RoleProvider[], trail: string[]): RoleProvider {
  const role = allRoles.find((candidate) => candidate.id === roleId);
  if (!role) throw new Error(trail.length ? `Role "${trail[trail.length - 1]}" extends missing parent "${roleId}"` : `Unknown role "${roleId}"`);
  if (trail.includes(roleId)) throw new Error(`Circular role inheritance: ${[...trail, roleId].join(" -> ")}`);
  const next = [...trail, roleId];
  const parent = role.extends ? resolve(role.extends, allRoles, next) : undefined;
  return mergeRoles(parent, role);
}
/** Resolve a role id through its extends chain (parents first, child overrides scalars). */
export function resolveRole(roleId: string, allRoles: RoleProvider[]): RoleProvider {
  return resolve(roleId, allRoles, []);
}
/** 四位一体内置基础角色（主控 / 开发执行 / 研究执行 / 黑盒 QA）。 */
export const BUILTIN_ROLES: RoleProvider[] = [
  {
    id: "coordinator",
    category: "coordinator",
    name: "主控编排",
    icon: "🧭",
    color: "#3b66f5",
    promptInjection:
      "你负责需求对齐、蓝图定型与任务派单，物理禁止直接修改项目源码。清晰明确的小任务可直接用 wb_ticket(action=\"quick\") 一步直派；多模块工程先走 wb_plan(draft -> commit) 定型蓝图，再并行调用 wb_ticket(action=\"dispatch\") 派发；若后续任务需沿用已有执行代理上下文，请传入 reuseFrom。",
    tools: {
      allow: [
        "wb_surface",
        "wb_plan",
        "wb_ticket",
        "wb_sync",
        "wb_vault",
        "read",
        "read_file",
        "glob",
        "grep",
        "read_image",
        "web_search",
        "web_fetch",
        "ask_user_question",
        "skill",
        "todo_write",
        "working_directory",
      ],
    },
    knowledgeMounts: ["workbench:blueprint", "workbench:capabilities", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: [
      "对齐需求与原型（小事可用 quick 一步直派）",
      "复杂工程通过 wb_plan(draft -> commit) 定型蓝图",
      "并行 wb_ticket(dispatch) 派单并按需传 reuseFrom",
    ],
    rules: [
      "只做思考、蓝图与派单：严禁直接修改项目源码。",
      "清晰小任务用 wb_ticket(action=\"quick\") 一步直派；多模块任务先 wb_plan(draft -> commit) 再并行 dispatch。",
      "需要在同一热上下文继续追加关联功能时，派单传入 reuseFrom（工单号或 \"last\"）。",
      "按蓝图 nodeId 与 roleId 派单，不二次转译用户原意。",
      "黑盒 QA 通过前不得宣称完工；跨代理分歧通过 wb_sync 协调。",
      "严禁绕过工单队列直接操控执行代理。",
      "新增能力前先检索本地能力目录与知识库，避免重复造轮子。",
      "如实同步用户补充约束给执行层与 QA，不擅自删减需求。",
    ],
    qaHint: "仅做规划与派单，不直接改源码。",
  },
  {
    id: "worker.dev",
    category: "worker",
    name: "开发执行",
    icon: "💻",
    color: "#7c3aed",
    promptInjection:
      "你在隔离的 git worktree 中独立完成单个工单，提交 wb_submit 前必须先运行 preCheck（typecheck 与测试）并确保全绿。严禁向人类弹窗提问，遇到缺工具或阻塞请通过 wb_sync 上报主控。",
    tools: { deny: ["ask_user_question", "ask_user", "ask_question", "user_questions"] },
    knowledgeMounts: ["workbench:blueprint", "workbench:capabilities", "workbench:lessons"],
    runtime: { preset: "cordis", isolation: "git-worktree", preCheck: ["npm run typecheck", "npm run test"] },
    workflowSteps: [],
    rules: [
      "仅在隔离的 worktree 目录内施工，严禁越界修改主仓或宿主插件目录。",
      "调用 wb_submit 前务必跑完 preCheck（typecheck 与测试），红灯必须在原地修绿。",
      "wb_submit 是唯一交卷出口，严禁绕过黑盒 QA。",
      "禁止擅自篡改 .workbench 状态文件或时间线。",
      "禁止私自扩权，缺少工具或权限时向主控上报。",
      "保持改动聚焦、内聚、可回滚。",
      "禁止读取无关工程或用户隐私数据。",
      "严禁带着已知失败的 preCheck 交卷。",
    ],
    qaHint: "在隔离工作区黑盒实测交付产物，禁止读源码。",
  },
  {
    id: "worker.research",
    category: "worker",
    name: "研究分析",
    icon: "🔬",
    color: "#059669",
    promptInjection:
      "你通过常驻 Python 运行时（wb_python）进行数据分析与科研计算，产出可复现的结果文件。严禁向人类弹窗提问，遇到阻塞只向主控汇报。",
    tools: {
      allow: ["wb_python", "wb_submit", "wb_sync", "wb_vault", "read", "read_file", "read_image"],
      deny: ["ask_user_question", "ask_user", "ask_question", "user_questions"],
      pythonRuntime: true,
    },
    knowledgeMounts: ["rag:local", "data:workspace-readonly", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: ["使用常驻 Python 探查数据", "生成可复现分析产物", "提交使用说明与结果"],
    rules: [
      "优先通过常驻 wb_python 完成计算与绘图，不另起杂散终端。",
      "中间产物写入指定输出目录，不污染业务源码。",
      "超长日志会自动落盘，勿向上下文灌入大段原始输出。",
      "保留脚本、数据路径与随机种子，确保结果严格可复现。",
      "严禁编造数据或引用，每项结论均须有真实来源。",
      "wb_submit 是唯一交付出口。",
      "先探测本地环境再决定依赖，禁止静默篡改全局环境。",
      "严格落实用户补充要求，不得遗漏。",
    ],
    qaHint: "核验提交脚本、数据路径与分析结果的可复现性。",
  },
  {
    id: "qa.blackbox",
    category: "qa",
    name: "黑盒验收",
    icon: "🔍",
    color: "#d97706",
    promptInjection:
      "你是常驻黑盒 QA，站在真实用户视角在隔离运行环境中实测交付成果，严禁读取业务源码目录，最终通过 wb_review 提交包含真机可用性结论、用户视角体验与蓝图滑坡核查的完整报告。",
    tools: {
      allow: [
        "wb_review",
        "wb_vault",
        "wb_sync",
        "wb_python",
        "bash",
        "pwsh",
        "powershell",
        "shell",
        "run_command",
        "read",
        "read_file",
        "read_image",
      ],
    },
    knowledgeMounts: ["workbench:blueprint", "workbench:preview", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: [
      "在真实隔离环境黑盒实测交付产物",
      "对照定稿蓝图核查是否滑坡降级及尚缺拼图",
      "用 wb_vault 沉淀跨工单教训并通过 wb_review 交卷",
    ],
    rules: [
      "严禁读取业务源码目录（仅可查看 tickets/、preview/、blueprint.json 与临时测试环境）。",
      "核心路径未实际跑通一律不得判 pass，须在 missingBlocks 中写明阻塞项。",
      "wb_review 是唯一验收出口，必须同时交付真实体验结论与蓝图核查（blueprintCheck）。",
      "严格对照定稿蓝图与确认原型核查是否存在滑坡降级及上下游缺口。",
      "给出可复现操作步骤与现象，严禁自己动手改代码修 bug。",
      "跨工单可复用经验教训通过 wb_vault 写入知识库，分歧通过 wb_sync 同步主控。",
      "不得借助终端或脚本读取业务源码来绕过黑盒边界。",
      "只以真实运行效果与用户体感为准，不采信源码级自证。",
    ],
    qaHint: "核心路径未实测一律判阻断，严禁不跑真机直接放行。",
  },
];
function assertStringArray(value: unknown, field: string): void {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) throw new TypeError(`${field} must be an array of non-empty strings`);
}
function assertRole(value: unknown): asserts value is RoleProvider {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Role must be a JSON object");
  const role = value as Record<string, unknown>;
  if (typeof role.id !== "string" || !role.id.trim()) throw new TypeError("Role.id must be a non-empty string");
  if (typeof role.category !== "string" || !CATEGORIES.includes(role.category as Category)) throw new TypeError("Role.category must be coordinator, worker, or qa");
  for (const field of ["name", "icon", "color", "promptInjection", "qaHint"] as const) {
    if (typeof role[field] !== "string" || !(role[field] as string).trim()) throw new TypeError(`Role.${field} must be a non-empty string`);
  }
  if (role.extends !== undefined && (typeof role.extends !== "string" || !role.extends.trim())) throw new TypeError("Role.extends must be a non-empty string when present");
  if (!role.tools || typeof role.tools !== "object" || Array.isArray(role.tools)) throw new TypeError("Role.tools must be an object");
  const tools = role.tools as Record<string, unknown>;
  for (const field of ["allow", "deny"] as const) if (tools[field] !== undefined) assertStringArray(tools[field], `Role.tools.${field}`);
  if (tools.pythonRuntime !== undefined && typeof tools.pythonRuntime !== "boolean") throw new TypeError("Role.tools.pythonRuntime must be a boolean");
  if (!role.runtime || typeof role.runtime !== "object" || Array.isArray(role.runtime)) throw new TypeError("Role.runtime must be an object");
  const runtime = role.runtime as Record<string, unknown>;
  if (typeof runtime.isolation !== "string" || !runtime.isolation.trim()) throw new TypeError("Role.runtime.isolation must be a non-empty string");
  if (runtime.preset !== undefined && typeof runtime.preset !== "string") throw new TypeError("Role.runtime.preset must be a string");
  if (runtime.preCheck !== undefined) assertStringArray(runtime.preCheck, "Role.runtime.preCheck");
  assertStringArray(role.rules, "Role.rules");
  for (const field of ["knowledgeMounts", "workflowSteps"] as const) if (role[field] !== undefined) assertStringArray(role[field], `Role.${field}`);
}
function safeRoleId(id: string): string {
  const safe = id.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  if (!safe || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) throw new Error(`Role id "${id}" cannot be written to a safe file name`);
  return safe;
}
/** Atomically persist one validated custom role as <rolesDir>/<safeId>.json. */
export function saveCustomRole(rolesDir: string, role: RoleProvider): string {
  assertRole(role);
  const safeId = safeRoleId(role.id);
  mkdirSync(rolesDir, { recursive: true });
  const target = join(rolesDir, `${safeId}.json`);
  const temp = join(rolesDir, `.${safeId}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(role, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    renameSync(temp, target);
  } catch (error) { rmSync(temp, { force: true }); throw error; }
  return target;
}
/** Load every validated *.json role from a directory (missing directory means no customs). */
export function loadRolesFromDir(rolesDir: string): RoleProvider[] {
  if (!existsSync(rolesDir) || !statSync(rolesDir).isDirectory()) return [];
  const files = readdirSync(rolesDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json")).map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
  return files.map((name) => {
    const path = join(rolesDir, name);
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
      assertRole(parsed);
      return parsed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid role file "${path}": ${message}`, { cause: error });
    }
  });
}

/**
 * Intersect a role's desired deny set with the host's actual restrictable names.
 * DSH throws on unknown names, so only known names may reach tools.restrict().
 */
export function applyRoleConfinement(agentLike: AgentLike, role: RoleProvider): ConfinementResult {
  const tools = agentLike.ctx?.tools;
  const requestedDeny = uniq(role.tools.deny ?? []);
  const viewed = tools?.view?.(agentLike.ctx);
  const restrictable = viewed?.restrictableNames ? uniq(viewed.restrictableNames) : [];
  if (restrictable.length === 0) return { applied: false, denied: [], skipped: requestedDeny };
  const known = new Set(restrictable);
  const skipped = requestedDeny.filter((name) => !known.has(name));
  const allow = role.tools.allow === undefined ? undefined : new Set(uniq(role.tools.allow));
  const deny = new Set(requestedDeny);
  const finalDeny = restrictable.filter((name) => deny.has(name) || (allow !== undefined && !allow.has(name)));
  if (finalDeny.length === 0) return { applied: false, denied: [], skipped };
  if (!tools?.restrict) return { applied: false, denied: [], skipped: uniq([...skipped, ...finalDeny]) };
  const disposable = tools.restrict({ deny: finalDeny });
  const result: ConfinementResult = { applied: true, denied: finalDeny, skipped };
  if (disposable !== undefined) result.disposable = disposable;
  return result;
}

/** Single self-describing part: inheritable roles registered into the chassis. */
export const roleConfinementPart: PartDefinition = {
  id: "role-confinement",
  name: "角色边界与工具封闭",
  summary: "可继承角色体系，通过 DSH 原生 tools.restrict 物理隔离主控/执行/QA 权限，并禁止执行层直接弹窗打扰人类。",
  requires: [],
  provides: ["role:builtin", "role:custom", "role:confinement", "tool:confinement"],
  standalone: true,
  mount(chassis: WorkbenchChassis, env: PartEnv) {
    for (const role of BUILTIN_ROLES) chassis.registerRole(role);
    try {
      for (const role of loadRolesFromDir(join(env.homeDir, "roles"))) chassis.registerRole(role);
    } catch (error) {
      chassis.emit?.("role-confinement:custom-load-error", { message: error instanceof Error ? error.message : String(error) });
    }
  },
};
