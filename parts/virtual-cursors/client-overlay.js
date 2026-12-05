/* Entry fragment (concatenated last): slot wiring + public module surface. */
function apply(ctx) {
  ensureStyle();
  setHostContext(ctx);
  var slots = ctx && ctx.slots;
  if (!slots && ctx && typeof ctx.get === "function") {
    try { slots = ctx.get("slots"); } catch (e) { slots = null; }
  }
  subscribeSessions(ctx);
  connectEvents();
  if (!slots || typeof slots.inject !== "function") return;
  var hasReg = typeof slots.register === "function";
  try {
    var overlay = hasReg
      ? slots.inject("shell.overlay", function () {
        return slots.register({ name: "shell.overlay", id: "dsh-workbench-v2-overlay", order: 90, label: function () { return "DSH 工作台"; } }, Overlay);
      })
      : slots.inject("shell.overlay", Overlay);
    if (hasReg) {
      slots.inject("settings.section", function () {
        return slots.register({ name: "settings.section", id: "dsh-workbench-v2", order: 45, label: function () { return "工作台"; } }, SettingsSection);
      });
    }
    return overlay;
  } catch (e) {
    return;
  }
}

var module = { exports: {} };
module.exports = {
  name: "dsh-workbench-v2",
  inject: ["slots"],
  apply: apply,
  __internals: {
    Overlay: Overlay, SettingsSection: SettingsSection,
    Capsule: capsule, capsule: capsule, Drawer: drawer, drawer: drawer,
    Panel: panelFrame, panel: panelFrame, cursorLayer: cursorLayer,
    roleLabel: roleLabel, store: store, cssVars: C, endpoints: URLS,
    anchorPoint: anchorPoint, connectEvents: connectEvents, disconnectEvents: disconnectEvents, ensureStyle: ensureStyle,
    resolveCursorTarget: resolveCursorTarget, cursorPresence: cursorPresence, activeCursors: activeCursors,
    humanizeCursorIntent: humanizeCursorIntent, humanizeCursorPhase: humanizeCursorPhase,
    roleThemeColor: roleThemeColor, normalizeCursor: normalizeCursor, cursorPoint: cursorPoint,
    toggleCursorPop: toggleCursorPop, closeCursorPop: closeCursorPop,
    updateCursorPopText: updateCursorPopText, submitCursorPop: submitCursorPop,
    capsulePresence: capsulePresence,
    api: api, postSurface: postSurface,
    loadState: loadState, loadParts: loadParts, togglePart: togglePart,
    openPanel: openPanel, closePanel: closePanel, togglePanel: togglePanel,
    pinPanel: pinPanel, focusPanel: focusPanel, closeAllPanels: closeAllPanels,
    saveLayout: saveLayout, restoreLayout: restoreLayout, persistLayout: persistLayout,
    allocateRect: allocateRect, applySurface: applySurface, panelSpec: panelSpec,
    freeRectFor: freeRectFor,
    drawerPanels: drawerPanels, beginDrag: beginDrag, beginResize: beginResize,
    beginCapsuleDrag: beginCapsuleDrag,
    toggleMaximizePanel: toggleMaximizePanel, syncViewport: syncViewport,
    toggleInlinePreview: toggleInlinePreview, resolvePreviewItem: resolvePreviewItem,
    setHostContext: setHostContext, getHostContext: function () { return hostCtx; },
    toggleAutoJumpCoordinator: toggleAutoJumpCoordinator,
    jumpToCoordinator: jumpToCoordinator, maybeAutoJumpCoordinator: maybeAutoJumpCoordinator,
    clearTransientSurfaces: clearTransientSurfaces, loadAutoJump: loadAutoJump, AUTO_JUMP_KEY: AUTO_JUMP_KEY,
    approvePreview: approvePreview, sendPreviewFeedback: sendPreviewFeedback, reworkTicket: reworkTicket,
    roleWorkshopCard: roleWorkshopCard, roleRow: roleRow, roleFormView: roleFormView,
    roleFormDefaults: roleFormDefaults, roleIdFromName: roleIdFromName, ROLE_PARENT_OPTIONS: ROLE_PARENT_OPTIONS,
    setRoleFormField: setRoleFormField, submitRoleForm: submitRoleForm, deleteRole: deleteRole,
    toggleRoleWorkshop: toggleRoleWorkshop,
    clientBridgeBody: clientBridgeBody, bridgeTargets: bridgeTargets,
    bridgeStatusOf: bridgeStatusOf, bridgeRunAction: bridgeRunAction,
    bridgeLoadManual: bridgeLoadManual, toggleBridgeManual: toggleBridgeManual,
    bridgeCopyText: bridgeCopyText, bindStatusText: bindStatusText,
    adoptBlueprintDraft: adoptBlueprintDraft, annotateBlueprintNode: annotateBlueprintNode, resolveQuestion: resolveQuestion,
    maximizedRect: maximizedRect, resolveCapsulePos: resolveCapsulePos,
    anchorCapsulePos: anchorCapsulePos, saveCapsulePos: saveCapsulePos,
    loadCapsulePos: loadCapsulePos, clampCapsulePos: clampCapsulePos,
    startDrag: beginDrag, cursorTtlMs: CURSOR_TTL_MS, CURSOR_TTL_MS: CURSOR_TTL_MS,
  },
};
return module.exports;
