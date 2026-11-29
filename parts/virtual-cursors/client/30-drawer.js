// REUSE-JUSTIFICATION: 与 vvn 无关；本片是 dsh-workbench-v2 的 300px 右下角抽屉选单，对齐定稿沙盘 .drawer-popover 结构，不接受四宫格大弹窗形态。
/* Bottom-right capsule + 300px drawer menu (core tiles, external group, layout actions). */
function drawerTile(state, spec) {
  var open = !!state.panels[spec.id];
  return h("button", {
    key: spec.id, type: "button", className: "wb-tile", "data-dsh-tile": spec.id,
    "data-open": open ? "true" : "false",
    title: open ? spec.title + "（已打开，点击收回）" : spec.title + "（点击呼出独立浮窗）",
    onClick: function () { togglePanel(spec.id); },
  },
  h("span", { className: "wb-tile-top" },
    h("span", null, (spec.icon || "▦") + " " + spec.title),
    h("span", { className: "wb-tile-mark" }, open ? "●" : "+")),
  h("span", { className: "wb-tile-sub" }, spec.desc || ""));
}

function drawer(state) {
  if (!state.drawerOpen) return null;
  var groups = drawerPanels();
  var isAmbient = function (p) { return p && p.id === "virtual-cursors"; };
  var core = groups.core.filter(function (p) { return !isAmbient(p); }).map(function (p) { return panelSpec(p.id) || p; }).filter(Boolean);
  var ext = groups.ext.filter(function (p) { return !isAmbient(p); }).map(function (p) { return panelSpec(p.id) || p; }).filter(Boolean);
  var drawerStyle = {};
  if (state.capsulePos) {
    var vp = viewport();
    var pos = clampCapsulePos(state.capsulePos);
    if (pos.y < vp.h / 2) { drawerStyle.top = "calc(100% + 8px)"; drawerStyle.bottom = "auto"; }
    else { drawerStyle.bottom = "calc(100% + 8px)"; drawerStyle.top = "auto"; }
    if (pos.x < vp.w / 2) { drawerStyle.left = 0; drawerStyle.right = "auto"; }
    else { drawerStyle.right = 0; drawerStyle.left = "auto"; }
  }
  return h("div", { className: "wb-drawer", "data-dsh-workbench-drawer": "true", role: "menu", "aria-label": "工作台面板选单", style: drawerStyle },
    h("div", { className: "wb-drawer-head" },
      h("span", null, "核心面板"),
      h("button", {
        type: "button", className: "wb-link", "data-dsh-drawer-action": "collapse-all",
        title: "收起全部浮窗", onClick: closeAllPanels,
      }, "全收起")),
    h("div", { className: "wb-tiles" }, core.map(function (spec) { return drawerTile(state, spec); })),
    ext.length ? h("div", { className: "wb-drawer-head", style: { marginTop: 2 } },
      h("span", null, "外部插件面板"),
      h("span", { style: { fontSize: 10, color: C.purple } }, "开放接入")) : null,
    ext.length ? h("div", { className: "wb-tiles" }, ext.map(function (spec) { return drawerTile(state, spec); })) : null,
    h("div", { className: "wb-drawer-foot" },
      h("button", {
        type: "button", className: "wb-link wb-link-primary", "data-dsh-drawer-action": "settings",
        title: "逐零件开关、绑定工程、角色模型覆盖（与 DSH 原生「设置 → 工作台」同步）",
        onClick: function () {
          if (store.get().panels[SETTINGS_PANEL.id]) closePanel(SETTINGS_PANEL.id);
          else { openPanel(SETTINGS_PANEL.id, { pinned: true }); loadParts(); }
        },
      }, "⚙ 设置与零件"),
      h("div", { style: { display: "flex", gap: 2 } },
        h("button", { type: "button", className: "wb-link", "data-dsh-drawer-action": "save", title: "记住每块浮窗的位置与大小", onClick: saveLayout }, "存布局"),
        h("button", { type: "button", className: "wb-link", "data-dsh-drawer-action": "restore", title: "一键还原上次保存的布局", onClick: restoreLayout }, "还原"))));
}

function capsule(state) {
  var count = Object.keys(state.panels).length;
  return h("button", {
    type: "button", className: "wb-capsule", "data-dsh-workbench-capsule": "true",
    "data-open": state.drawerOpen ? "true" : "false",
    "data-drag": state.capsuleDragging ? "true" : "false",
    title: state.drawerOpen ? "收起工作台选单 · 按住可随意拖动位置" : "打开工作台选单 · 按住可随意拖动位置",
    "aria-expanded": state.drawerOpen ? "true" : "false",
    onPointerDown: beginCapsuleDrag,
    onClick: function () {
      if (Date.now() - capsuleDragMovedAt < 250) return;
      var next = !store.get().drawerOpen;
      store.set({ drawerOpen: next });
      if (next) { connectEvents(); loadState(); loadParts(); }
    },
    style: { pointerEvents: "auto", opacity: state.drawerOpen ? 1 : 0.82 },
  }, "🧰 工作台", count ? h("span", { className: "wb-count" }, String(count)) : null);
}
