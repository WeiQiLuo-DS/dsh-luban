/* Panel bodies: preview, blueprint & scratchpad, task board, activity stream, settings. */
function emptyState(icon, title, desc) {
  return h("div", { className: "wb-empty" },
    h("span", { className: "wb-empty-icon" }, icon), h("span", { className: "wb-empty-title" }, title), h("span", { className: "wb-muted" }, desc));
}
function tabBtn(label, active, onClick) {
  return h("button", { type: "button", className: "wb-tab", "data-active": active ? "true" : "false", onClick: onClick }, label);
}
function isImagePath(p) { return /\.(png|jpe?g|gif|webp|svg)$/i.test(String(p || "")); }
function safeLinkHref(raw) {
  var s = String(raw || "").trim();
  if (!s) return "#";
  return /^(?:javascript|data|vbscript):/i.test(s.replace(/[\u0000-\u0020]+/g, "")) ? "#" : s;
}
function renderMarkdownLinks(text) {
  var s = String(text || "");
  var re = /\[([^\]]+)\]\(([^)]+)\)/g;
  var out = [];
  var last = 0;
  var m;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) out.push(s.slice(last, m.index));
    var href = safeLinkHref(m[2]);
    out.push(href === "#" ? m[1] : h("a", { key: "ml-" + m.index, href: href, target: "_blank", rel: "noreferrer", style: { color: C.link } }, m[1]));
    last = re.lastIndex;
  }
  if (!out.length) return s;
  if (last < s.length) out.push(s.slice(last));
  return out;
}
var EVENT_ACTION_LABELS = {
  "ticket.dispatched": "派单", "ticket.started": "开工", "ticket.released": "开闸", "ticket.submitted": "交卷",
  "ticket.completed": "结单", "ticket.reworked": "返工", "ticket.intervene": "插话", "qa.reviewed": "验收",
  "plan.drafted": "草稿", "blueprint.updated": "蓝图", "preview.updated": "沙盘", "preview.approved": "定稿",
  "question.opened": "待裁决", "question.resolved": "已裁决", "worktree.merged": "合入", "worktree.conflict": "冲突",
  "agent.sync": "同步", "mobile.updated": "移动伴侣", "dropin.changed": "热零件", "remote.updated": "远控"
};
function humanizeEventText(ev) {
  if (!ev) return "系统事件";
  var rawKind = String(ev.kind || ev.event || "").trim();
  var rawSummary = String(ev.summary || "").trim();
  var label = EVENT_ACTION_LABELS[rawKind] || "";
  if (!rawSummary || rawSummary === rawKind) return label || rawKind || "系统事件";
  return label && rawSummary.indexOf(label) < 0 ? ("[" + label + "] " + rawSummary) : rawSummary;
}
function safeFrameUrl(raw) {
  var s = String(raw || "").trim();
  if (!s) return "";
  var c = s.replace(/[\u0000-\u0020]+/g, "");
  if (/^https?:\/\//i.test(c) || /^\/(?!\/)/.test(c) || /^\.\.?\//.test(c)) return s;
  if (/^[a-z0-9+.-]+:/i.test(c) || /^\/\//.test(c)) return "";
  return s;
}
function previewSrcFor(v) {
  var u = v && v.url ? String(v.url).trim() : "";
  if (u) return safeFrameUrl(u) || "about:blank";
  var fp = v && v.filePath ? String(v.filePath) : "";
  if (/^https?:\/\//i.test(fp)) return safeFrameUrl(fp) || "about:blank";
  if (/^[a-z0-9+.-]+:/i.test(fp.replace(/[\u0000-\u0020]+/g, ""))) return "about:blank";
  return withContextQuery(URLS.preview + "/" + encodeURIComponent((v && v.versionId) || "") + "/");
}
function previewBox(v, frameCls) {
  var src = previewSrcFor(v);
  var rawRef = String((v && (v.url || v.filePath)) || "");
  if (/\.(mp4|webm)(\?|#|$)/i.test(rawRef)) {
    return h("video", { src: src, controls: true, playsInline: true, style: { width: "100%", height: "100%", background: "#000" } });
  }
  return isImagePath(v.filePath || v.url)
    ? h("img", { src: src, alt: v.label || v.versionId, className: "wb-preview-img" })
    : h("iframe", { src: src, title: v.label || v.versionId, className: frameCls || "wb-preview-frame", sandbox: "allow-scripts allow-forms allow-same-origin allow-modals allow-popups" });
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
          h("button", {
            type: "button", className: "wb-btn", "data-preview-feedback-btn": "true",
            onClick: function () { store.set({ previewFeedbackOpen: !state.previewFeedbackOpen }); },
          }, "↩ 提意见"),
          h("button", {
            type: "button", className: "wb-btn", "data-preview-jump-coordinator": "true",
            title: "收起遮挡浮窗并回到主控（内置会话或外部客户端窗口）",
            onClick: function () { jumpToCoordinator({ fromAuto: false }); },
          }, "↗ 回到主控"),
          h("button", {
            type: "button", className: "wb-btn", "data-preview-auto-jump": "true",
            "data-active": state.autoJumpCoordinator ? "true" : "false",
            title: "开启后，拍板定稿或发送意见成功即自动回到主控",
            onClick: function () { toggleAutoJumpCoordinator(); },
          }, "⇄ 自动跳回：" + (state.autoJumpCoordinator ? "开" : "关")),
          versions.length >= 2 ? tabBtn("单版", !compareMode, function () { store.set({ previewMode: "single" }); }) : null,
          versions.length >= 2 ? tabBtn("对比", compareMode, function () {
            store.set({ previewMode: "compare", compareLeftId: state.compareLeftId || versions[0].versionId, compareRightId: state.compareRightId || active.versionId });
          }) : null)),
      state.previewFeedbackOpen ? h("div", { className: "wb-row" },
        h("input", {
          className: "wb-input", style: { flex: 1 }, "data-preview-feedback-input": "true",
          value: state.previewFeedbackText || "", placeholder: "对当前原型哪儿不满意或要改？回车发给主控…",
          onChange: function (e) { store.set({ previewFeedbackText: e.target.value }); },
          onKeyDown: function (e) {
            if (e && e.key === "Enter" && !isImeComposing(e) && String(state.previewFeedbackText || "").trim()) {
              sendPreviewFeedback(active.versionId, state.previewFeedbackText);
            }
          },
        }),
        h("button", {
          type: "button", className: "wb-btn", "data-tone": "link",
          onClick: function () {
            if (String(state.previewFeedbackText || "").trim()) sendPreviewFeedback(active.versionId, state.previewFeedbackText);
          },
        }, "发送给主控")) : null,
      !compareMode ? h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { className: "wb-muted" }, active.filePath),
        h("a", { href: safeLinkHref(src), target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 11 } }, "新窗口打开 ↗")) : null,
      compareMode
        ? h("div", { className: "wb-compare-grid", "data-preview-compare": "true" },
          [
            { key: "left", ver: leftV, field: "compareLeftId" },
            { key: "right", ver: rightV, field: "compareRightId" }
          ].map(function (slot) {
            return h("div", { key: slot.key, className: "wb-compare-cell" },
              h("select", {
                className: "wb-input", value: slot.ver.versionId,
                onChange: function (e) { var p = {}; p[slot.field] = e.target.value; store.set(p); }
              }, versions.map(function (v) { return h("option", { key: v.versionId, value: v.versionId }, v.label || v.versionId); })),
              previewBox(slot.ver, "wb-preview-frame"));
          }))
        : previewBox(active, "wb-preview-frame"));
  }
  var p = state.preview;
  if (p && (p.url || p.path)) {
    return h("div", { className: "wb-card", "data-cursor-anchor": "preview" },
      h("h4", { className: "wb-card-title" }, "定稿原型：" + (p.label || "未命名")),
      h("a", { href: safeLinkHref(p.url || p.path), target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 12, wordBreak: "break-all" } }, p.url || p.path),
      p.note ? h("p", { className: "wb-muted" }, renderMarkdownLinks(p.note)) : null);
  }
  return h("div", { "data-cursor-anchor": "preview" },
    emptyState("🏔", "原型沙盘", "还没有定稿原型。让主控代理注册 HTML / 图片 / Markdown 后，会在这里直接交互预览。"));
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
  var roleTag = t.roleId ? String(t.roleId).replace(/^worker\./, "") : "";
  return h("div", {
    key: t.ticketId, role: "button", tabIndex: 0, className: "wb-ticket",
    "data-sel": state.selectedTicketId === t.ticketId ? "true" : "false",
    "data-role": t.roleId || "worker.dev",
    "data-cursor-anchor": "ticket:" + t.ticketId,
    title: (t.title || t.ticketId) + (t.roleId ? " (" + t.roleId + ")" : ""),
    onClick: function () { openMiniTicket(t.ticketId); },
    onKeyDown: function (e) { if (e && (e.key === "Enter" || e.key === " ")) { if (e.preventDefault) e.preventDefault(); openMiniTicket(t.ticketId); } }
  },
  h("span", { className: "wb-ticket-id" },
    h("span", { className: "wb-row", style: { gap: 5, flexWrap: "nowrap", minWidth: 0 } },
      cur ? h("span", { className: "wb-status-dot" }) : null,
      h("span", { className: "wb-ticket-code" }, t.ticketId),
      roleTag ? h("span", { className: "wb-ticket-role" }, roleTag) : null),
    h("span", { className: "wb-row", style: { gap: 4, flexWrap: "nowrap" } },
      typeof offpeakUrgentBtn === "function" ? offpeakUrgentBtn(state, t) : null,
      t.held ? h("span", { className: "wb-badge-warn" }, "⏸ 待开闸") : null,
      Array.isArray(t.unmetDeps) && t.unmetDeps.length ? h("span", { className: "wb-badge-warn" }, "⏳ 等 " + t.unmetDeps.join(",")) : null,
      t.reworkCount ? h("span", { className: "wb-badge-warn" }, "返工×" + t.reworkCount) : null)),
  t.title && t.title !== t.ticketId ? h("span", { className: "wb-ticket-sub wb-ticket-title" }, t.title) : null,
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
            onKeyDown: function (e) {
              if (e && e.key === "Enter" && !isImeComposing(e) && String(draft).trim()) {
                resolveQuestion(q.questionId, draft, function (ok) { if (ok) setDraft(q.questionId, ""); });
              }
            },
          }),
          h("button", {
            type: "button", className: "wb-btn", "data-tone": "link",
            onClick: function () {
              if (String(draft).trim()) {
                resolveQuestion(q.questionId, draft, function (ok) { if (ok) setDraft(q.questionId, ""); });
              }
            },
          }, "批复")));
    }));
}
function boardBody(state) {
  var cols = [{ key: "backlog", label: "待派" }, { key: "inProgress", label: "施工中" }, { key: "inReview", label: "待验" }, { key: "done", label: "已完成" }];
  var tickets = collectTickets(state);
  var heldCount = tickets.filter(function (t) { return t.held; }).length;
  var questions = Array.isArray(state.questions) ? state.questions : [];
  var groupByBp = state.boardGroupBy === "blueprint";
  var bpGroups = {};
  var bpNodesById = {};
  ((state.blueprint && state.blueprint.nodes) || []).forEach(function (n) { if (n && n.id) bpNodesById[n.id] = n; });
  tickets.forEach(function (t) { var k = t.nodeId || "quick"; if (!bpGroups[k]) bpGroups[k] = []; bpGroups[k].push(t); });
  return h("div", { className: "wb-board-body", "data-board-body": "true", "data-cursor-anchor": "board" },
    h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
      h("div", { className: "wb-tabs" },
        tabBtn("四列", !groupByBp, function () { store.set({ boardGroupBy: "column" }); }),
        tabBtn("按蓝图分组", groupByBp, function () { store.set({ boardGroupBy: "blueprint" }); })),
      h("div", { className: "wb-row" },
        typeof offpeakBoardChip === "function" ? offpeakBoardChip(state) : null,
        questions.length > 0 ? h("button", { type: "button", className: "wb-btn", onClick: function () { store.set({ boardQuestionsOpen: !state.boardQuestionsOpen }); } }, "🔔 待人类裁决 (" + questions.length + ")") : null,
        heldCount > 0 ? h("button", { type: "button", className: "wb-btn", "data-tone": "link", "data-release-all": "true", onClick: function () { releaseTickets(); } }, "▶ 全部开闸 (" + heldCount + ")") : null)),
    typeof fleetMiniBar === "function" ? fleetMiniBar(state) : null,
    questionsBar(state),
    groupByBp
      ? h("div", { style: { display: "grid", gap: 6 } }, Object.keys(bpGroups).map(function (nid) {
        var bpNode = bpNodesById[nid];
        var groupLabel = nid === "quick" ? "轻量直派 (quick)" : (bpNode ? (bpNode.title + " (" + nid + ")") : ("蓝图节点：" + nid));
        return h("div", { key: nid, className: "wb-card" }, h("div", { className: "wb-col-title" }, groupLabel), bpGroups[nid].map(function (t) { return renderTicketCard(state, t); }));
      }))
      : h("div", { className: "wb-board" }, cols.map(function (col) {
        var list = tickets.filter(function (t) { return columnOf(t) === col.key; });
        return h("div", { key: col.key, className: "wb-col", "data-col": col.key, "data-empty": list.length === 0 ? "true" : "false", "data-cursor-anchor": "col:" + col.key },
          h("div", { className: "wb-col-title" }, col.label + " (" + list.length + ")"),
          list.map(function (t) { return renderTicketCard(state, t); }));
      })),
    tickets.length
      ? h("p", { className: "wb-muted" }, "点击任意工单卡片原地弹出小窗，可看实时动态并带前缀实时干预。")
      : emptyState("📋", "看板还是空的", "主控派单后（支持一步快单或蓝图正式单），工单会自动出现在四列里。"));
}

