/* Living sectioned blueprint: overview, principles, section tree, inline notes, and per-section floating draft popovers. */
function toggleSectionCollapse(secId) {
  var next = Object.assign({}, store.get().collapsedSections || {});
  next[secId] = !next[secId];
  store.set({ collapsedSections: next });
}

function toggleDraftPopover(secId) {
  var cur = store.get().openDraftPopoverId;
  store.set({ openDraftPopoverId: cur === secId ? null : secId });
}

function toggleNoteEditor(secId) {
  var cur = store.get().openNoteSectionId;
  store.set({ openNoteSectionId: cur === secId ? null : secId });
}

function setSectionNoteDraft(secId, val) {
  var next = Object.assign({}, store.get().noteDrafts || {});
  next[secId] = val;
  store.set({ noteDrafts: next });
}

function openPreviewVersion(verId) {
  if (!verId) return;
  store.set({ selectedPreviewId: verId });
  openPanel("prototype-preview", { pinned: true });
}

/** In-place sandbox: toggle one section's embedded preview without leaving the blueprint. */
function toggleInlinePreview(secKey) {
  var next = Object.assign({}, store.get().inlinePreviewSections || {});
  next[secKey] = !next[secKey];
  store.set({ inlinePreviewSections: next });
}

/** Resolve a version record for an embedded frame; fall back to a stub before /state lands. */
function resolvePreviewItem(state, verId) {
  var versions = state.previews && Array.isArray(state.previews.versions) ? state.previews.versions : [];
  for (var i = 0; i < versions.length; i += 1) {
    if (versions[i] && versions[i].versionId === verId) return versions[i];
  }
  return { versionId: verId, filePath: "", label: verId };
}

/** Embedded sandbox block: title bar with a jump-out button, then the real preview surface. */
function inlinePreviewBlock(state, secKey, verId) {
  var verObj = resolvePreviewItem(state, verId);
  var head = secKey === "__overview__" ? "🏔 总纲沙盘：" : "🏔 本节沙盘：";
  return h("div", { key: "inline-pv-" + secKey, className: "wb-bp-inline-preview", "data-bp-inline-preview": secKey },
    h("div", { className: "wb-row", style: { justifyContent: "space-between", gap: 6 } },
      h("span", { className: "wb-muted", style: { fontSize: 10.5 } }, head + (verObj.label || verId)),
      h("div", { className: "wb-row", style: { gap: 4 } },
        h("button", {
          type: "button", className: "wb-pill", "data-bp-open-preview-panel": secKey,
          title: "在独立沙盘大窗中打开，便于全屏比对",
          onClick: function () { openPreviewVersion(verId); },
        }, "↗ 独立沙盘大窗"),
        h("button", {
          type: "button", className: "wb-note-btn", "data-bp-inline-collapse": secKey,
          onClick: function () { toggleInlinePreview(secKey); },
        }, "收起"))),
    previewBox(verObj, "wb-bp-inline-frame"));
}

function draftPopover(popId, drafts, isUngrouped) {
  if (!drafts.length) return null;
  return h("div", { className: "wb-draft-pop", "data-bp-draft-popover": popId },
    h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
      h("strong", { style: { fontSize: 11, color: C.link } }, isUngrouped ? "📝 待归类讨论草稿" : "📝 本节待定草稿"),
      h("button", {
        type: "button", className: "wb-note-btn", onClick: function () { store.set({ openDraftPopoverId: null }); },
      }, "收起")),
    drafts.map(function (d) {
      return h("div", { key: d.id, className: "wb-draft-item" },
        h("p", { className: "wb-bp-text", style: { fontSize: 11 } }, d.summary),
        h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
          h("span", { className: "wb-muted", style: { fontSize: 10 } }, (d.actor || "主控") + " · " + tsLabel(d.recordedAt)),
          h("div", { className: "wb-row", style: { gap: 4 } },
            isUngrouped
              ? h("button", {
                type: "button", className: "wb-pill", "data-draft-adopt-new": d.id,
                onClick: function () { adoptBlueprintDraft(d.id, "", "new", d.topic && d.topic !== "scratchpad" ? d.topic : ""); },
              }, "+ 建为新节")
              : [
                h("button", {
                  key: "m", type: "button", className: "wb-pill", "data-draft-adopt-merge": d.id,
                  onClick: function () { adoptBlueprintDraft(d.id, popId, "merge"); },
                }, "↳ 并入正文"),
                h("button", {
                  key: "n", type: "button", className: "wb-pill", "data-draft-adopt-note": d.id,
                  onClick: function () { adoptBlueprintDraft(d.id, popId, "note"); },
                }, "💬 留作批注"),
              ],
            h("button", {
              type: "button", className: "wb-pill", "data-draft-discard": d.id,
              onClick: function () { discardBlueprintDraft(d.id); },
            }, "× 删除"))));
    }));
}

