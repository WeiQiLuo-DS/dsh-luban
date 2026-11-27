import { createKernel } from "./kernel.ts";
import type { CreateKernelOptions } from "./kernel.ts";
import type { KernelRuntime } from "./contracts.ts";

/**
 * Default kernel entry bundled by esbuild into dist/releases/v<ts>/kernel.mjs.
 * Parts are registered here as Wave 1+ parts land.
 */
export async function bootKernel(
  opts: Omit<CreateKernelOptions, "parts">,
): Promise<KernelRuntime> {
  return createKernel({ ...opts, parts: [] });
}
