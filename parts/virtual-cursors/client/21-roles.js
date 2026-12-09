/* Role workshop: inheritable role tree + inline creation form. ES5 syntax only (no build step). */
var ROLE_PARENT_OPTIONS = [
  { id: "", label: "不继承（独立顶层角色）" },
  { id: "worker.dev", label: "worker.dev · 开发执行" },
  { id: "worker.research", label: "worker.research · 研究分析" }
];

function roleFormDefaults() {
  return { name: "", id: "", parent: "worker.dev", workflowSteps: "", promptInjection: "" };
}

function roleIdFromName(name) {
  var slug = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return "worker." + (slug || ("custom-" + String(Date.now()).slice(-5)));
}

function roleToolText(role) {
  var tools = role.tools || {};
  var allow = Array.isArray(tools.allow) ? tools.allow : [];
  var deny = Array.isArray(tools.deny) ? tools.deny : [];
  if (allow.length) return "工具白名单 " + allow.length + " 项";
  if (deny.length) return "禁用 " + deny.join(" / ");
  return "工具面全开";
}

function roleRow(state, role) {
  var isCustom = !role.builtin;
  var steps = Array.isArray(role.workflowSteps) ? role.workflowSteps : [];
  var child = !!role.extends;
  return h("div", {
    key: role.id,
    className: "wb-role",
    "data-role-id": role.id,
    "data-role-custom": isCustom ? "true" : "false",
    style: {
      display: "grid", gap: 2, padding: "6px 8px",
      marginLeft: child ? 14 : 0,
      borderLeft: "2px solid " + (child ? C.border : "transparent"),
    },
  },
  h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
    h("strong", { style: { fontSize: 11.5 } }, (role.icon || "🎭") + " " + (role.name || role.id) + (isCustom ? " · 自定义" : " · 内置")),
    isCustom ? h("button", {
      type: "button", className: "wb-btn", "data-role-delete": role.id,
      disabled: state.busyId === "__role_delete__",
      onClick: function () { deleteRole(role.id); },
    }, "删除") : null),
  h("div", { className: "wb-muted" },
    role.id + (role.extends ? " · 继承自 " + role.extends : "") + " · " + roleToolText(role) + " · 隔离 " + (role.isolation || "none")),
  steps.length ? h("div", { className: "wb-muted" }, "固定步骤 → " + steps.join(" → ")) : null);
}

function roleFormField(state, field, label, placeholder) {
  var form = state.roleForm || roleFormDefaults();
  return h("label", { className: "wb-field" }, label,
    h("input", {
      className: "wb-input", "data-role-field": field, value: form[field] || "", placeholder: placeholder || "",
      onChange: function (e) { setRoleFormField(field, e.target.value); },
    }));
}

function roleParentOptions(state, selfId) {
  var roles = Array.isArray(state.roles) ? state.roles : [];
  var workers = roles.filter(function (r) { return r && r.id && r.category === "worker" && r.id !== selfId; });
  if (!workers.length) return ROLE_PARENT_OPTIONS;
  var opts = [{ id: "", label: "不继承（独立顶层角色）" }];
  workers.forEach(function (r) { opts.push({ id: r.id, label: r.id + " · " + (r.name || r.id) }); });
  return opts;
}

function roleFormView(state) {
  var form = state.roleForm || roleFormDefaults();
  var parentOpts = roleParentOptions(state, String(form.id || "").trim());
  return h("div", { className: "wb-card", "data-role-form": "true", style: { marginTop: 8 } },
    roleFormField(state, "name", "角色名", "如：论文文献速读员"),
    roleFormField(state, "id", "角色 id（留空自动生成）", "worker.lit"),
    h("label", { className: "wb-field" }, "继承父类",
      h("select", {
        className: "wb-input", "data-role-field": "parent", value: form.parent || "",
        onChange: function (e) { setRoleFormField("parent", e.target.value); },
      }, parentOpts.map(function (opt) {
        return h("option", { key: opt.id, value: opt.id }, opt.label);
      }))),
    roleFormField(state, "workflowSteps", "固定工作流步骤（用 -> 分隔，可留空继承父类）", "检索 -> 提炼 -> 出对比卡"),
    roleFormField(state, "promptInjection", "职责提示", "只给文献检索和 PDF 工具，固定走三步"),
    h("div", { className: "wb-row" },
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link", "data-role-save": "true",
        disabled: state.busyId === "__role_save__", onClick: submitRoleForm,
      }, "保存角色并热生效"),
      h("button", {
        type: "button", className: "wb-btn", "data-role-cancel": "true",
        onClick: function () { store.set({ showRoleForm: false }); },
      }, "取消")),
    state.notice ? h("p", { className: "wb-muted" }, state.notice) : null);
}

