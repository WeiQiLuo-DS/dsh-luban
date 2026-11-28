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
import { overlayDrawerPart, mountWebServerBridge } from "../parts/overlay-drawer/index.ts";
import { virtualCursorsPart } from "../parts/virtual-cursors/index.ts";

/** Canonical 11 zero-coupling parts assembled on the v2 chassis. */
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
  overlayDrawerPart,
  virtualCursorsPart,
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

export interface WorkbenchKernel extends KernelRuntime {
  attachWebServer: (webServer: Parameters<typeof mountWebServerBridge>[0]) => { paths: string[]; dispose: () => void };
  confineAgent: (agent: Parameters<typeof applyRoleConfinement>[0], roleId: string) => ReturnType<typeof applyRoleConfinement>;
  buildPulse: (actor: string, now?: Date) => string;
}

export async function bootKernel(opts: BootKernelOptions): Promise<WorkbenchKernel> {
  const { parts, sessionId, model, runtimes, sessionRuntime, ...createOptions } = opts;
  const config: Record<string, unknown> = { ...(createOptions.config ?? {}) };
  if (sessionRuntime) config.sessionRuntime = sessionRuntime;
  if (model) config.model = model;
  const kernel = await createKernel({
    ...createOptions,
    config,
    parts: parts ?? ALL_PARTS,
  });
  const chassis = kernel.getChassis();
  for (const runtime of runtimes ?? []) chassis.registerRuntime?.(runtime);
  const orchestrator = getSessionOrchestrator(chassis);
  const injected = (typeof sessionId === "string" ? sessionId.trim() : "") || injectedSessionId(config);
  if (orchestrator && injected) {
    try {
      await orchestrator.ensure({ sessionId: injected, ...(model ? { model } : {}) });
    } catch {
      // Orchestration is best-effort at boot: the engine already records its own failures.
    }
  }
  const pulseTracker = new TemporalPulseTracker(chassis.timeline);

  return {
    ...kernel,
    attachWebServer(webServer) {
      return mountWebServerBridge(webServer, {
        getState: () => ({
          panels: chassis.getPanels().map((p) => ({ id: p.id, title: p.title, group: p.group, icon: p.icon, whenToShow: p.whenToShow })),
          parts: kernel.listParts(),
          roles: chassis.getRoles().map((r) => ({ id: r.id, name: r.name, category: r.category, icon: r.icon, color: r.color })),
          timelineTail: chassis.timeline.readAll().slice(-40),
        }),
        handleSurface: (body) => kernel.handleTool("wb_surface", body, { actor: "ui", role: "coordinator" }),
        listParts: () => kernel.listParts(),
        onEvent: (listener: (event: string, payload: unknown) => void) => {
          const events = ["surface.changed", "agent.cursor", "ticket.draft.field", "agent.sync", "ticket.intervene", "qa.reviewed", "session.rotated", "session.bound", "session.spawned", "session.failed"];
          const offs = events.map((ev) => chassis.on(ev, (payload) => listener(ev, payload)));
          return () => { for (const off of offs) off(); };
        },
        signal: chassis.signal,
      });
    },
    confineAgent(agent, roleId) {
      const resolved = resolveRole(roleId, chassis.getRoles());
      return applyRoleConfinement(agent, resolved);
    },
    buildPulse(actor, now) {
      return pulseTracker.buildPulse(actor, now);
    },
  };
}
