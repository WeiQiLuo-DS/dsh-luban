/* Zero-firewall phone companion outbound scan & pairing controls (ES5). */
var MOBILE_DISCOVER_URL = API + "/remote/mobile/discover";
var MOBILE_PAIR_URL = API + "/remote/mobile/pair";

function companionDiscover() {
  if (typeof fetch !== "function") return Promise.resolve(null);
  store.set({ remoteBusy: "mobile-discover" });
  return remotePostJson(MOBILE_DISCOVER_URL, {}).then(function (res) {
    var firstHost = (res && (res.found || res.phoneHost))
      || (res && Array.isArray(res.devices) && res.devices[0] && res.devices[0].host)
      || (res && Array.isArray(res.candidates) && res.candidates[0]) || "";
    var pairErr = (res && res.pairError) ? String(res.pairError) : "";
    var patch = { remoteBusy: "", companionScanResult: res || {}, companionPairError: pairErr };
    if (firstHost) patch.companionHostDraft = String(firstHost);
    store.set(patch);
    var msg = pairErr
      ? ((firstHost ? ("发现手机 " + firstHost + "：") : "") + pairErr + "（请填入手机显示的 6 位配对码后点「直连配对」）")
      : ((res && res.message) || (firstHost ? ("发现局域网手机：" + firstHost) : "局域网手机扫描完成"));
    flash(msg);
    if (typeof loadState === "function") loadState();
    return res;
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("扫描局域网手机失败：" + String((err && err.message) || err));
    return null;
  });
}

function companionPair(phoneHost, pairingCode) {
  var host = String(phoneHost || "").trim();
  var code = String(pairingCode || "").trim();
  if (!host) {
    flash("请输入手机 IP:端口（或先点击「🔍 扫描局域网手机」）");
    return Promise.resolve(null);
  }
  if (typeof fetch !== "function") return Promise.resolve(null);
  store.set({ remoteBusy: "mobile-pair" });
  var payload = { phoneHost: host };
  if (code) payload.pairingCode = code;
  return remotePostJson(MOBILE_PAIR_URL, payload).then(function (res) {
    store.set({ remoteBusy: "", companionHostDraft: "", companionCodeDraft: "", companionPairError: "" });
    flash((res && res.message) || ("已直连配对手机伴侣：" + ((res && res.companionUrl) || host)));
    if (typeof loadState === "function") loadState();
    return res;
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("直连配对失败：" + String((err && err.message) || err));
    return null;
  });
}

function collectCompanionCandidates(scan) {
  var out = [];
  var seen = {};
  var raw = (scan && Array.isArray(scan.devices) ? scan.devices : [])
    .concat(scan && Array.isArray(scan.candidates) ? scan.candidates : []);
  for (var i = 0; i < raw.length; i += 1) {
    var d = raw[i];
    var hst = String((d && d.host) || d || "").trim();
    if (!hst || seen[hst]) continue;
    seen[hst] = true;
    out.push(d && typeof d === "object" ? d : { host: hst });
  }
  return out;
}

