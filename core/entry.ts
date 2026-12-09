import { createKernel } from "./kernel.ts";
import type { CreateKernelOptions } from "./kernel.ts";
import type {
  AgentRuntimeDriver,
  KernelRuntime,
  PartDefinition,
  RegisteredRoute,
  RoleProvider,
  ToolGuardContext,
  ToolResultContext,
} from "./contracts.ts";
import { worktreeIsolationPart } from "../parts/worktree-isolation/index.ts";
import { pythonRuntimePart } from "../parts/python-runtime/index.ts";
import { knowledgeVaultPart } from "../parts/knowledge-vault/index.ts";
import { temporalPulsePart } from "../parts/temporal-pulse/index.ts";
import { roleConfinementPart, BUILTIN_ROLES, resolveRole, applyRoleConfinement } from "../parts/role-confinement/index.ts";
import { blueprintBoardPart } from "../parts/blueprint-board/index.ts";
import { blackboxQaPart } from "../parts/blackbox-qa/index.ts";
import {
  getSessionOrchestrator,
  injectedSessionId,
  sessionOrchestratorPart,
} from "../parts/session-orchestrator/index.ts";
import { dropinPartsPart, getDropinRegistry } from "../parts/dropin-parts/index.ts";
import { executionGuardPart, getExecutionGuard } from "../parts/execution-guard/index.ts";
import { overlayDrawerPart, mountWebServerBridge, setActiveSurfaceClients } from "../parts/overlay-drawer/index.ts";
import type { BridgeDeps } from "../parts/overlay-drawer/index.ts";
import { virtualCursorsPart } from "../parts/virtual-cursors/index.ts";
import { externalRouterPart, getExternalRouterHub } from "../parts/external-router/index.ts";
import type { RegisteredLlmAdapterEntry } from "../parts/external-router/index.ts";
import { clientBridgePart } from "../parts/client-bridge/index.ts";
import { hostReloaderPart } from "../parts/host-reloader/index.ts";
import { remoteCommanderPart } from "../parts/remote-commander/index.ts";
import { buildPreExecuteCursor, cursorEventFor, wrapToolResultContexts } from "./pulse-hooks.ts";
import type { PreExecuteCursorInput, PreExecuteCursorResult } from "./pulse-hooks.ts";
import { readClientBundle, readClientBundleHash } from "./client-bundle.ts";

/** Canonical 16 zero-coupling parts assembled on the v2 chassis. */
export const ALL_PARTS: PartDefinition[] = [
  worktreeIsolationPart,
  pythonRuntimePart,
  knowledgeVaultPart,
  temporalPulsePart,
  roleConfinementPart,
  blueprintBoardPart,
  blackboxQaPart,
  sessionOrchestratorPart,
  dropinPartsPart,
  executionGuardPart,
  overlayDrawerPart,
  virtualCursorsPart,
  externalRouterPart,
  clientBridgePart,
  hostReloaderPart,
  remoteCommanderPart,
];

const BRIDGE_EVENTS = [
  "surface.changed",
  "surface.cursor",
  "surface.draft",
  "agent.cursor",
  "agent.sync",
  "ticket.dispatched",
  "ticket.released",
  "ticket.submitted",
  "ticket.completed",
  "ticket.reworked",
  "ticket.intervene",
  "question.opened",
  "question.resolved",
  "worktree.merged",
  "worktree.conflict",
  "qa.reviewed",
  "plan.drafted",
  "blueprint.updated",
  "preview.updated",
  "preview.approved",
  "coordinator.wake",
  "session.bound",
  "session.spawned",
  "session.failed",
  "dropin.changed",
  "bridge.updated",
  "offpeak.updated",
  "role.updated",
  "client.reload",
  "reload.status",
  "reload.recovered",
  "remote.updated",
  "remote.notify",
  "mobile.updated",
  "coordinator.reincarnated",
];

export interface BootKernelOptions extends Omit<CreateKernelOptions, "parts"> {
  parts?: PartDefinition[];
  /** Host-injected session id: session created / project opened. */
  sessionId?: string;
  /** Host's current model; inherited only by roles without an explicit runtime.model. */
  model?: RoleProvider["runtime"]["model"];
  /** Extra generic runtimes registered before the first ensure. */
  runtimes?: AgentRuntimeDriver[];
  /** Optional host runtime behind the built-in session driver. */
  sessionRuntime?: AgentRuntimeDriver;
}

export type WebServerExtraHandlers = Partial<BridgeDeps>;

