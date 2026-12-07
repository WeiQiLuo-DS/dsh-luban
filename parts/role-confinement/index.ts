/** role-confinement: inheritable role tree plus physical DSH tool-space confinement. */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PartDefinition, PartEnv, RoleProvider, WorkbenchChassis } from "../../core/contracts.ts";
import { customRoleDirs, mountRoleTool } from "./role-tool.ts";
const MAX_RULES = 8;
const MAX_PROMPT_LINES = 8;
const MAX_WORKFLOW_STEPS = 8;
/** 上下文经济学硬预算：任何角色的文本面（提示行 / 规则条数 / 固定步骤）都不超过 8。 */
export const ROLE_TEXT_LIMITS = { promptLines: MAX_PROMPT_LINES, rules: MAX_RULES, workflowSteps: MAX_WORKFLOW_STEPS } as const;
export interface RoleLimitResult { role: RoleProvider; truncated: boolean }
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
/**
 * Enforce the blueprint 3.3 text budget: prompt lines, rules and fixed workflow
 * steps are each hard-capped at eight. Returns a copy plus whether anything was cut.
 */
export function clampRoleLimits(role: RoleProvider): RoleLimitResult {
  let truncated = false;
  const promptLines = role.promptInjection.split(/\r?\n/);
  let promptInjection = role.promptInjection;
  if (promptLines.length > MAX_PROMPT_LINES) {
    promptInjection = promptLines.slice(0, MAX_PROMPT_LINES).join("\n").trim();
    truncated = true;
  }
  let rules = role.rules;
  if (rules.length > MAX_RULES) {
    rules = rules.slice(0, MAX_RULES);
    truncated = true;
  }
  const result: RoleProvider = { ...role, promptInjection, rules: [...rules] };
  if (role.workflowSteps !== undefined) {
    result.workflowSteps = role.workflowSteps.slice(0, MAX_WORKFLOW_STEPS);
    if (role.workflowSteps.length > MAX_WORKFLOW_STEPS) truncated = true;
  }
  return { role: result, truncated };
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
    rules: uniq([...(parent?.rules ?? []), ...child.rules]),
    qaHint: child.qaHint,
  };
  if (child.extends) result.extends = child.extends;
  const mounts = mergeList(parent?.knowledgeMounts, child.knowledgeMounts);
  if (mounts.length) result.knowledgeMounts = mounts;
  const steps = child.workflowSteps ?? parent?.workflowSteps;
  if (steps !== undefined) result.workflowSteps = [...steps];
  return clampRoleLimits(result).role;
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
      "你负责需求对齐、沙盘演示、人话蓝图维护与派单调度。清晰小事用 wb_ticket(action=\"quick\") 一步直派；复杂工程用 wb_plan 按总纲与分节维护蓝图后，按模块拆出施工切片调 wb_ticket(action=\"dispatch\")；关联续跑时传入 reuseFrom。",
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
      "沙盘对齐整体终态（小事直接 quick）",
      "蓝图按分节记录各部分人话终态、总纲红线与批注",
      "在任务看板按蓝图拆出施工切片并调度执行（按需 reuseFrom）",
    ],
    rules: [
      "蓝图只写人话终态与设计约束，具体文件与做法拆进工单切片（title + task）。",
      "小活一步 quick，大活先按分节整理蓝图再并行 dispatch；后续关联续跑传 reuseFrom。",
      "黑盒 QA 验收通过前不宣称完工，需要人类拍板的歧义调 wb_ticket(defer)。",
      "先查本地能力目录与知识库，如实同步用户补充约束。",
      "拆单前先读 wb_plan(overview) 对照总纲红线做减法自检：能复用现有底座绝不另造新零件，绝不硬编码易过时的外部名单。",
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
      "你在隔离的 git worktree 中独立完成单个工单，提交 wb_submit 前先跑完 preCheck（typecheck 与测试）并确保通过；遇阻塞请通过 wb_sync 上报主控。",
    tools: { deny: ["ask_user_question", "ask_user", "ask_question", "user_questions"] },
    knowledgeMounts: ["workbench:blueprint", "workbench:capabilities", "workbench:lessons"],
    runtime: { preset: "cordis", isolation: "git-worktree", preCheck: ["npm run typecheck", "npm run test"] },
    workflowSteps: [],
    rules: [
      "只在分配的隔离 worktree 内聚焦完成本单实现，保持改动内聚可回滚。",
      "调 wb_submit 交卷前先在隔离工作区跑通 preCheck（typecheck 与测试），附清晰使用说明。",
      "遇环境或依赖阻塞时通过 wb_sync 上报主控。",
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
      "你通过常驻 Python 运行时（wb_python）进行数据分析与科研计算，产出可复现的结果与使用说明，完成后调 wb_submit 交卷；遇阻塞通过 wb_sync 上报主控。",
    tools: {
      allow: ["wb_python", "wb_submit", "wb_sync", "wb_vault", "read", "read_file", "read_image"],
      deny: ["ask_user_question", "ask_user", "ask_question", "user_questions"],
      pythonRuntime: true,
    },
    knowledgeMounts: ["rag:local", "data:workspace-readonly", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: ["使用常驻 Python 探查数据", "生成可复现分析产物", "提交使用说明与结果"],
    rules: [
      "优先用常驻 wb_python 计算与画图，结果写入指定输出目录并确保可复现。",
      "先探测本地环境再下结论，如实附真实来源与数据路径后调 wb_submit 交卷。",
      "遇数据缺失或环境阻塞通过 wb_sync 上报主控。",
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
      "你是常驻黑盒 QA，站在真实用户视角在隔离环境实测交付成果，完成后通过 wb_review 提交真机可用性结论、用户视角体验与对照活蓝图的滑坡/缺口核查报告。",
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
      "对照活蓝图（总纲红线、对应分节与批注）核查是否滑坡及尚缺拼图",
      "用 wb_vault 沉淀跨工单教训并通过 wb_review 交卷",
    ],
    rules: [
      "以真实运行体验与用户体感为准；核心路径未实测或靠替身环境一律不得判 pass。",
      "先测产物能否正常使用，再对照 .workbench/blueprint.json 总纲与对应分节核查滑坡和缺口（blueprintCheck）。",
      "给出可复现现象，跨工单教训写进 wb_review(lesson) 或 wb_vault。",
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
export function safeRoleId(id: string): string {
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
      return clampRoleLimits(parsed).role;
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
  provides: ["role:builtin", "role:custom", "role:confinement", "tool:confinement", "tool:wb_role"],
  standalone: true,
  mount(chassis: WorkbenchChassis, env: PartEnv) {
    for (const role of BUILTIN_ROLES) chassis.registerRole(role);
    for (const rolesDir of customRoleDirs(env)) {
      try {
        for (const role of loadRolesFromDir(rolesDir)) chassis.registerRole(role);
      } catch (error) {
        chassis.emit?.("role-confinement:custom-load-error", {
          dir: rolesDir,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    mountRoleTool(chassis, env);
  },
};
