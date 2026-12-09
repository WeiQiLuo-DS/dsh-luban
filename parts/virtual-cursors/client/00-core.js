/* Shared constants, color tokens and pure helpers for the workbench overlay client. */
var API = (typeof window !== "undefined" && window.__DSH_WORKBENCH_V2_API__) || "/api/workbench-v2";
var URLS = {
  events: API + "/events", state: API + "/state", parts: API + "/parts", toggle: API + "/parts/toggle",
  config: API + "/config", refreshModels: API + "/refresh-models", bind: API + "/bind", surface: API + "/surface",
  tool: API + "/tool", ticket: API + "/ticket", preview: API + "/preview", jumpCoordinator: API + "/jump-coordinator",
  manual: API + "/manual", cursor: API + "/cursor", clientBundle: API + "/client-bundle.js", remote: API + "/remote",
  dialogue: API + "/dialogue", reload: API + "/reload", reloadState: API + "/reload/state", reloadCancel: API + "/reload/cancel", reloadActivity: API + "/reload/activity"
};
var CURSOR_TTL_MS = 15000;
var STORAGE_KEY = "dsh-workbench-v2.layout.v1";
var DOCK_KEY = "dsh-workbench-v2.dock.v1";
var CAPSULE_POS_KEY = "dsh-workbench-v2.capsule.pos.v1";
var AUTO_JUMP_KEY = "dsh-workbench-v2.autoJump.v1";
var Z_ROOT = 850;
var Z_BASE = 860;
var Z_PANEL_MAX = 920;
var TOP_SAFE_Y = 44;
var MIN_W = 280;
var MIN_H = 200;
var LEFT_X = 240;
var TOP_Y = 56;

