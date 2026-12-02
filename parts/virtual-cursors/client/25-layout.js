/* Floating-panel layout engine: stagger allocation, open/close/pin/focus, drag, resize, persisted layout. */
function allocateRect(id) {
  var spec = panelSpec(id);
  var size = (spec && spec.size) || PANEL_SIZE[id] || { w: 430, h: 430 };
  var vp = viewport();
  var taken = rectList(store.get().panels);
  var w0 = Math.min(size.w, vp.w / 2 - 24);
  var h0 = Math.min(size.h, vp.h - 110);
  for (var step = 0; step < 12; step += 1) {
    var w = Math.max(MIN_W, Math.round(w0 - step * 16));
    var ht = Math.max(MIN_H, Math.round(h0 - step * 16));
    for (var side = 0; side < 2; side += 1) {
      var right = (side === 0) === (taken.length % 2 === 0);
      var x = right ? vp.w - 18 - w : LEFT_X;
      for (var y = TOP_Y; y + ht <= vp.h - 16; y += 12) {
        var probe = { x: x, y: y, w: w, h: ht };
        var hit = false;
        for (var i = 0; i < taken.length; i += 1) if (overlaps(probe, taken[i])) { hit = true; break; }
        if (!hit) return clampRect(probe);
      }
    }
  }
  var idx = taken.length;
  return clampRect({ x: vp.w - 18 - w0 - (idx % 4) * 26, y: TOP_Y + (idx % 6) * 26, w: w0, h: h0 });
}

function openPanel(id, opts) {
  opts = opts || {};
  var spec = panelSpec(id);
  if (!spec) return null;
  var cur = store.get();
  var existing = cur.panels[id];
  var rect = opts.rect ? clampRect(opts.rect) : existing ? existing.rect : allocateRect(id);
  var z = cur.zTop + 1;
  var panels = Object.assign({}, cur.panels);
  panels[id] = {
    rect: rect,
    pinned: opts.pinned === undefined ? (existing ? existing.pinned : true) : !!opts.pinned,
    z: z,
    auto: opts.auto === undefined ? (existing ? existing.auto : false) : !!opts.auto,
    origin: opts.origin || (existing ? existing.origin : "user"),
  };
  store.set({ panels: panels, zTop: z });
  return panels[id];
}

function closePanel(id) {
  var panels = store.get().panels;
  if (!panels[id]) return;
  var next = Object.assign({}, panels);
  var spec = panelSpec(id);
  delete next[id];
  store.set({ panels: next });
  flash("已收回「" + ((spec && spec.title) || id) + "」");
  if (id !== SETTINGS_PANEL.id) api.postSurface({ action: "dismiss", panelId: id, force: true }).catch(function () {});
}

function togglePanel(id) {
  if (store.get().panels[id]) closePanel(id);
  else openPanel(id, { pinned: true });
}

function pinPanel(id) {
  var panel = store.get().panels[id];
  if (!panel) return;
  var nextPinned = !panel.pinned;
  var next = Object.assign({}, store.get().panels);
  next[id] = { rect: panel.rect, pinned: nextPinned, z: panel.z, auto: !nextPinned, origin: panel.origin };
  store.set({ panels: next });
  flash(nextPinned ? "已钉住 📌（不会被自动呈递收回）" : "已取消钉住");
  if (id !== SETTINGS_PANEL.id) api.postSurface({ action: "pin", panelId: id, pinned: nextPinned }).catch(function () {});
}

function focusPanel(id) {
  var panel = store.get().panels[id];
  if (!panel) return;
  var z = store.get().zTop + 1;
  var next = Object.assign({}, store.get().panels);
  next[id] = { rect: panel.rect, pinned: panel.pinned, z: z, auto: panel.auto, origin: panel.origin };
  store.set({ panels: next, zTop: z });
}

function closeAllPanels() {
  store.set({ panels: {}, dragging: null, resizing: null });
  flash("已收起全部浮窗（布局仍可用「还原」找回）");
  api.postSurface({ action: "dismiss", force: true }).catch(function () {});
}

/** Prefer the host's rect, but never drop a presented window on top of an already-open one. */
function freeRectFor(id, preferred) {
  if (preferred) {
    var cand = clampRect(preferred);
    var taken = rectList(store.get().panels);
    var hit = false;
    for (var i = 0; i < taken.length; i += 1) if (overlaps(cand, taken[i])) { hit = true; break; }
    if (!hit) return cand;
  }
  return allocateRect(id);
}

