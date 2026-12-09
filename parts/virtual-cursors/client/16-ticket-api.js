/* Stage B interactive actions: ticket mini-window, release, arbitration reply, preview approve, prefixed intervene. */
function callTool(name, args) {
  var ctx = activeContext();
  var body = { name: name, args: args || {}, actor: "user", role: "coordinator" };
  if (ctx.sessionId) body.sessionId = ctx.sessionId;
  if (ctx.workspaceDir) body.workspaceDir = ctx.workspaceDir;
  return postJson(withContextQuery(URLS.tool), body);
}

function fetchTicketDetail(ticketId) {
  if (!ticketId || typeof fetch !== "function") return;
  var cur = store.get();
  if (!cur.miniTicket || cur.miniTicket.ticketId !== ticketId) return;
  store.set({ miniTicket: Object.assign({}, cur.miniTicket, { loading: true, error: null }) });
  fetchJson(withContextQuery(URLS.ticket + "?ticketId=" + encodeURIComponent(ticketId))).then(function (data) {
    var latest = store.get().miniTicket;
    if (!latest || latest.ticketId !== ticketId) return;
    store.set({ miniTicket: Object.assign({}, latest, { loading: false, data: data, error: null }) });
  }).catch(function (err) {
    var latest = store.get().miniTicket;
    if (!latest || latest.ticketId !== ticketId) return;
    store.set({ miniTicket: Object.assign({}, latest, { loading: false, error: String((err && err.message) || err) }) });
  });
}

function openMiniTicket(ticketId, initialTab) {
  var prev = store.get().miniTicket;
  var vp = viewport();
  var size = (prev && prev.size) || {
    w: Math.min(560, Math.max(360, vp.w - 48)),
    h: Math.min(540, Math.max(300, vp.h - 140)),
  };
  var pos = (prev && prev.pos) || {
    x: Math.max(16, Math.floor((vp.w - size.w) / 2)),
    y: Math.max(56, Math.floor((vp.h - size.h) / 2)),
  };
  var nextTab = initialTab || (prev && prev.tab) || "chat";
  store.set({
    selectedTicketId: ticketId,
    miniTicket: {
      ticketId: ticketId,
      tab: nextTab,
      loading: true,
      data: null,
      error: null,
      prefix: (prev && prev.prefix) || "用户追加",
      customPrefix: (prev && prev.customPrefix) || "",
      note: "",
      sending: false,
      pos: pos,
      size: size,
      maximized: false,
      resizing: false,
    },
  });
  fetchTicketDetail(ticketId);
  if (typeof fetchRoleDialogue === "function") fetchRoleDialogue("@" + ticketId, ticketId);
}

function closeMiniTicket() {
  store.set({ miniTicket: null });
}

function interveneTicket(ticketId, text, prefix, onDone) {
  var cleanText = String(text || "").trim();
  if (!ticketId || !cleanText || typeof fetch !== "function") return;
  var cleanPrefix = String(prefix || "用户追加").trim() || "用户追加";
  callTool("wb_ticket", { action: "intervene", ticketId: ticketId, text: cleanText, prefix: cleanPrefix }).then(function (res) {
    var data = res && res.data && typeof res.data === "object" ? res.data : {};
    var msg = data.delivered === false
      ? ("已带前缀 [" + cleanPrefix + "] 写入 " + ticketId + "（当前无运行中代理可推送）")
      : (data.delivered === true
        ? ("已带前缀 [" + cleanPrefix + "] 写入并实时推送给 " + ticketId)
        : ("已写入工单追加记录：" + ticketId));
    store.set({ notice: msg });
    flash(msg);
    loadState();
    fetchTicketDetail(ticketId);
    if (typeof onDone === "function") onDone(true);
  }).catch(function (err) {
    var msg = "追加发送失败：" + String((err && err.message) || err);
    store.set({ notice: msg });
    flash(msg);
    if (typeof onDone === "function") onDone(false);
  });
}

function releaseTickets(ticketId) {
  if (typeof fetch !== "function") return;
  callTool("wb_ticket", ticketId ? { action: "release", ticketId: ticketId } : { action: "release" }).then(function (res) {
    var ids = (res && res.data && Array.isArray(res.data.released) ? res.data.released : []);
    flash(ids.length ? ("已开闸放行 " + ids.length + " 张工单：" + ids.join(", ")) : "当前待派池无可开闸工单");
    loadState();
  }).catch(function (err) {
    flash("开闸失败：" + String((err && err.message) || err));
  });
}

function resolveQuestion(questionId, answer, onDone) {
  var text = String(answer || "").trim();
  if (!questionId || !text || typeof fetch !== "function") return;
  callTool("wb_ticket", { action: "resolve_question", questionId: questionId, answer: text }).then(function () {
    flash("已提交裁决，正在通知主控继续推进");
    loadState();
    maybeAutoJumpCoordinator();
    if (typeof onDone === "function") onDone(true);
  }).catch(function (err) {
    flash("提交裁决失败：" + String((err && err.message) || err));
    if (typeof onDone === "function") onDone(false);
  });
}

