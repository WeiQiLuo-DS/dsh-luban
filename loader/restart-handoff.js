/**
 * Restart handoff recovery for the static shell.
 *
 * The external no-steal script writes `restart-handoff.json` before it kills this process and
 * flips it to `ready` once the new endpoint answers. A process that boots while the file is
 * still `starting`/`ready` is the restarted instance: restore the parts the human had on,
 * rebind the project/coordinator, record one `host.reloaded` timeline event, and mark the file
 * `completed` so a later boot never replays it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { readUserConfig, writeUserConfig } from "./host-config.js";

export const HANDOFF_MAX_AGE_MS = 15 * 60 * 1000;

export function handoffFilePath(workbenchHome) {
  return join(workbenchHome, "restart-handoff.json");
}

function writeJsonNoBom(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

export function readHandoff(filePath) {
  try {
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, error: "not-an-object" };
    return { ok: true, data };
  } catch {
    return { ok: false, error: "missing-or-invalid" };
  }
}

/** Only a real leftover of a crashed/finished restart may be replayed; staleness is refused. */
export function decideRecovery(data, nowMs = Date.now()) {
  if (!data || typeof data !== "object") return { ok: false, reason: "missing" };
  if (data.phase === "completed") return { ok: false, reason: "already-completed" };
  if (data.phase === "failed") return { ok: false, reason: "failed-restart" };
  if (data.phase !== "starting" && data.phase !== "ready") return { ok: false, reason: `phase:${String(data.phase)}` };
  if (typeof data.runId !== "string" || !data.runId.trim()) return { ok: false, reason: "no-run-id" };
  if (typeof data.workspaceDir !== "string" || !data.workspaceDir.trim()) return { ok: false, reason: "no-workspace" };
  if (!isAbsolute(data.workspaceDir.trim())) return { ok: false, reason: "relative-workspace" };
  const requestedAt = Date.parse(String(data.requestedAt ?? ""));
  if (!Number.isFinite(requestedAt)) return { ok: false, reason: "bad-requested-at" };
  const age = nowMs - requestedAt;
  if (age < -60_000) return { ok: false, reason: "requested-at-in-future" };
  if (age > HANDOFF_MAX_AGE_MS) return { ok: false, reason: "stale" };
  return { ok: true, reason: "pending" };
}

export function markHandoffCompleted(filePath, data, now = new Date()) {
  const next = { ...data, phase: "completed", completedAt: now.toISOString() };
  writeJsonNoBom(filePath, next);
  return next;
}

/**
 * Execute the recovery once. Every side effect is a dependency so this stays testable and the
 * caller keeps ownership of pooling/binding.
 */
export async function recoverRestartHandoff({ workbenchHome, configPath, nowMs = Date.now(), deps = {} }) {
  const filePath = handoffFilePath(workbenchHome);
  const read = readHandoff(filePath);
  if (!read.ok) return { recovered: false, reason: read.error };
  const decision = decideRecovery(read.data, nowMs);
  if (!decision.ok) return { recovered: false, reason: decision.reason };
  const handoff = read.data;

  const existsDir = typeof deps.existsDir === "function" ? deps.existsDir : (dir) => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  const workspaceDir = existsDir(handoff.workspaceDir) ? handoff.workspaceDir : null;
  const enableParts = Array.isArray(handoff.enableParts)
    ? handoff.enableParts.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim())
    : [];

  // 1. The human had these parts on before the restart; put them back and hot-load.
  const current = readUserConfig(configPath);
  const disabled = new Set(current.disabledParts);
  const before = disabled.size;
  for (const id of enableParts) disabled.delete(id);
  const nextConfig = { ...current, disabledParts: [...disabled] };
  const partsChanged = disabled.size !== before;
  if (partsChanged) writeUserConfig(configPath, nextConfig);
  if (typeof deps.reloadAll === "function") await deps.reloadAll(nextConfig);

  // 2. Rebind the project and the coordinator session that was driving it.
  if (workspaceDir && typeof deps.setActiveWorkspaceDir === "function") deps.setActiveWorkspaceDir(workspaceDir);
  let bind = { ok: false, skipped: true };
  if (workspaceDir && handoff.coordinatorSessionId && typeof deps.bindProject === "function") {
    try {
      bind = await deps.bindProject({
        sessionId: handoff.coordinatorSessionId,
        workspaceDir,
        force: true,
      });
    } catch (error) {
      bind = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // 3. One wake-up event so the coordinator knows the host came back.
  const summary = `静默重启完成 · 恢复零件 ${enableParts.length} 个 · 主控 ${handoff.coordinatorSessionId ?? "未指定"}`;
  try {
    const kernel = typeof deps.getKernel === "function" ? deps.getKernel() : null;
    const chassis = kernel?.getChassis?.();
    chassis?.timeline?.append?.({ kind: "system", topic: "host.reloaded", actor: "host-reloader", summary });
    chassis?.emit?.("reload.status", { event: "reload.status", phase: "idle", recovered: true, runId: handoff.runId, at: new Date(nowMs).toISOString() });
  } catch {
    // The restart itself already succeeded; a missing timeline must not undo it.
  }

  // 4. Never replay: mark the file done.
  markHandoffCompleted(filePath, handoff, new Date(nowMs));
  return {
    recovered: true,
    runId: handoff.runId,
    workspaceDir,
    enableParts,
    partsChanged,
    bound: bind?.ok === true,
    summary,
  };
}
