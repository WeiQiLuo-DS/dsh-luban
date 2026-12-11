import { join } from "node:path";
import type {
  AgentRuntimeDriver,
  IsolationDriver,
  KernelRuntime,
  KnowledgeSource,
  LiveActivityEntry,
  MountedPartReport,
  PanelProvider,
  PartDefinition,
  PartEnv,
  RegisteredRoute,
  RoleProvider,
  RoleToolGrant,
  RouteHandler,
  TicketFinalizeHook,
  ToolResultHook,
  WorkbenchChassis,
  WorkbenchToolDef,
  WorkerPrepHook,
} from "./contracts.ts";
import { resolveWorkbenchHome } from "./dsh-home.ts";
import { TimelineStore } from "./timeline.ts";

export interface CreateKernelOptions {
  workspaceDir: string;
  timelinePath?: string;
  homeDir?: string;
  config?: Record<string, unknown>;
  parts: PartDefinition[];
  disabledParts?: string[];
  signal?: AbortSignal;
  getSessionFeed?: (sessionId: string) => LiveActivityEntry[];
  getHostSessionTurnState?: (sessionId: string) => "running" | "idle" | "unknown";
  readHumanMessages?: (sessionId: string, sinceIso?: string, maxChars?: number) => Promise<Array<{ at: string; text: string }>>;
}

