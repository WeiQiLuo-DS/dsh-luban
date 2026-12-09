/* Role-aware real-time off-peak dispatch gate controls (Settings card, Task Board chip & urgent bypass). */
function postOffpeak(body, noticeMsg) {
  store.set({ busyId: "__offpeak__", notice: "" });
  return postJson(withContextQuery(API + "/offpeak"), body || {}).then(function (res) {
    var nextPatch = { busyId: null };
    if (res && res.offpeak && typeof res.offpeak === "object") nextPatch.offpeak = res.offpeak;
    if (noticeMsg) nextPatch.notice = noticeMsg;
    store.set(nextPatch);
    loadState();
    return res;
  }).catch(function (err) {
    store.set({ busyId: null, notice: "峰谷调度操作失败：" + String((err && err.message) || err) });
  });
}

function formatOffpeakMs(ms) {
  if (typeof ms !== "number" || !isFinite(ms) || ms <= 0) return "<1分";
  var totalMin = Math.ceil(ms / 60000);
  if (totalMin < 60) return totalMin + "分";
  var h = Math.floor(totalMin / 60);
  var m = totalMin % 60;
  return h + "小时" + (m ? m + "分" : "");
}

function offpeakBadgeMeta(op) {
  var st = op && op.status ? String(op.status) : "off";
  var sw = op && typeof op.msUntilSwitch === "number" ? " · 剩 " + formatOffpeakMs(op.msUntilSwitch) : "";
  if (st === "offpeak") {
    return { text: "🌙 谷价 5 折 · 自动开闸" + sw, bg: "rgba(22,163,74,.12)", fg: C.ok, bd: "rgba(22,163,74,.3)" };
  }
  if (st === "peak") {
    return { text: "☀️ 峰时待机" + sw + "后开闸", bg: "rgba(217,119,6,.12)", fg: C.warn, bd: "rgba(217,119,6,.32)" };
  }
  if (st === "buffer") {
    return { text: "⏳ 谷时防漂移缓冲中", bg: "rgba(51,112,255,.12)", fg: C.link, bd: "rgba(51,112,255,.28)" };
  }
  if (st === "flat") {
    return { text: "✓ 当前 Worker 非分时计价 · 不受限", bg: "rgba(100,116,139,.1)", fg: C.muted, bd: "rgba(100,116,139,.25)" };
  }
  if (st === "unavailable") {
    return { text: "⚠ 实时峰谷未拉取 · 已安全暂缓", bg: "rgba(220,38,38,.1)", fg: C.danger, bd: "rgba(220,38,38,.3)" };
  }
  return { text: "⏸ 峰谷闸门：已关闭", bg: C.bgSoft, fg: C.muted, bd: C.border };
}

function offpeakStatusPill(op) {
  var m = offpeakBadgeMeta(op);
  return h("span", {
    className: "wb-pill",
    "data-offpeak-status": (op && op.status) || "off",
    style: { background: m.bg, color: m.fg, borderColor: m.bd, fontWeight: 600 },
  }, m.text);
}