/** Merge a `surface.changed` payload: adopt agent-presented panels, drop ones it dismissed. */
function applySurface(payload) {
  if (!payload || !Array.isArray(payload.panels)) return;
  var cur = store.get();
  var panels = {};
  var zTop = cur.zTop;
  var seen = {};
  payload.panels.forEach(function (raw) {
    if (!raw || !raw.panelId) return;
    seen[raw.panelId] = true;
    var prev = cur.panels[raw.panelId];
    if (prev) {
      panels[raw.panelId] = { rect: prev.rect, pinned: raw.pinned === true, z: prev.z, auto: prev.auto, origin: prev.origin };
    } else if (panelSpec(raw.panelId)) {
      zTop = Math.max(zTop, raw.zIndex || 0) + 1;
      panels[raw.panelId] = {
        rect: freeRectFor(raw.panelId, raw.rect),
        pinned: raw.pinned === true,
        z: zTop,
        auto: raw.pinned !== true,
        origin: "server",
      };
    }
  });
  Object.keys(cur.panels).forEach(function (id) {
    if (!seen[id] && cur.panels[id].origin !== "server") panels[id] = cur.panels[id];
  });
  store.set({ panels: panels, zTop: zTop });
}

function setPanelRect(id, rect) {
  var panel = store.get().panels[id];
  if (!panel) return;
  var next = Object.assign({}, store.get().panels);
  next[id] = { rect: rect, pinned: panel.pinned, z: panel.z, auto: panel.auto, origin: panel.origin };
  store.set({ panels: next });
}

var capsuleDragMovedAt = 0;

function beginCapsuleDrag(ev) {
  if (!ev || typeof ev.clientX !== "number" || typeof window === "undefined" || !window.addEventListener) return;
  if (ev.button !== undefined && ev.button !== 0) return;
  var sx = ev.clientX;
  var sy = ev.clientY;
  var curPos = store.get().capsulePos;
  var startX = curPos ? curPos.x : null;
  var startY = curPos ? curPos.y : null;
  if (startX === null || startY === null) {
    var rect = ev.currentTarget && typeof ev.currentTarget.getBoundingClientRect === "function"
      ? ev.currentTarget.getBoundingClientRect()
      : null;
    var vp = viewport();
    startX = rect ? rect.left : (vp.w - 116);
    startY = rect ? rect.top : (vp.h - 108);
  }
  var moved = false;
  function move(n) {
    var dx = n.clientX - sx;
    var dy = n.clientY - sy;
    if (!moved && Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
    moved = true;
    store.set({ capsulePos: clampCapsulePos({ x: startX + dx, y: startY + dy }), capsuleDragging: true });
  }
  function up() {
    if (moved) {
      capsuleDragMovedAt = Date.now();
      saveCapsulePos(store.get().capsulePos);
      store.set({ capsuleDragging: false });
    }
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  }
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function beginDrag(id, ev) {
  if (!ev || typeof ev.clientX !== "number" || typeof window === "undefined" || !window.addEventListener) return;
  var panel = store.get().panels[id];
  if (!panel) return;
  focusPanel(id);
  var sx = ev.clientX;
  var sy = ev.clientY;
  var base = panel.rect;
  if (typeof ev.preventDefault === "function") ev.preventDefault();
  store.set({ dragging: id });
  function move(n) {
    setPanelRect(id, clampRect({ x: base.x + (n.clientX - sx), y: base.y + (n.clientY - sy), w: base.w, h: base.h }));
  }
  function up() {
    store.set({ dragging: null });
    persistLayout();
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  }
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function beginResize(id, ev) {
  if (!ev || typeof ev.clientX !== "number" || typeof window === "undefined" || !window.addEventListener) return;
  var panel = store.get().panels[id];
  if (!panel) return;
  if (typeof ev.stopPropagation === "function") ev.stopPropagation();
  if (typeof ev.preventDefault === "function") ev.preventDefault();
  focusPanel(id);
  var sx = ev.clientX;
  var sy = ev.clientY;
  var base = panel.rect;
  store.set({ resizing: id });
  function move(n) {
    setPanelRect(id, clampRect({ x: base.x, y: base.y, w: base.w + (n.clientX - sx), h: base.h + (n.clientY - sy) }));
  }
  function up() {
    store.set({ resizing: null });
    persistLayout();
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  }
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function persistLayout() {
  if (typeof localStorage === "undefined") return false;
  try {
    var panels = store.get().panels;
    var out = {};
    Object.keys(panels).forEach(function (id) {
      var r = panels[id].rect;
      if (id !== SETTINGS_PANEL.id) out[id] = { x: r.x, y: r.y, w: r.w, h: r.h, pinned: panels[id].pinned };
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
  var z = store.get().zTop;
  Object.keys(saved).forEach(function (id) {
    if (!panelSpec(id)) return;
    var v = saved[id] || {};
    z += 1;
    panels[id] = { rect: clampRect({ x: v.x, y: v.y, w: v.w, h: v.h }), pinned: v.pinned !== false, z: z, auto: false, origin: "user" };
  });
  store.set({ panels: panels, zTop: z });
  flash("已还原布局（" + Object.keys(panels).length + " 块浮窗）");
}
