/* Bidirectional neural beam energy projectile pulses (Star-Map & screen-space SVG, pure ES5, zero setInterval). */
var BEAM_PULSE_TTL_MS = 1800, BEAM_PULSE_MAX = 14;
var beamPulses = [], beamPulseSeq = 0, beamPulseRaf = null, beamPulseLastTick = 0, beamPulseTimer = null;

function clearBeamPulses() {
  if (beamPulseRaf !== null && typeof cancelAnimationFrame === "function") { try { cancelAnimationFrame(beamPulseRaf); } catch (e) {} }
  beamPulseRaf = null;
  if (beamPulseTimer !== null && typeof clearTimeout === "function") { try { clearTimeout(beamPulseTimer); } catch (e2) {} }
  beamPulseTimer = null;
  beamPulses = [];
}
function sweepBeamPulses() {
  beamPulseTimer = null;
  var now = Date.now();
  beamPulses = beamPulses.filter(function (p) { return p && p.expiresAt > now; });
  if (beamPulses.length && typeof setTimeout === "function") {
    var nextExp = beamPulses[0].expiresAt - now;
    for (var i = 1; i < beamPulses.length; i += 1) nextExp = Math.min(nextExp, beamPulses[i].expiresAt - now);
    beamPulseTimer = setTimeout(sweepBeamPulses, Math.max(40, nextExp + 12));
  }
  if (typeof notifyLive === "function") notifyLive();
}
function scheduleBeamPulseFrame() {
  if (beamPulseRaf !== null || typeof requestAnimationFrame !== "function" || !beamPulses.length) return;
  if (typeof runtimeDisposed !== "undefined" && runtimeDisposed) return;
  beamPulseRaf = requestAnimationFrame(function () {
    beamPulseRaf = null;
    if (typeof runtimeDisposed !== "undefined" && runtimeDisposed) return;
    var now = Date.now();
    beamPulses = beamPulses.filter(function (p) { return p && p.expiresAt > now; });
    if (!beamPulses.length) { if (typeof notifyLive === "function") notifyLive(); return; }
    if (now - beamPulseLastTick >= 40) { beamPulseLastTick = now; if (typeof notifyLive === "function") notifyLive(); }
    else scheduleBeamPulseFrame();
  });
}
function activeBeamPulses(nowMs) {
  var now = typeof nowMs === "number" ? nowMs : Date.now(), out = [];
  for (var i = 0; i < beamPulses.length; i += 1) if (beamPulses[i] && beamPulses[i].expiresAt > now) out.push(beamPulses[i]);
  return out;
}
function quadPointAt(x1, y1, cx, cy, x2, y2, t) {
  var u = 1 - t;
  return { x: Math.round((u * u * x1 + 2 * u * t * cx + t * t * x2) * 10) / 10, y: Math.round((u * u * y1 + 2 * u * t * cy + t * t * y2) * 10) / 10 };
}
function recordBeamPulse(raw) {
  if (!raw || typeof raw !== "object") return null;
  var ev = String(raw.event || raw.type || raw.kind || "").trim(), topic = String(raw.topic || "").trim();
  var d = raw.data && typeof raw.data === "object" ? raw.data : {};
  var dir = String(raw.direction || d.direction || "").trim().toLowerCase(), tid = String(raw.ticketId || d.ticketId || "").trim();
  var actor = String(raw.fromRole || d.fromRole || raw.actor || raw.roleId || d.roleId || "").trim(), to = String(raw.to || d.to || "").trim();
  var from = "", target = "", color = "#38bdf8", pDir = "peer";
  if (ev === "remote.updated" || (ev === "mobile.updated" && dir === "inbound")) {
    from = "human"; target = "coordinator"; color = "#38bdf8"; pDir = "inbound";
  } else if ((ev === "mobile.updated" && dir === "outbound") || ev === "remote.notify") {
    from = actor || "coordinator"; target = "human"; color = "#10b981"; pDir = "outbound";
  } else if (ev === "ticket.dispatched") {
    from = "coordinator"; target = tid || actor || "worker.dev"; color = "#3370ff";
  } else if (ev === "qa.reviewed") {
    from = "qa.blackbox"; target = tid || to || "coordinator"; color = "#ff7d00";
  } else if (ev === "agent.sync" || ev === "sync" || ev === "dialogue.chat" || ev === "dialogue.reply" || topic === "dialogue.chat" || topic === "dialogue.reply") {
    from = actor || "coordinator"; target = to || (tid ? "@" + tid : "coordinator");
    if (ev === "dialogue.reply" || topic === "dialogue.reply") { color = "#34d399"; pDir = /human|user/i.test(target) ? "outbound" : "peer"; }
    else if (ev === "dialogue.chat" || topic === "dialogue.chat" || /human|user/i.test(from)) { from = /human|user/i.test(from) ? "human" : from; color = "#38bdf8"; pDir = "inbound"; }
    else color = roleThemeColor(from, from) || "#a78bfa";
  } else return null;
  var now = Date.now();
  beamPulseSeq += 1;
  var pulse = { id: "bp-" + beamPulseSeq, event: topic || ev, direction: pDir, from: from, to: target, ticketId: tid, color: color, createdAt: now, expiresAt: now + BEAM_PULSE_TTL_MS };
  beamPulses = activeBeamPulses(now).concat([pulse]).slice(-BEAM_PULSE_MAX);
  if (beamPulseTimer === null && typeof setTimeout === "function") beamPulseTimer = setTimeout(sweepBeamPulses, BEAM_PULSE_TTL_MS + 16);
  scheduleBeamPulseFrame();
  return pulse;
}
function resolvePulseFleetNode(token, nodes, tid) {
  var raw = String(token || "").trim().replace(/^@+/, "").toLowerCase();
  if (/^(human|user|ui|mobile|人类|远控)$/.test(raw)) {
    for (var i = 0; i < nodes.length; i += 1) if (nodes[i] && nodes[i].id === "human") return nodes[i];
  }
  return typeof resolveFleetSyncNode === "function" ? resolveFleetSyncNode(token, nodes, tid) : null;
}
function pulseSvgNode(key, attr, p, x1, y1, cx, cy, x2, y2, now) {
  var pt = quadPointAt(x1, y1, cx, cy, x2, y2, clamp((now - p.createdAt) / BEAM_PULSE_TTL_MS, 0, 1));
  return h("g", Object.assign({ key: key, "data-pulse-direction": p.direction }, attr),
    h("path", { d: "M " + Math.round(x1) + " " + Math.round(y1) + " Q " + Math.round(cx) + " " + Math.round(cy) + " " + Math.round(x2) + " " + Math.round(y2), className: "wb-beam-pulse-arc", stroke: p.color }),
    h("circle", { cx: pt.x, cy: pt.y, r: "6.5", fill: p.color, opacity: "0.28", className: "wb-beam-pulse-glow" }),
    h("circle", { cx: pt.x, cy: pt.y, r: "3.6", fill: "#fff", stroke: p.color, strokeWidth: "1.8", className: "wb-beam-pulse-dot" }));
}
function renderFleetBeamPulses(model) {
  var list = activeBeamPulses(Date.now());
  if (!list.length || !model || !Array.isArray(model.nodes)) return null;
  var now = Date.now(), nodes = model.nodes, els = [];
  for (var i = 0; i < list.length; i += 1) {
    var p = list[i];
    var fromN = resolvePulseFleetNode(p.from, nodes, p.from === "human" ? "" : p.ticketId);
    var toN = resolvePulseFleetNode(p.to, nodes, p.to === "human" ? "" : p.ticketId);
    if (!fromN || !toN || fromN.id === toN.id) continue;
    var dx = toN.x - fromN.x, dy = toN.y - fromN.y, dist = Math.max(1, Math.hypot(dx, dy));
    var arch = (p.direction === "outbound" ? -1 : 1) * Math.min(48, Math.max(16, dist * 0.2));
    var cx = (fromN.x + toN.x) / 2 - (dy / dist) * arch, cy = (fromN.y + toN.y) / 2 + (dx / dist) * arch;
    els.push(pulseSvgNode(p.id, { "data-beam-pulse": p.event, "data-pulse-from": fromN.id, "data-pulse-to": toN.id }, p, fromN.x, fromN.y, cx, cy, toN.x, toN.y, now));
  }
  if (els.length) scheduleBeamPulseFrame();
  return els.length ? els : null;
}
function pulseEndpointPt(token, resolvedPairs, tid) {
  var raw = String(token || "").trim().replace(/^@+/, "").toLowerCase();
  if (/^(human|user|ui|mobile|人类|远控)$/.test(raw)) {
    return hitCenter(findCursorNode('[data-dsh-panel-id="remote-commander"]', "")) || hitCenter(findCursorNode('[data-dsh-workbench-capsule="true"]', ""));
  }
  for (var i = 0; i < (resolvedPairs || []).length; i += 1) {
    var c = resolvedPairs[i].c, pt = resolvedPairs[i].p;
    var rk = String(c.roleId || c.roleName || "").toLowerCase(), ct = String(c.ticketId || "").toLowerCase();
    if ((raw && (rk === raw || ct === raw || rk.indexOf(raw) >= 0)) || (tid && ct === tid.toLowerCase())) return { x: pt.x, y: pt.y };
  }
  if (tid) { var tkPt = hitCenter(resolveCursorTarget({ anchorId: "ticket:" + tid })); if (tkPt) return tkPt; }
  var pid = /qa|黑盒/.test(raw) ? "task-board" : (/coord|主控/.test(raw) ? "blueprint" : "activity-stream");
  return hitCenter(resolveCursorTarget({ anchorId: "panel:" + pid })) || hitCenter(findCursorNode('[data-dsh-workbench-capsule="true"]', ""));
}
function renderNeuralBeamPulses(resolvedPairs) {
  var list = activeBeamPulses(Date.now());
  if (!list.length) return [];
  var now = Date.now(), out = [];
  for (var i = 0; i < list.length; i += 1) {
    var p = list[i];
    var a = pulseEndpointPt(p.from, resolvedPairs, p.from === "human" ? "" : p.ticketId);
    var b = pulseEndpointPt(p.to, resolvedPairs, p.to === "human" ? "" : p.ticketId);
    if (!a || !b || Math.hypot(b.x - a.x, b.y - a.y) < 12) continue;
    var dx = b.x - a.x, dy = b.y - a.y, dist = Math.max(1, Math.hypot(dx, dy)), arch = Math.min(72, Math.max(20, dist * 0.24));
    var mx = (a.x + b.x) / 2 - (dy / dist) * arch * 0.6, my = (a.y + b.y) / 2 + (dx / dist) * arch * 0.45 - arch * 0.35;
    out.push(pulseSvgNode("np-" + p.id, { "data-neural-pulse": p.event }, p, a.x, a.y, mx, my, b.x, b.y, now));
  }
  if (out.length) scheduleBeamPulseFrame();
  return out;
}
