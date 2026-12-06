/* Independent glass panel frame: drag by title bar, resize from the corner, pin, close, focus. */
function compressPanelZ(panels) {
  var copy = {};
  var keys = Object.keys(panels || {});
  keys.sort(function (a, b) {
    return ((panels[a] && panels[a].z) || 0) - ((panels[b] && panels[b].z) || 0);
  });
  var z = Z_BASE;
  for (var i = 0; i < keys.length; i += 1) {
    z = Math.min(Z_PANEL_MAX - 1, z + 1);
    copy[keys[i]] = Object.assign({}, panels[keys[i]], { z: z });
  }
  return { panels: copy, zTop: Math.max(Z_BASE, z) };
}
function nextPanelZ(panels, curZTop) {
  var next = (typeof curZTop === "number" ? curZTop : Z_BASE) + 1;
  if (next <= Z_PANEL_MAX && next > Z_BASE) {
    return { panels: Object.assign({}, panels || {}), z: next };
  }
  var compressed = compressPanelZ(panels);
  return { panels: compressed.panels, z: Math.min(Z_PANEL_MAX, compressed.zTop + 1) };
}
function panelFrame(state, id, maxZ) {
  var spec = panelSpec(id);
  var panel = state.panels[id];
  if (!spec || !panel) return null;
  return h("section", {
    key: id,
    className: "wb-panel",
    "data-dsh-workbench-panel": "true",
    "data-dsh-panel-id": id,
    "data-cursor-anchor": "panel:" + id,
    "data-focused": panel.z >= maxZ ? "true" : "false",
    "data-drag": state.dragging === id ? "true" : "false",
    "data-resize": state.resizing === id ? "true" : "false",
    "data-maximized": panel.maximized ? "true" : "false",
    style: {
      left: panel.rect.x + "px", top: panel.rect.y + "px",
      width: panel.rect.w + "px", height: panel.rect.h + "px", zIndex: panel.z,
    },
    onPointerDown: function () { focusPanel(id); },
  },
  h("header", {
    className: "wb-panel-header", "data-dsh-panel-drag": id,
    onDoubleClick: function () { toggleMaximizePanel(id); },
    onPointerDown: function (e) {
      if (e && e.target && typeof e.target.closest === "function" && e.target.closest("button")) return;
      beginDrag(id, e);
    },
  },
  h("div", { className: "wb-panel-title" },
    h("span", null, spec.icon || "▦"),
    h("span", null, spec.title),
    spec.group && spec.group !== "core" ? h("span", { className: "wb-badge" }, "插件") : null,
    panel.pinned ? null : h("span", { className: "wb-auto" }, "· 临时呈递")),
  h("div", { className: "wb-panel-actions" },
    h("button", {
      type: "button", className: "wb-icon-btn", "data-dsh-maximize": id,
      "data-maximized": panel.maximized ? "true" : "false",
      title: panel.maximized ? "还原浮窗大小（双击标题栏亦可）" : "一键铺满视口（双击标题栏亦可）",
      onClick: function () { toggleMaximizePanel(id); },
    }, panel.maximized ? "⤡" : "⤢"),
    h("button", {
      type: "button", className: "wb-icon-btn", "data-dsh-pin": id, "data-pinned": panel.pinned ? "true" : "false",
      "aria-pressed": panel.pinned ? "true" : "false",
      title: panel.pinned ? "取消钉住" : "钉住（不被自动收回）",
      onClick: function () { pinPanel(id); },
    }, "📌"),
    h("button", { type: "button", className: "wb-icon-btn", "data-dsh-close": id, title: "收回抽屉", onClick: function () { closePanel(id); } }, "×"))),
  h("div", { className: "wb-panel-body" }, panelBody(id, state)),
  h("div", {
    className: "wb-resize", "data-dsh-resize": id, title: "拖拽缩放",
    onPointerDown: function (e) { beginResize(id, e); },
  }));
}