export interface WorkbenchKernel extends KernelRuntime {
  workspaceDir: string;
  getState: () => Record<string, unknown>;
  getRoutes: () => RegisteredRoute[];
  subscribeBridgeEvents: (listener: (event: string, payload: unknown) => void) => () => void;
  setActiveClients: (count: number) => void;
  attachWebServer: (
    webServer: Parameters<typeof mountWebServerBridge>[0],
    extra?: WebServerExtraHandlers,
  ) => { paths: string[]; dispose: () => void };
  confineAgent: (agent: Parameters<typeof applyRoleConfinement>[0], roleId: string) => ReturnType<typeof applyRoleConfinement>;
  resolveRoleForSession: (sessionId: string) => RoleProvider | undefined;
  checkToolCall: (
    sessionId: string,
    toolName: string,
    args?: Record<string, unknown>,
    guardCtx?: ToolGuardContext,
  ) => Promise<{ allow: boolean; rule?: string; mode?: string; reason?: string }>;
  collectToolResultContexts: (ctx: ToolResultContext) => Promise<string[]>;
  /** Hot-updatable pre-execute decision (activity record + cursor payload), null when unbound. */
  buildPreExecuteCursor: (input: PreExecuteCursorInput) => PreExecuteCursorResult | null;
  /** Hot-updatable v4 wrapper for synthetic tool-result messages. */
  wrapToolResultContexts: (extras: string[]) => { additionalContexts: unknown[] };
  getOrchestrator: () => ReturnType<typeof getSessionOrchestrator>;
  getBootMemory: () => Promise<string>;
  getLlmAdapters: () => RegisteredLlmAdapterEntry[];
  /** Disk hash of the built browser bundle (drives /config and /state staleness detection). */
  getClientBundleHash: () => string;
  refreshExternalModels?: (profileId?: string) => Promise<Record<string, number>>;
  seedDropinExamples: () => string[];
}

