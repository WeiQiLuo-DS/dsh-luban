/* Preview sandpit body, media helpers, and same-origin URL guard. */
function isImagePath(p) { return /\.(png|jpe?g|gif|webp|svg)$/i.test(String(p || "")); }
function safeFrameUrl(raw) {
  var s = String(raw || "").trim();
  if (!s) return "";
  var c = s.replace(/[\u0000-\u0020]+/g, "");
  if (/^https?:\/\//i.test(c) || /^\/(?!\/)/.test(c) || /^\.\.?\//.test(c)) return s;
  if (/^[a-z0-9+.-]+:/i.test(c) || /^\/\//.test(c)) return "";
  return s;
}
function previewSrcFor(v) {
  var u = v && v.url ? String(v.url).trim() : "";
  if (u) return safeFrameUrl(u) || "about:blank";
  var fp = v && v.filePath ? String(v.filePath) : "";
  if (/^https?:\/\//i.test(fp)) return safeFrameUrl(fp) || "about:blank";
  if (/^[a-z0-9+.-]+:/i.test(fp.replace(/[\u0000-\u0020]+/g, ""))) return "about:blank";
  return withContextQuery(URLS.preview + "/" + encodeURIComponent((v && v.versionId) || "") + "/");
}
function previewBox(v, frameCls) {
  var src = previewSrcFor(v);
  var rawRef = String((v && (v.url || v.filePath)) || "");
  if (/\.(mp4|webm)(\?|#|$)/i.test(rawRef)) {
    return h("video", { src: src, controls: true, playsInline: true, style: { width: "100%", height: "100%", background: "#000" } });
  }
  return isImagePath(v.filePath || v.url)
    ? h("img", { src: src, alt: v.label || v.versionId, className: "wb-preview-img" })
    : h("iframe", { src: src, title: v.label || v.versionId, className: frameCls || "wb-preview-frame", sandbox: "allow-scripts allow-forms allow-same-origin allow-modals allow-popups" });
}
function previewBody(state) {
  var pv = state.previews || { versions: [], currentVersionId: null, approvedVersionId: null };
  var versions = Array.isArray(pv.versions) ? pv.versions : [];
  if (versions.length > 0) {
    var activeId = state.selectedPreviewId || pv.approvedVersionId || pv.currentVersionId || versions[versions.length - 1].versionId;
    var active = versions.find(function (v) { return v.versionId === activeId; }) || versions[versions.length - 1];
    var isApproved = active.versionId === pv.approvedVersionId;
    var src = previewSrcFor(active);
    var compareMode = state.previewMode === "compare" && versions.length >= 2;
    var leftV = versions.find(function (v) { return v.versionId === state.compareLeftId; }) || versions[0];
    var rightV = versions.find(function (v) { return v.versionId === state.compareRightId; }) || active;
    return h("div", { className: "wb-preview-body", "data-cursor-anchor": "preview" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("div", { className: "wb-row" }, versions.map(function (v) {
          var sel = v.versionId === active.versionId;
          var mark = v.versionId === pv.approvedVersionId ? " ✓" : "";
          return h("button", {
            key: v.versionId, type: "button", className: "wb-tab", "data-active": sel ? "true" : "false",
            onClick: function () { store.set({ selectedPreviewId: v.versionId }); },
          }, (v.label || v.versionId) + mark);
        })),
        h("div", { className: "wb-row" },
          !isApproved ? h("button", {
            type: "button", className: "wb-btn", "data-tone": "link", "data-approve-preview": "true",
            onClick: function () { approvePreview(active.versionId); },
          }, "✓ 拍板定稿") : h("span", { className: "wb-chip" }, "✓ 已定稿"),
          h("button", {
            type: "button", className: "wb-btn", "data-preview-feedback-btn": "true",
            onClick: function () { store.set({ previewFeedbackOpen: !state.previewFeedbackOpen }); },
          }, "↩ 提意见"),
          h("button", {
            type: "button", className: "wb-btn", "data-preview-jump-coordinator": "true",
            title: "收起遮挡浮窗并回到主控（内置会话或外部客户端窗口）",
            onClick: function () { jumpToCoordinator({ fromAuto: false }); },
          }, "↗ 回到主控"),
          h("button", {
            type: "button", className: "wb-btn", "data-preview-auto-jump": "true",
            "data-active": state.autoJumpCoordinator ? "true" : "false",
            title: "开启后，拍板定稿或发送意见成功即自动回到主控",
            onClick: function () { toggleAutoJumpCoordinator(); },
          }, "⇄ 自动跳回：" + (state.autoJumpCoordinator ? "开" : "关")),
          versions.length >= 2 ? tabBtn("单版", !compareMode, function () { store.set({ previewMode: "single" }); }) : null,
          versions.length >= 2 ? tabBtn("对比", compareMode, function () {
            store.set({ previewMode: "compare", compareLeftId: state.compareLeftId || versions[0].versionId, compareRightId: state.compareRightId || active.versionId });
          }) : null)),
      state.previewFeedbackOpen ? h("div", { className: "wb-row" },
        h("input", {
          className: "wb-input", style: { flex: 1 }, "data-preview-feedback-input": "true",
          value: state.previewFeedbackText || "", placeholder: "对当前原型哪儿不满意或要改？回车发给主控…",
          onChange: function (e) { store.set({ previewFeedbackText: e.target.value }); },
          onKeyDown: function (e) {
            if (e && e.key === "Enter" && !isImeComposing(e) && String(state.previewFeedbackText || "").trim()) {
              sendPreviewFeedback(active.versionId, state.previewFeedbackText);
            }
          },
        }),
        h("button", {
          type: "button", className: "wb-btn", "data-tone": "link",
          onClick: function () {
            if (String(state.previewFeedbackText || "").trim()) sendPreviewFeedback(active.versionId, state.previewFeedbackText);
          },
        }, "发送给主控")) : null,
      !compareMode ? h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("span", { className: "wb-muted" }, active.filePath),
        h("a", { href: safeLinkHref(src), target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 11 } }, "新窗口打开 ↗")) : null,
      compareMode
        ? h("div", { className: "wb-compare-grid", "data-preview-compare": "true" },
          [
            { key: "left", ver: leftV, field: "compareLeftId" },
            { key: "right", ver: rightV, field: "compareRightId" }
          ].map(function (slot) {
            return h("div", { key: slot.key, className: "wb-compare-cell" },
              h("select", {
                className: "wb-input", value: slot.ver.versionId,
                onChange: function (e) { var p = {}; p[slot.field] = e.target.value; store.set(p); }
              }, versions.map(function (v) { return h("option", { key: v.versionId, value: v.versionId }, v.label || v.versionId); })),
              previewBox(slot.ver, "wb-preview-frame"));
          }))
        : previewBox(active, "wb-preview-frame"));
  }
  var p = state.preview;
  if (p && (p.url || p.path)) {
    return h("div", { className: "wb-card", "data-cursor-anchor": "preview" },
      h("h4", { className: "wb-card-title" }, "定稿原型：" + (p.label || "未命名")),
      h("a", { href: safeLinkHref(p.url || p.path), target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 12, wordBreak: "break-all" } }, p.url || p.path),
      p.note ? h("p", { className: "wb-muted" }, renderMarkdownLinks(p.note)) : null);
  }
  return h("div", { "data-cursor-anchor": "preview" },
    emptyState("🏔", "原型沙盘", "还没有定稿原型。让主控代理注册 HTML / 图片 / Markdown 后，会在这里直接交互预览。"));
}
