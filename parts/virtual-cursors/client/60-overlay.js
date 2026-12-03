/* Overlay composition + native settings section. */
function useStoreTick() {
  var pair = useState(0);
  var tick = pair[1];
  useEffect(function () {
    return store.subscribe(function () {
      try { tick(function (v) { return (v || 0) + 1; }); } catch (e) { try { tick(1); } catch (ignored) {} }
    });
  }, []);
  return store.get();
}

function Overlay() {
  var state = useStoreTick();
  useEffect(function () {
    connectEvents();
    loadState();
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      var onVisibility = function () {
        if (document.visibilityState === "visible") { connectEvents(); loadState(); }
      };
      var onKeyDown = function (e) {
        if (e && e.key === "Escape" && store.get().miniTicket) closeMiniTicket();
      };
      document.addEventListener("visibilitychange", onVisibility);
      document.addEventListener("keydown", onKeyDown);
      return function () {
        document.removeEventListener("visibilitychange", onVisibility);
        document.removeEventListener("keydown", onKeyDown);
        disconnectEvents();
      };
    }
    return function () { disconnectEvents(); };
  }, []);
  /* Window resize / OS maximize: capsule keeps its edge, maximized panels re-fill, others re-clamp. */
  useEffect(function () {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    var onResize = function () { syncViewport(); };
    window.addEventListener("resize", onResize);
    return function () {
      if (typeof window.removeEventListener === "function") window.removeEventListener("resize", onResize);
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
