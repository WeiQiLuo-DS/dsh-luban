/* Host bridge: state/parts/config/bind/toggle/tool/surface + live SSE stream & session context. */
var SSE_EVENT_NAMES = [
  "agent.cursor", "ticket.draft.field", "surface.changed", "surface.cursor", "surface.draft",
  "agent.sync", "plan.drafted", "blueprint.updated", "preview.updated", "preview.approved",
  "ticket.dispatched", "ticket.released", "ticket.submitted", "ticket.reworked", "ticket.intervene",
  "question.opened", "question.resolved", "worktree.merged", "worktree.conflict", "qa.reviewed",
  "session.bound", "session.spawned", "session.failed",
];
var STATE_REFRESH_EVENTS = {};
[
  "ticket.draft.field", "plan.drafted", "blueprint.updated", "preview.updated", "preview.approved",
  "ticket.dispatched", "ticket.released", "ticket.submitted", "ticket.reworked", "ticket.intervene",
  "question.opened", "question.resolved", "worktree.merged", "worktree.conflict", "qa.reviewed",
  "agent.sync", "session.bound", "session.spawned",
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
  return fetch(url, opts).then(function (r) {
    return r.json().then(function (data) {
      if (!r.ok) throw new Error((data && data.error) || ("HTTP " + r.status));
      return data;
    });
  });
}
function postJson(url, body) {
  return fetchJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
function postSurface(body) {
  if (typeof fetch !== "function") return Promise.resolve({ ok: false });
  var ctx = activeContext();
  var payload = Object.assign({}, body || {});
  if (ctx.sessionId && !payload.sessionId) payload.sessionId = ctx.sessionId;
  if (ctx.workspaceDir && !payload.workspaceDir) payload.workspaceDir = ctx.workspaceDir;
  return postJson(withContextQuery(URLS.surface), payload);
}
function subscribeSessions(ctx) {
  if (!ctx || typeof ctx.get !== "function") return;
  var s = null;
  try { s = ctx.get("sessions"); } catch (e) { return; }
  if (!s) return;
  var next = function (v) {
    if (v && typeof v === "object") {
      var patch = {};
      if (v.contextPressure !== undefined) patch.pressure = v.contextPressure;
      var sid = v.activeSessionId || v.currentSessionId || v.sessionId;
      if (typeof sid === "string" && sid.trim()) patch.sessionId = sid.trim();
      if (Object.keys(patch).length) store.set(patch);
      return;
    }
    store.set({ pressure: v });
  };
  if (s.contextPressure !== undefined) store.set({ pressure: s.contextPressure });
  var hostSid = s.activeSessionId || s.currentSessionId || s.sessionId;
  if (typeof hostSid === "string" && hostSid.trim()) store.set({ sessionId: hostSid.trim() });
  try {
    if (typeof s.subscribe === "function") s.subscribe(next);
    else if (typeof s.on === "function") s.on("contextPressure", next);
  } catch (e) {}
}

function hydrateTimeline(tail) {
  if (!Array.isArray(tail)) return [];
  return tail.slice().reverse().map(function (ev, idx) {
    return {
      id: ev.id || ("tl-" + String(ev.seq || idx)),
      event: ev.kind || "system",
      kind: ev.kind || "system",
      topic: ev.topic || "",
      actor: ev.actor || "系统",
      summary: ev.summary || ev.topic || ev.kind || "系统事件",
      at: ev.recordedAt || ev.validFrom || new Date().toISOString(),
    };
  });
}

/** GET /state — hydrate catalog, parts, real disk tickets/blueprint/previews, timelineTail, and surface. */
function loadState() {
  if (typeof fetch !== "function") { store.set({ catalogLoaded: true }); return; }
  fetchJson(withContextQuery(URLS.state)).then(function (b) {
    if (!b || typeof b !== "object") { store.set({ catalogLoaded: true }); return; }
    var cur = store.get();
    var patch = { catalogLoaded: true };
    if (Array.isArray(b.panels) && b.panels.length) patch.catalog = b.panels;
    if (Array.isArray(b.parts)) { patch.parts = b.parts; patch.partsLoaded = true; }
    if (typeof b.workspaceDir === "string" && b.workspaceDir) patch.workspaceDir = b.workspaceDir;
    if (b.tickets && typeof b.tickets === "object" && b.tickets.columns) {
      patch.ticketsSnapshot = b.tickets;
      patch.tickets = flattenTicketSnapshot(b.tickets);
    } else if (Array.isArray(b.tickets)) {
      patch.tickets = b.tickets;
    }
    if (b.blueprint && typeof b.blueprint === "object") {
      patch.blueprint = {
        version: b.blueprint.version || 1,
        updatedAt: b.blueprint.updatedAt || "",
        nodes: Array.isArray(b.blueprint.nodes) ? b.blueprint.nodes : [],
        scratchpad: Array.isArray(b.blueprint.scratchpad) ? b.blueprint.scratchpad : [],
      };
    }
    if (b.previews && typeof b.previews === "object") {
      patch.previews = {
        currentVersionId: b.previews.currentVersionId || null,
        approvedVersionId: b.previews.approvedVersionId || null,
        versions: Array.isArray(b.previews.versions) ? b.previews.versions : [],
      };
      var newest = patch.previews.currentVersionId;
      var prevNewest = cur.previews ? cur.previews.currentVersionId : null;
      var lastId = patch.previews.versions.length ? patch.previews.versions[patch.previews.versions.length - 1].versionId : null;
      if (!cur.selectedPreviewId) patch.selectedPreviewId = newest || patch.previews.approvedVersionId || lastId;
      else if (newest && newest !== prevNewest) patch.selectedPreviewId = newest;
    }
    if (Array.isArray(b.timelineTail)) patch.events = hydrateTimeline(b.timelineTail);
    if (Array.isArray(b.questions)) patch.questions = b.questions;
    store.set(patch);
    if (b.surface && typeof b.surface === "object") applySurface(b.surface);
  }).catch(function () { store.set({ catalogLoaded: true }); });
}
function loadParts() {
  if (typeof fetch !== "function") { store.set({ partsLoaded: true }); return; }
  fetchJson(withContextQuery(URLS.parts)).then(function (b) {
    store.set({ parts: Array.isArray(b) ? b : b && Array.isArray(b.parts) ? b.parts : [], partsLoaded: true });
  }).catch(function () { store.set({ partsLoaded: true }); });
  fetchJson(withContextQuery(URLS.config)).then(function (c) {
    if (!c || typeof c !== "object") return;
    var patch = { workspaceDir: c.workspaceDir || store.get().workspaceDir, roleModels: c.roleModels || {} };
    if (typeof c.maxConcurrentWorkers === "number" && c.maxConcurrentWorkers >= 0) patch.maxConcurrentWorkers = c.maxConcurrentWorkers;
    store.set(patch);
  }).catch(function () {});
}
function togglePart(partId, enabled) {
  store.set({ busyId: partId, notice: "" });
  postJson(withContextQuery(URLS.toggle), { partId: partId, enabled: enabled }).then(function (res) {
    store.set({
      busyId: null,
      parts: res && Array.isArray(res.parts) ? res.parts : store.get().parts,
      notice: (enabled ? "已启用零件：" : "已停用零件并同步注销工具：") + partId,
    });
  }).catch(function (err) { store.set({ busyId: null, notice: "切换失败：" + String((err && err.message) || err) }); });
}
function bindCurrentProject() {
  var ctx = activeContext();
  var payload = {};
  if (ctx.sessionId) payload.sessionId = ctx.sessionId;
  if (ctx.workspaceDir) payload.workspaceDir = ctx.workspaceDir;
  store.set({ busyId: "__bind__", notice: "" });
  postJson(withContextQuery(URLS.bind), payload).then(function (res) {
    var denied = res && res.confined && typeof res.confined.deniedCount === "number" ? res.confined.deniedCount : 0;
    var confTip = res && res.confined && res.confined.applied ? (" · 已物理收口工具面（隐藏 " + denied + " 个无关工具）") : "";
    store.set({
      busyId: null,
      sessionId: (res && res.sessionId) || store.get().sessionId,
      workspaceDir: (res && res.workspaceDir) || store.get().workspaceDir,
      notice: res && res.ok ? ("已绑定当前工程主控会话：" + (res.sessionId || "") + confTip) : "绑定返回异常",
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
  store.set({ busyId: "__models__", notice: "" });
  postJson(withContextQuery(URLS.config), { roleModels: cur.roleModels, maxConcurrentWorkers: cur.maxConcurrentWorkers }).then(function () {
    store.set({ busyId: null, notice: "角色模型与并发数配置已保存并热生效。" });
  }).catch(function (err) { store.set({ busyId: null, notice: "保存失败：" + String((err && err.message) || err) }); });
}
function saveMaxConcurrentWorkers() {
  var raw = Number(store.get().maxConcurrentWorkers);
  var val = isNaN(raw) || raw < 0 ? 2 : Math.floor(raw);
  store.set({ busyId: "__workers__", maxConcurrentWorkers: val, notice: "" });
  postJson(withContextQuery(URLS.config), { maxConcurrentWorkers: val }).then(function () {
    store.set({ busyId: null, notice: "最大并行执行代理数已更新为：" + val + (val === 0 ? "（不限并发）" : "") });
  }).catch(function (err) { store.set({ busyId: null, notice: "保存并发数失败：" + String((err && err.message) || err) }); });
}
function refreshExternalModels() {
  store.set({ busyId: "__refresh_models__", notice: "" });
  postJson(withContextQuery(URLS.refreshModels), {}).then(function (res) {
    var counts = (res && res.counts) || {};
    var keys = Object.keys(counts);
    var summary = keys.length ? keys.map(function (k) { return k + ":" + counts[k]; }).join("，") : "无已启用外部模型";
    store.set({ busyId: null, notice: "已刷新外部模型列表（" + summary + "）" });
  }).catch(function (err) { store.set({ busyId: null, notice: "刷新外部模型失败：" + String((err && err.message) || err) }); });
}
function setRoleModelText(roleId, text) {
  var next = Object.assign({}, store.get().roleModels);
  var t = String(text || "").trim();
  if (!t) delete next[roleId];
  else next[roleId] = { model: t };
  store.set({ roleModels: next });
}
function intervene() {
  var cur = store.get();
  var text = String(cur.intervention || "").trim();
  if (!text || typeof fetch !== "function") return;
  var ticketId = cur.selectedTicketId;
  if (!ticketId) {
    var list = cur.tickets || [];
    var active = list.find(function (t) { return t && (t.column === "inProgress" || t.column === "in-progress"); }) || list[0];
    if (active && active.ticketId) ticketId = active.ticketId;
  }
  if (!ticketId) { flash("请先在看板里选中一张工单"); return; }
  var ctx = activeContext();
  var body = { name: "wb_ticket", args: { action: "intervene", ticketId: ticketId, text: text }, actor: "user", role: "coordinator" };
  if (ctx.sessionId) body.sessionId = ctx.sessionId;
  if (ctx.workspaceDir) body.workspaceDir = ctx.workspaceDir;
  postJson(withContextQuery(URLS.tool), body).then(function (res) {
    var data = res && res.data && typeof res.data === "object" ? res.data : {};
    var msg = data.delivered === false
      ? ("已写入工单文件（" + ticketId + "），当前无运行中执行代理可实时推送" + (data.reason ? "：" + data.reason : ""))
      : (data.delivered === true ? ("已实时追加并推送给执行代理：" + ticketId) : ("已写入工单追加记录：" + ticketId));
    store.set({ intervention: "", selectedTicketId: ticketId, notice: msg });
    flash(msg);
    loadState();
  }).catch(function (err) {
    var msg = "干预发送失败：" + String((err && err.message) || err);
    store.set({ notice: msg });
    flash(msg);
  });
}

var api = {
  postSurface: postSurface,
  loadState: loadState,
  loadParts: loadParts,
  refreshExternalModels: refreshExternalModels,
  saveMaxConcurrentWorkers: saveMaxConcurrentWorkers,
};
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
