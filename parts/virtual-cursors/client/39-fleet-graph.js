/* Responsive 1:1 SVG multi-agent formation topology, workflow stages, and mini telemetry bar. */
function trimLabel(text, maxChars) {
  var s = String(text || "").trim();
  if (!s || s.length <= maxChars) return s;
  return s.slice(0, Math.max(4, maxChars - 1)) + "…";
}

function modelTag(entry, maxChars) {
  return entry && entry.model ? trimLabel(entry.model, maxChars) : "";
}

function cursorActiveForRole(cursors, matchFn) {
  var keys = Object.keys(cursors || {});
  for (var i = 0; i < keys.length; i += 1) {
    if (matchFn(cursors[keys[i]])) return cursors[keys[i]];
  }
  return null;
}

function edgePathAndMid(e, wide) {
  var a = e.from;
  var b = e.to;
  var x1, y1, x2, y2, cx1, cy1, cx2, cy2;
  if (e.rework) {
    x1 = a.x; y1 = a.y - a.h / 2;
    x2 = b.x; y2 = b.y - b.h / 2;
    var topY = Math.max(8, Math.min(y1, y2) - 34);
    return {
      d: "M " + x1 + " " + y1 + " C " + x1 + " " + topY + ", " + x2 + " " + topY + ", " + x2 + " " + y2,
      mx: Math.round((x1 + x2) / 2),
      my: Math.round(topY + 6),
    };
  }
  if (!wide && e.kind === "coord-worker") {
    x1 = a.x; y1 = a.y + a.h / 2;
    x2 = b.x + b.w / 2; y2 = b.y;
    return {
      d: "M " + x1 + " " + y1 + " C " + x1 + " " + Math.round((y1 + y2) / 2) + ", " + Math.round(x2 + 28) + " " + y2 + ", " + x2 + " " + y2,
      mx: Math.round((x1 + x2) / 2),
      my: Math.round((y1 + y2) / 2),
    };
  }
  if (!wide && e.kind === "qa-ship") {
    x1 = a.x; y1 = a.y + a.h / 2;
    x2 = b.x; y2 = b.y - b.h / 2;
    return {
      d: "M " + x1 + " " + y1 + " L " + x2 + " " + y2,
      mx: x1,
      my: Math.round((y1 + y2) / 2),
    };
  }
  x1 = a.x + a.w / 2; y1 = a.y;
  x2 = b.x - b.w / 2; y2 = b.y;
  var dx = Math.max(20, Math.abs(x2 - x1) * 0.48);
  cx1 = Math.round(x1 + dx); cy1 = y1;
  cx2 = Math.round(x2 - dx); cy2 = y2;
  return {
    d: "M " + x1 + " " + y1 + " C " + cx1 + " " + cy1 + ", " + cx2 + " " + cy2 + ", " + x2 + " " + y2,
    mx: Math.round((x1 + x2) / 2),
    my: Math.round((y1 + y2) / 2),
  };
}

