import { homedir } from "node:os";
import { join, resolve } from "node:path";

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
