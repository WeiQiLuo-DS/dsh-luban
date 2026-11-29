/**
 * Immutable static proxy shell for dsh-workbench-v2.
 * - Resolves host `@deepseek-ai/dsh-tools` (Electron GUI & `dsh` CLI).
 * - Maintains per-workspace kernels with worktree-safe session mapping.
 * - Dynamically syncs DSH native `tools.register()` handles with enabled parts (0 ghost tools).
 * - Bridges DSH native `sessionController` (with `steer` delivery), `agent/created` physical
 *   `tools.restrict`, `tools/pre-execute`, `tools/post-execute`, `systemPrompt.section`,
 *   `llm.registerAdapter`, and `webServer` single-router multi-workspace bridge.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createWorkspacePool, resolveMainWorkspace } from "./workspace-pool.js";

export const name = "dsh-workbench-v2";
export const inject = ["tools"];

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STABLE_TOOLS_KEY = Symbol.for("dsh-workbench-v2.dynamic-tools");
const STABLE_LLM_KEY = Symbol.for("dsh-workbench-v2.dynamic-llm");
const DEFAULT_CONFIG_PATH = join(homedir(), ".dsh", "workbench-v2", "config.json");
const RUNTIME_ENDPOINT_PATH = join(homedir(), ".dsh", "workbench-v2", "runtime-endpoint.json");

async function loadDefineTool() {
  try {
    const mod = await import("@deepseek-ai/dsh-tools");
    if (typeof mod?.defineTool === "function") return mod.defineTool;
  } catch { /* fallback below */ }
  const resourceDirs = [];
  if (typeof process.resourcesPath === "string" && process.resourcesPath.trim()) resourceDirs.push(process.resourcesPath.trim());
  if (typeof process.execPath === "string" && process.execPath.trim()) resourceDirs.push(join(dirname(process.execPath), "resources"));
  for (const resDir of resourceDirs) {
    for (const seg of ["app.asar", "app.asar.unpacked", "app"]) {
      const entry = join(resDir, seg, "dsh", "node_modules", "@deepseek-ai", "dsh-tools", "lib", "index.js");
      if (!existsSync(entry)) continue;
      try {
        const mod = await import(pathToFileURL(entry).href);
        if (typeof mod?.defineTool === "function") return mod.defineTool;
      } catch { /* try next */ }
    }
  }
  return null;
}

const HOST_DEFINE_TOOL = await loadDefineTool();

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
  } catch { return []; }
}

function readUserConfig(configPath) {
  if (!configPath || !existsSync(configPath)) return { disabledParts: [], roleModels: {} };
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    return {
      disabledParts: Array.isArray(raw.disabledParts) ? raw.disabledParts.filter((x) => typeof x === "string") : [],
      roleModels: raw.roleModels && typeof raw.roleModels === "object" && !Array.isArray(raw.roleModels) ? raw.roleModels : {},
      externalRouters: Array.isArray(raw.externalRouters) ? raw.externalRouters : undefined,
      workspaceDir: typeof raw.workspaceDir === "string" && raw.workspaceDir.trim() ? raw.workspaceDir.trim() : undefined,
    };
  } catch { return { disabledParts: [], roleModels: {} }; }
}

