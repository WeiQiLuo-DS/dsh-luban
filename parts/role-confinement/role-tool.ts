/** wb_role：对话式创建/管理可继承特化子角色（校验 → 落盘 JSON → 热注册 → 安全删除）。 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PartEnv, RoleProvider, WorkbenchChassis } from "../../core/contracts.ts";
import { BUILTIN_ROLES, clampRoleLimits, loadRolesFromDir, resolveRole, safeRoleId, saveCustomRole } from "./index.ts";

/** 执行层物理封闭红线：worker / qa 无论怎么写都必须带上这四个禁问工具。 */
const NO_ASK_GUARD = ["ask_user_question", "ask_user", "ask_question", "user_questions"];
const CATEGORY_IDS = ["coordinator", "worker", "qa"] as const;
type Category = (typeof CATEGORY_IDS)[number];

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const list = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === "string") return value.split(/->|→|\r?\n/).map((item) => item.trim()).filter(Boolean);
  return [];
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const uniq = (values: string[]): string[] => [...new Set(values.filter(Boolean))];

/** 自定义角色目录：global → <home>/roles，workspace → <workspace>/.workbench/roles。 */
export function roleDirOf(scope: string, env: Pick<PartEnv, "workspaceDir" | "homeDir">): string {
  return scope === "global" ? join(env.homeDir, "roles") : join(env.workspaceDir, ".workbench", "roles");
}

/** 两个自定义角色目录（全局在前、工作区在后，后者同 id 覆盖前者）。 */
export function customRoleDirs(env: Pick<PartEnv, "workspaceDir" | "homeDir">): string[] {
  return [join(env.homeDir, "roles"), join(env.workspaceDir, ".workbench", "roles")];
}

const isBuiltinId = (id: string): boolean => BUILTIN_ROLES.some((role) => role.id === id);

function buildRole(args: Record<string, unknown>, existing: RoleProvider[]): RoleProvider {
  const full = isRecord(args.role) ? args.role : {};
  const id = text(args.id) || text(full.id);
  if (!id) throw new Error('wb_role save 需要 id（角色主键，例如 "worker.lit"）。');
  if (isBuiltinId(id)) throw new Error(`内置基础角色「${id}」不可覆盖；请换一个新的子角色 id（如 worker.lit）。`);

  const parentId = text(args.extends) || text(full.extends);
  const parent = parentId ? resolveRole(parentId, existing) : undefined;
  if (parentId && parent?.id === id) throw new Error(`角色「${id}」不能继承自身。`);

  const fullRuntime = isRecord(full.runtime) ? full.runtime : {};
  const fullTools = isRecord(full.tools) ? full.tools : {};
  const requested = text(args.category) || text(full.category) || parent?.category || "worker";
  if (!CATEGORY_IDS.includes(requested as Category)) {
    throw new Error(`角色类别必须是 coordinator / worker / qa，收到「${requested}」。`);
  }
  const category = requested as Category;

  const explicitAllow = uniq(list(args.allowTools ?? fullTools.allow));
  const addAllow = uniq(list(args.addAllowTools ?? fullTools.addAllow));
  const allow = explicitAllow.length > 0
    ? uniq([...explicitAllow, ...addAllow])
    : (addAllow.length > 0 && parent?.tools.allow !== undefined ? addAllow : []);
  let deny = uniq(list(args.denyTools ?? fullTools.deny));
  if (addAllow.length > 0 && explicitAllow.length === 0 && parent?.tools.allow === undefined) {
    const addSet = new Set(addAllow);
    deny = deny.filter((d) => !addSet.has(d));
  }
  if (category === "worker" || category === "qa") deny = uniq([...deny, ...NO_ASK_GUARD]);

  const tools: RoleProvider["tools"] = {};
  if (allow.length) tools.allow = allow;
  if (deny.length) tools.deny = deny;
  if (fullTools.pythonRuntime === true) tools.pythonRuntime = true;

  const isolation = text(args.isolation) || text(fullRuntime.isolation) || parent?.runtime.isolation || "none";
  const preset = text(args.preset) || text(fullRuntime.preset);
  const preCheck = list(args.preCheck).length ? list(args.preCheck) : list(fullRuntime.preCheck);
  const runtime: RoleProvider["runtime"] = { isolation };
  if (preset) runtime.preset = preset;
  if (preCheck.length) runtime.preCheck = [...preCheck];

  const name = text(args.name) || text(full.name) || id;
  const role: RoleProvider = {
    id,
    category,
    name,
    icon: text(args.icon) || text(full.icon) || parent?.icon || "🎭",
    color: text(args.color) || text(full.color) || parent?.color || "#7c3aed",
    promptInjection:
      text(args.promptInjection) ||
      text(full.promptInjection) ||
      `你是${name}${parentId ? `（继承自 ${parentId}）` : ""}，只在角色边界内完成专职任务，并通过 wb_sync / wb_submit 如实汇报。`,
    tools,
    runtime,
    rules: list(args.rules).length ? list(args.rules) : list(full.rules),
    qaHint: text(args.qaHint) || text(full.qaHint) || `核验${name}的产出与边界内工具使用。`,
  };
  if (parentId) role.extends = parentId;
  const mounts = list(args.knowledgeMounts).length ? list(args.knowledgeMounts) : list(full.knowledgeMounts);
  if (mounts.length) role.knowledgeMounts = mounts;
  const steps = list(args.workflowSteps).length ? list(args.workflowSteps) : list(full.workflowSteps);
  if (steps.length) role.workflowSteps = steps;
  if (role.extends) {
    resolveRole(role.id, [...existing.filter((item) => item.id !== role.id), role]);
  }
  return role;
}

