/* Hot-swap driver + stable slot hosts: 0-close, 0-flash, 0-lost-keystroke in-place bundle replacement. */
var lastUserActivityAt = Date.now();
var lastActivityWriteAt = 0;
var runtimeListeners = [];
var listenersAttached = false;
var runtimeDisposed = false;
var hotSwapState = { busy: false, attempted: {}, failures: {}, lastError: "", lastSwappedAt: 0, loadedHash: "" };

/* ---- passive user-activity clock (throttled: never more than one write per 500ms) ---- */
function markUserActivity() {
  var now = Date.now();
  lastUserActivityAt = now;
  if (now - lastActivityWriteAt < 500) return;
  lastActivityWriteAt = now;
  var w = liveWindow();
  if (w) w[USER_ACTIVITY_KEY] = now;
  /* A silent restart waits for a quiet window; a local keystroke during the countdown pushes it out. */
  reportReloadActivity();
}

/* ---- runtime lifetime: listeners live as long as this bundle instance, not as long as React ---- */
function onRuntimeVisibility() {
  if (typeof document !== "undefined" && document.visibilityState === "visible") {
    connectEvents();
    loadState();
  }
}
function onRuntimeKeyDown(e) {
  markUserActivity();
  if (!e || e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
  if (typeof document !== "undefined" && document && typeof document.querySelector === "function") {
    if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
  }
  var cur = store.get();
  var closed = false;
  if (cur.cursorPop) { closeCursorPop(); closed = true; }
  else if (cur.roleChatTarget) { if (typeof closeRoleChat === "function") closeRoleChat(); else store.set({ roleChatTarget: null }); closed = true; }
  else if (cur.miniTicket) { closeMiniTicket(); closed = true; }
  else if (cur.drawerOpen) { store.set({ drawerOpen: false }); closed = true; }
  if (closed && typeof e.preventDefault === "function") e.preventDefault();
}
function onRuntimeResize() {
  syncViewport();
}
function attachRuntimeListeners() {
  if (listenersAttached) return;
  listenersAttached = true;
  var add = function (target, name, fn, opts) {
    if (!target || typeof target.addEventListener !== "function") return;
    try { target.addEventListener(name, fn, opts); runtimeListeners.push([target, name, fn, opts]); } catch (e) {}
  };
  add(typeof document !== "undefined" ? document : null, "visibilitychange", onRuntimeVisibility);
  add(typeof document !== "undefined" ? document : null, "pointerdown", markUserActivity, { passive: true });
  add(typeof window !== "undefined" ? window : null, "resize", onRuntimeResize);
  add(typeof window !== "undefined" ? window : null, "keydown", onRuntimeKeyDown);
  add(typeof window !== "undefined" ? window : null, "wheel", markUserActivity, { passive: true });
}
function detachRuntimeListeners() {
  listenersAttached = false;
  var list = runtimeListeners;
  runtimeListeners = [];
  for (var i = 0; i < list.length; i += 1) {
    var target = list[i][0];
    try {
      if (target && typeof target.removeEventListener === "function") target.removeEventListener(list[i][1], list[i][2], list[i][3]);
    } catch (e) {}
  }
}

/* ---- the window-visible identity of this bundle instance ---- */
function runtimeRecord() {
  return {
    hash: typeof CLIENT_BUNDLE_HASH === "string" ? CLIENT_BUNDLE_HASH : "",
    loadedHash: loadedHashNow(),
    store: store,
    getState: function () { return store.get(); },
    getHostContext: function () { return hostCtx; },
    hostCtx: hostCtx,
    Overlay: Overlay,
    SettingsSection: SettingsSection,
    loadState: loadState,
    loadParts: loadParts,
    connectEvents: connectEvents,
    disconnectEvents: disconnectEvents,
    disposeRuntime: disposeRuntime,
    hydrateFromHotSwap: hydrateFromHotSwap,
    lastUserActivityAt: function () { return readUserActivityAt(); },
    installedAt: Date.now(),
  };
}
/** First evaluation becomes live; a later evaluation parks itself as pending until promoted. */
function installRuntimeRecord() {
  var w = liveWindow();
  var rec = runtimeRecord();
  if (!w) return rec;
  if (!w[LIVE_RUNTIME_KEY]) {
    w[LIVE_RUNTIME_KEY] = rec;
    return rec;
  }
  w[PENDING_RUNTIME_KEY] = rec;
  return rec;
}

/* ---- stale detection: only a real, different, not-yet-successful hash triggers a swap ---- */
function needsHotSwap(hash) {
  var target = typeof hash === "string" ? hash.trim() : "";
  if (!target) return false;
  /* Compare against the hash of the file we last loaded (server-authoritative), so a hand-edited
     bundle whose embedded constant is older than its content cannot loop forever. */
  if (target === loadedHashNow()) return false;
  if (target === (typeof CLIENT_BUNDLE_HASH === "string" ? CLIENT_BUNDLE_HASH : "")) return false;
  if (hotSwapState.busy) return false;
  if (hotSwapState.attempted[target]) return false;
  return true;
}

/** Evaluate a freshly fetched bundle in the page's global scope, capturing its registration. */
function evaluateBundleSource(text, requireFn) {
  var w = liveWindow();
  var loader = w && w.__ModuleLoader__ ? w.__ModuleLoader__ : null;
  if (!loader || typeof loader.load !== "function") throw new Error("__ModuleLoader__.load 不可用");
  var original = loader.load;
  var captured = null;
  loader.load = function (reg) {
    if (reg && typeof reg.factory === "function") captured = reg;
    return undefined;
  };
  try {
    var run = eval;
    run(String(text));
  } finally {
    loader.load = original;
  }
  if (!captured) throw new Error("新界面包未通过 __ModuleLoader__.load 注册");
  return captured.factory(requireFn);
}

/** Load via same-origin <script src> when Electron CSP blocks eval(). */
function evaluateBundleViaScript(srcUrl, requireFn) {
  var w = liveWindow();
  var loader = w && w.__ModuleLoader__ ? w.__ModuleLoader__ : null;
  if (!loader || typeof loader.load !== "function") return Promise.reject(new Error("__ModuleLoader__.load 不可用"));
  if (typeof document === "undefined" || !document || !document.head || typeof document.createElement !== "function") {
    return Promise.reject(new Error("document.head 不可用"));
  }
  if (!w || (!w.HTMLScriptElement && !w.__DSH_ALLOW_SCRIPT_HOTSWAP__)) {
    return Promise.reject(new Error("script 标签热加载不可用"));
  }
  return new Promise(function (resolve, reject) {
    var original = loader.load;
    var captured = null;
    var tag = document.createElement("script");
    function cleanup() {
      loader.load = original;
      try { if (tag && tag.parentNode) tag.parentNode.removeChild(tag); } catch (e) {}
    }
    loader.load = function (reg) {
      if (reg && reg.id === "dsh-workbench-v2" && typeof reg.factory === "function") {
        captured = reg;
        return undefined;
      }
      return original.apply(this, arguments);
    };
    tag.async = true;
    tag.onload = function () {
      cleanup();
      if (!captured) { reject(new Error("新界面包未通过 __ModuleLoader__.load 注册")); return; }
      try { resolve(captured.factory(requireFn)); } catch (err) { reject(err); }
    };
    tag.onerror = function () {
      cleanup();
      reject(new Error("脚本热加载失败"));
    };
    tag.src = srcUrl;
    document.head.appendChild(tag);
  });
}

function promoteSwappedModule(mod, targetHash) {
  var prev = currentRuntime();
  var snapshot = prev && prev.store ? prev.store.get() : store.get();
  var prevCtx = prev && typeof prev.getHostContext === "function" ? prev.getHostContext() : prev ? prev.hostCtx : null;
  var w = liveWindow();
  var next = w && w[PENDING_RUNTIME_KEY] ? w[PENDING_RUNTIME_KEY] : null;
  if (!next) {
    var internals = mod && mod.__internals ? mod.__internals : null;
    next = internals && typeof internals.installRuntimeRecord === "function" ? internals.installRuntimeRecord() : null;
  }
  if (!next) throw new Error("新界面包未暴露运行态");
  if (prev && typeof prev.disposeRuntime === "function") {
    try { prev.disposeRuntime(); } catch (e) {}
  }
  /* Promote before hydrating: hydration touches the store and must already be the visible one. */
  if (w) {
    w[LIVE_RUNTIME_KEY] = next;
    w[PENDING_RUNTIME_KEY] = null;
  }
  /* Stamp the server hash BEFORE hydration: its loadState() re-checks /state, and a stale stamp
     would make the page consider itself outdated in the same tick and swap again. */
  setLoadedHash(targetHash);
  next.hydrateFromHotSwap(snapshot, prevCtx);
  notifyLive();
  hotSwapState.lastSwappedAt = Date.now();
  return next;
}

/** Swap the live runtime: dispose the old instance, hydrate the new one from its snapshot, promote it. */
function swapBundle(text, targetHash) {
  return promoteSwappedModule(evaluateBundleSource(text, require), targetHash);
}

/** Ask the backend for the newest bundle and swap it in; never throws into an SSE handler. */
function requestHotSwap(hash) {
  if (!needsHotSwap(hash)) return Promise.resolve(false);
  var target = String(hash).trim();
  var loadedTargetHash = target;
  hotSwapState.busy = true;
  hotSwapState.attempted[target] = true;
  if (typeof fetch !== "function") {
    hotSwapState.busy = false;
    return Promise.resolve(false);
  }
  return fetch(URLS.clientBundle + "?v=" + encodeURIComponent(target), { cache: "no-store", headers: { "x-workbench-client": "1" } })
    .then(function (res) {
      if (!res || !res.ok) throw new Error("HTTP " + (res ? res.status : "?"));
      /* The server's canonical hash wins over the constant baked into the file: a hand-edited
         bundle keeps an older constant, and trusting it would re-trigger the same swap forever. */
      var headerHash = "";
      try {
        headerHash = res.headers && typeof res.headers.get === "function"
          ? String(res.headers.get("x-workbench-client-hash") || "").trim()
          : "";
      } catch (e) { headerHash = ""; }
      loadedTargetHash = headerHash || target;
      return res.text();
    })
    .then(function (text) {
      var body = String(text || "");
      try {
        swapBundle(body, loadedTargetHash);
        return true;
      } catch (evalErr) {
        var sep = URLS.clientBundle.indexOf("?") >= 0 ? "&" : "?";
        var scriptUrl = URLS.clientBundle + sep + "v=" + encodeURIComponent(loadedTargetHash) + "&ts=" + Date.now();
        return evaluateBundleViaScript(scriptUrl, require).then(function (mod) {
          promoteSwappedModule(mod, loadedTargetHash);
          return true;
        });
      }
    })
    .then(function () {
      hotSwapState.failures[target] = 0;
      hotSwapState.busy = false;
      return true;
    })
    .catch(function (err) {
      hotSwapState.busy = false;
      hotSwapState.lastError = String((err && err.message) || err);
      var tries = (hotSwapState.failures[target] || 0) + 1;
      hotSwapState.failures[target] = tries;
      /* Allow a later event to retry a transient failure, but never spin on a broken bundle. */
      if (tries < 2) delete hotSwapState.attempted[target];
      try { currentStore().set({ notice: "界面热更新失败，继续使用当前版本：" + hotSwapState.lastError }); } catch (e) {}
      return false;
    });
}

/** One SSE/state hint can carry the hash as either clientBundleHash or hash. */
function maybeHotSwapFromPayload(payload) {
  if (!payload || typeof payload !== "object") return;
  var hash = payload.clientBundleHash || payload.hash || "";
  if (needsHotSwap(hash)) void requestHotSwap(hash);
}
function maybeHotSwapFromState(stateHash) {
  if (needsHotSwap(stateHash)) void requestHotSwap(stateHash);
}

/* ---- stable slot hosts: registered once, render the live runtime's view without adding a level ---- */
function OverlayHost() {
  return currentComponent("Overlay", Overlay)();
}

function SettingsHost() {
  return currentComponent("SettingsSection", SettingsSection)();
}