function persistRuntimeEndpoint(apiBase, origin, filePath = RUNTIME_ENDPOINT_PATH) {
  if (!apiBase) return;
  try {
    if (existsSync(filePath)) {
      const prev = JSON.parse(readFileSync(filePath, "utf8"));
      if (prev?.apiBase === apiBase && prev?.origin === origin && prev?.pid === process.pid) return;
    }
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ apiBase, origin, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch { /* best-effort */ }
}

function writeUserConfig(configPath, data) {
  mkdirSync(dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, configPath);
}

/** Wrap DSH's native `sessionController` into our generic AgentRuntimeDriver (`dsh.session`). */
function createDshSessionRuntime(sc, onBeforeCreate) {
  if (!sc || typeof sc.create !== "function") return null;
  return {
    id: "dsh.session",
    name: "DSH 原生会话",
    isAvailable: () => true,
    async spawn(opts) {
      if (typeof onBeforeCreate === "function") onBeforeCreate({ roleId: opts.roleId, cwd: opts.cwd });
      const created = await sc.create({ cwd: opts.cwd, title: opts.title });
      const sessionId = created?.sessionId ?? created?.id ?? created?.session?.id ?? "";
      if (!sessionId) throw new Error("DSH sessionController.create returned no sessionId");
      if (opts.model?.model && typeof sc.selectModel === "function") {
        await sc.selectModel({
          sessionId,
          ...(opts.model.provider ? { provider: opts.model.provider } : {}),
          model: opts.model.model,
          ...(opts.model.reasoningEffort ? { reasoningEffort: opts.model.reasoningEffort } : {}),
        });
      }
      return { sessionId, driverId: "dsh.session", roleId: opts.roleId };
    },
    async send(sessionId, content, mode = "steer") {
      if (typeof sc.prompt !== "function") return { accepted: false };
      const blocks = [{ type: "text", text: String(content ?? "") }];
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
      const trySend = (m) =>
        sc.prompt(
          { requestId: randomUUID(), sessionId, mode: m, content: blocks, clientTimeZone: tz },
          AbortSignal.timeout(30_000),
        );
      try {
        await trySend(mode);
        return { accepted: true };
      } catch (err) {
        if (mode === "steer") {
          await trySend("queue");
          return { accepted: true };
        }
        throw err;
      }
    },
    async stop(sessionId) {
      if (typeof sc.cancel === "function") await sc.cancel({ sessionId }).catch(() => {});
    },
  };
}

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

  const readPointer = () => existsSync(activeFile) ? JSON.parse(readFileSync(activeFile, "utf8")) : { current: null, prev: null };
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
    const kernel = await mod.bootKernel({ ...runtimeBootOptions, signal: controller.signal });
    return { kernel, controller, abs };
  }

  async function drainInFlight() {
    if (inFlight === 0) return;
    await new Promise((res) => drainWaiters.push(res));
  }
  function flushQueue() { while (callQueue.length > 0) callQueue.shift()(); }

  function bindWebServers(kernel) {
    for (const d of bridgeDisposers) { try { d(); } catch { /* ignore */ } }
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
      writePointer({ current: targetBundlePath, prev: prevPath ?? readPointer().prev });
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
    if (!target) throw new Error(`No active kernel pointer in ${activeFile}`);
    return swapTo(target);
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
      if (inFlight === 0 && drainWaiters.length > 0) while (drainWaiters.length > 0) drainWaiters.shift()();
    }
  }

  return {
    start, swapTo, reload, callTool,
    setBootOptions(patch) { runtimeBootOptions = { ...runtimeBootOptions, ...patch }; },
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
      for (const d of bridgeDisposers) { try { d(); } catch { /* ignore */ } }
      bridgeDisposers.clear();
      if (currentController) currentController.abort();
      if (currentKernel) await currentKernel.dispose();
      currentKernel = null;
      swapping = false;
      flushQueue();
    },
  };
}

const CAPABILITY_SIGNPOST =
  "[工作台能力路标] " +
  "加新功能→往 .workbench/parts/ 扔 1 个 .mjs/.ts 或带 # @wb-part 头的 .py（零编译热生效，槽内有 15 行样板）；" +
  "接外部模型/外部 Harness→通用 ACP stdio USB-C 槽（external-router）或 DSH 原生 ctx.llm.registerAdapter；" +
  "查已有能力/面板→调 wb_surface(catalog) 或读 parts-manifest.json；" +
  "开关零件/改角色模型→DSH 原生「设置 → 工作台」或右下角抽屉。";

