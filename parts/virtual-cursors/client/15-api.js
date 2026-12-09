/* Host bridge: state/parts/config/bind/toggle/tool/surface + live SSE stream & session context. */
var hostCtx = null;

/** Keep the host context so "↗ 回到主控" can switch the built-in session like a native action. */
function setHostContext(ctx) {
  if (ctx && typeof ctx.get === "function") hostCtx = ctx;
}
var SSE_EVENT_NAMES = [
  "agent.cursor", "surface.changed", "surface.cursor", "surface.draft",
  "agent.sync", "plan.drafted", "blueprint.updated", "preview.updated", "preview.approved",
  "ticket.dispatched", "ticket.started", "ticket.released", "ticket.submitted", "ticket.completed", "ticket.reworked", "ticket.intervene",
  "question.opened", "question.resolved", "worktree.merged", "worktree.conflict", "qa.reviewed",
  "session.bound", "session.spawned", "session.failed", "coordinator.presence", "role.updated", "dropin.changed",
  "bridge.updated", "remote.updated", "remote.notify", "mobile.updated", "session.activity", "client.reload", "reload.status", "reload.recovered", "coordinator.reincarnated", "offpeak.updated"
];
var STATE_REFRESH_EVENTS = {};
[
  "plan.drafted", "blueprint.updated", "preview.updated", "preview.approved",
  "ticket.dispatched", "ticket.started", "ticket.released", "ticket.submitted", "ticket.completed", "ticket.reworked", "ticket.intervene",
  "question.opened", "question.resolved", "worktree.merged", "worktree.conflict", "qa.reviewed",
  "agent.sync", "session.bound", "session.spawned", "role.updated", "dropin.changed", "bridge.updated", "remote.updated", "mobile.updated", "offpeak.updated"
].forEach(function (evName) { STATE_REFRESH_EVENTS[evName] = true; });

function readQueryParam(search, key) {
  if (!search) return "";
  try {
    if (typeof URLSearchParams === "function") return String(new URLSearchParams(search).get(key) || "").trim();
  } catch (e) {}
  var m = new RegExp("[?&]" + key + "=([^&#]+)").exec(search);
  return m && m[1] ? decodeURIComponent(m[1]).trim() : "";
}

