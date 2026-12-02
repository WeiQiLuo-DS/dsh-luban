import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const WORKBENCH_DIR_NAME = ".workbench";

/** Resolve the host `.dsh` root directory, respecting custom `DSH_HOME` setups. */
export function resolveDshRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DSH_HOME?.trim();
  return explicit ? resolve(explicit) : join(homedir(), ".dsh");
}

/** Resolve the unified workbench home directory (`<DSH_HOME>/workbench-v2`). */
export function resolveWorkbenchHome(explicitHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicitHome?.trim()) return resolve(explicitHome.trim());
  const fromEnv = env.DSH_WORKBENCH_HOME?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(resolveDshRoot(env), "workbench-v2");
}

/** Resolve the hidden workspace control-plane directory (`<workspace>/.workbench`). */
export function resolveWorkbenchDir(workspaceDir: string): string {
  return join(resolve(workspaceDir), WORKBENCH_DIR_NAME);
}

/** Resolve the confirmed blueprint file (`<workspace>/.workbench/blueprint.json`). */
export function resolveBlueprintPath(workspaceDir: string): string {
  return join(resolveWorkbenchDir(workspaceDir), "blueprint.json");
}

/** Resolve the four-column ticket directory root (`<workspace>/.workbench/tickets`). */
export function resolveTicketsRoot(workspaceDir: string): string {
  return join(resolveWorkbenchDir(workspaceDir), "tickets");
}

/** Resolve the preview assets directory (`<workspace>/.workbench/preview`). */
export function resolvePreviewDir(workspaceDir: string): string {
  return join(resolveWorkbenchDir(workspaceDir), "preview");
}

/** Resolve the preview index manifest (`<workspace>/.workbench/preview/versions.json`). */
export function resolvePreviewIndexPath(workspaceDir: string): string {
  return join(resolvePreviewDir(workspaceDir), "versions.json");
}
