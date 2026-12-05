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

var HOT_SWAP_STATE_KEYS = [
  "panels", "zTop", "capsulePos", "drawerOpen", "selectedPreviewId", "inlinePreviewSections",
  "miniTicket", "autoJumpCoordinator", "sessionId", "workspaceDir", "catalog", "parts", "roles",
  "tickets", "ticketsSnapshot", "previews", "blueprint", "questions", "clientBridge",
];

/** Tear this bundle instance down without touching the DOM the new instance is about to own. */
function disposeRuntime() {
  if (runtimeDisposed) return true;
  runtimeDisposed = true;
  try { disconnectEvents(); } catch (e) {}
  try { disarmCursorExpiry(); } catch (e) {}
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
    for (var i = 0; i < HOT_SWAP_STATE_KEYS.length; i += 1) {
      var key = HOT_SWAP_STATE_KEYS[i];
      if (snap[key] !== undefined && snap[key] !== null) patch[key] = snap[key];
    }
  }
  patch.catalogLoaded = true;
  store.set(patch);
  ensureStyle();
  if (prevHostCtx && typeof prevHostCtx.get === "function") {
    setHostContext(prevHostCtx);
    subscribeSessions(prevHostCtx);
  }
  attachRuntimeListeners();
  connectEvents();
  loadState();
  notifyLive();
  return true;
}

function Overlay() {
  var state = useStoreTick();
  useEffect(function () {
    connectEvents();
    loadState();
  }, []);
  var ids = Object.keys(state.panels);
  var maxZ = ids.reduce(function (m, id) { return Math.max(m, state.panels[id].z); }, 0);
  var anchorPos = state.capsulePos ? resolveCapsulePos(state.capsulePos) : null;
  var anchorStyle = anchorPos
    ? { left: anchorPos.x + "px", top: anchorPos.y + "px", right: "auto", bottom: "auto" }
    : undefined;
  return h("div", {
    className: "dsh-wb-root", "data-dsh-workbench-overlay": "true",
    style: { position: "fixed", inset: 0, pointerEvents: "none", background: "transparent", overflow: "hidden", zIndex: 2147483000 },
  },
  cursorLayer(state),
  ids.map(function (id) { return panelFrame(state, id, maxZ); }),
  ticketMiniWindow(state),
  h("div", { className: "wb-drawer-anchor", "data-dsh-capsule-anchor": "true", style: anchorStyle }, drawer(state), capsule(state)),
  state.toast ? h("div", { className: "wb-toast", "data-dsh-toast": "true", key: state.toast.id }, state.toast.text) : null);
}

function SettingsSection() {
  var state = useStoreTick();
  useEffect(function () { loadState(); loadParts(); }, []);
  return h("div", { "data-dsh-workbench-settings": "true", style: { padding: "12px 4px", color: C.text, display: "grid", gap: 12 } },
    h("div", null,
      h("h2", { style: { margin: "0 0 4px", fontSize: 16 } }, "🧰 DSH 工作台（V2 可拆装多代理底板）"),
      h("p", { className: "wb-muted" }, "默认整装开箱即用；下方可按需逐个开关任意零件（含 .workbench/parts/ 下的单文件 JS/Python 零件），关闭后同步从 DSH 原生工具表注销。")),
    controlsBody(state, true));
}
