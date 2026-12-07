// core/dsh-home.ts
import { homedir } from "node:os";
import { join, resolve } from "node:path";
var WORKBENCH_DIR_NAME = ".workbench";
function resolveDshRoot(env = process.env) {
  const explicit = env.DSH_HOME?.trim();
  return explicit ? resolve(explicit) : join(homedir(), ".dsh");
}
function resolveWorkbenchHome(explicitHome, env = process.env) {
  if (explicitHome?.trim()) return resolve(explicitHome.trim());
  const fromEnv = env.DSH_WORKBENCH_HOME?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(resolveDshRoot(env), "workbench-v2");
}
function resolveWorkbenchDir(workspaceDir) {
  return join(resolve(workspaceDir), WORKBENCH_DIR_NAME);
}
function resolveBlueprintPath(workspaceDir) {
  return join(resolveWorkbenchDir(workspaceDir), "blueprint.json");
}
function resolveTicketsRoot(workspaceDir) {
  return join(resolveWorkbenchDir(workspaceDir), "tickets");
}
function resolvePreviewDir(workspaceDir) {
  return join(resolveWorkbenchDir(workspaceDir), "preview");
}
function resolvePreviewIndexPath(workspaceDir) {
  return join(resolvePreviewDir(workspaceDir), "versions.json");
}
export {
  WORKBENCH_DIR_NAME,
  resolveBlueprintPath,
  resolveDshRoot,
  resolvePreviewDir,
  resolvePreviewIndexPath,
  resolveTicketsRoot,
  resolveWorkbenchDir,
  resolveWorkbenchHome
};
