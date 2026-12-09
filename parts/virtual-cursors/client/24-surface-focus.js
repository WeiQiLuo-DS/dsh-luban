/* Surface focus consumer: deduplicated tab/preview switching and smooth anchor scroll + highlight. ES5 only. */
var lastSurfaceFocusSigs = {};
var focusFlashTimers = {};

function focusSignature(focus) {
  try { return JSON.stringify(focus); } catch (e) { return ""; }
}

function flashFocusedAnchor(anchorKey, selector) {
  if (typeof document === "undefined" || !document || typeof document.querySelector !== "function") return;
  var run = function () {
    var el = null;
    try { el = document.querySelector(selector); } catch (e) { el = null; }
    if (!el) return;
    if (typeof el.scrollIntoView === "function") {
      try { el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" }); }
      catch (e1) { try { el.scrollIntoView(); } catch (e2) {} }
    }
    if (el.style) {
      var prevOutline = el.style.outline || "";
      var prevShadow = el.style.boxShadow || "";
      el.style.outline = "2px solid " + C.link;
      el.style.boxShadow = "0 0 0 4px rgba(51,112,255,0.22)";
      if (focusFlashTimers[anchorKey]) {
        try { clearTimeout(focusFlashTimers[anchorKey]); } catch (e3) {}
      }
      if (typeof setTimeout === "function") {
        focusFlashTimers[anchorKey] = setTimeout(function () {
          delete focusFlashTimers[anchorKey];
          if (el && el.style) {
            el.style.outline = prevOutline;
            el.style.boxShadow = prevShadow;
          }
        }, 1600);
      }
    }
  };
  if (typeof setTimeout === "function") setTimeout(run, 40);
  else run();
}

function applyOneFocusSpec(key, focus) {
  if (!focus || typeof focus !== "object") return;
  var sig = focusSignature(focus);
  if (!sig || lastSurfaceFocusSigs[key] === sig) return;
  lastSurfaceFocusSigs[key] = sig;

  var patch = {};
  var tab = typeof focus.tab === "string" ? focus.tab.trim() : "";
  if (tab === "compare") patch.previewMode = "compare";
  else if (tab === "preview" || tab === "single") patch.previewMode = "single";
  else if (tab === "graph" || tab === "log") patch.fleetView = tab;
  else if (tab === "scratchpad") patch.openDraftPopoverId = "__ungrouped__";

  if (focus.fleetView === "graph" || focus.fleetView === "log") patch.fleetView = focus.fleetView;
  if (focus.boardGroupBy === "column" || focus.boardGroupBy === "blueprint") patch.boardGroupBy = focus.boardGroupBy;

  var verId = typeof focus.previewVersionId === "string" ? focus.previewVersionId.trim()
    : (typeof focus.versionId === "string" ? focus.versionId.trim() : "");
  if (verId) patch.selectedPreviewId = verId;

  if (Object.keys(patch).length > 0) store.set(patch);

  var ticketId = typeof focus.ticketId === "string" ? focus.ticketId.trim() : "";
  var nodeId = typeof focus.nodeId === "string" ? focus.nodeId.trim() : "";
  var anchorId = typeof focus.anchorId === "string" ? focus.anchorId.trim() : "";
  var targetAnchor = ticketId ? ("ticket:" + ticketId) : (nodeId ? ("node:" + nodeId) : anchorId);
  if (targetAnchor) {
    flashFocusedAnchor(key + "::" + targetAnchor, '[data-cursor-anchor="' + escapeCursorAttr(targetAnchor) + '"]');
  }
}

function applySurfaceFocus(payload) {
  if (!payload || typeof payload !== "object") return;
  if (payload.focus && typeof payload.focus === "object") {
    applyOneFocusSpec(String(payload.panelId || "__root__"), payload.focus);
  }
  if (Array.isArray(payload.panels)) {
    for (var i = 0; i < payload.panels.length; i += 1) {
      var raw = payload.panels[i];
      if (raw && raw.panelId && raw.focus && typeof raw.focus === "object") {
        applyOneFocusSpec(String(raw.panelId), raw.focus);
      }
    }
  }
}
