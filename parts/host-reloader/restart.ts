/**
 * The one place that performs a restart handoff: write the no-BOM JSON, then hand the same
 * plan to the external no-steal script as a detached process. No kill logic lives here —
 * the script owns that, after it re-validates the plan.
 */
import { handoffPath, launchPlanPath, writeRestartHandoff, type RestartHandoff } from "./handoff.ts";
import type { LaunchPlan } from "./launch-plan.ts";

export interface HandoffSeed {
  runId: string;
  workspaceDir: string;
  coordinatorSessionId: string | null;
  enableParts: string[];
  requestedAt: string;
  oldPid: number;
  planPath: string;
}

export function buildHandoff(seed: HandoffSeed): RestartHandoff {
  return {
    runId: seed.runId,
    phase: "starting",
    workspaceDir: seed.workspaceDir,
    coordinatorSessionId: seed.coordinatorSessionId,
    enableParts: [...seed.enableParts],
    requestedAt: seed.requestedAt,
    oldPid: seed.oldPid,
    planPath: seed.planPath,
  };
}

export function spawnCommand(plan: LaunchPlan, handoffFile: string, planPath: string): { command: string; args: string[] } {
  return {
    command: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      plan.scriptPath,
      "-PlanPath",
      planPath,
      "-HandoffPath",
      handoffFile,
      "-OwnerPid",
      String(plan.pid),
    ],
  };
}

export interface SilentRestartInput {
  plan: LaunchPlan;
  homeDir: string;
  workspaceDir: string;
  coordinatorSessionId: string | null;
  enableParts: string[];
  runId: string;
  now: number;
  spawnFn: (command: string, args: string[], options: Record<string, unknown>) => { pid?: number; unref?: () => void };
}

export interface SilentRestartOutcome {
  ok: boolean;
  phase: "restarting" | "failed";
  runId: string;
  error?: string;
  detail?: string;
  childPid?: number | null;
  handoffPath: string;
}

export function executeSilentRestart(input: SilentRestartInput): SilentRestartOutcome {
  const file = handoffPath(input.homeDir);
  const planPath = launchPlanPath(input.homeDir);
  const handoff = buildHandoff({
    runId: input.runId,
    workspaceDir: input.workspaceDir,
    coordinatorSessionId: input.coordinatorSessionId,
    enableParts: input.enableParts,
    requestedAt: new Date(input.now).toISOString(),
    oldPid: input.plan.pid,
    planPath,
  });
  writeRestartHandoff(file, handoff);
  const { command, args } = spawnCommand(input.plan, file, planPath);
  try {
    /* Never inherit a Node-injection env: the relaunched Electron must open its window, not
       behave like a plain Node interpreter (ELECTRON_RUN_AS_NODE makes exactly that happen). */
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    const child = input.spawnFn(command, args, { detached: true, stdio: "ignore", windowsHide: true, env });
    child.unref?.();
    return { ok: true, phase: "restarting", runId: input.runId, childPid: child.pid ?? null, handoffPath: file };
  } catch (error) {
    return {
      ok: false,
      phase: "failed",
      runId: input.runId,
      error: "spawn-failed",
      detail: error instanceof Error ? error.message : String(error),
      handoffPath: file,
    };
  }
}

export function writeDryRunPreview(opts: {
  plan: LaunchPlan;
  homeDir: string;
  workspaceDir: string;
  coordinatorSessionId: string | null;
  enableParts: string[];
  now: number;
  previewPath: string;
}): Record<string, unknown> {
  const handoff = buildHandoff({
    runId: `hr-preview-${opts.now}`,
    workspaceDir: opts.workspaceDir,
    coordinatorSessionId: opts.coordinatorSessionId,
    enableParts: opts.enableParts,
    requestedAt: new Date(opts.now).toISOString(),
    oldPid: opts.plan.pid,
    planPath: launchPlanPath(opts.homeDir),
  });
  const payload = {
    dryRun: true,
    wouldKillPid: opts.plan.pid,
    plan: opts.plan,
    handoff,
    spawnCommand: spawnCommand(opts.plan, handoffPath(opts.homeDir), launchPlanPath(opts.homeDir)),
    at: new Date(opts.now).toISOString(),
  };
  return payload;
}
