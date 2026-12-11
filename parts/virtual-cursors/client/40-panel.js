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
function shortPanelTitle(spec) {
  var map = { "prototype-preview": "沙盘", blueprint: "蓝图", "task-board": "看板", "activity-stream": "动态", "workbench.settings": "设置" };
  return (spec && map[spec.id]) || (spec && spec.title) || "";
}
function panelCursorColor(state, id) {
  var list = activeCursors(state);
  for (var i = 0; i < list.length; i += 1) {
    if (cursorPanelForAnchor(cursorAnchorId(list[i])) === id) return list[i].color || C.link;
  }
  return "";
}
function dockTabCount(state, id) {
  if (id === "task-board") {
    var tickets = collectTickets(state);
    var active = 0;
    for (var i = 0; i < tickets.length; i += 1) if (columnOf(tickets[i]) !== "done") active += 1;
    return active > 0 ? String(active) : "";
  }
  if (id === "blueprint") {
    var drafts = (state.blueprint && Array.isArray(state.blueprint.scratchpad) && state.blueprint.scratchpad.length) || 0;
    return drafts > 0 ? String(drafts) : "";
  }
  if (id === "prototype-preview") {
    var vers = (state.previews && Array.isArray(state.previews.versions) && state.previews.versions.length) || 0;
    return vers > 0 ? String(vers) : "";
  }
  return "";
}
function dockTabBar(state, currentId, dockedList) {
  var show = typeof showDockTabBar === "function" ? showDockTabBar(state, currentId, dockedList) : (!state.dockSplit && dockedList && dockedList.length >= 2);
  if (!show) return null;
  var vis = state.dockSplit ? visibleDockMap(state) : null;
  return h("nav", { className: "wb-dock-bar", "data-dsh-dock-bar": "true", "data-split": state.dockSplit ? "true" : "false", role: "tablist" }, dockedList.map(function (tid) {
    var tspec = panelSpec(tid);
    if (!tspec) return null;
    var active = tid === currentId;
    var inSplit = !!(vis && vis[tid]);
    var dot = panelCursorColor(state, tid);
    var cnt = dockTabCount(state, tid);
    return h("button", {
      key: tid, type: "button", className: "wb-dock-tab", "data-dock-tab": tid,
      "data-active": active ? "true" : "false", "data-split-visible": inSplit ? "true" : "false", role: "tab", "aria-selected": active ? "true" : "false",
      title: tspec.title,
      onClick: function (e) { if (e && e.stopPropagation) e.stopPropagation(); selectDockTab(tid); },
    },
    dot ? h("i", { className: "wb-dock-dot", style: { background: dot } }) : null,
    h("span", { className: "wb-dock-ico" }, tspec.icon || "▦"),
    h("span", { className: "wb-dock-lbl" }, shortPanelTitle(tspec)),
    cnt ? h("span", { className: "wb-dock-cnt" }, cnt) : null);
  }));
}
function dockPeekRail(state) {
  if (!state.dockCollapsed) return null;
  var docked = dockedPanelIds(state);
  if (!docked.length) return null;
  return h("aside", { className: "wb-dock-peek", "data-dsh-dock-peek": "true", "aria-label": "已贴边的外骨骼工作台面板" },
    h("button", {
      type: "button", className: "wb-peek-btn wb-peek-expand", "data-dsh-dock-expand": "true",
      title: "展开右侧外骨骼工作台", onClick: function () { toggleDockCollapse(false); },
    }, "⇤"),
    docked.map(function (tid) {
      var tspec = panelSpec(tid);
      if (!tspec) return null;
      var dot = panelCursorColor(state, tid);
      var active = tid === activeDockPanelId(state);
      return h("button", {
        key: tid, type: "button", className: "wb-peek-btn", "data-dock-peek": tid,
        "data-active": active ? "true" : "false", title: tspec.title + "（点击展开）",
        onClick: function () { selectDockTab(tid); },
      },
      h("span", null, tspec.icon || "▦"),
      dot ? h("i", { className: "wb-peek-dot", style: { background: dot } }) : null);
    }));
}
function panelFrame(state, id, maxZ) {
  var spec = panelSpec(id);
  var panel = state.panels[id];
  if (!spec || !panel) return null;
  var isDocked = isPanelDocked(panel);
  var dockedList = isDocked ? dockedPanelIds(state) : [];
  var hiddenInDock = isDockedHidden(state, id);
  var effRect = effectivePanelRect(state, id) || panel.rect;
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
    "data-docked": isDocked ? "true" : "false",
    "data-dock-hidden": hiddenInDock ? "true" : "false",
    "data-compact": effRect.w < 560 ? "true" : "false",
    style: {
      left: effRect.x + "px", top: effRect.y + "px",
      width: effRect.w + "px", height: effRect.h + "px", zIndex: panel.z,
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
    isDocked && dockedList.length >= 2 ? h("button", {
      type: "button", className: "wb-icon-btn", "data-dsh-dock-split": id,
      "data-active": state.dockSplit ? "true" : "false",
      title: state.dockSplit ? "合流为单栏标签页" : "上下双栏同看两块面板",
      onClick: function () { toggleDockSplit(); },
    }, state.dockSplit ? "▭" : "⊟") : null,
    isDocked ? h("button", {
      type: "button", className: "wb-icon-btn", "data-dsh-dock-collapse": id,
      title: "贴边收起（还你完整对话视野）",
      onClick: function () { toggleDockCollapse(true); },
    }, "⇥") : null,
    isDocked ? h("button", {
      type: "button", className: "wb-icon-btn", "data-dsh-undock": id,
      title: "拆为独立浮窗（也可直接拖拽标题栏）",
      onClick: function () { undockPanel(id); },
    }, "⧉") : (!panel.maximized ? h("button", {
      type: "button", className: "wb-icon-btn", "data-dsh-redock": id,
      title: "归位到右侧停靠坞",
      onClick: function () { redockPanel(id); },
    }, "⇥") : null),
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
  isDocked ? dockTabBar(state, id, dockedList) : null,
  h("div", { className: "wb-panel-body" }, panelBody(id, state, effRect)),
  h("div", {
    className: "wb-resize", "data-dsh-resize": id, title: "拖拽缩放",
    onPointerDown: function (e) { beginResize(id, e); },
  }));
}
