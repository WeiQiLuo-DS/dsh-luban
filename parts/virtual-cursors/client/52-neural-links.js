/* Screen-space SVG neural tether beams, blueprint<->ticket association arcs, and cursor flight comet trails. */
var cursorPrevPos = {};
var cursorTrails = [];
var trailSweepTimer = null;

function clearCursorTrails() {
  if (trailSweepTimer !== null) {
    try { clearTimeout(trailSweepTimer); } catch (e) {}
    trailSweepTimer = null;
  }
  cursorPrevPos = {};
  cursorTrails = [];
}

function pruneTrailsNow() {
  trailSweepTimer = null;
  var now = Date.now();
  cursorTrails = cursorTrails.filter(function (t) { return t && t.expiresAt > now; });
  if (cursorTrails.length && typeof setTimeout === "function") {
    var soonest = cursorTrails[0].expiresAt - now;
    for (var i = 1; i < cursorTrails.length; i += 1) {
      soonest = Math.min(soonest, cursorTrails[i].expiresAt - now);
    }
    trailSweepTimer = setTimeout(pruneTrailsNow, Math.max(40, soonest + 10));
  }
}

function recordCursorFlight(resolvedPairs) {
  var now = Date.now();
  var added = false;
  for (var i = 0; i < resolvedPairs.length; i += 1) {
    var c = resolvedPairs[i].c;
    var p = resolvedPairs[i].p;
    var prev = cursorPrevPos[c.agentId];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) >= 24) {
      cursorTrails.push({
        key: c.agentId + ":" + now + ":" + i,
        x1: Math.round(prev.x),
        y1: Math.round(prev.y),
        x2: Math.round(p.x),
        y2: Math.round(p.y),
        color: c.color || C.link,
        expiresAt: now + 1150,
      });
      if (cursorTrails.length > 10) cursorTrails.shift();
      added = true;
    }
    cursorPrevPos[c.agentId] = { x: p.x, y: p.y };
  }
  if (added && trailSweepTimer === null && typeof setTimeout === "function") {
    trailSweepTimer = setTimeout(pruneTrailsNow, 1180);
  }
}

function bezierLinkPath(x1, y1, x2, y2) {
  var dx = x2 - x1;
  var dy = y2 - y1;
  var dist = Math.max(1, Math.hypot(dx, dy));
  var arch = Math.min(72, Math.max(20, dist * 0.24));
  var mx = (x1 + x2) / 2 - (dy / dist) * arch * 0.6;
  var my = (y1 + y2) / 2 + (dx / dist) * arch * 0.45 - arch * 0.35;
  return "M " + Math.round(x1) + " " + Math.round(y1) + " Q " + Math.round(mx) + " " + Math.round(my) + " " + Math.round(x2) + " " + Math.round(y2);
}

function hitCenter(hit) {
  if (!hit) return null;
  if (typeof hit.left === "number" && typeof hit.top === "number" && isFinite(hit.left) && isFinite(hit.top)) {
    var w = typeof hit.w === "number" && isFinite(hit.w) ? hit.w : 0;
    var h = typeof hit.h === "number" && isFinite(hit.h) ? hit.h : 0;
    return { x: Math.round(hit.left + w / 2), y: Math.round(hit.top + h / 2) };
  }
  if (hit.rect && typeof hit.rect.left === "number" && typeof hit.rect.top === "number" && isFinite(hit.rect.left) && isFinite(hit.rect.top)) {
    var ox = typeof hit.x === "number" && isFinite(hit.x) ? hit.x : 0;
    var oy = typeof hit.y === "number" && isFinite(hit.y) ? hit.y : 0;
    var rw = typeof hit.rect.width === "number" && isFinite(hit.rect.width) ? hit.rect.width : 0;
    var rh = typeof hit.rect.height === "number" && isFinite(hit.rect.height) ? hit.rect.height : 0;
    return { x: Math.round(hit.rect.left + ox + rw / 2), y: Math.round(hit.rect.top + oy + rh / 2) };
  }
  if (typeof hit.x === "number" && typeof hit.y === "number" && isFinite(hit.x) && isFinite(hit.y)) {
    return { x: Math.round(hit.x), y: Math.round(hit.y) };
  }
  return null;
}

function ticketNodeIdForCursor(state, c) {
  if (c.nodeId) return c.nodeId;
  if (!c.ticketId) return "";
  var list = state.tickets || [];
  for (var i = 0; i < list.length; i += 1) {
    if (list[i] && list[i].ticketId === c.ticketId && list[i].nodeId) return list[i].nodeId;
  }
  return "";
}