function renderBlueprintSection(state, n, isChild, draftsBySec, progressMap) {
  var collapsedMap = state.collapsedSections || {};
  var collapsed = !!collapsedMap[n.id];
  var secDrafts = draftsBySec[n.id] || [];
  var popOpen = state.openDraftPopoverId === n.id && secDrafts.length > 0;
  var noteOpen = state.openNoteSectionId === n.id;
  var noteDrafts = state.noteDrafts || {};
  var noteDraft = noteDrafts[n.id] || "";
  var prog = progressMap[n.id];
  var notes = Array.isArray(n.notes) ? n.notes : [];
  var deps = Array.isArray(n.dependsOn) ? n.dependsOn : [];
  var inlineOpen = !!(state.inlinePreviewSections || {})[n.id];

  return h("div", {
    key: n.id, className: "wb-bp-sec", "data-child": isChild ? "true" : "false",
    "data-bp-section": n.id, "data-cursor-anchor": "node:" + n.id,
  },
  h("div", { className: "wb-bp-sec-head" },
    h("div", { className: "wb-bp-title-row" },
      h("button", {
        type: "button", className: "wb-note-btn wb-bp-chev", title: collapsed ? "展开本节" : "折叠本节",
        onClick: function () { toggleSectionCollapse(n.id); },
      }, collapsed ? "▸" : "▾"),
      h("h4", { className: "wb-card-title wb-bp-sec-title" }, (isChild ? "◇ " : "◆ ") + (n.title || n.id)),
      n.previewVersionId ? h("button", {
        type: "button", className: "wb-pill", "data-bp-preview": n.previewVersionId,
        "data-active": inlineOpen ? "true" : "false",
        title: inlineOpen ? "收起本节内嵌沙盘" : "在本节正文上方原地展开沙盘，边读机制边点按原型",
        onClick: function () { toggleInlinePreview(n.id); },
      }, (inlineOpen ? "▾ 收起沙盘：" : "🏔 展开沙盘：") + n.previewVersionId) : null,
      deps.length ? h("span", { className: "wb-muted", style: { fontSize: 10 } }, "依赖：" + deps.join(", ")) : null),
    h("div", { className: "wb-row", style: { gap: 4 } },
      secDrafts.length > 0 ? h("button", {
        type: "button", className: "wb-draft-fab", "data-bp-draft-btn": n.id,
        "data-active": popOpen ? "true" : "false",
        title: "查看与本节相关的草稿并决定并入、批注或删除",
        onClick: function () { toggleDraftPopover(n.id); },
      }, "📝 " + secDrafts.length) : null,
      h("button", {
        type: "button", className: "wb-note-btn", "data-bp-note-btn": n.id,
        onClick: function () { toggleNoteEditor(n.id); },
      }, "+ 批注"),
      prog
        ? h("span", { className: "wb-chip" }, prog.done + "/" + prog.total + " 完成")
        : h("span", { className: "wb-muted", style: { fontSize: 10 } }, "未拆单"))),
  popOpen ? draftPopover(n.id, secDrafts, false) : null,
  !collapsed ? [
    inlineOpen && n.previewVersionId ? inlinePreviewBlock(state, n.id, n.previewVersionId) : null,
    n.summary ? h("p", { key: "sum", className: "wb-bp-text" }, n.summary) : null,
    n.form ? h("p", { key: "form", className: "wb-node-face" }, h("b", null, "形状："), n.form) : null,
    n.scenario ? h("p", { key: "scen", className: "wb-node-face" }, h("b", null, "图景："), n.scenario) : null,
    n.capability ? h("p", { key: "cap", className: "wb-node-face" }, h("b", null, "功能："), n.capability) : null,
    notes.map(function (nt, idx) {
      return h("div", { key: nt.id || ("nt-" + idx), className: "wb-bp-note" },
        "💬 ", h("b", null, nt.author || "甲方"), "：", nt.text);
    }),
    noteOpen ? h("div", { key: "note-ed", className: "wb-row" },
      h("input", {
        className: "wb-input", style: { flex: 1 }, "data-bp-note-input": n.id,
        value: noteDraft, placeholder: "记录原话、边界或纠偏，回车挂到本节下并通知主控…",
        onChange: function (e) { setSectionNoteDraft(n.id, e.target.value); },
        onKeyDown: function (e) { if (e && e.key === "Enter" && !isImeComposing(e) && String(noteDraft).trim()) annotateBlueprintNode(n.id, noteDraft); },
      }),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link",
        onClick: function () { if (String(noteDraft).trim()) annotateBlueprintNode(n.id, noteDraft); },
      }, "保存"),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link", "data-bp-note-save-jump": n.id,
        title: "保存本节批注并立即回到主控会话",
        onClick: function () {
          if (String(noteDraft).trim()) annotateBlueprintNode(n.id, noteDraft);
          jumpToCoordinator({ fromAuto: false });
        },
      }, "保存并回主控 ↗")) : null,
  ] : null);
}

