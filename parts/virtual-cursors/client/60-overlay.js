/* Overlay composition + native settings section + runtime lifetime (dispose / hot-swap hydration). */
function useStoreTick() {
  var pair = useState(0);
  var tick = pair[1];
  useEffect(function () {
    /* Subscribe through the live registry, not this module's store: after a hot swap the visible
       store belongs to the newer bundle instance while this hook is still the mounted one. */
    return attachLiveSub(function () {
      try { tick(function (v) { return (v || 0) + 1; }); } catch (e) { try { tick(1); } catch (ignored) {} }
    });
  }, []);
  return currentStore().get();
}

/*
 * Transient locks that must NOT cross a swap: carrying a stale "busy"/"dragging" flag into the
 * new instance would freeze its UI until something else cleared it. Everything else in the
 * store is user-visible state (open windows, drafts, expanded sections, popovers) and is carried
 * over wholesale — a hand-maintained whitelist is exactly how a note draft gets dropped.
 */
var HOT_SWAP_SKIP_KEYS = {
  busyId: 1, bridgeBusy: 1, manualLoading: 1, remoteLoading: 1, remoteBusy: 1, fleetRehearsing: 1, capsuleDragging: 1, dragging: 1, resizing: 1
};

/** Tear this bundle instance down without touching the DOM the new instance is about to own. */
function disposeRuntime() {
  if (runtimeDisposed) return true;
  runtimeDisposed = true;
  try { disconnectEvents(); } catch (e) {}
  try { if (typeof unsubscribeSessions === "function") unsubscribeSessions(); } catch (e) {}
  try { disarmCursorExpiry(); } catch (e) {}
  try { stopReloadTicker(); } catch (e) {}
  try { if (typeof stopFleetDemo === "function") stopFleetDemo(); } catch (e) {}
  try { if (typeof clearCursorTrails === "function") clearCursorTrails(); } catch (e) {}
  try { if (typeof stopCursorDriftLoop === "function") stopCursorDriftLoop(); } catch (e) {}
  try { if (typeof clearBeamPulses === "function") clearBeamPulses(); } catch (e) {}
  if (toastTimer) { try { clearTimeout(toastTimer); } catch (e) {} toastTimer = null; }
  detachRuntimeListeners();
  return true;
}

/** Adopt the previous instance's visible state, refresh the stylesheet, and reconnect the stream. */
function hydrateFromHotSwap(snapshot, prevHostCtx) {
  runtimeDisposed = false;
  var patch = {};
  var snap = snapshot && typeof snapshot === "object" ? snapshot : null;
  if (snap) {
    var keys = Object.keys(snap);
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      if (HOT_SWAP_SKIP_KEYS[key] === 1) continue;
      if (snap[key] === undefined) continue;
      patch[key] = snap[key];
    }
  }
  if (typeof patch.zTop === "number" && (patch.zTop > Z_PANEL_MAX || patch.zTop < Z_BASE)) {
    var rebased = compressPanelZ(patch.panels || {});
    patch.panels = rebased.panels;
    patch.zTop = rebased.zTop;
  }
  patch.catalogLoaded = true;
  store.set(patch);
  /* A carried-over toast lost its timer with the old instance; re-arm it or it sticks forever. */
  if (patch.toast) {
    if (toastTimer) { try { clearTimeout(toastTimer); } catch (e) {} }
    if (typeof setTimeout === "function") {
      toastTimer = setTimeout(function () { store.set({ toast: null }); }, 2400);
    }
  } else {
    toastTimer = null;
  }
  ensureStyle();
  if (prevHostCtx && typeof prevHostCtx.get === "function") {
    setHostContext(prevHostCtx);
    subscribeSessions(prevHostCtx);
  }
  attachRuntimeListeners();
  connectEvents();
  loadState();
  syncReloadTicker(store.get().reloadStatus);
  notifyLive();
  return true;
}

function Overlay() {
  var state = useStoreTick();
  useEffect(function () {
    connectEvents();
    loadState();
    return function () {
      try { if (typeof unsubscribeSessions === "function") unsubscribeSessions(); } catch (e) {}
      try { disconnectEvents(); } catch (e) {}
      try { if (typeof stopCursorDriftLoop === "function") stopCursorDriftLoop(); } catch (e) {}
      try { if (typeof clearBeamPulses === "function") clearBeamPulses(); } catch (e) {}
    };
  }, []);
  var ids = Object.keys(state.panels);
  var maxZ = ids.reduce(function (m, id) { return Math.max(m, state.panels[id].z); }, 0);
  var anchorPos = state.capsulePos ? resolveCapsulePos(state.capsulePos) : null;
  var anchorStyle = anchorPos
    ? { left: anchorPos.x + "px", top: anchorPos.y + "px", right: "auto", bottom: "auto" }
    : undefined;
  return h("div", {
    className: "dsh-wb-root", "data-dsh-workbench-overlay": "true",
    style: { position: "fixed", top: 0, left: 0, width: 0, height: 0, pointerEvents: "none", background: "transparent", overflow: "visible", zIndex: Z_ROOT },
  },
  cursorLayer(state),
  dockPeekRail(state),
  ids.map(function (id) { return panelFrame(state, id, maxZ); }),
  ticketMiniWindow(state),
  typeof roleChatWindow === "function" ? roleChatWindow(state) : null,
  h("div", { className: "wb-drawer-anchor", "data-dsh-capsule-anchor": "true", style: anchorStyle }, drawer(state), reloadStrip(state), capsule(state)),
  state.toast ? h("div", { className: "wb-toast", "data-dsh-toast": "true", key: state.toast.id }, state.toast.text) : null);
}

function SettingsSection() {
  var state = useStoreTick();
  useEffect(function () { loadState(); loadParts(); }, []);
  return h("div", { "data-dsh-workbench-settings": "true", style: { padding: "12px 4px", color: C.text, display: "grid", gap: 12 } },
    h("div", null,
      h("h2", { style: { margin: "0 0 4px", fontSize: 16 } }, "🦾 DSH 外骨骼工作台（dsh-exoskeleton · 可拆装多代理底板）"),
      h("p", { className: "wb-muted" }, "默认整装开箱即用；下方可按需逐个开关任意零件（含 .workbench/parts/ 下的单文件 JS/Python 零件），关闭后同步从 DSH 原生工具表注销。")),
    controlsBody(state, true));
}
