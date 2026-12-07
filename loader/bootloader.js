/**
 * Zero-drop hot-swap bootloader for dsh-workbench-v2.
 * Drains in-flight tool calls on swap and auto-rolls back if a bundle fails to boot.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * @param {{ distDir: string; bootOptions?: Record<string, unknown>; onRollback?: (err: unknown, active: string | null) => void; onKernelReady?: (kernel: any) => void; webServerHandlers?: Record<string, unknown> }} opts
 */
export function createBootloader({ distDir, bootOptions = {}, onRollback, onKernelReady, webServerHandlers = {} }) {
  const activeFile = join(distDir, "active.json");
  let currentKernel = null;
  let currentController = null;
  let currentPath = null;
  let runtimeBootOptions = { ...bootOptions };
  let swapRev = 0;
  let inFlight = 0;
  let swapping = false;
  let startPromise = null;
  const drainWaiters = [];
  const callQueue = [];
  const webServers = new Set();
  const bridgeDisposers = new Set();

  const readPointer = () => {
    if (existsSync(activeFile)) return JSON.parse(readFileSync(activeFile, "utf8"));
    if (existsSync(join(distDir, "kernel.mjs"))) return { current: "kernel.mjs", prev: null };
    return { current: null, prev: null };
  };

  const writePointer = (ptr) => {
    const existing = readPointer();
    if (existing.current === ptr.current && (existing.prev ?? null) === (ptr.prev ?? null)) {
      return;
    }
    mkdirSync(dirname(activeFile), { recursive: true });
    const tmp = `${activeFile}.tmp.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(ptr, null, 2) + "\n", "utf8");
    renameSync(tmp, activeFile);
  };

  async function loadBundle(relOrAbsPath) {
    const abs = resolve(distDir, relOrAbsPath);
    const mod = await import(`${pathToFileURL(abs).href}?rev=${++swapRev}`);
    const controller = new AbortController();
    const kernel = await mod.bootKernel({ ...runtimeBootOptions, signal: controller.signal });
    return { kernel, controller, abs };
  }

  async function drainInFlight() {
    if (inFlight === 0) return;
    await new Promise((res) => drainWaiters.push(res));
  }

  function flushQueue() {
    while (callQueue.length > 0) callQueue.shift()();
  }

  function bindWebServers(kernel) {
    for (const d of bridgeDisposers) {
      try { d(); } catch { /* ignore */ }
    }
    bridgeDisposers.clear();
    if (typeof kernel?.attachWebServer !== "function") return;
    for (const ws of webServers) {
      try {
        const res = kernel.attachWebServer(ws, webServerHandlers);
        if (typeof res?.dispose === "function") bridgeDisposers.add(res.dispose);
      } catch { /* isolated */ }
    }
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
      bindWebServers(currentKernel);
      const existingPtr = readPointer();
      const nextPrev = prevPath && prevPath !== targetBundlePath ? prevPath : (existingPtr.prev ?? null);
      writePointer({ current: targetBundlePath, prev: nextPrev });
      if (onKernelReady) onKernelReady(currentKernel);
      return { ok: true, rolledBack: false, active: currentPath };
    } catch (err) {
      const fallback = prevPath ?? readPointer().prev;
      if (fallback) {
        const restored = await loadBundle(fallback);
        currentKernel = restored.kernel;
        currentController = restored.controller;
        currentPath = fallback;
        bindWebServers(currentKernel);
        if (onKernelReady) onKernelReady(currentKernel);
      }
      if (onRollback) onRollback(err, currentPath);
      return { ok: false, rolledBack: Boolean(fallback), active: currentPath, error: String(err) };
    } finally {
      swapping = false;
      flushQueue();
    }
  }

  async function reload(nextBootOptions = {}) {
    runtimeBootOptions = { ...runtimeBootOptions, ...nextBootOptions };
    const target = readPointer().current ?? currentPath;
    if (!target) throw new Error(`No active kernel pointer in ${activeFile}（未检测到构建内核，请先在插件目录运行 npm install && npm run build）`);
    return swapTo(target);
  }

  async function start() {
    const ptr = readPointer();
    if (!ptr.current) throw new Error(`No active kernel pointer in ${activeFile}（未检测到构建内核，请先在插件目录运行 npm install && npm run build）`);
    startPromise = swapTo(ptr.current);
    return startPromise;
  }

  async function callTool(toolName, args, callCtx) {
    if (!currentKernel && startPromise) await startPromise;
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
    reload,
    callTool,
    setBootOptions(patch) {
      runtimeBootOptions = { ...runtimeBootOptions, ...patch };
    },
    attachWebServer(ws) {
      webServers.add(ws);
      if (currentKernel && typeof currentKernel.attachWebServer === "function") {
        const res = currentKernel.attachWebServer(ws, webServerHandlers);
        if (typeof res?.dispose === "function") bridgeDisposers.add(res.dispose);
      }
    },
    getKernel: () => currentKernel,
    getActivePath: () => currentPath,
    async stop() {
      swapping = true;
      await drainInFlight();
      for (const d of bridgeDisposers) {
        try { d(); } catch { /* ignore */ }
      }
      bridgeDisposers.clear();
      if (currentController) currentController.abort();
      if (currentKernel) await currentKernel.dispose();
      currentKernel = null;
      swapping = false;
      flushQueue();
    },
  };
}
