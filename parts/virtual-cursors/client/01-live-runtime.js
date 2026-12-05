/* Live-runtime registry: one stable window-level identity that the mounted hosts re-read on every render. */
var LIVE_RUNTIME_KEY = "__DSH_WB_LIVE_RUNTIME__";
var PENDING_RUNTIME_KEY = "__DSH_WB_PENDING_RUNTIME__";
var LIVE_SUBS_KEY = "__DSH_WB_LIVE_SUBS__";
var USER_ACTIVITY_KEY = "__DSH_WB_LAST_USER_ACTIVITY_AT__";

function liveWindow() {
  return typeof window !== "undefined" && window ? window : null;
}

/** The runtime installed by the newest evaluated bundle; older bundles keep rendering through it. */
function currentRuntime() {
  var w = liveWindow();
  return w && w[LIVE_RUNTIME_KEY] ? w[LIVE_RUNTIME_KEY] : null;
}

/** The store that owns the visible UI: always the live runtime's, never a stale module closure. */
function currentStore() {
  var rt = currentRuntime();
  return rt && rt.store ? rt.store : store;
}

/** Resolve a component from the live runtime so a hot-swapped bundle draws the new UI. */
function currentComponent(name, fallback) {
  var rt = currentRuntime();
  var comp = rt ? rt[name] : null;
  return typeof comp === "function" ? comp : fallback;
}

function liveSubs() {
  var w = liveWindow();
  if (!w) return null;
  if (!Array.isArray(w[LIVE_SUBS_KEY])) w[LIVE_SUBS_KEY] = [];
  return w[LIVE_SUBS_KEY];
}

/** Subscribe a stable host to every store change, whichever bundle instance owns the store. */
function attachLiveSub(fn) {
  var subs = liveSubs();
  if (!subs || typeof fn !== "function") return function () {};
  subs.push(fn);
  return function () {
    var idx = subs.indexOf(fn);
    if (idx >= 0) subs.splice(idx, 1);
  };
}

/** Called by every store.set(): wakes the mounted hosts without leaking module-level closures. */
function notifyLive() {
  var subs = liveSubs();
  if (!subs || !subs.length) return;
  var copy = subs.slice();
  for (var i = 0; i < copy.length; i += 1) {
    try { copy[i](); } catch (e) {}
  }
}

/** Passive, throttled user-activity clock shared across bundle instances (double-idle gate input). */
function touchUserActivity() {
  var now = Date.now();
  lastUserActivityAt = now;
  var w = liveWindow();
  if (w) w[USER_ACTIVITY_KEY] = now;
}
function readUserActivityAt() {
  if (typeof lastUserActivityAt === "number" && lastUserActivityAt > 0) return lastUserActivityAt;
  var w = liveWindow();
  return w && typeof w[USER_ACTIVITY_KEY] === "number" ? w[USER_ACTIVITY_KEY] : 0;
}