function activeContext() {
  var st = store.get();
  var sid = st.sessionId || "";
  var ws = st.workspaceDir || "";
  if (typeof window !== "undefined") {
    if (!sid && typeof window.__DSH_ACTIVE_SESSION_ID__ === "string") sid = window.__DSH_ACTIVE_SESSION_ID__.trim();
    var loc = window.location;
    if (loc) {
      if (!sid) sid = readQueryParam(loc.search || "", "sessionId") || readQueryParam(loc.search || "", "session");
      if (!sid) {
        var pathHit = /\/(?:sessions?|chat)\/([^/?#]+)/i.exec(String(loc.pathname || "") + String(loc.hash || ""));
        if (pathHit && pathHit[1]) sid = decodeURIComponent(pathHit[1]).trim();
      }
      if (!ws) ws = readQueryParam(loc.search || "", "workspaceDir");
    }
  }
  return { sessionId: sid, workspaceDir: ws };
}

function withContextQuery(baseUrl) {
  var ctx = activeContext();
  var parts = [];
  if (ctx.sessionId) parts.push("sessionId=" + encodeURIComponent(ctx.sessionId));
  if (ctx.workspaceDir) parts.push("workspaceDir=" + encodeURIComponent(ctx.workspaceDir));
  if (!parts.length) return baseUrl;
  return baseUrl + (baseUrl.indexOf("?") >= 0 ? "&" : "?") + parts.join("&");
}

function fetchJson(url, opts) {
  if (typeof fetch !== "function") return Promise.reject(new Error("fetch unavailable"));
  var base = opts && typeof opts === "object" ? Object.assign({}, opts) : {};
  base.headers = Object.assign({ "x-workbench-client": "1" }, base.headers || {});
  return fetch(url, base).then(function (r) {
    return r.json().then(function (data) { if (!r.ok) throw new Error((data && data.error) || ("HTTP " + r.status)); return data; });
  });
}
function postJson(url, body) { return fetchJson(url, { method: "POST", headers: { "content-type": "application/json", "x-workbench-client": "1" }, body: JSON.stringify(body) }); }
function postSurface(body) {
  if (typeof fetch !== "function") return Promise.resolve({ ok: false });
  var ctx = activeContext();
  var payload = Object.assign({}, body || {});
  if (ctx.sessionId && !payload.sessionId) payload.sessionId = ctx.sessionId;
  if (ctx.workspaceDir && !payload.workspaceDir) payload.workspaceDir = ctx.workspaceDir;
  return postJson(withContextQuery(URLS.surface), payload);
}

var EMPTY_BP = { version: 1, updatedAt: "", title: "", overview: "", principles: [], previewVersionId: "", nodes: [], scratchpad: [] };
var EMPTY_SNAP = { columns: { backlog: [], inProgress: [], inReview: [], done: [] }, nodeProgress: {} };
var loadStateSeq = 0;

function applyHostSession(sid) {
  var nextSid = typeof sid === "string" ? sid.trim() : "";
  if (!nextSid || store.get().sessionId === nextSid) return;
  var cur = store.get();
  var hadPrev = Boolean(cur.sessionId || cur.workspaceDir || eventSource);
  loadStateSeq += 1;
  store.set({
    sessionId: nextSid, workspaceDir: "", selectedTicketId: null, roleChatTarget: null,
    miniTicket: null, selectedPreviewId: null, openDraftPopoverId: null, openNoteSectionId: null,
  });
  if (hadPrev) { connectEvents(); loadState(); loadParts(); }
}

var sessionUnsub = null;
function unsubscribeSessions() {
  if (typeof sessionUnsub === "function") { try { sessionUnsub(); } catch (e) {} }
  sessionUnsub = null;
}
function subscribeSessions(ctx) {
  unsubscribeSessions();
  var s = null;
  try { s = ctx && typeof ctx.get === "function" ? ctx.get("sessions") : null; } catch (e) { s = null; }
  if (!s) return function () {};
  var disposedSub = false;
  var next = function (v) {
    if (disposedSub || (typeof runtimeDisposed !== "undefined" && runtimeDisposed)) return;
    if (v && typeof v === "object") {
      if (v.contextPressure !== undefined) store.set({ pressure: v.contextPressure });
      applyHostSession(v.activeSessionId || v.currentSessionId || v.sessionId);
    } else store.set({ pressure: v });
  };
  if (s.contextPressure !== undefined) store.set({ pressure: s.contextPressure });
  applyHostSession(s.activeSessionId || s.currentSessionId || s.sessionId);
  var rawUnsub = null;
  try { rawUnsub = typeof s.subscribe === "function" ? s.subscribe(next) : (typeof s.on === "function" ? s.on("contextPressure", next) : null); } catch (e) {}
  sessionUnsub = function () {
    disposedSub = true;
    try {
      if (typeof rawUnsub === "function") rawUnsub();
      else if (typeof s.unsubscribe === "function") s.unsubscribe(next);
      else if (typeof s.off === "function") s.off("contextPressure", next);
      else if (typeof s.removeListener === "function") s.removeListener("contextPressure", next);
    } catch (e) {}
    rawUnsub = null;
  };
  return unsubscribeSessions;
}
function hydrateTimeline(tail) {
  if (!Array.isArray(tail)) return [];
  return tail.slice().reverse().map(function (ev, idx) {
    return {
      id: ev.id || ("tl-" + String(ev.seq || idx)), seq: ev.seq, event: ev.kind || "system",
      kind: ev.kind || "system", topic: ev.topic || "", to: ev.to || "", actor: ev.actor || "系统",
      summary: ev.summary || ev.topic || ev.kind || "系统事件", data: ev.data || null,
      at: ev.recordedAt || ev.validFrom || new Date().toISOString()
    };
  });
}

/** GET /state — hydrate catalog, parts, real disk tickets/blueprint/previews, timelineTail, and surface. */
function loadState() {
  if (typeof fetch !== "function") { store.set({ catalogLoaded: true }); return; }
  var reqSeq = ++loadStateSeq;
  fetchJson(withContextQuery(URLS.state)).then(function (b) {
    if (reqSeq !== loadStateSeq) return;
    if (!b || typeof b !== "object") { store.set({ catalogLoaded: true }); return; }
    var cur = store.get();
    var patch = { catalogLoaded: true };
    var fullSnap = Array.isArray(b.panels) && Array.isArray(b.parts);
    if (Array.isArray(b.panels)) patch.catalog = b.panels;
    if (Array.isArray(b.parts)) { patch.parts = b.parts; patch.partsLoaded = true; }
    if (Array.isArray(b.roles)) { patch.roles = b.roles; patch.rolesLoaded = true; }
    if (typeof b.workspaceDir === "string" && b.workspaceDir) {
      patch.workspaceDir = b.workspaceDir;
      if (cur.workspaceDir && b.workspaceDir !== cur.workspaceDir) {
        patch.selectedTicketId = null; patch.miniTicket = null; patch.roleChatTarget = null;
      }
    }
    if (b.tickets && typeof b.tickets === "object" && b.tickets.columns) {
      patch.ticketsSnapshot = b.tickets;
      patch.tickets = flattenTicketSnapshot(b.tickets);
    } else if (Array.isArray(b.tickets)) patch.tickets = b.tickets;
    else if (fullSnap) { patch.tickets = []; patch.ticketsSnapshot = EMPTY_SNAP; }
    if (b.blueprint && typeof b.blueprint === "object") {
      var bp = b.blueprint;
      patch.blueprint = {
        version: bp.version || 1, updatedAt: bp.updatedAt || "",
        title: typeof bp.title === "string" ? bp.title : "", overview: typeof bp.overview === "string" ? bp.overview : "",
        principles: Array.isArray(bp.principles) ? bp.principles : [], previewVersionId: typeof bp.previewVersionId === "string" ? bp.previewVersionId : "",
        nodes: Array.isArray(bp.nodes) ? bp.nodes : [], scratchpad: Array.isArray(bp.scratchpad) ? bp.scratchpad : []
      };
    } else if (fullSnap) patch.blueprint = EMPTY_BP;
    if (b.previews && typeof b.previews === "object") {
      patch.previews = {
        currentVersionId: b.previews.currentVersionId || null,
        approvedVersionId: b.previews.approvedVersionId || null,
        versions: Array.isArray(b.previews.versions) ? b.previews.versions : []
      };
      var newest = patch.previews.currentVersionId;
      var prevNewest = cur.previews ? cur.previews.currentVersionId : null;
      var lastId = patch.previews.versions.length ? patch.previews.versions[patch.previews.versions.length - 1].versionId : null;
      if (!cur.selectedPreviewId) patch.selectedPreviewId = newest || patch.previews.approvedVersionId || lastId;
      else if (newest && newest !== prevNewest) patch.selectedPreviewId = newest;
    } else if (fullSnap) { patch.previews = { currentVersionId: null, approvedVersionId: null, versions: [] }; patch.selectedPreviewId = null; }
    if (Array.isArray(b.timelineTail)) patch.events = hydrateTimeline(b.timelineTail);
    if (Array.isArray(b.questions)) patch.questions = b.questions;
    else if (fullSnap) patch.questions = [];
    if (fullSnap && cur.panels) {
      var valid = {};
      b.panels.forEach(function (p) { if (p && p.id) valid[p.id] = true; });
      valid[SETTINGS_PANEL.id] = true;
      var keptPanels = {};
      Object.keys(cur.panels).forEach(function (pid) { if (valid[pid]) keptPanels[pid] = cur.panels[pid]; });
      patch.panels = keptPanels;
    }
    if (typeof b.coordinatorOnline === "boolean") patch.coordinatorOnline = b.coordinatorOnline;
    if (typeof b.coordinatorSessionId === "string" || b.coordinatorSessionId === null) patch.coordinatorSessionId = b.coordinatorSessionId || "";
    if (b.clientBridge && typeof b.clientBridge === "object") {
      patch.clientBridge = {
        targets: Array.isArray(b.clientBridge.targets) ? b.clientBridge.targets : [],
        wakePrompt: typeof b.clientBridge.wakePrompt === "string" ? b.clientBridge.wakePrompt : ""
      };
    }
    if (b.remoteCommander && typeof b.remoteCommander === "object") patch.remoteCommander = b.remoteCommander;
    if (b.mobileCompanion && typeof b.mobileCompanion === "object") patch.mobileCompanion = b.mobileCompanion;
    else if (fullSnap) patch.mobileCompanion = null;
    if (b.offpeak && typeof b.offpeak === "object") patch.offpeak = b.offpeak;
    if (b.sessionActivity && typeof b.sessionActivity === "object") patch.sessionActivity = b.sessionActivity;
    if (b.reloadStatus && typeof b.reloadStatus === "object") {
      var reloadStatus = normalizeReloadStatus(b.reloadStatus);
      if (reloadStatus) { patch.reloadStatus = reloadStatus; patch.reloadClock = Date.now(); }
    }
    store.set(patch);
    syncReloadTicker(store.get().reloadStatus);
    if (b.surface && typeof b.surface === "object") applySurface(b.surface);
    /* Disk truth beats an optimistic local bundle: if the running page is stale, swap it in place. */
    if (typeof b.clientBundleHash === "string" && b.clientBundleHash) maybeHotSwapFromState(b.clientBundleHash);
  }).catch(function () { store.set({ catalogLoaded: true }); });
}
function loadParts() {
  if (typeof fetch !== "function") { store.set({ partsLoaded: true }); return; }
  fetchJson(withContextQuery(URLS.parts)).then(function (b) {
    store.set({ parts: Array.isArray(b) ? b : b && Array.isArray(b.parts) ? b.parts : [], partsLoaded: true });
  }).catch(function () { store.set({ partsLoaded: true }); });
  fetchJson(withContextQuery(URLS.config)).then(function (c) {
    if (!c || typeof c !== "object") return;
    var patch = { workspaceDir: c.workspaceDir || store.get().workspaceDir, roleModels: c.roleModels || {}, availableModelGroups: Array.isArray(c.availableModelGroups) ? c.availableModelGroups : [] };
    if (typeof c.maxConcurrentWorkers === "number" && c.maxConcurrentWorkers >= 0) patch.maxConcurrentWorkers = c.maxConcurrentWorkers;
    store.set(patch);
  }).catch(function () {});
}
function togglePart(partId, enabled) {
  store.set({ busyId: partId, notice: "" });
  postJson(withContextQuery(URLS.toggle), { partId: partId, enabled: enabled }).then(function (res) {
    store.set({ busyId: null, parts: res && Array.isArray(res.parts) ? res.parts : store.get().parts, notice: (enabled ? "已启用零件：" : "已停用零件并同步注销工具：") + partId });
  }).catch(function (err) { store.set({ busyId: null, notice: "切换失败：" + String((err && err.message) || err) }); });
}
function bindCurrentProject(force) {
  var ctx = activeContext();
  var payload = {};
  if (ctx.sessionId) payload.sessionId = ctx.sessionId;
  if (ctx.workspaceDir) payload.workspaceDir = ctx.workspaceDir;
  if (force === true) payload.force = true;
  store.set({ busyId: "__bind__", notice: "" });
  postJson(withContextQuery(URLS.bind), payload).then(function (res) {
    var denied = res && res.confined && typeof res.confined.deniedCount === "number" ? res.confined.deniedCount : 0;
    var confTip = res && res.confined && res.confined.applied ? (" · 已物理收口工具面（隐藏 " + denied + " 个无关工具）") : "";
    store.set({
      busyId: null, sessionId: (res && res.sessionId) || store.get().sessionId, workspaceDir: (res && res.workspaceDir) || store.get().workspaceDir,
      notice: res && res.ok ? ("已绑定当前工程主控会话：" + (res.sessionId || "") + confTip) : "绑定返回异常"
    });
    if (res && res.ok) { connectEvents(); loadState(); }
  }).catch(function (err) { store.set({ busyId: null, notice: "绑定失败：" + String((err && err.message) || err) }); });
}
function seedExamples() {
  store.set({ busyId: "__seed__", notice: "" });
  postJson(withContextQuery(URLS.config), { seedDropin: true }).then(function () {
    store.set({ busyId: null, notice: "已在 .workbench/parts/ 生成单文件零件样板。" });
  }).catch(function (err) { store.set({ busyId: null, notice: "生成失败：" + String((err && err.message) || err) }); });
}
function saveRoleModels() {
  var cur = store.get();
  var raw = Number(cur.maxConcurrentWorkers);
  var workers = isNaN(raw) || raw < 0 ? 2 : Math.floor(raw);
  store.set({ busyId: "__models__", maxConcurrentWorkers: workers, notice: "" });
  postJson(withContextQuery(URLS.config), { roleModels: cur.roleModels, maxConcurrentWorkers: workers }).then(function () {
    store.set({ busyId: null, notice: "配置已保存并热生效。" });
  }).catch(function (err) { store.set({ busyId: null, notice: "保存失败：" + String((err && err.message) || err) }); });
}
function refreshExternalModels() {
  store.set({ busyId: "__refresh_models__", notice: "" });
  postJson(withContextQuery(URLS.refreshModels), {}).then(function (res) {
    var counts = (res && res.counts) || {};
    var keys = Object.keys(counts);
    var summary = keys.length ? keys.map(function (k) { return k + ":" + counts[k]; }).join("，") : "无已启用外部模型";
    store.set({ busyId: null, notice: "已刷新外部模型列表（" + summary + "）" });
    loadParts();
  }).catch(function (err) { store.set({ busyId: null, notice: "刷新外部模型失败：" + String((err && err.message) || err) }); });
}
var api = { postSurface: postSurface, loadState: loadState, loadParts: loadParts, refreshExternalModels: refreshExternalModels };
var eventSource = null;
var eventSourceUrl = "";
var refreshTimer = null;
var sseHadError = false;
function scheduleRefresh() {
  if (typeof setTimeout !== "function") return;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(function () { refreshTimer = null; loadState(); }, 250);
}
function disconnectEvents() {
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  if (eventSource && typeof eventSource.close === "function") { try { eventSource.close(); } catch (e) {} }
  eventSource = null; eventSourceUrl = "";
}
function connectEvents() {
  if (typeof EventSource !== "function") return null;
  var url = withContextQuery(URLS.events);
  if (eventSource && eventSourceUrl === url) return eventSource;
  if (eventSource && typeof eventSource.close === "function") {
    try { eventSource.close(); } catch (e) {}
    eventSource = null;
  }
  try {
    eventSource = new EventSource(url);
    eventSourceUrl = url;
    sseHadError = false;
    var handle = function (eventName, m) {
      try {
        var parsed = JSON.parse(m.data);
        if (eventName && parsed && typeof parsed === "object" && !parsed.event) parsed = Object.assign({ event: eventName }, parsed);
        store.ingest(parsed);
        var evType = eventName || (parsed && parsed.event) || "";
        if (evType === "client.reload") maybeHotSwapFromPayload(parsed);
        if (evType === "reload.status") applyReloadStatus(parsed);
        if (evType === "coordinator.reincarnated") handleCoordinatorReincarnated(parsed);
        if (STATE_REFRESH_EVENTS[evType]) scheduleRefresh();
      } catch (e) {}
    };
    eventSource.onerror = function () { sseHadError = true; };
    eventSource.onopen = function () { if (sseHadError) { sseHadError = false; loadState(); } };
    eventSource.onmessage = function (m) { handle("", m); };
    if (typeof eventSource.addEventListener === "function") {
      SSE_EVENT_NAMES.forEach(function (name) {
        eventSource.addEventListener(name, function (m) { handle(name, m); });
      });
    }
  } catch (e) { eventSource = null; eventSourceUrl = ""; }
  return eventSource;
}
