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

function previewSrcFor(v) {
  return /^https?:\/\//i.test(String(v.filePath || ""))
    ? v.filePath
    : withContextQuery(URLS.preview + "/" + encodeURIComponent(v.versionId) + "/");
}
function previewBox(v, frameCls) {
  var src = previewSrcFor(v);
  return isImagePath(v.filePath)
    ? h("img", { src: src, alt: v.label || v.versionId, className: "wb-preview-img" })
    : h("iframe", { src: src, title: v.label || v.versionId, className: frameCls || "wb-preview-frame", sandbox: "allow-scripts allow-forms" });
}
function previewBody(state) {
  var pv = state.previews || { versions: [], currentVersionId: null, approvedVersionId: null };
  var versions = Array.isArray(pv.versions) ? pv.versions : [];
  if (versions.length > 0) {
    var activeId = state.selectedPreviewId || pv.approvedVersionId || pv.currentVersionId || versions[versions.length - 1].versionId;
    var active = versions.find(function (v) { return v.versionId === activeId; }) || versions[versions.length - 1];
    var isApproved = active.versionId === pv.approvedVersionId;
    var src = previewSrcFor(active);
    var compareMode = state.previewMode === "compare" && versions.length >= 2;
    var leftV = versions.find(function (v) { return v.versionId === state.compareLeftId; }) || versions[0];
    var rightV = versions.find(function (v) { return v.versionId === state.compareRightId; }) || active;
    return h("div", { className: "wb-preview-body", "data-cursor-anchor": "preview" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("div", { className: "wb-row" }, versions.map(function (v) {
          var sel = v.versionId === active.versionId;
          var mark = v.versionId === pv.approvedVersionId ? " ✓" : "";
          return h("button", {
            key: v.versionId, type: "button", className: "wb-tab", "data-active": sel ? "true" : "false",
            onClick: function () { store.set({ selectedPreviewId: v.versionId }); },
          }, (v.label || v.versionId) + mark);
        })),
        h("div", { className: "wb-row" },
          !isApproved ? h("button", {
            type: "button", className: "wb-btn", "data-tone": "link", "data-approve-preview": "true",
            onClick: function () { approvePreview(active.versionId); },
          }, "✓ 拍板定稿") : h("span", { className: "wb-chip" }, "✓ 已定稿"),
          versions.length >= 2 ? tabBtn("单版", !compareMode, function () { store.set({ previewMode: "single" }); }) : null,
          versions.length >= 2 ? tabBtn("对比", compareMode, function () {
            store.set({ previewMode: "compare", compareLeftId: state.compareLeftId || versions[0].versionId, compareRightId: state.compareRightId || active.versionId });
          }) : null)),
      !compareMode ? h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { className: "wb-muted" }, active.filePath),
        h("a", { href: src, target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 11 } }, "新窗口打开 ↗")) : null,
      compareMode
        ? h("div", { className: "wb-compare-grid", "data-preview-compare": "true" },
          [
            { key: "left", ver: leftV, field: "compareLeftId" },
            { key: "right", ver: rightV, field: "compareRightId" },
          ].map(function (slot) {
            return h("div", { key: slot.key, className: "wb-compare-cell" },
              h("select", {
                className: "wb-input", value: slot.ver.versionId,
                onChange: function (e) { var p = {}; p[slot.field] = e.target.value; store.set(p); },
              }, versions.map(function (v) { return h("option", { key: v.versionId, value: v.versionId }, v.label || v.versionId); })),
              previewBox(slot.ver, "wb-preview-frame"));
          }))
        : previewBox(active, "wb-preview-frame"));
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
            n.capability ? h("p", { className: "wb-node-face" }, h("b", null, "功能："), n.capability) : null,
            n.previewVersionId ? h("div", { className: "wb-row" },
              h("button", {
                type: "button", className: "wb-pill", "data-bp-preview": n.previewVersionId,
                onClick: function () {
                  store.set({ selectedPreviewId: n.previewVersionId });
                  openPanel("prototype-preview", { pinned: true });
                },
              }, "🏔 原型：" + n.previewVersionId)) : null);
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
  if (v === "in-progress" || v === "inprogress" || v === "进行中" || v === "施工中") return "inProgress";
  if (v === "in-review" || v === "inreview" || v === "待验收" || v === "待验") return "inReview";
  return v === "done" || v === "已完成" ? "done" : "backlog";
}

