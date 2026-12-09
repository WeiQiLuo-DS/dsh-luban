/* Cross-origin sandbox iframe postMessage cursor probe (2.3 Option B) + semicircle cursor flocking. ES5 only. */
var IFRAME_PROBE_THROTTLE_MS = 400;
var IFRAME_PROBE_TTL_MS = 1500;
var IFRAME_PROBE_PENDING_MS = 5000;
var iframeCursorCache = {};
var iframeProbeSentAt = {};
var iframeProbePending = {};
var iframeProbeSeq = 0;
var iframeMsgAttached = false;

function visiblePreviewFrames() {
  var out = [];
  if (typeof document === "undefined" || !document || typeof document.querySelectorAll !== "function") return out;
  var list = null;
  try {
    list = document.querySelectorAll('iframe.wb-preview-frame, iframe.wb-bp-inline-frame, [data-preview-frame="true"]');
  } catch (e) { list = null; }
  if (!list || !list.length) return out;
  for (var i = 0; i < list.length; i += 1) {
    var fr = list[i];
    if (!fr || !fr.contentWindow || typeof fr.contentWindow.postMessage !== "function") continue;
    if (typeof fr.getBoundingClientRect !== "function") continue;
    var rect = fr.getBoundingClientRect();
    if (!rect || !isFinite(rect.left) || !isFinite(rect.top) || !(rect.width > 0) || !(rect.height > 0)) continue;
    out.push(fr);
  }
  return out;
}

function pruneIframePending(now) {
  var keys = Object.keys(iframeProbePending);
  for (var i = 0; i < keys.length; i += 1) {
    var k = keys[i];
    if (!iframeProbePending[k] || now - iframeProbePending[k].at > IFRAME_PROBE_PENDING_MS) {
      delete iframeProbePending[k];
    }
  }
}

function onIframeCursorMsg(ev) {
  if (!ev || !ev.data || ev.data.__wbCursorRect !== 1) return;
  var d = ev.data;
  var frames = visiblePreviewFrames();
  var matchedFrame = null;
  for (var i = 0; i < frames.length; i += 1) {
    if (frames[i].contentWindow === ev.source) {
      matchedFrame = frames[i];
      break;
    }
  }
  if (!matchedFrame) return;

  var reqId = typeof d.reqId === "string" ? d.reqId : "";
  var pending = reqId && iframeProbePending[reqId] ? iframeProbePending[reqId] : null;
  if (reqId) delete iframeProbePending[reqId];
  if (pending && pending.frame !== matchedFrame) return;

  var selector = pending ? pending.selector : (typeof d.selector === "string" ? d.selector.trim() : "");
  if (!selector) return;

  var rawX = Number(d.x);
  var rawY = Number(d.y);
  var rawW = Number(d.w);
  var rawH = Number(d.h);
  if (!isFinite(rawX) || !isFinite(rawY)) return;
  if (!isFinite(rawW) || rawW < 0) rawW = 0;
  if (!isFinite(rawH) || rawH < 0) rawH = 0;

  var fr = matchedFrame.getBoundingClientRect();
  var right = typeof fr.right === "number" && isFinite(fr.right) ? fr.right : (fr.left + fr.width);
  var bottom = typeof fr.bottom === "number" && isFinite(fr.bottom) ? fr.bottom : (fr.top + fr.height);
  var minX = fr.left + 8;
  var maxX = Math.max(minX, right - 8);
  var minY = fr.top + 8;
  var maxY = Math.max(minY, bottom - 8);

  var rawLeft = fr.left + rawX;
  var rawTop = fr.top + rawY;
  var isCard = rawW >= 160 && rawH >= 44;
  var ptX = rawLeft + (isCard ? Math.max(12, rawW - 24) : Math.min(10, rawW / 2));
  var ptY = rawTop + (isCard ? Math.max(12, rawH - 10) : Math.min(10, rawH / 2));

  var cLeft = clamp(rawLeft, fr.left, right);
  var cTop = clamp(rawTop, fr.top, bottom);
  var cW = rawW > 0 ? clamp(rawW, 0, Math.max(0, right - cLeft)) : 0;
  var cH = rawH > 0 ? clamp(rawH, 0, Math.max(0, bottom - cTop)) : 0;

  iframeCursorCache[selector] = {
    at: Date.now(),
    target: {
      x: clamp(ptX, minX, maxX),
      y: clamp(ptY, minY, maxY),
      left: cLeft,
      top: cTop,
      w: cW,
      h: cH,
      node: null,
      source: "selector"
    }
  };
  if (typeof store !== "undefined" && store && typeof store.set === "function") {
    store.set({ cursorTick: Date.now() });
  }
}

