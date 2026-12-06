/**
 * Per-workspace kernel pool & worktree-safe session routing for loader/index.js.
 * Guarantees that opening multiple projects or spawning git-worktree workers
 * never cross-contaminates state or overwrites the main workspace directory.
 */
import { resolve } from "node:path";

const WORKTREE_SEGMENT_RE = /^(.*?)[\\/]\.worktrees[\\/][^\\/]+(?:[\\/].*)?$/i;

/** Canonical map key for a workspace directory (case-insensitive on Windows). */
export function normalizeWorkspaceKey(dir) {
  const abs = resolve(String(dir || process.cwd()));
  const normalized = abs.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Resolve any cwd (including `.worktrees/T-xxxx` worker worktrees) back to its main workspace root.
 * Ensures a spawned worker in a git worktree NEVER hijacks the active project workspace.
 */
export function resolveMainWorkspace(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return "";
  const trimmed = cwd.trim();
  const match = WORKTREE_SEGMENT_RE.exec(trimmed);
  if (match && match[1]) return resolve(match[1]);
  return resolve(trimmed);
}

/**
 * Multi-workspace kernel pool backed by independent createBootloader instances.
 * Maintains a single SSE event fan-in bus so the single DSH webServer bridge can
 * serve any active workspace seamlessly without route collisions.
 */
export function createWorkspacePool({
  primaryWorkspaceDir,
  createLoaderForWorkspace,
  onPrimaryKernelReady,
}) {
  const entries = new Map();
  const sessionToWorkspace = new Map();
  const sseListeners = new Set();
  let activeWorkspaceDir = resolveMainWorkspace(primaryWorkspaceDir) || process.cwd();
  let activeClients = 0;

  function wireKernelEvents(entry, kernel) {
    if (entry.offEvents) {
      try { entry.offEvents(); } catch { /* ignore */ }
      entry.offEvents = null;
    }
    if (!kernel) return;
    kernel.setActiveClients?.(activeClients);
    if (typeof kernel.subscribeBridgeEvents === "function") {
      entry.offEvents = kernel.subscribeBridgeEvents((event, payload) => {
        for (const fn of sseListeners) {
          try { fn(event, payload, entry.workspaceDir); } catch { /* ignore */ }
        }
      });
    }
  }

  function ensureWorkspace(rawDir, opts = {}) {
    const wsDir = resolveMainWorkspace(rawDir) || activeWorkspaceDir;
    const key = normalizeWorkspaceKey(wsDir);
    const existing = entries.get(key);
    if (existing) return existing;

    const entry = {
      key,
      workspaceDir: wsDir,
      isPrimary: opts.primary === true || entries.size === 0,
      loader: null,
      offEvents: null,
      startPromise: null,
    };
    entry.loader = createLoaderForWorkspace(wsDir, {
      isPrimary: entry.isPrimary,
      onKernelReady: (kernel) => {
        wireKernelEvents(entry, kernel);
        if (entry.isPrimary && typeof onPrimaryKernelReady === "function") {
          onPrimaryKernelReady(kernel);
        }
      },
    });
    entries.set(key, entry);
    if (opts.autoStart !== false) {
      entry.startPromise = entry.loader.start().catch(() => {});
    }
    return entry;
  }

  function getActiveWorkspaceDir() {
    return activeWorkspaceDir;
  }

  function setActiveWorkspaceDir(rawDir) {
    const wsDir = resolveMainWorkspace(rawDir);
    if (!wsDir) return activeWorkspaceDir;
    activeWorkspaceDir = wsDir;
    ensureWorkspace(wsDir);
    return activeWorkspaceDir;
  }

  function bindSessionWorkspace(sessionId, rawDir) {
    if (typeof sessionId !== "string" || !sessionId.trim()) return;
    const wsDir = resolveMainWorkspace(rawDir) || activeWorkspaceDir;
    sessionToWorkspace.set(sessionId.trim(), wsDir);
    ensureWorkspace(wsDir);
  }

  function hasSessionBinding(sessionId) {
    return typeof sessionId === "string" && Boolean(sessionId.trim()) && sessionToWorkspace.has(sessionId.trim());
  }

  function workspaceForSession(sessionId) {
    if (typeof sessionId === "string" && sessionId.trim()) {
      const mapped = sessionToWorkspace.get(sessionId.trim());
      if (mapped) return mapped;
    }
    return activeWorkspaceDir;
  }

  function resolveEntry(hint = {}) {
    if (typeof hint.workspaceDir === "string" && hint.workspaceDir.trim()) {
      return ensureWorkspace(hint.workspaceDir.trim());
    }
    if (typeof hint.sessionId === "string" && hint.sessionId.trim()) {
      const mapped = sessionToWorkspace.get(hint.sessionId.trim());
      if (mapped) return ensureWorkspace(mapped);
    }
    return ensureWorkspace(activeWorkspaceDir);
  }

  function resolveEntryForUrl(url) {
    const ws = url?.searchParams?.get?.("workspaceDir")?.trim();
    const sid = url?.searchParams?.get?.("sessionId")?.trim();
    return resolveEntry({ workspaceDir: ws || undefined, sessionId: sid || undefined });
  }

  function setActiveClients(count) {
    activeClients = Math.max(0, Number(count) || 0);
    for (const entry of entries.values()) {
      entry.loader.getKernel()?.setActiveClients?.(activeClients);
    }
  }

  function subscribeAllEvents(listener) {
    sseListeners.add(listener);
    return () => sseListeners.delete(listener);
  }

  /** Emit one event on every live kernel (used to tell all open pages to hot-swap their UI). */
  function emitAll(event, payload) {
    let reached = 0;
    for (const entry of entries.values()) {
      try {
        const chassis = entry.loader.getKernel()?.getChassis?.();
        if (chassis && typeof chassis.emit === "function") {
          chassis.emit(event, payload);
          reached += 1;
        }
      } catch { /* one broken workspace must not hide the broadcast from the others */ }
    }
    return reached;
  }

  function registerRuntimeOnAll(runtime) {
    for (const entry of entries.values()) {
      entry.loader.setBootOptions({ sessionRuntime: runtime });
      entry.loader.getKernel()?.getChassis?.()?.registerRuntime?.(runtime);
    }
  }

  async function reloadAll(buildOptsForWorkspace) {
    const jobs = [];
    for (const entry of entries.values()) {
      jobs.push(entry.loader.reload(buildOptsForWorkspace(entry.workspaceDir)));
    }
    await Promise.all(jobs);
  }

  async function stopAll() {
    for (const entry of entries.values()) {
      if (entry.offEvents) {
        try { entry.offEvents(); } catch { /* ignore */ }
        entry.offEvents = null;
      }
      await entry.loader.stop().catch(() => {});
    }
    entries.clear();
    sseListeners.clear();
  }

  function listWorkspaces() {
    return [...entries.values()].map((e) => e.workspaceDir);
  }

  const primary = ensureWorkspace(activeWorkspaceDir, { primary: true, autoStart: false });

  return {
    primary,
    ensureWorkspace,
    getActiveWorkspaceDir,
    setActiveWorkspaceDir,
    bindSessionWorkspace,
    hasSessionBinding,
    workspaceForSession,
    resolveEntry,
    resolveEntryForUrl,
    setActiveClients,
    subscribeAllEvents,
    emitAll,
    registerRuntimeOnAll,
    reloadAll,
    stopAll,
    listWorkspaces,
  };
}
