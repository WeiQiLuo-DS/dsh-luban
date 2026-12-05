/* Panel registry + observable store + SSE merge. */
var FALLBACK_PANELS = [
  { id: "prototype-preview", title: "原型沙盘", group: "core", icon: "🏔", desc: "定稿原型与产物预览" },
  { id: "blueprint", title: "蓝图与草稿本", group: "core", icon: "📐", desc: "定稿蓝图 / 讨论草稿" },
  { id: "task-board", title: "任务看板", group: "core", icon: "📋", desc: "工单四列与实时干预" },
  { id: "activity-stream", title: "实时事件流", group: "core", icon: "⚡", desc: "后台动作透明播报" },
];
var SETTINGS_PANEL = { id: "workbench.settings", title: "设置与零件", group: "core", icon: "⚙", desc: "逐零件开关 / 绑定工程 / 角色模型", size: { w: 430, h: 520 } };
var PANEL_SIZE = {
  "prototype-preview": { w: 455, h: 405 },
  blueprint: { w: 430, h: 435 },
  "task-board": { w: 475, h: 500 },
  "activity-stream": { w: 405, h: 410 },
};

function flattenTicketSnapshot(snap) {
  if (!snap || typeof snap !== "object" || !snap.columns) return [];
  var cols = snap.columns;
  var out = [];
  var push = function (list, colKey) {
    if (!Array.isArray(list)) return;
    list.forEach(function (card) {
      if (card && card.ticketId) out.push(Object.assign({}, card, { column: colKey }));
    });
  };
  push(cols.backlog, "backlog");
  push(cols.inProgress, "inProgress");
  push(cols.inReview, "inReview");
  push(cols.done, "done");
  return out;
}