function buildFleetModel(state, panelRect) {
  var tickets = collectTickets(state);
  var roles = Array.isArray(state.roles) ? state.roles : [];
  var roleModels = state.roleModels || {};
  var cursors = state.cursors || {};
  var bpNodes = (state.blueprint && Array.isArray(state.blueprint.nodes) && state.blueprint.nodes) || [];
  var previews = (state.previews && Array.isArray(state.previews.versions) && state.previews.versions) || [];
  var events = Array.isArray(state.events) ? state.events : [];

  var cw = clamp(Math.round(((panelRect && panelRect.w) || 396) - 44), 312, 2200);
  var wide = cw >= 620;
  var panelH = (panelRect && panelRect.h) || 760;
  var subCap = wide ? 24 : 15;

  var coordCur = cursorActiveForRole(cursors, function (c) { return /coordinator|主控/i.test(String(c.roleId || c.roleName || "")); });
  var qaCur = cursorActiveForRole(cursors, function (c) { return /qa|review|验收/i.test(String(c.roleId || c.roleName || "")); });
  var workerCur = cursorActiveForRole(cursors, function (c) { return !/coordinator|主控|qa|review|验收/i.test(String(c.roleId || c.roleName || "")); });

  var inProg = tickets.filter(function (t) { return columnOf(t) === "inProgress"; });
  var inRev = tickets.filter(function (t) { return columnOf(t) === "inReview"; });
  var doneList = tickets.filter(function (t) { return columnOf(t) === "done"; });
  var ordered = inProg.concat(inRev).concat(tickets.filter(function (t) { return columnOf(t) === "backlog"; })).concat(doneList);

  var rolesById = {};
  roles.forEach(function (r) { if (r && r.id) rolesById[r.id] = r; });

  var midSpecs = [];
  if (ordered.length > 0) {
    ordered.slice(0, 5).forEach(function (t) {
      var col = columnOf(t);
      var role = rolesById[t.roleId];
      var hasCur = !!liveCursorForTicket(state, t.ticketId);
      var skipQa = Boolean(t.skipQa || (role && role.skipQa === true));
      midSpecs.push({
        id: "tk-" + t.ticketId, ticketId: t.ticketId, roleKey: t.roleId || "worker.dev",
        icon: (role && role.icon) || (col === "done" ? "✅" : col === "inReview" ? "🔎" : "⚒️"),
        label: t.ticketId, sub: typeof fleetNodeTelemetrySub === "function" ? fleetNodeTelemetrySub(state, t.roleId || "worker.dev", t.ticketId, trimLabel(t.title || t.roleId || "工位", wide ? 16 : 11)) : trimLabel(t.title || t.roleId || "工位", wide ? 16 : 11),
        color: (role && role.color) || roleThemeColor(t.roleId, role && role.name) || (/qa/i.test(String(t.roleId || "")) ? "#ff7d00" : "#7b61ff"),
        active: col === "inProgress" || hasCur || !!state.fleetRehearsing,
        rework: Number(t.reworkCount || 0) > 0, skipQa: skipQa, tone: typeof fleetNodeTelemetryTone === "function" ? fleetNodeTelemetryTone(state, t.roleId || "worker.dev", t.ticketId) : ""
      });
    });
  } else {
    var workerRoles = roles.filter(function (r) { return r && r.category === "worker"; });
    if (!workerRoles.length) {
      workerRoles = [
        { id: "worker.dev", name: "开发执行", icon: "⚒️", color: "#7b61ff" },
        { id: "worker.research", name: "科研分析", icon: "🔬", color: "#14c9c9" }
      ];
      if (state.mobileCompanion) {
        workerRoles.push({ id: "worker.errand", name: "外勤轻骑", icon: "🏃", color: "#0ea5e9", skipQa: true });
      }
    }
    workerRoles.slice(0, 5).forEach(function (r) {
      midSpecs.push({
        id: "role-" + r.id, roleKey: r.id, chatTarget: "@" + r.id, chatLabel: r.name || r.id,
        icon: r.icon || "⚒️", label: r.name || r.id,
        sub: modelTag(roleModels[r.id], subCap) || trimLabel(r.id, subCap),
        color: r.color || roleThemeColor(r.id, r.name) || "#7b61ff",
        active: !!workerCur || !!state.fleetRehearsing, rework: false, skipQa: r.skipQa === true
      });
    });
  }

  var nw = wide ? clamp(Math.round(cw * 0.14), 152, 204) : clamp(Math.floor((cw - 48) / 2), 128, 166);
  var nh = wide ? 52 : 44;
  var baseWideH = clamp(Math.round(panelH * 0.34), 220, 276);
  var ch = wide
    ? (midSpecs.length > 3 ? Math.max(baseWideH, 54 + midSpecs.length * 56) : baseWideH)
    : Math.max(204, 102 + (midSpecs.length - 1) * 62 + 34);
  var cy = Math.round(ch / 2);
  var padX = wide ? Math.max(18, Math.round(cw * 0.032)) : 10;
  var lx = Math.round(padX + nw / 2);
  var rx = Math.round(cw - padX - nw / 2);

  var rc = state.remoteCommander || {};
  var mc = state.mobileCompanion && typeof state.mobileCompanion === "object" ? state.mobileCompanion : null;
  var mob = mc && mc.mobileDevice && typeof mc.mobileDevice === "object" ? mc.mobileDevice : null;
  var humanSub = mob && mob.online
    ? trimLabel("📱 " + (mob.deviceName || mob.deviceId || "移动伴侣在线"), subCap)
    : (mc ? (mc.lanListening ? "伴侣网关就绪" : "伴侣零件待连") : (rc.enabled ? "桥接在线" : "桌面指令"));
  var human = {
    id: "human", x: lx, y: wide ? cy : 32, w: nw, h: nh, icon: "📱", label: "人类/远控",
    sub: humanSub, color: "#38bdf8", active: !!(state.fleetRehearsing || events.length > 0 || (mob && mob.online))
  };
  var coord = {
    id: "coord", chatTarget: "@coordinator", chatLabel: "主控编排", roleKey: "coordinator",
    x: wide ? Math.round(cw * 0.335) : rx, y: wide ? cy : 32, w: nw, h: nh, icon: "🧭", label: "主控编排",
    sub: modelTag(roleModels.coordinator, subCap) || "Coordinator",
    color: "#3370ff", active: !!(coordCur || state.coordinatorOnline || bpNodes.length > 0 || state.fleetRehearsing)
  };
  var qa = {
    id: "qa", chatTarget: "@qa.blackbox", chatLabel: "黑盒 QA", roleKey: "qa.blackbox",
    x: rx, y: wide ? Math.max(38, cy - 48) : 102, w: nw, h: nh, icon: "🔍", label: "黑盒 QA",
    sub: typeof fleetNodeTelemetrySub === "function" ? fleetNodeTelemetrySub(state, "qa.blackbox", "", modelTag(roleModels["qa.blackbox"], subCap) || (inRev.length ? inRev.length + " 待验" : "独立验票")) : (modelTag(roleModels["qa.blackbox"], subCap) || (inRev.length ? inRev.length + " 待验" : "独立验票")),
    color: "#ff7d00", active: !!(qaCur || inRev.length > 0 || state.fleetRehearsing), tone: typeof fleetNodeTelemetryTone === "function" ? fleetNodeTelemetryTone(state, "qa.blackbox", "") : ""
  };
  var ship = {
    id: "ship", x: rx, y: wide ? Math.min(ch - 38, cy + 48) : 166, w: nw, h: nh, icon: "🏔", label: "沙盘/合入",
    sub: previews.length ? previews.length + " 版产物" : (doneList.length + " 已交付"),
    color: "#10b981", active: !!(doneList.length > 0 || previews.length > 0 || state.fleetRehearsing)
  };

  var nodes = [human, coord, qa, ship];
  var workerNodes = [];
  var count = midSpecs.length;
  var maxSpan = Math.max(0, ch - 68);
  var span = count > 1 ? Math.min(maxSpan, (count - 1) * 68) : 0;
  var y0 = Math.round(cy - span / 2);
  var stepY = count > 1 ? span / (count - 1) : 0;
  for (var i = 0; i < count; i += 1) {
    var ms = midSpecs[i];
    var wn = {
      id: ms.id, ticketId: ms.ticketId, roleKey: ms.roleKey, chatTarget: ms.chatTarget, chatLabel: ms.chatLabel, skipQa: ms.skipQa,
      x: wide ? Math.round(cw * 0.635) : lx,
      y: wide ? (count === 1 ? cy : Math.round(y0 + i * stepY)) : (102 + i * 62),
      w: nw, h: nh, icon: ms.icon, label: ms.label, sub: ms.sub, color: ms.color, active: ms.active, rework: ms.rework, tone: ms.tone
    };
    nodes.push(wn);
    workerNodes.push(wn);
  }

  var edges = [
    { id: "e-hc", from: human, to: coord, color: "#38bdf8", active: !!(coordCur || state.fleetRehearsing || tickets.length > 0), tag: wide ? "指令" : "" }
  ];
  for (var j = 0; j < workerNodes.length; j += 1) {
    var wnode = workerNodes[j];
    edges.push({ id: "e-cw-" + wnode.id, from: coord, to: wnode, kind: "coord-worker", color: "#3370ff", active: !!(wnode.active || coordCur), tag: wide && j === 0 ? "拆单派发" : "" });
    if (wnode.skipQa) {
      edges.push({ id: "e-ws-" + wnode.id, from: wnode, to: ship, kind: "worker-ship", color: wnode.color, active: !!(wnode.active || ship.active), tag: wide ? "免QA直结" : "" });
    } else {
      edges.push({ id: "e-wq-" + wnode.id, from: wnode, to: qa, kind: "worker-qa", color: wnode.color, active: !!(wnode.active || qaCur), tag: wide && j === 0 ? "提请黑盒" : "" });
      if (wnode.rework) {
        edges.push({ id: "e-rw-" + wnode.id, from: qa, to: wnode, color: "#f59e0b", active: true, rework: true, tag: "返工" });
      }
    }
  }
  edges.push({ id: "e-qs", from: qa, to: ship, kind: "qa-ship", color: "#10b981", active: !!(ship.active || qaCur), tag: wide ? "合入" : "" });

  var activeWorkers = inProg.length + (workerCur ? 1 : 0);
  var stages = [
    { label: "① 蓝图", active: bpNodes.length > 0 || !!state.fleetRehearsing },
    { label: "② 施工", active: inProg.length > 0 || !!workerCur || !!state.fleetRehearsing },
    { label: "③ 核验", active: inRev.length > 0 || !!qaCur || !!state.fleetRehearsing },
    { label: "④ 合入", active: doneList.length > 0 || previews.length > 0 },
  ];
  var syncArcs = typeof buildFleetSyncArcs === "function" ? buildFleetSyncArcs(state, nodes) : [];
  return {
    cw: cw, ch: ch, wide: wide, nodes: nodes, edges: edges, syncArcs: syncArcs, stages: stages,
    kpis: [
      { val: String(Math.max(roles.length, 3)), lbl: "在岗角色", color: "#38bdf8" },
      { val: String(activeWorkers), lbl: "并行工位", color: "#a78bfa" },
      { val: doneList.length + "/" + tickets.length, lbl: "工单闭环", color: "#34d399" },
      { val: String(events.length), lbl: "通信脉冲", color: "#fbbf24" },
    ],
  };
}

