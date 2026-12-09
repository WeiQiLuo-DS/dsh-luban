/* Shared bidirectional role & ticket dialogue bubbles, quick decisions, and Star-Map sync arcs (ES5). */
var chatFetchedMap = {};
var chatImeActive = false;

function chatStripAt(v) {
  return String(v || "").trim().replace(/^@+/, "");
}
function chatIsHuman(actor) {
  var a = chatStripAt(actor).toLowerCase();
  return a === "human" || a === "user" || a === "ui" || a === "人类" || a === "用户";
}
function chatRoleMeta(actor, data) {
  if (chatIsHuman(actor)) return { label: "👤 人类", short: "人类", color: "#2563eb", side: "right" };
  var raw = String((data && data.roleId) || actor || "").toLowerCase();
  var tid = data && data.ticketId ? String(data.ticketId) : "";
  if (/coordinator|lead|main|主控/.test(raw)) return { label: "🧭 主控", short: "主控", color: "#3370ff", side: "left" };
  if (/qa|review|验收|黑盒/.test(raw)) return { label: "🔍 黑盒 QA", short: "QA", color: "#ff7d00", side: "left" };
  if (/research|科研/.test(raw)) return { label: "🔬 科研" + (tid ? " · " + tid : ""), short: tid || "科研", color: "#14c9c9", side: "left" };
  if (/errand|外勤/.test(raw)) return { label: "🏃 外勤" + (tid ? " · " + tid : ""), short: tid || "外勤", color: "#0ea5e9", side: "left" };
  if (/dialogue-router|system|系统/.test(raw)) return { label: "⚡ 调度", short: "调度", color: "#64748b", side: "left" };
  return { label: "🛠️ 施工" + (tid ? " · " + tid : ""), short: tid || "Worker", color: "#7b61ff", side: "left" };
}
function chatTargetMatches(ev, targetNorm, ticketNorm) {
  var kind = String(ev.kind || ev.event || "");
  var topic = String(ev.topic || "");
  var isChatKind = kind === "sync" || kind === "agent.sync" || kind === "ticket.intervene" ||
    kind === "question.opened" || kind === "question.resolved" || topic.indexOf("dialogue.") === 0;
  if (!isChatKind) return false;
  var d = ev.data && typeof ev.data === "object" ? ev.data : {};
  var evTicket = String(d.ticketId || ev.ticketId || "").trim().toLowerCase();
  var toNorm = chatStripAt(ev.to).toLowerCase();
  var actorNorm = chatStripAt(ev.actor).toLowerCase();
  var roleNorm = chatStripAt(d.roleId || d.fromRole).toLowerCase();
  if (ticketNorm) {
    if (evTicket === ticketNorm || toNorm === ticketNorm || actorNorm === ticketNorm) return true;
    return false;
  }
  if (!targetNorm || targetNorm === "all" || targetNorm === "broadcast") return true;
  if (toNorm === "all" || toNorm === "broadcast") return true;
  if (toNorm === targetNorm || actorNorm === targetNorm || roleNorm === targetNorm) return true;
  if (targetNorm === "coordinator") {
    return /coordinator|主控/.test(toNorm) || /coordinator|主控/.test(actorNorm) || /coordinator|主控/.test(roleNorm);
  }
  if (targetNorm === "qa" || targetNorm.indexOf("qa.") === 0) {
    return toNorm.indexOf("qa") === 0 || actorNorm.indexOf("qa") === 0 || roleNorm.indexOf("qa") === 0 || /黑盒/.test(actorNorm + toNorm);
  }
  if (targetNorm.indexOf("worker.") === 0) {
    return toNorm === "worker" || actorNorm === targetNorm || toNorm === targetNorm || roleNorm === targetNorm;
  }
  return false;
}
function collectDialogueMessages(state, target, ticketId) {
  var targetNorm = chatStripAt(target).toLowerCase();
  var ticketNorm = String(ticketId || "").trim().toLowerCase();
  var cacheKey = (ticketNorm || targetNorm || "all");
  var fetched = Array.isArray(chatFetchedMap[cacheKey]) ? chatFetchedMap[cacheKey] : [];
  var rawList = (Array.isArray(state.events) ? state.events : []).concat(fetched);
  var realSigs = {};
  var seen = {};
  var out = [];
  var i;
  for (i = 0; i < rawList.length; i += 1) {
    var r = rawList[i];
    if (!r || (r.data && r.data.optimistic)) continue;
    realSigs[chatStripAt(r.actor).toLowerCase() + "|" + chatStripAt(r.to).toLowerCase() + "|" + String(r.summary || "")] = true;
  }
  for (i = 0; i < rawList.length; i += 1) {
    var ev = rawList[i];
    if (!ev || !chatTargetMatches(ev, targetNorm, ticketNorm)) continue;
    var d = ev.data && typeof ev.data === "object" ? ev.data : null;
    if (d && d.optimistic && realSigs[chatStripAt(ev.actor).toLowerCase() + "|" + chatStripAt(ev.to).toLowerCase() + "|" + String(ev.summary || "")]) continue;
    var dedupKey = ev.seq ? ("seq-" + ev.seq) : (ev.id || (String(ev.recordedAt || ev.at || "") + "|" + String(ev.actor || "") + "|" + String(ev.summary || "")));
    if (seen[dedupKey]) continue;
    seen[dedupKey] = true;
    out.push(ev);
  }
  out.sort(function (a, b) {
    return timeOf(a.recordedAt || a.at, 0) - timeOf(b.recordedAt || b.at, 0);
  });
  return out;
}
function fetchRoleDialogue(target, ticketId) {
  if (typeof fetch !== "function" || !URLS.dialogue) return Promise.resolve([]);
  var q = [];
  if (target) q.push("target=" + encodeURIComponent(target));
  if (ticketId) q.push("ticketId=" + encodeURIComponent(ticketId));
  q.push("limit=50");
  var sep = URLS.dialogue.indexOf("?") >= 0 ? "&" : "?";
  var url = withContextQuery(URLS.dialogue + sep + q.join("&"));
  var key = (String(ticketId || "").trim().toLowerCase() || chatStripAt(target).toLowerCase() || "all");
  return fetchJson(url).then(function (res) {
    var items = res && Array.isArray(res.items) ? res.items : [];
    chatFetchedMap[key] = items;
    store.set({ notice: store.get().notice });
    return items;
  }).catch(function () { return []; });
}
function sendDialogueMessage(target, message, ticketId, onDone) {
  var cleanMsg = String(message || "").trim();
  if (!cleanMsg) return Promise.resolve(false);
  var effTarget = String(target || (ticketId ? "@" + ticketId : "@coordinator")).trim();
  if (effTarget.charAt(0) !== "@") effTarget = "@" + effTarget;
  var nowIso = new Date().toISOString();
  var optEv = {
    id: "opt-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
    event: "agent.sync", kind: "sync", topic: "dialogue.chat", actor: "human", to: effTarget,
    summary: cleanMsg, data: { ticketId: ticketId || undefined, fromRole: "human", optimistic: true }, at: nowIso
  };
  store.set({ events: [optEv].concat(store.get().events || []).slice(0, 100) });
  if (typeof fetch !== "function" || !URLS.dialogue) {
    if (typeof onDone === "function") onDone(true);
    return Promise.resolve(true);
  }
  var payload = { target: effTarget, message: cleanMsg, actor: "human" };
  if (ticketId) payload.ticketId = ticketId;
  return postJson(withContextQuery(URLS.dialogue), payload).then(function () {
    flash("已发送至 " + effTarget);
    if (typeof loadState === "function") loadState();
    fetchRoleDialogue(effTarget, ticketId);
    if (typeof onDone === "function") onDone(true);
    return true;
  }).catch(function (err) {
    flash("发送对话失败：" + String((err && err.message) || err));
    if (typeof onDone === "function") onDone(false);
    return false;
  });
}
function openRoleChat(opts) {
  opts = opts || {};
  var target = String(opts.target || (opts.ticketId ? "@" + opts.ticketId : "@coordinator")).trim();
  if (target.charAt(0) !== "@") target = "@" + target;
  var vp = viewport();
  var prev = store.get().roleChatTarget;
  var w = Math.min(440, Math.max(300, vp.w - 32));
  var ht = Math.min(500, Math.max(320, vp.h - 100));
  var pos = (prev && prev.pos) || {
    x: clamp(Math.floor((vp.w - w) / 2), 12, Math.max(12, vp.w - w - 12)),
    y: clamp(Math.floor((vp.h - ht) / 2), TOP_SAFE_Y, Math.max(TOP_SAFE_Y, vp.h - ht - 16))
  };
  store.set({
    roleChatTarget: {
      target: target, ticketId: opts.ticketId || "", label: opts.label || target,
      roleKey: opts.roleKey || chatStripAt(target), accent: opts.accent || "#3370ff",
      draft: "", sendTarget: target, sending: false, pos: pos
    }
  });
  fetchRoleDialogue(target, opts.ticketId || "");
}
function closeRoleChat() { store.set({ roleChatTarget: null }); }
function openRoleChatForCursor(c) {
  if (!c) return;
  var rk = String(c.roleId || c.roleName || c.agentId || "");
  var isC = /coordinator|主控/i.test(rk), isQ = /qa|review|验收/i.test(rk);
  var target = c.ticketId ? ("@" + c.ticketId) : isC ? "@coordinator" : isQ ? "@qa.blackbox" : ("@" + (c.roleId || c.agentId || "worker.dev"));
  var label = c.ticketId ? ((c.roleName || "执行代理") + " · " + c.ticketId) : isC ? "主控编排" : isQ ? "黑盒 QA" : (c.roleName || c.roleId || "执行代理");
  openRoleChat({ target: target, ticketId: c.ticketId || "", label: label, roleKey: rk, accent: c.color || "#3370ff" });
}
function openFleetNodeChat(n) {
  if (!n) return;
  if (n.ticketId) { openMiniTicket(n.ticketId, "chat"); return; }
  if (n.chatTarget) openRoleChat({ target: n.chatTarget, label: n.chatLabel || n.label, roleKey: n.roleKey || n.id, accent: n.color });
}
function handleChatDecisionPick(state, ev, opt, ticketId, fallbackTarget) {
  var d = ev.data && typeof ev.data === "object" ? ev.data : {};
  var qs = Array.isArray(state.questions) ? state.questions : [];
  var qid = d.questionId || "";
  if (!qid && ticketId) {
    for (var i = 0; i < qs.length; i += 1) if (qs[i] && qs[i].ticketId === ticketId && !qs[i].resolved) { qid = qs[i].questionId; break; }
  }
  if (qid && typeof resolveQuestion === "function") { resolveQuestion(qid, opt); return; }
  var replyTo = ticketId ? ("@" + ticketId) : (ev.actor && !chatIsHuman(ev.actor) ? ("@" + chatStripAt(ev.actor)) : fallbackTarget);
  sendDialogueMessage(replyTo, "裁决：" + opt, ticketId);
}
function roleChatView(state, opts) {
  var msgs = collectDialogueMessages(state, opts.target, opts.ticketId);
  var primary = opts.target || "@coordinator";
  var targetChoices = [{ id: primary, label: "@当前目标 (" + chatStripAt(primary) + ")" }];
  if (primary !== "@coordinator") targetChoices.push({ id: "@coordinator", label: "@主控" });
  if (primary !== "@qa.blackbox") targetChoices.push({ id: "@qa.blackbox", label: "@黑盒QA" });
  var activeSend = opts.sendTarget || primary;
  var doSend = function () {
    var txt = String(opts.draft || "").trim();
    if (!txt || opts.sending) return;
    opts.onPatch({ sending: true });
    sendDialogueMessage(activeSend, txt, opts.ticketId, function (ok) {
      opts.onPatch(ok ? { sending: false, draft: "" } : { sending: false });
    });
  };
  return h("div", { className: "wb-chat-wrap", "data-role-chat-view": primary },
    h("div", { className: "wb-chat-feed" },
      msgs.length ? msgs.map(function (ev, idx) {
        var d = ev.data && typeof ev.data === "object" ? ev.data : {};
        var meta = chatRoleMeta(ev.actor, d);
        var showFlow = !chatIsHuman(ev.actor) && ev.to;
        var optsList = d.needDecision === true && Array.isArray(d.options) ? d.options : [];
        return h("div", { key: ev.id || ("cm-" + idx), className: "wb-chat-row", "data-side": meta.side, "data-chat-msg": "true" },
          h("div", { className: "wb-chat-meta" },
            h("span", { className: "wb-chat-role-badge", style: { background: meta.color } }, meta.label),
            showFlow ? h("span", { className: "wb-chat-flow-tag" }, meta.short + " → " + ev.to) : null,
            h("span", { style: { opacity: 0.7 } }, tsLabel(ev.recordedAt || ev.at))),
          h("div", { className: "wb-chat-bubble" },
            h("span", null, ev.summary || ev.topic || ""),
            optsList.length ? h("div", { className: "wb-chat-opts" }, optsList.map(function (opt) {
              return h("button", {
                key: opt, type: "button", className: "wb-chat-opt-pill", "data-decision-opt": opt,
                onClick: function () { handleChatDecisionPick(state, ev, opt, opts.ticketId || d.ticketId || "", primary); },
              }, "✓ " + opt);
            })) : null));
      }) : h("p", { className: "wb-muted", style: { textAlign: "center", padding: "18px 8px" } }, "暂无双向对话记录，发一句话立即唤醒目标角色或工位。")),
    h("div", { className: "wb-chat-composer" },
      h("div", { className: "wb-chat-targets" }, targetChoices.map(function (tc) {
        return h("button", {
          key: tc.id, type: "button", className: "wb-pill", "data-chat-target-pill": tc.id,
          "data-active": activeSend === tc.id ? "true" : "false",
          onClick: function () { opts.onPatch({ sendTarget: tc.id }); },
        }, tc.label);
      })),
      h("div", { className: "wb-row" },
        h("input", {
          className: "wb-input", style: { flex: 1 }, "data-role-chat-input": "true",
          value: opts.draft || "", placeholder: "发送给 " + activeSend + "（回车直达并同步气泡）…",
          onCompositionStart: function () { chatImeActive = true; },
          onCompositionEnd: function () { chatImeActive = false; },
          onChange: function (e) { opts.onPatch({ draft: e && e.target ? e.target.value : "" }); },
          onKeyDown: function (e) {
            if (!e || e.key !== "Enter") return;
            if (chatImeActive || isImeComposing(e)) return;
            if (e.preventDefault) e.preventDefault();
            doSend();
          },
        }),
        h("button", {
          type: "button", className: "wb-btn", "data-tone": "link", "data-role-chat-send": "true",
          disabled: opts.sending ? true : undefined, onClick: doSend,
        }, opts.sending ? "发送中…" : "发送"))));
}
function startDragRoleChat(pos, ev) {
  if (!ev || (ev.button !== undefined && ev.button !== 0) || typeof window === "undefined") return;
  if (ev.target && typeof ev.target.closest === "function" && ev.target.closest("button")) return;
  var sx = ev.clientX, sy = ev.clientY, ox = pos.x, oy = pos.y;
  var move = function (e) {
    var cur = store.get().roleChatTarget;
    if (!cur) return;
    var vp = viewport();
    store.set({ roleChatTarget: Object.assign({}, cur, { pos: { x: clamp(ox + e.clientX - sx, 8, vp.w - 280), y: clamp(oy + e.clientY - sy, TOP_SAFE_Y, vp.h - 140) } }) });
  };
  var up = function () { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
}
function roleChatWindow(state) {
  var rc = state.roleChatTarget;
  if (!rc) return null;
  var vp = viewport();
  var pos = rc.pos || { x: Math.max(16, Math.floor((vp.w - 440) / 2)), y: Math.max(TOP_SAFE_Y, Math.floor((vp.h - 500) / 2)) };
  var setRc = function (patch) {
    var cur = store.get().roleChatTarget;
    if (cur) store.set({ roleChatTarget: Object.assign({}, cur, patch) });
  };
  return h("div", {
    className: "wb-role-chat", "data-dsh-role-chat": "true", "data-chat-target": rc.target,
    style: { left: clamp(pos.x, 8, Math.max(8, vp.w - 300)) + "px", top: clamp(pos.y, TOP_SAFE_Y, Math.max(TOP_SAFE_Y, vp.h - 140)) + "px" },
  },
  h("div", { className: "wb-mini-head", onPointerDown: function (e) { startDragRoleChat(pos, e); } },
    h("div", { className: "wb-row", style: { minWidth: 0 } },
      h("span", { style: { width: 8, height: 8, borderRadius: 999, background: rc.accent || "#3370ff", flexShrink: 0 } }),
      h("strong", { style: { fontSize: 12.5 } }, "💬 " + rc.label),
      h("span", { className: "wb-chip" }, rc.target)),
    h("div", { className: "wb-panel-actions" },
      typeof renderRecycleButton === "function" ? renderRecycleButton({ roleKey: rc.roleKey, ticketId: rc.ticketId, sessionId: rc.sessionId, target: rc.target }) : null,
      h("button", { type: "button", className: "wb-icon-btn", title: "刷新对话", onClick: function () { fetchRoleDialogue(rc.target, rc.ticketId); } }, "↻"),
      h("button", { type: "button", className: "wb-icon-btn", "data-role-chat-close": "true", title: "关闭", onClick: closeRoleChat }, "×"))),
  typeof renderTelemetryPill === "function" ? renderTelemetryPill(state, rc.roleKey, rc.ticketId, rc.sessionId) : null,
  h("div", { className: "wb-mini-body", style: { display: "flex", flexDirection: "column", overflow: "hidden" } },
    roleChatView(state, { target: rc.target, ticketId: rc.ticketId, label: rc.label, draft: rc.draft, sendTarget: rc.sendTarget, sending: rc.sending, onPatch: setRc })));
}