var toastTimer = null;
var store = (function () {
  var state = {
    drawerOpen: false,
    capsulePos: loadCapsulePos(),
    capsuleDragging: false,
    panels: {},
    zTop: Z_BASE,
    catalog: [],
    catalogLoaded: false,
    parts: [],
    partsLoaded: false,
    roles: [],
    rolesLoaded: false,
    showRoleWorkshop: true,
    showRoleForm: false,
    roleForm: { name: "", id: "", parent: "worker.dev", workflowSteps: "", promptInjection: "" },
    workspaceDir: "",
    sessionId: "",
    roleModels: {},
    maxConcurrentWorkers: 2,
    busyId: null,
    notice: "",
    pressure: null,
    drafts: {},
    cursors: {},
    events: [],
    tickets: [],
    ticketsSnapshot: { columns: { backlog: [], inProgress: [], inReview: [], done: [] }, nodeProgress: {} },
    blueprint: { version: 1, updatedAt: "", title: "", overview: "", principles: [], previewVersionId: "", nodes: [], scratchpad: [] },
    previews: { currentVersionId: null, approvedVersionId: null, versions: [] },
    selectedPreviewId: null,
    selectedTicketId: null,
    questions: [],
    boardGroupBy: "column",
    boardQuestionsOpen: true,
    questionDrafts: {},
    previewMode: "single",
    compareLeftId: null,
    compareRightId: null,
    miniTicket: null,
    coordinatorOnline: false,
    previewFeedbackOpen: false,
    previewFeedbackText: "",
    openDraftPopoverId: null,
    openNoteSectionId: null,
    noteDrafts: {},
    collapsedSections: {},
    inlinePreviewSections: {},
    autoJumpCoordinator: loadAutoJump(),
    preview: null,
    toast: null,
    /* client-bridge (跨端大脑触手): detected external clients + collapsible live manual. */
    clientBridge: { targets: [], wakePrompt: "" },
    manualOpen: false,
    manualData: null,
    manualLoading: false,
    manualError: null,
    customSkillDir: "",
    bridgeBusy: "",
    bridgeCardOpen: false,
    coordinatorSessionId: "",
  };
  var subs = [];
  function set(patch) {
    state = Object.assign({}, state, patch);
    subs.slice().forEach(function (fn) { try { fn(state); } catch (e) {} });
  }
  function subscribe(fn) {
    subs.push(fn);
    return function () { subs = subs.filter(function (x) { return x !== fn; }); };
  }
  function prune(cursors, now) {
    var kept = {};
    Object.keys(cursors).forEach(function (id) { if (now - (cursors[id].seenAt || 0) <= CURSOR_TTL_MS) kept[id] = cursors[id]; });
    return kept;
  }
  function ingest(raw) {
    if (!raw || typeof raw !== "object") return;
    var now = Date.now();
    var type = String(raw.event || raw.type || "");
    var cursors = prune(state.cursors, now);
    var drafts = state.drafts;
    var events = state.events;
    var tickets = state.tickets;
    var parts = state.parts;
    var next = {};
    if (type === "surface.changed" || (Array.isArray(raw.panels) && raw.panels.length && raw.panels[0] && raw.panels[0].panelId)) {
      applySurface(raw);
    }
    if (type === "surface.cursor" && raw.cursors && typeof raw.cursors === "object") {
      Object.keys(raw.cursors).forEach(function (k) {
        var c = raw.cursors[k];
        if (!c || typeof c !== "object") return;
        cursors = Object.assign({}, cursors);
        cursors[k] = {
          agentId: k, roleName: roleLabel(c), color: c.color || C.link,
          anchorId: String(c.anchorId || c.anchor || ""), action: String(c.action || "move"),
          ticketId: c.ticketId || null, seenAt: timeOf(c.at, now),
        };
      });
    }
    if (type === "agent.cursor" || raw.anchorId || raw.anchor) {
      var aid = String(raw.agentId || raw.agent || raw.roleName || "agent");
      cursors = Object.assign({}, cursors);
      if (raw.cleared === true) {
        delete cursors[aid];
      } else {
        cursors[aid] = {
          agentId: aid, roleName: roleLabel(raw), color: raw.color || C.link,
          anchorId: String(raw.anchorId || raw.anchor || raw.target || ""), action: String(raw.action || "move"),
          ticketId: raw.ticketId || null, seenAt: timeOf(raw.at, now),
        };
      }
    }
    if (type === "surface.draft" && raw.liveDraft && typeof raw.liveDraft === "object") {
      var ld = raw.liveDraft;
      var ltid = String(ld.ticketId || "draft");
      drafts = Object.assign({}, state.drafts);
      drafts[ltid] = { ticketId: ltid, fields: Object.assign({}, ld.fields || {}), updatedAt: ld.updatedAt || new Date().toISOString() };
    }
    if (type === "ticket.draft.field" || raw.field) {
      var tid = String(raw.ticketId || raw.id || "draft");
      var prev = state.drafts[tid] || { fields: {} };
      var fields = Object.assign({}, prev.fields);
      if (raw.fields && typeof raw.fields === "object") Object.keys(raw.fields).forEach(function (k) { fields[k] = String(raw.fields[k] == null ? "" : raw.fields[k]); });
      if (raw.field) fields[raw.field] = String(raw.value == null ? "" : raw.value);
      drafts = Object.assign({}, state.drafts);
      drafts[tid] = Object.assign({}, prev, { ticketId: tid, nodeId: raw.nodeId || prev.nodeId, fields: fields, updatedAt: raw.at || new Date().toISOString() });
    }
    if (Array.isArray(raw.tickets)) tickets = raw.tickets;
    else if (raw.tickets && typeof raw.tickets === "object" && raw.tickets.columns) {
      next.ticketsSnapshot = raw.tickets;
      tickets = flattenTicketSnapshot(raw.tickets);
    }
    if (Array.isArray(raw.parts)) parts = raw.parts;
    if (raw.preview && typeof raw.preview === "object") next.preview = raw.preview;
    if (raw.previews && typeof raw.previews === "object") next.previews = raw.previews;
    if (raw.blueprint && typeof raw.blueprint === "object") next.blueprint = raw.blueprint;
    if (Array.isArray(raw.questions)) next.questions = raw.questions;
    if (type === "coordinator.presence") {
      next.coordinatorOnline = !!(raw.coordinatorOnline || raw.coordinatorWatching);
    }
    if (
      type !== "agent.cursor" &&
      type !== "ticket.draft.field" &&
      type !== "surface.changed" &&
      type !== "surface.cursor" &&
      type !== "surface.draft" &&
      type !== "coordinator.presence"
    ) {
      var summary = raw.summary || raw.text || raw.line || raw.topic || type || "系统事件";
      var actor = raw.actor || raw.roleName || (type === "ticket.intervene" ? "用户" : "系统");
      events = [{
        id: raw.id || String(now) + "-" + String(events.length),
        event: type || raw.kind || "system",
        kind: raw.kind || type,
        actor: actor,
        summary: summary,
        at: raw.at || raw.recordedAt || new Date().toISOString(),
      }].concat(state.events).slice(0, 100);
    }
    next.cursors = cursors;
    next.drafts = drafts;
    next.events = events;
    next.tickets = tickets;
    next.parts = parts;
    set(next);
  }
  return { get: function () { return state; }, set: set, subscribe: subscribe, ingest: ingest };
})();

function flash(text) {
  store.set({ toast: { id: Date.now(), text: String(text) } });
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { store.set({ toast: null }); }, 2400);
}

/** Resolve a panel spec from the live catalog, the built-in fallbacks, or the settings panel. */
function panelSpec(id) {
  if (!id) return null;
  if (id === SETTINGS_PANEL.id) return SETTINGS_PANEL;
  var hit = null;
  var cat = store.get().catalog || [];
  for (var i = 0; i < cat.length; i += 1) if (cat[i] && cat[i].id === id) hit = cat[i];
  if (!hit) for (var j = 0; j < FALLBACK_PANELS.length; j += 1) if (FALLBACK_PANELS[j].id === id) hit = FALLBACK_PANELS[j];
  if (!hit) return null;
  return {
    id: id,
    title: hit.title || id,
    group: hit.group || "core",
    icon: hit.icon || "▦",
    desc: hit.desc || hit.whenToShow || "",
    size: PANEL_SIZE[id] || hit.size || { w: 430, h: 430 },
  };
}
/** Core tiles in the drawer: registered core panels first, then the built-in fallbacks. */
function drawerPanels() {
  var cat = (store.get().catalog || []).filter(function (p) { return p && p.id && p.group !== "hidden"; });
  var core = cat.filter(function (p) { return (p.group || "core") === "core"; });
  var ext = cat.filter(function (p) { return (p.group || "core") !== "core"; });
  if (!core.length) return { core: FALLBACK_PANELS, ext: [] };
  return { core: core, ext: ext };
}
