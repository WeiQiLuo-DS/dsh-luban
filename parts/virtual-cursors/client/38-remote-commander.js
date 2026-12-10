/* Agent-guided remote setup + optional dsh-im reference adapter + /remote/guide & seeder. ES5 only. */
var remoteAutoFetched = false;
function remoteStateOf(state) { return (state && state.remoteCommander) || {}; }
function remotePostJson(url, body) {
  if (typeof fetch !== "function") return Promise.reject(new Error("fetch unavailable"));
  return fetch(withContextQuery(url), {
    method: "POST",
    headers: { "content-type": "application/json", "x-workbench-remote": "1", "x-workbench-client": "1" },
    body: JSON.stringify(body || {})
  }).then(function (r) {
    return r.json().then(function (d) {
      if (!r.ok) throw new Error((d && (d.message || d.error)) || ("HTTP " + r.status));
      return d;
    });
  });
}
function resolveRemoteEndpointUrl(raw, fallbackPath, apiOrigin) {
  var val = String(raw || "").trim() || fallbackPath;
  if (/^https?:\/\//i.test(val)) return val;
  return apiOrigin ? (apiOrigin + val) : val;
}
function remoteLoadDiscovery() {
  if (typeof fetch !== "function") return Promise.resolve(null);
  store.set({ remoteLoading: true });
  return fetchJson(withContextQuery(URLS.remote + "/discover")).then(function (res) {
    store.set({ remoteLoading: false, remoteDiscovery: res });
    return res;
  }).catch(function (err) {
    store.set({ remoteLoading: false });
    flash("刷新状态失败：" + String((err && err.message) || err));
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
function remoteTargetKey(botId, targetId) { return String(botId || "") + "::" + String(targetId || ""); }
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
  remotePostJson(URLS.remote + "/test", { botId: bot.botId, targetId: t.targetId, channel: bot.channel, label: t.name || t.targetId }).then(function (res) {
    store.set({ remoteBusy: "" }); flash((res && res.message) || "测试消息已发送"); loadState();
  }).catch(function (err) {
    store.set({ remoteBusy: "" }); flash("发送测试失败：" + String((err && err.message) || err));
  });
}
function remoteBindTarget(bot, t) {
  var key = remoteTargetKey(bot.botId, t.targetId);
  store.set({ remoteBusy: "bind:" + key });
  remotePostJson(URLS.remote + "/bind", { botId: bot.botId, targetId: t.targetId }).then(function (res) {
    store.set({ remoteBusy: "" }); flash((res && res.message) || "操作完成"); remoteLoadDiscovery();
  }).catch(function (err) {
    store.set({ remoteBusy: "" }); flash("绑定失败：" + String((err && err.message) || err));
  });
}
function remoteRunLocalCmd(text) {
  store.set({ remoteBusy: "cmd" });
  remotePostJson(URLS.remote + "/command", { channel: "desktop-ui", senderId: "human", text: text }).then(function (res) {
    store.set({ remoteBusy: "" }); flash((res && res.reply) || "已完成"); loadState();
  }).catch(function (err) {
    store.set({ remoteBusy: "" }); flash("操作失败：" + String((err && err.message) || err));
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
    store.set({ remoteBusy: "" }); flash("获取密钥失败：" + String((err && err.message) || err));
  });
}
function remoteSeedTemplate(template, busyKey, refreshAfter) {
  store.set({ remoteBusy: busyKey });
  return remotePostJson(URLS.remote + "/seed-adapter", { template: template, scope: "global" }).then(function (res) {
    store.set({ remoteBusy: "" });
    var dir = (res && res.targetDir) || "";
    if (template === "companion") {
      flash((res && res.nextStep) || ("已装入无线移动伴侣扩展零件到 " + dir + "，正在热挂载…"));
      if (refreshAfter) loadState();
    } else {
      var count = (res && Array.isArray(res.written) ? res.written.length : 0);
      flash(count > 0 ? ("已生成 " + count + " 份教具样板到 " + dir) : ("样板已存在于 " + dir));
    }
    return res;
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash((template === "companion" ? "装入移动伴侣零件失败：" : "生成样板失败：") + String((err && err.message) || err));
    return null;
  });
}
function remoteSeedExamples() { return remoteSeedTemplate("all", "seed", false); }
function remoteInstallCompanion() { return remoteSeedTemplate("companion", "companion", true); }
function remoteNotifySwitch(label, key, notify, busy) {
  var checked = notify[key] !== false;
  return h("label", { key: key, style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: C.text, cursor: "pointer" } },
    h("input", { type: "checkbox", checked: checked, disabled: busy, onChange: function () { var patch = {}; patch[key] = !checked; remoteSaveConfig({ notify: patch }); } }),
    h("span", null, label));
}
function remoteDshImSection(state, rc, busy) {
  var disc = state.remoteDiscovery;
  if (!disc) {
    return h("div", { className: "wb-card", "data-remote-ref": "dsh-im" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { style: { fontWeight: 600, fontSize: 12 } }, "🧩 内置示范教具 · dsh-im（可选）"),
        h("button", { type: "button", className: "wb-btn", "data-remote-discover": "true", disabled: state.remoteLoading, onClick: remoteLoadDiscovery }, state.remoteLoading ? "检查中…" : "检查本机机器人")));
  }
  var bots = Array.isArray(disc.bots) ? disc.bots : [];
  if (!disc.available) {
    return h("div", { className: "wb-card", "data-remote-ref": "dsh-im", "data-remote-guide": "optional" },
      h("h4", { className: "wb-card-title" }, "🧩 内置示范教具 · dsh-im（未启用，不影响使用）"),
      h("p", { className: "wb-muted" }, "你没装 dsh-im 完全没关系——点上方「告诉 AI」就能接入你自己的软件，或用下方自带手机网页。"));
  }
  if (!bots.length || !bots.some(function (b) { return Array.isArray(b.targets) && b.targets.length > 0; })) {
    return h("div", { className: "wb-card", "data-remote-ref": "dsh-im", "data-remote-guide": disc.stage || "empty" },
      h("h4", { className: "wb-card-title" }, "🧩 内置示范教具 · dsh-im（" + (disc.headline || "可选") + "）"),
      (disc.steps || []).map(function (step, i) { return h("p", { key: i, className: "wb-muted", style: { margin: "2px 0" } }, step); }));
  }
  return h("div", { style: { display: "grid", gap: 6 }, "data-remote-ref": "dsh-im" },
    h("div", { className: "wb-row", style: { justifyContent: "space-between", padding: "0 2px" } },
      h("span", { style: { fontWeight: 600, fontSize: 12 } }, "🧩 内置示范教具 · dsh-im（本机已检出，可选直接勾选）"),
      h("span", { className: "wb-muted" }, "不用它也可通过上方 AI 接其他工具")),
    bots.map(function (bot) {
      var targets = Array.isArray(bot.targets) ? bot.targets : [];
      return h("div", { key: bot.botId, className: "wb-card" },
        h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
          h("span", { style: { fontWeight: 600, fontSize: 12 } }, (bot.channelLabel || "机器人") + " · " + (bot.name || bot.botId)),
          h("span", { className: "wb-chip", style: { color: bot.connected ? C.ok : C.warn } }, bot.connected ? "● 在线" : "○ 离线")),
        targets.length ? targets.map(function (t) {
          var selected = remoteHasTarget(rc.targets, bot.botId, t.targetId);
          var key = remoteTargetKey(bot.botId, t.targetId);
          return h("div", { key: key, style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, padding: "4px 6px", borderRadius: 6, background: C.bgSoft } },
            h("label", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: 12, cursor: "pointer", flex: 1 } },
              h("input", { type: "checkbox", checked: selected, disabled: busy, onChange: function () { remoteToggleTarget(state, bot, t); } }),
              h("span", null, t.name || t.targetId)),
            h("div", { className: "wb-row" },
              h("button", { type: "button", className: "wb-btn", disabled: state.remoteBusy === "test:" + key, onClick: function () { remoteSendTest(bot, t); } }, state.remoteBusy === "test:" + key ? "发送中…" : "发测试消息"),
              bot.supportsBind ? h("button", { type: "button", className: "wb-btn", disabled: state.remoteBusy === "bind:" + key, title: "把这个聊天绑定到当前工作区主控，方便手机直接发话指挥", onClick: function () { remoteBindTarget(bot, t); } }, "连到当前对话") : null));
        }) : h("p", { className: "wb-muted" }, "在手机给这个机器人发一句「你好」，再到「设置 → IM 机器人」保存联系人目标即可勾选。"));
    }));
}
function remoteCompanionCard(state, rc) {
  var mc = state && state.mobileCompanion;
  if (!mc || typeof mc !== "object") {
    var installing = state && state.remoteBusy === "companion";
    return h("div", { className: "wb-card", "data-remote-companion": "missing" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("h4", { className: "wb-card-title" }, "📡 无线移动伴侣生态零件（未装入）"),
        h("span", { className: "wb-chip", style: { color: C.muted } }, "热插拔扩展")),
      h("p", { className: "wb-muted" }, "装入后零重启热长出局域网网关（默认 :8952）、wb_mobile 副屏工具与 worker.errand 外勤轻骑角色，支持任意兼容无线伴侣客户端。"),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link", "data-seed-companion": "true",
        disabled: installing, onClick: remoteInstallCompanion
      }, installing ? "正在装入零件…" : "🧩 一键装入无线移动伴侣扩展零件"));
  }
  var mob = (mc.mobileDevice && typeof mc.mobileDevice === "object") ? mc.mobileDevice : {};
  var mobOnline = mob.online === true;
  var mobText = mobOnline ? ("📱 移动伴侣在线 · " + (mob.deviceName || mob.deviceId || "已就绪")) : "📱 移动伴侣待连接";
  var urls = Array.isArray(mc.candidateUrls) ? mc.candidateUrls : [];
  var portVal = mc.lanPort != null ? mc.lanPort : 0;
  var portDesc = mc.lanListening ? ("端口 " + portVal + " 监听中" + (mc.lanFallbackFrom ? ("（默认 " + mc.lanFallbackFrom + " 占用，已顺延）") : "")) : ("端口 " + portVal + " 未监听");
  var lanState = portDesc + (mc.lanError ? ("（" + mc.lanError + "）") : "");
  var activeQr = (state && state.remoteQrUrl) || "";
  return h("div", { className: "wb-card", "data-remote-companion": "true" },
    h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
      h("h4", { className: "wb-card-title" }, "📡 无线移动伴侣生态零件（" + (mobOnline ? "在线" : "待配置") + "）"),
      h("span", { className: "wb-chip", style: { color: mobOnline ? C.ok : C.muted } }, mobText)),
    h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
      h("span", { className: "wb-muted" }, "局域网服务：" + lanState),
      rc.errandRoleId ? h("span", { className: "wb-muted" }, "外勤角色：" + rc.errandRoleId) : null),
    urls.length ? h("div", { style: { display: "grid", gap: 4 } }, urls.slice(0, 4).map(function (u) {
      return h("div", { key: u, style: { display: "grid", gap: 4 } },
        h("div", { className: "wb-row", style: { justifyContent: "space-between", background: C.bgSoft, padding: "3px 6px", borderRadius: 6 } },
          h("code", { style: { fontSize: 11, wordBreak: "break-all" } }, u),
          h("div", { className: "wb-row", style: { gap: 4 } },
            h("button", { type: "button", className: "wb-btn", "data-companion-qr": u, onClick: function () { store.set({ remoteQrUrl: activeQr === u ? "" : u }); } }, "📱 二维码"),
            h("button", { type: "button", className: "wb-btn", onClick: function () { bridgeCopyText(u, "已复制无线接入地址"); } }, "复制"))),
        activeQr === u && typeof renderQrPreviewBox === "function" ? renderQrPreviewBox(u, "扫码直连无线伴侣网关", function () { store.set({ remoteQrUrl: "" }); }) : null);
    })) : h("p", { className: "wb-muted" }, "开启网关后将自动展示可直连的局域网/热点地址，供移动伴侣客户端扫码或直连。"),
    typeof renderCompanionOutboundControls === "function" ? renderCompanionOutboundControls(state, mc) : null);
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
          h("p", { className: "wb-muted" }, "通用一进一出遥控插座：支持移动伴侣客户端或微信 / QQ / 飞书 / Telegram / 手机网页接入。")),
        h("button", { type: "button", className: "wb-btn", "data-tone": "link", onClick: function () { store.set({ remoteCardOpen: true }); remoteLoadDiscovery(); } }, "打开配置向导")));
  }
  var enabled = rc.enabled === true;
  var targets = Array.isArray(rc.targets) ? rc.targets : [];
  var notify = rc.notify || {};
  var busy = state.remoteBusy === "config";
  var deliveries = Array.isArray(rc.recentDeliveries) ? rc.recentDeliveries : [];
  var devOpen = state.remoteDevOpen === true;
  var apiOrigin = (typeof window !== "undefined" && window.location && window.location.origin) ? window.location.origin : "";
  var fullUiUrl = resolveRemoteEndpointUrl(rc.mobileUiUrl, API + "/remote/ui", apiOrigin);
  var guideBase = resolveRemoteEndpointUrl(rc.guideEndpoint, API + "/remote/guide", apiOrigin);
  var fullGuideUrl = guideBase + (guideBase.indexOf("?") >= 0 ? "&" : "?") + "format=markdown";
  var webhookVal = (state.remoteWebhookDraft !== undefined && state.remoteWebhookDraft !== null) ? String(state.remoteWebhookDraft) : (rc.webhookUrl || "");
  var mc = state && state.mobileCompanion;
  var lanUiUrl = (rc && rc.lanMobileUiUrl) || (mc && mc.lanListening && Array.isArray(mc.candidateUrls) && mc.candidateUrls[0] ? (mc.candidateUrls[0] + "/ui") : "");
  var activeQr = (state && state.remoteQrUrl) || "";
  var portDraftVal = state.remoteLanPortDraft !== undefined ? state.remoteLanPortDraft : (mc && mc.lanPort != null ? String(mc.lanPort) : (rc.lanPort != null ? String(rc.lanPort) : "0"));
  return h("div", { style: { display: "grid", gap: 8 }, "data-remote-root": "true" },
    h("div", { className: "wb-card", "data-remote-wizard": "true" },
      h("h4", { className: "wb-card-title" }, "🧙 告诉 AI 你想怎么遥控（零配置，推荐）"),
      h("p", { className: "wb-muted" }, "移动伴侣客户端、微信、QQ、飞书、Telegram、钉钉群、Bark、Server酱、Siri 快捷指令、浏览器都能接——点下面复制一句发给对话里的 AI，它会帮你挑最省事的方案并配好。"),
      h("div", { className: "wb-row" },
        h("button", { type: "button", className: "wb-btn", "data-tone": "link", onClick: function () { bridgeCopyText("我想用手机远程查看和指挥工作台，请先调 wb_remote(guide) 看本机环境，再问我 2 个问题帮我挑最省事的方案并配好", "已复制：发给 AI 即可开始向导"); } }, "✨ 帮我选最省事的遥控方式"),
        h("button", { type: "button", className: "wb-btn", onClick: function () { bridgeCopyText("帮我把手头现有的机器人/推送链接（如 Bark/钉钉群/Telegram/ntfy）接到工作台：请先查 wb_remote(guide)，需要写适配器就放全局目录", "已复制：接入现有工具话术"); } }, "💬 接我自己的机器人 / 推送链接"),
        h("button", { type: "button", className: "wb-btn", onClick: function () { bridgeCopyText("我想用手机浏览器或 iPhone 快捷指令遥控工作台，请查 wb_remote(guide) 并手把手教我连", "已复制：手机网页/快捷指令话术"); } }, "📱 教我用手机网页 / 快捷指令"),
        typeof renderRemoteAiCardButton === "function" ? renderRemoteAiCardButton(state, rc) : null)),
    remoteCompanionCard(state, rc),
    h("div", { className: "wb-card" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { className: "wb-chip", style: { color: enabled ? C.ok : C.muted } }, enabled ? ("● 远程提醒已开启（" + targets.length + " 个内置目标）") : "○ 远程提醒未开启"),
        h("div", { className: "wb-row" },
          h("button", { type: "button", className: "wb-btn", "data-tone": enabled ? "plain" : "link", disabled: busy, onClick: function () { remoteSaveConfig({ enabled: !enabled }, enabled ? "已暂停远程提醒" : "已开启远程提醒"); } }, enabled ? "暂停提醒" : "开启提醒"),
          h("button", { type: "button", className: "wb-btn", disabled: state.remoteLoading, onClick: remoteLoadDiscovery }, state.remoteLoading ? "刷新中…" : "刷新状态"))),
      rc.paused ? h("div", { className: "wb-row", style: { justifyContent: "space-between", padding: "6px 8px", borderRadius: 6, background: C.bgSoft } },
        h("span", { style: { fontSize: 12, color: C.warn } }, "⏸ 自动派单已暂停，新任务只排队不启动"),
        h("button", { type: "button", className: "wb-btn", "data-tone": "link", onClick: function () { remoteRunLocalCmd("继续"); } }, "▶ 恢复派单")) : null,
      h("div", { style: { display: "grid", gap: 5, marginTop: 4 } },
        remoteNotifySwitch("需要我拍板做决定时提醒我", "questions", notify, busy),
        remoteNotifySwitch("任务完成或验收没通过时通知我", "qaReviews", notify, busy),
        remoteNotifySwitch("任务卡住、多次返工或冲突时提醒我", "alerts", notify, busy),
        remoteNotifySwitch("远程重启完成后报个平安", "restart", notify, busy))),
    h("div", { className: "wb-card", "data-remote-mobile-ui": "true" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("div", null, h("h4", { className: "wb-card-title" }, "🌐 自带手机网页教具（免装任何插件）"), h("p", { className: "wb-muted" }, "同一 Wi-Fi 或 Tailscale 下用手机浏览器直接点开；手机上也支持发「进度」「1」「新建：xxx」「暂停/继续」。")),
        h("div", { className: "wb-row" },
          h("button", { type: "button", className: "wb-btn", "data-tone": "link", onClick: function () { if (typeof window !== "undefined" && window.open) window.open(fullUiUrl, "_blank"); } }, "打开遥控网页"),
          h("button", { type: "button", className: "wb-btn", "data-copy-mobile-ui": "true", onClick: function () { var t = lanUiUrl || fullUiUrl, w = !lanUiUrl && /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(t), m = w ? "⚠ 当前未监听局域网网关，仅复制了本机回环地址（手机无法直接打开）" : "已复制手机网页地址"; bridgeCopyText(t, m); if (w) flash(m); } }, "复制地址"),
          lanUiUrl ? h("button", { type: "button", className: "wb-btn", "data-mobile-ui-qr": "true", onClick: function () { store.set({ remoteQrUrl: activeQr === lanUiUrl ? "" : lanUiUrl }); } }, "📱 手机扫码") : null)),
      lanUiUrl && activeQr === lanUiUrl && typeof renderQrPreviewBox === "function" ? renderQrPreviewBox(lanUiUrl, "手机扫码打开遥控网页", function () { store.set({ remoteQrUrl: "" }); }) : null),
    remoteDshImSection(state, rc, busy),
    deliveries.length ? h("div", { className: "wb-card" },
      h("h4", { className: "wb-card-title" }, "📨 最近发送记录"),
      deliveries.slice(0, 5).map(function (d, i) {
        return h("div", { key: i, style: { fontSize: 11, color: d.ok ? C.text : C.warn } },
          (d.ok ? "✅ " : "⚠ ") + tsLabel(d.at) + " · " + d.summary + (d.hint ? "（" + d.hint + "）" : ""));
      })) : null,
    h("div", { className: "wb-card" },
      h("button", { type: "button", className: "wb-link", style: { textAlign: "left", padding: 0 }, onClick: function () { store.set({ remoteDevOpen: !devOpen }); } },
        (devOpen ? "▾ " : "▸ ") + "开发者 / 活接入指南 / 单文件教具样板（新手不用管）"),
      devOpen ? h("div", { style: { display: "grid", gap: 7, marginTop: 6 } },
        h("div", { className: "wb-row" },
          h("button", { type: "button", className: "wb-btn", onClick: function () { if (typeof window !== "undefined" && window.open) window.open(fullGuideUrl, "_blank"); } }, "查看活接入指南 /remote/guide"),
          h("button", { type: "button", className: "wb-btn", disabled: state.remoteBusy === "seed", onClick: remoteSeedExamples }, state.remoteBusy === "seed" ? "生成中…" : "生成单文件教具样板")),
        rc.globalPartsDir ? h("span", { className: "wb-muted" }, "个人全局适配器目录：" + rc.globalPartsDir) : null,
        h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
          h("span", { className: "wb-muted" }, "访问密钥：" + (state.remoteRevealedToken || rc.tokenHint || "已生成")),
          h("div", { className: "wb-row" },
            h("button", { type: "button", className: "wb-btn", onClick: function () { remoteRevealOrRotate("reveal"); } }, "显示并复制"),
            h("button", { type: "button", className: "wb-btn", onClick: function () { remoteRevealOrRotate("rotate"); } }, "重置密钥"))),
        h("div", { className: "wb-row" },
          h("span", { className: "wb-muted" }, "无线伴侣端口："),
          h("input", {
            type: "number", min: 0, max: 65535, className: "wb-input", style: { width: 120 }, "data-remote-lan-port": "true",
            value: portDraftVal, placeholder: "0=自动或1024-65535",
            onChange: function (e) { store.set({ remoteLanPortDraft: e.target.value }); }
          }),
          h("button", {
            type: "button", className: "wb-btn", "data-remote-lan-port-save": "true", disabled: busy,
            onClick: function () {
              var p = parseInt(String(portDraftVal).trim(), 10);
              if (isNaN(p) || (p !== 0 && (p < 1024 || p > 65535))) { flash("端口需为 0（自动）或 1024..65535"); return; }
              remoteSaveConfig({ lanPort: p }, "已更新无线伴侣端口配置").then(function (r) { if (r) store.set({ remoteLanPortDraft: undefined }); });
            }
          }, "保存端口")),
        h("div", { className: "wb-row" },
          h("input", {
            className: "wb-input", style: { flex: 1 }, "data-remote-webhook-input": "true",
            value: webhookVal, placeholder: "可选外部 Webhook 网址（如 https://...）",
            onChange: function (e) { store.set({ remoteWebhookDraft: e && e.target ? e.target.value : "" }); }
          }),
          webhookVal ? h("button", {
            type: "button", className: "wb-btn", "data-remote-webhook-clear": "true", disabled: busy,
            onClick: function () { store.set({ remoteWebhookDraft: "" }); }
          }, "清空") : null,
          h("button", {
            type: "button", className: "wb-btn", "data-remote-webhook-save": "true", disabled: busy,
            onClick: function () {
              var cleanHook = String(webhookVal || "").trim();
              remoteSaveConfig({ webhookUrl: cleanHook }, cleanHook ? "已更新 Webhook 地址" : "已清空 Webhook 地址").then(function (r) {
                if (!r) return;
                var curRc = remoteStateOf(store.get());
                store.set({ remoteWebhookDraft: cleanHook ? undefined : "", remoteCommander: Object.assign({}, curRc, { webhookUrl: cleanHook }) });
              });
            }
          }, "保存"))) : null));
}
