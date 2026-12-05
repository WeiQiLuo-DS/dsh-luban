/* Shared constants, color tokens and pure helpers for the workbench overlay client. */
var API = (typeof window !== "undefined" && window.__DSH_WORKBENCH_V2_API__) || "/api/workbench-v2";
var URLS = {
  events: API + "/events",
  state: API + "/state",
  parts: API + "/parts",
  toggle: API + "/parts/toggle",
  config: API + "/config",
  refreshModels: API + "/refresh-models",
  bind: API + "/bind",
  surface: API + "/surface",
  tool: API + "/tool",
  ticket: API + "/ticket",
  preview: API + "/preview",
  jumpCoordinator: API + "/jump-coordinator",
  manual: API + "/manual",
};
var CURSOR_TTL_MS = 15000;
var STORAGE_KEY = "dsh-workbench-v2.layout.v1";
var CAPSULE_POS_KEY = "dsh-workbench-v2.capsule.pos.v1";
var AUTO_JUMP_KEY = "dsh-workbench-v2.autoJump.v1";
var Z_BASE = 2147483001;
var MIN_W = 280;
var MIN_H = 200;
var LEFT_X = 240;
var TOP_Y = 56;

/* DSH native CSS variables keep the surface in the host theme; literals are fallbacks. */
var C = {
  bg: "var(--dsw-alias-bg-layer-2, #fff)",
  bgSoft: "var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.03))",
  text: "var(--dsw-alias-label-primary, #1f2329)",
  muted: "var(--dsw-alias-label-secondary, #646a73)",
  border: "var(--dsw-alias-border-l2, rgba(0,0,0,0.12))",
  link: "var(--dsw-alias-label-link, #3370ff)",
  ok: "#16a34a",
  warn: "#d97706",
  danger: "#dc2626",
  purple: "#7c3aed",
};

