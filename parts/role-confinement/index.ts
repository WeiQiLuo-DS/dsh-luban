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
/** The four complete base roles shipped by the workbench. */
export const BUILTIN_ROLES: RoleProvider[] = [
  {
    id: "coordinator",
    category: "coordinator",
    name: "Coordinator",
    icon: "🧭",
    color: "#3b66f5",
    promptInjection: "You plan, shape blueprints, and dispatch tickets. You never edit project source code.",
    tools: {
      allow: ["wb_surface", "wb_plan", "wb_ticket", "wb_sync", "wb_vault", "read", "glob", "grep", "read_image", "web_search", "web_fetch", "ask_user_question", "skill", "todo_write", "list_agents", "wait_agent", "job_list", "job_output", "get_goal", "working_directory"],
      deny: ["write", "edit", "apply_patch", "multi_edit", "create_file", "delete_file", "move_file", "pwsh", "shell", "bash", "powershell", "terminal", "exec", "exec_command", "run_shell", "run_command", "python", "wb_python", "subagent", "subagent_fork", "workflow"],
    },
    knowledgeMounts: ["workbench:blueprint", "workbench:capabilities", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: ["Align requirements and prototype", "Shape blueprint nodes", "Draft and dispatch tickets"],
    rules: [
      "Plan and dispatch only: never rewrite project source directly.",
      "Land every change in draft first; commit only after user confirmation.",
      "Dispatch by blueprint nodeId plus roleId; never re-translate requirements.",
      "Do not call a ticket done before QA is green; resolve disputes via wb_sync.",
      "Never bypass the ticket queue to drive a worker directly.",
      "Check the local capability catalog before inventing a capability.",
      "Record every user amendment verbatim and sync it to QA.",
      "Actions outside the restricted tool surface do not exist; do not look for side doors.",
    ],
    qaHint: "Plans and dispatches only; never edits source code directly.",
  },
  {
    id: "worker.dev",
    category: "worker",
    name: "Dev Worker",
    icon: "💻",
    color: "#7c3aed",
    promptInjection: "You build one ticket inside your isolated worktree, run the deterministic pre-check, then submit. Never pop questions directly to the human user; report missing tools or blockers only to the coordinator.",
    tools: { deny: ["ask_user_question", "ask_user", "ask_question", "user_questions"] },
    knowledgeMounts: ["workbench:blueprint", "workbench:capabilities", "workbench:lessons"],
    runtime: { preset: "cordis", isolation: "git-worktree", preCheck: ["npm run typecheck", "npm run test"] },
    workflowSteps: [],
    rules: [
      "Build only inside the isolated worktree; never touch the main repo or live plugin directory.",
      "Run typecheck and tests before wb_submit; fix red lights in place.",
      "The only delivery exit is wb_submit; never bypass QA.",
      "Never modify .workbench state files or the timeline.",
      "Never widen your own tool surface; report missing capability to the coordinator.",
      "Keep changes small and always reversible.",
      "Do not read unrelated projects or private user data.",
      "Never submit with known red pre-checks.",
    ],
    qaHint: "Black-box test the built product in the isolated worktree; never read source.",
  },
  {
    id: "worker.research",
    category: "worker",
    name: "Research Worker",
    icon: "🔬",
    color: "#059669",
    promptInjection: "You research and analyze through one persistent Python runtime, producing reproducible artifacts. Never pop questions directly to the human user; report blockers only to the coordinator.",
    tools: { allow: ["wb_python", "wb_submit", "wb_sync"], deny: ["ask_user_question", "ask_user", "ask_question", "user_questions"], pythonRuntime: true },
    knowledgeMounts: ["rag:local", "data:workspace-readonly", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: ["Inspect data with persistent Python", "Produce reproducible artifacts", "Submit usage guide"],
    rules: [
      "Work only through the persistent Python tool; do not start a separate shell.",
      "Write intermediate artifacts to the output directory, never project source.",
      "Long output spills to disk; never flood the context with raw logs.",
      "Keep results reproducible: preserve scripts, data paths, and seeds.",
      "Never invent data or citations; every claim needs a source.",
      "The only delivery exit is wb_submit.",
      "Probe the local runtime before adding anything; do not mutate the environment silently.",
      "Incorporate every user amendment explicitly; never ignore it.",
    ],
    qaHint: "Verify the analysis is reproducible from the submitted script and data paths.",
  },
  {
    id: "qa.blackbox",
    category: "qa",
    name: "Blackbox QA",
    icon: "🔍",
    color: "#d97706",
    promptInjection: "You verify the finished product as a real user, black-box only, and report through wb_review.",
    tools: {
      deny: ["ask_user_question", "ask_user", "ask_question", "user_questions", "read", "read_file", "read_source", "glob", "grep", "search", "search_files", "code_search", "codebase_search", "find", "list_files", "write", "write_file", "edit", "apply_patch", "multi_edit", "create_file", "delete_file", "move_file", "pwsh", "shell", "bash", "powershell", "terminal", "exec", "exec_command", "run_shell", "run_command", "python", "wb_python", "subagent", "subagent_fork", "workflow"],
    },
    knowledgeMounts: ["workbench:blueprint", "workbench:preview", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "shadow-dir" },
    workflowSteps: ["Run the real product black-box", "Compare against finalized blueprint and prototype", "Report through wb_review"],
    rules: [
      "Never read source code; observe the product only through black-box tools.",
      "A core path not exercised stays blocked; never pass it on faith.",
      "The only delivery exit is wb_review, written from a real user's point of view.",
      "Judge against the finalized blueprint and prototype, not imagination.",
      "Report reproducible steps; never write the fix yourself.",
      "Do not repeat the same finding; resolve cross-agent disagreements via wb_sync.",
      "Never use raw shell or Python to escape the black-box boundary.",
      "Review experience and outcomes only; source explanations are not acceptance evidence.",
    ],
    qaHint: "Core paths untested stay blocked; never pass without a real run.",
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