export async function createKernel(opts: CreateKernelOptions): Promise<KernelRuntime> {
  const ownController = new AbortController();
  const signal = opts.signal ?? ownController.signal;
  const timeline = new TimelineStore(
    opts.timelinePath ?? join(opts.workspaceDir, ".workbench", "timeline.jsonl"),
  );

  const panels = new Map<string, PanelProvider>();
  const roles = new Map<string, RoleProvider>();
  const roleToolGrants = new Map<string, RoleToolGrant>();
  const runtimes = new Map<string, AgentRuntimeDriver>();
  const isolations = new Map<string, IsolationDriver>();
  const knowledge = new Map<string, KnowledgeSource>();
  const tools = new Map<string, WorkbenchToolDef>();
  const stateContributors = new Map<string, () => unknown>();
  const routes = new Map<string, { handler: RouteHandler; kind?: "exact" | "prefix" }>();
  const toolResultHooks = new Set<ToolResultHook>();
  const workerPrepHooks = new Set<WorkerPrepHook>();
  const finalizeHooks = new Set<TicketFinalizeHook>();
  const bootMemoryProviders: Array<() => Promise<string>> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const normalizeGrant = (raw: unknown): RoleToolGrant | null => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || !Array.isArray(rec.roles) || !Array.isArray(rec.allow)) return null;
    const grantRoles = [...new Set(rec.roles.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))];
    const grantAllow = [...new Set(rec.allow.filter((v): v is string => typeof v === "string").map((v) => v.trim()).filter(Boolean))];
    if (grantRoles.length === 0) return null;
    return { id, roles: grantRoles, allow: grantAllow };
  };

  if (Array.isArray(opts.config?.roleToolGrants)) {
    for (const rawGrant of opts.config.roleToolGrants) {
      const normalized = normalizeGrant(rawGrant);
      if (normalized) roleToolGrants.set(normalized.id, normalized);
    }
  }

  signal.addEventListener("abort", () => {
    listeners.clear();
    toolResultHooks.clear();
    workerPrepHooks.clear();
    finalizeHooks.clear();
    bootMemoryProviders.length = 0;
  }, { once: true });

  const chassis: WorkbenchChassis = {
    signal,
    timeline,
    registerPanel: (p) => panels.set(p.id, p),
    unregisterPanel: (panelId) => { panels.delete(panelId); },
    registerRole: (r) => roles.set(r.id, r),
    unregisterRole: (roleId) => { roles.delete(roleId); },
    registerRoleToolGrant: (grant) => {
      const normalized = normalizeGrant(grant);
      if (normalized) roleToolGrants.set(normalized.id, normalized);
    },
    unregisterRoleToolGrant: (grantId) => {
      if (typeof grantId === "string" && grantId.trim()) roleToolGrants.delete(grantId.trim());
    },
    getRoleToolGrants: () => [...roleToolGrants.values()].map((g) => ({ ...g, roles: [...g.roles], allow: [...g.allow] })),
    registerRuntime: (d) => runtimes.set(d.id, d),
    registerIsolation: (d) => isolations.set(d.id, d),
    registerKnowledge: (k) => knowledge.set(k.id, k),
    registerTool: (t) => tools.set(t.name, t),
    unregisterTool: (name) => { tools.delete(name); },
    contributeState: (key, fn) => {
      if (key.trim() && typeof fn === "function") stateContributors.set(key.trim(), fn);
    },
    uncontributeState: (key) => { stateContributors.delete(key.trim()); },
    getStateContributions: () => Object.fromEntries(stateContributors.entries()),
    registerRoute: (suffix, handler, opts) => {
      const clean = suffix.startsWith("/") ? suffix : `/${suffix}`;
      if (clean.length > 1 && typeof handler === "function") {
        routes.set(clean, { handler, ...(opts?.kind ? { kind: opts.kind } : {}) });
      }
    },
    unregisterRoute: (suffix) => {
      const clean = suffix.startsWith("/") ? suffix : `/${suffix}`;
      routes.delete(clean);
    },
    getRoutes: (): RegisteredRoute[] =>
      [...routes.entries()].map(([suffix, entry]) => ({ suffix, handler: entry.handler, ...(entry.kind ? { kind: entry.kind } : {}) })),
    onToolResult: (hook) => {
      if (signal.aborted) return () => {};
      toolResultHooks.add(hook);
      return () => toolResultHooks.delete(hook);
    },
    getToolResultHooks: () => [...toolResultHooks],
    onPrepareWorker: (hook) => {
      if (signal.aborted) return () => {};
      workerPrepHooks.add(hook);
      return () => workerPrepHooks.delete(hook);
    },
    getWorkerPrepHooks: () => [...workerPrepHooks],
    onFinalizeTicket: (hook) => {
      if (signal.aborted) return () => {};
      finalizeHooks.add(hook);
      return () => finalizeHooks.delete(hook);
    },
    getFinalizeTicketHooks: () => [...finalizeHooks],
    contributeBootMemory: (provider) => {
      if (!signal.aborted && typeof provider === "function") bootMemoryProviders.push(provider);
    },
    getBootMemory: async () => {
      const blocks: string[] = [];
      for (const provider of bootMemoryProviders) {
        try {
          const text = (await provider()).trim();
          if (text) blocks.push(text);
        } catch {
          // Isolate boot memory provider failures.
        }
      }
      return blocks.join("\n\n");
    },
    ...(opts.getSessionFeed ? { getSessionFeed: opts.getSessionFeed } : {}),
    ...(opts.getHostSessionTurnState ? { getHostSessionTurnState: opts.getHostSessionTurnState } : {}),
    ...(opts.readHumanMessages ? { readHumanMessages: opts.readHumanMessages } : {}),
    emit: (event, payload) => {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    on: (event, listener) => {
      if (signal.aborted) return () => {};
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => set?.delete(listener);
    },
    getPanels: () => [...panels.values()],
    getRoles: () => [...roles.values()],
    getRuntimes: () => [...runtimes.values()],
    getIsolations: () => [...isolations.values()],
    getKnowledgeSources: () => [...knowledge.values()],
    getTools: () => [...tools.values()],
  };

  const env: PartEnv = {
    workspaceDir: opts.workspaceDir,
    homeDir: resolveWorkbenchHome(opts.homeDir),
    config: opts.config ?? {},
  };

  const disabled = new Set(opts.disabledParts ?? []);
  const reports: MountedPartReport[] = [];

  for (const part of opts.parts) {
    const meta = {
      id: part.id,
      name: part.name,
      summary: part.summary,
      requires: part.requires,
      provides: part.provides,
      standalone: part.standalone,
    };
    if (disabled.has(part.id)) {
      reports.push({ ...meta, status: "disabled" });
      continue;
    }
    const ready = part.isReady ? await part.isReady(env) : true;
    if (!ready) {
      reports.push({ ...meta, status: "not-ready" });
      continue;
    }
    await part.mount(chassis, env);
    reports.push({ ...meta, status: "active" });
  }

  const inferActorCategory = (actor?: string): "coordinator" | "worker" | "qa" | "" => {
    const clean = typeof actor === "string" ? actor.trim().replace(/^@+/, "").toLowerCase() : "";
    if (!clean) return "";
    if (clean === "coordinator" || clean.startsWith("coordinator")) return "coordinator";
    if (clean === "worker" || clean.startsWith("worker")) return "worker";
    if (clean === "qa" || clean.startsWith("qa")) return "qa";
    return "";
  };

  const resolveEffectiveRoleTools = (roleId: string): { allow?: string[]; deny?: string[] } => {
    const chain: RoleProvider[] = [];
    const seen = new Set<string>();
    let cur: RoleProvider | undefined = roles.get(roleId);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.extends ? roles.get(cur.extends) : undefined;
    }
    const allowSet = new Set<string>();
    const denySet = new Set<string>();
    let hasAllow = false;
    for (const item of chain) {
      if (item.tools?.allow) {
        hasAllow = true;
        for (const t of item.tools.allow) allowSet.add(t);
      }
      if (item.tools?.deny) {
        for (const t of item.tools.deny) denySet.add(t);
      }
    }
    return { ...(hasAllow ? { allow: [...allowSet] } : {}), ...(denySet.size > 0 ? { deny: [...denySet] } : {}) };
  };

  const matchesGrantPattern = (toolName: string, pattern: string): boolean => {
    const pat = pattern.trim();
    return Boolean(pat) && (pat === toolName || (pat.endsWith("*") && pat.length > 1 && toolName.startsWith(pat.slice(0, -1))));
  };

  const roleInheritsBuiltinAllow = (roleId: string): boolean => {
    const direct = roles.get(roleId);
    if (!direct) return false;
    if ((direct as RoleProvider & { builtin?: boolean }).builtin === true) return true;
    if (Array.isArray(direct.tools?.allow)) return false;
    const seen = new Set<string>([direct.id]);
    let cur = direct.extends ? roles.get(direct.extends) : undefined;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if ((cur as RoleProvider & { builtin?: boolean }).builtin === true) return true;
      cur = cur.extends ? roles.get(cur.extends) : undefined;
    }
    return false;
  };

  return {
    async handleTool(name, args, callCtx) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Unknown workbench tool: ${name}`);
      const hasExplicitRole = Boolean(callCtx && (callCtx.role !== undefined || callCtx.roleId !== undefined));
      const rawRole = typeof callCtx?.role === "string" ? callCtx.role.trim() : "";
      const rawRoleId = typeof callCtx?.roleId === "string" ? callCtx.roleId.trim() : "";
      const resolved = roles.get(rawRoleId || rawRole);
      const category =
        resolved?.category ??
        (rawRole === "coordinator" || rawRole === "worker" || rawRole === "qa" || rawRole === "chat"
          ? rawRole
          : rawRole.startsWith("worker.")
            ? "worker"
            : rawRole.startsWith("qa.")
              ? "qa"
              : rawRole.startsWith("coordinator.")
                ? "coordinator"
                : !hasExplicitRole
                  ? inferActorCategory(callCtx?.actor)
                  : "");
      if (hasExplicitRole) {
        const toolMatchesRole =
          tool.roles.length === 0 ||
          (Boolean(category) && tool.roles.includes(category as "coordinator" | "worker" | "qa")) ||
          Boolean(resolved && (tool.roles as string[]).includes(resolved.id));
        if (!toolMatchesRole) {
          throw new Error(`Tool "${name}" is not available to role "${rawRole || rawRoleId || "unbound"}"`);
        }
        if (resolved) {
          const policy = resolveEffectiveRoleTools(resolved.id);
          const isQuestionOpen = name === "wb_ticket" && (args?.action === "open_question" || args?.action === "defer");
          const inheritsBuiltin = roleInheritsBuiltinAllow(resolved.id);
          const builtinAutoAllow =
            inheritsBuiltin &&
            Array.isArray(tool.roles) &&
            (tool.roles.includes(resolved.category) || (tool.roles as string[]).includes(resolved.id)) &&
            !(policy.deny?.includes(name));
          const grantAllowed =
            Array.from(roleToolGrants.values()).some(
              (g) =>
                (g.roles.includes(resolved.id) || g.roles.includes(resolved.category)) &&
                g.allow.some((p) => matchesGrantPattern(name, p)),
            ) && !(policy.deny?.includes(name));
          if (
            !isQuestionOpen &&
            (policy.deny?.includes(name) || (policy.allow && !policy.allow.includes(name) && !builtinAutoAllow && !grantAllowed))
          ) {
            throw new Error(`Tool "${name}" is confined out of role "${resolved.id}"`);
          }
        }
      }
      return tool.execute(args, {
        actor: callCtx?.actor,
        role: category || callCtx?.role,
        ...(rawRoleId || resolved?.id ? { roleId: rawRoleId || resolved?.id } : {}),
        sessionId: callCtx?.sessionId,
        cwd: callCtx?.cwd,
        workspaceDir: opts.workspaceDir,
      });
    },
    listParts: () => reports.map((r) => ({ ...r })),
    getChassis: () => chassis,
    async dispose() {
      if (!opts.signal && !ownController.signal.aborted) ownController.abort();
      listeners.clear();
      tools.clear();
      panels.clear();
      roles.clear();
      roleToolGrants.clear();
      runtimes.clear();
      isolations.clear();
      knowledge.clear();
      stateContributors.clear();
      routes.clear();
    },
  };
}
