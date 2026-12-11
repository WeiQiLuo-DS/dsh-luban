/* Entry fragment (concatenated last): slot wiring + public module surface. */
function apply(ctx) {
  ensureStyle();
  setHostContext(ctx);
  attachRuntimeListeners();
  var slots = ctx && ctx.slots;
  if (!slots && ctx && typeof ctx.get === "function") {
    try { slots = ctx.get("slots"); } catch (e) { slots = null; }
  }
  subscribeSessions(ctx);
  connectEvents();
  if (!slots || typeof slots.inject !== "function") return;
  var hasReg = typeof slots.register === "function";
  try {
    /* Stable hosts: they never unmount and always delegate to window.__DSH_WB_LIVE_RUNTIME__,
       so a rebuilt bundle can replace the whole UI without re-registering into the host slot. */
    var overlay = hasReg
      ? slots.inject("shell.overlay", function () {
        return slots.register({ name: "shell.overlay", id: "dsh-workbench-v2-overlay", order: 90, label: function () { return "DSH 外骨骼工作台"; } }, OverlayHost);
      })
      : slots.inject("shell.overlay", OverlayHost);
    if (hasReg) {
      slots.inject("settings.section", function () {
        return slots.register({ name: "settings.section", id: "dsh-workbench-v2", order: 45, label: function () { return "外骨骼工作台"; } }, SettingsHost);
      });
    }
    return overlay;
  } catch (e) {
    return;
  }
}

var module = { exports: {} };
var installedRuntime = installRuntimeRecord();
module.exports = {
  name: "dsh-workbench-v2",
  inject: ["slots"],
  apply: apply,
  __internals: {
    CLIENT_BUNDLE_HASH: CLIENT_BUNDLE_HASH,
    Overlay: Overlay, SettingsSection: SettingsSection,
    OverlayHost: OverlayHost, SettingsHost: SettingsHost,
    disposeRuntime: disposeRuntime, hydrateFromHotSwap: hydrateFromHotSwap,
    installRuntimeRecord: installRuntimeRecord, runtimeRecord: runtimeRecord,
    requestHotSwap: requestHotSwap, needsHotSwap: needsHotSwap, maybeHotSwapFromPayload: maybeHotSwapFromPayload,
    maybeHotSwapFromState: maybeHotSwapFromState, swapBundle: swapBundle,
    currentRuntime: currentRuntime, currentStore: currentStore, notifyLive: notifyLive,
    attachLiveSub: attachLiveSub, readUserActivityAt: readUserActivityAt, markUserActivity: markUserActivity,
    loadedHashNow: loadedHashNow, setLoadedHash: setLoadedHash,
    attachRuntimeListeners: attachRuntimeListeners, detachRuntimeListeners: detachRuntimeListeners,
    runtime: installedRuntime, hotSwapState: hotSwapState,
    Capsule: capsule, capsule: capsule, Drawer: drawer, drawer: drawer,
    Panel: panelFrame, panel: panelFrame, cursorLayer: cursorLayer,
    roleLabel: roleLabel, store: store, cssVars: C, endpoints: URLS,
    anchorPoint: anchorPoint, connectEvents: connectEvents, disconnectEvents: disconnectEvents, ensureStyle: ensureStyle,
    resolveCursorTarget: resolveCursorTarget, cursorPresence: cursorPresence, activeCursors: activeCursors,
    applyCursorFlocking: applyCursorFlocking, applySurfaceFocus: applySurfaceFocus,
    unsubscribeSessions: unsubscribeSessions, safeLinkHref: safeLinkHref, humanizeEventText: humanizeEventText,
    humanizeCursorIntent: humanizeCursorIntent, humanizeCursorPhase: humanizeCursorPhase,
    roleThemeColor: roleThemeColor, normalizeCursor: normalizeCursor, cursorPoint: cursorPoint,
    toggleCursorPop: toggleCursorPop, closeCursorPop: closeCursorPop,
    updateCursorPopText: updateCursorPopText, submitCursorPop: submitCursorPop,
    capsulePresence: capsulePresence,
    reloadStrip: reloadStrip, normalizeReloadStatus: normalizeReloadStatus,
    applyReloadStatus: applyReloadStatus, reportReloadActivity: reportReloadActivity,
    cancelSilentRestart: cancelSilentRestart, restartNow: restartNow,
    api: api, postSurface: postSurface,
    loadState: loadState, loadParts: loadParts, togglePart: togglePart, subscribeSessions: subscribeSessions,
    openPanel: openPanel, closePanel: closePanel, togglePanel: togglePanel,
    pinPanel: pinPanel, focusPanel: focusPanel, closeAllPanels: closeAllPanels,
    saveLayout: saveLayout, restoreLayout: restoreLayout, persistLayout: persistLayout,
    allocateRect: allocateRect, applySurface: applySurface, panelSpec: panelSpec,
    freeRectFor: freeRectFor,
    drawerPanels: drawerPanels, beginDrag: beginDrag, beginResize: beginResize,
    beginCapsuleDrag: beginCapsuleDrag,
    toggleMaximizePanel: toggleMaximizePanel, syncViewport: syncViewport,
    dockRect: dockRect, dockedPanelIds: dockedPanelIds, selectDockTab: selectDockTab,
    toggleDockCollapse: toggleDockCollapse, toggleDockSplit: toggleDockSplit,
    undockPanel: undockPanel, redockPanel: redockPanel,
    buildFleetModel: buildFleetModel, fleetStreamBody: fleetStreamBody, fleetMiniBar: fleetMiniBar,
    openRoleChat: openRoleChat, closeRoleChat: closeRoleChat, openRoleChatForCursor: openRoleChatForCursor,
    openFleetNodeChat: openFleetNodeChat, sendDialogueMessage: sendDialogueMessage,
    fetchRoleDialogue: fetchRoleDialogue, collectDialogueMessages: collectDialogueMessages,
    buildFleetSyncArcs: buildFleetSyncArcs,
    runFleetDemo: runFleetDemo, stopFleetDemo: stopFleetDemo, neuralLinksSvg: neuralLinksSvg,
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
