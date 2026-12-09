/* "Back to coordinator" jump: clear occluding surfaces, ask the host, switch session / raise the client window. */
function toggleAutoJumpCoordinator(force) {
  var next = typeof force === "boolean" ? force : !store.get().autoJumpCoordinator;
  saveAutoJump(next);
  store.set({ autoJumpCoordinator: next });
  flash(next ? "已开启：发反馈后自动跳回主控" : "已关闭：可安心批量审阅，稍后手动「↗ 回到主控」");
  return next;
}

/** Dismiss what covers the chat surface, but never touch 📌 pinned windows the human placed. */
function clearTransientSurfaces() {
  if (store.get().miniTicket) closeMiniTicket();
  if (store.get().drawerOpen) store.set({ drawerOpen: false });
  var panels = store.get().panels || {};
  var kept = {};
  var dropped = 0;
  Object.keys(panels).forEach(function (id) {
    if (panels[id] && panels[id].pinned) kept[id] = panels[id];
    else dropped += 1;
  });
  if (dropped > 0) store.set({ panels: kept });
  api.postSurface({ action: "dismiss", force: false }).catch(function () {});
}

/** Focus the native conversation input so the human can type immediately. */
function focusCoordinatorInput() {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return false;
  var selectors = ["textarea[data-dsh-conversation-input]", "[data-dsh-conversation-input]", "textarea", "[contenteditable=true]"];
  for (var i = 0; i < selectors.length; i += 1) {
    var el = null;
    try { el = document.querySelector(selectors[i]); } catch (e) { el = null; }
    if (el && typeof el.focus === "function") { try { el.focus(); } catch (e) {} return true; }
  }
  return false;
}

/** Try the host surfaces that can activate a built-in session, in decreasing specificity. */
function switchHostSession(sessionId) {
  if (!hostCtx || typeof hostCtx.get !== "function" || !sessionId) return false;
  var candidates = [];
  try { candidates.push(hostCtx.get("uiWorkspace")); } catch (e) {}
  try { candidates.push(hostCtx.get("sessions")); } catch (e) {}
  var setters = ["setActiveSession", "selectSession", "openSession", "open"];
  for (var i = 0; i < candidates.length; i += 1) {
    var target = candidates[i];
    if (!target) continue;
    for (var j = 0; j < setters.length; j += 1) {
      var fn = target[setters[j]];
      if (typeof fn === "function") {
        try { fn.call(target, sessionId); return true; } catch (e) {}
      }
    }
  }
  return false;
}

function jumpToCoordinator(opts) {
  var options = opts || {};
  var notify = function (msg) {
    store.set({ notice: msg });
    flash(msg);
  };
  clearTransientSurfaces();
  if (typeof fetch !== "function") { notify("当前环境无法联系工作台后端"); return; }
  postJson(withContextQuery(URLS.jumpCoordinator), { action: "jump" }).then(function (res) {
    var mode = res && res.mode;
    var sid = res && res.coordinatorSessionId;
    if (mode === "unbound" || !sid) {
      notify("还没有绑定主控会话：先在设置里「一键绑定当前工程为主控」");
      return;
    }
    if (mode === "internal") {
      var switched = switchHostSession(sid);
      focusCoordinatorInput();
      notify(switched ? "已切回主控会话，直接继续对话即可" : "已请求宿主切回主控会话 " + sid);
      return;
    }
    var title = res.clientTitle || "外部主控";
    var hint = res.activated === true
      ? "已切回外部主控窗口：" + title
      : "主控在外部客户端「" + title + "」，请点一下该窗口继续（当前环境未抢占前台）";
    notify(hint + (options.fromAuto ? "（反馈已发出，自动跳回）" : ""));
  }).catch(function (err) {
    notify("跳回主控失败：" + String((err && err.message) || err));
  });
}

/** Called by every "human feedback" success path; no-op unless the switch is on. */
function maybeAutoJumpCoordinator() {
  if (!store.get().autoJumpCoordinator) return;
  jumpToCoordinator({ fromAuto: true });
}

function handleCoordinatorReincarnated(payload) {
  var sid = payload && typeof payload.sessionId === "string" ? payload.sessionId.trim() : "";
  if (!sid) return;
  var ws = payload && typeof payload.workspaceDir === "string" ? payload.workspaceDir.trim() : "";
  var nextWs = ws || store.get().workspaceDir || "";
  loadStateSeq += 1;
  store.set({
    busyId: null,
    sessionId: sid,
    workspaceDir: nextWs,
    coordinatorSessionId: sid,
    coordinatorOnline: true,
    selectedTicketId: null,
    miniTicket: null,
    selectedPreviewId: null,
    openDraftPopoverId: null,
    openNoteSectionId: null,
    notice: "♻️ 已切入新主控会话：" + sid,
  });
  switchHostSession(sid);
  focusCoordinatorInput();
  flash("♻️ 主控已就位并接管台面");
  connectEvents();
  loadState();
  loadParts();
}

function reincarnateCoordinator() {
  var ctx = activeContext();
  var payload = { spawn: true, reincarnate: true, force: true, wake: true, reason: "ui-reincarnate" };
  if (ctx.workspaceDir) payload.workspaceDir = ctx.workspaceDir;
  store.set({ busyId: "__reincarnate__", notice: "" });
  postJson(withContextQuery(URLS.bind), payload).then(function (res) {
    if (res && res.sessionId) {
      handleCoordinatorReincarnated(res);
    } else {
      store.set({ busyId: null, notice: "主控转生返回异常" });
    }
  }).catch(function (err) {
    store.set({ busyId: null, notice: "主控转生失败：" + String((err && err.message) || err) });
  });
}