function eventsBody(state, panelRect) {
  if (typeof fleetStreamBody === "function") return fleetStreamBody(state, panelRect);
  if (!state.events.length) return emptyState("⚡", "后台动作的「透明玻璃窗」", "多个角色并行施工或 QA 验收时，这里实时滚屏播报，绝不黑箱。");
  return h("div", { style: { display: "grid", gap: 4 }, "data-cursor-anchor": "events" }, state.events.slice(0, 40).map(function (ev, i) {
    return h("div", { key: ev.id || i, className: "wb-event" },
      h("span", { style: { flexShrink: 0, opacity: 0.7 } }, tsLabel(ev.at)),
      h("span", null, h("b", null, ev.actor || "系统"), " · " + humanizeEventText(ev)));
  }));
}

function settingsBody(state) {
  return h("div", { style: { display: "grid", gap: 10 } },
    h("div", { className: "wb-card" }, h("h4", { className: "wb-card-title" }, "⚙ 设置与零件"),
      h("p", { className: "wb-muted" }, "与 DSH 原生「设置 → 工作台」是同一套开关：停用零件会同步从原生工具表注销（0 残留）。")),
    controlsBody(state, true));
}

function pluginPanelBody(id) {
  var spec = panelSpec(id);
  var rawUrl = spec && typeof spec.entryUrl === "string" ? spec.entryUrl.trim() : "";
  if (rawUrl) {
    var fullUrl = /^\/(?!\/)/.test(rawUrl)
      ? withContextQuery(rawUrl.indexOf(API) === 0 ? rawUrl : (API + rawUrl))
      : safeFrameUrl(rawUrl);
    if (fullUrl) {
      return h("iframe", { src: fullUrl, title: (spec && spec.title) || id, className: "wb-preview-frame wb-plugin-frame", "data-plugin-frame": id, sandbox: "allow-scripts allow-forms allow-same-origin allow-popups" });
    }
  }
  var view = spec && spec.view;
  if (view && typeof view.html === "string" && view.html.trim()) {
    return h("iframe", { srcDoc: view.html, title: (spec && spec.title) || id, className: "wb-preview-frame wb-plugin-frame", "data-plugin-srcdoc": id, sandbox: "allow-scripts" });
  }
  if (view && typeof view.text === "string" && view.text.trim()) return h("pre", { className: "wb-mini-pre", "data-plugin-text": id }, view.text);
  return h("p", { className: "wb-muted" }, "该外来面板尚未提供前端渲染器，但事件与状态已接入。");
}

function panelBody(id, state, panelRect) {
  if (id === "prototype-preview") return previewBody(state);
  if (id === "blueprint") return blueprintBody(state);
  if (id === "task-board") return boardBody(state);
  if (id === "activity-stream") return eventsBody(state, panelRect);
  if (id === "client-bridge") return clientBridgeBody(state, false);
  if (id === "remote-commander") return remoteCommanderBody(state, false);
  if (id === SETTINGS_PANEL.id) return settingsBody(state);
  return pluginPanelBody(id);
}
