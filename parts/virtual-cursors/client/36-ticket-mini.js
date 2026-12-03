/* Draggable floating Ticket Mini-Window with 4 live tabs and prefixed append-and-steer. */
var MINI_PRESETS = ["用户追加", "紧急纠偏", "范围调整", "验收补充"];
var COL_LABELS = { backlog: "待派", "in-progress": "施工中", inProgress: "施工中", "in-review": "待验", inReview: "待验", done: "已完成" };

function startDragMini(pos, ev) {
  if (ev && ev.button !== 0) return;
  var live = store.get().miniTicket;
  if (live && live.maximized === true) return;
  var sx = ev.clientX;
  var sy = ev.clientY;
  var ox = pos.x;
  var oy = pos.y;
  var move = function (e) {
    var cur = store.get().miniTicket;
    if (!cur) return;
    var vp = viewport();
    var nx = Math.max(8, Math.min(vp.w - 300, ox + (e.clientX - sx)));
    var ny = Math.max(8, Math.min(vp.h - 200, oy + (e.clientY - sy)));
    store.set({ miniTicket: Object.assign({}, cur, { pos: { x: nx, y: ny } }) });
  };
  var up = function () {
    if (typeof window !== "undefined") {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
}

function miniTabContent(mt) {
  if (mt.loading && !mt.data) return h("p", { className: "wb-muted" }, "正在读取工单原文与实时动态…");
  if (mt.error && !mt.data) return h("p", { className: "wb-muted", style: { color: C.danger } }, mt.error);
  var d = mt.data || {};
  if (mt.tab === "ticket") return h("pre", { className: "wb-mini-pre" }, d.ticketMd || "（暂无工单正文）");
  if (mt.tab === "guide") return h("pre", { className: "wb-mini-pre" }, d.usageGuideMd || "（执行代理尚未提交 usage-guide.md）");
  if (mt.tab === "review") return h("pre", { className: "wb-mini-pre" }, d.reviewMd || "（黑盒 QA 尚未提交 review.md）");

  var liveFeed = Array.isArray(d.liveFeed) ? d.liveFeed.slice().reverse() : [];
  var timeline = Array.isArray(d.timeline) ? d.timeline.slice().reverse() : [];
  if (!liveFeed.length && !timeline.length) return h("p", { className: "wb-muted" }, "暂无实时工具调用或历史流转事件。");
  return h("div", { style: { display: "grid", gap: 6 } },
    liveFeed.map(function (item, idx) {
      return h("div", { key: "lf-" + idx, className: "wb-event" },
        h("span", { style: { flexShrink: 0, opacity: 0.7 } }, tsLabel(item.at)),
        h("span", null, h("b", null, item.tool || "工具"), " · " + (item.summary || item.phase)));
    }),
    timeline.map(function (ev, idx) {
      return h("div", { key: ev.id || ("tl-" + idx), className: "wb-event" },
        h("span", { style: { flexShrink: 0, opacity: 0.7 } }, tsLabel(ev.recordedAt || ev.at)),
        h("span", null, h("b", null, ev.actor || "系统"), " · " + (ev.summary || ev.topic)));
    }));
}

function ticketMiniWindow(state) {
  var mt = state.miniTicket;
  if (!mt) return null;
  var setMt = function (patch) {
    var cur = store.get().miniTicket;
    if (cur) store.set({ miniTicket: Object.assign({}, cur, patch) });
  };
  var d = mt.data || {};
  var meta = d.meta || {};
  var colLabel = COL_LABELS[d.column] || "工单";
  var effPrefix = String(mt.customPrefix || "").trim() || mt.prefix || "用户追加";
  var submitAppend = function () {
    if (!String(mt.note || "").trim() || mt.sending) return;
    setMt({ sending: true });
    interveneTicket(mt.ticketId, mt.note, effPrefix, function (ok) {
      setMt(ok ? { sending: false, note: "" } : { sending: false });
    });
  };
  var pos = mt.pos || { x: 180, y: 96 };
  var maxed = mt.maximized === true;
  var miniStyle = maxed
    ? {
      left: "16px", top: "52px", width: "calc(100vw - 32px)", height: "calc(100vh - 68px)",
      maxHeight: "none", zIndex: (state.zTop || Z_BASE) + 20,
    }
    : { left: pos.x + "px", top: pos.y + "px", zIndex: (state.zTop || Z_BASE) + 20 };

  return h("div", {
    className: "wb-mini", "data-dsh-ticket-mini": "true", "data-ticket-id": mt.ticketId,
    "data-maximized": maxed ? "true" : "false",
    style: miniStyle,
  },
  h("div", { className: "wb-mini-head", onPointerDown: function (e) { startDragMini(pos, e); } },
    h("div", { className: "wb-row", style: { minWidth: 0 } },
      h("strong", { style: { fontSize: 12.5 } }, mt.ticketId),
      h("span", { className: "wb-chip" }, colLabel),
      meta.slotId ? h("span", { className: "wb-muted" }, meta.slotId) : null,
      meta.reworkCount ? h("span", { className: "wb-badge-warn" }, "返工×" + meta.reworkCount) : null),
    h("div", { className: "wb-panel-actions" },
      h("button", {
        type: "button", className: "wb-icon-btn", "data-mini-maximize": "true",
        "aria-pressed": maxed ? "true" : "false",
        title: maxed ? "还原小窗" : "一键铺满阅读工单长报告",
        onClick: function () { setMt({ maximized: !maxed }); },
      }, maxed ? "⤡" : "⤢"),
      h("button", { type: "button", className: "wb-icon-btn", title: "刷新", onClick: function () { fetchTicketDetail(mt.ticketId); } }, "↻"),
      h("button", { type: "button", className: "wb-icon-btn", title: "关闭 (Esc)", "aria-label": "关闭工单小窗", onClick: closeMiniTicket }, "×"))),
  h("div", { className: "wb-mini-tabs" },
    tabBtn("实时动态", mt.tab === "feed", function () { setMt({ tab: "feed" }); }),
    tabBtn("工单正文", mt.tab === "ticket", function () { setMt({ tab: "ticket" }); }),
    tabBtn("使用说明", mt.tab === "guide", function () { setMt({ tab: "guide" }); }),
    tabBtn("验收报告", mt.tab === "review", function () { setMt({ tab: "review" }); })),
  h("div", { className: "wb-mini-body" }, miniTabContent(mt)),
  h("div", { className: "wb-mini-foot" },
    h("div", { className: "wb-prefix-pills" },
      MINI_PRESETS.map(function (p) {
        var active = !mt.customPrefix && mt.prefix === p;
        return h("button", {
          key: p, type: "button", className: "wb-pill", "data-active": active ? "true" : "false",
          onClick: function () { setMt({ prefix: p, customPrefix: "" }); },
        }, p);
      }),
      h("input", {
        className: "wb-input", style: { width: 92, padding: "2px 6px", fontSize: 11 },
        value: mt.customPrefix || "", placeholder: "自定义前缀",
        onChange: function (e) { setMt({ customPrefix: e.target.value }); },
      })),
    h("div", { className: "wb-row" },
      h("span", { className: "wb-muted", style: { fontWeight: 600, color: C.link } }, "[" + effPrefix + "]"),
      h("input", {
        className: "wb-input", style: { flex: 1 }, value: mt.note || "",
        placeholder: "追加需求或纠偏，回车写盘并实时推给在跑 Worker…",
        onChange: function (e) { setMt({ note: e.target.value }); },
        onKeyDown: function (e) { if (e && e.key === "Enter") submitAppend(); },
      }),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link",
        disabled: mt.sending ? true : undefined,
        onClick: submitAppend,
      }, mt.sending ? "推送中…" : "追加并推送"))));
}
