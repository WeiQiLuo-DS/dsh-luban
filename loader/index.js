/**
 * Immutable static proxy shell (~175 lines).
 * Top-level resolves host `@deepseek-ai/dsh-tools` (both Electron GUI and `dsh` CLI),
 * synchronously registers stable tool facades on DSH root `ctx.tools` (preserving
 * registration identity across HMR / kernel swaps), and hot-swaps the inner kernel
 * at a zero-inflight barrier with automatic rollback to `prev` on load failure.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const name = "dsh-workbench-v2";
export const inject = ["tools"];

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STABLE_TOOLS_KEY = Symbol.for("dsh-workbench-v2.stable-tools");

async function loadDefineTool() {
  try {
    const mod = await import("@deepseek-ai/dsh-tools");
    if (typeof mod?.defineTool === "function") return mod.defineTool;
  } catch { /* fallback to Electron / CLI app.asar path below */ }
  const resourceDirs = [];
  if (typeof process.resourcesPath === "string" && process.resourcesPath.trim()) {
    resourceDirs.push(process.resourcesPath.trim());
  }
  if (typeof process.execPath === "string" && process.execPath.trim()) {
    resourceDirs.push(join(dirname(process.execPath), "resources"));
  }
  for (const resDir of resourceDirs) {
    for (const seg of ["app.asar", "app.asar.unpacked", "app"]) {
      const entry = join(resDir, seg, "dsh", "node_modules", "@deepseek-ai", "dsh-tools", "lib", "index.js");
      if (!existsSync(entry)) continue;
      try {
        const mod = await import(pathToFileURL(entry).href);
        if (typeof mod?.defineTool === "function") return mod.defineTool;
      } catch { /* try next candidate */ }
    }
  }
  return null;
}

const HOST_DEFINE_TOOL = await loadDefineTool();

/** Convert core ToolParamSpec map to DSH flat `defineTool` parameter descriptors. */
function toDshParameters(params = {}) {
  const out = {};
  for (const [key, spec] of Object.entries(params)) {
    const entry = { type: spec.type, description: spec.description };
    if (spec.required === true) entry.required = true;
    if (spec.type === "array") entry.items = { type: "string" };
    if (spec.type === "object") entry.additionalProperties = true;
    out[key] = entry;
  }
  return out;
}

function readManifestTools() {
  const manifestPath = join(PKG_ROOT, "parts-manifest.json");
  if (!existsSync(manifestPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    return Array.isArray(parsed.tools) ? parsed.tools : [];
  } catch {
    return [];
  }
}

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
  let startPromise = null;
  const drainWaiters = [];
  const callQueue = [];
  const webServers = new Set();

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

  function bindWebServers(kernel) {
    if (typeof kernel?.attachWebServer !== "function") return;
    for (const ws of webServers) {
      try { kernel.attachWebServer(ws); } catch { /* isolated optional bridge */ }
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
      writePointer({ current: targetBundlePath, prev: prevPath ?? readPointer().prev });
      return { ok: true, rolledBack: false, active: currentPath };
    } catch (err) {
      const fallback = prevPath ?? readPointer().prev;
      if (fallback) {
        const restored = await loadBundle(fallback);
        currentKernel = restored.kernel;
        currentController = restored.controller;
        currentPath = fallback;
        bindWebServers(currentKernel);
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
    callTool,
    attachWebServer(ws) {
      webServers.add(ws);
      if (currentKernel && typeof currentKernel.attachWebServer === "function") {
        currentKernel.attachWebServer(ws);
      }
    },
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
  const distDir = config.distDir ?? join(PKG_ROOT, "dist");
  const workspaceDir = config.workspaceDir ?? process.env.DSH_WORKBENCH_WORKSPACE ?? process.cwd();
  const loader = createBootloader({ distDir, bootOptions: { workspaceDir, config } });
  void loader.start().catch(() => {});

  // Synchronously register stable workbench tool facades on DSH root tools service
  const toolsSvc = ctx?.root?.get?.("tools") ?? ctx?.get?.("tools") ?? ctx?.tools;
  if (HOST_DEFINE_TOOL && toolsSvc && typeof toolsSvc.register === "function") {
    if (!globalThis[STABLE_TOOLS_KEY]) globalThis[STABLE_TOOLS_KEY] = new Map();
    const store = globalThis[STABLE_TOOLS_KEY];
    for (const tool of readManifestTools()) {
      if (store.has(tool.name)) continue;
      const def = HOST_DEFINE_TOOL({
        name: tool.name,
        description: tool.description,
        parameters: toDshParameters(tool.parameters),
        output: {
          schema: { type: "object", additionalProperties: true },
          render: (_input, out) => [{ type: "text", text: JSON.stringify(out, null, 2) }],
        },
        async execute(args, execCtx) {
          const data = await loader.callTool(tool.name, args ?? {}, {
            actor: execCtx?.sessionId ?? "dsh",
            role: execCtx?.agentPreset,
          });
          return { ok: true, data };
        },
      });
      toolsSvc.register(def);
      store.set(tool.name, def);
    }
  }

  if (typeof ctx?.on === "function") {
    ctx.on("agent/created", ({ agent } = {}) => {
      const preset = agent?.session?.header?.agentPreset ?? agent?.session?.header?.preset;
      const k = loader.getKernel();
      if (k && typeof k.confineAgent === "function" && typeof preset === "string") {
        const known = k.getChassis().getRoles().find((r) => r.id === preset || r.runtime?.preset === preset);
        if (known) k.confineAgent(agent, known.id);
      }
    });
    ctx.on("dispose", () => void loader.stop());
  }
  process.once("beforeExit", () => void loader.stop());

  if (typeof ctx?.inject === "function") {
    ctx.inject(["webServer"], (scoped) => {
      if (scoped?.webServer) loader.attachWebServer(scoped.webServer);
    });
  }
  return loader;
}