function neuralLinksSvg(state, resolvedPairs) {
  if (!resolvedPairs || !resolvedPairs.length) return null;
  var now = Date.now();
  var paths = [];
  var i;

  for (i = 0; i < cursorTrails.length; i += 1) {
    var tr = cursorTrails[i];
    if (tr && tr.expiresAt > now) {
      paths.push({ key: "tr-" + tr.key, d: bezierLinkPath(tr.x1, tr.y1, tr.x2, tr.y2), color: tr.color, kind: "comet" });
    }
  }

  var coordPair = null;
  var peerPairs = [];
  for (i = 0; i < resolvedPairs.length; i += 1) {
    var pair = resolvedPairs[i];
    var rn = String(pair.c.roleId || pair.c.roleName || "");
    if (/coordinator|主控/i.test(rn)) coordPair = pair;
    else peerPairs.push(pair);

    var linkedNode = ticketNodeIdForCursor(state, pair.c);
    if (linkedNode && pair.c.ticketId) {
      var bpHit = resolveCursorTarget({ anchorId: "node:" + linkedNode });
      var bpPt = hitCenter(bpHit);
      if (bpPt && Math.hypot(bpHit.x - pair.p.x, bpHit.y - pair.p.y) >= 20) {
        paths.push({
          key: "bp-" + pair.c.agentId + "-" + linkedNode,
          d: bezierLinkPath(bpPt.x, bpPt.y, pair.p.x, pair.p.y),
          x1: bpPt.x, y1: bpPt.y, x2: pair.p.x, y2: pair.p.y,
          color: pair.c.color || C.link,
          kind: "tether"
        });
      }
    }
  }

  if (coordPair && peerPairs.length) {
    for (i = 0; i < peerPairs.length; i += 1) {
      var sp = peerPairs[i];
      if (Math.hypot(coordPair.p.x - sp.p.x, coordPair.p.y - sp.p.y) < 16) continue;
      paths.push({
        key: "cmd-" + coordPair.c.agentId + "-" + sp.c.agentId,
        d: bezierLinkPath(coordPair.p.x, coordPair.p.y, sp.p.x, sp.p.y),
        x1: coordPair.p.x, y1: coordPair.p.y, x2: sp.p.x, y2: sp.p.y,
        color: sp.c.color || coordPair.c.color || C.link,
        kind: "tether"
      });
    }
  }

  if (!paths.length) {
    var capHit = findCursorNode('[data-dsh-workbench-capsule="true"]', "");
    var capPt = hitCenter(capHit);
    if (capPt) {
      var hx = capPt.x;
      var hy = capPt.y;
      for (i = 0; i < resolvedPairs.length; i += 1) {
        var hp = resolvedPairs[i];
        if (Math.hypot(hx - hp.p.x, hy - hp.p.y) < 28) continue;
        paths.push({
          key: "hub-" + hp.c.agentId,
          d: bezierLinkPath(hx, hy, hp.p.x, hp.p.y),
          x1: hx, y1: hy, x2: hp.p.x, y2: hp.p.y,
          color: hp.c.color || C.link,
          kind: "hub"
        });
      }
    }
  }

  if (!paths.length) return null;
  return h("svg", { className: "wb-neural-svg", "data-cursor-neural": "true", "aria-hidden": "true" },
    paths.map(function (pt) {
      if (pt.kind === "comet") {
        return h("path", { key: pt.key, d: pt.d, className: "wb-neural-comet", stroke: pt.color });
      }
      var isHub = pt.kind === "hub";
      return h("g", { key: pt.key },
        h("path", { d: pt.d, stroke: pt.color, strokeWidth: isHub ? "2.5" : "4", opacity: isHub ? "0.1" : "0.18", fill: "none" }),
        h("path", { d: pt.d, stroke: pt.color, className: isHub ? "wb-neural-hub" : "wb-neural-tether" }),
        pt.x1 !== undefined ? h("circle", { cx: Math.round(pt.x1), cy: Math.round(pt.y1), r: "3.2", fill: pt.color, opacity: isHub ? "0.55" : "0.9" }) : null,
        pt.x2 !== undefined ? h("circle", { cx: Math.round(pt.x2), cy: Math.round(pt.y2), r: "3.2", fill: pt.color, opacity: isHub ? "0.55" : "0.9" }) : null,
        h("circle", { r: isHub ? "2.6" : "3.5", fill: "#fff", stroke: pt.color, strokeWidth: "1.2" },
          h("animateMotion", { dur: isHub ? "1.8s" : "1.25s", repeatCount: "indefinite", path: pt.d })));
    }));
}
