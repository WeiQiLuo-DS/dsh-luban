/**
 * Tier 1: broadcast the fresh browser bundle so every open page swaps in place.
 * Pure-ish: the only side effect is one chassis event; no process, no files, no timers.
 */
import type { ReloadMode } from "./types.ts";

export interface HotSwapInput {
  hash: string;
  shellDirty: boolean;
  mode: ReloadMode;
  now: number;
  emit: (event: string, payload: unknown) => void;
  reloadKernels?: () => Promise<unknown>;
}

export async function performHotSwap(input: HotSwapInput): Promise<Record<string, unknown>> {
  if (!input.hash) {
    return {
      ok: false,
      mode: input.mode,
      tier: "hot",
      shellDirty: input.shellDirty,
      error: "磁盘上还没有构建产物：请先 npm run build",
    };
  }
  let kernelReloaded = false;
  if (typeof input.reloadKernels === "function") {
    try {
      await input.reloadKernels();
      kernelReloaded = true;
    } catch (error) {
      return {
        ok: false,
        mode: input.mode,
        tier: "hot",
        shellDirty: input.shellDirty,
        error: `内核热切换失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  try {
    input.emit("client.reload", {
      event: "client.reload",
      clientBundleHash: input.hash,
      reason: "host-reloader:hot",
      kernelReloaded,
      at: new Date(input.now).toISOString(),
    });
  } catch {
    // A page that is not listening now will pick the hash up from /state.
  }
  return {
    ok: true,
    mode: input.mode,
    tier: "hot",
    shellDirty: input.shellDirty,
    clientBundleHash: input.hash,
    kernelReloaded,
    broadcast: true,
  };
}
