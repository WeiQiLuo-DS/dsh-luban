/* Panel registry + observable store + SSE merge. */
var FALLBACK_PANELS = [
  { id: "prototype-preview", title: "原型沙盘", group: "core", icon: "🏔", desc: "定稿原型与产物预览" },
  { id: "blueprint", title: "蓝图与草稿本", group: "core", icon: "📐", desc: "定稿蓝图 / 讨论草稿" },
  { id: "task-board", title: "任务看板", group: "core", icon: "📋", desc: "工单四列与实时干预" },
  { id: "activity-stream", title: "实时事件流", group: "core", icon: "⚡", desc: "后台动作透明播报" },
];
var SETTINGS_PANEL = { id: "workbench.settings", title: "设置与零件", group: "core", icon: "⚙", desc: "逐零件开关 / 绑定工程 / 角色模型", size: { w: 430, h: 520 } };
var PANEL_SIZE = {
  "prototype-preview": { w: 420, h: 400 },
  blueprint: { w: 400, h: 430 },
  "task-board": { w: 420, h: 460 },
  "activity-stream": { w: 380, h: 380 },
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
/**
 * Stable per-agent badge numbers for the two-line nameplate. The backend tracker assigns one too,
 * but SSE cursor payloads carry no number, so the client keeps its own monotonic registry.
 */
var cursorBadgeSeq = 0;
var cursorBadgeByAgent = {};
function cursorBadgeNo(agentId, explicit) {
  var given = String(explicit || "").trim();
  if (/^#\d+$/.test(given)) return given;
  if (cursorBadgeByAgent[agentId]) return cursorBadgeByAgent[agentId];
  cursorBadgeSeq += 1;
  cursorBadgeByAgent[agentId] = "#" + (cursorBadgeSeq < 10 ? "0" + cursorBadgeSeq : String(cursorBadgeSeq));
  return cursorBadgeByAgent[agentId];
}
/** Normalize one wire cursor record into the client store shape (role theme + human phase carried over). */
function normalizeCursor(agentId, raw, now) {
  if (!raw || typeof raw !== "object") return null;
  var rec = {
    agentId: agentId,
    roleName: roleLabel(raw),
    color: raw.color || roleThemeColor(raw.roleId, roleLabel(raw)) || C.link,
    anchorId: String(raw.anchorId || raw.anchor || raw.target || ""),
    action: String(raw.action || "move"),
    phase: String(raw.phase || ""),
    intent: String(raw.intent || ""),
    badgeNo: cursorBadgeNo(agentId, raw.badgeNo),
    roleId: String(raw.roleId || ""),
    ticketId: raw.ticketId || null,
    nodeId: raw.nodeId || null,
    seenAt: timeOf(raw.at, now),
  };
  if (typeof raw.selector === "string" && raw.selector.trim()) rec.selector = raw.selector.trim();
  if (typeof raw.x === "number" && isFinite(raw.x)) rec.x = raw.x;
  if (typeof raw.y === "number" && isFinite(raw.y)) rec.y = raw.y;
  if (raw.click === true) rec.click = true;
  return rec;
}

function pruneCursors(cursors, now) {
  var kept = {};
  Object.keys(cursors || {}).forEach(function (id) {
    if (now - (cursors[id].seenAt || 0) <= CURSOR_TTL_MS) kept[id] = cursors[id];
  });
  return kept;
}

var store = (function () {
  var state = {
    drawerOpen: false,
    capsulePos: loadCapsulePos(),
    capsuleDragging: false,
    panels: {},
    activeDockId: null,
    dockCollapsed: false,
    dockSplit: false,
    dockWidth: 0,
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
    availableModelGroups: [],
    maxConcurrentWorkers: 2,
    busyId: null,
    notice: "",
    pressure: null,
    drafts: {},
    cursors: {},
    cursorPop: null,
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
    offpeak: null,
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
    remoteCommander: null,
    mobileCompanion: null,
    remoteDiscovery: null,
    remoteLoading: false,
    remoteBusy: "",
    remoteDevOpen: false,
    remoteCardOpen: false,
    remoteWebhookDraft: undefined,
    remoteLanPortDraft: undefined,
    remoteRevealedToken: "",
    coordinatorSessionId: "",
    /* host-reloader: armed/counting/restarting status for the capsule side-strip. */
    reloadStatus: null,
    reloadClock: 0,
    fleetView: "graph",
    fleetRehearsing: false,
    roleChatTarget: null,
    sessionActivity: {},
  };
  var subs = [];
  function set(patch) {
    state = Object.assign({}, state, patch);
    subs.slice().forEach(function (fn) { try { fn(state); } catch (e) {} });
    if (patch && Object.prototype.hasOwnProperty.call(patch, "cursors")) armCursorExpiry();
    /* The stable slot hosts live outside this closure: wake them too, or a hot-swapped bundle
       would update the store while the mounted hosts keep rendering the previous generation. */
    notifyLive();
  }
  function subscribe(fn) {
    subs.push(fn);
    return function () { subs = subs.filter(function (x) { return x !== fn; }); };
  }
  function ingest(raw) {
    if (!raw || typeof raw !== "object") return;
    var now = Date.now();
    var type = String(raw.event || raw.type || "");
    var cursors = pruneCursors(state.cursors, now);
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
        var rec = normalizeCursor(k, raw.cursors[k], now);
        if (!rec) return;
        cursors = Object.assign({}, cursors);
        cursors[k] = rec;
      });
    }
    if (type === "agent.cursor" || raw.anchorId || raw.anchor) {
      var aid = String(raw.agentId || raw.agent || raw.roleName || "agent");
      cursors = Object.assign({}, cursors);
      if (raw.cleared === true) {
        delete cursors[aid];
      } else {
        var rec = normalizeCursor(aid, raw, now);
        if (rec) cursors[aid] = rec;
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
    if (type === "session.activity" && typeof applySessionActivityEvent === "function") next.sessionActivity = applySessionActivityEvent(state, raw);
    if (type !== "agent.cursor" && type !== "ticket.draft.field" && type !== "surface.changed" &&
        type !== "surface.cursor" && type !== "surface.draft" && type !== "coordinator.presence" && type !== "session.activity") {
      var summary = raw.summary || raw.message || raw.text || raw.line || raw.topic || type || "系统事件";
      var actor = raw.actor || raw.roleName || (type === "ticket.intervene" ? "用户" : "系统");
      var d = raw.data && typeof raw.data === "object" ? Object.assign({}, raw.data) : {};
      if (raw.ticketId && !d.ticketId) d.ticketId = raw.ticketId;
      if ((raw.fromRole || raw.roleId) && !d.roleId) d.roleId = raw.fromRole || raw.roleId;
      if (raw.needDecision === true) d.needDecision = true;
      if (Array.isArray(raw.options) && !d.options) d.options = raw.options;
      if (raw.questionId && !d.questionId) d.questionId = raw.questionId;
      events = [{
        id: raw.id || String(now) + "-" + String(events.length),
        event: type || raw.kind || "system", kind: raw.kind || (type === "agent.sync" ? "sync" : type),
        topic: raw.topic || "", to: raw.to || "", actor: actor, summary: summary, data: d,
        at: raw.at || raw.recordedAt || new Date().toISOString(),
      }].concat(state.events).slice(0, 100);
    }
    next.cursors = cursors;
    next.drafts = drafts;
    next.events = events;
    next.tickets = tickets;
    next.parts = parts;
    if (typeof recordBeamPulse === "function") recordBeamPulse(raw);
    set(next);
  }
  return { get: function () { return state; }, set: set, subscribe: subscribe, ingest: ingest };
})();

/*
 * Zero-idle-cost TTL sweep: exactly one timer, armed only while live cursors exist.
 * It fires at the earliest expiry so an agent that stops posting still fades out
 * (arrow, halo, ripple, badge and the capsule presence dot) without any further events.
 */
var cursorExpiryTimer = null;
function disarmCursorExpiry() {
  if (cursorExpiryTimer === null) return;
  try { clearTimeout(cursorExpiryTimer); } catch (e) {}
  cursorExpiryTimer = null;
}
function armCursorExpiry() {
  disarmCursorExpiry();
  var cursors = store.get().cursors || {};
  var ids = Object.keys(cursors);
  if (!ids.length) return;
  var now = Date.now();
  var earliest = 0;
  for (var i = 0; i < ids.length; i += 1) {
    var left = CURSOR_TTL_MS - (now - (cursors[ids[i]].seenAt || 0));
    if (i === 0 || left < earliest) earliest = left;
  }
  cursorExpiryTimer = setTimeout(expireCursors, earliest > 0 ? earliest + 8 : 0);
}
function expireCursors() {
  cursorExpiryTimer = null;
  var state = store.get();
  var kept = pruneCursors(state.cursors, Date.now());
  var patch = { cursors: kept };
  var pop = state.cursorPop;
  if (pop && !kept[pop.agentId]) patch.cursorPop = null;
  store.set(patch);
}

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
    entryUrl: hit.entryUrl || (hit.view && hit.view.url) || "",
    view: hit.view || null,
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