function serialise(role: RoleProvider): Record<string, unknown> {
  return {
    id: role.id,
    name: role.name,
    category: role.category,
    icon: role.icon,
    color: role.color,
    ...(role.extends ? { extends: role.extends } : {}),
    isolation: role.runtime.isolation,
    tools: role.tools,
    workflowSteps: role.workflowSteps ?? [],
    knowledgeMounts: role.knowledgeMounts ?? [],
    qaHint: role.qaHint,
    builtin: isBuiltinId(role.id),
  };
}

/** 挂载 wb_role：list / save / delete。save 校验继承链后立刻热注册，delete 只许删自定义角色。 */
export function mountRoleTool(chassis: WorkbenchChassis, env: PartEnv): void {
  chassis.registerTool({
    name: "wb_role",
    description:
      "角色工坊：一句话创建或删除可继承特化子角色（继承父类工具边界/隔离方式/知识源，可覆盖固定工作流与职责提示），落盘 JSON 后立即热生效。",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "操作类型：list（角色树）| save（创建/更新子角色）| delete（删除自定义角色）", required: true },
      id: { type: "string", description: "角色主键（save 必填，如 worker.lit；delete 必填）" },
      name: { type: "string", description: "角色显示名（save 可选，默认用 id）" },
      extends: { type: "string", description: "继承的父类角色 id（save 可选，如 worker.dev）" },
      category: { type: "string", description: "角色类别 coordinator | worker | qa（save 可选，默认继承父类）" },
      icon: { type: "string", description: "图标（可选）" },
      color: { type: "string", description: "主题色（可选）" },
      allowTools: { type: "array", description: "工具白名单（可选；设置后仅允许所列工具）", items: { type: "string" } },
      addAllowTools: { type: "array", description: "在继承父类工具集基础上额外追加的允许工具（开放父类保持全量开放，封闭白名单父类追加进白名单）", items: { type: "string" } },
      denyTools: { type: "array", description: "额外禁用工具黑名单（可选）", items: { type: "string" } },
      isolation: { type: "string", description: "隔离模式：git-worktree | shadow-dir | none（可选）" },
      preset: { type: "string", description: "运行时预设名称（可选）" },
      preCheck: { type: "array", description: "交付前检查命令列表（可选）", items: { type: "string" } },
      knowledgeMounts: { type: "array", description: "挂载的知识源 ID 列表（可选）", items: { type: "string" } },
      workflowSteps: { type: "array", description: "固定工作流步骤，或用 -> 分隔的字符串（可选，硬性上限 8 条，超出自动截断）", items: { type: "string" } },
      rules: { type: "array", description: "文本规则（可选，硬性上限 8 条，超出自动截断）", items: { type: "string" } },
      promptInjection: { type: "string", description: "职责提示（可选，硬性上限 8 行，超出自动截断）" },
      qaHint: { type: "string", description: "验收提示（可选）" },
      scope: { type: "string", description: "落盘范围 workspace（默认）| global" },
      role: { type: "object", description: "完整 role 对象（与简写字段等价，可选）" },
    },
    async execute(args) {
      const action = text(args.action) || "list";
      const scope = text(args.scope) === "global" ? "global" : "workspace";

      if (action === "list") {
        return {
          ok: true,
          roles: chassis.getRoles().map(serialise),
          builtin: BUILTIN_ROLES.map((role) => role.id),
          dirs: customRoleDirs(env),
        };
      }

      if (action === "save") {
        const { role, truncated } = clampRoleLimits(buildRole(args, chassis.getRoles()));
        resolveRole(role.id, [...chassis.getRoles().filter((item) => item.id !== role.id), role]);
        const dir = roleDirOf(scope, env);
        const path = saveCustomRole(dir, role);
        chassis.registerRole(role);
        chassis.emit("role.updated", { action: "save", roleId: role.id, scope, path });
        return { ok: true, action: "save", scope, path, role: serialise(role), truncated };
      }

      if (action === "delete") {
        const id = text(args.id);
        if (!id) throw new Error("wb_role delete 需要 id。");
        if (isBuiltinId(id)) throw new Error(`严禁删除内置基础角色「${id}」；只能删除自定义子角色。`);
        const role = chassis.getRoles().find((item) => item.id === id);
        if (!role) throw new Error(`未知角色「${id}」，无法删除。`);
        const fileName = `${safeRoleId(id)}.json`;
        const removed: string[] = [];
        for (const dir of customRoleDirs(env)) {
          const file = join(dir, fileName);
          if (!existsSync(file)) continue;
          rmSync(file, { force: true });
          removed.push(file);
        }
        chassis.unregisterRole?.(id);
        chassis.emit("role.updated", { action: "delete", roleId: id, removed });
        return { ok: true, action: "delete", roleId: id, removed };
      }

      throw new Error(`wb_role 不支持的动作「${action}」；可选：list | save | delete`);
    },
  });
}
