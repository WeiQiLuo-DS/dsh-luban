/* Floating-panel layout engine: stagger allocation, open/close/pin/focus, drag, resize, persisted layout. */
function allocateRect(id) {
  var spec = panelSpec(id);
  var size = (spec && spec.size) || PANEL_SIZE[id] || { w: 400, h: 420 };
  var vp = viewport();
  var taken = rectList(store.get().panels);
  var w0 = Math.min(size.w, vp.w / 2 - 24);
  var h0 = Math.min(size.h, vp.h - 110);
  for (var step = 0; step < 12; step += 1) {
    var w = Math.max(MIN_W, Math.round(w0 - step * 16));
    var ht = Math.max(MIN_H, Math.round(h0 - step * 16));
    for (var col = 0; col < 3; col += 1) {
      var x = vp.w - 16 - w - col * (w + 12);
      if (x < 16) continue;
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
  var docked = opts.docked !== undefined ? !!opts.docked : (opts.rect ? false : (existing ? existing.docked !== false : true));
  var rect = opts.rect ? clampRect(opts.rect) : existing ? existing.rect : allocateRect(id);
  var zAlloc = nextPanelZ(cur.panels, cur.zTop);
  var z = zAlloc.z;
  var panels = zAlloc.panels;
  var keepMax = !!(existing && existing.maximized && !opts.rect);
  panels[id] = {
    rect: keepMax ? maximizedRect() : rect,
    pinned: opts.pinned === undefined ? (existing ? existing.pinned : true) : !!opts.pinned,
    z: z,
    auto: opts.auto === undefined ? (existing ? existing.auto : false) : !!opts.auto,
    origin: opts.origin || (existing ? existing.origin : "user"),
    maximized: keepMax,
    prevRect: keepMax ? existing.prevRect : null,
    docked: keepMax ? false : docked,
  };
  var patch = { panels: panels, zTop: z };
  if (docked && !keepMax) { patch.activeDockId = id; patch.dockCollapsed = false; }
  store.set(patch);
  return panels[id];
}

function closePanel(id) {
  var cur = store.get();
  var panels = cur.panels;
  if (!panels[id]) return;
  var next = Object.assign({}, panels);
  var spec = panelSpec(id);
  delete next[id];
  var patch = { panels: next };
  if (cur.activeDockId === id) {
    var rem = Object.keys(next).filter(function (k) { return next[k] && next[k].docked !== false && !next[k].maximized; });
    patch.activeDockId = rem.length ? rem[rem.length - 1] : null;
  }
  store.set(patch);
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
  next[id] = Object.assign({}, panel, { pinned: nextPinned, auto: !nextPinned });
  store.set({ panels: next });
  flash(nextPinned ? "已钉住 📌（不会被自动呈递收回）" : "已取消钉住");
  if (id !== SETTINGS_PANEL.id) api.postSurface({ action: "pin", panelId: id, pinned: nextPinned }).catch(function () {});
}

function focusPanel(id) {
  var cur = store.get();
  var panel = cur.panels[id];
  if (!panel) return;
  var zAlloc = nextPanelZ(cur.panels, cur.zTop);
  var z = zAlloc.z;
  var next = zAlloc.panels;
  next[id] = Object.assign({}, next[id] || panel, { z: z });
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

/** Merge a `surface.changed` payload: adopt agent-presented panels into the right dock, drop dismissed ones. */
function applySurface(payload) {
  if (!payload || !Array.isArray(payload.panels)) return;
  var cur = store.get();
  var panels = {};
  var zTop = cur.zTop;
  var seen = {};
  var nextActive = cur.activeDockId;
  var hasNewDocked = false;
  var wantDock = payload.undocked !== true;
  payload.panels.forEach(function (raw) {
    if (!raw || !raw.panelId) return;
    seen[raw.panelId] = true;
    var prev = cur.panels[raw.panelId];
    if (prev) {
      panels[raw.panelId] = Object.assign({}, prev, { pinned: Boolean(prev.pinned || raw.pinned === true) });
      if (!nextActive && prev.docked !== false && !prev.maximized) nextActive = raw.panelId;
    } else if (panelSpec(raw.panelId)) {
      var zAlloc = nextPanelZ(panels, zTop);
      panels = zAlloc.panels;
      zTop = zAlloc.z;
      panels[raw.panelId] = {
        rect: freeRectFor(raw.panelId, raw.rect),
        pinned: raw.pinned === true,
        z: zTop,
        auto: raw.pinned !== true,
        origin: "server",
        maximized: false,
        prevRect: null,
        docked: wantDock
      };
      if (wantDock) { nextActive = raw.panelId; hasNewDocked = true; }
    }
  });
  Object.keys(cur.panels).forEach(function (id) {
    if (!seen[id] && cur.panels[id].origin !== "server") panels[id] = cur.panels[id];
  });
  if (nextActive && (!panels[nextActive] || panels[nextActive].docked === false)) {
    var rem = Object.keys(panels).filter(function (k) { return panels[k] && panels[k].docked !== false && !panels[k].maximized; });
    nextActive = rem.length ? rem[rem.length - 1] : null;
  }
  var patch = { panels: panels, zTop: zTop, activeDockId: nextActive || null };
  if (hasNewDocked) patch.dockCollapsed = false;
  store.set(patch);
  if (typeof applySurfaceFocus === "function") applySurfaceFocus(payload);
}

/** Any manual drag/resize undocks and drops the maximized flag: the user is taking the rect back. */
function setPanelRect(id, rect) {
  var cur = store.get();
  var panel = cur.panels[id];
  if (!panel) return;
  var next = Object.assign({}, cur.panels);
  next[id] = Object.assign({}, panel, { rect: rect, maximized: false, prevRect: null, docked: false });
  var patch = { panels: next };
  if (cur.activeDockId === id) {
    var rem = Object.keys(next).filter(function (k) { return next[k] && next[k].docked !== false && !next[k].maximized; });
    patch.activeDockId = rem.length ? rem[rem.length - 1] : null;
  }
  store.set(patch);
}

/** One-click full-bleed: first click fills the viewport, the next restores prevRect. */
function toggleMaximizePanel(id) {
  var panel = store.get().panels[id];
  if (!panel) return;
  var next = Object.assign({}, store.get().panels);
  if (panel.maximized) {
    next[id] = Object.assign({}, panel, {
      maximized: false,
      rect: clampRect(panel.prevRect || panel.rect),
      prevRect: null,
    });
    store.set({ panels: next });
    flash("已还原浮窗尺寸");
  } else {
    next[id] = Object.assign({}, panel, { maximized: true, prevRect: panel.rect, rect: maximizedRect() });
    store.set({ panels: next });
    flash("已铺满视口（再点 ⤡ 还原）");
  }
  persistLayout();
}

/** Keep the capsule on its edge and every open window inside a viewport that just changed. */
function syncViewport() {
  var cur = store.get();
  var patch = {};
  if (cur.capsulePos) {
    var pos = resolveCapsulePos(cur.capsulePos);
    if (pos) {
      var record = anchorCapsulePos(pos);
      patch.capsulePos = record;
      saveCapsulePos(record);
    }
  }
  var panels = null;
  Object.keys(cur.panels).forEach(function (id) {
    var panel = cur.panels[id];
    if (panel.maximized) {
      panels = panels || Object.assign({}, cur.panels);
      panels[id] = Object.assign({}, panel, { rect: maximizedRect() });
      return;
    }
    var fixed = clampRect(panel.rect);
    if (fixed.x !== panel.rect.x || fixed.y !== panel.rect.y || fixed.w !== panel.rect.w || fixed.h !== panel.rect.h) {
      panels = panels || Object.assign({}, cur.panels);
      panels[id] = Object.assign({}, panel, { rect: fixed });
    }
  });
  if (panels) patch.panels = panels;
  if (cur.miniTicket && !cur.miniTicket.maximized) {
    var vp = viewport();
    var mPos = cur.miniTicket.pos || { x: 180, y: 96 };
    var mSize = cur.miniTicket.size;
    var nw = mSize ? Math.max(360, Math.min(vp.w - 16, mSize.w)) : null;
    var nh = mSize ? Math.max(260, Math.min(vp.h - 68, mSize.h)) : null;
    var nx = Math.max(8, Math.min(vp.w - (nw || 360) - 8, mPos.x));
    var ny = Math.max(TOP_SAFE_Y, Math.min(vp.h - (nh || 260) - 8, mPos.y));
    patch.miniTicket = Object.assign({}, cur.miniTicket, {
      pos: { x: nx, y: ny },
    }, mSize ? { size: { w: nw, h: nh } } : null);
  }
  if (Object.keys(patch).length) store.set(patch);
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
      var record = saveCapsulePos(store.get().capsulePos);
      store.set(record ? { capsulePos: record, capsuleDragging: false } : { capsuleDragging: false });
    }
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  }
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function beginDrag(id, ev) {
  if (!ev || typeof ev.clientX !== "number" || typeof window === "undefined" || !window.addEventListener) return;
  var cur = store.get();
  var panel = cur.panels[id];
  if (!panel) return;
  focusPanel(id);
  var sx = ev.clientX;
  var sy = ev.clientY;
  var base = (typeof effectivePanelRect === "function" ? effectivePanelRect(cur, id) : null) || panel.rect;
  var wasDocked = panel.docked !== false && !panel.maximized;
  var moved = false;
  if (typeof ev.preventDefault === "function") ev.preventDefault();
  store.set({ dragging: id });
  function move(n) {
    var dx = n.clientX - sx;
    var dy = n.clientY - sy;
    if (wasDocked && !moved && Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
    moved = true;
    setPanelRect(id, clampRect({ x: base.x + dx, y: base.y + dy, w: base.w, h: base.h }));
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
  var cur = store.get();
  var panel = cur.panels[id];
  if (!panel) return;
  if (typeof ev.stopPropagation === "function") ev.stopPropagation();
  if (typeof ev.preventDefault === "function") ev.preventDefault();
  focusPanel(id);
  var sx = ev.clientX;
  var sy = ev.clientY;
  var base = (typeof effectivePanelRect === "function" ? effectivePanelRect(cur, id) : null) || panel.rect;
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
