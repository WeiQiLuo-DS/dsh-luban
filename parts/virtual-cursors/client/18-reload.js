/* host-reloader UI: status hydration, throttled activity, cancel / restart-now (ES5 only). */
function normalizeReloadStatus(raw) {
  if (!raw || typeof raw !== "object") return null;
  var phase = typeof raw.phase === "string" ? raw.phase : "";
  if (!phase) return null;
  return {
    phase: phase,
    countingUntil: typeof raw.countingUntil === "string" ? raw.countingUntil : null,
    quietWindowSec: typeof raw.quietWindowSec === "number" ? raw.quietWindowSec : 8,
    countdownSec: typeof raw.countdownSec === "number" ? raw.countdownSec : 5,
    shellDirty: raw.shellDirty === true,
    lastError: typeof raw.lastError === "string" ? raw.lastError : "",
  };
}
function reloadPhaseActive(phase) {
  return phase === "armed" || phase === "counting" || phase === "restarting";
}
var reloadTickTimer = null;
function stopReloadTicker() {
  if (reloadTickTimer !== null && typeof clearTimeout === "function") {
    try { clearTimeout(reloadTickTimer); } catch (e) {}
  }
  reloadTickTimer = null;
}
function armReloadTick() {
  if (reloadTickTimer !== null || typeof setTimeout !== "function") return;
  reloadTickTimer = setTimeout(function () {
    reloadTickTimer = null;
    var rs = store.get().reloadStatus;
    if (!rs || rs.phase !== "counting") return;
    store.set({ reloadClock: Date.now() });
    armReloadTick();
  }, 1000);
}
function syncReloadTicker(rs) {
  var counting = !!rs && rs.phase === "counting";
  if (counting) armReloadTick();
  else stopReloadTicker();
}
function applyReloadStatus(raw) {
  var rs = normalizeReloadStatus(raw);
  if (!rs) return null;
  store.set({ reloadStatus: rs, reloadClock: Date.now() });
  syncReloadTicker(rs);
  return rs;
}
function reloadHeaders() {
  return { "content-type": "application/json", "x-workbench-reload": "1", "x-workbench-client": "1" };
}
function postReload(path, body) {
  if (typeof fetch !== "function") return Promise.reject(new Error("fetch unavailable"));
  return fetchJson(path, { method: "POST", headers: reloadHeaders(), body: JSON.stringify(body || {}) });
}
var lastReloadActivityAt = 0;
function reportReloadActivity() {
  var rs = store.get().reloadStatus;
  if (!rs || !reloadPhaseActive(rs.phase)) return;
  var now = Date.now();
  if (now - lastReloadActivityAt < 700) return;
  lastReloadActivityAt = now;
  postReload(withContextQuery(URLS.reloadActivity), { at: now }).then(function (res) {
    if (res && typeof res.phase === "string") applyReloadStatus(res);
  }).catch(function () {});
}
function cancelSilentRestart() {
  postReload(withContextQuery(URLS.reloadCancel), {}).then(function (res) {
    if (res && typeof res.phase === "string") applyReloadStatus(res);
    store.set({ notice: "已取消静默重启，外壳将在下次手动重启时生效" });
  }).catch(function (err) {
    store.set({ notice: "取消静默重启失败：" + String((err && err.message) || err) });
  });
}
function restartNow() {
  postReload(withContextQuery(URLS.reload), { mode: "restart", countdownSec: 0 }).then(function (res) {
    applyReloadStatus(res);
    if (res && res.ok) store.set({ notice: "已请求立即静默重启：等当前代理空闲后执行" });
    else store.set({ notice: "无法立即重启：" + String((res && (res.error || res.detail)) || "宿主不支持") });
  }).catch(function (err) {
    store.set({ notice: "立即重启失败：" + String((err && err.message) || err) });
  });
}
