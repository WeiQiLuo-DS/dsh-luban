/**
 * DSH webServer HTTP/SSE handler adapters for dsh-workbench-v2.
 * Delegates state, surface actions, tool invocation, part toggles, config, and model refresh.
 */
import { readUserConfig, writeUserConfig } from "./host-config.js";
import { normalizeWorkspaceKey, resolveMainWorkspace } from "./workspace-pool.js";

function parseMaxWorkers(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return undefined;
}

export function createWebServerHandlers({
  pool,
  config,
  configPath,
  buildBootOpts,
  resolveApiBase,
  resolveSessionRuntime,
  hostBridge,
  llmAdapterHandles,
  getLastHostSessionId,
  setLastHostSessionId,
}) {
  return {
    getState: (_req, url) => {
      const k = pool.resolveEntryForUrl(url).loader.getKernel();
      return k?.getState ? k.getState() : { workspaceDir: pool.getActiveWorkspaceDir(), panels: [], parts: [] };
    },
    listParts: (_req, url) => pool.resolveEntryForUrl(url).loader.getKernel()?.listParts?.() ?? [],
    handleSurface: (body, _req, url) =>
      pool.resolveEntryForUrl(url).loader.callTool("wb_surface", body, { actor: "ui", role: "coordinator" }),
    invokeTool: async (body, _req, url) => {
      const wsDir = typeof body.workspaceDir === "string" ? body.workspaceDir : url?.searchParams?.get("workspaceDir") || undefined;
      const sid = typeof body.sessionId === "string" ? body.sessionId : url?.searchParams?.get("sessionId") || undefined;
      const target = pool.resolveEntry({ workspaceDir: wsDir, sessionId: sid });
      const name = typeof body.name === "string" ? body.name : "";
      const args = body.args && typeof body.args === "object" ? body.args : {};
      const actor = typeof body.actor === "string" ? body.actor : "external";
      const role = typeof body.role === "string" ? body.role : undefined;
      return { ok: true, data: await target.loader.callTool(name, args, { actor, role, ...(sid ? { sessionId: sid } : {}) }) };
    },
    onClientsChanged: (count) => pool.setActiveClients(count),
    onEvent: (listener) =>
      pool.subscribeAllEvents((ev, payload, wsDir) => listener(ev, payload, wsDir ? normalizeWorkspaceKey(wsDir) : "")),
    resolveWorkspaceKey: (url) => normalizeWorkspaceKey(pool.resolveEntryForUrl(url).workspaceDir),
    extraRoutes: () => {
      const primaryRoutes = pool.primary.loader.getKernel()?.getRoutes?.() ?? [];
      return primaryRoutes.map((route) => ({
        suffix: route.suffix,
        ...(route.kind ? { kind: route.kind } : {}),
        handler: async (routeCtx) => {
          const targetKernel = pool.resolveEntryForUrl(routeCtx.url).loader.getKernel();
          const matched = targetKernel?.getRoutes?.().find((r) => r.suffix === route.suffix);
          if (matched) return matched.handler(routeCtx);
          return route.handler(routeCtx);
        },
      }));
    },
    getConfig: async () => {
      const llmSvc = hostBridge.resolveLlmService();
      let hostLlmProviders = [];
      const registeredModelsCount = {};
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
      const userCfg = readUserConfig(configPath);
      return {
        ...userCfg,
        maxConcurrentWorkers: userCfg.maxConcurrentWorkers ?? config.maxConcurrentWorkers ?? 2,
        workspaceDir: pool.getActiveWorkspaceDir(),
        activeWorkspaces: pool.listWorkspaces(),
        lastSessionId: getLastHostSessionId(),
        sessionControllerReady: Boolean(resolveSessionRuntime()),
        llmReady: Boolean(llmSvc && typeof llmSvc.registerAdapter === "function"),
        registeredLlmProviders: [...llmAdapterHandles.keys()],
        registeredModelsCount,
        hostLlmProviders,
        llmSyncErrors: hostBridge.getLastLlmSyncErrors(),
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
      const maxWorkers = parseMaxWorkers(body.maxConcurrentWorkers);
      const next = {
        ...cur,
        ...(body.roleModels && typeof body.roleModels === "object" ? { roleModels: body.roleModels } : {}),
        ...(typeof body.workspaceDir === "string" && body.workspaceDir.trim() ? { workspaceDir: body.workspaceDir.trim() } : {}),
        ...(maxWorkers !== undefined ? { maxConcurrentWorkers: maxWorkers } : {}),
      };
      if (next.workspaceDir) pool.setActiveWorkspaceDir(next.workspaceDir);
      writeUserConfig(configPath, next);
      await pool.reloadAll((wsDir) => buildBootOpts(wsDir, next, wsDir === pool.primary.workspaceDir));
      if (body.seedDropin === true) pool.resolveEntry().loader.getKernel()?.seedDropinExamples?.();
      return { ok: true, config: next, workspaceDir: pool.getActiveWorkspaceDir() };
    },
    async refreshModels(body, _req, url) {
      const target = pool.resolveEntry({
        workspaceDir: typeof body?.workspaceDir === "string" ? body.workspaceDir : url?.searchParams?.get("workspaceDir") || undefined,
        sessionId: typeof body?.sessionId === "string" ? body.sessionId : url?.searchParams?.get("sessionId") || undefined,
      });
      const kernel = target.loader.getKernel();
      const profileId = typeof body?.profileId === "string" && body.profileId.trim() ? body.profileId.trim() : undefined;
      const counts = (await kernel?.refreshExternalModels?.(profileId)) ?? {};
      return { ok: true, counts };
    },
    async bindProject(body) {
      const rt = resolveSessionRuntime();
      const rawSid = typeof body?.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : "";
      const isExternal = body?.external === true || rawSid.startsWith("external:");
      const liveAgent = isExternal ? null : hostBridge.findLiveAgent(rawSid || undefined);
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
      const sid = isExternal
        ? (rawSid || "external:antigravity")
        : (rawSid || liveSid || getLastHostSessionId() || `dsh-human-${Date.now()}`);
      if (!isExternal) setLastHostSessionId(sid);
      pool.bindSessionWorkspace(sid, wsDir);
      const orch = kernel?.getOrchestrator?.();
      if (!orch) throw new Error("会话编排零件（session-orchestrator）未启用");
      const res = await orch.ensure({ sessionId: sid });
      const confinement = liveAgent
        ? hostBridge.applyConfinementOnce(kernel, liveAgent, "coordinator")
        : { applied: false, alreadyConfined: false, denied: [], skipped: [] };
      return {
        ok: res.ok,
        external: isExternal,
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
}
