/* Presence cursors: visible-target resolution, micro-drift physics, target halo, click ripple, two-line badge, inline intervention. */
var cursorDriftRaf = null;
var cursorDriftLastTick = 0;
var cursorPopIme = false;
function stopCursorDriftLoop() {
  if (cursorDriftRaf !== null && typeof cancelAnimationFrame === "function") {
    try { cancelAnimationFrame(cursorDriftRaf); } catch (e) {}
  }
  cursorDriftRaf = null;
}
function scheduleCursorDriftLoop() {
  if (cursorDriftRaf !== null || typeof requestAnimationFrame !== "function") return;
  if (typeof runtimeDisposed !== "undefined" && runtimeDisposed) return;
  cursorDriftRaf = requestAnimationFrame(function () {
    cursorDriftRaf = null;
    if (typeof runtimeDisposed !== "undefined" && runtimeDisposed) return;
    var now = Date.now();
    if (now - cursorDriftLastTick >= 45) {
      cursorDriftLastTick = now;
      if (typeof notifyLive === "function") notifyLive();
    } else {
      scheduleCursorDriftLoop();
    }
  });
}
function microDriftOffset(cursor, nowMs, state) {
  if (!cursor) return { dx: 0, dy: 0 };
  var tNow = typeof nowMs === "number" ? nowMs : Date.now();
  var active = !!(cursor.seenAt && (tNow - cursor.seenAt) < 18000);
  if (!active && typeof resolveSessionActivity === "function") {
    var act = resolveSessionActivity(state, cursor.roleId, cursor.ticketId, cursor.sessionId || "");
    if (act && act.turnState === "running") active = true;
  }
  if (!active) return { dx: 0, dy: 0 };
  var s = String(cursor.agentId || cursor.roleId || "a");
  var seed = 0;
  for (var i = 0; i < s.length; i += 1) seed = (seed * 31 + s.charCodeAt(i)) & 65535;
  var phase = (seed % 360) * 0.01745;
  var t = tNow * 0.0024 + phase;
  var dx = Math.round((Math.sin(t) * 4.5 + Math.sin(t * 2.1 + phase) * 1.1) * 10) / 10;
  var dy = Math.round((Math.cos(t * 1.37 + phase * 0.7) * 4.5 + Math.cos(t * 1.9) * 1.0) * 10) / 10;
  return { dx: dx, dy: dy };
}
function activeCursors(state) {
  var parts = state.parts || [];
  for (var i = 0; i < parts.length; i += 1) {
    if (parts[i] && parts[i].id === "virtual-cursors" && parts[i].status === "disabled") return [];
  }
  var now = Date.now();
  var list = [];
  var keys = Object.keys(state.cursors || {});
  for (var k = 0; k < keys.length; k += 1) {
    var c = state.cursors[keys[k]];
    if (c && now - (c.seenAt || 0) <= CURSOR_TTL_MS) list.push(c);
  }
  return list;
}
/**
 * Quiet presence receipt: only cursors whose target is NOT visible on screen count as presence.
 * A cursor already rendered on its panel must not be double-reported in the capsule.
 */