export function apply(ctx, config = {}) {
  const distDir = config.distDir ?? join(PKG_ROOT, "dist");
  const configPath = config.configPath ?? DEFAULT_CONFIG_PATH;
  const defineToolFn = typeof config.defineTool === "function" ? config.defineTool : HOST_DEFINE_TOOL;
  const userCfg = readUserConfig(configPath);
  const initialWorkspaceDir = config.workspaceDir ?? process.env.DSH_WORKBENCH_WORKSPACE ?? userCfg.workspaceDir ?? process.cwd();
  let lastHostSessionId = null;
  let hostSessionRuntime = null;
  let hostWebServer = null;
  let lastKnownApiBase = null;
  let lastLlmSyncErrors = [];
  let pool = null;
  const pendingSpawns = [];
  const sessionRoleCache = new Map();
  const confinedAgentRoles = new WeakMap();
  if (!globalThis[STABLE_LLM_KEY]) globalThis[STABLE_LLM_KEY] = new Map();
  const llmAdapterHandles = globalThis[STABLE_LLM_KEY];

  const resolveLlmService = (fallback) =>
    ctx?.root?.get?.("llm") ?? ctx?.get?.("llm") ?? ctx?.llm ?? fallback ?? null;
  const resolveAttachmentsService = () =>
    ctx?.root?.get?.("attachments") ?? ctx?.get?.("attachments") ?? null;
  const resolveApprovalService = () =>
    ctx?.root?.get?.("approval") ?? ctx?.get?.("approval") ?? null;
  const resolveAgentsService = () =>
    ctx?.root?.get?.("agents") ?? ctx?.get?.("agents") ?? null;

  function findLiveAgent(sidHint) {
    const agentsSvc = resolveAgentsService();
    if (!agentsSvc || typeof agentsSvc.list !== "function") return null;
    let list = [];
    try { list = agentsSvc.list(); } catch { return null; }
    if (!Array.isArray(list) || list.length === 0) return null;
    const hint = typeof sidHint === "string" ? sidHint.trim() : "";
    if (hint) {
      const exact = list.find((a) => a?.session?.id === hint);
      if (exact) return exact;
    }
    if (lastHostSessionId) {
      const byLast = list.find((a) => a?.session?.id === lastHostSessionId);
      if (byLast) return byLast;
    }
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const a = list[i];
      const id = a?.session?.id;
      const role = typeof id === "string" ? sessionRoleCache.get(id) : undefined;
      if (role && role !== "coordinator") continue;
      if (a?.session?.id) return a;
    }
    return list[list.length - 1] ?? null;
  }

  function applyConfinementOnce(kernel, agent, roleId) {
    if (!kernel || typeof kernel.confineAgent !== "function" || !agent || !roleId) {
      return { applied: false, alreadyConfined: false, denied: [], skipped: [] };
    }
    const prev = confinedAgentRoles.get(agent);
    if (prev && prev.roleId === roleId) {
      return { applied: true, alreadyConfined: true, denied: prev.denied, skipped: [] };
    }
    try {
      const res = kernel.confineAgent(agent, roleId);
      if (res?.applied) confinedAgentRoles.set(agent, { roleId, denied: res.denied ?? [] });
      return { ...(res ?? { applied: false, denied: [], skipped: [] }), alreadyConfined: false };
    } catch {
      return { applied: false, alreadyConfined: false, denied: [], skipped: [] };
    }
  }

  function confineAgentWhenReady(entry, agent, roleIdOrLookup) {
    const run = () => {
      const k = entry?.loader?.getKernel?.();
      if (!k) return;
      const roleId = typeof roleIdOrLookup === "function" ? roleIdOrLookup(k) : roleIdOrLookup;
      if (roleId) applyConfinementOnce(k, agent, roleId);
    };
    if (entry?.loader?.getKernel?.()) run();
    else if (entry?.startPromise) void entry.startPromise.then(run).catch(() => {});
  }

  function confineAlreadyLiveBoundAgents(kernel) {
    if (!kernel || typeof kernel.resolveRoleForSession !== "function") return;
    const agentsSvc = resolveAgentsService();
    if (!agentsSvc || typeof agentsSvc.list !== "function") return;
    let list = [];
    try { list = agentsSvc.list(); } catch { return; }
    for (const agent of list) {
      const sid = agent?.session?.id;
      if (typeof sid !== "string" || !sid.trim()) continue;
      const role = kernel.resolveRoleForSession(sid.trim());
      if (role) applyConfinementOnce(kernel, agent, role.id);
    }
  }

  async function requestHostApproval(req) {
    const approvalSvc = resolveApprovalService();
    const agentsSvc = resolveAgentsService();
    if (!approvalSvc || typeof approvalSvc.request !== "function" || !agentsSvc) return "unavailable";
    let list = [];
    try { list = typeof agentsSvc.list === "function" ? agentsSvc.list() : []; } catch { return "unavailable"; }
    const activeAgent =
      list.find((a) => a?.session?.id === lastHostSessionId && approvalSvc.approvalStateOf?.(a.session)?.turnOpen) ??
      list.find((a) => approvalSvc.approvalStateOf?.(a.session)?.turnOpen) ??
      null;
    if (!activeAgent) return "unavailable";
    const policy = typeof approvalSvc.effectivePolicy === "function"
      ? approvalSvc.effectivePolicy(activeAgent.session)
      : approvalSvc.approvalStateOf?.(activeAgent.session)?.policy;
    // In DSH "danger-full-access" (policy === "never"), approvalSvc.request() immediately returns "rejected"
    // without showing any prompt. Returning "unavailable" keeps process-kill red line fail-closed (denied)
    // while allowing non-destructive commands to run cleanly instead of aborting the ACP turn.
    if (policy === "never") return "unavailable";
    try {
      return await approvalSvc.request({
        agent: activeAgent,
        toolName: req.toolName,
        callId: req.callId,
        reason: req.reason,
        signal: req.signal,
      });
    } catch { return "unavailable"; }
  }

  const resolveApiBase = () => {
    if (hostWebServer) {
      try {
        const origin = typeof hostWebServer.getOrigin === "function"
          ? hostWebServer.getOrigin()
          : (typeof hostWebServer.port === "number" ? `http://${hostWebServer.host || "127.0.0.1"}:${hostWebServer.port}` : null);
        if (origin) {
          const apiBase = `${origin.replace(/\/+$/, "")}/api/workbench-v2`;
          if (apiBase !== lastKnownApiBase) {
            lastKnownApiBase = apiBase;
            persistRuntimeEndpoint(apiBase, origin);
          }
          return apiBase;
        }
      } catch { /* webServer not listening yet */ }
    }
    return lastKnownApiBase;
  };

  function disposeHostLlmAdapters() {
    for (const dispose of llmAdapterHandles.values()) {
      try { dispose?.(); } catch { /* ignore */ }
    }
    llmAdapterHandles.clear();
  }

  function syncHostLlmAdapters(kernel, fallbackLlm) {
    const llmSvc = resolveLlmService(fallbackLlm);
    if (!llmSvc || typeof llmSvc.registerAdapter !== "function") return;
    disposeHostLlmAdapters();
    lastLlmSyncErrors = [];
    const adapters = typeof kernel?.getLlmAdapters === "function" ? kernel.getLlmAdapters() : [];
    for (const entry of adapters) {
      if (!entry?.provider || !entry?.adapter) continue;
      try {
        const handle = llmSvc.registerAdapter([entry.provider], entry.adapter);
        if (typeof handle === "function") llmAdapterHandles.set(entry.provider, handle);
      } catch (err) {
        lastLlmSyncErrors.push(`${entry.provider}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const toolsSvc = ctx?.root?.get?.("tools") ?? ctx?.get?.("tools") ?? ctx?.tools;
  if (!globalThis[STABLE_TOOLS_KEY]) globalThis[STABLE_TOOLS_KEY] = new Map();
  const toolStore = globalThis[STABLE_TOOLS_KEY];

  function registerOneHostTool(tool) {
    if (!defineToolFn || !toolsSvc || typeof toolsSvc.register !== "function" || toolStore.has(tool.name)) return;
    const def = defineToolFn({
      name: tool.name,
      description: tool.description,
      parameters: toDshParameters(tool.parameters),
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_input, out) => [{ type: "text", text: JSON.stringify(out, null, 2) }],
      },
      async execute(args, execCtx) {
        const sid = execCtx?.sessionId;
        if (typeof sid === "string" && sid.trim()) lastHostSessionId = sid.trim();
        const entry = pool.resolveEntry({ sessionId: sid });
        const k = entry.loader.getKernel();
        const boundRole = sid && typeof k?.resolveRoleForSession === "function" ? k.resolveRoleForSession(sid)?.category : undefined;
        const data = await entry.loader.callTool(tool.name, args ?? {}, {
          actor: sid ?? "dsh",
          role: boundRole ?? execCtx?.agentPreset,
        });
        return { ok: true, data };
      },
    });
    const dispose = toolsSvc.register(def);
    toolStore.set(tool.name, { def, dispose: typeof dispose === "function" ? dispose : undefined });
  }

  function syncHostTools(kernel) {
    if (!defineToolFn || !toolsSvc || typeof toolsSvc.register !== "function" || !kernel) return;
    const activeTools = kernel.getChassis().getTools();
    const activeNames = new Set(activeTools.map((t) => t.name));
    for (const [tname, entry] of [...toolStore.entries()]) {
      if (!activeNames.has(tname)) {
        try { entry.dispose?.(); } catch { /* ignore */ }
        toolStore.delete(tname);
      }
    }
    for (const t of activeTools) registerOneHostTool(t);
  }

  const onBeforeSpawn = (info) => {
    if (info?.roleId) {
      pendingSpawns.push({
        roleId: info.roleId,
        workspaceDir: resolveMainWorkspace(info.cwd) || pool?.getActiveWorkspaceDir?.() || initialWorkspaceDir,
      });
    }
  };

  const resolveSessionRuntime = () => {
    if (!hostSessionRuntime) {
      const sc = ctx?.root?.get?.("sessionController") ?? ctx?.get?.("sessionController");
      const rt = createDshSessionRuntime(sc, onBeforeSpawn);
      if (rt) {
        hostSessionRuntime = rt;
        pool?.registerRuntimeOnAll?.(rt);
      }
    }
    return hostSessionRuntime;
  };

  const buildBootOpts = (wsDir, cfg = readUserConfig(configPath), isPrimary = false) => ({
    workspaceDir: wsDir,
    disabledParts: cfg.disabledParts,
    sessionRuntime: resolveSessionRuntime() ?? undefined,
    config: {
      ...config,
      roleModels: cfg.roleModels,
      disabledParts: cfg.disabledParts,
      deferRepeatToHost: true,
      ...(cfg.externalRouters ? { externalRouters: cfg.externalRouters } : {}),
      pkgRoot: PKG_ROOT,
      getApiBase: resolveApiBase,
      getWorkspaceDir: () => (isPrimary ? (pool?.getActiveWorkspaceDir?.() || wsDir) : wsDir),
      getAttachments: resolveAttachmentsService,
      requestApproval: requestHostApproval,
    },
  });

  const webServerHandlers = {
    getState: (_req, url) => {
      const k = pool.resolveEntryForUrl(url).loader.getKernel();
      return k?.getState ? k.getState() : { workspaceDir: pool.getActiveWorkspaceDir(), panels: [], parts: [] };
    },
    listParts: (_req, url) => pool.resolveEntryForUrl(url).loader.getKernel()?.listParts?.() ?? [],
    handleSurface: (body, _req, url) =>
      pool.resolveEntryForUrl(url).loader.callTool("wb_surface", body, { actor: "ui", role: "coordinator" }),
    invokeTool: async (body, _req, url) => {
      const target = pool.resolveEntry({
        workspaceDir: typeof body.workspaceDir === "string" ? body.workspaceDir : url?.searchParams?.get("workspaceDir") || undefined,
        sessionId: typeof body.sessionId === "string" ? body.sessionId : url?.searchParams?.get("sessionId") || undefined,
      });
      const name = typeof body.name === "string" ? body.name : "";
      const args = body.args && typeof body.args === "object" ? body.args : {};
      const actor = typeof body.actor === "string" ? body.actor : "external";
      const role = typeof body.role === "string" ? body.role : undefined;
      return { ok: true, data: await target.loader.callTool(name, args, { actor, role }) };
    },
    onClientsChanged: (count) => pool.setActiveClients(count),
    onEvent: (listener) => pool.subscribeAllEvents((ev, payload) => listener(ev, payload)),
    extraRoutes: () => {
      const primaryRoutes = pool.primary.loader.getKernel()?.getRoutes?.() ?? [];
      return primaryRoutes.map((route) => ({
        suffix: route.suffix,
        handler: async (routeCtx) => {
          const targetKernel = pool.resolveEntryForUrl(routeCtx.url).loader.getKernel();
          const matched = targetKernel?.getRoutes?.().find((r) => r.suffix === route.suffix);
          if (matched) return matched.handler(routeCtx);
          return route.handler(routeCtx);
        },
      }));
    },
    getConfig: async () => {
      const llmSvc = resolveLlmService();
      let hostLlmProviders = [];
      let registeredModelsCount = {};
      try {
        if (typeof llmSvc?.listProviders === "function") hostLlmProviders = llmSvc.listProviders();
        if (typeof llmSvc?.listModels === "function") {
          for (const pid of llmAdapterHandles.keys()) {
            try {
              const list = await Promise.race([
                llmSvc.listModels(pid),
                new Promise((resolve) => setTimeout(() => resolve([]), 4000)),
              ]);
              registeredModelsCount[pid] = Array.isArray(list) ? list.length : 0;
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      return {
        ...readUserConfig(configPath),
        workspaceDir: pool.getActiveWorkspaceDir(),
        activeWorkspaces: pool.listWorkspaces(),
        lastSessionId: lastHostSessionId,
        sessionControllerReady: Boolean(resolveSessionRuntime()),
        llmReady: Boolean(llmSvc && typeof llmSvc.registerAdapter === "function"),
        registeredLlmProviders: [...llmAdapterHandles.keys()],
        registeredModelsCount,
        hostLlmProviders,
        llmSyncErrors: lastLlmSyncErrors,
        apiBase: resolveApiBase(),
        configPath,
      };
    },
    async togglePart(body) {
      const partId = typeof body.partId === "string" ? body.partId.trim() : "";
      const enabled = Boolean(body.enabled);
      if (!partId) throw new Error("partId is required");
      const cur = readUserConfig(configPath);
      const set = new Set(cur.disabledParts);
      if (enabled) set.delete(partId); else set.add(partId);
      const next = { ...cur, disabledParts: [...set] };
      writeUserConfig(configPath, next);
      await pool.reloadAll((wsDir) => buildBootOpts(wsDir, next, wsDir === pool.primary.workspaceDir));
      const k = pool.resolveEntry().loader.getKernel();
      return { ok: true, partId, enabled, parts: k ? k.listParts() : [] };
    },
    async updateConfig(body) {
      const cur = readUserConfig(configPath);
      const next = {
        ...cur,
        ...(body.roleModels && typeof body.roleModels === "object" ? { roleModels: body.roleModels } : {}),
        ...(typeof body.workspaceDir === "string" && body.workspaceDir.trim() ? { workspaceDir: body.workspaceDir.trim() } : {}),
      };
      if (next.workspaceDir) pool.setActiveWorkspaceDir(next.workspaceDir);
      writeUserConfig(configPath, next);
      await pool.reloadAll((wsDir) => buildBootOpts(wsDir, next, wsDir === pool.primary.workspaceDir));
      if (body.seedDropin === true) pool.resolveEntry().loader.getKernel()?.seedDropinExamples?.();
      return { ok: true, config: next, workspaceDir: pool.getActiveWorkspaceDir() };
    },
    async bindProject(body) {
      const rt = resolveSessionRuntime();
      const liveAgent = findLiveAgent(body?.sessionId);
      const liveSid = typeof liveAgent?.session?.id === "string" && liveAgent.session.id.trim() ? liveAgent.session.id.trim() : "";
      const liveCwd = resolveMainWorkspace(liveAgent?.session?.cwd ?? liveAgent?.session?.header?.cwd);
      const explicitWs = typeof body?.workspaceDir === "string" && body.workspaceDir.trim() ? body.workspaceDir.trim() : "";
      const wsDir = explicitWs
        ? pool.setActiveWorkspaceDir(explicitWs)
        : (liveCwd ? pool.setActiveWorkspaceDir(liveCwd) : pool.getActiveWorkspaceDir());
      const entry = pool.ensureWorkspace(wsDir);
      if (entry.startPromise) await entry.startPromise;
      const kernel = entry.loader.getKernel();
      if (rt) kernel?.getChassis?.()?.registerRuntime?.(rt);
      const sid = (typeof body?.sessionId === "string" && body.sessionId.trim()) || liveSid || lastHostSessionId || `dsh-human-${Date.now()}`;
      lastHostSessionId = sid;
      pool.bindSessionWorkspace(sid, wsDir);
      const orch = kernel?.getOrchestrator?.();
      if (!orch) throw new Error("会话编排零件（session-orchestrator）未启用");
      const res = await orch.ensure({ sessionId: sid });
      const confinement = liveAgent
        ? applyConfinementOnce(kernel, liveAgent, "coordinator")
        : { applied: false, alreadyConfined: false, denied: [], skipped: [] };
      return {
        ok: res.ok,
        sessionId: sid,
        workspaceDir: wsDir,
        sessionControllerReady: Boolean(rt),
        confined: {
          applied: Boolean(confinement.applied),
          alreadyConfined: Boolean(confinement.alreadyConfined),
          deniedCount: Array.isArray(confinement.denied) ? confinement.denied.length : 0,
        },
        result: res,
      };
    },
  };

  pool = createWorkspacePool({
    primaryWorkspaceDir: initialWorkspaceDir,
    createLoaderForWorkspace: (wsDir, { isPrimary, onKernelReady }) =>
      createBootloader({
        distDir,
        bootOptions: buildBootOpts(wsDir, userCfg, isPrimary),
        onKernelReady: (kernel) => {
          onKernelReady?.(kernel);
          confineAlreadyLiveBoundAgents(kernel);
        },
        webServerHandlers: isPrimary ? webServerHandlers : {},
      }),
    onPrimaryKernelReady: (kernel) => {
      syncHostTools(kernel);
      syncHostLlmAdapters(kernel);
    },
  });

  const primaryLoader = pool.primary.loader;

  const disabledSet = new Set(userCfg.disabledParts);
  const manifestTools = readManifestTools();
  for (const tool of manifestTools) {
    if (!disabledSet.has(tool.partId ?? "")) registerOneHostTool(tool);
  }
  pool.primary.startPromise = primaryLoader.start().catch(() => {});

  if (typeof ctx?.on === "function") {
    ctx.on("agent/created", ({ agent } = {}) => {
      const sid = agent?.session?.id;
      const rawCwd = agent?.session?.cwd ?? agent?.session?.header?.cwd;
      const pending = pendingSpawns.length > 0 ? pendingSpawns.shift() : undefined;

      if (pending) {
        // Spawned Worker / QA (possibly inside `.worktrees/T-xxxx`): bind to its main workspace, NEVER clobber activeWorkspaceDir.
        if (typeof sid === "string" && sid.trim()) {
          pool.bindSessionWorkspace(sid.trim(), pending.workspaceDir);
          sessionRoleCache.set(sid.trim(), pending.roleId);
        }
        const entry = pool.ensureWorkspace(pending.workspaceDir);
        confineAgentWhenReady(entry, agent, pending.roleId);
        return;
      }

      const mainWs = typeof rawCwd === "string" && rawCwd.trim() ? resolveMainWorkspace(rawCwd) : "";
      if (mainWs && !config.workspaceDir) pool.setActiveWorkspaceDir(mainWs);
      if (typeof sid === "string" && sid.trim()) {
        lastHostSessionId = sid.trim();
        pool.bindSessionWorkspace(sid.trim(), mainWs || pool.getActiveWorkspaceDir());
      }

      const entry = pool.resolveEntry({ sessionId: sid, workspaceDir: mainWs || undefined });
      confineAgentWhenReady(entry, agent, (k) => {
        const bySid = typeof sid === "string" ? k.resolveRoleForSession?.(sid) : undefined;
        if (bySid) return bySid.id;
        if (entry !== pool.primary && typeof sid === "string") {
          const primaryRole = pool.primary.loader.getKernel()?.resolveRoleForSession?.(sid);
          if (primaryRole) return primaryRole.id;
        }
        const preset = agent?.session?.header?.agentPreset ?? agent?.session?.header?.preset;
        if (typeof preset === "string") {
          const known = k.getChassis().getRoles().find((r) => r.id === preset);
          if (known) return known.id;
        }
        return "";
      });
    });

    ctx.on("tools/pre-execute", async (exec, next) => {
      const sid = exec?.agent?.session?.id ?? exec?.sessionId ?? lastHostSessionId ?? "default";
      const k = pool.resolveEntry({ sessionId: typeof sid === "string" ? sid : undefined }).loader.getKernel();
      if (k && typeof k.checkToolCall === "function") {
        const toolName = exec?.tool?.name ?? exec?.name ?? exec?.toolName ?? "";
        const args = exec?.args ?? exec?.input ?? exec?.params ?? {};
        const decision = await k.checkToolCall(String(sid), String(toolName), args);
        if (decision && decision.allow === false) {
          throw new Error(decision.reason || `Execution guard blocked tool "${toolName}"`);
        }
      }
      return typeof next === "function" ? next() : undefined;
    });

    ctx.on("tools/post-execute", async (exec, _result, next) => {
      const downstream = typeof next === "function" ? await next() : undefined;
      const sid = exec?.agent?.session?.id ?? exec?.sessionId ?? lastHostSessionId ?? "";
      const k = pool.resolveEntry({ sessionId: typeof sid === "string" && sid ? sid : undefined }).loader.getKernel();
      if (!k || typeof k.collectToolResultContexts !== "function") return downstream;
      const role = typeof sid === "string" && sid ? k.resolveRoleForSession?.(sid) : undefined;
      const toolName = String(exec?.tool?.name ?? exec?.name ?? exec?.toolName ?? "");
      const extras = await k.collectToolResultContexts({
        sessionId: String(sid || "default"),
        actor: role?.id ?? String(sid || "coordinator"),
        role: role?.category,
        toolName,
        args: exec?.args ?? exec?.input ?? {},
      });
      if (!extras.length) return downstream;
      const existing = Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : [];
      const injected = extras.map((text) => ({ role: "user", content: [{ type: "text", text }] }));
      return { ...(downstream && typeof downstream === "object" ? downstream : {}), additionalContexts: [...existing, ...injected] };
    });

    ctx.on("dispose", () => {
      disposeHostLlmAdapters();
      void pool.stopAll();
    });
  }
  process.once("beforeExit", () => {
    disposeHostLlmAdapters();
    void pool.stopAll();
  });

  if (typeof ctx?.inject === "function") {
    ctx.inject(["webServer"], (scoped) => {
      if (!scoped?.webServer) return;
      hostWebServer = scoped.webServer;
      primaryLoader.attachWebServer(scoped.webServer);
      resolveApiBase();
      for (const delay of [1000, 3000, 8000]) {
        const t = setTimeout(() => { resolveApiBase(); }, delay);
        t.unref?.();
      }
    });
    ctx.inject(["llm"], (scoped) => {
      if (!scoped?.llm) return;
      syncHostLlmAdapters(primaryLoader.getKernel(), scoped.llm);
    });
    ctx.inject(["sessionController"], (scoped) => {
      const rt = createDshSessionRuntime(scoped?.sessionController, onBeforeSpawn);
      if (!rt) return;
      hostSessionRuntime = rt;
      pool.registerRuntimeOnAll(rt);
    });
    ctx.inject(["systemPrompt"], (scoped) => {
      if (typeof scoped?.systemPrompt?.section !== "function") return;
      scoped.systemPrompt.section({
        name: "dsh-workbench-v2",
        order: 3,
        text: (promptCtx) => {
          const sid = promptCtx?.agent?.session?.id;
          if (typeof sid !== "string") return "";
          const role = pool.resolveEntry({ sessionId: sid }).loader.getKernel()?.resolveRoleForSession?.(sid);
          if (!role) return "";
          return (
            `[DSH 工作台 · 角色 ${role.name} (${role.id})]\n${role.promptInjection}\n` +
            role.rules.map((r) => `- ${r}`).join("\n") +
            `\n${CAPABILITY_SIGNPOST}`
          );
        },
      });
    });
  }
  return primaryLoader;
}
