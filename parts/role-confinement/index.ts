/** role-confinement: inheritable role tree plus physical DSH tool-space confinement. */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PartDefinition, PartEnv, RoleProvider, RoleToolGrant, WorkbenchChassis } from "../../core/contracts.ts";
import { BUILTIN_ROLES } from "./builtin-roles.ts";
import { customRoleDirs, mountRoleTool } from "./role-tool.ts";

export { BUILTIN_ROLES };
const MAX_RULES = 8;
const MAX_PROMPT_LINES = 8;
const MAX_WORKFLOW_STEPS = 8;
/** 上下文经济学硬预算：任何角色的文本面（提示行 / 规则条数 / 固定步骤）都不超过 8。 */
export const ROLE_TEXT_LIMITS = { promptLines: MAX_PROMPT_LINES, rules: MAX_RULES, workflowSteps: MAX_WORKFLOW_STEPS } as const;
export interface RoleLimitResult { role: RoleProvider; truncated: boolean }
const CATEGORIES = ["coordinator", "worker", "qa"] as const;
type Category = (typeof CATEGORIES)[number];
type ToolRestriction = { deny?: string[]; allow?: string[] };
type RoleWithBuiltin = RoleProvider & { builtin?: boolean };
export type RegisteredToolLike = { name: string; roles?: readonly string[] };
type AgentLike = { session?: unknown; ctx?: { tools?: { view?: (scope: unknown) => { restrictableNames?: Iterable<string> } | undefined; restrict?: (filter: ToolRestriction) => unknown } } };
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
  const result: RoleWithBuiltin = {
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
  const childBuiltin = (child as RoleWithBuiltin).builtin;
  if (childBuiltin !== undefined) result.builtin = childBuiltin;
  if (child.extends) result.extends = child.extends;
  const skipQa = child.skipQa ?? parent?.skipQa;
  if (skipQa !== undefined) result.skipQa = skipQa;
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
/** Built-in + custom roles live in ./builtin-roles.ts and custom role directories. */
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
  if (role.skipQa !== undefined && typeof role.skipQa !== "boolean") throw new TypeError("Role.skipQa must be a boolean");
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

function loadValidRolesFromDir(rolesDir: string, onError: (path: string, message: string) => void): RoleProvider[] {
  if (!existsSync(rolesDir) || !statSync(rolesDir).isDirectory()) return [];
  const files = readdirSync(rolesDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json")).map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
  const out: RoleProvider[] = [];
  for (const name of files) {
    const path = join(rolesDir, name);
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
      assertRole(parsed);
      out.push(clampRoleLimits(parsed).role);
    } catch (error) {
      onError(path, error instanceof Error ? error.message : String(error));
    }
  }
  return out;
}

function readRestrictable(tools: NonNullable<AgentLike["ctx"]>["tools"], scope: unknown): string[] {
  if (!tools?.view || scope === undefined) return [];
  try {
    const viewed = tools.view(scope);
    return viewed?.restrictableNames ? uniq(viewed.restrictableNames) : [];
  } catch {
    return [];
  }
}

/** Collect non-denied registered tools whose roles match the role's id or category. */
export function matchingRegisteredTools(
  role: Pick<RoleProvider, "id" | "category" | "tools">,
  registeredTools?: Iterable<RegisteredToolLike>,
): string[] {
  if (!registeredTools) return [];
  const deny = new Set(uniq(role.tools.deny ?? []));
  const out: string[] = [];
  for (const tool of registeredTools) {
    const name = typeof tool?.name === "string" ? tool.name.trim() : "";
    if (!name || deny.has(name) || !Array.isArray(tool.roles)) continue;
    if (tool.roles.includes(role.id) || tool.roles.includes(role.category)) out.push(name);
  }
  return uniq(out);
}

function matchesGrantPattern(toolName: string, pattern: string): boolean {
  const pat = pattern.trim();
  return Boolean(pat) && (pat === toolName || (pat.endsWith("*") && pat.length > 1 && toolName.startsWith(pat.slice(0, -1))));
}

/** Collect non-denied tool names allowed by active RoleToolGrants (exact or trailing `*` prefix). */
export function matchingRoleToolGrants(
  role: Pick<RoleProvider, "id" | "category" | "tools">,
  grants?: Iterable<RoleToolGrant>,
  candidateNames?: Iterable<string>,
): string[] {
  if (!grants) return [];
  const deny = new Set(uniq(role.tools.deny ?? []));
  const candidates = candidateNames ? uniq(candidateNames) : undefined;
  const out: string[] = [];
  for (const grant of grants) {
    const grantRoles = Array.isArray(grant?.roles) ? uniq(grant.roles) : [];
    if (!grantRoles.includes(role.id) && !grantRoles.includes(role.category)) continue;
    for (const rawPattern of grant.allow ?? []) {
      const pat = typeof rawPattern === "string" ? rawPattern.trim() : "";
      if (!pat) continue;
      if (candidates) {
        for (const name of candidates) {
          if (!deny.has(name) && matchesGrantPattern(name, pat)) out.push(name);
        }
      } else if (!pat.endsWith("*") && !deny.has(pat)) {
        out.push(pat);
      }
    }
  }
  return uniq(out);
}

/**
 * Intersect a role's desired deny set with the host's actual restrictable names.
 * DSH throws on unknown names, so only known names may reach tools.restrict().
 */
export function applyRoleConfinement(
  agentLike: AgentLike,
  role: RoleWithBuiltin,
  opts?: {
    extraAllowedTools?: string[];
    registeredTools?: Iterable<RegisteredToolLike>;
    roleToolGrants?: Iterable<RoleToolGrant>;
    inheritsBuiltinAllow?: boolean;
  },
): ConfinementResult {
  const tools = agentLike.ctx?.tools;
  const requestedDeny = uniq(role.tools.deny ?? []);
  const preferAgent = "session" in agentLike && agentLike.session !== undefined;
  const primary = preferAgent ? readRestrictable(tools, agentLike) : readRestrictable(tools, agentLike.ctx);
  const restrictable = primary.length > 0 ? primary : readRestrictable(tools, preferAgent ? agentLike.ctx : agentLike);
  if (restrictable.length === 0) return { applied: false, denied: [], skipped: requestedDeny };
  const known = new Set(restrictable);
  const skipped = requestedDeny.filter((name) => !known.has(name));
  const autoAllowed = (role.builtin === true || opts?.inheritsBuiltinAllow === true) && opts?.registeredTools
    ? matchingRegisteredTools(role, opts.registeredTools)
    : [];
  const grantedAllowed = matchingRoleToolGrants(role, opts?.roleToolGrants, restrictable);
  const mergedAllow = role.tools.allow === undefined
    ? undefined
    : uniq([...role.tools.allow, ...(opts?.extraAllowedTools ?? []), ...autoAllowed, ...grantedAllowed]);
  const allow = mergedAllow === undefined ? undefined : new Set(mergedAllow);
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
      const valid = loadValidRolesFromDir(rolesDir, (path, message) => {
        chassis.emit?.("role-confinement:custom-load-error", { dir: rolesDir, path, message });
      });
      for (const role of valid) chassis.registerRole(role);
    }
    mountRoleTool(chassis, env);
  },
};
