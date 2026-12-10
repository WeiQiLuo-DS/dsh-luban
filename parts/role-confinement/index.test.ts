import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PartEnv, RoleProvider, RoleToolGrant, WorkbenchChassis, WorkbenchToolDef } from "../../core/contracts.ts";
import { bootKernel } from "../../core/entry.ts";
import { createKernel } from "../../core/kernel.ts";
import {
  BUILTIN_ROLES,
  ROLE_TEXT_LIMITS,
  applyRoleConfinement,
  clampRoleLimits,
  loadRolesFromDir,
  matchingRegisteredTools,
  matchingRoleToolGrants,
  resolveRole,
  roleConfinementPart,
  saveCustomRole,
} from "./index.ts";

type ToolRestriction = { deny?: string[]; allow?: string[] };
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "role-confinement-"));
  roots.push(root);
  return root;
}
function makeRole(id: string, overrides: Partial<RoleProvider> = {}): RoleProvider {
  return {
    id,
    category: "worker",
    name: id,
    icon: "🧩",
    color: "#123456",
    promptInjection: `Prompt for ${id}`,
    tools: {},
    knowledgeMounts: [],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: [],
    rules: [],
    qaHint: `QA hint for ${id}`,
    ...overrides,
  };
}
const lines = (count: number, prefix = "line"): string =>
  Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`).join("\n");
const many = (count: number, prefix = "item"): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
function strictAgent(names: string[]) {
  const known = new Set(names);
  const calls: ToolRestriction[] = [];
  const scopes: unknown[] = [];
  const marker = { lift: () => undefined };
  const agent = {
    ctx: {
      tools: {
        view(scope: unknown) {
          scopes.push(scope);
          return { restrictableNames: known };
        },
        restrict(filter: ToolRestriction) {
          for (const name of [...(filter.deny ?? []), ...(filter.allow ?? [])]) {
            if (!known.has(name)) throw new Error(`unknown tool "${name}"`);
          }
          calls.push(filter);
          return marker;
        },
      },
    },
  };
  return { agent, calls, scopes, marker };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("BUILTIN_ROLES", () => {
  it("ships the four complete base roles with their confinement surfaces", () => {
    expect(BUILTIN_ROLES.map((role) => role.id)).toEqual(["coordinator", "worker.dev", "worker.research", "qa.blackbox"]);
    expect(BUILTIN_ROLES.map((role) => role.category)).toEqual(["coordinator", "worker", "worker", "qa"]);
    for (const role of BUILTIN_ROLES) {
      expect(role.name).toBeTruthy();
      expect(role.promptInjection).toBeTruthy();
      expect(role.runtime.isolation).toBeTruthy();
      expect(role.qaHint).toBeTruthy();
      expect(role.rules.length).toBeLessThanOrEqual(8);
    }

    const coordinator = BUILTIN_ROLES.find((role) => role.id === "coordinator")!;
    expect(coordinator.tools.allow).toEqual(
      expect.arrayContaining([
        "wb_surface", "wb_plan", "wb_ticket", "wb_sync", "wb_vault",
        "wb_role", "wb_bridge", "wb_reload", "wb_remote", "wb_python",
        "read", "read_file", "ask_user_question",
      ]),
    );
    expect(coordinator.tools.deny).toBeUndefined();
    expect(coordinator.tools.allow).not.toContain("write");
    expect(coordinator.promptInjection).toContain("quick");
    expect(coordinator.promptInjection).toContain("reuseFrom");
    expect(coordinator.promptInjection).toContain("严禁自污主上下文");

    const dev = BUILTIN_ROLES.find((role) => role.id === "worker.dev")!;
    expect(dev.runtime.isolation).toBe("git-worktree");
    expect(dev.tools.deny).toContain("ask_user_question");

    const research = BUILTIN_ROLES.find((role) => role.id === "worker.research")!;
    expect(research.tools.pythonRuntime).toBe(true);
    expect(research.tools.allow).toEqual(["wb_python", "wb_submit", "wb_sync", "wb_vault", "read", "read_file", "read_image"]);
    expect(research.tools.deny).toContain("ask_user_question");

    const qa = BUILTIN_ROLES.find((role) => role.id === "qa.blackbox")!;
    expect(qa.runtime).toEqual({ preset: "standard", isolation: "none" });
    expect(qa.tools.allow).toEqual(
      expect.arrayContaining(["wb_review", "wb_vault", "wb_sync", "wb_python", "pwsh", "read", "read_file"]),
    );
    expect(qa.tools.deny).toEqual(["wb_ticket"]);
    expect(dev.tools.deny).not.toContain("wb_mobile");
    expect(research.tools.deny).not.toContain("wb_mobile");
    expect(qa.tools.allow).not.toContain("wb_plan");
    expect(qa.tools.allow).not.toContain("wb_ticket");
    expect(qa.tools.allow).not.toContain("wb_surface");
    expect(qa.tools.allow).not.toContain("write");
    expect(qa.tools.allow).not.toContain("edit");
    expect(qa.tools.allow).not.toContain("ask_user_question");
  });
});

describe("resolveRole", () => {
  it("merges parent and child arrays, overrides scalars, and caps rules at eight", () => {
    const parent = makeRole("base", {
      name: "Base",
      tools: { allow: ["read", "write"], deny: ["shell"], pythonRuntime: false },
      knowledgeMounts: ["kb:a", "kb:b"],
      runtime: { preset: "parent", isolation: "git-worktree", preCheck: ["npm test"] },
      workflowSteps: ["parent step"],
      rules: ["p0", "p1", "p2", "p3", "p4", "p5"],
    });
    const child = makeRole("child", {
      extends: "base",
      name: "Child",
      tools: { allow: ["write", "edit"], deny: ["shell", "ask_user_question"] },
      knowledgeMounts: ["kb:b", "kb:c"],
      runtime: { isolation: "shadow-dir" },
      workflowSteps: ["child step"],
      rules: ["c0", "c1", "c2", "c3", "c4"],
    });

    const resolved = resolveRole("child", [parent, child]);

    expect(resolved.name).toBe("Child");
    expect(resolved.extends).toBe("base");
    expect(resolved.tools.allow).toEqual(["read", "write", "edit"]);
    expect(resolved.tools.deny).toEqual(["shell", "ask_user_question"]);
    expect(resolved.tools.pythonRuntime).toBe(false);
    expect(resolved.knowledgeMounts).toEqual(["kb:a", "kb:b", "kb:c"]);
    expect(resolved.runtime).toEqual({ isolation: "shadow-dir", preset: "parent", preCheck: ["npm test"] });
    expect(resolved.workflowSteps).toEqual(["child step"]);
    expect(resolved.rules).toHaveLength(8);
    expect(resolved.rules.slice(0, 2)).toEqual(["p0", "p1"]);
    expect(resolved.rules.slice(-1)).toEqual(["c1"]);
    expect(parent.rules).toEqual(["p0", "p1", "p2", "p3", "p4", "p5"]);
  });

  it("recurses through grandparents", () => {
    const grandparent = makeRole("gp", { tools: { allow: ["a"] }, rules: ["g"] });
    const parent = makeRole("p", { extends: "gp", tools: { allow: ["b"], deny: ["x"] }, rules: ["p"] });
    const child = makeRole("c", { extends: "p", tools: { deny: ["y"] }, rules: ["c"] });
    const resolved = resolveRole("c", [grandparent, parent, child]);
    expect(resolved.tools.allow).toEqual(["a", "b"]);
    expect(resolved.tools.deny).toEqual(["x", "y"]);
    expect(resolved.rules).toEqual(["g", "p", "c"]);
  });

  it("inherits runtime.model and runtime.driver and lets the child override both", () => {
    const base = makeRole("base", {
      runtime: {
        isolation: "none",
        driver: "parent.driver",
        model: { provider: "parent-provider", model: "parent-model" },
      },
    });
    const inherited = makeRole("inherited", { extends: "base", runtime: { isolation: "shadow-dir" } });
    const overridden = makeRole("overridden", {
      extends: "base",
      runtime: {
        isolation: "shadow-dir",
        driver: "child.driver",
        model: { provider: "child-provider", model: "child-model", reasoningEffort: "low" },
      },
    });

    const inheritedResult = resolveRole("inherited", [base, inherited]);
    expect(inheritedResult.runtime.driver).toBe("parent.driver");
    expect(inheritedResult.runtime.model).toEqual({ provider: "parent-provider", model: "parent-model" });
    expect(inheritedResult.runtime.isolation).toBe("shadow-dir");

    const overriddenResult = resolveRole("overridden", [base, overridden]);
    expect(overriddenResult.runtime.driver).toBe("child.driver");
    expect(overriddenResult.runtime.model).toEqual({
      provider: "child-provider",
      model: "child-model",
      reasoningEffort: "low",
    });
    expect(base.runtime.model).toEqual({ provider: "parent-provider", model: "parent-model" });
  });

  it("raises clear errors for cycles, missing parents, and unknown ids", () => {
    const a = makeRole("a", { extends: "b" });
    const b = makeRole("b", { extends: "a" });
    expect(() => resolveRole("a", [a, b])).toThrow(/Circular role inheritance: a -> b -> a/);
    expect(() => resolveRole("b", [a, b])).toThrow(/Circular role inheritance/);

    const orphan = makeRole("orphan", { extends: "ghost" });
    expect(() => resolveRole("orphan", [orphan])).toThrow(/Role "orphan" extends missing parent "ghost"/);
    expect(() => resolveRole("nobody", [])).toThrow(/Unknown role "nobody"/);
  });

  it("inherits skipQa through extends chain unless explicitly overridden", () => {
    const parent = makeRole("worker.base_errand", { skipQa: true });
    const child = makeRole("worker.sub_errand", { extends: "worker.base_errand" });
    const override = makeRole("worker.checked_errand", { extends: "worker.base_errand", skipQa: false });
    expect(resolveRole("worker.sub_errand", [parent, child]).skipQa).toBe(true);
    expect(resolveRole("worker.checked_errand", [parent, override]).skipQa).toBe(false);
  });
});

describe("role text limits", () => {
  it("clamps prompt lines, rules, and workflow steps to eight and reports truncation", () => {
    const over = makeRole("over", {
      promptInjection: lines(12),
      rules: many(12, "rule"),
      workflowSteps: many(12, "step"),
    });

    const limited = clampRoleLimits(over);

    expect(ROLE_TEXT_LIMITS).toEqual({ promptLines: 8, rules: 8, workflowSteps: 8 });
    expect(limited.truncated).toBe(true);
    const promptLines = limited.role.promptInjection.split("\n");
    expect(promptLines).toHaveLength(8);
    expect(promptLines[0]).toBe("line 1");
    expect(promptLines[7]).toBe("line 8");
    expect(limited.role.rules).toEqual(many(8, "rule"));
    expect(limited.role.workflowSteps).toEqual(many(8, "step"));
    // 原对象不被就地改写，调用方可继续持有完整原始数据。
    expect(over.rules).toHaveLength(12);
    expect(over.workflowSteps).toHaveLength(12);
    expect(over.promptInjection.split("\n")).toHaveLength(12);
  });

  it("keeps text at the limit intact and reports truncated:false", () => {
    const atLimit = makeRole("at-limit", {
      promptInjection: lines(8),
      rules: many(8, "rule"),
      workflowSteps: many(8, "step"),
    });

    const limited = clampRoleLimits(atLimit);

    expect(limited.truncated).toBe(false);
    expect(limited.role.promptInjection).toBe(atLimit.promptInjection);
    expect(limited.role.rules).toEqual(atLimit.rules);
    expect(limited.role.workflowSteps).toEqual(atLimit.workflowSteps);

    const small = makeRole("small", { promptInjection: "single line", rules: ["one"], workflowSteps: ["only"] });
    expect(clampRoleLimits(small).truncated).toBe(false);
  });

  it("applies the same budget when resolving inheritance and loading roles from disk", () => {
    const parent = makeRole("parent", { rules: many(6, "parent") });
    const child = makeRole("child", {
      extends: "parent",
      rules: many(6, "child"),
      workflowSteps: many(12, "step"),
      promptInjection: lines(12),
    });

    const resolved = resolveRole("child", [parent, child]);
    expect(resolved.rules).toHaveLength(8);
    expect(resolved.workflowSteps).toHaveLength(8);
    expect(resolved.promptInjection.split("\n")).toHaveLength(8);

    const root = tempRoot();
    const rolesDir = join(root, "roles");
    mkdirSync(rolesDir, { recursive: true });
    writeFileSync(join(rolesDir, "worker.stale.json"), JSON.stringify({ ...child, rules: many(12, "disk") }), "utf8");
    const loaded = loadRolesFromDir(rolesDir);
    expect(loaded[0].rules).toHaveLength(8);
    expect(loaded[0].workflowSteps).toHaveLength(8);
    expect(loaded[0].promptInjection.split("\n")).toHaveLength(8);
  });
});

describe("custom role persistence", () => {
  it("atomically saves and reloads validated roles", () => {
    const root = tempRoot();
    const rolesDir = join(root, "roles");
    const custom = makeRole("worker.nmr", {
      extends: "worker.research",
      tools: { pythonRuntime: true, deny: ["ask_user_question"] },
      knowledgeMounts: ["nmr:peaks"],
    });

    const path = saveCustomRole(rolesDir, custom);

    expect(path).toBe(join(rolesDir, "worker.nmr.json"));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ id: "worker.nmr", extends: "worker.research" });
    expect(loadRolesFromDir(rolesDir)).toEqual([custom]);

    saveCustomRole(rolesDir, { ...custom, name: "Updated NMR" });
    expect(loadRolesFromDir(rolesDir)[0].name).toBe("Updated NMR");
    expect(readdirSync(rolesDir)).toEqual(["worker.nmr.json"]);
    expect(loadRolesFromDir(join(root, "missing"))).toEqual([]);
  });

  it("sanitizes unsafe ids so writes stay inside the roles directory", () => {
    const root = tempRoot();
    const rolesDir = join(root, "roles");
    const custom = makeRole("../../escape", { name: "Escape" });

    const path = saveCustomRole(rolesDir, custom);

    expect(dirname(path)).toBe(rolesDir);
    expect(path.endsWith("escape.json")).toBe(true);
    expect(loadRolesFromDir(rolesDir)[0].id).toBe("../../escape");
  });

  it("rejects invalid roles and malformed JSON with actionable errors", () => {
    const root = tempRoot();
    const rolesDir = join(root, "roles");
    expect(() => saveCustomRole(rolesDir, makeRole("bad", { name: "" }))).toThrow(/Role\.name/);
    expect(() => saveCustomRole(rolesDir, makeRole("bad", { category: "intern" as RoleProvider["category"] }))).toThrow(/category/);

    mkdirSync(rolesDir, { recursive: true });
    writeFileSync(join(rolesDir, "broken.json"), "{ not json", "utf8");
    expect(() => loadRolesFromDir(rolesDir)).toThrow(/Invalid role file .*broken\.json/);
  });
});

describe("applyRoleConfinement", () => {
  it("keeps all five coordinator workbench primitives and strips source writes plus unrelated host tools via allowlist", () => {
    const { agent, calls, scopes } = strictAgent([
      "wb_surface", "wb_plan", "wb_ticket", "wb_sync", "wb_vault", "read",
      "write", "edit", "pwsh", "aecot_export", "bili_watch", "ask_user_question",
    ]);
    const coordinator = BUILTIN_ROLES.find((role) => role.id === "coordinator")!;
    const result = applyRoleConfinement(agent, coordinator);

    expect(scopes).toEqual([agent.ctx]);
    expect(result.applied).toBe(true);
    expect(result.denied).toEqual(["write", "edit", "pwsh", "aecot_export", "bili_watch"]);
    expect(result.skipped).toEqual([]);
    expect(result.disposable).toBeDefined();
    expect(calls).toEqual([{ deny: ["write", "edit", "pwsh", "aecot_export", "bili_watch"] }]);
  });

  it("strips only ask_user_question for worker.dev against a strict DSH stub", () => {
    const { agent, calls } = strictAgent(["read", "write", "pwsh", "wb_submit", "ask_user_question"]);
    const dev = BUILTIN_ROLES.find((role) => role.id === "worker.dev")!;
    const result = applyRoleConfinement(agent, dev);
    expect(result.denied).toEqual(["ask_user_question"]);
    expect(calls).toEqual([{ deny: ["ask_user_question"] }]);
  });

  it("strips source writes, search tools, and ask_user_question for qa.blackbox while keeping runtime/read tools for blackbox QA", () => {
    const { agent, calls } = strictAgent([
      "read", "grep", "glob", "write", "edit", "pwsh", "wb_python", "browser", "wb_review", "wb_sync", "ask_user_question",
    ]);
    const qa = BUILTIN_ROLES.find((role) => role.id === "qa.blackbox")!;
    const result = applyRoleConfinement(agent, qa);

    expect(result.applied).toBe(true);
    expect(result.denied).toEqual(["grep", "glob", "write", "edit", "browser", "ask_user_question"]);
    expect(result.denied).not.toEqual(expect.arrayContaining(["read", "pwsh", "wb_python", "wb_review", "wb_sync"]));
    expect(calls[0].deny).toEqual(result.denied);
  });

  it("skips unknown deny names instead of handing them to the strict host", () => {
    const { agent, calls } = strictAgent(["read", "other"]);
    const role = makeRole("custom", { tools: { deny: ["ghost", "read"] } });
    const result = applyRoleConfinement(agent, role);
    expect(result.applied).toBe(true);
    expect(result.denied).toEqual(["read"]);
    expect(result.skipped).toEqual(["ghost"]);
    expect(calls).toEqual([{ deny: ["read"] }]);
  });

  it("turns allow lists into a deny set of everything else", () => {
    const { agent } = strictAgent(["a", "b", "c"]);
    const role = makeRole("custom", { tools: { allow: ["a"] } });
    const result = applyRoleConfinement(agent, role);
    expect(result.denied).toEqual(["b", "c"]);
  });

  it("does not call restrict when nothing remains or the host cannot be inspected", () => {
    let calls = 0;
    const roleWithNoDeny = makeRole("empty", { tools: { deny: [] } });
    const viewOnly = { ctx: { tools: { view: () => ({ restrictableNames: new Set(["read"]) }), restrict: () => { calls += 1; } } } };
    expect(applyRoleConfinement(viewOnly, roleWithNoDeny)).toEqual({ applied: false, denied: [], skipped: [] });

    const noView = { ctx: { tools: { restrict: () => { calls += 1; } } } };
    const role = makeRole("custom", { tools: { deny: ["read"] } });
    expect(applyRoleConfinement(noView, role)).toEqual({ applied: false, denied: [], skipped: ["read"] });

    const noRestrict = { ctx: { tools: { view: () => ({ restrictableNames: ["read", "ask_user_question"] }) } } };
    const blocked = makeRole("custom", { tools: { deny: ["read", "ghost"] } });
    expect(applyRoleConfinement(noRestrict, blocked)).toEqual({ applied: false, denied: [], skipped: ["ghost", "read"] });
    expect(calls).toBe(0);
  });

  it("keeps worker.research on its positive allowlist and blocks write/ask_user_question", () => {
    const { agent } = strictAgent(["wb_python", "wb_submit", "wb_sync", "wb_vault", "read", "write", "ask_user_question"]);
    const research = BUILTIN_ROLES.find((role) => role.id === "worker.research")!;
    const result = applyRoleConfinement(agent, research);
    expect(result.applied).toBe(true);
    expect(result.denied).toEqual(["write", "ask_user_question"]);
  });

  it("passes agentLike cleanly to tools.view when session is present or when view(agent.ctx) returns empty/throws", () => {
    const scopes: unknown[] = [];
    const agent = {
      session: { id: "s-1" },
      ctx: {
        tools: {
          view(scope: unknown) {
            scopes.push(scope);
            if (scope !== agent) throw new Error("expected agent");
            return { restrictableNames: ["read", "ask_user_question"] };
          },
          restrict: () => ({ lift: () => undefined }),
        },
      },
    };
    const dev = BUILTIN_ROLES.find((role) => role.id === "worker.dev")!;
    const res = applyRoleConfinement(agent, dev);
    expect(res.applied).toBe(true);
    expect(res.denied).toEqual(["ask_user_question"]);
    expect(scopes).toEqual([agent]);
  });
});

describe("roleConfinementPart.mount", () => {
  function chassisStub(registered: RoleProvider[], events: unknown[]) {
    return {
      signal: new AbortController().signal,
      timeline: {} as WorkbenchChassis["timeline"],
      registerPanel: () => {},
      registerRole: (role: RoleProvider) => registered.push(role),
      registerIsolation: () => {},
      registerKnowledge: () => {},
      registerTool: () => {},
      emit: (event: string, payload: unknown) => events.push([event, payload]),
      on: () => () => {},
      getPanels: () => [],
      getRoles: () => registered,
      getIsolations: () => [],
      getKnowledgeSources: () => [],
      getTools: () => [],
    } as WorkbenchChassis;
  }

  it("registers the four bases plus valid custom roles", async () => {
    const root = tempRoot();
    const homeDir = join(root, "home");
    const custom = makeRole("worker.nmr", { extends: "worker.research" });
    saveCustomRole(join(homeDir, "roles"), custom);
    const registered: RoleProvider[] = [];
    const events: unknown[] = [];

    await roleConfinementPart.mount(chassisStub(registered, events), { workspaceDir: root, homeDir, config: {} });

    expect(registered.map((role) => role.id)).toEqual(["coordinator", "worker.dev", "worker.research", "qa.blackbox", "worker.nmr"]);
    expect(resolveRole("worker.nmr", registered).tools.pythonRuntime).toBe(true);
    expect(events).toEqual([]);
  });

  it("keeps bases mounted when a custom role file is malformed", async () => {
    const root = tempRoot();
    const homeDir = join(root, "home");
    mkdirSync(join(homeDir, "roles"), { recursive: true });
    writeFileSync(join(homeDir, "roles", "broken.json"), "{ nope", "utf8");
    const registered: RoleProvider[] = [];
    const events: unknown[] = [];

    await roleConfinementPart.mount(chassisStub(registered, events), { workspaceDir: root, homeDir, config: {} });

    expect(registered.map((role) => role.id)).toEqual(["coordinator", "worker.dev", "worker.research", "qa.blackbox"]);
    expect(events).toHaveLength(1);
    expect((events[0] as [string])[0]).toBe("role-confinement:custom-load-error");
  });
});

describe("wb_role role workshop", () => {
  function roleChassis() {
    const roles = new Map<string, RoleProvider>();
    const tools = new Map<string, WorkbenchToolDef>();
    const events: Array<[string, unknown]> = [];
    const chassis = {
      signal: new AbortController().signal,
      timeline: {} as WorkbenchChassis["timeline"],
      registerPanel: () => {},
      registerRole: (role: RoleProvider) => {
        roles.set(role.id, role);
      },
      unregisterRole: (roleId: string) => {
        roles.delete(roleId);
      },
      registerIsolation: () => {},
      registerKnowledge: () => {},
      registerTool: (tool: WorkbenchToolDef) => {
        tools.set(tool.name, tool);
      },
      unregisterTool: (name: string) => {
        tools.delete(name);
      },
      emit: (event: string, payload: unknown) => events.push([event, payload]),
      on: () => () => {},
      getPanels: () => [],
      getRoles: () => [...roles.values()],
      getIsolations: () => [],
      getKnowledgeSources: () => [],
      getTools: () => [...tools.values()],
    } as unknown as WorkbenchChassis;
    return { chassis, roles, tools, events };
  }

  async function mountWorkshop(root: string, homeDir: string) {
    const ctx = roleChassis();
    const env: PartEnv = { workspaceDir: root, homeDir, config: {} };
    await roleConfinementPart.mount(ctx.chassis, env);
    const tool = ctx.tools.get("wb_role");
    if (!tool) throw new Error("wb_role was not registered");
    return {
      ...ctx,
      env,
      tool,
      run: (args: Record<string, unknown>) => tool.execute(args, { role: "coordinator", workspaceDir: root }),
    };
  }

  it("registers wb_role for the coordinator and loads both role directories", async () => {
    const root = tempRoot();
    const homeDir = join(root, "home");
    saveCustomRole(join(homeDir, "roles"), makeRole("worker.global", { extends: "worker.research" }));
    saveCustomRole(join(root, ".workbench", "roles"), makeRole("worker.local", { extends: "worker.dev" }));

    const mounted = await mountWorkshop(root, homeDir);

    expect(roleConfinementPart.provides).toContain("tool:wb_role");
    expect(mounted.tool.roles).toEqual(["coordinator"]);
    expect([...mounted.roles.keys()]).toEqual([
      "coordinator", "worker.dev", "worker.research", "qa.blackbox", "worker.global", "worker.local",
    ]);

    const listed = (await mounted.run({ action: "list" })) as {
      ok: boolean;
      roles: Array<{ id: string; builtin: boolean; extends?: string }>;
    };
    expect(listed.ok).toBe(true);
    expect(listed.roles.find((role) => role.id === "worker.local")?.builtin).toBe(false);
    expect(listed.roles.find((role) => role.id === "worker.local")?.extends).toBe("worker.dev");
    expect(listed.roles.find((role) => role.id === "worker.dev")?.builtin).toBe(true);
  });

  it("saves an inheriting worker role with the forced no-ask guard and emits role.updated", async () => {
    const root = tempRoot();
    const homeDir = join(root, "home");
    const mounted = await mountWorkshop(root, homeDir);

    const saved = (await mounted.run({
      action: "save",
      id: "worker.lit",
      name: "论文文献速读员",
      extends: "worker.dev",
      workflowSteps: "检索 -> 提炼 -> 出对比卡",
      promptInjection: "只给文献检索与 PDF 工具",
    })) as { ok: boolean; path: string };

    expect(saved.ok).toBe(true);
    expect(saved.path).toBe(join(root, ".workbench", "roles", "worker.lit.json"));
    const raw = JSON.parse(readFileSync(saved.path, "utf8")) as RoleProvider;
    expect(raw.extends).toBe("worker.dev");
    expect(raw.category).toBe("worker");
    expect(raw.runtime.isolation).toBe("git-worktree");
    expect(raw.tools.deny).toEqual(
      expect.arrayContaining(["ask_user_question", "ask_user", "ask_question", "user_questions"]),
    );
    expect(raw.workflowSteps).toEqual(["检索", "提炼", "出对比卡"]);
    expect(raw.runtime.preCheck).toBeUndefined();
    expect(raw.promptInjection).toBe("只给文献检索与 PDF 工具");
    expect(raw.rules.length).toBeLessThanOrEqual(8);
    expect(mounted.roles.has("worker.lit")).toBe(true);
    expect(resolveRole("worker.lit", [...mounted.roles.values()]).workflowSteps).toEqual(["检索", "提炼", "出对比卡"]);
    expect(mounted.events.at(-1)?.[0]).toBe("role.updated");
    expect((mounted.events.at(-1)?.[1] as { roleId: string; scope: string }).roleId).toBe("worker.lit");
    expect((mounted.events.at(-1)?.[1] as { scope: string }).scope).toBe("workspace");
  });

  it("truncates over-limit text on save, flags truncated:true, and persists the capped role", async () => {
    const root = tempRoot();
    const mounted = await mountWorkshop(root, join(root, "home"));

    const saved = (await mounted.run({
      action: "save",
      id: "worker.big",
      name: "超量角色",
      extends: "worker.dev",
      rules: many(12, "rule"),
      workflowSteps: many(12, "step"),
      promptInjection: lines(12),
    })) as { ok: boolean; truncated: boolean; path: string; role: { workflowSteps: string[] } };

    expect(saved.ok).toBe(true);
    expect(saved.truncated).toBe(true);
    expect(saved.role.workflowSteps).toHaveLength(8);

    const raw = JSON.parse(readFileSync(saved.path, "utf8")) as RoleProvider;
    expect(raw.rules).toHaveLength(8);
    expect(raw.workflowSteps).toHaveLength(8);
    expect(raw.promptInjection.split("\n")).toHaveLength(8);
    expect(resolveRole("worker.big", [...mounted.roles.values()]).rules).toHaveLength(8);
  });

  it("reports truncated:false for a within-budget save", async () => {
    const root = tempRoot();
    const mounted = await mountWorkshop(root, join(root, "home"));

    const saved = (await mounted.run({
      action: "save",
      id: "worker.small",
      name: "小角色",
      rules: ["a", "b"],
      workflowSteps: "检索 -> 提炼",
      promptInjection: "第一行\n第二行",
    })) as { truncated: boolean; role: { workflowSteps: string[] } };

    expect(saved.truncated).toBe(false);
    expect(saved.role.workflowSteps).toEqual(["检索", "提炼"]);
  });

  it("writes global-scope roles under <home>/roles and keeps the qa guard", async () => {
    const root = tempRoot();
    const homeDir = join(root, "home");
    const mounted = await mountWorkshop(root, homeDir);

    const saved = (await mounted.run({
      action: "save",
      id: "qa.lit",
      name: "文献验收",
      category: "qa",
      scope: "global",
    })) as { path: string };

    expect(saved.path).toBe(join(homeDir, "roles", "qa.lit.json"));
    const raw = JSON.parse(readFileSync(saved.path, "utf8")) as RoleProvider;
    expect(raw.category).toBe("qa");
    expect(raw.tools.deny).toEqual(expect.arrayContaining(["ask_user_question"]));
    // 未显式给话术时用中性派生文案，绝不快照父类提示词。
    expect(raw.promptInjection).toContain("角色边界内");
    expect(raw.qaHint).toContain("核验文献验收");
  });

  it("rejects builtin overrides, unknown parents, self/cyclic inheritance, and bad categories", async () => {
    const root = tempRoot();
    const mounted = await mountWorkshop(root, join(root, "home"));

    await expect(mounted.run({ action: "save", id: "worker.dev" })).rejects.toThrow(/内置基础角色/);
    await expect(mounted.run({ action: "save", id: "worker.x", extends: "ghost" })).rejects.toThrow(/Unknown role/);
    await expect(mounted.run({ action: "save", id: "worker.x", category: "intern" })).rejects.toThrow(/类别/);

    await mounted.run({ action: "save", id: "worker.y" });
    await expect(mounted.run({ action: "save", id: "worker.y", extends: "worker.y" })).rejects.toThrow(/自身/);

    await mounted.run({ action: "save", id: "worker.a", extends: "worker.dev" });
    await mounted.run({ action: "save", id: "worker.b", extends: "worker.a" });
    const aFile = join(root, ".workbench", "roles", "worker.a.json");
    const beforeCycle = readFileSync(aFile, "utf8");
    await expect(mounted.run({ action: "save", id: "worker.a", extends: "worker.b" })).rejects.toThrow(/Circular/);
    expect(readFileSync(aFile, "utf8")).toBe(beforeCycle);
    await expect(mounted.run({ action: "explode" })).rejects.toThrow(/不支持的动作/);
  });

  it("supports addAllowTools on open parent roles without locking down the inherited toolset", async () => {
    const root = tempRoot();
    const mounted = await mountWorkshop(root, join(root, "home"));

    await mounted.run({
      action: "save",
      id: "worker.open_plus",
      extends: "worker.dev",
      addAllowTools: ["wb_extra_tool"],
    });
    const openResolved = resolveRole("worker.open_plus", [...mounted.roles.values()]);
    expect(openResolved.tools.allow).toBeUndefined();
    const { agent } = strictAgent(["read", "write", "wb_extra_tool", "ask_user_question"]);
    const openConfined = applyRoleConfinement(agent, openResolved);
    expect(openConfined.denied).toEqual(["ask_user_question"]);

    await mounted.run({
      action: "save",
      id: "worker.closed_plus",
      extends: "worker.research",
      addAllowTools: ["wb_extra_tool"],
    });
    const closedResolved = resolveRole("worker.closed_plus", [...mounted.roles.values()]);
    expect(closedResolved.tools.allow).toContain("wb_python");
    expect(closedResolved.tools.allow).toContain("wb_extra_tool");
  });

  it("deletes only custom roles: file removed, role unregistered, builtins protected", async () => {
    const root = tempRoot();
    const mounted = await mountWorkshop(root, join(root, "home"));
    await mounted.run({ action: "save", id: "worker.lit", name: "速读" });
    const file = join(root, ".workbench", "roles", "worker.lit.json");
    expect(existsSync(file)).toBe(true);

    const deleted = (await mounted.run({ action: "delete", id: "worker.lit" })) as { ok: boolean; removed: string[] };
    expect(deleted.ok).toBe(true);
    expect(deleted.removed).toEqual([file]);
    expect(existsSync(file)).toBe(false);
    expect(mounted.roles.has("worker.lit")).toBe(false);
    expect(mounted.events.at(-1)?.[0]).toBe("role.updated");
    expect((mounted.events.at(-1)?.[1] as { action: string }).action).toBe("delete");

    await expect(mounted.run({ action: "delete", id: "worker.dev" })).rejects.toThrow(/严禁删除内置/);
    await expect(mounted.run({ action: "delete", id: "worker.ghost" })).rejects.toThrow(/未知角色/);
    await expect(mounted.run({ action: "delete" })).rejects.toThrow(/需要 id/);
  });
});

describe("zero-hardcoding dynamic registeredTools & kernel confinement", () => {
  it("auto-allows matching registeredTools for builtin roles while keeping custom roles strict and respecting deny", async () => {
    const research = BUILTIN_ROLES.find((r) => r.id === "worker.research")!;
    const qa = BUILTIN_ROLES.find((r) => r.id === "qa.blackbox")!;
    const registeredTools = [
      { name: "wb_mobile", roles: ["coordinator", "worker", "qa"] },
      { name: "wb_ticket", roles: ["coordinator", "worker", "qa"] },
      { name: "wb_qa_probe", roles: ["qa.blackbox"] },
    ];

    expect(matchingRegisteredTools(research, registeredTools)).toEqual(["wb_mobile"]);
    expect(matchingRegisteredTools(qa, registeredTools)).toEqual(["wb_mobile", "wb_qa_probe"]);

    const { agent: resAgent } = strictAgent(["wb_python", "wb_submit", "wb_sync", "wb_vault", "wb_mobile", "write"]);
    const resConf = applyRoleConfinement(resAgent, research, { registeredTools });
    expect(resConf.denied).toEqual(["write"]);

    const { agent: qaAgent } = strictAgent(["wb_review", "wb_sync", "wb_mobile", "wb_ticket", "wb_qa_probe", "write"]);
    const qaConf = applyRoleConfinement(qaAgent, qa, { registeredTools });
    expect(qaConf.denied).toEqual(["wb_ticket", "write"]);

    const customStrict = makeRole("worker.strict_custom", {
      extends: "worker.research",
      tools: { allow: ["wb_vault"], deny: ["ask_user_question"] },
    });
    const resolvedCustom = resolveRole("worker.strict_custom", [...BUILTIN_ROLES, customStrict]);
    const { agent: customAgent } = strictAgent(["wb_python", "wb_vault", "wb_mobile"]);
    const customConf = applyRoleConfinement(customAgent, resolvedCustom, { registeredTools });
    expect(customConf.denied).toEqual(["wb_mobile"]);

    const root = tempRoot();
    const kernel = await createKernel({ workspaceDir: root, homeDir: join(root, "home"), parts: [roleConfinementPart] });
    const chassis = kernel.getChassis();
    chassis.registerRole(customStrict);
    chassis.registerTool({
      name: "wb_mobile",
      description: "Mobile",
      roles: ["coordinator", "worker", "qa"],
      parameters: {},
      execute: async (args) => ({ ok: true, op: args.op }),
    });
    chassis.registerTool({
      name: "wb_ticket",
      description: "Ticket",
      roles: ["coordinator", "worker", "qa"],
      parameters: {},
      execute: async (args) => ({ ok: true, action: args.action }),
    });

    await expect(kernel.handleTool("wb_mobile", { op: "ping" }, { role: "worker.research" })).resolves.toMatchObject({ ok: true });
    await expect(kernel.handleTool("wb_mobile", { op: "ping" }, { role: "qa.blackbox" })).resolves.toMatchObject({ ok: true });
    await expect(kernel.handleTool("wb_mobile", { op: "ping" }, { role: "worker.strict_custom" })).rejects.toThrow(/confined out/);
    await expect(kernel.handleTool("wb_ticket", { action: "open_question" }, { role: "qa.blackbox" })).resolves.toMatchObject({ ok: true });
    await expect(kernel.handleTool("wb_ticket", { action: "dispatch" }, { role: "qa.blackbox" })).rejects.toThrow(/confined out/);
    await kernel.dispose();
  });

  it("applies RoleToolGrant exact + prefix patterns across coordinator, qa.blackbox, and inherited roles while enforcing tools.deny red lines", async () => {
    const coordinator = BUILTIN_ROLES.find((r) => r.id === "coordinator")!;
    const qa = BUILTIN_ROLES.find((r) => r.id === "qa.blackbox")!;
    const derivedResearch = makeRole("worker.derived_research", {
      extends: "worker.research",
      tools: {},
    });
    const derivedDev = makeRole("worker.derived_dev", {
      extends: "worker.dev",
      tools: {},
    });
    const resolvedResearch = resolveRole("worker.derived_research", [...BUILTIN_ROLES, derivedResearch]);
    const resolvedDev = resolveRole("worker.derived_dev", [...BUILTIN_ROLES, derivedDev]);

    const grants: RoleToolGrant[] = [
      { id: "coord-demo", roles: ["coordinator"], allow: ["mcp__demo__*", "skill"] },
      { id: "qa-demo", roles: ["qa.blackbox"], allow: ["mcp__demo__read", "mcp__demo__verify"] },
      { id: "worker-demo", roles: ["worker.derived_research"], allow: ["mcp__demo__read"] },
      { id: "redline-worker", roles: ["worker"], allow: ["*", "ask_*", "wb_ticket"] },
      { id: "redline-qa", roles: ["qa"], allow: ["*", "wb_ticket"] },
    ];

    const candidates = [
      "wb_plan",
      "wb_review",
      "wb_ticket",
      "wb_python",
      "skill",
      "ask_user",
      "ask_user_question",
      "mcp__demo__read",
      "mcp__demo__verify",
      "mcp__demo__write",
    ];

    expect(matchingRoleToolGrants(coordinator, grants, candidates)).toEqual(
      expect.arrayContaining(["mcp__demo__read", "mcp__demo__verify", "mcp__demo__write", "skill"]),
    );
    expect(matchingRoleToolGrants(qa, grants, candidates)).toEqual(["mcp__demo__read", "mcp__demo__verify"]);
    expect(matchingRoleToolGrants(qa, grants)).toEqual(["mcp__demo__read", "mcp__demo__verify"]);

    // coordinator gets mcp__demo__* + skill
    const { agent: coordAgent } = strictAgent(["wb_plan", "skill", "mcp__demo__read", "mcp__demo__verify", "mcp__demo__write", "write"]);
    const coordConf = applyRoleConfinement(coordAgent, coordinator, { roleToolGrants: grants });
    expect(coordConf.denied).toEqual(["write"]);

    // qa.blackbox gets granted read/verify, stays blocked on ungranted mcp__demo__write and red-line wb_ticket
    const { agent: qaAgent } = strictAgent(["wb_review", "wb_ticket", "mcp__demo__read", "mcp__demo__verify", "mcp__demo__write"]);
    const qaConf = applyRoleConfinement(qaAgent, qa, { roleToolGrants: grants });
    expect(qaConf.denied).toEqual(["wb_ticket", "mcp__demo__write"]);

    // tools.deny red lines (ask_user / ask_user_question) NEVER bypassed by "*" or "ask_*"
    const { agent: devAgent } = strictAgent(["read", "write", "ask_user", "ask_user_question", "wb_review"]);
    const devConf = applyRoleConfinement(devAgent, resolvedDev, { roleToolGrants: grants, inheritsBuiltinAllow: true });
    expect(devConf.denied).toEqual(expect.arrayContaining(["ask_user", "ask_user_question", "wb_review"]));
    expect(matchingRoleToolGrants(resolvedDev, grants, candidates)).not.toEqual(
      expect.arrayContaining(["ask_user", "ask_user_question", "wb_ticket"]),
    );

    // bootKernel().confineAgent propagates inheritsBuiltinAllow for derived role without custom tools.allow
    const root = tempRoot();
    const kernel = await bootKernel({
      workspaceDir: root,
      homeDir: join(root, "home"),
      config: { autoConfigureMcp: false, disableLanServer: true, disableLanDiscovery: true, disableOutboundLoop: true, roleToolGrants: grants },
    });
    const chassis = kernel.getChassis();
    chassis.registerRole(derivedResearch);
    chassis.registerRole(derivedDev);
    chassis.registerTool({
      name: "wb_plugin_probe",
      description: "Plugin probe",
      roles: ["worker"],
      parameters: {},
      execute: async () => ({ ok: true }),
    });
    chassis.registerTool({
      name: "wb_ticket_probe",
      description: "Ticket probe",
      roles: ["qa"],
      parameters: {},
      execute: async () => ({ ok: true }),
    });

    const { agent: bootDerivedAgent } = strictAgent(["wb_python", "wb_plugin_probe", "mcp__demo__read", "mcp__demo__write", "ask_user"]);
    const bootDerivedConf = kernel.confineAgent(bootDerivedAgent, "worker.derived_research");
    expect(bootDerivedConf.denied).toEqual(["mcp__demo__write", "ask_user"]);
    expect(bootDerivedConf.denied).not.toContain("wb_plugin_probe");
    expect(bootDerivedConf.denied).not.toContain("mcp__demo__read");

    // Kernel handleTool enforces grants + deny red lines
    await expect(kernel.handleTool("wb_plugin_probe", {}, { role: "worker.derived_research" })).resolves.toEqual({ ok: true });
    await expect(kernel.handleTool("wb_ticket", { action: "dispatch", title: "x", task: "y" }, { role: "qa.blackbox" })).rejects.toThrow(/confined out/);
    expect(resolvedResearch.id).toBe("worker.derived_research");
    await kernel.dispose();
  });
});
