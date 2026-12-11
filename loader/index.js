/**
 * Immutable static proxy shell for dsh-workbench-v2.
 * Resolves host `@deepseek-ai/dsh-tools`, manages per-workspace kernels,
 * syncs native tools/LLM adapters/systemPrompt sections, and bridges webServer.
 */
import { randomUUID } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createBootloader } from "./bootloader.js";
import { createHostBridge, cursorEventFor } from "./host-bridge.js";
import {
  computeShellHash,
  createDshSessionRuntime,
  loadDefineTool,
  persistRuntimeEndpoint,
  readManifestTools,
  readRecentHumanMessages,
  readUserConfig,
  resolveDshRoot,
  resolveWorkbenchHome,
} from "./host-config.js";
import { recoverRestartHandoff } from "./restart-handoff.js";
import { createWebServerHandlers } from "./web-handlers.js";
import { createWorkspacePool, normalizeWorkspaceKey, resolveMainWorkspace } from "./workspace-pool.js";

export { createBootloader };
export const name = "dsh-workbench-v2";
export const inject = ["tools"];

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOADER_DIR = dirname(fileURLToPath(import.meta.url));
/* Fingerprint of the shell we are actually running: `/config` compares it to disk. */
const BOOT_SHELL_HASH = computeShellHash(LOADER_DIR);
const STABLE_TOOLS_KEY = Symbol.for("dsh-workbench-v2.dynamic-tools");
const STABLE_LLM_KEY = Symbol.for("dsh-workbench-v2.dynamic-llm");
const HOST_DEFINE_TOOL = await loadDefineTool();

const CAPABILITY_SIGNPOST =
  "[外骨骼工作台能力路标] " +
  "加新功能→往 .workbench/parts/ 扔 1 个 .mjs/.ts 或带 # @wb-part 头的 .py（零编译热生效，槽内有 15 行样板）；" +
  "手机遥控/微信QQ飞书通知→wb_remote 或右下角「📱 手机遥控」面板；" +
  "接外部模型/配角色分工→见 wb_bridge(manual)《装机模型引导》（只查本机 ACP CLI 与密钥环境变量名，绝不打印明文，接入 externalRouters 后刷出下拉选项）；" +
  "查已有能力/面板→调 wb_surface(catalog) 或读 parts-manifest.json；" +
  "开关零件/改角色模型→DSH 原生「设置 → 外骨骼工作台」或右下角抽屉。";

function formatRolePromptSection(role, frozen) {
  const suffix = frozen ? `\n\n${frozen}` : "";
  return `[DSH 外骨骼工作台 · 角色 ${role.name} (${role.id})]\n${role.promptInjection}\n${role.rules.map((r) => `- ${r}`).join("\n")}\n${CAPABILITY_SIGNPOST}${suffix}`;
}