function renderFleetSvg(model) {
  var titleSize = model.wide ? "12" : "10.5";
  var subSize = model.wide ? "10" : "9";
  return h("svg", {
    viewBox: "0 0 " + model.cw + " " + model.ch,
    width: model.cw, height: model.ch,
    style: { width: "100%", height: model.ch + "px" },
    className: "wb-fleet-svg", "data-dsh-fleet-svg": "true",
  },
  model.edges.map(function (e) {
    var geom = edgePathAndMid(e, model.wide);
    var cls = e.rework ? "wb-fleet-edge-rework" : (e.active ? "wb-fleet-edge-active" : "wb-fleet-edge-idle");
    return h("g", { key: e.id },
      h("path", { d: geom.d, className: cls, style: e.active ? { stroke: e.color } : undefined }),
      e.active ? h("circle", { r: "3.2", fill: "#fff", style: { filter: "drop-shadow(0 0 4px " + e.color + ")" } },
        h("animateMotion", { dur: e.rework ? "1.1s" : "1.55s", repeatCount: "indefinite", path: geom.d })) : null,
      e.tag ? h("text", { x: geom.mx, y: geom.my - 6, textAnchor: "middle", fill: "#94a3b8", fontSize: "9.5" }, e.tag) : null);
  }),
  (model.syncArcs || []).map(function (arc) {
    return h("g", { key: arc.id, "data-fleet-sync-arc": arc.id },
      h("path", { d: arc.d, className: "wb-fleet-arc-pulse", style: { stroke: arc.color } }),
      h("circle", { r: "3.5", fill: "#fff", stroke: arc.color, strokeWidth: "1.4" },
        h("animateMotion", { dur: "1.2s", repeatCount: "indefinite", path: arc.d })),
      arc.label ? h("text", { x: arc.mx, y: arc.my - 4, textAnchor: "middle", fill: arc.color, className: "wb-fleet-arc-lbl" }, arc.label) : null);
  }),
  typeof renderFleetBeamPulses === "function" ? renderFleetBeamPulses(model) : null,
  model.nodes.map(function (n) {
    var nx = Math.round(n.x - n.w / 2);
    var ny = Math.round(n.y - n.h / 2);
    var clickable = !!(n.ticketId || n.chatTarget);
    var strokeColor = n.tone === "warn" ? C.warn : (n.active ? n.color : "rgba(148,163,184,.35)");
    return h("g", {
      key: n.id, className: "wb-fleet-node", "data-fleet-node": n.id, "data-telemetry-tone": n.tone || "",
      "data-clickable": clickable ? "true" : "false",
      onClick: clickable ? function () { if (typeof openFleetNodeChat === "function") openFleetNodeChat(n); else if (n.ticketId) openMiniTicket(n.ticketId, "chat"); } : undefined,
    },
    clickable ? h("title", null, "点击打开「" + n.label + "」💬 双向对话") : null,
    (n.active || n.tone === "warn") ? h("rect", {
      x: nx - 3, y: ny - 3, width: n.w + 6, height: n.h + 6, rx: 11,
      fill: "none", stroke: n.tone === "warn" ? C.warn : n.color, strokeWidth: "1.4", className: "wb-fleet-node-aura",
    }) : null,
    h("rect", {
      x: nx, y: ny, width: n.w, height: n.h, rx: 9, className: "wb-fleet-node-box",
      fill: "#111c33", stroke: strokeColor, strokeWidth: (n.active || n.tone === "warn") ? "1.5" : "1",
    }),
    h("rect", { x: nx, y: ny + 6, width: 3, height: n.h - 12, rx: 1.5, fill: n.tone === "warn" ? C.warn : n.color }),
    h("text", { x: nx + 11, y: ny + (model.wide ? 21 : 18), fill: "#f8fafc", fontSize: titleSize, fontWeight: "700" }, n.icon + " " + n.label),
    clickable ? h("text", { x: nx + n.w - 7, y: ny + (model.wide ? 17 : 15), textAnchor: "end", fill: "#93c5fd", fontSize: "8.5", className: "wb-fleet-node-hint" }, model.wide ? "💬 点击对话" : "💬") : null,
    h("text", { x: nx + 11, y: ny + (model.wide ? 38 : 33), fill: n.tone === "warn" ? "#fbbf24" : "#94a3b8", fontSize: subSize, fontFamily: "ui-monospace,Consolas,monospace" }, n.sub || ""));
  }));
}

