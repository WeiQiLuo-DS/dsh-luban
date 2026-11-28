/**
 * Resolve a role's `extends` chain locally. The orchestrator is a standalone part,
 * so it only consumes the RoleProvider contract and never imports another part.
 * Parent values are inherited; the nearest explicit child value wins.
 */
import type { RoleProvider } from "../../core/contracts.ts";

function uniq(values: Iterable<string>): string[] {
  return [...new Set([...values].map((value) => value.trim()).filter(Boolean))];
}

function lastDefined<T>(
  chain: readonly RoleProvider[],
  read: (role: RoleProvider) => T | undefined,
): T | undefined {
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const value = read(chain[index]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function validateRoleShape(role: RoleProvider): void {
  if (!role || typeof role !== "object") throw new Error("Invalid role definition: expected an object.");
  const id = typeof role.id === "string" && role.id.trim() ? role.id : "<unknown>";
  if (!role.tools || typeof role.tools !== "object" || Array.isArray(role.tools)) {
    throw new Error(`Role "${id}" has an invalid or missing "tools" object.`);
  }
  if (!role.runtime || typeof role.runtime !== "object" || Array.isArray(role.runtime)) {
    throw new Error(`Role "${id}" has an invalid or missing "runtime" object.`);
  }
  if (!Array.isArray(role.rules)) {
    throw new Error(`Role "${id}" has an invalid or missing "rules" array.`);
  }
}

function mergeChain(chain: readonly RoleProvider[]): RoleProvider {
  for (const role of chain) validateRoleShape(role);
  const leaf = chain[chain.length - 1];
  const tools: RoleProvider["tools"] = {};
  const allow = uniq(chain.flatMap((role) => role.tools.allow ?? []));
  const deny = uniq(chain.flatMap((role) => role.tools.deny ?? []));
  if (allow.length > 0) tools.allow = allow;
  if (deny.length > 0) tools.deny = deny;
  const pythonRuntime = lastDefined(chain, (role) => role.tools.pythonRuntime);
  if (pythonRuntime !== undefined) tools.pythonRuntime = pythonRuntime;

  const runtime: RoleProvider["runtime"] = { isolation: leaf.runtime.isolation };
  const preset = lastDefined(chain, (role) => role.runtime.preset);
  if (preset !== undefined) runtime.preset = preset;
  const preCheck = lastDefined(chain, (role) => role.runtime.preCheck);
  if (preCheck !== undefined) runtime.preCheck = [...preCheck];
  const driver = lastDefined(chain, (role) => role.runtime.driver);
  if (driver !== undefined) runtime.driver = driver;
  const model = lastDefined(chain, (role) => role.runtime.model);
  if (model !== undefined) runtime.model = { ...model };

  const mounts = uniq(chain.flatMap((role) => role.knowledgeMounts ?? []));
  const steps = lastDefined(chain, (role) => role.workflowSteps);
  const resolved: RoleProvider = {
    id: leaf.id,
    category: leaf.category,
    name: leaf.name,
    icon: leaf.icon,
    color: leaf.color,
    promptInjection: leaf.promptInjection,
    tools,
    runtime,
    rules: uniq(chain.flatMap((role) => role.rules)).slice(0, 8),
    qaHint: leaf.qaHint,
  };
  if (leaf.extends) resolved.extends = leaf.extends;
  if (mounts.length > 0) resolved.knowledgeMounts = mounts;
  if (steps !== undefined) resolved.workflowSteps = [...steps];
  return resolved;
}

/** Resolve through parents first, child last; returns undefined for an unknown role. */
export function resolveRoleInheritance(
  roleId: string,
  roles: readonly RoleProvider[],
): RoleProvider | undefined {
  const byId = new Map(roles.map((role) => [role.id, role]));
  let current = byId.get(roleId);
  if (!current) return undefined;
  const chain: RoleProvider[] = [];
  const trail: string[] = [];
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current.id)) {
      throw new Error(`Circular role inheritance: ${[...trail, current.id].join(" -> ")}`);
    }
    seen.add(current.id);
    trail.push(current.id);
    chain.unshift(current);
    if (!current.extends) break;
    const parentId = current.extends;
    const parent = byId.get(parentId);
    if (!parent) throw new Error(`Role "${current.id}" extends missing parent "${parentId}"`);
    current = parent;
  }
  return mergeChain(chain);
}