function liveCursorForTicket(state, ticketId) {
  var cursors = state.cursors || {};
  var target = "ticket:" + ticketId;
  var keys = Object.keys(cursors);
  for (var i = 0; i < keys.length; i += 1) {
    var c = cursors[keys[i]];
    if (c && (c.anchorId === target || c.ticketId === ticketId)) return c;
  }
  return null;
}
function renderTicketCard(state, t) {
  var cur = liveCursorForTicket(state, t.ticketId);
  return h("button", {
    key: t.ticketId, type: "button", className: "wb-ticket",
    "data-sel": state.selectedTicketId === t.ticketId ? "true" : "false",
    "data-cursor-anchor": "ticket:" + t.ticketId,
    title: (t.title || t.ticketId) + (t.roleId ? " (" + t.roleId + ")" : ""),
    onClick: function () { openMiniTicket(t.ticketId); },
  },
  h("span", { className: "wb-ticket-id" },
    h("span", { className: "wb-row", style: { gap: 4, flexWrap: "nowrap" } }, cur ? h("span", { className: "wb-status-dot" }) : null, t.ticketId),
    t.held ? h("span", { className: "wb-badge-warn" }, "⏸ 待开闸") : null,
    Array.isArray(t.unmetDeps) && t.unmetDeps.length ? h("span", { className: "wb-badge-warn" }, "⏳ 等 " + t.unmetDeps.join(",")) : null,
    t.reworkCount ? h("span", { className: "wb-badge-warn" }, "返工×" + t.reworkCount) : null),
  t.title && t.title !== t.ticketId ? h("span", { className: "wb-ticket-sub" }, t.title) : null,
  cur ? h("span", { className: "wb-ticket-sub", style: { color: C.ok } }, cur.action) : null);
}
function questionsBar(state) {
  var questions = Array.isArray(state.questions) ? state.questions : [];
  if (!questions.length || !state.boardQuestionsOpen) return null;
  var drafts = state.questionDrafts || {};
  var setDraft = function (qid, val) {
    var next = Object.assign({}, store.get().questionDrafts || {});
    next[qid] = val;
    store.set({ questionDrafts: next });
  };
  return h("div", { className: "wb-question-bar", "data-questions-bar": "true" },
    questions.map(function (q) {
      var draft = drafts[q.questionId] || "";
      return h("div", { key: q.questionId, style: { display: "grid", gap: 4 } },
        h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
          h("strong", { style: { fontSize: 11 } }, "🔔 " + (q.topic || "待裁决") + (q.ticketId ? " · " + q.ticketId : "")),
          h("span", { className: "wb-muted" }, q.questionId)),
        h("p", { className: "wb-muted", style: { color: C.text } }, q.question),
        Array.isArray(q.options) && q.options.length ? h("div", { className: "wb-row" },
          q.options.map(function (opt) {
            return h("button", { key: opt, type: "button", className: "wb-pill", onClick: function () { setDraft(q.questionId, opt); } }, opt);
          })) : null,
        h("div", { className: "wb-row" },
          h("input", {
            className: "wb-input", style: { flex: 1 }, value: draft, placeholder: "输入你的裁决，通知主控继续推进…",
            onChange: function (e) { setDraft(q.questionId, e.target.value); },
            onKeyDown: function (e) { if (e && e.key === "Enter" && String(draft).trim()) { resolveQuestion(q.questionId, draft); setDraft(q.questionId, ""); } },
          }),
          h("button", {
            type: "button", className: "wb-btn", "data-tone": "link",
            onClick: function () { if (String(draft).trim()) { resolveQuestion(q.questionId, draft); setDraft(q.questionId, ""); } },
          }, "批复")));
    }));
}
function boardBody(state) {
  var cols = [
    { key: "backlog", label: "待派" },
    { key: "inProgress", label: "施工中" },
    { key: "inReview", label: "待验" },
    { key: "done", label: "已完成" },
  ];
  var tickets = collectTickets(state);
  var heldCount = tickets.filter(function (t) { return t.held; }).length;
  var questions = Array.isArray(state.questions) ? state.questions : [];
  var selected = tickets.find(function (t) { return t.ticketId === state.selectedTicketId; }) || null;
  var groupByBp = state.boardGroupBy === "blueprint";
  var bpGroups = {};
  var bpNodesById = {};
  ((state.blueprint && state.blueprint.nodes) || []).forEach(function (n) { if (n && n.id) bpNodesById[n.id] = n; });
  tickets.forEach(function (t) {
    var k = t.nodeId || "quick";
    if (!bpGroups[k]) bpGroups[k] = [];
    bpGroups[k].push(t);
  });
  return h("div", { className: "wb-board-body", "data-board-body": "true", "data-cursor-anchor": "board" },
    h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
      h("div", { className: "wb-tabs" },
        tabBtn("四列", !groupByBp, function () { store.set({ boardGroupBy: "column" }); }),
        tabBtn("按蓝图分组", groupByBp, function () { store.set({ boardGroupBy: "blueprint" }); })),
      h("div", { className: "wb-row" },
        questions.length > 0 ? h("button", {
          type: "button", className: "wb-btn",
          onClick: function () { store.set({ boardQuestionsOpen: !state.boardQuestionsOpen }); },
        }, "🔔 待人类裁决 (" + questions.length + ")") : null,
        heldCount > 0 ? h("button", {
          type: "button", className: "wb-btn", "data-tone": "link", "data-release-all": "true",
          onClick: function () { releaseTickets(); },
        }, "▶ 全部开闸 (" + heldCount + ")") : null)),
    questionsBar(state),
    groupByBp
      ? h("div", { style: { display: "grid", gap: 6 } }, Object.keys(bpGroups).map(function (nid) {
        var bpNode = bpNodesById[nid];
        var groupLabel = nid === "quick" ? "轻量直派 (quick)" : (bpNode ? (bpNode.title + " (" + nid + ")") : ("蓝图节点：" + nid));
        return h("div", { key: nid, className: "wb-card" },
          h("div", { className: "wb-col-title" }, groupLabel),
          bpGroups[nid].map(function (t) { return renderTicketCard(state, t); }));
      }))
      : h("div", { className: "wb-board" }, cols.map(function (col) {
        var list = tickets.filter(function (t) { return columnOf(t) === col.key; });
        return h("div", { key: col.key, className: "wb-col", "data-cursor-anchor": "col:" + col.key },
          h("div", { className: "wb-col-title" }, col.label + " (" + list.length + ")"),
          list.map(function (t) { return renderTicketCard(state, t); }));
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