function buildRemoteAiBootstrapCard(state, rc, tok) {
  var mc = state && state.mobileCompanion && typeof state.mobileCompanion === "object" ? state.mobileCompanion : null;
  var mob = mc && mc.mobileDevice && typeof mc.mobileDevice === "object" ? mc.mobileDevice : null;
  var man = mob && mob.manifest && typeof mob.manifest === "object" ? mob.manifest : null;
  var apiOrigin = (typeof window !== "undefined" && window.location && window.location.origin) ? window.location.origin : "";
  var rawBase = (mc && mc.lanListening && Array.isArray(mc.candidateUrls) && mc.candidateUrls[0])
    ? mc.candidateUrls[0]
    : (apiOrigin + API + "/remote");
  var base = String(rawBase || "").replace(/\/+$/, "");
  var tokenText = String(tok || "").trim();
  var lines = [
    "### DSH 外骨骼工作台 (dsh-exoskeleton) · AI 接入引导卡",
    "- Skill 说明书: " + base + "/skill.md" + (tokenText ? ("?token=" + tokenText) : ""),
    "- Streamable HTTP MCP: " + base + "/mcp",
    tokenText ? ("- Authorization: Bearer " + tokenText) : "- Authorization: Bearer <token>",
    "- 本机动态端点发现文件: ~/.dsh/workbench-v2/runtime-endpoint.json",
  ];
  if (man) {
    var cName = String(man.name || (mob && mob.deviceName) || "无线移动伴侣客户端");
    var cBase = (mob && mob.companionUrl) ? String(mob.companionUrl).replace(/\/+$/, "") : "";
    if (man.skillPath) {
      var sPath = String(man.skillPath);
      var sFull = (!/^https?:\/\//i.test(sPath) && cBase) ? (cBase + (sPath.charAt(0) === "/" ? "" : "/") + sPath) : sPath;
      lines.push("- 伴侣客户端 (" + cName + ") Skill 路径: " + sFull);
    }
    if (man.mcpPath) {
      var mPath = String(man.mcpPath);
      var mFull = (!/^https?:\/\//i.test(mPath) && cBase) ? (cBase + (mPath.charAt(0) === "/" ? "" : "/") + mPath) : mPath;
      lines.push("- 伴侣客户端 (" + cName + ") MCP 路径: " + mFull);
    }
  }
  return lines.join("\n");
}

function copyRemoteAiBootstrapCard(state, rc) {
  var existingTok = state && state.remoteRevealedToken ? String(state.remoteRevealedToken).trim() : "";
  if (existingTok) {
    var readyCard = buildRemoteAiBootstrapCard(state, rc, existingTok);
    bridgeCopyText(readyCard, "已复制 AI 接入引导卡");
    return Promise.resolve(readyCard);
  }
  if (typeof fetch !== "function") {
    var offlineCard = buildRemoteAiBootstrapCard(state, rc, "");
    bridgeCopyText(offlineCard, "已复制 AI 接入引导卡");
    return Promise.resolve(offlineCard);
  }
  store.set({ remoteBusy: "ai-card" });
  return remotePostJson(URLS.remote + "/token", { action: "reveal" }).then(function (res) {
    var tok = (res && res.token) ? String(res.token).trim() : "";
    store.set({ remoteBusy: "", remoteRevealedToken: tok });
    var curState = (typeof store.get === "function" ? store.get() : null) || state;
    var card = buildRemoteAiBootstrapCard(curState, rc, tok);
    bridgeCopyText(card, "已复制 AI 接入引导卡");
    return card;
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("获取访问密钥失败：" + String((err && err.message) || err));
    return null;
  });
}

function renderRemoteAiCardButton(state, rc) {
  var busy = state && state.remoteBusy === "ai-card";
  return h("button", {
    type: "button",
    className: "wb-btn",
    "data-remote-ai-card": "true",
    disabled: busy,
    onClick: function () { copyRemoteAiBootstrapCard(state, rc); },
  }, busy ? "生成引导卡…" : "📋 复制 AI 接入引导卡");
}

function renderCompanionOutboundControls(state, mc) {
  var ob = (mc && mc.outbound && typeof mc.outbound === "object") ? mc.outbound : {};
  var mob = (mc && mc.mobileDevice && typeof mc.mobileDevice === "object") ? mc.mobileDevice : {};
  var man = (mob && mob.manifest && typeof mob.manifest === "object") ? mob.manifest : null;
  var manifestParts = [];
  if (man) {
    if (man.name) manifestParts.push(String(man.name));
    if (man.summary) manifestParts.push(String(man.summary));
    var rCount = Array.isArray(man.savedRecipes) ? man.savedRecipes.length : 0;
    var oCount = Array.isArray(man.ops) ? man.ops.length : 0;
    if (rCount || oCount || !manifestParts.length) manifestParts.push("配方 " + rCount + " · 操作 " + oCount);
  }
  var manifestLine = manifestParts.length ? manifestParts.join(" · ") : "";
  var active = ob.active === true;
  var scanning = state && state.remoteBusy === "mobile-discover";
  var pairing = state && state.remoteBusy === "mobile-pair";
  var hostVal = state && state.companionHostDraft !== undefined ? state.companionHostDraft : "";
  var codeVal = state && state.companionCodeDraft !== undefined ? state.companionCodeDraft : "";
  var scan = state && state.companionScanResult && typeof state.companionScanResult === "object" ? state.companionScanResult : null;
  var devs = collectCompanionCandidates(scan);
  var pairErr = (state && state.companionPairError !== undefined) ? state.companionPairError : (scan && scan.pairError ? String(scan.pairError) : "");
  var badgeText = active ? "🟢 免防火墙直连在线" : "📡 自动探测局域网手机 (UDP / 子网 / 本地隧道)";
  return h("div", {
    style: { display: "grid", gap: 6, marginTop: 4, paddingTop: 8, borderTop: "1px dashed " + C.border },
    "data-companion-outbound": active ? "active" : "standby",
  },
  h("div", { className: "wb-row", style: { justifyContent: "space-between", alignItems: "center" } },
    h("span", { className: "wb-chip", "data-companion-channel-badge": "true", style: { color: active ? C.ok : C.link } }, badgeText),
    h("button", {
      type: "button", className: "wb-btn", "data-companion-discover": "true",
      disabled: scanning || pairing, onClick: companionDiscover,
    }, scanning ? "扫描中…" : "🔍 扫描局域网手机")),
  manifestLine ? h("span", { className: "wb-muted", "data-companion-manifest": "true" }, manifestLine) : null,
  active && ob.companionUrl ? h("span", { className: "wb-muted" },
    "直连地址：" + ob.companionUrl + (ob.paired ? " · 已配对" : "") + (typeof ob.relayedCount === "number" ? (" · 已中继 " + ob.relayedCount + " 次") : "")) : null,
  ob.error ? h("span", { className: "wb-muted", style: { color: C.warn } }, "直连提示：" + ob.error) : null,
  pairErr ? h("span", { className: "wb-muted", "data-companion-pair-error": "true", style: { color: C.warn } }, "配对提示：" + pairErr) : null,
  devs.length ? h("div", { className: "wb-row", style: { gap: 4 } }, devs.slice(0, 3).map(function (d, idx) {
    var hst = String((d && d.host) || d || "");
    return h("button", {
      key: hst || idx, type: "button", className: "wb-pill",
      onClick: function () { store.set({ companionHostDraft: hst }); },
    }, "📱 " + ((d && d.name) ? (d.name + " (" + hst + ")") : hst));
  })) : null,
  h("div", { className: "wb-row", style: { gap: 5 } },
    h("input", {
      className: "wb-input", style: { flex: 1, minWidth: 130 }, "data-companion-host-input": "true",
      value: hostVal, placeholder: "手机 IP:端口（如 192.168.1.45:8953）",
      onChange: function (e) { store.set({ companionHostDraft: e && e.target ? e.target.value : "" }); },
    }),
    h("input", {
      className: "wb-input", style: { width: 96 }, "data-companion-code-input": "true",
      value: codeVal, placeholder: "6位配对码(选填)",
      onChange: function (e) { store.set({ companionCodeDraft: e && e.target ? e.target.value : "" }); },
    }),
    h("button", {
      type: "button", className: "wb-btn", "data-tone": "link", "data-companion-pair": "true",
      disabled: pairing || scanning,
      onClick: function () { companionPair(hostVal, codeVal); },
    }, pairing ? "配对中…" : "🔗 直连配对")));
}
