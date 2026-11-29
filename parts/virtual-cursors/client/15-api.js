// REUSE-JUSTIFICATION: 与 vvn 无关；本片只封装 dsh-workbench-v2 既有 /api/workbench-v2 端点（state/parts/toggle/config/bind/tool/events），供浮窗与原生设置页共用。
/* Host bridge: state/parts/config/bind/toggle/tool + live SSE stream & session pressure subscription. */
var SSE_EVENT_NAMES = [
  "agent.cursor",
  "ticket.draft.field",
  "surface.changed",
  "surface.cursor",
  "surface.draft",
  "agent.sync",
  "ticket.intervene",
  "qa.reviewed",
  "session.rotated",
  "session.bound",
  "session.spawned",
  "session.failed",
];
var STATE_REFRESH_EVENTS = {
  "ticket.draft.field": true,
  "ticket.intervene": true,
  "qa.reviewed": true,
  "agent.sync": true,
  "session.bound": true,
  "session.spawned": true,
};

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
function subscribeSessions(ctx) {
  if (!ctx || typeof ctx.get !== "function") return;
  var s = null;
  try { s = ctx.get("sessions"); } catch (e) { return; }
  if (!s) return;
  var next = function (v) { store.set({ pressure: v }); };
  if (s.contextPressure !== undefined) next(s.contextPressure);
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
  fetchJson(URLS.state).then(function (b) {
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
      if (!cur.selectedPreviewId) {
        patch.selectedPreviewId =
          patch.previews.approvedVersionId ||
          patch.previews.currentVersionId ||
          (patch.previews.versions.length ? patch.previews.versions[patch.previews.versions.length - 1].versionId : null);
      }
    }
    if (Array.isArray(b.timelineTail)) patch.events = hydrateTimeline(b.timelineTail);
    store.set(patch);
    if (b.surface && typeof b.surface === "object") applySurface(b.surface);
  }).catch(function () { store.set({ catalogLoaded: true }); });
}
function loadParts() {
  if (typeof fetch !== "function") { store.set({ partsLoaded: true }); return; }
  fetchJson(URLS.parts).then(function (b) {
    store.set({ parts: Array.isArray(b) ? b : b && Array.isArray(b.parts) ? b.parts : [], partsLoaded: true });
  }).catch(function () { store.set({ partsLoaded: true }); });
  fetchJson(URLS.config).then(function (c) {
    if (c && typeof c === "object") store.set({ workspaceDir: c.workspaceDir || store.get().workspaceDir, roleModels: c.roleModels || {} });
  }).catch(function () {});
}
function togglePart(partId, enabled) {
  store.set({ busyId: partId, notice: "" });
  postJson(URLS.toggle, { partId: partId, enabled: enabled }).then(function (res) {
    store.set({
      busyId: null,
      parts: res && Array.isArray(res.parts) ? res.parts : store.get().parts,
      notice: (enabled ? "已启用零件：" : "已停用零件并同步注销工具：") + partId,
    });
  }).catch(function (err) { store.set({ busyId: null, notice: "切换失败：" + String((err && err.message) || err) }); });
}
function bindCurrentProject() {
  store.set({ busyId: "__bind__", notice: "" });
  postJson(URLS.bind, {}).then(function (res) {
    var denied = res && res.confined && typeof res.confined.deniedCount === "number" ? res.confined.deniedCount : 0;
    var confTip = res && res.confined && res.confined.applied
      ? (" · 已物理收口工具面（隐藏 " + denied + " 个无关工具）")
      : "";
    store.set({
      busyId: null,
      workspaceDir: (res && res.workspaceDir) || store.get().workspaceDir,
      notice: res && res.ok ? ("已绑定当前工程主控会话：" + (res.sessionId || "") + confTip) : "绑定返回异常",
    });
    if (res && res.ok) loadState();
  }).catch(function (err) { store.set({ busyId: null, notice: "绑定失败：" + String((err && err.message) || err) }); });
}
function seedExamples() {
  store.set({ busyId: "__seed__", notice: "" });
  postJson(URLS.config, { seedDropin: true }).then(function () {
    store.set({ busyId: null, notice: "已在 .workbench/parts/ 生成单文件零件样板。" });
  }).catch(function (err) { store.set({ busyId: null, notice: "生成失败：" + String((err && err.message) || err) }); });
}
function saveRoleModels() {
  store.set({ busyId: "__models__", notice: "" });
  postJson(URLS.config, { roleModels: store.get().roleModels }).then(function () {
    store.set({ busyId: null, notice: "角色模型配置已保存并热生效（留空即沿用 DSH 当前模型）。" });
  }).catch(function (err) { store.set({ busyId: null, notice: "保存失败：" + String((err && err.message) || err) }); });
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
  if (!ticketId) {
    flash("请先在看板里选中一张工单");
    return;
  }
  postJson(URLS.tool, {
    name: "wb_ticket",
    args: { action: "intervene", ticketId: ticketId, text: text },
    actor: "user",
    role: "coordinator",
  }).then(function () {
    store.set({ intervention: "", selectedTicketId: ticketId, notice: "已实时追加并推送给执行代理：" + ticketId });
    flash("已发送实时干预 → " + ticketId);
    loadState();
  }).catch(function (err) {
    var msg = "干预发送失败：" + String((err && err.message) || err);
    store.set({ notice: msg });
    flash(msg);
  });
}

var eventSource = null;
var refreshTimer = null;
function scheduleRefresh() {
  if (typeof setTimeout !== "function") return;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(function () { refreshTimer = null; loadState(); }, 250);
}
function connectEvents() {
  if (eventSource || typeof EventSource !== "function") return eventSource;
  try {
    eventSource = new EventSource(URLS.events);
    var handle = function (eventName, m) {
      try {
        var parsed = JSON.parse(m.data);
        if (eventName && parsed && typeof parsed === "object" && !parsed.event) {
          parsed = Object.assign({ event: eventName }, parsed);
        }
        store.ingest(parsed);
        var evType = eventName || (parsed && parsed.event) || "";
        if (STATE_REFRESH_EVENTS[evType]) scheduleRefresh();
      } catch (e) {}
    };
    eventSource.onmessage = function (m) { handle("", m); };
    if (typeof eventSource.addEventListener === "function") {
      SSE_EVENT_NAMES.forEach(function (name) {
        eventSource.addEventListener(name, function (m) { handle(name, m); });
      });
    }
  } catch (e) { eventSource = null; }
  return eventSource;
}
