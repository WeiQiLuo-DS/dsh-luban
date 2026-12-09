import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveTicketsRoot, type IsolationDriver, type IsolationHandle, type PartDefinition } from "../../core/contracts.ts";
import { createGitWorktreeDriver, samePath, tryAttachBranch } from "./git-driver.ts";
import { safeMergeWorktree } from "./safe-merge.ts";
import { createNoneDriver, createShadowDirDriver } from "./shadow-driver.ts";

export { createGitWorktreeDriver, isWorktreeSlotPath, wipeSlotDir } from "./git-driver.ts";
export { safeMergeWorktree } from "./safe-merge.ts";
export type { SafeMergeOutcome } from "./safe-merge.ts";
export { createNoneDriver, createShadowDirDriver } from "./shadow-driver.ts";

function readTicketMeta(ticketDir: string): Record<string, unknown> {
  try {
    const raw = JSON.parse(readFileSync(join(ticketDir, "meta.json"), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function findTicketMetaInWorkspace(workspaceDir: string, ticketId: string): Record<string, unknown> {
  const ticketsRoot = resolveTicketsRoot(workspaceDir);
  for (const col of ["in-progress", "in-review", "backlog", "done"]) {
    const meta = readTicketMeta(join(ticketsRoot, col, ticketId));
    if (Object.keys(meta).length > 0) return meta;
  }
  return {};
}

export const worktreeIsolationPart: PartDefinition = {
  id: "worktree-isolation",
  name: "执行隔离工作区",
  summary: "提供 git-worktree、shadow-dir 与共享目录三种物理隔离驱动，支持槽位重挂载与先验后合冲突中止护栏。",
  requires: [],
  provides: ["isolation:git-worktree", "isolation:shadow-dir", "isolation:none", "lifecycle:worktree-merge"],
  standalone: true,
  mount(chassis) {
    const gitDriver = createGitWorktreeDriver();
    const shadowDriver = createShadowDirDriver();
    const noneDriver = createNoneDriver();
    const byId = new Map<string, IsolationDriver>([
      [gitDriver.id, gitDriver],
      [shadowDriver.id, shadowDriver],
      [noneDriver.id, noneDriver],
    ]);
    chassis.registerIsolation(gitDriver);
    chassis.registerIsolation(shadowDriver);
    chassis.registerIsolation(noneDriver);

    const activeHandles = new Map<string, { driver: IsolationDriver; handle: IsolationHandle; workspaceDir: string }>();
    let mergeChain: Promise<unknown> = Promise.resolve();

    chassis.onPrepareWorker?.(async ({ ticketId, isolation, workspaceDir, slotDir }) => {
      const existing = activeHandles.get(ticketId);
      if (existing && existsSync(existing.handle.workDir) && (!slotDir || samePath(existing.handle.workDir, slotDir))) {
        return {
          workDir: existing.handle.workDir,
          driverId: existing.handle.driverId,
          branch: typeof existing.handle.meta.branch === "string" ? existing.handle.meta.branch : undefined,
          meta: existing.handle.meta,
        };
      }
      const requested = (isolation || "none").trim();
      if (requested === "none") return { workDir: workspaceDir, driverId: "none" };
      const chosen = byId.get(requested);
      if (!chosen) {
        throw new Error(`不支持的隔离驱动 "${requested}"，无法为工单 ${ticketId} 准备隔离工作区`);
      }
      if (!(await chosen.isAvailable(workspaceDir))) {
        if (requested === "git-worktree") {
          throw new Error(`工单 ${ticketId} 要求使用 git-worktree 隔离，但工作区 "${workspaceDir}" 不是可用的 Git 仓库，已拒绝降级执行`);
        }
        throw new Error(`隔离驱动 "${requested}" 在工作区 "${workspaceDir}" 不可用，无法准备工单 ${ticketId}`);
      }
      let handle: IsolationHandle | undefined;
      if (slotDir) {
        const diskMeta = findTicketMetaInWorkspace(workspaceDir, ticketId);
        const existingBranch = typeof diskMeta.branch === "string" ? diskMeta.branch.trim() : "";
        const resolvedSlot = resolve(slotDir);
        if (requested === "git-worktree") {
          if (existsSync(resolvedSlot) && existsSync(join(resolvedSlot, ".git")) && existingBranch) {
            handle = { workDir: resolvedSlot, driverId: "git-worktree", meta: { branch: existingBranch, workspaceDir, ticketId } };
          } else if (existingBranch && !existsSync(resolvedSlot)) {
            handle = await tryAttachBranch(ticketId, workspaceDir, existingBranch, resolvedSlot);
          }
        } else if (requested === "shadow-dir" && existsSync(resolvedSlot)) {
          const baselineFiles = Array.isArray(diskMeta.baselineFiles)
            ? diskMeta.baselineFiles.filter((item): item is string => typeof item === "string")
            : [];
          shadowDriver.restoreBaseline(resolvedSlot, workspaceDir, baselineFiles);
          handle = { workDir: resolvedSlot, driverId: "shadow-dir", meta: { workspaceDir, ticketId, baselineFiles } };
        }
      }
      handle ??= await chosen.prepare(ticketId, workspaceDir, slotDir ? { targetWorkDir: slotDir } : undefined);
      activeHandles.set(ticketId, { driver: chosen, handle, workspaceDir });
      return {
        workDir: handle.workDir,
        driverId: handle.driverId,
        branch: typeof handle.meta.branch === "string" ? handle.meta.branch : undefined,
        meta: handle.meta,
        cleanup: async () => {
          activeHandles.delete(ticketId);
          await chosen.cleanup(handle.workDir);
        },
      };
    });

    chassis.onFinalizeTicket?.(async ({ ticketId, workspaceDir, ticketDir, meta }) => {
      const entry = activeHandles.get(ticketId);
      const diskMeta = readTicketMeta(ticketDir);
      const mergedMeta = { ...diskMeta, ...(meta ?? {}) };
      const workDir = entry?.handle.workDir ?? (typeof mergedMeta.workDir === "string" ? mergedMeta.workDir.trim() : "");
      const driverId = entry?.driver.id ?? (typeof mergedMeta.isolationDriver === "string" ? mergedMeta.isolationDriver.trim() : "");
      const wsDir = entry?.workspaceDir ?? workspaceDir;

      if (!workDir || driverId === "none" || samePath(workDir, wsDir)) {
        return { ok: true, merged: false };
      }

      const driver = entry?.driver ?? byId.get(driverId || "git-worktree") ?? gitDriver;
      if (driver.id === "shadow-dir" && Array.isArray(mergedMeta.baselineFiles)) {
        shadowDriver.restoreBaseline(
          workDir,
          wsDir,
          mergedMeta.baselineFiles.filter((item): item is string => typeof item === "string"),
        );
      }

      const run = mergeChain.then(() => safeMergeWorktree(driver, workDir, wsDir));
      mergeChain = run.then(() => undefined, () => undefined);
      const outcome = await run;

      if (outcome.ok) {
        activeHandles.delete(ticketId);
        chassis.emit?.("worktree.merged", { ticketId, ...outcome });
        chassis.timeline?.append({
          kind: "system",
          topic: ticketId,
          actor: "worktree-isolation",
          summary: `工单 ${ticketId} 隔离工作区（${outcome.branch ?? driver.id}）已合入主分支`,
          data: { ticketId, ...outcome },
        });
        return { ok: true, merged: outcome.merged, branch: outcome.branch, workDir: outcome.workDir };
      }

      chassis.emit?.("worktree.conflict", { ticketId, ...outcome });
      chassis.timeline?.append({
        kind: "sync",
        topic: ticketId,
        actor: "worktree-isolation",
        to: "coordinator",
        summary: `工单 ${ticketId} 合并冲突（主工作区保持干净，隔离工作区保留于 ${outcome.workDir}）：${outcome.detail ?? "合并冲突"}`,
        data: { ticketId, ...outcome },
      });
      return {
        ok: false,
        conflict: outcome.conflict,
        branch: outcome.branch,
        workDir: outcome.workDir,
        detail: outcome.detail,
      };
    });
  },
};