/* DSH native CSS variables keep the surface in the host theme; literals are fallbacks. */
var C = {
  bg: "var(--dsw-alias-bg-layer-2, #fff)", bgSoft: "var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.03))",
  text: "var(--dsw-alias-label-primary, #1f2329)", muted: "var(--dsw-alias-label-secondary, #646a73)",
  border: "var(--dsw-alias-border-l2, rgba(0,0,0,0.12))", link: "var(--dsw-alias-label-link, #3370ff)",
  ok: "#16a34a", warn: "#d97706", danger: "#dc2626", purple: "#7c3aed"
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
function isImeComposing(e) { return !!(e && (e.isComposing || e.keyCode === 229)); }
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
  return { x: clamp(Math.round(r.x), 12, Math.max(12, vp.w - w - 12)), y: clamp(Math.round(r.y), 52, Math.max(52, vp.h - ht - 16)), w: w, h: ht };
}
/** Full-bleed rect for the one-click maximize: 16px side gutters, 52px top chrome, 16px bottom. */
function maximizedRect() {
  var vp = viewport();
  return { x: 16, y: 52, w: Math.max(MIN_W, vp.w - 32), h: Math.max(MIN_H, vp.h - 68) };
}
function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}
function rectList(panels) {
  return Object.keys(panels).map(function (id) { return panels[id].rect; });
}
/* ---- Presence cursors: role theme, human intent, and dual-mode visible-anchor resolution ---- */
var ROLE_THEME = {
  coordinator: "#3370ff",
  "worker.dev": "#7b61ff",
  "worker.research": "#14c9c9",
  "worker.errand": "#0ea5e9",
  qa: "#ff7d00",
  "qa.blackbox": "#ff7d00"
};
var PHASE_HUMAN = { presence: "在场", intent: "准备", execution: "执行中", review: "验收中" };
/* Client-side fallback translator: a raw tool name must never reach a badge. */
var INTENT_TABLE = {
  wb_plan: "正在整理蓝图与草稿",
  wb_ticket: "正在更新任务看板",
  wb_submit: "正在交卷，等待黑盒 QA 验收",
  wb_review: "正在以住户视角黑盒验收",
  wb_role: "正在调整角色分工与工作流",
  wb_bridge: "正在探测外部客户端的可用能力",
  wb_remote: "正在配置手机遥控与通知",
  wb_mobile: "操控移动副屏",
  wb_surface: "正在把面板摆到桌面上",
  wb_sync: "正在向主控同步进展",
  write: "正在改开工单对应的文件",
  edit: "正在修订工单对应的文件"
};
function roleThemeColor(roleId, roleName) {
  var id = String(roleId || "").toLowerCase();
  var name = String(roleName || "").toLowerCase();
  if (typeof store !== "undefined" && store && typeof store.get === "function") {
    var roles = store.get().roles;
    if (Array.isArray(roles)) {
      for (var r = 0; r < roles.length; r += 1) {
        var role = roles[r];
        if (!role || !role.color) continue;
        var rid = String(role.id || "").toLowerCase();
        var rname = String(role.name || "").toLowerCase();
        if ((id && rid === id) || (name && rname === name)) return role.color;
      }
    }
  }
  if (id && ROLE_THEME[id]) return ROLE_THEME[id];
  var keys = Object.keys(ROLE_THEME);
  for (var i = 0; i < keys.length; i += 1) if (id.indexOf(keys[i]) === 0) return ROLE_THEME[keys[i]];
  if (/qa|review|验收/.test(id) || /qa|review|验收/.test(name)) return ROLE_THEME.qa;
  if (/errand|外勤/.test(id) || /errand|外勤/.test(name)) return ROLE_THEME["worker.errand"];
  if (/research|科研/.test(id) || /research|科研/.test(name)) return ROLE_THEME["worker.research"];
  if (/coordinator|lead|main|主控/.test(id) || /coordinator|lead|main|主控/.test(name)) return ROLE_THEME.coordinator;
  if (/worker|dev|执行/.test(id) || /worker|dev|执行/.test(name)) return ROLE_THEME["worker.dev"];
  return "";
}
function humanizeCursorIntent(action, intent) {
  var explicit = String(intent || "").trim();
  if (explicit) return explicit;
  var tool = String(action || "").split("·")[0].trim();
  if (INTENT_TABLE[tool]) return INTENT_TABLE[tool];
  return "正在推进工作台任务";
}
function humanizeCursorPhase(phase) {
  return PHASE_HUMAN[String(phase || "")] || "在场";
}
function cursorAnchorId(c) {
  var raw = String((c && (c.anchorId || c.anchor || c.target)) || "").trim();
  return raw === "board" ? "panel:task-board" : raw;
}
function escapeCursorAttr(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
/** Main document plus visible same-origin preview iframes (their rects are offset to the parent screen). */
function cursorRoots() {
  var roots = [];
  if (typeof document === "undefined" || !document) return roots;
  roots.push({ doc: document, x: 0, y: 0 });
  var frames = null;
  try {
    frames = typeof document.querySelectorAll === "function"
      ? document.querySelectorAll("iframe.wb-preview-frame, iframe.wb-bp-inline-frame")
      : null;
  } catch (e) { frames = null; }
  for (var i = 0; frames && i < frames.length; i += 1) {
    var frame = frames[i];
    var fr = cursorRect(frame);
    if (!fr) continue;
    var sub = null;
    try { sub = frame && (frame.contentDocument || (frame.contentWindow && frame.contentWindow.document)); } catch (e2) { sub = null; }
    if (!sub || typeof sub.querySelector !== "function") continue;
    roots.push({ doc: sub, x: fr.left, y: fr.top, frameRect: fr });
  }
  return roots;
}
function cursorRect(node) {
  if (!node || typeof node.getBoundingClientRect !== "function") return null;
  var r = node.getBoundingClientRect();
  if (!r || !isFinite(r.left) || !isFinite(r.top) || !(r.width > 0) || !(r.height > 0)) return null;
  return r;
}
function cursorPanelForAnchor(anchor) {
  var a = String(anchor || "");
  if (!a) return "";
  if (a.indexOf("panel:") === 0) return a.slice(6);
  if (a.indexOf("ticket:") === 0 || a.indexOf("col:") === 0 || a === "board") return "task-board";
  if (a.indexOf("node:") === 0 || a === "blueprint") return "blueprint";
  if (a === "preview") return "prototype-preview";
  if (a === "events") return "activity-stream";
  return "";
}
function findCursorNode(selector, anchor) {
  var roots = cursorRoots();
  var probes = [];
  if (selector) probes.push(selector);
  if (anchor) probes.push('[data-cursor-anchor="' + escapeCursorAttr(anchor) + '"]');
  for (var i = 0; i < roots.length; i += 1) {
    var root = roots[i];
    for (var j = 0; j < probes.length; j += 1) {
      var node = null;
      try { node = typeof root.doc.querySelector === "function" ? root.doc.querySelector(probes[j]) : null; } catch (e) { node = null; }
      if (!node) continue;
      // A matched-but-invisible target (panel closed, zero size) is a strict miss unless docked in background.
      var r = cursorRect(node);
      if (r) return { node: node, rect: r, x: root.x, y: root.y, frameRect: root.frameRect || null };
      break;
    }
  }
  var pid = cursorPanelForAnchor(anchor);
  if (pid && roots.length) {
    var doc = roots[0].doc;
    var dockProbes = ['[data-dock-tab="' + escapeCursorAttr(pid) + '"]', '[data-dock-peek="' + escapeCursorAttr(pid) + '"]'];
    for (var d = 0; d < dockProbes.length; d += 1) {
      var dockNode = null;
      try { dockNode = typeof doc.querySelector === "function" ? doc.querySelector(dockProbes[d]) : null; } catch (e3) { dockNode = null; }
      var dr = cursorRect(dockNode);
      if (dr) return { node: dockNode, rect: dr, x: roots[0].x, y: roots[0].y };
    }
  }
  return null;
}
/**
 * Resolve one cursor to a visible on-screen target: real coordinates → CSS selector → semantic anchor.
 * Under a real browser DOM an unmatched (or zero-size) target resolves to null, so no ghost arrow
 * can ever be dumped into the top-left (24,24) corner and cover the host menu.
 */
function resolveCursorTarget(c) {
  if (!c) return null;
  if (typeof c.x === "number" && typeof c.y === "number" && isFinite(c.x) && isFinite(c.y)) {
    return { x: c.x, y: c.y, left: c.x, top: c.y, w: 0, h: 0, node: null, source: "point" };
  }
  if (typeof document === "undefined" || !document) return null;
  var selector = typeof c.selector === "string" ? c.selector.trim() : "";
  var anchor = cursorAnchorId(c);
  var hit = selector ? findCursorNode(selector, "") : null;
  var hitSource = "selector";
  if (!hit && anchor) {
    hit = findCursorNode("", anchor);
    hitSource = "anchor";
  }
  if (!hit) return null;
  var left = hit.rect.left + hit.x;
  var top = hit.rect.top + hit.y;
  var isCard = hit.rect.width >= 160 && hit.rect.height >= 44;
  var ptX = left + (isCard ? Math.max(12, hit.rect.width - 24) : Math.min(10, hit.rect.width / 2));
  var ptY = top + (isCard ? Math.max(12, hit.rect.height - 10) : Math.min(10, hit.rect.height / 2));
  if (hit.frameRect) {
    var fr = hit.frameRect;
    var fRight = typeof fr.right === "number" && isFinite(fr.right) ? fr.right : (fr.left + fr.width);
    var fBottom = typeof fr.bottom === "number" && isFinite(fr.bottom) ? fr.bottom : (fr.top + fr.height);
    ptX = clamp(ptX, fr.left + 8, Math.max(fr.left + 8, fRight - 8));
    ptY = clamp(ptY, fr.top + 8, Math.max(fr.top + 8, fBottom - 8));
  }
  return {
    x: ptX, y: ptY, left: left, top: top, w: hit.rect.width, h: hit.rect.height,
    node: hit.node, source: hitSource
  };
}
/**
 * Legacy semantic anchor lookup. Only a DOM-less unit environment keeps the {24,24} contract;
 * in a real browser an unresolved anchor now returns null instead of a phantom corner arrow.
 */
function anchorPoint(id) {
  if (!id || typeof document === "undefined" || !document || typeof document.querySelector !== "function") {
    return { x: 24, y: 24 };
  }
  var hit = resolveCursorTarget({ anchorId: id });
  return hit ? { x: hit.x, y: hit.y } : null;
}

function clampCapsulePos(pos) {
  var vp = viewport();
  return { x: clamp(Math.round(pos.x), 8, Math.max(8, vp.w - 108)), y: clamp(Math.round(pos.y), TOP_SAFE_Y, Math.max(TOP_SAFE_Y, vp.h - 40)) };
}
/** Nearest-edge anchor: dx/dy are the distances kept when the viewport is resized. */
function anchorCapsulePos(pos) {
  var vp = viewport();
  var p = clampCapsulePos(pos);
  var toRight = p.x + 54 > vp.w / 2;
  var toBottom = p.y + 18 > vp.h / 2;
  return {
    x: p.x, y: p.y, anchorX: toRight ? "right" : "left", dx: toRight ? Math.max(0, vp.w - p.x) : p.x,
    anchorY: toBottom ? "bottom" : "top", dy: toBottom ? Math.max(0, vp.h - p.y) : p.y, vw: vp.w, vh: vp.h
  };
}
/** Re-derive the capsule rect from its stored edge anchor (falls back to a plain clamp). */
function resolveCapsulePos(pos) {
  if (!pos) return null;
  if ((pos.anchorX !== "left" && pos.anchorX !== "right") || typeof pos.dx !== "number") return clampCapsulePos(pos);
  var vp = viewport();
  return clampCapsulePos({ x: pos.anchorX === "right" ? vp.w - pos.dx : pos.dx, y: pos.anchorY === "bottom" ? vp.h - pos.dy : pos.dy });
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
        pos.anchorX = p.anchorX; pos.anchorY = p.anchorY === "bottom" ? "bottom" : "top";
        pos.dx = typeof p.dx === "number" ? p.dx : pos.x; pos.dy = typeof p.dy === "number" ? p.dy : pos.y;
        pos.vw = typeof p.vw === "number" ? p.vw : viewport().w; pos.vh = typeof p.vh === "number" ? p.vh : viewport().h;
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
