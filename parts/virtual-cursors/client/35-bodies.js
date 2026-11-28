// REUSE-JUSTIFICATION: 与 vvn 无关；本片承接本仓库原有四块面板的真实数据渲染逻辑（交互式沙盘预览/三面蓝图与草稿本/四列看板与实时干预/事件流/设置）。
/* Panel bodies: preview, blueprint & scratchpad, task board, activity stream, settings. */
function emptyState(icon, title, desc) {
  return h("div", { className: "wb-empty" },
    h("span", { style: { fontSize: 22, lineHeight: 1 } }, icon),
    h("span", { style: { fontWeight: 600, fontSize: 12 } }, title),
    h("span", { className: "wb-muted" }, desc));
}
function tabBtn(label, active, onClick) {
  return h("button", { type: "button", className: "wb-tab", "data-active": active ? "true" : "false", onClick: onClick }, label);
}

function isImagePath(p) {
  return /\.(png|jpe?g|gif|webp|svg)$/i.test(String(p || ""));
}

function previewBody(state) {
  var pv = state.previews || { versions: [], currentVersionId: null, approvedVersionId: null };
  var versions = Array.isArray(pv.versions) ? pv.versions : [];
  if (versions.length > 0) {
    var activeId = state.selectedPreviewId || pv.approvedVersionId || pv.currentVersionId || versions[versions.length - 1].versionId;
    var active = versions.find(function (v) { return v.versionId === activeId; }) || versions[versions.length - 1];
    var isApproved = active.versionId === pv.approvedVersionId;
    var isExternal = /^https?:\/\//i.test(String(active.filePath || ""));
    var src = isExternal ? active.filePath : (URLS.preview + "?versionId=" + encodeURIComponent(active.versionId));
    return h("div", { style: { display: "grid", gap: 8 }, "data-cursor-anchor": "preview" },
      h("div", { className: "wb-row" },
        versions.map(function (v) {
          var sel = v.versionId === active.versionId;
          var mark = v.versionId === pv.approvedVersionId ? " ✓" : "";
          return h("button", {
            key: v.versionId, type: "button", className: "wb-tab", "data-active": sel ? "true" : "false",
            onClick: function () { store.set({ selectedPreviewId: v.versionId }); },
          }, (v.label || v.versionId) + mark);
        })),
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { className: "wb-muted" },
          active.filePath + " ",
          isApproved ? h("span", { className: "wb-chip" }, "已定稿") : null),
        h("a", { href: src, target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 11 } }, "新窗口打开 ↗")),
      isImagePath(active.filePath)
        ? h("img", { src: src, alt: active.label || active.versionId, className: "wb-preview-img" })
        : h("iframe", {
          src: src, title: active.label || active.versionId, className: "wb-preview-frame",
          sandbox: "allow-scripts allow-forms",
        }));
  }
  var p = state.preview;
  if (p && (p.url || p.path)) {
    return h("div", { className: "wb-card", "data-cursor-anchor": "preview" },
      h("h4", { className: "wb-card-title" }, "定稿原型：" + (p.label || "未命名")),
      h("a", { href: p.url || p.path, target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 12, wordBreak: "break-all" } }, p.url || p.path),
      p.note ? h("p", { className: "wb-muted" }, String(p.note)) : null);
  }
  return h("div", { "data-cursor-anchor": "preview" },
    emptyState("🏔", "原型沙盘", "还没有定稿原型。让主控代理注册 HTML / 图片 / Markdown 后，会在这里直接交互预览。"));
}

function blueprintBody(state) {
  var bp = state.blueprint || { nodes: [], scratchpad: [] };
  var nodes = Array.isArray(bp.nodes) ? bp.nodes : [];
  var scratchpad = Array.isArray(bp.scratchpad) ? bp.scratchpad : [];
  var progressMap = (state.ticketsSnapshot && state.ticketsSnapshot.nodeProgress) || {};
  var liveDrafts = Object.keys(state.drafts).map(function (id) { return state.drafts[id]; });
  return h("div", { style: { display: "grid", gap: 8 }, "data-cursor-anchor": "blueprint" },
    h("div", { className: "wb-tabs" },
      tabBtn("蓝图 (" + nodes.length + ")", state.tab === "blueprint", function () { store.set({ tab: "blueprint" }); }),
      tabBtn("草稿本 (" + (scratchpad.length + liveDrafts.length) + ")", state.tab === "draft", function () { store.set({ tab: "draft" }); })),
    state.tab === "blueprint"
      ? (nodes.length
        ? h("div", { style: { display: "grid", gap: 6 } }, nodes.map(function (n) {
          var prog = progressMap[n.id];
          return h("div", { key: n.id, className: "wb-card", "data-cursor-anchor": "node:" + n.id },
            h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
              h("h4", { className: "wb-card-title" }, "◆ " + (n.title || n.id)),
              prog ? h("span", { className: "wb-chip" }, prog.done + "/" + prog.total + " 完成") : h("span", { className: "wb-muted" }, n.id)),
            n.form ? h("p", { className: "wb-node-face" }, h("b", null, "形状："), n.form) : null,
            n.scenario ? h("p", { className: "wb-node-face" }, h("b", null, "图景："), n.scenario) : null,
            n.capability ? h("p", { className: "wb-node-face" }, h("b", null, "功能："), n.capability) : null);
        }))
        : emptyState("📐", "还没有定稿蓝图", "在对话里和主控代理聊清楚目标，确认后会自动落在这里。"))
      : (scratchpad.length || liveDrafts.length
        ? h("div", { style: { display: "grid", gap: 6 }, "data-cursor-anchor": "ticket.md" },
          scratchpad.map(function (d) {
            return h("div", { key: d.id, className: "wb-card" },
              h("strong", { style: { fontSize: 11, color: C.link } }, "📝 " + (d.topic || "草稿") + " · " + tsLabel(d.recordedAt)),
              h("p", { className: "wb-muted" }, d.summary));
          }),
          liveDrafts.map(function (d) {
            return h("div", { key: d.ticketId, className: "wb-card" },
              h("strong", { style: { fontSize: 11, color: C.link } }, "✍ 正在填单：" + d.ticketId),
              Object.keys(d.fields).map(function (k) { return h("p", { key: k, className: "wb-muted" }, k + "：" + d.fields[k]); }));
          }))
        : emptyState("📝", "草稿本还是空的", "主控边聊边填的草稿会实时同步到这里。")));
}

