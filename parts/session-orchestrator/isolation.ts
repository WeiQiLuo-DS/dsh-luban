/** Prepare isolated workdirs for backlog tickets via chassis worker-prep hooks. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RoleProvider, WorkerPrepHook } from "../../core/contracts.ts";
import type { ReviewTicket } from "./types.ts";

/** Run registered onPrepareWorker hooks and record workDir into ticket meta.json. */
export async function prepareTicketWorkdirs(
  tickets: readonly ReviewTicket[],
  role: RoleProvider,
  workspaceDir: string,
  hooks: readonly WorkerPrepHook[],
): Promise<ReviewTicket[]> {
  if (!hooks.length || !role.runtime.isolation || role.runtime.isolation === "none") {
    return [...tickets];
  }
  const out: ReviewTicket[] = [];
  for (const ticket of tickets) {
    let workDir = ticket.workDir;
    let driverId: string | undefined;
    if (!workDir) {
      for (const hook of hooks) {
        try {
          const res = await hook({
            ticketId: ticket.ticketId,
            roleId: role.id,
            isolation: role.runtime.isolation,
            workspaceDir,
          });
          if (res?.workDir) {
            workDir = res.workDir;
            driverId = res.driverId;
            break;
          }
        } catch {
          // Degrade cleanly if an isolation hook fails.
        }
      }
    }
    if (workDir && workDir !== workspaceDir) {
      persistTicketWorkDir(workspaceDir, ticket.ticketPath, workDir, driverId);
    }
    out.push(workDir ? { ...ticket, workDir } : ticket);
  }
  return out;
}

function persistTicketWorkDir(
  workspaceDir: string,
  ticketRelPath: string,
  workDir: string,
  driverId?: string,
): void {
  try {
    const metaPath = join(dirname(join(workspaceDir, ticketRelPath)), "meta.json");
    if (!existsSync(metaPath)) return;
    const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    raw.workDir = workDir;
    if (driverId) raw.isolationDriver = driverId;
    writeFileSync(metaPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  } catch {
    // Best-effort metadata annotation.
  }
}
