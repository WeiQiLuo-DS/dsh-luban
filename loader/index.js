/**
 * Immutable static proxy shell (~95 lines).
 * Registers stable tool handles once in DSH/Cordis and hot-swaps the inner kernel
 * at a zero-inflight barrier with automatic rollback to `prev` on load failure.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const name = "dsh-workbench-v2";
export const inject = ["tools"];

/**
 * @param {{ distDir: string; bootOptions?: Record<string, unknown>; onRollback?: (err: unknown, active: string | null) => void }} opts
 */
export function createBootloader({ distDir, bootOptions = {}, onRollback }) {
  const activeFile = join(distDir, "active.json");
  let currentKernel = null;
  let currentController = null;
  let currentPath = null;
  let swapRev = 0;
  let inFlight = 0;
  let swapping = false;
  const drainWaiters = [];
  const callQueue = [];

  const readPointer = () =>
    existsSync(activeFile) ? JSON.parse(readFileSync(activeFile, "utf8")) : { current: null, prev: null };

  const writePointer = (ptr) => {
    mkdirSync(dirname(activeFile), { recursive: true });
    const tmp = `${activeFile}.tmp.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(ptr, null, 2) + "\n", "utf8");
    renameSync(tmp, activeFile);
  };

  async function loadBundle(relOrAbsPath) {
    const abs = resolve(distDir, relOrAbsPath);
    const mod = await import(`${pathToFileURL(abs).href}?rev=${++swapRev}`);
    const controller = new AbortController();
    const kernel = await mod.bootKernel({ ...bootOptions, signal: controller.signal });
    return { kernel, controller, abs };
  }

  async function drainInFlight() {
    if (inFlight === 0) return;
    await new Promise((res) => drainWaiters.push(res));
  }

  function flushQueue() {
    while (callQueue.length > 0) callQueue.shift()();
  }

  async function swapTo(targetBundlePath) {
    swapping = true;
    await drainInFlight();
    const prevKernel = currentKernel;
    const prevController = currentController;
    const prevPath = currentPath;
    try {
      if (prevController) prevController.abort();
      if (prevKernel) await prevKernel.dispose();
      const loaded = await loadBundle(targetBundlePath);
      currentKernel = loaded.kernel;
      currentController = loaded.controller;
      currentPath = targetBundlePath;
      writePointer({ current: targetBundlePath, prev: prevPath ?? readPointer().prev });
      return { ok: true, rolledBack: false, active: currentPath };
    } catch (err) {
      const fallback = prevPath ?? readPointer().prev;
      if (fallback) {
        const restored = await loadBundle(fallback);
        currentKernel = restored.kernel;
        currentController = restored.controller;
        currentPath = fallback;
      }
      if (onRollback) onRollback(err, currentPath);
      return { ok: false, rolledBack: Boolean(fallback), active: currentPath, error: String(err) };
    } finally {
      swapping = false;
      flushQueue();
    }
  }

  async function start() {
    const ptr = readPointer();
    if (!ptr.current) throw new Error(`No active kernel pointer in ${activeFile}`);
    return swapTo(ptr.current);
  }

  async function callTool(toolName, args, callCtx) {
    if (swapping) await new Promise((res) => callQueue.push(res));
    if (!currentKernel) throw new Error("Workbench kernel not booted");
    inFlight++;
    try {
      return await currentKernel.handleTool(toolName, args, callCtx);
    } finally {
      inFlight--;
      if (inFlight === 0 && drainWaiters.length > 0) {
        while (drainWaiters.length > 0) drainWaiters.shift()();
      }
    }
  }

  return {
    start,
    swapTo,
    callTool,
    getKernel: () => currentKernel,
    getActivePath: () => currentPath,
    async stop() {
      swapping = true;
      await drainInFlight();
      if (currentController) currentController.abort();
      if (currentKernel) await currentKernel.dispose();
      currentKernel = null;
      swapping = false;
      flushQueue();
    },
  };
}

export function apply(ctx, config = {}) {
  const distDir = config.distDir ?? resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "dist");
  const workspaceDir = config.workspaceDir ?? process.cwd();
  const loader = createBootloader({ distDir, bootOptions: { workspaceDir, config } });
  void loader.start().catch(() => {});
  if (typeof ctx?.on === "function") {
    ctx.on("dispose", () => void loader.stop());
  }
  return loader;
}
