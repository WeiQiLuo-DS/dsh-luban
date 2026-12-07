/* Human control panel body: part toggles, project binding, concurrency, model overrides. */
var ROLE_SPECS = [
  { id: "coordinator", label: "主控代理（规划与派单）" },
  { id: "worker.dev", label: "执行代理（隔离开发）" },
  { id: "qa.blackbox", label: "黑盒 QA 验收代理" },
];

function partRow(state, part) {
  var on = part.status === "active";
  return h("div", { key: part.id, className: "wb-part", "data-dsh-part": part.id },
    h("div", { className: "wb-part-main" },
      h("div", { className: "wb-part-name" },
        h("span", null, part.name || part.id),
        h("span", { className: "wb-state", "data-on": on ? "true" : "false" }, on ? "已启用" : "已停用")),
      h("div", { className: "wb-muted" }, part.summary || part.id)),
    h("button", {
      type: "button", className: "wb-btn", "data-part-toggle": part.id, "data-tone": on ? "link" : "plain",
      disabled: state.busyId === part.id, onClick: function () { togglePart(part.id, !on); },
    }, on ? "停用" : "启用"));
}

/** Bind state at a glance; a prominent bind button was removed to avoid mis-clicks in bystander windows. */
function bindStatusText(state) {
  var sid = String(state.coordinatorSessionId || "");
  if (!sid) return "主控：尚未绑定（外部客户端首次 bind 时自动接管）";
  if (sid.indexOf("external:") === 0) return "主控：外部客户端接管（" + sid.slice("external:".length) + "）";
  return "主控：当前对话已接管";
}
/** Only an external coordinator gets a compact "switch back to this conversation" link (force=true). */
function coordinatorSwitchBack(state) {
  var sid = String(state.coordinatorSessionId || "");
  if (sid.indexOf("external:") !== 0) return null;
  return h("button", {
    type: "button", className: "wb-link wb-link-primary", "data-bind-switch-back": "true",
    disabled: state.busyId === "__bind__", title: "以当前对话强制接管主控（POST /bind force=true）",
    onClick: function () { bindCurrentProject(true); },
  }, "切换回当前对话接管主控");
}

function controlsBody(state, expandedByDefault) {
  var parts = state.parts || [];
  var activeCount = parts.filter(function (p) { return p.status === "active"; }).length;
  var showList = expandedByDefault || state.showPartsList;
  var workersVal = typeof state.maxConcurrentWorkers === "number" ? state.maxConcurrentWorkers : 2;
  return h("div", { style: { display: "grid", gap: 10 } },
    h("div", { className: "wb-row" },
      h("span", { className: "wb-muted", style: { fontWeight: 600, color: C.text } }, "默认整装就绪 · 已启用 " + activeCount + " / " + parts.length + " 个零件"),
      h("span", { className: "wb-muted", "data-bind-status": "true" }, bindStatusText(state)),
      coordinatorSwitchBack(state),
      h("button", { type: "button", className: "wb-btn", disabled: state.busyId === "__seed__", onClick: seedExamples }, "生成单文件零件样板"),
      h("button", { type: "button", className: "wb-btn", "data-refresh-models": "true", disabled: state.busyId === "__refresh_models__", onClick: refreshExternalModels }, "刷新外部模型列表")),
    state.workspaceDir ? h("p", { className: "wb-muted" }, "当前工作区：" + state.workspaceDir) : null,
    state.notice ? h("p", { className: "wb-muted", style: { color: C.link } }, state.notice) : null,
    h("div", { className: "wb-card" },
      h("h4", { className: "wb-card-title" }, "并行执行代理并发上限（0 = 不限并发，默认 2）"),
      h("div", { className: "wb-row" },
        h("input", {
          type: "number", min: 0, step: 1, className: "wb-input", style: { width: 120 },
          value: workersVal, "data-max-concurrent-workers": "true", "aria-label": "最大并行执行代理数",
          onChange: function (e) {
            var n = Number(e.target.value);
            store.set({ maxConcurrentWorkers: isNaN(n) || n < 0 ? 0 : Math.floor(n) });
          },
        }))),
    h("div", { className: "wb-card" },
      h("h4", { className: "wb-card-title" }, "角色模型覆盖（留空 = 自动沿用 DSH 当前模型）"),
      h("div", { className: "wb-form-grid" }, ROLE_SPECS.map(function (r) {
        var val = state.roleModels && state.roleModels[r.id] ? state.roleModels[r.id].model || "" : "";
        return h("label", { key: r.id, className: "wb-field" }, r.label,
          h("input", {
            className: "wb-input", value: val, placeholder: "沿用 DSH 当前模型",
            "data-role-model": r.id, onChange: function (e) { setRoleModelText(r.id, e.target.value); },
          }));
      })),
      h("div", null, h("button", { type: "button", className: "wb-btn", "data-tone": "link", "data-save-config": "true", disabled: state.busyId === "__models__", onClick: saveRoleModels }, "保存配置"))),
    roleWorkshopCard(state),
    clientBridgeBody(state, true),
    remoteCommanderBody(state, true),
    h("div", null,
      !expandedByDefault
        ? h("button", {
          type: "button", className: "wb-btn", onClick: function () { store.set({ showPartsList: !state.showPartsList }); },
        }, (showList ? "▾ 收起" : "▸ 展开") + "按需零件开关（含用户单文件零件）")
        : h("h4", { className: "wb-card-title" }, "按需开关零件（关闭后同步从 DSH 工具表注销，0 残留）"),
      showList
        ? (state.partsLoaded
          ? (parts.length
            ? h("div", { style: { display: "grid", gap: 6, marginTop: 6 } }, parts.map(function (p) { return partRow(state, p); }))
            : h("p", { className: "wb-muted" }, "暂未读取到零件列表，请点「刷新状态」。"))
          : h("p", { className: "wb-muted" }, "正在读取 /api/workbench-v2/parts …"))
        : null));
}