function fleetMiniBar(state) {
  var cursors = activeCursors(state);
  var tickets = collectTickets(state);
  var busy = cursors.length > 0 || tickets.some(function (t) { return columnOf(t) === "inProgress" || columnOf(t) === "inReview"; }) || !!state.fleetRehearsing;
  var badgeText = cursors.length ? (cursors.length + " 光标协同中") : (busy ? "编队流转中" : "编队待命");
  return h("div", { className: "wb-fleet-mini", "data-dsh-fleet-mini": "true" },
    h("div", { className: "wb-fleet-mini-left" },
      h("span", { className: "wb-fleet-live-dot", style: { background: busy ? "#34d399" : "#38bdf8" } }),
      h("span", null, badgeText),
      h("svg", { viewBox: "0 0 138 20", className: "wb-fleet-mini-svg", "aria-hidden": "true" },
        h("path", { d: "M 10 10 L 128 10", stroke: "rgba(148,163,184,.32)", strokeWidth: "1.6", fill: "none" }),
        busy ? h("path", { d: "M 10 10 L 128 10", className: "wb-fleet-edge-active", stroke: "#38bdf8", fill: "none" }) : null,
        busy ? h("circle", { r: "2.6", fill: "#fff" }, h("animateMotion", { dur: "1.4s", repeatCount: "indefinite", path: "M 10 10 L 128 10" })) : null,
        h("circle", { cx: "12", cy: "10", r: "5", fill: "#3370ff", stroke: "#fff", strokeWidth: "1" }),
        h("circle", { cx: "50", cy: "10", r: "5", fill: "#7b61ff", stroke: "#fff", strokeWidth: "1" }),
        h("circle", { cx: "88", cy: "10", r: "5", fill: "#ff7d00", stroke: "#fff", strokeWidth: "1" }),
        h("circle", { cx: "126", cy: "10", r: "5", fill: "#10b981", stroke: "#fff", strokeWidth: "1" }))),
    h("div", { className: "wb-fleet-mini-actions" },
      h("button", { type: "button", className: "wb-fleet-mini-btn", "data-fleet-demo": "true", onClick: runFleetDemo }, state.fleetRehearsing ? "演练中…" : "✨ 演练"),
      h("button", { type: "button", className: "wb-fleet-mini-btn", "data-fleet-open-graph": "true", onClick: function () { openPanel("activity-stream", { pinned: true }); } }, "↗ 星图")));
}

