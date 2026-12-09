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
  let stopped = false;
  let pendingSwaps = 0;
  let startPromise = null;
  let startInFlight = null;
  const drainWaiters = [];
  const callQueue = [];
  const webServers = new Set();
  const bridgeDisposers = new Set();
  let swapQueue = Promise.resolve();

  const readPointer = () => {
    if (existsSync(activeFile)) {
      try {
        return JSON.parse(readFileSync(activeFile, "utf8"));
      } catch {
        return { current: null, prev: null };
      }
    }
    if (existsSync(join(distDir, "kernel.mjs"))) return { current: "kernel.mjs", prev: null };
    return { current: null, prev: null };
  };

  const writePointer = (ptr) => {
    const existing = readPointer();
    if (existing.current === ptr.current && (existing.prev ?? null) === (ptr.prev ?? null)) {
      return;
    }
    mkdirSync(dirname(activeFile), { recursive: true });
    const tmp = `${activeFile}.${process.pid}.${Date.now()}.${++swapRev}.tmp`;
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
    pendingSwaps += 1;
    swapping = true;
    const run = async () => {
      await drainInFlight();
      const prevKernel = currentKernel;
      const prevController = currentController;
      const prevPath = currentPath;
      let prevDisposed = false;
      let loaded = null;
      try {
        // Boot replacement first so getKernel() never exposes a dead kernel mid-swap.
        loaded = await loadBundle(targetBundlePath);
        if (stopped) {
          try { loaded.controller.abort(); } catch { /* ignore */ }
          try { await loaded.kernel?.dispose?.(); } catch { /* ignore */ }
          loaded = null;
          return { ok: false, rolledBack: false, active: currentPath, error: "Bootloader stopped during swap" };
        }
        if (prevController) prevController.abort();
        if (prevKernel) {
          prevDisposed = true;
          await prevKernel.dispose();
        }
        currentKernel = loaded.kernel;
        currentController = loaded.controller;
        currentPath = targetBundlePath;
        loaded = null;
        bindWebServers(currentKernel);
        const existingPtr = readPointer();
        const nextPrev = prevPath && prevPath !== targetBundlePath ? prevPath : (existingPtr.prev ?? null);
        writePointer({ current: targetBundlePath, prev: nextPrev });
        if (onKernelReady) onKernelReady(currentKernel);
        return { ok: true, rolledBack: false, active: currentPath };
      } catch (err) {
        if (loaded) {
          try { loaded.controller.abort(); } catch { /* ignore */ }
          try { await loaded.kernel?.dispose?.(); } catch { /* ignore */ }
          loaded = null;
        }
        let rolledBack = false;
        if (!prevDisposed && prevKernel) {
          currentKernel = prevKernel;
          currentController = prevController;
          currentPath = prevPath;
          rolledBack = Boolean(prevPath);
        } else {
          let ptrPrev = null;
          try { ptrPrev = readPointer().prev; } catch { /* ignore */ }
          const candidates = [prevPath, ptrPrev, "kernel.mjs"]
            .filter((v, i, a) => typeof v === "string" && v && a.indexOf(v) === i)
            .filter((v) => existsSync(resolve(distDir, v)));
          for (const fallback of candidates) {
            try {
              const restored = await loadBundle(fallback);
              currentKernel = restored.kernel;
              currentController = restored.controller;
              currentPath = fallback;
              bindWebServers(currentKernel);
              if (onKernelReady) onKernelReady(currentKernel);
              rolledBack = true;
              break;
            } catch { /* try next rollback candidate */ }
          }
        }
        if (onRollback) onRollback(err, currentPath);
        return { ok: false, rolledBack, active: currentPath, error: String(err) };
      } finally {
        pendingSwaps = Math.max(0, pendingSwaps - 1);
        if (pendingSwaps === 0) {
          swapping = false;
          flushQueue();
        }
      }
    };
    const next = swapQueue.then(run, run);
    swapQueue = next.catch(() => {});
    return next;
  }

  async function reload(nextBootOptions = {}) {
    runtimeBootOptions = { ...runtimeBootOptions, ...nextBootOptions };
    const target = readPointer().current ?? currentPath;
    if (!target) throw new Error(`No active kernel pointer in ${activeFile}（未检测到构建内核，请先在插件目录运行 npm install && npm run build）`);
    return swapTo(target);
  }

  async function start() {
    if (startInFlight) return startInFlight;
    const ptr = readPointer();
    if (!ptr.current) throw new Error(`No active kernel pointer in ${activeFile}（未检测到构建内核，请先在插件目录运行 npm install && npm run build）`);
    stopped = false;
    startInFlight = swapTo(ptr.current).finally(() => {
      startInFlight = null;
    });
    startPromise = startInFlight;
    return startInFlight;
  }

  async function callTool(toolName, args, callCtx) {
    if (!currentKernel && startPromise) await startPromise;
    if (swapping) await new Promise((res) => callQueue.push(res));
    if (!currentKernel) throw new Error("Workbench kernel not booted");
    const trackFlight = toolName !== "wb_reload";
    if (trackFlight) inFlight++;
    try {
      return await currentKernel.handleTool(toolName, args, callCtx);
    } finally {
      if (trackFlight) {
        inFlight--;
        if (inFlight === 0 && drainWaiters.length > 0) {
          while (drainWaiters.length > 0) drainWaiters.shift()();
        }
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
      stopped = true;
      swapping = true;
      await drainInFlight();
      await swapQueue.catch(() => {});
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
