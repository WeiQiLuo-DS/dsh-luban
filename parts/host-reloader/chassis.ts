/**
 * The scheduler is process-global but SSE is per-kernel. This link follows the newest kernel
 * chassis, survives hot swaps, and prefers the loader's cross-workspace broadcast when present.
 */
import type { WorkbenchChassis } from "../../core/contracts.ts";

export type ReloadChassis = Pick<WorkbenchChassis, "signal" | "emit">;

export class ChassisLink {
  current: ReloadChassis;

  constructor(chassis: ReloadChassis, private readonly onAbort: () => void) {
    this.current = chassis;
    this.listen(chassis);
  }

  bind(chassis: ReloadChassis): void {
    if (this.current === chassis) return;
    this.current = chassis;
    this.listen(chassis);
  }

  private listen(chassis: ReloadChassis): void {
    const signal = chassis.signal;
    if (!signal || typeof signal.addEventListener !== "function") return;
    signal.addEventListener("abort", () => {
      // A stale kernel aborting must not stop a schedule owned by a newer kernel.
      if (this.current === chassis) this.onAbort();
    }, { once: true });
  }

  emit(config: Record<string, unknown>, event: string, payload: unknown): void {
    const broadcast = config.emitWorkbenchEvent;
    if (typeof broadcast === "function") {
      try {
        (broadcast as (name: string, data: unknown) => void)(event, payload);
        return;
      } catch {
        // Fall through to the local chassis so one bad hub never hides UI state.
      }
    }
    try {
      this.current.emit(event, payload);
    } catch {
      // UI notification is best-effort; /state still exposes the truth.
    }
  }
}