export async function bootKernel(opts: BootKernelOptions): Promise<WorkbenchKernel> {
  const { parts, sessionId, model, runtimes, sessionRuntime, ...createOptions } = opts;
  const config: Record<string, unknown> = { ...(createOptions.config ?? {}) };
  if (sessionRuntime) config.sessionRuntime = sessionRuntime;
  if (model) config.model = model;
  if (createOptions.disabledParts && !config.disabledParts) config.disabledParts = createOptions.disabledParts;

  const kernel = await createKernel({
    ...createOptions,
    config,
    parts: parts ?? ALL_PARTS,
  });
  const chassis = kernel.getChassis();

  // Apply optional per-role model overrides configured by the human in Settings
  const roleModels = config.roleModels;
  if (roleModels && typeof roleModels === "object" && !Array.isArray(roleModels)) {
    for (const role of chassis.getRoles()) {
      const override = (roleModels as Record<string, unknown>)[role.id];
      if (override && typeof override === "object" && typeof (override as { model?: unknown }).model === "string") {
        const m = override as NonNullable<RoleProvider["runtime"]["model"]>;
        if (m.model.trim()) {
          chassis.registerRole({ ...role, runtime: { ...role.runtime, model: { ...m, model: m.model.trim() } } });
        }
      }
    }
  }

  for (const runtime of runtimes ?? []) chassis.registerRuntime?.(runtime);
  const orchestrator = getSessionOrchestrator(chassis);
  const dropin = getDropinRegistry(chassis);
  const injected = (typeof sessionId === "string" ? sessionId.trim() : "") || injectedSessionId(config);
  if (orchestrator && injected) {
    try {
      await orchestrator.ensure({ sessionId: injected, ...(model ? { model } : {}) });
    } catch {
      // Best-effort at boot; failures are recorded by orchestrator.
    }
  }

  const listAllParts = () => {
    const builtIn = kernel.listParts();
    const extras = dropin ? dropin.list() : [];
    const seen = new Set(builtIn.map((p) => p.id));
    return [...builtIn, ...extras.filter((p) => !seen.has(p.id))];
  };

  const pluginPanelView = (p: (typeof ALL_PARTS extends never ? never : ReturnType<typeof chassis.getPanels>[number])): Record<string, string> | undefined => {
    if (p.group !== "plugin" || p.id === "client-bridge" || p.id === "remote-commander" || typeof p.render !== "function") return undefined;
    try {
      const res = p.render({ workspaceDir: opts.workspaceDir });
      if (typeof res === "string" && res.trim()) return { text: res.slice(0, 65536) };
      if (!res || typeof res !== "object") return undefined;
      const r = res as Record<string, unknown>;
      const view: Record<string, string> = {};
      for (const k of ["url", "html", "text"] as const) {
        if (typeof r[k] === "string" && r[k].trim()) view[k] = r[k].slice(0, 65536);
      }
      return Object.keys(view).length > 0 ? view : undefined;
    } catch { return undefined; }
  };

  const getState = (): Record<string, unknown> => {
    const contributed: Record<string, unknown> = {};
    for (const [key, fn] of Object.entries(chassis.getStateContributions?.() ?? {})) {
      try {
        contributed[key] = fn();
      } catch {
        // Isolate individual part state failures.
      }
    }
    return {
      ...contributed,
      workspaceDir: opts.workspaceDir,
      panels: chassis.getPanels().map((p) => {
        const view = pluginPanelView(p);
        return {
          id: p.id,
          title: p.title,
          group: p.group,
          icon: p.icon,
          whenToShow: p.whenToShow,
          ...(typeof p.entryUrl === "string" && p.entryUrl.trim() ? { entryUrl: p.entryUrl.trim() } : {}),
          ...(view ? { view } : {}),
          ...(p.defaultSize ? { size: p.defaultSize } : {}),
        };
      }),
      parts: listAllParts(),
      tools: chassis.getTools().map((t) => ({
        name: t.name,
        description: t.description,
        roles: t.roles,
        parameters: t.parameters,
      })),
      roles: chassis.getRoles().map((r) => ({
        id: r.id,
        name: r.name,
        category: r.category,
        icon: r.icon,
        color: r.color,
        model: r.runtime.model ?? null,
        ...(r.extends ? { extends: r.extends } : {}),
        isolation: r.runtime.isolation,
        preCheck: r.runtime.preCheck ?? [],
        tools: r.tools,
        workflowSteps: r.workflowSteps ?? [],
        knowledgeMounts: r.knowledgeMounts ?? [],
        qaHint: r.qaHint,
        skipQa: Boolean(r.skipQa),
        builtin: BUILTIN_ROLES.some((builtin) => builtin.id === r.id),
      })),
      sessions: orchestrator ? orchestrator.snapshot().sessions : {},
      coordinatorSessionId: orchestrator?.snapshot().hostSessionId ?? null,
      timelineTail: chassis.timeline.readAll().slice(-40),
    };
  };

  const subscribeBridgeEvents = (listener: (event: string, payload: unknown) => void): (() => void) => {
    const offs = BRIDGE_EVENTS.map((ev) => chassis.on(ev, (payload) => listener(ev, payload)));
    return () => {
      for (const off of offs) off();
    };
  };

  const getRoutes = (): RegisteredRoute[] => chassis.getRoutes?.() ?? [];
  const pkgRoot = typeof config.pkgRoot === "string" ? config.pkgRoot.trim() : "";
  const lastExternalCursorAt = new Map<string, number>();

  const handleToolWithCursor: KernelRuntime["handleTool"] = async (name, args, callCtx) => {
    // Native DSH sessions emit cursors via loader tools/pre-execute (which carries a bound sessionId).
    // External / ACP MCP / CLI calls arrive without a native bound sessionId and emit their cursor here.
    const sid = typeof callCtx?.sessionId === "string" ? callCtx.sessionId.trim() : "";
    const isNativeBound = Boolean(sid && orchestrator?.snapshot().sessions[sid]);
    if (!isNativeBound) {
      const rawRole = typeof callCtx?.role === "string" ? callCtx.role.trim() : "";
      const roles = chassis.getRoles();
      const matchedRole =
        roles.find((r) => r.id === rawRole) ??
        roles.find((r) => r.category === rawRole) ??
        (rawRole ? undefined : roles.find((r) => r.id === "coordinator"));
      if (matchedRole) {
        const cursor = cursorEventFor(
          name,
          args && typeof args === "object" ? (args as Record<string, unknown>) : {},
          { id: matchedRole.id, name: matchedRole.name },
        );
        if (cursor) {
          const agentKey = (typeof callCtx?.actor === "string" && callCtx.actor.trim()) || matchedRole.id;
          const nowMs = Date.now();
          if (nowMs - (lastExternalCursorAt.get(agentKey) ?? 0) >= 400) {
            lastExternalCursorAt.set(agentKey, nowMs);
            chassis.emit("agent.cursor", { ...cursor, agent: agentKey, at: new Date().toISOString() });
          }
        }
      }
    }
    return kernel.handleTool(name, args, callCtx);
  };

  return {
    ...kernel,
    handleTool: handleToolWithCursor,
    workspaceDir: opts.workspaceDir,
    listParts: listAllParts,
    getState,
    getRoutes,
    subscribeBridgeEvents,
    setActiveClients: (count) => setActiveSurfaceClients(chassis, count),
    attachWebServer(webServer, extra = {}) {
      setActiveSurfaceClients(chassis, 0);
      return mountWebServerBridge(webServer, {
        getState: extra.getState ?? (() => getState()),
        handleSurface: extra.handleSurface ?? ((body) => handleToolWithCursor("wb_surface", body, { actor: "ui", role: "coordinator" })),
        listParts: extra.listParts ?? listAllParts,
        onClientsChanged: extra.onClientsChanged ?? ((count) => setActiveSurfaceClients(chassis, count)),
        onEvent: extra.onEvent ?? subscribeBridgeEvents,
        resolveWorkspaceKey: extra.resolveWorkspaceKey,
        extraRoutes: extra.extraRoutes ?? getRoutes,
        signal: extra.signal ?? chassis.signal,
        invokeTool: extra.invokeTool ?? (async (body) => {
          const name = typeof body.name === "string" ? body.name : "";
          const args = body.args && typeof body.args === "object" ? (body.args as Record<string, unknown>) : {};
          const actor = typeof body.actor === "string" ? body.actor : "external";
          const role = typeof body.role === "string" ? body.role : undefined;
          return { ok: true, data: await handleToolWithCursor(name, args, { actor, role }) };
        }),
        togglePart: extra.togglePart,
        getConfig: extra.getConfig,
        updateConfig: extra.updateConfig,
        refreshModels: extra.refreshModels,
        bindProject: extra.bindProject,
        emitEvent: extra.emitEvent ?? ((event, payload) => chassis.emit(event, payload)),
        // Disk truth by default: `/client-bundle.js` + `/state.clientBundleHash` follow the built
        // artifact on disk, so no restart is needed to hand a page its newest UI code.
        clientBundle: extra.clientBundle ?? (() => readClientBundle(pkgRoot)),
        getClientBundleHash: extra.getClientBundleHash ?? (() => readClientBundleHash(pkgRoot)),
        reloadHost: extra.reloadHost,
      });
    },
    confineAgent(agent, roleId) {
      const resolved = resolveRole(roleId, chassis.getRoles());
      const extraAllowedTools = resolved.id === "coordinator"
        ? chassis.getTools().filter((t) => t.roles.includes("coordinator")).map((t) => t.name)
        : undefined;
      return applyRoleConfinement(agent, resolved, extraAllowedTools ? { extraAllowedTools } : undefined);
    },
    resolveRoleForSession(sid) {
      const binding = orchestrator?.snapshot().sessions[sid];
      if (!binding) return undefined;
      try {
        return resolveRole(binding.roleId, chassis.getRoles());
      } catch {
        return undefined;
      }
    },
    async checkToolCall(sid, toolName, args = {}, guardCtx) {
      const guard = getExecutionGuard(chassis) as
        | {
            checkToolCall: (
              sid: string,
              toolName: string,
              args?: Record<string, unknown>,
              ctx?: ToolGuardContext,
            ) => Promise<{ allow: boolean; rule?: string; mode?: string; reason?: string }>;
          }
        | undefined;
      if (!guard) return { allow: true };
      return guard.checkToolCall(sid, toolName, args, guardCtx);
    },
    async collectToolResultContexts(ctx) {
      const out: string[] = [];
      for (const hook of chassis.getToolResultHooks?.() ?? []) {
        try {
          const text = await hook(ctx);
          if (typeof text === "string" && text.trim()) out.push(text.trim());
        } catch {
          // Never break host tool execution due to a post-execute hook.
        }
      }
      return out;
    },
    buildPreExecuteCursor: (input) => buildPreExecuteCursor(input),
    wrapToolResultContexts: (extras) => wrapToolResultContexts(extras),
    getOrchestrator: () => orchestrator,
    getBootMemory: () => chassis.getBootMemory?.() ?? Promise.resolve(""),
    getLlmAdapters: () => getExternalRouterHub(chassis)?.getLlmAdapters() ?? [],
    getClientBundleHash: () => readClientBundleHash(pkgRoot),
    async refreshExternalModels(profileId) {
      const hub = getExternalRouterHub(chassis) as { refreshModels?: (id?: string) => Promise<Record<string, number>> } | undefined;
      return hub?.refreshModels ? hub.refreshModels(profileId) : {};
    },
    seedDropinExamples: () => (dropin ? dropin.seedExamples() : []),
  };
}
