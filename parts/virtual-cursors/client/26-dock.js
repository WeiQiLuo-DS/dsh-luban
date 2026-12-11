/* Right-side Studio Dock geometry, tab switching, vertical split, edge peek rail, and undock/redock. */
function isPanelDocked(panel) {
  return !!(panel && panel.docked !== false && !panel.maximized);
}

function dockedPanelIds(state) {
  var panels = (state && state.panels) || {};
  var keys = Object.keys(panels);
  var out = [];
  for (var i = 0; i < keys.length; i += 1) {
    if (isPanelDocked(panels[keys[i]])) out.push(keys[i]);
  }
  return out;
}

function dockRect(slotIdx, slotTotal, customW) {
  var vp = viewport();
  var baseW = customW && customW >= 320 ? customW : Math.round(vp.w * 0.255);
  var w = clamp(baseW, 348, Math.min(430, Math.round(vp.w * 0.42)));
  var x = Math.max(12, vp.w - 14 - w);
  var availH = Math.max(MIN_H, vp.h - TOP_Y - 78);
  if (slotTotal === 2) {
    var halfH = Math.max(180, Math.floor((availH - 10) / 2));
    var y = TOP_Y + (slotIdx === 1 ? halfH + 10 : 0);
    return clampRect({ x: x, y: y, w: w, h: halfH });
  }
  return clampRect({ x: x, y: TOP_Y, w: w, h: Math.min(640, availH) });
}

function activeDockPanelId(state) {
  var docked = dockedPanelIds(state);
  if (!docked.length) return null;
  if (state.activeDockId && docked.indexOf(state.activeDockId) >= 0) return state.activeDockId;
  return docked[docked.length - 1];
}

function visibleDockMap(state) {
  var map = {};
  if (state && state.dockCollapsed) return map;
  var docked = dockedPanelIds(state);
  if (!docked.length) return map;
  var primary = activeDockPanelId(state);
  if (state && state.dockSplit && docked.length >= 2) {
    var secondary = null;
    for (var i = docked.length - 1; i >= 0; i -= 1) {
      if (docked[i] !== primary) { secondary = docked[i]; break; }
    }
    if (secondary) {
      map[primary] = dockRect(0, 2, state.dockWidth);
      map[secondary] = dockRect(1, 2, state.dockWidth);
      return map;
    }
  }
  map[primary] = dockRect(0, 1, state.dockWidth);
  return map;
}

function effectivePanelRect(state, id) {
  var panel = state && state.panels && state.panels[id];
  if (!panel) return null;
  if (panel.maximized) return maximizedRect();
  if (isPanelDocked(panel)) {
    var vis = visibleDockMap(state);
    if (vis[id]) return vis[id];
    var docked = dockedPanelIds(state);
    var total = state && state.dockSplit && docked.length >= 2 ? 2 : 1;
    return dockRect(0, total, state && state.dockWidth);
  }
  return clampRect(panel.rect);
}

function isDockedHidden(state, id) {
  var panel = state && state.panels && state.panels[id];
  if (!isPanelDocked(panel)) return false;
  var vis = visibleDockMap(state);
  return !vis[id];
}

function showDockTabBar(state, id, dockedList) {
  if (!dockedList || dockedList.length < 2) return false;
  if (state && state.dockSplit) return id === activeDockPanelId(state);
  return true;
}

function selectDockTab(id) {
  var cur = store.get();
  if (!cur.panels[id]) return;
  var zAlloc = nextPanelZ(cur.panels, cur.zTop);
  var next = zAlloc.panels;
  next[id] = Object.assign({}, cur.panels[id], { docked: true, maximized: false, z: zAlloc.z });
  store.set({ panels: next, zTop: zAlloc.z, activeDockId: id, dockCollapsed: false });
}

function toggleDockCollapse(force) {
  var cur = store.get();
  var next = force === undefined ? !cur.dockCollapsed : !!force;
  store.set({ dockCollapsed: next });
  flash(next ? "已贴边收起，还你完整对话视野" : "已展开右侧外骨骼工作台");
}

function toggleDockSplit() {
  var cur = store.get();
  var next = !cur.dockSplit;
  store.set({ dockSplit: next, dockCollapsed: false });
  flash(next ? "已切换右侧上下双栏" : "已合流为单栏标签页");
}

function undockPanel(id) {
  var cur = store.get();
  var panel = cur.panels[id];
  if (!panel) return;
  var base = effectivePanelRect(cur, id) || panel.rect;
  var next = Object.assign({}, cur.panels);
  var nextRect = clampRect({ x: Math.max(16, base.x - 42), y: base.y + 18, w: base.w, h: base.h });
  next[id] = Object.assign({}, panel, { docked: false, maximized: false, rect: nextRect });
  var remDocked = dockedPanelIds({ panels: next });
  var nextActive = cur.activeDockId === id ? (remDocked[remDocked.length - 1] || null) : cur.activeDockId;
  store.set({ panels: next, activeDockId: nextActive });
  persistLayout();
  flash("已拆为独立浮窗（点 ⇥ 可归位）");
}

function redockPanel(id) {
  var cur = store.get();
  var panel = cur.panels[id];
  if (!panel) return;
  var zAlloc = nextPanelZ(cur.panels, cur.zTop);
  var next = zAlloc.panels;
  next[id] = Object.assign({}, panel, { docked: true, maximized: false, prevRect: null, z: zAlloc.z });
  store.set({ panels: next, zTop: zAlloc.z, activeDockId: id, dockCollapsed: false });
  persistLayout();
  flash("已归位到右侧停靠坞");
}

function persistLayout() {
  if (typeof localStorage === "undefined") return false;
  try {
    var panels = store.get().panels;
    var out = {};
    Object.keys(panels).forEach(function (id) {
      var r = panels[id].rect;
      if (id !== SETTINGS_PANEL.id) out[id] = { x: r.x, y: r.y, w: r.w, h: r.h, pinned: panels[id].pinned, docked: panels[id].docked !== false };
    });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
    return true;
  } catch (e) { return false; }
}

function saveLayout() {
  flash(persistLayout() ? "已保存当前布局" : "保存失败：浏览器存储不可用");
}

function restoreLayout() {
  if (typeof localStorage === "undefined") { flash("暂无可还原的布局"); return; }
  var raw = null;
  try { raw = localStorage.getItem(STORAGE_KEY); } catch (e) { raw = null; }
  if (!raw) { flash("暂无已存布局"); return; }
  var saved = null;
  try { saved = JSON.parse(raw); } catch (e) { saved = null; }
  if (!saved || typeof saved !== "object") { flash("已存布局已损坏"); return; }
  var panels = {};
  var z = Z_BASE;
  var firstDocked = null;
  Object.keys(saved).forEach(function (id) {
    if (!panelSpec(id)) return;
    var v = saved[id] || {};
    var zAlloc = nextPanelZ(panels, z);
    panels = zAlloc.panels;
    z = zAlloc.z;
    var isDocked = v.docked !== false;
    if (isDocked && !firstDocked) firstDocked = id;
    panels[id] = { rect: clampRect({ x: v.x, y: v.y, w: v.w, h: v.h }), pinned: v.pinned !== false, z: z, auto: false, origin: "user", docked: isDocked };
  });
  store.set({ panels: panels, zTop: z, activeDockId: firstDocked, dockCollapsed: false });
  flash("已还原布局（" + Object.keys(panels).length + " 块面板）");
}
