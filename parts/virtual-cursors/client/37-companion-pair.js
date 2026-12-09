/* Zero-firewall phone companion outbound scan & :8953 pairing controls (ES5). */
var MOBILE_DISCOVER_URL = API + "/remote/mobile/discover";
var MOBILE_PAIR_URL = API + "/remote/mobile/pair";

function companionDiscover() {
  if (typeof fetch !== "function") return Promise.resolve(null);
  store.set({ remoteBusy: "mobile-discover" });
  return remotePostJson(MOBILE_DISCOVER_URL, {}).then(function (res) {
    var firstHost = (res && res.phoneHost) || (res && Array.isArray(res.devices) && res.devices[0] && res.devices[0].host) || "";
    var patch = { remoteBusy: "", companionScanResult: res || {} };
    if (firstHost && !store.get().companionHostDraft) patch.companionHostDraft = String(firstHost);
    store.set(patch);
    flash((res && res.message) || (firstHost ? ("发现局域网手机：" + firstHost) : "局域网手机扫描完成"));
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
    flash("请输入手机 IP:8953（或先点击「🔍 扫描局域网手机」）");
    return Promise.resolve(null);
  }
  if (typeof fetch !== "function") return Promise.resolve(null);
  store.set({ remoteBusy: "mobile-pair" });
  var payload = { phoneHost: host };
  if (code) payload.pairingCode = code;
  return remotePostJson(MOBILE_PAIR_URL, payload).then(function (res) {
    store.set({ remoteBusy: "", companionHostDraft: "", companionCodeDraft: "" });
    flash((res && res.message) || ("已直连配对手机伴侣：" + ((res && res.companionUrl) || host)));
    if (typeof loadState === "function") loadState();
    return res;
  }).catch(function (err) {
    store.set({ remoteBusy: "" });
    flash("直连配对失败：" + String((err && err.message) || err));
    return null;
  });
}

function renderCompanionOutboundControls(state, mc) {
  var ob = (mc && mc.outbound && typeof mc.outbound === "object") ? mc.outbound : {};
  var active = ob.active === true;
  var scanning = state && state.remoteBusy === "mobile-discover";
  var pairing = state && state.remoteBusy === "mobile-pair";
  var hostVal = state && state.companionHostDraft !== undefined ? state.companionHostDraft : "";
  var codeVal = state && state.companionCodeDraft !== undefined ? state.companionCodeDraft : "";
  var scan = state && state.companionScanResult && typeof state.companionScanResult === "object" ? state.companionScanResult : null;
  var devs = scan && Array.isArray(scan.devices) ? scan.devices : [];
  var badgeText = active ? "🟢 免防火墙直连 (:8953)" : "📡 自动探测局域网手机 (:8953 / UDP :8954)";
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
  active && ob.companionUrl ? h("span", { className: "wb-muted" },
    "直连地址：" + ob.companionUrl + (ob.paired ? " · 已配对" : "") + (typeof ob.relayedCount === "number" ? (" · 已中继 " + ob.relayedCount + " 次") : "")) : null,
  ob.error ? h("span", { className: "wb-muted", style: { color: C.warn } }, "直连提示：" + ob.error) : null,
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
      value: hostVal, placeholder: "手机 IP:8953（如 192.168.1.45:8953）",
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
