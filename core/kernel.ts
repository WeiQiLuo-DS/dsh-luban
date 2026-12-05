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
    registerRole: (r) => roles.set(r.id, r),
    unregisterRole: (roleId) => { roles.delete(roleId); },
    registerRuntime: (d) => runtimes.set(d.id, d),
    registerIsolation: (d) => isolations.set(d.id, d),
    registerKnowledge: (k) => knowledge.set(k.id, k),
    registerTool: (t) => tools.set(t.name, t),
    unregisterTool: (name) => { tools.delete(name); },
    contributeState: (key, fn) => {
      if (key.trim() && typeof fn === "function") stateContributors.set(key.trim(), fn);
    },
    getStateContributions: () => Object.fromEntries(stateContributors.entries()),
    registerRoute: (suffix, handler, opts) => {
      const clean = suffix.startsWith("/") ? suffix : `/${suffix}`;
      if (clean.length > 1 && typeof handler === "function") {
        routes.set(clean, { handler, ...(opts?.kind ? { kind: opts.kind } : {}) });
      }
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

  return {
    async handleTool(name, args, callCtx) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Unknown workbench tool: ${name}`);
      const role = callCtx?.role;
      if (role === "coordinator" || role === "worker" || role === "qa") {
        if (!tool.roles.includes(role)) {
          throw new Error(`Tool "${name}" is not available to role "${role}"`);
        }
      }
      return tool.execute(args, {
        actor: callCtx?.actor,
        role: callCtx?.role,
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
    },
  };
}