function ensureIframeCursorBridge() {
  if (iframeMsgAttached || typeof window === "undefined" || !window || typeof window.addEventListener !== "function") return;
  try {
    window.addEventListener("message", onIframeCursorMsg);
    iframeMsgAttached = true;
  } catch (e) {}
}

function disposeIframeCursorBridge() {
  if (iframeMsgAttached && typeof window !== "undefined" && window && typeof window.removeEventListener === "function") {
    try { window.removeEventListener("message", onIframeCursorMsg); } catch (e) {}
  }
  iframeMsgAttached = false;
  iframeCursorCache = {};
  iframeProbeSentAt = {};
  iframeProbePending = {};
}

function resolveIframeCursorTarget(c) {
  ensureIframeCursorBridge();
  var selector = c && typeof c.selector === "string" ? c.selector.trim() : "";
  if (!selector) return null;
  var frames = visiblePreviewFrames();
  if (!frames.length) return null;
  var now = Date.now();
  var lastSent = iframeProbeSentAt[selector] || 0;
  if (now - lastSent >= IFRAME_PROBE_THROTTLE_MS) {
    iframeProbeSentAt[selector] = now;
    pruneIframePending(now);
    for (var i = 0; i < frames.length; i += 1) {
      iframeProbeSeq += 1;
      var reqId = "wbcp-" + now + "-" + iframeProbeSeq;
      iframeProbePending[reqId] = { frame: frames[i], selector: selector, at: now };
      try {
        frames[i].contentWindow.postMessage({ __wbCursorQuery: 1, reqId: reqId, selector: selector }, "*");
      } catch (e) {}
    }
  }
  var cached = iframeCursorCache[selector];
  if (cached && now - cached.at <= IFRAME_PROBE_TTL_MS) {
    return Object.assign({}, cached.target);
  }
  return null;
}

/** Fan out overlapping cursors (< 28px apart) in a semicircle while preserving original halo bounds. */
function applyCursorFlocking(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 2) return pairs;
  var n = pairs.length;
  var visited = [];
  var i, j;
  for (i = 0; i < n; i += 1) visited.push(false);
  var vp = viewport();
  var maxVx = Math.max(24, vp.w - 24);
  var maxVy = Math.max(TOP_SAFE_Y, vp.h - 24);

  for (i = 0; i < n; i += 1) {
    if (visited[i]) continue;
    var queue = [i];
    var cluster = [];
    visited[i] = true;
    while (queue.length > 0) {
      var idx = queue.shift();
      cluster.push(pairs[idx]);
      var pA = pairs[idx].p;
      for (j = 0; j < n; j += 1) {
        if (visited[j]) continue;
        var pB = pairs[j].p;
        var dx = pA.x - pB.x;
        var dy = pA.y - pB.y;
        if (Math.sqrt(dx * dx + dy * dy) < 28) {
          visited[j] = true;
          queue.push(j);
        }
      }
    }
    if (cluster.length < 2) continue;
    var sumX = 0;
    var sumY = 0;
    for (j = 0; j < cluster.length; j += 1) {
      sumX += cluster[j].p.x;
      sumY += cluster[j].p.y;
    }
    var cx = sumX / cluster.length;
    var cy = sumY / cluster.length;
    cluster.sort(function (a, b) {
      var idA = String((a.c && a.c.agentId) || "");
      var idB = String((b.c && b.c.agentId) || "");
      if (idA < idB) return -1;
      if (idA > idB) return 1;
      return 0;
    });
    var count = cluster.length;
    var radius = Math.min(22 + count * 6, 68);
    for (j = 0; j < count; j += 1) {
      var deg = count === 2 ? (j === 0 ? -55 : 55) : (-135 + (270 * j) / (count - 1));
      var rad = (deg * Math.PI) / 180;
      var nx = clamp(Math.round(cx + Math.cos(rad) * radius), 12, maxVx);
      var ny = clamp(Math.round(cy + Math.sin(rad) * radius), TOP_SAFE_Y, maxVy);
      cluster[j].p = Object.assign({}, cluster[j].p, { x: nx, y: ny });
    }
  }
  return pairs;
}
