/* Draggable floating Ticket Mini-Window with 4 live tabs and prefixed append-and-steer. */
var MINI_PRESETS = ["用户追加", "紧急纠偏", "范围调整", "验收补充"];
var COL_LABELS = { backlog: "待派", "in-progress": "施工中", inProgress: "施工中", "in-review": "待验", inReview: "待验", done: "已完成" };

function bindMiniPointer(move, up) {
  if (typeof window === "undefined" || !window.addEventListener) return;
  var end = function () {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    window.removeEventListener("blur", end);
    if (typeof up === "function") up();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("blur", end);
}

function toggleMiniMaximize(mt) {
  var cur = store.get().miniTicket || mt;
  if (!cur) return;
  if (cur.maximized) {
    var vp = viewport();
    var rSize = cur.prevSize || cur.size || null;
    var rPos = cur.prevPos || cur.pos || { x: 180, y: 96 };
    var nx = Math.max(8, Math.min(vp.w - Math.min(360, (rSize && rSize.w) || 360) - 8, rPos.x));
    var ny = Math.max(TOP_SAFE_Y, Math.min(vp.h - 140, rPos.y));
    store.set({ miniTicket: Object.assign({}, cur, { maximized: false, pos: { x: nx, y: ny }, size: rSize, prevPos: null, prevSize: null }) });
  } else {
    store.set({ miniTicket: Object.assign({}, cur, { maximized: true, prevPos: cur.pos || null, prevSize: cur.size || null }) });
  }
}

function startDragMini(pos, ev) {
  if (!ev || (ev.button !== undefined && ev.button !== 0)) return;
  if (ev.target && typeof ev.target.closest === "function" && ev.target.closest("button")) return;
  var live = store.get().miniTicket;
  if (live && live.maximized === true) return;
  var sx = ev.clientX, sy = ev.clientY, ox = pos.x, oy = pos.y;
  bindMiniPointer(function (e) {
    var cur = store.get().miniTicket;
    if (!cur) return;
    var vp = viewport();
    var minW = Math.min(300, (cur.size && cur.size.w) || 300);
    var nx = Math.max(8, Math.min(vp.w - minW, ox + (e.clientX - sx)));
    var ny = Math.max(TOP_SAFE_Y, Math.min(vp.h - 140, oy + (e.clientY - sy)));
    store.set({ miniTicket: Object.assign({}, cur, { pos: { x: nx, y: ny } }) });
  });
}

function startResizeMini(mt, ev) {
  if (!ev || (ev.button !== undefined && ev.button !== 0) || typeof window === "undefined" || !window.addEventListener) return;
  if (typeof ev.stopPropagation === "function") ev.stopPropagation();
  if (typeof ev.preventDefault === "function") ev.preventDefault();
  var vp = viewport();
  var box = !mt.size && ev.currentTarget && ev.currentTarget.parentElement && typeof ev.currentTarget.parentElement.getBoundingClientRect === "function"
    ? ev.currentTarget.parentElement.getBoundingClientRect() : null;
  var ow = (mt.size && mt.size.w) || (mt.maximized ? vp.w - 32 : (box && box.width)) || 520;
  var oh = (mt.size && mt.size.h) || (mt.maximized ? vp.h - 68 : (box && box.height)) || 480;
  var basePos = mt.maximized ? { x: 16, y: 52 } : (mt.pos || { x: 180, y: 96 });
  var sx = ev.clientX, sy = ev.clientY;
  store.set({ miniTicket: Object.assign({}, mt, { pos: basePos, size: { w: ow, h: oh }, maximized: false, resizing: true }) });
  bindMiniPointer(
    function (e) {
      var cur = store.get().miniTicket;
      if (!cur) return;
      var curVp = viewport();
      var nw = Math.max(360, Math.min(curVp.w - basePos.x - 8, ow + (e.clientX - sx)));
      var nh = Math.max(260, Math.min(curVp.h - basePos.y - 8, oh + (e.clientY - sy)));
      store.set({
        miniTicket: Object.assign({}, cur, { pos: basePos, size: { w: Math.round(nw), h: Math.round(nh) }, maximized: false, resizing: true }),
      });
    },
    function () {
      var cur = store.get().miniTicket;
      if (cur) store.set({ miniTicket: Object.assign({}, cur, { resizing: false }) });
    }
  );
}

function miniTabContent(mt, state) {
  if (mt.tab === "chat" && typeof roleChatView === "function") {
    var setMt = function (patch) {
      var cur = store.get().miniTicket;
      if (!cur) return;
      var next = Object.assign({}, cur);
      if (Object.prototype.hasOwnProperty.call(patch, "draft")) next.chatDraft = patch.draft;
      if (Object.prototype.hasOwnProperty.call(patch, "sendTarget")) next.chatTarget = patch.sendTarget;
      if (Object.prototype.hasOwnProperty.call(patch, "sending")) next.chatSending = patch.sending;
      store.set({ miniTicket: next });
    };
    return roleChatView(state, {
      target: "@" + mt.ticketId, ticketId: mt.ticketId, label: mt.ticketId,
      draft: mt.chatDraft || "", sendTarget: mt.chatTarget || ("@" + mt.ticketId),
      sending: !!mt.chatSending, onPatch: setMt
    });
  }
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
  var tk = (state.tickets || []).find(function (x) { return x && x.ticketId === mt.ticketId; }) || {};
  var tkRole = tk.assigneeRole || tk.roleId || meta.assigneeRole || meta.roleId || "";
  var tkSid = meta.workerSessionId || "";
  var colLabel = COL_LABELS[d.column] || "工单";
  var canRework = d.column === "in-review" || d.column === "done";
  var effPrefix = String(mt.customPrefix || "").trim() || mt.prefix || "用户追加";
  var submitAppend = function () {
    if (!String(mt.note || "").trim() || mt.sending) return;
    setMt({ sending: true });
    interveneTicket(mt.ticketId, mt.note, effPrefix, function (ok) {
      setMt(ok ? { sending: false, note: "" } : { sending: false });
    });
  };
  var submitRework = function () {
    if (!String(mt.note || "").trim() || mt.sending) return;
    setMt({ sending: true });
    reworkTicket(mt.ticketId, mt.note, function (ok) {
      setMt(ok ? { sending: false, note: "" } : { sending: false });
    });
  };
  var pos = mt.pos || { x: 180, y: 96 };
  var maxed = mt.maximized === true;
  var miniStyle = maxed
    ? {
      left: "16px", top: "52px", width: "calc(100vw - 32px)", height: "calc(100vh - 68px)",
      maxHeight: "none", zIndex: 930,
    }
    : Object.assign(
      { left: pos.x + "px", top: pos.y + "px", zIndex: 930 },
      mt.size ? { width: mt.size.w + "px", height: mt.size.h + "px", maxHeight: "none" } : null
    );

  return h("div", {
    className: "wb-mini", "data-dsh-ticket-mini": "true", "data-ticket-id": mt.ticketId,
    "data-maximized": maxed ? "true" : "false",
    "data-resize": mt.resizing ? "true" : "false",
    style: miniStyle,
  },
  h("div", {
    className: "wb-mini-head",
    onDoubleClick: function () { toggleMiniMaximize(mt); },
    onPointerDown: function (e) { startDragMini(pos, e); },
  },
    h("div", { className: "wb-row", style: { minWidth: 0 } },
      h("strong", { style: { fontSize: 12.5 } }, mt.ticketId),
      h("span", { className: "wb-chip" }, colLabel),
      meta.slotId ? h("span", { className: "wb-muted" }, meta.slotId) : null,
      meta.reworkCount ? h("span", { className: "wb-badge-warn" }, "返工×" + meta.reworkCount) : null),
    h("div", { className: "wb-panel-actions" },
      typeof renderRecycleButton === "function" ? renderRecycleButton({ ticketId: mt.ticketId, roleKey: tkRole, sessionId: tkSid }) : null,
      h("button", {
        type: "button", className: "wb-icon-btn", "data-mini-maximize": "true",
        "aria-pressed": maxed ? "true" : "false",
        title: maxed ? "还原小窗" : "一键铺满阅读工单长报告",
        onClick: function () { toggleMiniMaximize(mt); },
      }, maxed ? "⤡" : "⤢"),
      h("button", { type: "button", className: "wb-icon-btn", title: "刷新", onClick: function () { fetchTicketDetail(mt.ticketId); } }, "↻"),
      h("button", { type: "button", className: "wb-icon-btn", title: "关闭 (Esc)", "aria-label": "关闭工单小窗", onClick: closeMiniTicket }, "×"))),
  typeof renderTelemetryPill === "function" ? renderTelemetryPill(state, tkRole, mt.ticketId, tkSid) : null,
  h("div", { className: "wb-mini-tabs" },
    tabBtn("💬 双向对话", mt.tab === "chat", function () { setMt({ tab: "chat" }); }),
    tabBtn("📋 实时动态", mt.tab === "feed" || !mt.tab, function () { setMt({ tab: "feed" }); }),
    tabBtn("工单正文", mt.tab === "ticket", function () { setMt({ tab: "ticket" }); }),
    tabBtn("使用说明", mt.tab === "guide", function () { setMt({ tab: "guide" }); }),
    tabBtn("验收报告", mt.tab === "review", function () { setMt({ tab: "review" }); })),
  h("div", { className: "wb-mini-body", style: mt.tab === "chat" ? { display: "flex", flexDirection: "column", overflow: "hidden" } : undefined }, miniTabContent(mt, state)),
  mt.tab === "chat" ? null : h("div", { className: "wb-mini-foot" },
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
        onKeyDown: function (e) { if (e && e.key === "Enter" && !isImeComposing(e)) submitAppend(); },
      }),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link",
        disabled: mt.sending ? true : undefined,
        onClick: submitAppend,
      }, mt.sending ? "推送中…" : "追加并推送"),
      canRework ? h("button", {
        type: "button", className: "wb-btn", "data-mini-rework": "true",
        disabled: mt.sending ? true : undefined,
        onClick: submitRework,
      }, "↩ 打回返工") : null,
      h("button", {
        type: "button", className: "wb-btn", "data-mini-jump-coordinator": "true",
        title: "收起小窗与遮挡浮窗，回到主控（内置会话或外部客户端窗口）",
        onClick: function () { jumpToCoordinator({ fromAuto: false }); },
      }, "↗ 回到主控"))),
  h("div", {
    className: "wb-resize", "data-mini-resize": "true", title: "拖拽缩放",
    onPointerDown: function (e) { startResizeMini(mt, e); },
  }));
}