function h(type, props) {
  var kids = [];
  for (var i = 2; i < arguments.length; i += 1) {
    var child = arguments[i];
    if (Array.isArray(child)) for (var j = 0; j < child.length; j += 1) kids.push(child[j]);
    else kids.push(child);
  }
  return React.createElement.apply(React, [type, props].concat(kids));
}
function useState(initial) {
  var pair = null;
  try { if (typeof React.useState === "function") pair = React.useState(initial); } catch (e) {}
  return pair && typeof pair[1] === "function" ? pair : [initial, function () {}];
}
function useEffect(fn, deps) { try { if (typeof React.useEffect === "function") React.useEffect(fn, deps); } catch (e) {} }
function timeOf(v, fb) { var p = typeof v === "string" ? Date.parse(v) : NaN; return isNaN(p) ? fb : p; }
function roleLabel(raw) {
  var name = raw.roleName || raw.agentName || raw.agent || raw.agentId || "";
  if (/coordinator|lead|main|主控/i.test(name)) return "主控代理";
  if (/qa|review|验收/i.test(name)) return "QA 验收代理";
  if (/worker|dev|执行/i.test(name)) return "执行代理";
  return name || "执行代理";
}
function viewport() {
  var w = typeof window !== "undefined" && window.innerWidth ? window.innerWidth : 1440;
  var ht = typeof window !== "undefined" && window.innerHeight ? window.innerHeight : 900;
  return { w: w, h: ht };
}
function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), Math.max(lo, hi)); }
/** Keep a floating panel fully inside the viewport (min 280x200). */
function clampRect(r) {
  var vp = viewport();
  var w = clamp(Math.round(r.w), MIN_W, Math.max(MIN_W, vp.w - 30));
  var ht = clamp(Math.round(r.h), MIN_H, Math.max(MIN_H, vp.h - 70));
  return {
    x: clamp(Math.round(r.x), 12, Math.max(12, vp.w - w - 12)),
    y: clamp(Math.round(r.y), 52, Math.max(52, vp.h - ht - 16)),
    w: w,
    h: ht,
  };
}
/** Full-bleed rect for the one-click maximize: 16px side gutters, 52px top chrome, 16px bottom. */
function maximizedRect() {
  var vp = viewport();
  return {
    x: 16,
    y: 52,
    w: Math.max(MIN_W, vp.w - 32),
    h: Math.max(MIN_H, vp.h - 68),
  };
}
function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}
function rectList(panels) {
  return Object.keys(panels).map(function (id) { return panels[id].rect; });
}
/** Semantic anchor for virtual cursors; falls back to the top-left corner. */
function anchorPoint(id) {
  if (!id || typeof document === "undefined" || !document.querySelector) return { x: 24, y: 24 };
  var n = null;
  try { n = document.querySelector('[data-cursor-anchor="' + String(id).replace(/"/g, '\\"') + '"]'); } catch (e) {}
  if (!n || typeof n.getBoundingClientRect !== "function") return { x: 24, y: 24 };
  var r = n.getBoundingClientRect();
  return { x: r.left + Math.min(10, (r.width || 0) / 2), y: r.top + Math.min(10, (r.height || 0) / 2) };
}
function clampCapsulePos(pos) {
  var vp = viewport();
  return {
    x: clamp(Math.round(pos.x), 8, Math.max(8, vp.w - 108)),
    y: clamp(Math.round(pos.y), 8, Math.max(8, vp.h - 40)),
  };
}
/** Nearest-edge anchor: dx/dy are the distances kept when the viewport is resized. */
function anchorCapsulePos(pos) {
  var vp = viewport();
  var p = clampCapsulePos(pos);
  var toRight = p.x + 54 > vp.w / 2;
  var toBottom = p.y + 18 > vp.h / 2;
  return {
    x: p.x,
    y: p.y,
    anchorX: toRight ? "right" : "left",
    dx: toRight ? Math.max(0, vp.w - p.x) : p.x,
    anchorY: toBottom ? "bottom" : "top",
    dy: toBottom ? Math.max(0, vp.h - p.y) : p.y,
    vw: vp.w,
    vh: vp.h,
  };
}
/** Re-derive the capsule rect from its stored edge anchor (falls back to a plain clamp). */
function resolveCapsulePos(pos) {
  if (!pos) return null;
  if ((pos.anchorX !== "left" && pos.anchorX !== "right") || typeof pos.dx !== "number") return clampCapsulePos(pos);
  var vp = viewport();
  return clampCapsulePos({
    x: pos.anchorX === "right" ? vp.w - pos.dx : pos.dx,
    y: pos.anchorY === "bottom" ? vp.h - pos.dy : pos.dy,
  });
}
function loadCapsulePos() {
  if (typeof localStorage === "undefined") return null;
  try {
    var raw = localStorage.getItem(CAPSULE_POS_KEY);
    if (!raw) return null;
    var p = JSON.parse(raw);
    if (p && typeof p.x === "number" && typeof p.y === "number") {
      var pos = clampCapsulePos(p);
      if (p.anchorX === "left" || p.anchorX === "right") {
        pos.anchorX = p.anchorX;
        pos.anchorY = p.anchorY === "bottom" ? "bottom" : "top";
        pos.dx = typeof p.dx === "number" ? p.dx : pos.x;
        pos.dy = typeof p.dy === "number" ? p.dy : pos.y;
        pos.vw = typeof p.vw === "number" ? p.vw : viewport().w;
        pos.vh = typeof p.vh === "number" ? p.vh : viewport().h;
      }
      return pos;
    }
  } catch (e) {}
  return null;
}
/** Persist {x,y} (legacy contract) plus the edge anchor; returns the stored record. */
function saveCapsulePos(pos) {
  if (typeof localStorage === "undefined") return null;
  try {
    if (!pos) { localStorage.removeItem(CAPSULE_POS_KEY); return null; }
    var record = anchorCapsulePos(pos);
    localStorage.setItem(CAPSULE_POS_KEY, JSON.stringify(record));
    return record;
  } catch (e) { return null; }
}
/** Auto-jump preference: off by default so a long review pass is never interrupted. */
function loadAutoJump() {
  if (typeof localStorage === "undefined") return false;
  try { return localStorage.getItem(AUTO_JUMP_KEY) === "true"; } catch (e) { return false; }
}
function saveAutoJump(on) {
  if (typeof localStorage === "undefined") return;
  try { localStorage.setItem(AUTO_JUMP_KEY, on ? "true" : "false"); } catch (e) {}
}
function tsLabel(v) {  var d = new Date(timeOf(v, Date.now()));
  var p = function (n) { return (n < 10 ? "0" : "") + n; };
  return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}