export function apply(ctx, config = {}) {
  const workbenchHome = resolveWorkbenchHome(config.homeDir);
  const distDir = config.distDir ?? join(PKG_ROOT, "dist");
  const configPath = config.configPath ?? join(workbenchHome, "config.json");
  const endpointPath = config.runtimeEndpointPath ?? join(workbenchHome, "runtime-endpoint.json");
  const defineToolFn = typeof config.defineTool === "function" ? config.defineTool : HOST_DEFINE_TOOL;
  const userCfg = readUserConfig(configPath);
  const initialWorkspaceDir = config.workspaceDir ?? process.env.DSH_WORKBENCH_WORKSPACE ?? userCfg.workspaceDir ?? process.cwd();

  let lastHostSessionId = null;
  let hostSessionRuntime = null;
  let hostWebServer = null;
  let lastKnownApiBase = null;
  let pool = null;
  const pendingSpawns = [];
  const sessionRoleCache = new Map();
  if (!globalThis[STABLE_LLM_KEY]) globalThis[STABLE_LLM_KEY] = new Map();
  if (!globalThis[STABLE_TOOLS_KEY]) globalThis[STABLE_TOOLS_KEY] = new Map();

  const hostBridge = createHostBridge({
    ctx,
    defineToolFn,
    toolStore: globalThis[STABLE_TOOLS_KEY],
    llmAdapterHandles: globalThis[STABLE_LLM_KEY],
    sessionRoleCache,
    getPool: () => pool,
    getLastHostSessionId: () => lastHostSessionId,
    setLastHostSessionId: (sid) => { lastHostSessionId = sid; },
  });

  const resolveApiBase = () => {
    if (!hostWebServer) return lastKnownApiBase;
    try {
      const origin = typeof hostWebServer.getOrigin === "function"
        ? hostWebServer.getOrigin()
        : (typeof hostWebServer.port === "number" ? `http://${hostWebServer.host || "127.0.0.1"}:${hostWebServer.port}` : null);
      if (origin) {
        const apiBase = `${origin.replace(/\/+$/, "")}/api/workbench-v2`;
        if (apiBase !== lastKnownApiBase) {
          lastKnownApiBase = apiBase;
          persistRuntimeEndpoint(apiBase, origin, endpointPath);
        }
        return apiBase;
      }
    } catch { /* webServer not listening yet */ }
    return lastKnownApiBase;
  };

  /* Runtime host facts: a launch plan must describe what actually runs, never a guess. */
  const readHostFacts = () => {
    let origin = "";
    try {
      if (typeof hostWebServer?.getOrigin === "function") origin = String(hostWebServer.getOrigin() || "");
    } catch { /* not listening yet */ }
    if (!origin && typeof hostWebServer?.port === "number") {
      origin = `http://${hostWebServer.host || "127.0.0.1"}:${hostWebServer.port}`;
    }
    if (!origin) {
      const apiBase = resolveApiBase();
      if (apiBase) { try { origin = new URL(apiBase).origin; } catch { /* ignore */ } }
    }
    let derivedPort = null;
    try { derivedPort = origin ? Number(new URL(origin).port) || null : null; } catch { /* ignore */ }
    return {
      execPath: process.execPath,
      execArgv: Array.isArray(process.execArgv) ? process.execArgv.slice() : [],
      argv: process.argv.slice(),
      cwd: process.cwd(),
      pid: process.pid,
      electron: Boolean(process.versions?.electron),
      origin,
      port: typeof hostWebServer?.port === "number" ? hostWebServer.port : derivedPort,
      profile: typeof config.profile === "string" && config.profile.trim()
        ? config.profile.trim()
        : (process.env.DSH_PROFILE?.trim() || "default"),
    };
  };

  /** Static shell changed on disk? Only a real process restart can pick that up. */
  const readShellDirty = () => {
    const disk = computeShellHash(LOADER_DIR);
    return Boolean(BOOT_SHELL_HASH) && Boolean(disk) && BOOT_SHELL_HASH !== disk;
  };

  /**
   * One reload controller per process, not per workspace: an armed restart belongs to the whole
   * host, so a coordinator in workspace B must see and cancel what workspace A armed.
   */
  const reloadHub = { controller: null };

  /** Sessions mid-turn block a restart; aggregate every live workspace kernel. */
  const readBusySnapshot = () => {
    let sessionsBusy = 0;
    let workspaces = [];
    try {
      workspaces = pool?.listWorkspaces?.() ?? [];
    } catch { /* pool not ready yet */ }
    for (const workspaceDir of workspaces) {
      try {
        const kernel = pool.resolveEntry({ workspaceDir }).loader.getKernel();
        const sessions = kernel?.getOrchestrator?.()?.snapshot?.()?.sessions ?? {};
        for (const binding of Object.values(sessions)) {
          if (binding && binding.status === "busy") sessionsBusy += 1;
        }
      } catch { /* a missing orchestrator means no worker is mid-turn */ }
    }
    const hostBusy = hostBridge.countBusyHostSessions();
    return { sessionsBusy: sessionsBusy + hostBusy, hostBusy, jobsBusy: 0 };
  };

  /** Ticket columns across every known workspace; a restart must never interrupt any project. */
  const readTicketBusy = () => {
    const dirs = new Set();
    try {
      for (const dir of pool?.listWorkspaces?.() ?? []) dirs.add(dir);
    } catch { /* pool not ready yet */ }
    try {
      const active = pool?.getActiveWorkspaceDir?.();
      if (active) dirs.add(active);
    } catch { /* ignore */ }
    let inProgress = 0;
    let inReview = 0;
    for (const workspaceDir of dirs) {
      if (typeof workspaceDir !== "string" || !workspaceDir.trim()) continue;
      for (const [column, weight] of [["in-progress", "inProgress"], ["in-review", "inReview"]]) {
        try {
          const count = readdirSync(join(workspaceDir, ".workbench", "tickets", column), { withFileTypes: true })
            .filter((entry) => entry.isDirectory()).length;
          if (weight === "inProgress") inProgress += count;
          else inReview += count;
        } catch { /* no tickets in this workspace */ }
      }
    }
    return { inProgress, inReview };
  };

  const onBeforeSpawn = (info) => {
    if (!info?.roleId) return undefined;
    const rec = {
      roleId: info.roleId,
      workspaceDir: resolveMainWorkspace(info.cwd) || pool?.getActiveWorkspaceDir?.() || initialWorkspaceDir,
      spawnCwd: typeof info.cwd === "string" && info.cwd.trim() ? normalizeWorkspaceKey(info.cwd.trim()) : "",
      createdAt: Date.now(),
    };
    pendingSpawns.push(rec);
    return () => {
      const idx = pendingSpawns.indexOf(rec);
      if (idx >= 0) pendingSpawns.splice(idx, 1);
    };
  };

  const createHostSessionRuntime = (sc) =>
    createDshSessionRuntime(sc, onBeforeSpawn, {
      dshRoot: resolveDshRoot(),
      getWorkspaceController: () => {
        try { return ctx?.root?.get?.("workspaceController") ?? ctx?.get?.("workspaceController") ?? null; } catch { return null; }
      },
    });

  const resolveSessionRuntime = () => {
    if (!hostSessionRuntime) {
      const sc = ctx?.root?.get?.("sessionController") ?? ctx?.get?.("sessionController");
      const rt = createHostSessionRuntime(sc);
      if (rt) { hostSessionRuntime = rt; pool?.registerRuntimeOnAll?.(rt); }
    }
    return hostSessionRuntime;
  };

  const liveActivityCache = new Map();
  const lastCursorEmit = new Map();
  const warmedBootMemory = new Map();
  const warmInFlight = new Map();
  const warmVersion = new Map();
  const sessionFrozenMemory = new Map();

  function recordLiveActivity(sid, entry) {
    if (!sid || typeof sid !== "string") return;
    let buf = liveActivityCache.get(sid);
    if (!buf) { buf = []; liveActivityCache.set(sid, buf); }
    buf.push(entry);
    if (buf.length > 30) buf.splice(0, buf.length - 30);
  }

  function warmBootMemory(kernel, wsDir, force = false) {
    const key = normalizeWorkspaceKey(wsDir || "");
    if (!key || !kernel || typeof kernel.getBootMemory !== "function") return;
    if (!force && warmInFlight.has(key)) return warmInFlight.get(key);
    const ver = (warmVersion.get(key) ?? 0) + 1;
    warmVersion.set(key, ver);
    const p = Promise.resolve(kernel.getBootMemory())
      .then((text) => {
        if (warmVersion.get(key) === ver && typeof text === "string") {
          warmedBootMemory.set(key, text);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (warmVersion.get(key) === ver) warmInFlight.delete(key);
      });
    warmInFlight.set(key, p);
    return p;
  }

  const buildBootOpts = (wsDir, cfg = readUserConfig(configPath), isPrimary = false) => ({
    workspaceDir: wsDir,
    homeDir: workbenchHome,
    disabledParts: cfg.disabledParts,
    sessionRuntime: resolveSessionRuntime() ?? undefined,
    getSessionFeed: (sid) => (typeof sid === "string" ? [...(liveActivityCache.get(sid) ?? [])] : []),
    getHostSessionTurnState: (sid) => hostBridge.getHostSessionTurnState(sid),
    readHumanMessages: (sid, sinceIso, maxChars) => readRecentHumanMessages(ctx, sid, sinceIso, maxChars),
    config: {
      ...config,
      roleModels: cfg.roleModels,
      disabledParts: cfg.disabledParts,
      ...(cfg.maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers: cfg.maxConcurrentWorkers } : {}),
      deferRepeatToHost: true,
      ...(cfg.externalRouters ? { externalRouters: cfg.externalRouters } : {}),
      ...(cfg.corpusDirs ? { corpusDirs: cfg.corpusDirs } : {}),
      ...(cfg.memoryDir ? { memoryDir: cfg.memoryDir } : {}),
      pkgRoot: PKG_ROOT,
      getApiBase: resolveApiBase,
      reloadKernels: () => {
        const diskCfg = configPath ? readUserConfig(configPath) : cfg;
        return pool.reloadAll((targetWs) => buildBootOpts(targetWs, diskCfg, targetWs === pool.primary.workspaceDir));
      },
      /* host-reloader facts: live host shape, shell freshness, idle snapshot, bound coordinator. */
      hostFacts: readHostFacts,
      getShellDirty: readShellDirty,
      getBusySnapshot: readBusySnapshot,
      getTicketBusy: readTicketBusy,
      getCoordinatorSessionId: () => {
        const targetWs = isPrimary ? (pool?.getActiveWorkspaceDir?.() || wsDir) : wsDir;
        const bound = pool?.resolveEntry?.({ workspaceDir: targetWs })?.loader?.getKernel?.()?.getOrchestrator?.()?.snapshot?.()?.hostSessionId;
        if (typeof bound === "string" && bound.trim()) return bound.trim();
        if (lastHostSessionId && pool?.hasSessionBinding?.(lastHostSessionId)) {
          const mapped = pool.workspaceForSession(lastHostSessionId);
          if (mapped && normalizeWorkspaceKey(mapped) === normalizeWorkspaceKey(targetWs)) return lastHostSessionId;
        }
        return "";
      },
      spawnCoordinator: (opts = {}) =>
        webServerHandlers.bindProject({
          ...(opts && typeof opts === "object" ? opts : {}),
          workspaceDir: (opts && typeof opts.workspaceDir === "string" && opts.workspaceDir.trim())
            ? opts.workspaceDir.trim()
            : wsDir,
          spawn: true,
          force: true,
        }),
      getDshIm: () => {
        try { return ctx?.root?.get?.("dshIm") ?? ctx?.get?.("dshIm") ?? null; } catch { return null; }
      },
      /* Process-wide reload state and event fan-out shared by every workspace kernel. */
      reloadHub,
      emitWorkbenchEvent: (event, payload) => {
        try {
          pool?.emitAll?.(event, payload);
        } catch { /* a closed bridge must not break the scheduler */ }
      },
      getWorkspaceDir: () => (isPrimary ? (pool?.getActiveWorkspaceDir?.() || wsDir) : wsDir),
      isCoordinatorBound: (targetWs) => {
        const cleanWs = typeof targetWs === "string" ? targetWs.trim() : "";
        if (!cleanWs) return false;
        const norm = cleanWs.replace(/\\/g, "/").toLowerCase();
        if (norm.endsWith("/mobile-life-workspace") || norm.includes("/mobile-life-workspace/") || norm.endsWith("/mobile-errand-tmp") || norm.includes("/mobile-errand-tmp/")) {
          return false;
        }
        return Boolean(pool?.resolveEntry({ workspaceDir: cleanWs })?.loader?.getKernel?.()?.getOrchestrator?.()?.snapshot?.().hostAttached);
      },
      getCoordinatorPrompt: async (targetWs) => {
        const cleanWs = typeof targetWs === "string" ? targetWs.trim() : "";
        if (!cleanWs) return "";
        const norm = cleanWs.replace(/\\/g, "/").toLowerCase();
        if (norm.endsWith("/mobile-life-workspace") || norm.includes("/mobile-life-workspace/") || norm.endsWith("/mobile-errand-tmp") || norm.includes("/mobile-errand-tmp/")) {
          return "";
        }
        const entry = pool?.resolveEntry({ workspaceDir: cleanWs });
        const k = entry?.loader?.getKernel?.();
        const bound = Boolean(k?.getOrchestrator?.()?.snapshot?.().hostAttached);
        let isWb = false;
        if (!bound) {
          try { isWb = statSync(join(cleanWs, ".workbench")).isDirectory(); } catch { isWb = false; }
        }
        if (!bound && !isWb) return "";
        const coordRole = k?.getChassis?.()?.getRoles?.().find((r) => r.id === "coordinator");
        if (!coordRole) return "";
        const key = normalizeWorkspaceKey(entry?.workspaceDir || targetWs || "");
        let frozen = warmedBootMemory.get(key) ?? "";
        if (!frozen && typeof k?.getBootMemory === "function") {
          try {
            const text = await k.getBootMemory();
            if (typeof text === "string") {
              frozen = text;
              if (key) warmedBootMemory.set(key, text);
            }
          } catch { /* best-effort */ }
        }
        return formatRolePromptSection(coordRole, frozen.trim());
      },
      getAttachments: hostBridge.resolveAttachmentsService,
      requestApproval: (req) => hostBridge.requestHostApproval(req),
    },
  });

  const webServerHandlers = createWebServerHandlers({
    pool: {
      get primary() { return pool.primary; },
      resolveEntry: (h) => pool.resolveEntry(h),
      resolveEntryForUrl: (u) => pool.resolveEntryForUrl(u),
      getActiveWorkspaceDir: () => pool.getActiveWorkspaceDir(),
      setActiveWorkspaceDir: (d) => pool.setActiveWorkspaceDir(d),
      ensureWorkspace: (d) => pool.ensureWorkspace(d),
      bindSessionWorkspace: (s, d) => pool.bindSessionWorkspace(s, d),
      listWorkspaces: () => pool.listWorkspaces(),
      reloadAll: (fn) => pool.reloadAll(fn),
      setActiveClients: (c) => pool.setActiveClients(c),
      subscribeAllEvents: (l) => pool.subscribeAllEvents(l),
      emitAll: (event, payload) => pool.emitAll(event, payload),
    },
    config,
    configPath,
    pkgRoot: PKG_ROOT,
    loaderDir: LOADER_DIR,
    bootShellHash: BOOT_SHELL_HASH,
    buildBootOpts,
    resolveApiBase,
    resolveSessionRuntime,
    hostBridge,
    llmAdapterHandles: globalThis[STABLE_LLM_KEY],
    getLastHostSessionId: () => lastHostSessionId,
    setLastHostSessionId: (sid) => { lastHostSessionId = sid; },
  });

  pool = createWorkspacePool({
    primaryWorkspaceDir: initialWorkspaceDir,
    createLoaderForWorkspace: (wsDir, { isPrimary, onKernelReady }) =>
      createBootloader({
        distDir,
        bootOptions: buildBootOpts(wsDir, userCfg, isPrimary),
        onKernelReady: (kernel) => {
          onKernelReady?.(kernel);
          if (!isPrimary) {
            for (const t of kernel.getChassis?.()?.getTools?.() ?? []) {
              hostBridge.registerOneHostTool(t);
            }
          }
          hostBridge.confineAlreadyLiveBoundAgents(kernel);
          warmBootMemory(kernel, wsDir, true);
          const chassis = kernel.getChassis?.();
          chassis?.on?.("qa.reviewed", () => warmBootMemory(kernel, wsDir, true));
          chassis?.on?.("dropin.changed", () => {
            hostBridge.syncHostTools(kernel);
            hostBridge.confineAlreadyLiveBoundAgents(kernel);
          });
          chassis?.on?.("role.updated", () => {
            hostBridge.confineAlreadyLiveBoundAgents(kernel);
          });
        },
        webServerHandlers: isPrimary ? webServerHandlers : {},
      }),
    onPrimaryKernelReady: (kernel) => {
      hostBridge.syncHostTools(kernel);
      hostBridge.syncHostLlmAdapters(kernel);
    },
  });

  const primaryLoader = pool.primary.loader;
  const disabledSet = new Set(userCfg.disabledParts);
  for (const tool of readManifestTools(PKG_ROOT)) {
    if (!disabledSet.has(tool.partId ?? "")) hostBridge.registerOneHostTool(tool);
  }
  /* A boot that finds a pending handoff is the restarted instance: restore, rebind, wake, mark done. */
  let handoffRecoveryDone = false;
  let handoffRecoveryPending = false;
  let handoffRecoveryAttempts = 0;
  let primaryReady = false;
  const recoverHandoffIfAny = () => {
    if (handoffRecoveryDone || handoffRecoveryPending) return;
    handoffRecoveryPending = true;
    const timer = setTimeout(async () => {
      handoffRecoveryPending = false;
      if (handoffRecoveryDone) return;
      // Both host seams and the kernel must be live before rebinding a coordinator or swapping kernels.
      if (!hostWebServer || !resolveSessionRuntime() || !primaryReady) {
        if (handoffRecoveryAttempts++ < 40) recoverHandoffIfAny();
        return;
      }
      handoffRecoveryDone = true;
      try {
        const result = await recoverRestartHandoff({
          workbenchHome,
          configPath,
          deps: {
            reloadAll: (next) => pool.reloadAll((wsDir) => buildBootOpts(wsDir, next, wsDir === pool.primary.workspaceDir)),
            setActiveWorkspaceDir: (dir) => pool.setActiveWorkspaceDir(dir),
            bindProject: (body) => webServerHandlers.bindProject(body),
            getKernel: () => primaryLoader.getKernel(),
            existsDir: (dir) => {
              try {
                return statSync(dir).isDirectory();
              } catch {
                return false;
              }
            },
          },
        });
        if (result?.recovered) {
          console.log(`[dsh-workbench-v2] restart handoff recovered (${result.runId ?? "unknown"})`);
          try {
            pool?.emitAll?.("reload.recovered", {
              event: "reload.recovered",
              runId: result.runId ?? "",
              apiBase: resolveApiBase() ?? "",
              at: new Date().toISOString(),
            });
          } catch { /* ignore notification broadcast failure */ }
        }
      } catch (error) {
        console.warn("[dsh-workbench-v2] restart handoff recovery failed:", error instanceof Error ? error.message : String(error));
      }
    }, 800);
    timer.unref?.();
  };

  pool.primary.startPromise = primaryLoader.start().catch(() => {});
  void pool.primary.startPromise.then(() => {
    primaryReady = true;
    recoverHandoffIfAny();
  });

  const hasWorkbenchDir = (dir) => {
    if (typeof dir !== "string" || !dir.trim()) return false;
    try { return statSync(join(dir.trim(), ".workbench")).isDirectory(); } catch { return false; }
  };

  const workspaceHasBoundCoordinator = (wsDir) => {
    if (typeof wsDir !== "string" || !wsDir.trim()) return false;
    try {
      return Boolean(pool?.resolveEntry({ workspaceDir: wsDir })?.loader?.getKernel?.()?.getOrchestrator?.()?.snapshot?.().hostSessionId);
    } catch {
      return false;
    }
  };

  if (typeof ctx?.on === "function") {
    ctx.on("agent/created", ({ agent } = {}) => {
      const sid = agent?.session?.id;
      const rawCwd = agent?.session?.cwd ?? agent?.session?.header?.cwd;
      const now = Date.now();
      while (pendingSpawns.length > 0 && now - pendingSpawns[0].createdAt > 30_000) pendingSpawns.shift();
      const agentCwdKey = typeof rawCwd === "string" && rawCwd.trim() ? normalizeWorkspaceKey(rawCwd.trim()) : "";
      const matchIdx = agentCwdKey ? pendingSpawns.findIndex((p) => p.spawnCwd && p.spawnCwd === agentCwdKey) : -1;
      const pending = matchIdx >= 0 ? pendingSpawns.splice(matchIdx, 1)[0] : undefined;
      if (pending) {
        if (typeof sid === "string" && sid.trim()) {
          pool.bindSessionWorkspace(sid.trim(), pending.workspaceDir);
          sessionRoleCache.set(sid.trim(), pending.roleId);
        }
        hostBridge.confineAgentWhenReady(pool.ensureWorkspace(pending.workspaceDir), agent, pending.roleId);
        return;
      }
      const mainWs = typeof rawCwd === "string" && rawCwd.trim() ? resolveMainWorkspace(rawCwd) : "";
      const currentWs = pool.getActiveWorkspaceDir();
      const isWbDir = Boolean(mainWs) && hasWorkbenchDir(mainWs);
      const boundCurrent = workspaceHasBoundCoordinator(currentWs);
      const sameAsCurrent = Boolean(mainWs) && normalizeWorkspaceKey(mainWs) === normalizeWorkspaceKey(currentWs);
      // Helper sessions spawned by sibling plugins in unrelated folders must never hijack an active workbench project.
      if (mainWs && !config.workspaceDir && isWbDir && (!boundCurrent || sameAsCurrent)) {
        pool.setActiveWorkspaceDir(mainWs);
      }
      const tracksWorkbench = isWbDir || sameAsCurrent || (!mainWs && !boundCurrent);
      if (typeof sid === "string" && sid.trim() && tracksWorkbench) {
        lastHostSessionId = sid.trim();
        pool.bindSessionWorkspace(sid.trim(), mainWs || currentWs);
      }
      const entry = pool.resolveEntry({
        sessionId: tracksWorkbench ? sid : undefined,
        workspaceDir: isWbDir || sameAsCurrent ? mainWs : currentWs,
      });
      hostBridge.confineAgentWhenReady(entry, agent, (k) => {
        const bySid = typeof sid === "string" ? k.resolveRoleForSession?.(sid) : undefined;
        if (bySid) return bySid.id;
        if (entry !== pool.primary && typeof sid === "string") {
          const primaryRole = pool.primary.loader.getKernel()?.resolveRoleForSession?.(sid);
          if (primaryRole) return primaryRole.id;
        }
        const preset = agent?.session?.header?.agentPreset ?? agent?.session?.header?.preset;
        const known = typeof preset === "string" ? k.getChassis().getRoles().find((r) => r.id === preset) : undefined;
        return known ? known.id : "";
      });
    });

    ctx.on("tools/pre-execute", async (exec, next) => {
      const targetAgent = exec?.agent;
      const sid = targetAgent?.session?.id ?? exec?.sessionId ?? lastHostSessionId ?? "default";
      const entry = pool.resolveEntry({ sessionId: typeof sid === "string" ? sid : undefined });
      const k = entry.loader.getKernel();
      const toolName = String(exec?.tool?.name ?? exec?.name ?? exec?.toolName ?? "");
      const args = exec?.arguments ?? exec?.args ?? exec?.input ?? exec?.params ?? {};
      const boundRole = typeof sid === "string" ? k?.resolveRoleForSession?.(sid) : undefined;
      const cachedRoleId = !boundRole && typeof sid === "string" ? sessionRoleCache.get(sid) : undefined;
      const role = boundRole ?? (cachedRoleId ? k?.getChassis?.()?.getRoles?.().find((r) => r.id === cachedRoleId) : undefined);
      const execCwd = targetAgent?.session?.cwd ?? targetAgent?.session?.header?.cwd;
      const inWbDir = typeof execCwd === "string" && execCwd.trim() ? hasWorkbenchDir(resolveMainWorkspace(execCwd)) : false;
      const cmdRaw = String(args?.command ?? args?.cmd ?? args?.CommandLine ?? args?.script ?? args?.code ?? args?.text ?? "");
      const hasDangerSignal = toolName === "wb_python" || toolName === "terminal_signal" || /\b(stop-process|taskkill|tskill|pkill|killall|spps|kill|terminate|wmic)\b/i.test(cmdRaw);
      if ((role || inWbDir || hasDangerSignal) && k && typeof k.checkToolCall === "function") {
        const decision = await k.checkToolCall(String(sid), toolName, args, {
          roleCategory: role?.category,
          roleId: role?.id,
          ...(typeof execCwd === "string" && execCwd.trim() ? { cwd: execCwd.trim() } : {}),
          workspaceDir: entry.workspaceDir,
          requestApproval: (req) => hostBridge.requestHostApproval(req, targetAgent),
          signal: exec?.signal,
        });
        if (decision && decision.allow === false) throw new Error(decision.reason || `Execution guard blocked tool "${toolName}"`);
      }
      if (role && k) {
        const orchSnap = k.getOrchestrator?.()?.snapshot?.().sessions?.[String(sid)];
        const ticketId = typeof args?.ticketId === "string" && args.ticketId.trim()
          ? args.ticketId.trim()
          : orchSnap?.activeTicketId;
        const at = new Date().toISOString();
        // Kernel first: the cursor/activity tables live in the hot-reloadable kernel bundle, so
        // changing a hook shape costs a rebuild + pool.reloadAll instead of a whole-process restart.
        const kernelDecision = typeof k.buildPreExecuteCursor === "function"
          ? k.buildPreExecuteCursor({
              sessionId: String(sid),
              toolName,
              args,
              role: { id: role.id, name: role.name, category: role.category },
              at,
              ...(ticketId ? { ticketId } : {}),
            })
          : null;
        if (kernelDecision) {
          if (kernelDecision.activity) {
            recordLiveActivity(String(sid), kernelDecision.activity);
            k.recordToolActivity?.("start", {
              sessionId: String(sid),
              roleId: role.id,
              ...(ticketId ? { ticketId } : {}),
              toolName,
              summary: kernelDecision.activity.summary,
              at,
            });
          }
          if (kernelDecision.cursor) {
            const nowMs = Date.now();
            if (nowMs - (lastCursorEmit.get(String(sid)) ?? 0) >= 400) {
              lastCursorEmit.set(String(sid), nowMs);
              k.getChassis?.()?.emit?.("agent.cursor", { ...kernelDecision.cursor, agent: String(sid), at });
            }
          }
        } else {
          // Fallback for a kernel that predates the hook downshift.
          const detail = typeof args?.filePath === "string" ? args.filePath : typeof args?.path === "string" ? args.path : typeof args?.action === "string" ? args.action : "";
          const summary = `${role.name} 正在执行 ${toolName}${detail ? ` (${detail})` : ""}`;
          recordLiveActivity(String(sid), {
            at,
            tool: toolName,
            phase: "start",
            summary,
            ...(ticketId ? { ticketId } : {}),
          });
          k.recordToolActivity?.("start", {
            sessionId: String(sid),
            roleId: role.id,
            ...(ticketId ? { ticketId } : {}),
            toolName,
            summary,
            at,
          });
          const nowMs = Date.now();
          const cursorEvent = cursorEventFor(toolName, args, role, ticketId);
          if (cursorEvent && nowMs - (lastCursorEmit.get(String(sid)) ?? 0) >= 400) {
            lastCursorEmit.set(String(sid), nowMs);
            k.getChassis?.()?.emit?.("agent.cursor", { ...cursorEvent, agent: String(sid), at });
          }
        }
      }
      return typeof next === "function" ? next() : undefined;
    });

    ctx.on("tools/post-execute", async (exec, _result, next) => {
      const sid = exec?.agent?.session?.id ?? exec?.sessionId ?? "";
      const k = pool.resolveEntry({ sessionId: typeof sid === "string" && sid ? sid : undefined }).loader.getKernel();
      const toolName = String(exec?.tool?.name ?? exec?.name ?? exec?.toolName ?? "");
      const args = exec?.arguments ?? exec?.args ?? exec?.input ?? {};
      const boundRole = typeof sid === "string" && sid ? k?.resolveRoleForSession?.(sid) : undefined;
      const cachedRoleId = !boundRole && typeof sid === "string" && sid ? sessionRoleCache.get(sid) : undefined;
      const role = boundRole ?? (cachedRoleId ? k?.getChassis?.()?.getRoles?.().find((r) => r.id === cachedRoleId) : undefined);
      const orchSnap = role && k && sid ? k.getOrchestrator?.()?.snapshot?.().sessions?.[String(sid)] : undefined;
      const ticketId = typeof args?.ticketId === "string" && args.ticketId.trim() ? args.ticketId.trim() : orchSnap?.activeTicketId;
      let downstream;
      let ok = exec?.error == null && exec?.isError !== true && _result?.isError !== true;
      try {
        downstream = typeof next === "function" ? await next() : undefined;
        if (downstream?.isError === true) ok = false;
      } catch (err) {
        ok = false;
        throw err;
      } finally {
        const at = new Date().toISOString();
        if (k && sid && (role || k.getLiveActivity?.()?.[String(sid)])) {
          const summary = ok ? `完成 ${toolName}` : `失败 ${toolName}`;
          recordLiveActivity(String(sid), {
            at,
            tool: toolName,
            phase: "end",
            summary,
            ...(ticketId ? { ticketId } : {}),
          });
          k.recordToolActivity?.("end", {
            sessionId: String(sid),
            ...(role?.id ? { roleId: role.id } : {}),
            ...(ticketId ? { ticketId } : {}),
            toolName,
            summary,
            ok,
            at,
          });
        }
      }
      if (!role || !k || typeof k.collectToolResultContexts !== "function") return downstream;
      const extras = await k.collectToolResultContexts({
        sessionId: String(sid || "default"),
        actor: String(sid || role?.id || "coordinator"),
        role: role?.category,
        roleId: role?.id,
        ...(ticketId ? { ticketId } : {}),
        toolName,
        args,
      });
      if (!extras.length) return downstream;
      const existing = Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : [];
      // DSH Session Format v4 requires every persisted message to carry a producer-owned
      // source.kind (non-empty, never "plugin"); post-execute injection is synthetic, not human.
      const wrapped = typeof k.wrapToolResultContexts === "function" ? k.wrapToolResultContexts(extras) : null;
      const injected = Array.isArray(wrapped?.additionalContexts) && wrapped.additionalContexts.length
        ? wrapped.additionalContexts
        : extras.map((text) => ({
            id: randomUUID(),
            role: "user",
            source: { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" },
            content: [{ type: "text", text }],
          }));
      return { ...(downstream && typeof downstream === "object" ? downstream : {}), additionalContexts: [...existing, ...injected] };
    });

    ctx.on("dispose", () => {
      hostBridge.disposeHostLlmAdapters();
      const toolStore = globalThis[STABLE_TOOLS_KEY];
      if (toolStore && typeof toolStore.values === "function") {
        for (const slot of toolStore.values()) {
          try { slot?.dispose?.(); } catch { /* ignore */ }
        }
        toolStore.clear?.();
      }
      void pool.stopAll();
    });
  }
  process.once("beforeExit", () => { hostBridge.disposeHostLlmAdapters(); void pool.stopAll(); });

  if (typeof ctx?.inject === "function") {
    ctx.inject(["webServer"], (scoped) => {
      if (!scoped?.webServer) return;
      hostWebServer = scoped.webServer;
      primaryLoader.attachWebServer(scoped.webServer);
      resolveApiBase();
      for (const delay of [1000, 3000, 8000]) { const t = setTimeout(resolveApiBase, delay); t.unref?.(); }
      recoverHandoffIfAny();
    });
    ctx.inject(["llm"], (scoped) => { if (scoped?.llm) hostBridge.syncHostLlmAdapters(primaryLoader.getKernel(), scoped.llm); });
    ctx.inject(["sessionController"], (scoped) => {
      const rt = createHostSessionRuntime(scoped?.sessionController);
      if (rt) { hostSessionRuntime = rt; pool.registerRuntimeOnAll(rt); }
      recoverHandoffIfAny();
    });
    ctx.inject(["systemPrompt"], (scoped) => {
      if (typeof scoped?.systemPrompt?.section !== "function") return;
      scoped.systemPrompt.section({
        name: "dsh-workbench-v2",
        order: 3,
        text: (promptCtx) => {
          const sid = promptCtx?.agent?.session?.id;
          if (typeof sid !== "string") return "";
          const entry = pool.resolveEntry({ sessionId: sid });
          const kernel = entry.loader.getKernel();
          const role = kernel?.resolveRoleForSession?.(sid);
          if (!role) return "";
          if (!sessionFrozenMemory.has(sid)) {
            const wsKey = normalizeWorkspaceKey(entry.workspaceDir || "");
            if (warmedBootMemory.has(wsKey)) {
              sessionFrozenMemory.set(sid, (warmedBootMemory.get(wsKey) ?? "").trim());
            } else {
              warmBootMemory(kernel, entry.workspaceDir);
              return formatRolePromptSection(role, "");
            }
          }
          const frozen = sessionFrozenMemory.get(sid);
          return formatRolePromptSection(role, frozen);
        },
      });
    });
    ctx.inject(["commands"], (scoped) => {
      if (typeof scoped?.commands?.register !== "function") return;
      const dispose = scoped.commands.register({
        name: "wb",
        description: "DSH 外骨骼工作台手机/快捷指令（如 /wb 进度、/wb 新建：xxx、/wb 暂停）",
        input: { hint: "进度 / 1 / 新建：xxx / 暂停 / 继续 / 帮助" },
        handler: async (invocation) => {
          const text = String(invocation?.rawInput || "帮助").trim() || "帮助";
          const sid = invocation?.agent?.session?.id;
          const entry = pool.resolveEntry({ sessionId: typeof sid === "string" && sid ? sid : undefined });
          try {
            const res = await entry.loader.callTool(
              "wb_remote",
              { action: "command", text },
              { actor: typeof sid === "string" && sid ? sid : "human", role: "coordinator" },
            );
            return { kind: "success", text: String(res?.reply || "已完成") };
          } catch (error) {
            return { kind: "error", text: error instanceof Error ? error.message : String(error) };
          }
        },
      });
      if (typeof dispose === "function" && typeof ctx?.effect === "function") ctx.effect(() => dispose);
    });
  }
  return primaryLoader;
}