function fleetStreamBody(state, panelRect) {
  var isGraph = state.fleetView !== "log";
  var model = buildFleetModel(state, panelRect);
  return h("div", { className: "wb-fleet-wrap", "data-cursor-anchor": "events" },
    h("div", { className: "wb-fleet-toolbar" },
      h("div", { className: "wb-tabs" },
        tabBtn("🕸️ 编队星图", isGraph, function () { store.set({ fleetView: "graph" }); }),
        tabBtn("⚡ 纯日志", !isGraph, function () { store.set({ fleetView: "log" }); })),
      h("div", { className: "wb-row", style: { gap: 6, alignItems: "center" } },
        typeof offpeakFleetBadge === "function" ? offpeakFleetBadge(state) : null,
        h("button", {
          type: "button", className: "wb-btn", "data-tone": "link", "data-fleet-demo": "true",
          onClick: runFleetDemo,
        }, state.fleetRehearsing ? "✨ 正在演练…" : "✨ 演练流转"))),
    isGraph ? h("div", { className: "wb-fleet-kpis" }, model.kpis.map(function (k) {
      return h("div", { key: k.lbl, className: "wb-fleet-kpi" },
        h("span", { className: "wb-fleet-kpi-val", style: { color: k.color } }, k.val),
        h("span", { className: "wb-fleet-kpi-lbl" }, k.lbl));
    })) : null,
    isGraph ? h("div", { className: "wb-fleet-canvas" },
      h("div", { className: "wb-fleet-canvas-head" },
        h("span", null, "AGENT FORMATION TOPOLOGY"),
        h("span", { className: "wb-fleet-live-pill" }, h("i", { className: "wb-fleet-live-dot" }), state.fleetRehearsing ? "LIVE CHOREOGRAPHY" : "TELEMETRY READY")),
      renderFleetSvg(model), typeof renderStarMapRecycleBar === "function" ? renderStarMapRecycleBar(state) : null) : null,
    isGraph ? h("div", { className: "wb-fleet-stages" }, model.stages.map(function (s) {
      return h("div", { key: s.label, className: "wb-fleet-stage", "data-active": s.active ? "true" : "false" },
        h("i", { className: "wb-fleet-stage-dot" }),
        h("span", null, s.label));
    })) : null,
    state.events.length
      ? h("div", { className: "wb-signal-list" }, state.events.slice(0, 40).map(function (ev, i) {
        return h("div", { key: ev.id || i, className: "wb-event wb-signal-row" },
          h("span", { style: { flexShrink: 0, opacity: 0.7 } }, tsLabel(ev.at)),
          h("span", { className: "wb-signal-actor" }, ev.actor || "系统"),
          h("span", null, typeof humanizeEventText === "function" ? humanizeEventText(ev) : (ev.summary || ev.event)));
      }))
      : emptyState("⚡", "等待编队信号脉冲", "主控派单、多代理并发或点击上方「✨ 演练流转」，光流与星图会实时动起来。"));
}