function deliveryHint() {
  return store.get().coordinatorOnline ? "（主控在线，已实时唤醒）" : "（已落盘暂存，主控重连后自动读取）";
}

function approvePreview(versionId) {
  if (!versionId || typeof fetch !== "function") return;
  callTool("wb_plan", { action: "preview", op: "approve", versionId: versionId }).then(function () {
    return callTool("wb_sync", {
      to: "@coordinator",
      topic: "preview-approved",
      message: "人类已在原型沙盘一键拍板定稿版本 " + versionId + "，请按定稿原型落盘或推进蓝图。",
    }).catch(function () {});
  }).then(function () {
    flash("已拍板定稿版本 " + versionId + deliveryHint());
    loadState();
    maybeAutoJumpCoordinator();
  }).catch(function (err) {
    flash("定稿失败：" + String((err && err.message) || err));
  });
}

function sendPreviewFeedback(versionId, text) {
  var clean = String(text || "").trim();
  if (!versionId || !clean || typeof fetch !== "function") return;
  callTool("wb_sync", {
    to: "@coordinator",
    topic: "preview-feedback",
    message: "人类对原型版本 " + versionId + " 提出意见：" + clean,
  }).then(function () {
    store.set({ previewFeedbackOpen: false, previewFeedbackText: "" });
    flash("已发送原型修改意见" + deliveryHint());
    loadState();
    maybeAutoJumpCoordinator();
  }).catch(function (err) {
    flash("发送原型意见失败：" + String((err && err.message) || err));
  });
}

function reworkTicket(ticketId, reason, onDone) {
  var clean = String(reason || "").trim();
  if (!ticketId || !clean || typeof fetch !== "function") return;
  callTool("wb_ticket", { action: "rework", ticketId: ticketId, reason: clean }).then(function () {
    return callTool("wb_sync", {
      to: "@coordinator",
      topic: "ticket-reworked",
      message: "人类已将工单 " + ticketId + " 打回返工：" + clean,
    }).catch(function () {});
  }).then(function () {
    var msg = "已将 " + ticketId + " 退回返工" + deliveryHint();
    store.set({ notice: msg });
    flash(msg);
    loadState();
    fetchTicketDetail(ticketId);
    maybeAutoJumpCoordinator();
    if (typeof onDone === "function") onDone(true);
  }).catch(function (err) {
    var msg = "打回返工失败：" + String((err && err.message) || err);
    store.set({ notice: msg });
    flash(msg);
    if (typeof onDone === "function") onDone(false);
  });
}

function adoptBlueprintDraft(draftId, nodeId, mode, title) {
  if (!draftId || typeof fetch !== "function") return;
  callTool("wb_plan", {
    action: "adopt_draft", draftId: draftId, mode: mode || "merge",
    nodeId: nodeId || "", title: title || "",
  }).then(function (res) {
    var node = res && res.data && res.data.node;
    var label = (node && node.title) || nodeId || "蓝图";
    return callTool("wb_sync", {
      to: "@coordinator", topic: "blueprint-draft-adopted",
      message: "人类已将草稿 " + draftId + "（方式：" + (mode || "merge") + "）收纳进蓝图章节「" + label + "」。",
    }).catch(function () {});
  }).then(function () {
    store.set({ openDraftPopoverId: null });
    flash("已将草稿纳入蓝图" + deliveryHint());
    loadState();
    maybeAutoJumpCoordinator();
  }).catch(function (err) {
    flash("操作草稿失败：" + String((err && err.message) || err));
  });
}

function discardBlueprintDraft(draftId) {
  if (!draftId || typeof fetch !== "function") return;
  callTool("wb_plan", { action: "discard_draft", draftId: draftId }).then(function () {
    flash("已移除该条草稿");
    loadState();
  }).catch(function (err) {
    flash("删除草稿失败：" + String((err && err.message) || err));
  });
}

function annotateBlueprintNode(nodeId, text) {
  var clean = String(text || "").trim();
  if (!nodeId || !clean || typeof fetch !== "function") return;
  callTool("wb_plan", { action: "annotate", nodeId: nodeId, text: clean }).then(function () {
    var nextDrafts = Object.assign({}, store.get().noteDrafts || {});
    delete nextDrafts[nodeId];
    store.set({ openNoteSectionId: null, noteDrafts: nextDrafts });
    return callTool("wb_sync", {
      to: "@coordinator", topic: "blueprint-annotated",
      message: "人类在蓝图章节 " + nodeId + " 添加了批注：" + clean,
    }).catch(function () {});
  }).then(function () {
    flash("已保存蓝图批注" + deliveryHint());
    loadState();
    maybeAutoJumpCoordinator();
  }).catch(function (err) {
    flash("添加批注失败：" + String((err && err.message) || err));
  });
}
