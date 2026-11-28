import { createKernel } from "./kernel.ts";
import type { CreateKernelOptions } from "./kernel.ts";
import type { AgentRuntimeDriver, KernelRuntime, PartDefinition, RoleProvider } from "./contracts.ts";
import { worktreeIsolationPart } from "../parts/worktree-isolation/index.ts";
import { pythonRuntimePart } from "../parts/python-runtime/index.ts";
import { knowledgeVaultPart } from "../parts/knowledge-vault/index.ts";
import { temporalPulsePart, TemporalPulseTracker } from "../parts/temporal-pulse/index.ts";
import { roleConfinementPart, resolveRole, applyRoleConfinement } from "../parts/role-confinement/index.ts";
import { blueprintBoardPart } from "../parts/blueprint-board/index.ts";
import { blackboxQaPart } from "../parts/blackbox-qa/index.ts";
import { sessionRotationPart } from "../parts/session-rotation/index.ts";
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

/** Canonical 14 zero-coupling parts assembled on the v2 chassis. */
export const ALL_PARTS: PartDefinition[] = [
  worktreeIsolationPart,
  pythonRuntimePart,
  knowledgeVaultPart,
  temporalPulsePart,
  roleConfinementPart,
  blueprintBoardPart,
  blackboxQaPart,
  sessionRotationPart,
  sessionOrchestratorPart,
  dropinPartsPart,
  executionGuardPart,
  overlayDrawerPart,
  virtualCursorsPart,
  externalRouterPart,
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

export type WebServerExtraHandlers = Partial<
  Pick<BridgeDeps, "togglePart" | "getConfig" | "updateConfig" | "bindProject" | "invokeTool">
>;

export interface WorkbenchKernel extends KernelRuntime {
  workspaceDir: string;
  attachWebServer: (
    webServer: Parameters<typeof mountWebServerBridge>[0],
    extra?: WebServerExtraHandlers,
  ) => { paths: string[]; dispose: () => void };
  confineAgent: (agent: Parameters<typeof applyRoleConfinement>[0], roleId: string) => ReturnType<typeof applyRoleConfinement>;
  resolveRoleForSession: (sessionId: string) => RoleProvider | undefined;
  checkToolCall: (sessionId: string, toolName: string, args?: Record<string, unknown>) => Promise<{ allow: boolean; rule?: string; mode?: string; reason?: string }>;
  getOrchestrator: () => ReturnType<typeof getSessionOrchestrator>;
  getLlmAdapters: () => RegisteredLlmAdapterEntry[];
  seedDropinExamples: () => string[];
  buildPulse: (actor: string, now?: Date) => string;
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
  const pulseTracker = new TemporalPulseTracker(chassis.timeline);

  const listAllParts = () => {
    const builtIn = kernel.listParts();
    const extras = dropin ? dropin.list() : [];
    const seen = new Set(builtIn.map((p) => p.id));
    return [...builtIn, ...extras.filter((p) => !seen.has(p.id))];
  };

  return {
    ...kernel,
    workspaceDir: opts.workspaceDir,
    listParts: listAllParts,
    attachWebServer(webServer, extra = {}) {
      setActiveSurfaceClients(chassis, 0);
      return mountWebServerBridge(webServer, {
        getState: () => ({
          workspaceDir: opts.workspaceDir,
          panels: chassis.getPanels().map((p) => ({ id: p.id, title: p.title, group: p.group, icon: p.icon, whenToShow: p.whenToShow })),
          parts: listAllParts(),
          tools: chassis.getTools().map((t) => ({ name: t.name, description: t.description, roles: t.roles, parameters: t.parameters })),
          roles: chassis.getRoles().map((r) => ({ id: r.id, name: r.name, category: r.category, icon: r.icon, color: r.color, model: r.runtime.model ?? null })),
          sessions: orchestrator ? orchestrator.snapshot().sessions : {},
          timelineTail: chassis.timeline.readAll().slice(-40),
        }),
        handleSurface: (body) => kernel.handleTool("wb_surface", body, { actor: "ui", role: "coordinator" }),
        listParts: listAllParts,
        onClientsChanged: (count) => setActiveSurfaceClients(chassis, count),
        onEvent: (listener: (event: string, payload: unknown) => void) => {
          const events = ["surface.changed", "agent.cursor", "ticket.draft.field", "agent.sync", "ticket.intervene", "qa.reviewed", "session.rotated", "session.bound", "session.spawned", "session.failed"];
          const offs = events.map((ev) => chassis.on(ev, (payload) => listener(ev, payload)));
          return () => { for (const off of offs) off(); };
        },
        signal: chassis.signal,
        invokeTool: extra.invokeTool ?? (async (body) => {
          const name = typeof body.name === "string" ? body.name : "";
          const args = body.args && typeof body.args === "object" ? (body.args as Record<string, unknown>) : {};
          const actor = typeof body.actor === "string" ? body.actor : "external";
          const role = typeof body.role === "string" ? body.role : undefined;
          return { ok: true, data: await kernel.handleTool(name, args, { actor, role }) };
        }),
        togglePart: extra.togglePart,
        getConfig: extra.getConfig,
        updateConfig: extra.updateConfig,
        bindProject: extra.bindProject,
      });
    },
    confineAgent(agent, roleId) {
      const resolved = resolveRole(roleId, chassis.getRoles());
      return applyRoleConfinement(agent, resolved);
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
    async checkToolCall(sid, toolName, args = {}) {
      const guard = getExecutionGuard(chassis);
      if (!guard) return { allow: true };
      return guard.checkToolCall(sid, toolName, args);
    },
    getOrchestrator: () => orchestrator,
    getLlmAdapters: () => getExternalRouterHub(chassis)?.getLlmAdapters() ?? [],
    seedDropinExamples: () => (dropin ? dropin.seedExamples() : []),
    buildPulse(actor, now) {
      return pulseTracker.buildPulse(actor, now);
    },
  };
}