function cursorPresence(state) {
  var list = activeCursors(state);
  var hidden = 0;
  var colors = [];
  for (var i = 0; i < list.length; i += 1) {
    if (resolveCursorTarget(list[i])) continue;
    hidden += 1;
    if (list[i].color && colors.indexOf(list[i].color) < 0) colors.push(list[i].color);
  }
  return { total: list.length, rendered: list.length - hidden, hidden: hidden, colors: colors };
}
/** Inline intervention: one click on the badge opens a minimal "✋ 插话纠偏" input. */
function toggleCursorPop(c) {
  var cur = store.get().cursorPop;
  if (cur && cur.agentId === c.agentId) { closeCursorPop(); return; }
  store.set({ cursorPop: { agentId: c.agentId, ticketId: c.ticketId || "", nodeId: c.nodeId || "", text: "" } });
}
function closeCursorPop() { store.set({ cursorPop: null }); }
function updateCursorPopText(ev) {
  var pop = store.get().cursorPop;
  if (!pop) return;
  var el = ev && ev.target;
  var value = el && typeof el.value === "string" ? el.value : pop.text;
  store.set({ cursorPop: Object.assign({}, pop, { text: value }) });
}
function submitCursorPop(c) {
  var pop = store.get().cursorPop;
  if (!pop) return;
  var text = String(pop.text || "").trim();
  if (!text) { flash("先写一句要插进去的纠偏"); return; }
  closeCursorPop();
  if (c && c.ticketId) { interveneTicket(c.ticketId, text, "紧急纠偏"); return; }
  if (c && c.nodeId) { annotateBlueprintNode(c.nodeId, text); return; }
  if (typeof sendDialogueMessage === "function") {
    var rk = String((c && (c.roleId || c.roleName)) || "");
    var t = /coordinator|主控/i.test(rk) ? "@coordinator" : (/qa|review|验收/i.test(rk) ? "@qa.blackbox" : ("@" + ((c && (c.roleId || c.agentId)) || "coordinator")));
    sendDialogueMessage(t, text, "");
    return;
  }
  flash("这把光标没绑定工单或蓝图小节，无法原地插话");
}
/** Public hook for the prototype sandbox / black-box QA script: window.__dshWorkbenchCursor.point({...}). */
function cursorPoint(payload) {
  if (!payload || typeof payload !== "object" || typeof fetch !== "function") return Promise.resolve(false);
  return postJson(withContextQuery(URLS.cursor), payload).then(function () { return true; }).catch(function () { return false; });
}
if (typeof window !== "undefined") {
  window.__dshWorkbenchCursor = { point: cursorPoint, post: cursorPoint };
}
function cursorBadge(c, p) {
  var pop = store.get().cursorPop;
  var opened = pop && pop.agentId === c.agentId;
  var flip = p.x > viewport().w - 255;
  var hint = c.ticketId ? "工单 " + c.ticketId : c.nodeId ? "蓝图小节 " + c.nodeId : c.roleName;
  var roleLine = c.roleName + (c.ticketId ? " · " + c.ticketId : "");
  return h("div", {
    key: "badge-" + c.agentId, className: "wb-cursor", "data-cursor-agent": c.agentId, "data-flip": flip ? "true" : "false",
    style: { transform: "translate3d(" + p.x + "px," + p.y + "px,0)", color: c.color }
  },
  h("span", { className: "wb-cursor-tip", style: { background: c.color, boxShadow: "0 0 10px " + c.color } }),
  h("svg", { width: 14, height: 20, viewBox: "0 0 16 22", fill: "none", "aria-hidden": "true" },
    h("path", { d: "M0 0 L0 17 L4.5 12.5 L8 20 L11 18.6 L7.6 11.4 L14.5 11.4 Z", fill: "currentColor", stroke: "rgba(255,255,255,.92)", strokeWidth: 1 })),
  h("div", {
    className: "wb-cursor-badge", "data-cursor-badge": c.agentId, role: "button", tabIndex: 0,
    title: "点击开启双向对话 / 原地纠偏 · " + hint,
    style: { borderColor: c.color + "77", boxShadow: "0 10px 26px rgba(2,6,23,.38), 0 0 16px " + c.color + "2b" },
    onClick: function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      if (!c.ticketId && !c.nodeId && typeof openRoleChatForCursor === "function") { openRoleChatForCursor(c); return; }
      toggleCursorPop(c);
    },
  },
  h("span", { className: "wb-cursor-badge-top" },
    h("span", { className: "wb-cursor-no", style: { background: c.color } }, c.badgeNo || "#--"),
    h("span", { className: "wb-cursor-role" }, roleLine),
    h("span", { className: "wb-cursor-wave", "aria-hidden": "true" }, h("i", { style: { background: c.color } }), h("i", { style: { background: c.color } }), h("i", { style: { background: c.color } })),
    h("button", {
      type: "button", className: "wb-cursor-chat-btn", "data-cursor-chat": c.agentId, title: "打开「" + hint + "」💬 双向对话",
      onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); if (typeof openRoleChatForCursor === "function") openRoleChatForCursor(c); }
    }, "💬 对话")),
  h("span", { className: "wb-cursor-badge-sub" }, humanizeCursorPhase(c.phase) + " · " + humanizeCursorIntent(c.action, c.intent))),
  opened ? cursorPopover(c) : null);
}
function cursorPopover(c) {
  var pop = store.get().cursorPop || {};
  var label = c.ticketId || c.nodeId || c.roleName;
  return h("div", {
    className: "wb-cursor-pop", "data-cursor-pop": c.agentId,
    onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); },
  },
  h("div", { className: "wb-cursor-pop-head", style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 } },
    h("span", null, "✋ 插话纠偏 · " + label),
    h("button", {
      type: "button", className: "wb-cursor-chat-btn", "data-cursor-open-chat": c.agentId,
      onClick: function () { closeCursorPop(); if (typeof openRoleChatForCursor === "function") openRoleChatForCursor(c); },
    }, "💬 双向对话")),
  h("div", { className: "wb-cursor-pop-row" },
    h("input", {
      className: "wb-cursor-pop-input", "data-cursor-pop-input": c.agentId, type: "text",
      value: pop.text || "", placeholder: "一句话纠偏，回车直达该代理当前轮次",
      onCompositionStart: function () { cursorPopIme = true; },
      onCompositionEnd: function () { cursorPopIme = false; },
      onChange: updateCursorPopText,
      onInput: updateCursorPopText,
      onKeyDown: function (ev) {
        if (!ev) return;
        if (cursorPopIme || (typeof isImeComposing === "function" && isImeComposing(ev))) return;
        if (ev.key === "Enter") { if (ev.preventDefault) ev.preventDefault(); submitCursorPop(c); }
        else if (ev.key === "Escape") closeCursorPop();
      }
    }),
    h("button", {
      type: "button", className: "wb-cursor-pop-send", "data-cursor-pop-send": c.agentId,
      onClick: function () { submitCursorPop(c); },
    }, "发送"),
    h("button", { type: "button", className: "wb-cursor-pop-close", title: "关闭", onClick: closeCursorPop }, "×")));
}
function cursorHalo(c, p) {
  if (!p || !(p.w > 0) || !(p.h > 0)) return null;
  return h("div", {
    key: "halo-" + c.agentId, className: "wb-cursor-halo", "data-cursor-halo": c.agentId, "aria-hidden": "true",
    style: {
      left: (p.left - 4) + "px", top: (p.top - 4) + "px", width: Math.max(20, p.w + 8) + "px", height: Math.max(20, p.h + 8) + "px",
      borderColor: c.color, color: c.color, boxShadow: "0 0 0 4px " + c.color + "1f, 0 0 18px " + c.color + "26"
    }
  }, h("i", { className: "wb-halo-c", "data-pos": "tl" }), h("i", { className: "wb-halo-c", "data-pos": "tr" }),
  h("i", { className: "wb-halo-c", "data-pos": "bl" }), h("i", { className: "wb-halo-c", "data-pos": "br" }));
}
function cursorRipple(c, p) {
  if (!c.click || !p) return null;
  return h("div", {
    key: "ripple-" + c.agentId + ":" + (c.seenAt || 0), className: "wb-cursor-ripple", "data-cursor-ripple": c.agentId,
    "aria-hidden": "true", style: { left: p.x + "px", top: p.y + "px", borderColor: c.color },
  });
}
function cursorLayer(state) {
  var list = activeCursors(state);
  var nowMs = Date.now();
  var pulsesNow = typeof activeBeamPulses === "function" ? activeBeamPulses(nowMs) : [];
  if (!list.length && !pulsesNow.length) return null;
  var resolvedPairs = [];
  for (var i = 0; i < list.length; i += 1) {
    var c = list[i];
    var p = resolveCursorTarget(c);
    if (p) resolvedPairs.push({ c: c, p: p });
  }
  if (!resolvedPairs.length && !pulsesNow.length) return null;
  if (typeof applyCursorFlocking === "function") resolvedPairs = applyCursorFlocking(resolvedPairs);
  var anyDrifting = false;
  var items = [];
  for (var j = 0; j < resolvedPairs.length; j += 1) {
    var pair = resolvedPairs[j];
    var drift = microDriftOffset(pair.c, nowMs, state);
    var pos = pair.p;
    if (drift.dx !== 0 || drift.dy !== 0) {
      anyDrifting = true;
      pos = Object.assign({}, pos, { x: Math.round((pos.x + drift.dx) * 10) / 10, y: Math.round((pos.y + drift.dy) * 10) / 10 });
      pair.p = pos;
    }
    var halo = cursorHalo(pair.c, pos);
    if (halo) items.push(halo);
    var ripple = cursorRipple(pair.c, pos);
    if (ripple) items.push(ripple);
    items.push(cursorBadge(pair.c, pos));
  }
  if (anyDrifting) scheduleCursorDriftLoop();
  if (typeof recordCursorFlight === "function") recordCursorFlight(resolvedPairs);
  var neural = typeof neuralLinksSvg === "function" ? neuralLinksSvg(state, resolvedPairs) : null;
  if (neural) items.unshift(neural);
  if (!items.length) return null;
  return h("div", { className: "wb-cursors", "data-cursor-layer": "true" }, items);
}
