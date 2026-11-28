// REUSE-JUSTIFICATION: 与 vvn 无关；本片承接本仓库原有四块面板的数据渲染逻辑（预览/蓝图草稿/看板/事件流/设置），改为玻璃浮窗内容区。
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

function previewBody(state) {
  var p = state.preview;
  if (p && (p.url || p.path)) {
    return h("div", { className: "wb-card" },
      h("h4", { className: "wb-card-title" }, "定稿原型：" + (p.label || "未命名")),
      h("a", { href: p.url || p.path, target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 12, wordBreak: "break-all" } }, p.url || p.path),
      p.note ? h("p", { className: "wb-muted" }, String(p.note)) : null);
  }
  return emptyState("🏔", "原型沙盘", "还没有定稿原型。让主控代理注册 HTML / 图片 / Markdown 后，会在这里打开。");
}

function blueprintBody(state) {
  var nodes = [];
  state.events.forEach(function (ev) { if (ev.kind === "decision" && ev.topic) nodes.push({ id: ev.topic, title: ev.summary || ev.topic }); });
  var drafts = Object.keys(state.drafts).map(function (id) { return state.drafts[id]; });
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { className: "wb-tabs" },
      tabBtn("蓝图", state.tab === "blueprint", function () { store.set({ tab: "blueprint" }); }),
      tabBtn("草稿本", state.tab === "draft", function () { store.set({ tab: "draft" }); })),
    state.tab === "blueprint"
      ? (nodes.length
        ? h("div", { className: "wb-card" }, nodes.slice(0, 8).map(function (n) { return h("p", { key: n.id, className: "wb-muted" }, "◆ " + n.title); }))
        : emptyState("📐", "还没有定稿蓝图", "在对话里和主控代理聊清楚目标，确认后会自动落在这里。"))
      : (drafts.length
        ? h("div", { style: { display: "grid", gap: 6 } }, drafts.map(function (d) {
          return h("div", { key: d.ticketId, className: "wb-card" },
            h("strong", { style: { fontSize: 11, color: C.link } }, d.ticketId),
            Object.keys(d.fields).map(function (k) { return h("p", { key: k, className: "wb-muted" }, k + "：" + d.fields[k]); }));
        }))
        : emptyState("📝", "草稿本还是空的", "主控边聊边填的草稿会实时同步到这里。")));
}

function collectTickets(state) {
  var map = {};
  (state.tickets || []).forEach(function (t) { if (t && t.ticketId) map[t.ticketId] = Object.assign({}, t); });
  state.events.forEach(function (ev) { if (ev.kind === "ticket" && ev.topic && !map[ev.topic]) map[ev.topic] = { ticketId: ev.topic, title: ev.summary, column: (ev.data && ev.data.column) || "backlog" }; });
  return Object.keys(map).map(function (id) { return map[id]; });
}
function columnOf(t) {
  var v = String(t.column || t.status || "backlog").toLowerCase();
  if (v === "in-progress" || v === "inprogress" || v === "进行中") return "inProgress";
  if (v === "in-review" || v === "inreview" || v === "待验收") return "inReview";
  return v === "done" || v === "已完成" ? "done" : "backlog";
}

function boardBody(state) {
  var cols = [{ key: "backlog", label: "待办" }, { key: "inProgress", label: "进行中" }, { key: "inReview", label: "待验收" }, { key: "done", label: "已完成" }];
  var tickets = collectTickets(state);
  return h("div", { style: { display: "grid", gap: 8 } },
    h("div", { className: "wb-board" }, cols.map(function (col) {
      var list = tickets.filter(function (t) { return columnOf(t) === col.key; });
      return h("div", { key: col.key, className: "wb-col" },
        h("div", { className: "wb-col-title" }, col.label + " (" + list.length + ")"),
        list.slice(0, 5).map(function (t) {
          return h("button", {
            key: t.ticketId, type: "button", className: "wb-ticket", "data-sel": state.selectedTicketId === t.ticketId ? "true" : "false",
            title: t.title || t.ticketId, onClick: function () { store.set({ selectedTicketId: t.ticketId }); },
          }, t.ticketId);
        }));
    })),
    h("div", { className: "wb-row" },
      h("input", {
        className: "wb-input", style: { flex: 1 }, value: state.intervention, "aria-label": "实时干预",
        placeholder: "实时干预：选中工单后说一句…", onChange: function (e) { store.set({ intervention: e.target.value }); },
      }),
      h("button", { type: "button", className: "wb-btn", onClick: intervene }, "发送")),
    tickets.length ? null : emptyState("📋", "看板还是空的", "蓝图定稿后主控拆出的工单会出现在四列里。"));
}

function eventsBody(state) {
  if (!state.events.length) return emptyState("⚡", "后台动作的「透明玻璃窗」", "多个角色并行施工或 QA 验收时，这里实时滚屏播报，绝不黑箱。");
  return h("div", { style: { display: "grid", gap: 4 } }, state.events.slice(0, 30).map(function (ev, i) {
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
