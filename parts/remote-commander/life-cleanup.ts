/** Cleanup of orphan mobile-life-workspace test sessions & interactive mobile approval route. */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveDshRoot } from "../../core/contracts.ts";
import { resolveMobileApproval, type MobileApprovalDecision } from "../../core/remote-approval.ts";
import { sendJson, type ReqLike, type ResLike, type RouterDeps } from "./auth.ts";
import { LIFE_SESSION_TITLE } from "./life-session.ts";

const LEGACY_PRIMARY_LIFE_SESSION_ID = "session-23a627cb-6fad-4d2b-9c27-78d54fa9368f";

function encodeWorkspaceSessionDirName(dirPath: string): string {
  const normalized = dirPath.replace(/[\\/]+$/, "");
  const slug = normalized.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `--${slug}--`;
}

function findMatchingProjectSessionDirs(sessionsRoot: string, workspaceDir: string, suffixName: string): string[] {
  if (!existsSync(sessionsRoot)) return [];
  const exactName = encodeWorkspaceSessionDirName(workspaceDir).toLowerCase();
  const out: string[] = [];
  for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    if (lower === exactName || lower.endsWith(`-${suffixName}--`)) {
      out.push(join(sessionsRoot, entry.name));
    }
  }
  return out;
}

function listSessionDirsSorted(projectSessionsDirs: string[]): Array<{ id: string; dir: string; mtimeMs: number }> {
  const seen = new Set<string>();
  const items: Array<{ id: string; dir: string; mtimeMs: number }> = [];
  for (const projDir of projectSessionsDirs) {
    if (!existsSync(projDir)) continue;
    for (const entry of readdirSync(projDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      const full = join(projDir, entry.name);
      let mtimeMs = 0;
      try { mtimeMs = statSync(full).mtimeMs; } catch { mtimeMs = 0; }
      items.push({ id: entry.name, dir: full, mtimeMs });
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items;
}

export async function runLifeSessionCleanup(
  body: Record<string, unknown>,
  deps: RouterDeps,
): Promise<Record<string, unknown>> {
  const dshRoot = typeof body.dshRoot === "string" && body.dshRoot.trim() ? body.dshRoot.trim() : resolveDshRoot();
  const sessionsRoot = join(dshRoot, "sessions");
  const lifeWorkspaceDir = join(deps.homeDir, "mobile-life-workspace");
  const errandWorkspaceDir = join(deps.homeDir, "mobile-errand-tmp");
  const targetTitle = typeof body.title === "string" && body.title.trim() ? body.title.trim() : LIFE_SESSION_TITLE;

  const lifeProjDirs = findMatchingProjectSessionDirs(sessionsRoot, lifeWorkspaceDir, "mobile-life-workspace");
  const existing = listSessionDirsSorted(lifeProjDirs);
  const explicitKeep = typeof body.keepSessionId === "string" ? body.keepSessionId.trim() : "";
  const storeKeep = deps.store.getLifeSessionId("default").trim();
  const legacyHit = existing.find((s) => s.id === LEGACY_PRIMARY_LIFE_SESSION_ID)?.id || "";
  const keepSessionId =
    explicitKeep ||
    (storeKeep && (existing.length === 0 || existing.some((s) => s.id === storeKeep)) ? storeKeep : "") ||
    legacyHit ||
    storeKeep ||
    existing[0]?.id ||
    "";

  const deleteSet = new Set<string>();
  for (const s of existing) {
    if (s.id !== keepSessionId) deleteSet.add(s.id);
  }
  if (Array.isArray(body.deleteSessionIds)) {
    for (const raw of body.deleteSessionIds) {
      const id = typeof raw === "string" ? raw.trim() : "";
      if (id && id !== keepSessionId) deleteSet.add(id);
    }
  }

  const rt = deps.getRuntime?.();
  const deletedSessionIds: string[] = [];
  for (const sid of deleteSet) {
    if (rt && typeof rt.deleteSession === "function") {
      await rt.deleteSession(sid).catch(() => {});
    }
    for (const projDir of lifeProjDirs) {
      const target = join(projDir, sid);
      if (existsSync(target)) {
        try { rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    deletedSessionIds.push(sid);
  }

  // Also sweep any leftover ephemeral mobile-errand-tmp sessions
  const errandProjDirs = findMatchingProjectSessionDirs(sessionsRoot, errandWorkspaceDir, "mobile-errand-tmp");
  const errandSessions = listSessionDirsSorted(errandProjDirs);
  const deletedErrandIds: string[] = [];
  for (const s of errandSessions) {
    if (rt && typeof rt.deleteSession === "function") {
      await rt.deleteSession(s.id).catch(() => {});
    }
    if (existsSync(s.dir)) {
      try { rmSync(s.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    deletedErrandIds.push(s.id);
  }

  let renamed = false;
  if (keepSessionId) {
    deps.store.setLifeSessionId("default", keepSessionId);
    if (rt && typeof rt.renameSession === "function") {
      const ren = await rt.renameSession(keepSessionId, targetTitle).catch(() => null);
      renamed = !ren || (ren as { ok?: boolean }).ok !== false;
    }
  }

  const remainingSessionIds = listSessionDirsSorted(lifeProjDirs).map((s) => s.id);
  return {
    ok: true,
    keepSessionId,
    title: targetTitle,
    renamed,
    deletedSessionIds,
    deletedErrandIds,
    remainingSessionIds,
  };
}

export function handleRemoteApproveRequest(
  body: Record<string, unknown>,
  deps: RouterDeps,
  _req?: ReqLike,
  res?: ResLike,
): Record<string, unknown> {
  const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
  const rawDecision = typeof body.decision === "string" ? body.decision.trim().toLowerCase() : "";
  const decision: MobileApprovalDecision | null =
    rawDecision === "approved" || rawDecision === "approve" || rawDecision === "allow"
      ? "approved"
      : rawDecision === "rejected" || rawDecision === "reject" || rawDecision === "deny"
        ? "rejected"
        : null;
  if (!approvalId || !decision) {
    const out = { ok: false, error: "需要提供 approvalId 和 decision（approved | rejected）。" };
    if (res) sendJson(res, 400, out);
    return out;
  }
  const result = resolveMobileApproval(approvalId, decision);
  try {
    deps.chassis.emit("remote.approval", {
      approvalId: result.approvalId,
      decision: result.decision,
      found: result.found,
      resolved: true,
      at: new Date().toISOString(),
    });
  } catch { /* ignore */ }
  const out = { ...result };
  if (res) sendJson(res, 200, out);
  return out;
}
