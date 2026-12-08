/* Zero-token choreography rehearsal for the multi-agent formation & virtual cursors. */
var fleetDemoTimers = [];

function stopFleetDemo() {
  for (var i = 0; i < fleetDemoTimers.length; i += 1) {
    try { clearTimeout(fleetDemoTimers[i]); } catch (e) {}
  }
  fleetDemoTimers = [];
  if (store.get().fleetRehearsing) store.set({ fleetRehearsing: false });
}

function pushDemoCursor(agentId, roleName, roleId, anchorId, intent, phase, opts) {
  opts = opts || {};
  var cur = store.get().cursors || {};
  var next = Object.assign({}, cur);
  next[agentId] = normalizeCursor(agentId, {
    agentId: agentId,
    roleName: roleName,
    roleId: roleId,
    anchorId: anchorId,
    action: opts.action || "edit",
    phase: phase,
    intent: intent,
    ticketId: opts.ticketId || null,
    nodeId: opts.nodeId || null,
    click: opts.click === true,
    at: new Date().toISOString(),
  }, Date.now());
  store.set({ cursors: next });
}

function runFleetDemo() {
  stopFleetDemo();
  var st = store.get();
  var tickets = collectTickets(st);
  var bpNodes = (st.blueprint && Array.isArray(st.blueprint.nodes) && st.blueprint.nodes) || [];
  var firstNode = bpNodes[0] ? bpNodes[0].id : "";
  var firstTicket = tickets[0] ? tickets[0].ticketId : "";
  var hasPreview = !!(st.previews && Array.isArray(st.previews.versions) && st.previews.versions.length);
  var dockedCount = dockedPanelIds(st).length;
  var patch = { fleetRehearsing: true, dockCollapsed: false };
  if (dockedCount >= 2 && !st.dockSplit) patch.dockSplit = true;
  store.set(patch);

  function arm(ms, fn) {
    if (typeof setTimeout !== "function") return;
    fleetDemoTimers.push(setTimeout(fn, ms));
  }
  pushDemoCursor("coordinator", "主控编排", "coordinator", firstNode ? ("node:" + firstNode) : "panel:blueprint",
    "正在对齐蓝图与拆解施工边界", "intent", { nodeId: firstNode || null, click: true });
  arm(1250, function () {
    var tbAnchor = firstTicket ? ("ticket:" + firstTicket) : "panel:task-board";
    pushDemoCursor("coordinator", "主控编排", "coordinator", tbAnchor,
      "正在向隔离工位派发工单切片", "intent", { ticketId: firstTicket || null, click: true });
    pushDemoCursor("worker.dev", "执行代理", "worker.dev", tbAnchor,
      "正在独立 worktree 并发施工", "execution", { ticketId: firstTicket || null, nodeId: firstNode || null });
  });
  arm(2650, function () {
    var qaAnchor = hasPreview ? "preview" : (firstTicket ? ("ticket:" + firstTicket) : "panel:activity-stream");
    pushDemoCursor("worker.dev", "执行代理", "worker.dev", firstTicket ? ("ticket:" + firstTicket) : "panel:task-board",
      "自检通过，正在提请黑盒 QA 验收", "execution", { ticketId: firstTicket || null, click: true });
    pushDemoCursor("qa.blackbox", "QA 验收代理", "qa.blackbox", qaAnchor,
      "正在以住户视角执行真盒核验", "review", { ticketId: firstTicket || null, click: true });
  });
  arm(4200, function () {
    pushDemoCursor("coordinator", "主控编排", "coordinator", "panel:activity-stream",
      "全链路核验通过，正在安全合入交付", "presence", { click: true });
  });
  arm(5800, function () {
    fleetDemoTimers = [];
    if (store.get().fleetRehearsing) store.set({ fleetRehearsing: false });
  });
}