function collectTickets(state) {
  var map = {};
  (state.tickets || []).forEach(function (t) { if (t && t.ticketId) map[t.ticketId] = Object.assign({}, t); });
  return Object.keys(map).map(function (id) { return map[id]; });
}
function columnOf(t) {
  var v = String(t.column || t.status || "backlog").toLowerCase();
  if (v === "in-progress" || v === "inprogress" || v === "进行中") return "inProgress";
  if (v === "in-review" || v === "inreview" || v === "待验收") return "inReview";
  return v === "done" || v === "已完成" ? "done" : "backlog";
}

function boardBody(state) {
  var cols = [
    { key: "backlog", label: "待办" },
    { key: "inProgress", label: "进行中" },
    { key: "inReview", label: "待验收" },
    { key: "done", label: "已完成" },
  ];
  var tickets = collectTickets(state);
  var selected = tickets.find(function (t) { return t.ticketId === state.selectedTicketId; }) || null;
  return h("div", { style: { display: "grid", gap: 8 }, "data-cursor-anchor": "board" },
    h("div", { className: "wb-board" }, cols.map(function (col) {
      var list = tickets.filter(function (t) { return columnOf(t) === col.key; });
      return h("div", { key: col.key, className: "wb-col", "data-cursor-anchor": "col:" + col.key },
        h("div", { className: "wb-col-title" }, col.label + " (" + list.length + ")"),
        list.slice(0, 8).map(function (t) {
          return h("button", {
            key: t.ticketId, type: "button", className: "wb-ticket",
            "data-sel": state.selectedTicketId === t.ticketId ? "true" : "false",
            "data-cursor-anchor": "ticket:" + t.ticketId,
            title: (t.title || t.ticketId) + (t.roleId ? " (" + t.roleId + ")" : ""),
            onClick: function () { store.set({ selectedTicketId: t.ticketId }); },
          },
          h("span", { className: "wb-ticket-id" }, t.ticketId),
          t.title && t.title !== t.ticketId ? h("span", { className: "wb-ticket-sub" }, t.title) : null);
        }));
    })),
    selected ? h("div", { className: "wb-muted", "data-cursor-anchor": "ticket.md" },
      "已选工单：", h("b", null, selected.ticketId), " · ", selected.title || "", selected.roleId ? " (" + selected.roleId + ")" : "") : null,
    h("div", { className: "wb-row", "data-cursor-anchor": "ticket.md" },
      h("input", {
        className: "wb-input", style: { flex: 1 }, value: state.intervention, "aria-label": "实时干预",
        placeholder: selected ? ("实时干预 " + selected.ticketId + "：输入最新要求…") : "实时干预：选中工单后说一句…",
        onChange: function (e) { store.set({ intervention: e.target.value }); },
        onKeyDown: function (e) { if (e && e.key === "Enter") intervene(); },
      }),
      h("button", { type: "button", className: "wb-btn", "data-tone": "link", onClick: intervene }, "发送")),
    tickets.length ? null : emptyState("📋", "看板还是空的", "主控派单后（支持一步快单或蓝图正式单），工单会自动出现在四列里。"));
}

function eventsBody(state) {
  if (!state.events.length) return emptyState("⚡", "后台动作的「透明玻璃窗」", "多个角色并行施工或 QA 验收时，这里实时滚屏播报，绝不黑箱。");
  return h("div", { style: { display: "grid", gap: 4 }, "data-cursor-anchor": "events" }, state.events.slice(0, 40).map(function (ev, i) {
    return h("div", { key: ev.id || i, className: "wb-event" },
      h("span", { style: { flexShrink: 0, opacity: 0.7 } }, tsLabel(ev.at)),
      h("span", null, h("b", null, ev.actor || "系统"), " · " + (ev.summary || ev.event)));
  }));
}

function settingsBody(state) {
  return h("div", { style: { display: "grid", gap: 10 } },
    h("div", { className: "wb-card" },
      h("h4", { className: "wb-card-title" }, "⚙ 设置与零件"),
      h("p", { className: "wb-muted" }, "与 DSH 原生「设置 → 工作台」是同一套开关：停用零件会同步从原生工具表注销（0 残留）。")),
    controlsBody(state, true));
}

function panelBody(id, state) {
  if (id === "prototype-preview") return previewBody(state);
  if (id === "blueprint") return blueprintBody(state);
  if (id === "task-board") return boardBody(state);
  if (id === "activity-stream") return eventsBody(state);
  if (id === SETTINGS_PANEL.id) return settingsBody(state);
  return h("p", { className: "wb-muted" }, "该外来面板尚未提供前端渲染器，但事件与状态已接入。");
}