function blueprintBody(state) {
  var bp = state.blueprint || { nodes: [], scratchpad: [] };
  var nodes = Array.isArray(bp.nodes) ? bp.nodes : [];
  var scratchpad = Array.isArray(bp.scratchpad) ? bp.scratchpad : [];
  var principles = Array.isArray(bp.principles) ? bp.principles : [];
  var progressMap = (state.ticketsSnapshot && state.ticketsSnapshot.nodeProgress) || {};

  var nodeById = {};
  var childrenByParent = {};
  nodes.forEach(function (n) { if (n && n.id) nodeById[n.id] = n; });
  nodes.forEach(function (n) {
    if (n && n.parentId && nodeById[n.parentId] && n.parentId !== n.id) {
      if (!childrenByParent[n.parentId]) childrenByParent[n.parentId] = [];
      childrenByParent[n.parentId].push(n);
    }
  });

  var draftsBySec = {};
  var ungroupedDrafts = [];
  scratchpad.forEach(function (d) {
    if (!d) return;
    if (d.topic && nodeById[d.topic]) {
      if (!draftsBySec[d.topic]) draftsBySec[d.topic] = [];
      draftsBySec[d.topic].push(d);
    } else {
      ungroupedDrafts.push(d);
    }
  });

  var hasHead = !!(bp.title || bp.overview || principles.length || bp.previewVersionId || ungroupedDrafts.length);
  if (!hasHead && !nodes.length) {
    return h("div", { className: "wb-bp-doc", "data-cursor-anchor": "blueprint" },
      emptyState("📐", "活蓝图还是空的", "和主控代理聊清楚目标与分节后，总纲、分节与讨论草稿会实时长在这里。"));
  }

  var ungroupedOpen = state.openDraftPopoverId === "__ungrouped__" && ungroupedDrafts.length > 0;
  var overviewInline = !!(state.inlinePreviewSections || {})["__overview__"];
  var renderedIds = {};
  var sectionEls = [];
  var appendNodeAndChildren = function (n, depth) {
    if (!n || !n.id || renderedIds[n.id]) return;
    renderedIds[n.id] = true;
    sectionEls.push(renderBlueprintSection(state, n, depth > 0, draftsBySec, progressMap));
    (childrenByParent[n.id] || []).forEach(function (child) { appendNodeAndChildren(child, depth + 1); });
  };
  nodes.forEach(function (n) {
    if (n && (!n.parentId || !nodeById[n.parentId] || n.parentId === n.id)) appendNodeAndChildren(n, 0);
  });
  nodes.forEach(function (n) { appendNodeAndChildren(n, n && n.parentId ? 1 : 0); });

  return h("div", { className: "wb-bp-doc", "data-cursor-anchor": "blueprint" },
    hasHead ? h("div", { className: "wb-bp-head" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("div", { className: "wb-row", style: { gap: 6 } },
          h("strong", { style: { fontSize: 12.5 } }, bp.title || "工程总纲与红线"),
          bp.previewVersionId ? h("button", {
            type: "button", className: "wb-pill", "data-bp-preview": bp.previewVersionId,
            "data-active": overviewInline ? "true" : "false",
            title: overviewInline ? "收起总纲内嵌沙盘" : "在总纲正文上方原地展开总沙盘",
            onClick: function () { toggleInlinePreview("__overview__"); },
          }, (overviewInline ? "▾ 收起沙盘：" : "🏔 展开沙盘：") + bp.previewVersionId) : null),
        h("div", { className: "wb-row", style: { gap: 4 } },
          ungroupedDrafts.length > 0 ? h("button", {
            type: "button", className: "wb-draft-fab", "data-bp-draft-btn": "__ungrouped__",
            "data-active": ungroupedOpen ? "true" : "false",
            onClick: function () { toggleDraftPopover("__ungrouped__"); },
          }, "📝 未归类草稿 (" + ungroupedDrafts.length + ")") : null,
          h("button", {
            type: "button", className: "wb-pill", "data-bp-auto-jump": "true",
            "data-active": state.autoJumpCoordinator ? "true" : "false",
            title: "开启后，发反馈（批注 / 采纳草稿 / 提意见 / 打回）成功即自动回到主控",
            onClick: function () { toggleAutoJumpCoordinator(); },
          }, "⇄ 自动跳回：" + (state.autoJumpCoordinator ? "开" : "关")),
          h("button", {
            type: "button", className: "wb-pill", "data-bp-jump-coordinator": "true",
            title: "收起遮挡浮窗并回到主控（内置 DSH 会话或外部客户端窗口）",
            onClick: function () { jumpToCoordinator({ fromAuto: false }); },
          }, "↗ 回到主控"))),
      ungroupedOpen ? draftPopover("__ungrouped__", ungroupedDrafts, true) : null,
      overviewInline && bp.previewVersionId ? inlinePreviewBlock(state, "__overview__", bp.previewVersionId) : null,
      bp.overview ? h("p", { className: "wb-bp-text" }, bp.overview) : null,
      principles.length > 0 ? h("div", { style: { display: "grid", gap: 3 } },
        h("strong", { style: { fontSize: 10.5, color: C.link } }, "🎯 设计哲学与红线"),
        h("ul", { className: "wb-bp-principles" }, principles.map(function (p, i) { return h("li", { key: i }, p); }))) : null) : null,
    sectionEls);
}
