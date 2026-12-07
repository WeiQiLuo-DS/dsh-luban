/* Novice-first remote commander panel: WeChat/QQ/Feishu 1-click setup + hidden dev drawer. ES5 only. */
var remoteAutoFetched = false;
function remoteStateOf(state) {
  return (state && state.remoteCommander) || {};
}
function remotePostJson(url, body) {
  if (typeof fetch !== "function") return Promise.reject(new Error("fetch unavailable"));
  return fetch(withContextQuery(url), {
    method: "POST",
    headers: { "content-type": "application/json", "x-workbench-remote": "1" },
    body: JSON.stringify(body || {}),
  }).then(function (r) {
    return r.json().then(function (d) {
      if (!r.ok) throw new Error((d && (d.message || d.error)) || ("HTTP " + r.status));
      return d;
    });
  });
}
function remoteLoadDiscovery() {
  if (typeof fetch !== "function") return Promise.resolve(null);
  store.set({ remoteLoading: true });
  return fetchJson(withContextQuery(URLS.remote + "/discover")).then(function (res) {
    store.set({ remoteLoading: false, remoteDiscovery: res });
    return res;
  }).catch(function (err) {
    store.set({ remoteLoading: false });
    flash("查找机器人失败：" + String((err && err.message) || err));
    return null;
  });
}
function remoteSaveConfig(patch, okMsg) {
  store.set({ remoteBusy: "config" });
  return remotePostJson(URLS.remote + "/config", patch).then(function (res) {
    var nextPatch = { remoteBusy: "" };
    if (res && res.state) nextPatch.remoteCommander = res.state;
    store.set(nextPatch);
    if (okMsg) flash(okMsg);
    loadState();
    return res;
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("保存失败：" + String((err && err.message) || err));
    return null;
  });
}
function remoteTargetKey(botId, targetId) {
  return String(botId || "") + "::" + String(targetId || "");
}
function remoteHasTarget(targets, botId, targetId) {
  var list = Array.isArray(targets) ? targets : [];
  for (var i = 0; i < list.length; i += 1) {
    if (list[i] && list[i].botId === botId && list[i].targetId === targetId) return true;
  }
  return false;
}
function remoteToggleTarget(state, bot, t) {
  var rc = remoteStateOf(state);
  var list = Array.isArray(rc.targets) ? rc.targets.slice() : [];
  var exists = remoteHasTarget(list, bot.botId, t.targetId);
  var next = exists
    ? list.filter(function (x) { return !(x.botId === bot.botId && x.targetId === t.targetId); })
    : list.concat([{ botId: bot.botId, targetId: t.targetId, channel: bot.channel, label: t.name || t.targetId, feishuIntake: bot.supportsFeishuIntake === true }]);
  var patch = { targets: next };
  if (!exists && rc.enabled !== true) patch.enabled = true;
  remoteSaveConfig(patch, exists ? "已取消推送给「" + (t.name || t.targetId) + "」" : "已勾选「" + (t.name || t.targetId) + "」");
}
function remoteSendTest(bot, t) {
  var key = remoteTargetKey(bot.botId, t.targetId);
  store.set({ remoteBusy: "test:" + key });
  remotePostJson(URLS.remote + "/test", {
    botId: bot.botId, targetId: t.targetId, channel: bot.channel, label: t.name || t.targetId,
  }).then(function (res) {
    store.set({ remoteBusy: "" });
    flash((res && res.message) || "测试消息已发送");
    loadState();
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("发送测试失败：" + String((err && err.message) || err));
  });
}
function remoteBindTarget(bot, t) {
  var key = remoteTargetKey(bot.botId, t.targetId);
  store.set({ remoteBusy: "bind:" + key });
  remotePostJson(URLS.remote + "/bind", { botId: bot.botId, targetId: t.targetId }).then(function (res) {
    store.set({ remoteBusy: "" });
    flash((res && res.message) || "操作完成");
    remoteLoadDiscovery();
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("绑定失败：" + String((err && err.message) || err));
  });
}
function remoteRunLocalCmd(text) {
  store.set({ remoteBusy: "cmd" });
  remotePostJson(URLS.remote + "/command", { channel: "desktop-ui", senderId: "human", text: text }).then(function (res) {
    store.set({ remoteBusy: "" });
    flash((res && res.reply) || "已完成");
    loadState();
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("操作失败：" + String((err && err.message) || err));
  });
}
function remoteRevealOrRotate(action) {
  store.set({ remoteBusy: "token" });
  remotePostJson(URLS.remote + "/token", { action: action }).then(function (res) {
    var tok = (res && res.token) || "";
    store.set({ remoteBusy: "", remoteRevealedToken: tok });
    if (tok) bridgeCopyText(tok, action === "rotate" ? "已重置并复制新密钥" : "已显示并复制手机访问密钥");
    loadState();
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("获取密钥失败：" + String((err && err.message) || err));
  });
}
function remoteNotifySwitch(label, key, notify, busy) {
  var checked = notify[key] !== false;
  return h("label", {
    key: key,
    style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.text, cursor: "pointer" },
  },
  h("input", {
    type: "checkbox", checked: checked, disabled: busy,
    onChange: function () {
      var patch = {};
      patch[key] = !checked;
      remoteSaveConfig({ notify: patch });
    },
  }),
  h("span", null, label));
}
function remoteBotCards(state, rc, busy) {
  var disc = state.remoteDiscovery;
  if (!disc) {
    return h("div", { className: "wb-card" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { className: "wb-muted" }, "点一下查找你电脑里已登录的微信 / QQ / 飞书机器人"),
        h("button", {
          type: "button", className: "wb-btn", "data-tone": "link", "data-remote-discover": "true",
          disabled: state.remoteLoading, onClick: remoteLoadDiscovery,
        }, state.remoteLoading ? "查找中…" : "查找我的微信/QQ")));
  }
  var bots = Array.isArray(disc.bots) ? disc.bots : [];
  if (!bots.length || !bots.some(function (b) { return Array.isArray(b.targets) && b.targets.length > 0; })) {
    return h("div", { className: "wb-card", "data-remote-guide": disc.stage || "empty" },
      h("h4", { className: "wb-card-title" }, "🧭 " + (disc.headline || "三步连上手机")),
      (disc.steps || []).map(function (step, i) {
        return h("p", { key: i, className: "wb-muted", style: { margin: "2px 0" } }, step);
      }));
  }
  return h("div", { style: { display: "grid", gap: 6 } }, bots.map(function (bot) {
    var targets = Array.isArray(bot.targets) ? bot.targets : [];
    return h("div", { key: bot.botId, className: "wb-card" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { style: { fontWeight: 600, fontSize: 12 } }, (bot.channelLabel || "机器人") + " · " + (bot.name || bot.botId)),
        h("span", { className: "wb-chip", style: { color: bot.connected ? C.ok : C.warn } }, bot.connected ? "● 在线" : "○ 离线")),
      targets.length ? targets.map(function (t) {
        var selected = remoteHasTarget(rc.targets, bot.botId, t.targetId);
        var key = remoteTargetKey(bot.botId, t.targetId);
        return h("div", {
          key: key,
          style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, padding: "4px 6px", borderRadius: 6, background: C.bgSoft },
        },
        h("label", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer", flex: 1 } },
          h("input", { type: "checkbox", checked: selected, disabled: busy, onChange: function () { remoteToggleTarget(state, bot, t); } }),
          h("span", null, t.name || t.targetId)),
        h("div", { className: "wb-row" },
          h("button", {
            type: "button", className: "wb-btn", disabled: state.remoteBusy === "test:" + key,
            onClick: function () { remoteSendTest(bot, t); },
          }, state.remoteBusy === "test:" + key ? "发送中…" : "发测试消息"),
          bot.supportsBind ? h("button", {
            type: "button", className: "wb-btn", disabled: state.remoteBusy === "bind:" + key,
            title: "把这个聊天绑定到当前工作区主控，方便手机直接发话指挥",
            onClick: function () { remoteBindTarget(bot, t); },
          }, "连到当前对话") : null));
      }) : h("p", { className: "wb-muted" }, "请先在手机给这个机器人发一句「你好」，再到「设置 → IM 机器人」保存联系人目标。"));
  }));
}
function remoteCommanderBody(state, compact) {
  var rc = remoteStateOf(state);
  var isCompact = compact === true;
  if (!isCompact && !state.remoteDiscovery && !state.remoteLoading && !remoteAutoFetched && typeof setTimeout === "function") {
    remoteAutoFetched = true;
    setTimeout(remoteLoadDiscovery, 0);
  }
  if (isCompact && state.remoteCardOpen !== true) {
    return h("div", { className: "wb-card", "data-remote-compact": "true" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("div", null,
          h("h4", { className: "wb-card-title" }, "📱 手机遥控与远程通知"),
          h("p", { className: "wb-muted" }, "绑定微信 / QQ / 飞书收完成提醒、手机回数字拍板，自带防刷屏与零基础快捷口令。")),
        h("button", {
          type: "button", className: "wb-btn", "data-tone": "link",
          onClick: function () { store.set({ remoteCardOpen: true }); remoteLoadDiscovery(); },
        }, "打开手机遥控设置")));
  }
  var enabled = rc.enabled === true;
  var targets = Array.isArray(rc.targets) ? rc.targets : [];
  var notify = rc.notify || {};
  var busy = state.remoteBusy === "config";
  var deliveries = Array.isArray(rc.recentDeliveries) ? rc.recentDeliveries : [];
  var devOpen = state.remoteDevOpen === true;
  var apiOrigin = (typeof window !== "undefined" && window.location && window.location.origin) ? window.location.origin : "";
  var fullUiUrl = apiOrigin ? (apiOrigin + (rc.mobileUiUrl || (API + "/remote/ui"))) : (rc.mobileUiUrl || (API + "/remote/ui"));
  return h("div", { style: { display: "grid", gap: 8 }, "data-remote-root": "true" },
    h("div", { className: "wb-card" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { className: "wb-chip", style: { color: enabled ? C.ok : C.muted } },
          enabled ? ("● 已开启 · " + targets.length + " 个手机目标") : "○ 手机提醒未开启"),
        h("div", { className: "wb-row" },
          h("button", {
            type: "button", className: "wb-btn", "data-tone": enabled ? "plain" : "link", disabled: busy,
            onClick: function () { remoteSaveConfig({ enabled: !enabled }, enabled ? "已暂停手机提醒" : "已开启手机提醒"); },
          }, enabled ? "暂停提醒" : "开启提醒"),
          h("button", { type: "button", className: "wb-btn", disabled: state.remoteLoading, onClick: remoteLoadDiscovery }, state.remoteLoading ? "刷新中…" : "刷新机器人"))),
      rc.paused ? h("div", { className: "wb-row", style: { justifyContent: "space-between", padding: "6px 8px", borderRadius: 6, background: C.bgSoft } },
        h("span", { style: { fontSize: 12, color: C.warn } }, "⏸ 自动派单已暂停，新任务只排队不启动"),
        h("button", { type: "button", className: "wb-btn", "data-tone": "link", onClick: function () { remoteRunLocalCmd("继续"); } }, "▶ 恢复派单")) : null),
    remoteBotCards(state, rc, busy),
    h("div", { className: "wb-card" },
      h("h4", { className: "wb-card-title" }, "🔔 什么时候给你发消息（默认已帮你防刷屏）"),
      h("div", { style: { display: "grid", gap: 5 } },
        remoteNotifySwitch("需要我拍板做决定时提醒我", "questions", notify, busy),
        remoteNotifySwitch("任务完成或验收没通过时通知我", "qaReviews", notify, busy),
        remoteNotifySwitch("任务卡住、多次返工或冲突时提醒我", "alerts", notify, busy),
        remoteNotifySwitch("远程重启完成后报个平安", "restart", notify, busy))),
    h("div", { className: "wb-card" },
      h("h4", { className: "wb-card-title" }, "💬 手机上直接发这几句就行（不用学任何命令）"),
      h("p", { className: "wb-muted" }, "进度 · 直接回复数字 1 或 2（拍板） · 新建：把按钮调大 · 暂停 · 继续 · 重启"),
      h("div", { className: "wb-row" },
        h("button", { type: "button", className: "wb-btn", onClick: function () { bridgeCopyText("帮我把微信连上远程提醒，任务做完叫我", "已复制一句话许愿示例"); } }, "复制「一句话让 AI 帮你配好」"))),
    deliveries.length ? h("div", { className: "wb-card" },
      h("h4", { className: "wb-card-title" }, "📨 最近发送记录"),
      deliveries.slice(0, 5).map(function (d, i) {
        return h("div", { key: i, style: { fontSize: 11, color: d.ok ? C.text : C.warn } },
          (d.ok ? "✅ " : "⚠ ") + tsLabel(d.at) + " · " + d.summary + (d.hint ? "（" + d.hint + "）" : ""));
      })) : null,
    h("div", { className: "wb-card" },
      h("button", {
        type: "button", className: "wb-link", style: { textAlign: "left", padding: 0 },
        onClick: function () { store.set({ remoteDevOpen: !devOpen }); },
      }, (devOpen ? "▾ " : "▸ ") + "开发者 / 手机网页 / 外部接口（新手不用管）"),
      devOpen ? h("div", { style: { display: "grid", gap: 7, marginTop: 6 } },
        h("div", { className: "wb-row" },
          h("button", {
            type: "button", className: "wb-btn", "data-tone": "link",
            onClick: function () { if (typeof window !== "undefined" && window.open) window.open(fullUiUrl, "_blank"); },
          }, "打开手机遥控网页"),
          h("button", { type: "button", className: "wb-btn", onClick: function () { bridgeCopyText(fullUiUrl, "已复制手机网页地址"); } }, "复制网页地址")),
        h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
          h("span", { className: "wb-muted" }, "密钥：" + (state.remoteRevealedToken || rc.tokenHint || "已生成")),
          h("div", { className: "wb-row" },
            h("button", { type: "button", className: "wb-btn", onClick: function () { remoteRevealOrRotate("reveal"); } }, "显示并复制"),
            h("button", { type: "button", className: "wb-btn", onClick: function () { remoteRevealOrRotate("rotate"); } }, "重置密钥"))),
        h("div", { className: "wb-row" },
          h("input", {
            className: "wb-input", style: { flex: 1 },
            value: state.remoteWebhookDraft || rc.webhookUrl || "",
            placeholder: "可选外部 Webhook 网址（如 https://...）",
            onChange: function (e) { store.set({ remoteWebhookDraft: e.target.value }); },
          }),
          h("button", {
            type: "button", className: "wb-btn",
            onClick: function () { remoteSaveConfig({ webhookUrl: state.remoteWebhookDraft || "" }, "已更新 Webhook 地址"); },
          }, "保存"))) : null));
}
