import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RoleProvider, WorkbenchChassis } from "../../core/contracts.ts";
import {
  BUILTIN_ROLES,
  applyRoleConfinement,
  loadRolesFromDir,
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
      expect.arrayContaining(["wb_surface", "wb_plan", "wb_ticket", "wb_sync", "wb_vault", "read", "read_file", "ask_user_question"]),
    );
    expect(coordinator.tools.deny).toBeUndefined();
    expect(coordinator.tools.allow).not.toContain("write");
    expect(coordinator.promptInjection).toContain("quick");
    expect(coordinator.promptInjection).toContain("reuseFrom");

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