function roleWorkshopCard(state) {
  var roles = Array.isArray(state.roles) ? state.roles : [];
  var open = !!state.showRoleWorkshop;
  return h("div", { className: "wb-card", "data-role-workshop": "true" },
    h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
      h("h4", {
        className: "wb-card-title", "data-role-workshop-toggle": "true", style: { cursor: "pointer" },
        onClick: toggleRoleWorkshop,
      }, (open ? "▾ " : "▸ ") + "🎭 角色工坊（可继承角色树 · 特化子角色）"),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link", "data-role-new": "true",
        onClick: function () {
          store.set({ showRoleWorkshop: true, showRoleForm: !store.get().showRoleForm, notice: "" });
        },
      }, "+ 新建特化角色")),
    open
      ? (roles.length
        ? h("div", { style: { display: "grid", gap: 3 } }, roles.map(function (role) { return roleRow(state, role); }))
        : h("p", { className: "wb-muted" }, "暂未读取到角色，请点「刷新状态」或等待 /state 同步。"))
      : null,
    open && state.showRoleForm ? roleFormView(state) : null);
}

function toggleRoleWorkshop() {
  var cur = store.get();
  store.set({ showRoleWorkshop: !cur.showRoleWorkshop, showRoleForm: false });
}

function setRoleFormField(field, value) {
  var form = Object.assign({}, store.get().roleForm || roleFormDefaults());
  form[field] = String(value == null ? "" : value);
  store.set({ roleForm: form });
}

function submitRoleForm() {
  var form = store.get().roleForm || roleFormDefaults();
  var name = String(form.name || "").trim();
  if (!name) { flash("请先填写角色名"); return Promise.resolve(null); }
  var args = { action: "save", id: String(form.id || "").trim() || roleIdFromName(name), name: name, scope: "workspace" };
  if (form.parent) args.extends = form.parent;
  var steps = String(form.workflowSteps || "").split(/->|→/).map(function (item) { return item.trim(); }).filter(Boolean);
  if (steps.length) args.workflowSteps = steps;
  if (String(form.promptInjection || "").trim()) args.promptInjection = String(form.promptInjection).trim();
  store.set({ busyId: "__role_save__", notice: "" });
  return callTool("wb_role", args).then(function (res) {
    var payload = res && res.data && typeof res.data === "object" ? res.data : res;
    var saved = payload && payload.role ? payload.role : (res && res.role ? res.role : null);
    store.set({
      busyId: null, showRoleForm: false, roleForm: roleFormDefaults(),
      notice: "已创建角色：" + (saved && saved.name ? saved.name : name) + (saved && saved.extends ? "（继承自 " + saved.extends + "）" : "")
    });
    flash("角色已保存并热生效");
    loadState();
    return res;
  }).catch(function (err) {
    store.set({ busyId: null, notice: "创建角色失败：" + String((err && err.message) || err) });
    return null;
  });
}

function deleteRole(roleId) {
  var id = String(roleId || "").trim();
  if (!id) return Promise.resolve(null);
  store.set({ busyId: "__role_delete__", notice: "" });
  return callTool("wb_role", { action: "delete", id: id }).then(function (res) {
    store.set({ busyId: null, notice: "已删除角色：" + id });
    flash("已删除角色：" + id);
    loadState();
    return res;
  }).catch(function (err) {
    store.set({ busyId: null, notice: "删除失败：" + String((err && err.message) || err) });
    return null;
  });
}
