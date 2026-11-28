// REUSE-JUSTIFICATION: 与 vvn 无关；本片只封装 dsh-workbench-v2 既有 /api/workbench-v2 端点（state/parts/toggle/config/bind/intervene），供浮窗与原生设置页共用。
/* Host bridge: state/parts/config/bind/toggle/intervene + session pressure subscription. */
function fetchJson(url, opts) {
  if (typeof fetch !== "function") return Promise.reject(new Error("fetch unavailable"));
  return fetch(url, opts).then(function (r) { return r.json(); });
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

/** GET /state — registered panel catalog + parts + workspace (falls back to built-ins offline). */
function loadState() {
  if (typeof fetch !== "function") { store.set({ catalogLoaded: true }); return; }
  fetchJson(URLS.state).then(function (b) {
    if (!b || typeof b !== "object") { store.set({ catalogLoaded: true }); return; }
    var patch = { catalogLoaded: true };
    if (Array.isArray(b.panels) && b.panels.length) patch.catalog = b.panels;
    if (Array.isArray(b.parts)) patch.parts = b.parts;
    if (typeof b.workspaceDir === "string" && b.workspaceDir) patch.workspaceDir = b.workspaceDir;
    store.set(patch);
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
  postJson(URLS.bind, { workspaceDir: store.get().workspaceDir || undefined }).then(function (res) {
    store.set({ busyId: null, notice: res && res.ok ? "已绑定当前工程主控会话：" + (res.sessionId || "") : "绑定返回异常" });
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
  postJson(URLS.intervene, { ticketId: cur.selectedTicketId, text: text }).then(function () {
    store.set({ intervention: "", notice: "已发送实时干预：" + text });
  }).catch(function () { store.set({ notice: "干预发送失败（离线）" }); });
}

var eventSource = null;
function connectEvents() {
  if (eventSource || typeof EventSource !== "function") return eventSource;
  try {
    eventSource = new EventSource(URLS.events);
    var receive = function (m) { try { store.ingest(JSON.parse(m.data)); } catch (e) {} };
    eventSource.onmessage = receive;
    if (typeof eventSource.addEventListener === "function") {
      ["agent.cursor", "ticket.draft.field", "surface.changed", "surface.cursor", "surface.draft"].forEach(function (name) {
        eventSource.addEventListener(name, receive);
      });
    }
  } catch (e) { eventSource = null; }
  return eventSource;
}