function offpeakSettingsCard(state) {
  var op = state.offpeak || { mode: "off", status: "off", holidayYear: new Date().getFullYear(), holidayCount: 0, errors: [] };
  var mode = op.mode || "off";
  var busy = state.busyId === "__offpeak__" || !!op.refreshing;
  var sched = op.schedule;
  var winTxt = sched && Array.isArray(sched.windows) && sched.windows.length
    ? sched.windows.map(function (w) { return w.label; }).join("，")
    : "尚未抓取（开启或点击刷新后实时获取）";
  var fetchTime = op.fetchedAt ? String(op.fetchedAt).replace("T", " ").slice(0, 19) : "未拉取";
  return h("div", { className: "wb-card", "data-offpeak-settings": "true" },
    h("div", { className: "wb-row", style: { justifyContent: "space-between", alignItems: "center" } },
      h("h4", { className: "wb-card-title", style: { margin: 0 } }, "🌙 角色级实时峰谷工单闸门（仅拦峰谷模型，ACP/订阅模型不停）"),
      offpeakStatusPill(op)),
    h("label", { className: "wb-field", style: { marginTop: 6 } }, "峰时防护策略",
      h("select", {
        className: "wb-input", value: mode, "data-offpeak-mode": "true",
        disabled: busy,
        onChange: function (e) { postOffpeak({ action: "configure", mode: e.target.value }, "峰谷调度策略已更新。"); },
      },
      h("option", { value: "off" }, "关闭（所有角色随时派单）"),
      h("option", { value: "new-only" }, "仅新单等谷价（推荐：在跑工单稳妥收尾，新单谷时+5s自动开闸）"),
      h("option", { value: "checkpoint" }, "全守卫跨谷续跑（峰前5m存档至 ticket.md + 1m安全停机 + 下谷同槽续跑）"))),
    h("div", { className: "wb-row", style: { justifyContent: "space-between", alignItems: "center", marginTop: 6 } },
      h("span", { className: "wb-muted", style: { fontSize: 11 } },
        "实时峰时：" + winTxt + " ｜ " + (op.holidayYear || "") + " 节假日：" + (op.holidayCount || 0) + " 天（上次抓取：" + fetchTime + "）"),
      h("button", {
        type: "button", className: "wb-btn", "data-offpeak-refresh": "true", disabled: busy,
        onClick: function () { postOffpeak({ action: "refresh" }, "已刷新实时峰谷定价与法定节假日。"); },
      }, busy ? "抓取中…" : "🔄 立即刷新实时数据")),
    Array.isArray(op.errors) && op.errors.length && mode !== "off"
      ? h("p", { className: "wb-muted", style: { color: C.danger, margin: "4px 0 0", fontSize: 11 } }, "⚠ " + op.errors.join("；"))
      : null,
    h("p", { className: "wb-muted", style: { margin: "4px 0 0", fontSize: 11 } },
      "峰谷时段与当年法定节假日完全实时抓取，不在源码写死日期；看板待派单可随时点「⚡ 急单」单单豁免。"));
}

function offpeakBoardChip(state) {
  var op = state.offpeak;
  if (!op || !op.mode || op.mode === "off") return null;
  var defCount = typeof op.deferredCount === "number" ? op.deferredCount : 0;
  return h("div", { className: "wb-row", style: { gap: 4, alignItems: "center" }, "data-offpeak-board-chip": "true" },
    offpeakStatusPill(op),
    defCount > 0 ? h("span", { className: "wb-badge-warn" }, "等谷价×" + defCount) : null,
    h("button", {
      type: "button", className: "wb-btn", title: "刷新实时峰谷规则与节假日",
      disabled: state.busyId === "__offpeak__",
      onClick: function () { postOffpeak({ action: "refresh" }); },
    }, "🔄"));
}

function offpeakUrgentBtn(state, ticket) {
  if (!ticket || !ticket.ticketId) return null;
  if (ticket.urgent) {
    return h("span", { className: "wb-pill", style: { padding: "1px 6px", fontSize: 10, color: C.warn, borderColor: "rgba(217,119,6,.35)" } }, "⚡ 急单");
  }
  var op = state.offpeak;
  if (!op || !op.mode || op.mode === "off" || columnOf(ticket) !== "backlog") return null;
  return h("span", {
    role: "button", tabIndex: 0, className: "wb-pill", "data-urgent-exempt": ticket.ticketId,
    style: { padding: "1px 6px", fontSize: 10, cursor: "pointer", color: C.link, borderColor: "rgba(51,112,255,.35)" },
    title: "标记为急单并立即绕过峰时限制派发",
    onClick: function (e) {
      if (e && typeof e.stopPropagation === "function") e.stopPropagation();
      postOffpeak({ action: "exempt", ticketId: ticket.ticketId, urgent: true }, "已豁免急单 " + ticket.ticketId + " 并触发派单。");
    },
    onKeyDown: function (e) {
      if (e && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        e.stopPropagation();
        postOffpeak({ action: "exempt", ticketId: ticket.ticketId, urgent: true }, "已豁免急单 " + ticket.ticketId + " 并触发派单。");
      }
    },
  }, "⚡ 急单");
}

function offpeakFleetBadge(state) {
  var op = state.offpeak;
  if (!op || !op.mode || op.mode === "off") return null;
  return offpeakStatusPill(op);
}
