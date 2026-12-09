/**
 * DSH webServer HTTP/SSE handler adapters for dsh-workbench-v2.
 * Delegates state, surface actions, tool invocation, part toggles, config, and model refresh.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeShellHash, readUserConfig, writeUserConfig } from "./host-config.js";
import { normalizeWorkspaceKey, resolveMainWorkspace } from "./workspace-pool.js";

function parseMaxWorkers(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return undefined;
}

/** Disk truth for "this workspace already has a bound coordinator". Never mutates anything. */
function readBoundHostSessionId(wsDir) {
  if (typeof wsDir !== "string" || !wsDir.trim()) return "";
  try {
    const raw = JSON.parse(readFileSync(join(wsDir, ".workbench", "sessions.json"), "utf8").replace(/^\uFEFF/, ""));
    return raw && typeof raw.hostSessionId === "string" ? raw.hostSessionId.trim() : "";
  } catch {
    return "";
  }
}

export function createWebServerHandlers({
  pool,
  config,
  configPath,
  pkgRoot = "",
  loaderDir = "",
  bootShellHash = "",
  buildBootOpts,
  resolveApiBase,
  resolveSessionRuntime,
  hostBridge,
  llmAdapterHandles,
  getLastHostSessionId,
  setLastHostSessionId,
}) {
  /** First paint must never read an empty shell while the kernel is still booting. */
  const awaitEntryReady = async (entry) => {
    if (entry?.startPromise) {
      try { await entry.startPromise; } catch { /* boot failure surfaces as empty state below */ }
    }
    return entry;
  };

  /** Disk hash of the built browser bundle; the kernel owns the implementation when reachable. */
  const clientBundleHash = () => {
    try {
      const fromKernel = pool.primary?.loader?.getKernel?.()?.getClientBundleHash?.();
      if (typeof fromKernel === "string") return fromKernel;
    } catch { /* fall through */ }
    return "";
  };

  /** shellDirty is only true when both fingerprints are real and actually differ. */
  const shellFingerprint = () => {
    const disk = computeShellHash(loaderDir);
    return {
      shellHash: bootShellHash,
      diskShellHash: disk,
      shellDirty: Boolean(bootShellHash) && Boolean(disk) && bootShellHash !== disk,
    };
  };

  /** Tell every open page that newer UI code is on disk; the client swaps it in place. */
  const broadcastClientReload = (reason) => {
    const payload = {
      event: "client.reload",
      clientBundleHash: clientBundleHash(),
      reason: String(reason || "manual"),
      at: new Date().toISOString(),
    };
    const reached = typeof pool.emitAll === "function" ? pool.emitAll("client.reload", payload) : 0;
    return { ...payload, reached };
  };

  return {
    getState: async (_req, url) => {
      const entry = pool.resolveEntryForUrl(url);
      await awaitEntryReady(entry);
      const k = entry.loader.getKernel();
      return k?.getState ? k.getState() : { workspaceDir: pool.getActiveWorkspaceDir(), panels: [], parts: [] };
    },
    listParts: async (_req, url) => {
      const entry = pool.resolveEntryForUrl(url);
      await awaitEntryReady(entry);
      return entry.loader.getKernel()?.listParts?.() ?? [];
    },
    handleSurface: (body, _req, url) =>
      pool.resolveEntryForUrl(url).loader.callTool(
        "wb_surface",
        { ...(body && typeof body === "object" ? body : {}), force: body?.force === true },
        { actor: "ui", role: "coordinator" },
      ),
    invokeTool: async (body, _req, url) => {
      const wsDir = typeof body.workspaceDir === "string" ? body.workspaceDir : url?.searchParams?.get("workspaceDir") || undefined;
      const sid = typeof body.sessionId === "string" ? body.sessionId : url?.searchParams?.get("sessionId") || undefined;
      const target = pool.resolveEntry({ workspaceDir: wsDir, sessionId: sid });
      const name = typeof body.name === "string" ? body.name : "";
      const args = body.args && typeof body.args === "object" ? body.args : {};
      const actor = typeof body.actor === "string" ? body.actor : "external";
      const k = target.loader.getKernel?.();
      const boundRole = sid && typeof k?.resolveRoleForSession === "function" ? k.resolveRoleForSession(sid) : undefined;
      let role;
      let roleId;
      if (boundRole) {
        role = boundRole.category;
        roleId = boundRole.id;
      } else if (body.role !== undefined || body.roleId !== undefined) {
        role = typeof body.role === "string" ? body.role.trim() : "";
        roleId = typeof body.roleId === "string" && body.roleId.trim() ? body.roleId.trim() : undefined;
      } else {
        role = "coordinator";
      }
      return { ok: true, data: await target.loader.callTool(name, args, { actor, role, ...(roleId ? { roleId } : {}), ...(sid ? { sessionId: sid } : {}) }) };
    },
    onClientsChanged: (count) => pool.setActiveClients(count),
    emitEvent: (event, payload, url) => {
      const chassis = pool.resolveEntryForUrl(url).loader.getKernel()?.getChassis?.();
      if (chassis && typeof chassis.emit === "function") chassis.emit(event, payload);
    },
    onEvent: (listener) =>
      pool.subscribeAllEvents((ev, payload, wsDir) => listener(ev, payload, wsDir ? normalizeWorkspaceKey(wsDir) : "")),
    resolveWorkspaceKey: (url) => normalizeWorkspaceKey(pool.resolveEntryForUrl(url).workspaceDir),
    extraRoutes: () => {
      const primaryRoutes = pool.primary.loader.getKernel()?.getRoutes?.() ?? [];
      return primaryRoutes.map((route) => ({
        suffix: route.suffix,
        ...(route.kind ? { kind: route.kind } : {}),
        handler: async (routeCtx) => {
          const entry = pool.resolveEntryForUrl(routeCtx.url);
          await awaitEntryReady(entry);
          const targetKernel = entry.loader.getKernel();
          const matched = targetKernel?.getRoutes?.().find((r) => r.suffix === route.suffix);
          if (matched) return matched.handler(routeCtx);
          return route.handler(routeCtx);
        },
      }));
    },
    getConfig: async () => {
      // First paint may race the kernel boot; the disk hash must reflect a booted kernel's view.
      await awaitEntryReady(pool.primary);
      const llmSvc = hostBridge.resolveLlmService();
      let hostLlmProviders = [];
      const registeredModelsCount = {};
      const availableModelGroups = [];
      try {
        if (typeof llmSvc?.listProviders === "function") hostLlmProviders = llmSvc.listProviders();
        const orderedProviders = [];
        const seenProviders = new Set();
        for (const p of Array.isArray(hostLlmProviders) ? hostLlmProviders : []) {
          const pid = typeof p === "string" ? p.trim() : typeof p?.id === "string" ? p.id.trim() : "";
          const pname = typeof p === "object" && typeof p?.name === "string" ? p.name.trim() : pid;
          if (!pid || seenProviders.has(pid)) continue;
          seenProviders.add(pid);
          orderedProviders.push({ id: pid, name: pname || pid });
        }
        for (const pid of llmAdapterHandles.keys()) {
          if (typeof pid !== "string" || !pid.trim() || seenProviders.has(pid)) continue;
          seenProviders.add(pid);
          orderedProviders.push({ id: pid, name: pid });
        }
        if (typeof llmSvc?.listModels === "function" && orderedProviders.length > 0) {
          const results = await Promise.all(
            orderedProviders.map(async (prov) => {
              try {
                const list = await Promise.race([
                  Promise.resolve(llmSvc.listModels(prov.id)),
                  new Promise((resolve) => setTimeout(() => resolve([]), 4000)),
                ]);
                return { prov, list: Array.isArray(list) ? list : [] };
              } catch {
                return { prov, list: [] };
              }
            }),
          );
          for (const { prov, list } of results) {
            if (llmAdapterHandles.has(prov.id)) registeredModelsCount[prov.id] = list.length;
            const validModels = [];
            for (const m of list) {
              if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
              const id = m.id.trim();
              const name = typeof m.name === "string" && m.name.trim() ? m.name.trim() : id;
              const badgeText = m.badge && typeof m.badge.text === "string" && m.badge.text.trim() ? m.badge.text.trim() : "";
              validModels.push({ provider: prov.id, id, name, ...(badgeText ? { badge: badgeText } : {}) });
            }
            if (validModels.length > 0) {
              availableModelGroups.push({
                provider: prov.id,
                providerName: prov.name || prov.id,
                models: validModels,
              });
            }
          }
        }
      } catch { /* ignore */ }
      const userCfg = readUserConfig(configPath);
      const shell = shellFingerprint();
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
        availableModelGroups,
        hostLlmProviders,
        llmSyncErrors: hostBridge.getLastLlmSyncErrors(),
        apiBase: resolveApiBase(),
        configPath,
        /* Two-tier hot swap: the bundle can always be replaced in place; the shell cannot. */
        ...shell,
        clientBundleHash: clientBundleHash(),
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
      broadcastClientReload(`part-toggle:${partId}`);
      return { ok: true, partId, enabled, parts: k ? k.listParts() : [] };
    },
    async updateConfig(body) {
      const cur = readUserConfig(configPath);
      const maxWorkers = parseMaxWorkers(body.maxConcurrentWorkers);
      const next = {
        ...cur,
        ...(body.roleModels && typeof body.roleModels === "object" ? { roleModels: body.roleModels } : {}),
        ...(Array.isArray(body.externalRouters) ? { externalRouters: body.externalRouters } : {}),
        ...(typeof body.workspaceDir === "string" && body.workspaceDir.trim() ? { workspaceDir: body.workspaceDir.trim() } : {}),
        ...(maxWorkers !== undefined ? { maxConcurrentWorkers: maxWorkers } : {}),
      };
      if (next.workspaceDir) pool.setActiveWorkspaceDir(next.workspaceDir);
      writeUserConfig(configPath, next);
      await pool.reloadAll((wsDir) => buildBootOpts(wsDir, next, wsDir === pool.primary.workspaceDir));
      if (body.seedDropin === true) pool.resolveEntry().loader.getKernel()?.seedDropinExamples?.();
      broadcastClientReload("config-updated");
      return { ok: true, config: next, workspaceDir: pool.getActiveWorkspaceDir() };
    },
    /**
     * Human/CLI reload entry: report staleness, hot-swap the browser bundle, or refuse honestly.
     * A process restart is deliberately NOT performed here — that belongs to host-reloader.
     */
    async reloadHost(body) {
      const raw = typeof body?.mode === "string" ? body.mode.trim().toLowerCase() : "auto";
      const mode = ["auto", "hot", "restart", "status", "cancel"].includes(raw) ? raw : "auto";
      const shell = shellFingerprint();
      const hash = clientBundleHash();
      if (mode === "status") {
        const status = { ok: true, mode, clientBundleHash: hash, ...shell, hotReady: Boolean(hash) };
        try { pool.emitAll?.("reload.status", { event: "reload.status", ...status, at: new Date().toISOString() }); } catch { /* best effort */ }
        return status;
      }
      if (mode === "hot" || (mode === "auto" && !shell.shellDirty)) {
        if (!hash) return { ok: false, mode, ...shell, error: "磁盘上还没有构建产物：请先跑 npm run build" };
        if (configPath) {
          const diskCfg = readUserConfig(configPath);
          await pool.reloadAll((wsDir) => buildBootOpts(wsDir, diskCfg, wsDir === pool.primary.workspaceDir));
        }
        const sent = broadcastClientReload(mode === "hot" ? "manual-hot" : "auto-hot");
        return { ok: true, mode, ...shell, clientBundleHash: hash, kernelReloaded: true, broadcast: true, reached: sent.reached, at: sent.at };
      }
      if (mode === "restart") {
        return {
          ok: false, mode, ...shell, clientBundleHash: hash, needsHostReloader: true,
          error: "进程重启由 host-reloader（双空闲静默自启）提供，本入口只报告状态、不抢焦点也不强杀宿主",
        };
      }
      if (mode === "cancel") {
        return { ok: false, mode, ...shell, error: "当前没有待执行的静默重启" };
      }
      // auto + shellDirty: the only honest answer is "a restart is needed, and it is not ours to do".
      return {
        ok: false, mode, ...shell, clientBundleHash: hash, needsHostReloader: true,
        error: "静态外壳已变更（shellDirty），仅热更浏览器包不足以生效；请等 host-reloader 在双空闲后静默自启",
      };
    },
    async refreshModels(body, _req, url) {
      if (configPath) {
        const diskCfg = readUserConfig(configPath);
        await pool.reloadAll((wsDir) => buildBootOpts(wsDir, diskCfg, wsDir === pool.primary.workspaceDir));
      }
      const target = pool.resolveEntry({
        workspaceDir: typeof body?.workspaceDir === "string" ? body.workspaceDir : url?.searchParams?.get("workspaceDir") || undefined,
        sessionId: typeof body?.sessionId === "string" ? body.sessionId : url?.searchParams?.get("sessionId") || undefined,
      });
      const kernel = target.loader.getKernel();
      const profileId = typeof body?.profileId === "string" && body.profileId.trim() ? body.profileId.trim() : undefined;
      const counts = (await kernel?.refreshExternalModels?.(profileId)) ?? {};
      return { ok: true, counts };
    },
    async bindProject(body, _req, url) {
      const rt = resolveSessionRuntime();
      const wantSpawn = body?.spawn === true || body?.reincarnate === true;
      const rawSid = typeof body?.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : "";
      const urlWs = url?.searchParams?.get?.("workspaceDir")?.trim() || "";
      const explicitWs = typeof body?.workspaceDir === "string" && body.workspaceDir.trim()
        ? body.workspaceDir.trim()
        : urlWs;
      let isExternal = !wantSpawn && (body?.external === true || rawSid.startsWith("external:"));
      let liveAgent = !wantSpawn && !isExternal ? hostBridge.findLiveAgent(rawSid || undefined) : null;
      const liveSid = typeof liveAgent?.session?.id === "string" && liveAgent.session.id.trim() ? liveAgent.session.id.trim() : "";
      const liveCwd = resolveMainWorkspace(liveAgent?.session?.cwd ?? liveAgent?.session?.header?.cwd);
      // findLiveAgent may fall back to another live session; only trust its cwd when it is truly ours.
      const liveAgentMatches = !rawSid || (typeof liveAgent?.session?.id === "string" && liveAgent.session.id.trim() === rawSid);
      // Without an explicit workspaceDir the bind may only re-target the currently active
      // project; a session whose liveCwd points elsewhere must not silently hijack another one.
      const requestedWs = explicitWs ? resolveMainWorkspace(explicitWs) : pool.getActiveWorkspaceDir();

      let sid = "";
      let force = body?.force === true;
      let coordModel;
      let previousSessionId = null;

      if (wantSpawn) {
        if (!rt || typeof rt.spawn !== "function") {
          throw new Error("宿主会话控制器（sessionController）尚未就绪，无法自动拉起主控会话");
        }
        previousSessionId = readBoundHostSessionId(requestedWs) || null;
        const diskCfg = configPath ? readUserConfig(configPath) : null;
        const rawModel = diskCfg?.roleModels?.coordinator ?? config?.roleModels?.coordinator;
        if (rawModel && typeof rawModel.model === "string" && rawModel.model.trim()) {
          coordModel = {
            ...(typeof rawModel.provider === "string" && rawModel.provider.trim() ? { provider: rawModel.provider.trim() } : {}),
            model: rawModel.model.trim(),
          };
        }
        const wsName = requestedWs.split(/[\\/]+/).filter(Boolean).pop() || "工作区";
        const title = typeof body?.title === "string" && body.title.trim()
          ? body.title.trim()
          : (previousSessionId ? `[主控转生] ${wsName}` : `[主控] ${wsName}`);
        const spawned = await rt.spawn({
          roleId: "coordinator",
          cwd: requestedWs,
          title,
          ...(coordModel ? { model: coordModel } : {}),
        });
        const spawnedSid = typeof spawned?.sessionId === "string" ? spawned.sessionId.trim() : "";
        if (!spawnedSid) throw new Error("自动创建主控会话未返回有效 sessionId");
        sid = spawnedSid;
        isExternal = false;
        force = true;
        liveAgent = hostBridge.findLiveAgent(sid);
      } else {
        sid = isExternal
          ? (rawSid || "external:client")
          : (rawSid || liveSid || getLastHostSessionId() || `dsh-human-${Date.now()}`);
      }

      // Read-only protection: a plain /bind must never steal an existing coordinator or silently
      // cross project boundaries. Takeover requires an explicit force:true.
      const boundHost = readBoundHostSessionId(requestedWs);
      const crossProject = !wantSpawn && !explicitWs && liveAgentMatches && Boolean(liveCwd) &&
        normalizeWorkspaceKey(liveCwd) !== normalizeWorkspaceKey(requestedWs);
      if (!force && ((boundHost && boundHost !== sid) || crossProject)) {
        return {
          ok: false,
          blocked: true,
          reason: "already_bound",
          hostSessionId: boundHost || null,
          workspaceDir: requestedWs,
        };
      }
      const wsDir = pool.setActiveWorkspaceDir(requestedWs);
      const entry = pool.ensureWorkspace(wsDir);
      if (entry.startPromise) await entry.startPromise;
      const kernel = entry.loader.getKernel();
      if (rt) kernel?.getChassis?.()?.registerRuntime?.(rt);
      if (!isExternal) setLastHostSessionId(sid);
      pool.bindSessionWorkspace(sid, wsDir);
      const orch = kernel?.getOrchestrator?.();
      if (!orch) throw new Error("会话编排零件（session-orchestrator）未启用");
      const res = await orch.ensure({ sessionId: sid, ...(coordModel ? { model: coordModel } : {}) });
      if (!liveAgent && !isExternal) liveAgent = hostBridge.findLiveAgent(sid);
      const confinement = liveAgent
        ? hostBridge.applyConfinementOnce(kernel, liveAgent, "coordinator")
        : { applied: false, alreadyConfined: false, denied: [], skipped: [] };

      const recoverySummary = typeof res?.recoverySummary === "string" ? res.recoverySummary : "";
      if (wantSpawn) {
        try {
          pool.emitAll?.("coordinator.reincarnated", {
            event: "coordinator.reincarnated",
            sessionId: sid,
            previousSessionId,
            workspaceDir: wsDir,
            recoverySummary,
            reason: typeof body?.reason === "string" && body.reason.trim()
              ? body.reason.trim()
              : (previousSessionId ? "reincarnate" : "spawn"),
            at: new Date().toISOString(),
          });
        } catch { /* best-effort broadcast */ }

        const customPrompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
        if (typeof rt.send === "function" && (customPrompt || body?.wake === true)) {
          const wsName = wsDir.split(/[\\/]+/).filter(Boolean).pop() || "工作区";
          const wakeText = customPrompt || (previousSessionId
            ? `[主控转生交接] 你是刚转生接棒的新主控会话（上下文全新干净，旧会话已归档）。当前台面磁盘恢复摘要：${recoverySummary || "空白开局"}。请用两三句话向用户报到并确认当前台面进度。`
            : `[主控就位] 已为工程 ${wsName} 自动开启主控会话（台面状态：${recoverySummary || "空白开局"}）。请简短报到。`);
          try { await rt.send(sid, wakeText, "queue"); } catch { /* best-effort */ }
        }
      }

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
        ...(wantSpawn ? {
          spawned: true,
          reincarnated: Boolean(previousSessionId),
          previousSessionId,
          recoverySummary,
        } : {}),
        result: res,
      };
    },
  };
}
