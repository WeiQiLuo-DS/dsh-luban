/** Prepare isolated workdirs via chassis worker-prep hooks; never silently fall back on failure. */
import type { RoleProvider, WorkerPrepHook } from "../../core/contracts.ts";
import type { ReviewTicket } from "./types.ts";

export interface PreparedWorkdir {
  workDir: string;
  driverId: string;
  branch?: string;
  cleanup?: () => Promise<void>;
}

/** Run registered onPrepareWorker hooks; throws clear Chinese errors instead of silent fallback. */
export async function prepareTicketWorkdir(
  ticket: ReviewTicket,
  role: RoleProvider,
  workspaceDir: string,
  hooks: readonly WorkerPrepHook[],
  slotDir?: string,
): Promise<PreparedWorkdir> {
  const isolation = (role.runtime.isolation || "none").trim();
  if (isolation === "none") {
    return { workDir: workspaceDir, driverId: "none" };
  }
  if (!hooks.length) {
    if (isolation === "git-worktree") {
      throw new Error(`工单 ${ticket.ticketId} 要求使用 git-worktree 隔离，但未挂载 worktree-isolation 驱动`);
    }
    return { workDir: workspaceDir, driverId: "none" };
  }
  for (const hook of hooks) {
    const res = await hook({
      ticketId: ticket.ticketId,
      roleId: role.id,
      isolation,
      workspaceDir,
      ...(slotDir ? { slotDir } : {}),
      ...(ticket.reuseFrom ? { reuseFrom: ticket.reuseFrom } : {}),
    });
    if (res?.workDir) {
      return {
        workDir: res.workDir,
        driverId: res.driverId,
        ...(res.branch ? { branch: res.branch } : {}),
        ...(res.cleanup ? { cleanup: res.cleanup } : {}),
      };
    }
  }
  throw new Error(`工单 ${ticket.ticketId} 未能准备 ${isolation} 隔离工作区`);
}
