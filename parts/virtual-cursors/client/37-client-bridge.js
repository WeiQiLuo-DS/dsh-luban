/* Client bridge: dual-entry tentacle panel + collapsible live manual. ES5 syntax only. */
var BRIDGE_FALLBACK_WAKE = "用 dsh-workbench 接管当前项目并开启后台监听";

function bridgeWakePrompt(state) {
  var cb = (state && state.clientBridge) || {};
  var prompt = String(cb.wakePrompt || "").trim();
  return prompt || BRIDGE_FALLBACK_WAKE;
}
function bridgeTargets(state) {
  var cb = (state && state.clientBridge) || {};
  return Array.isArray(cb.targets) ? cb.targets : [];
}
/** Status badge: linked wins, then modified, then detected, then missing. */
function bridgeStatusOf(target) {
  var status = String((target && target.status) || "unlinked");
  if (status === "linked") return { tone: "ok", label: "✓ 已接入" + (target.version ? " v" + target.version : "") };
  if (status === "modified") return { tone: "warn", label: "⚠ 含手动修改" };
  if (target && target.detected) return { tone: "det", label: "本机已检出" };
  return { tone: "idle", label: "未安装" };
}
function bridgeRunAction(action, targetId, opts) {
  opts = opts || {};
  var args = { action: action, targetId: targetId };
  if (targetId === "custom") {
    var dir = String(store.get().customSkillDir || "").trim();
    if (!dir) {
      flash("先填写自定义客户端的 skills 目录（绝对路径或工作区相对路径）");
      return null;
    }
    args.customDir = dir;
  }
  if (opts.force === true) args.force = true;
  store.set({ bridgeBusy: targetId });
  return callTool("wb_bridge", args).then(function (res) {
    var payload = res && res.data && typeof res.data === "object" ? res.data : res;
    store.set({ bridgeBusy: "" });
    var fallback = action === "link" ? "已发放触手" : "已收回触手";
    flash((payload && payload.message) || (res && res.message) || fallback);
    var okFlag = payload && payload.ok !== undefined ? payload.ok : (res && res.ok);
    if (okFlag !== false && action === "link" && targetId === "custom") store.set({ customSkillDir: "" });
    /* The kernel manual embeds live target statuses: refresh it rather than serve a stale snapshot. */
    if (store.get().manualOpen) bridgeLoadManual();
    else store.set({ manualData: null });
    loadState();
    return res;
  }).catch(function (err) {
    store.set({ bridgeBusy: "" });
    flash("操作失败：" + String((err && err.message) || err));
    return null;
  });
}
function bridgeLoadManual() {
  store.set({ manualOpen: true, manualLoading: true, manualError: null });
  if (typeof fetch !== "function") {
    store.set({ manualLoading: false, manualError: "当前环境不支持 fetch" });
    return null;
  }
  return fetchJson(withContextQuery(URLS.manual)).then(function (res) {
    if (!res || typeof res !== "object") throw new Error("/manual 返回格式异常");
    store.set({ manualLoading: false, manualData: res, manualError: null });
    return res;
  }).catch(function (err) {
    store.set({ manualLoading: false, manualError: String((err && err.message) || err) });
    return null;
  });
}
/** First open fetches /manual; later opens reuse the cached kernel snapshot. */
function toggleBridgeManual() {
  var cur = store.get();
  if (cur.manualOpen) {
    store.set({ manualOpen: false });
    return;
  }
  if (cur.manualData) {
    store.set({ manualOpen: true });
    return;
  }
  bridgeLoadManual();
}
function bridgeCopyText(text, okMsg) {
  var msg = String(text || "");
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(msg).then(function () { flash(okMsg || "已复制"); }, function () { flash(msg); });
      return;
    }
  } catch (e) {}
  flash(msg);
}
function bridgeTargetCard(state, target) {
  var meta = bridgeStatusOf(target);
  var linked = String(target.status) === "linked";
  var modified = String(target.status) === "modified";
  var busy = state.bridgeBusy === target.id;
  var extras = Array.isArray(target.extras) ? target.extras : [];
  return h("div", {
    key: target.id, className: "wb-bridge-target",
    "data-bridge-target": target.id,
    "data-linked": linked ? "true" : "false",
    "data-detected": target.detected ? "true" : "false",
    "data-modified": modified ? "true" : "false",
  },
  h("div", { className: "wb-bridge-row", style: { justifyContent: "space-between" } },
    h("span", { className: "wb-bridge-name" }, target.name || target.id),
    h("span", { className: "wb-bridge-badge", "data-tone": meta.tone, "data-bridge-status": target.id }, meta.label)),
  h("div", { className: "wb-bridge-path", "data-bridge-dir": target.id }, "目录：" + String(target.skillDir || "（未配置）")),
  modified ? h("p", { className: "wb-bridge-warn", "data-bridge-warn": target.id },
    "⚠ 这个目录里有非托管内容，已温柔停手、绝不误删你的心血；确认可覆盖再点「强制覆盖」。") : null,
  extras.length ? h("div", { className: "wb-bridge-path" }, "目录内非托管条目：" + extras.join("、")) : null,
  h("div", { className: "wb-bridge-row wb-bridge-actions" },
    h("button", {
      type: "button", className: "wb-btn", "data-tone": linked ? "plain" : "link",
      "data-bridge-action": linked ? "unlink" : "link",
      "data-bridge-target-id": target.id,
      disabled: busy,
      onClick: function () { bridgeRunAction(linked ? "unlink" : "link", target.id); },
    }, busy ? "处理中…" : (linked ? "一键拔除" : "一键接入")),
    modified ? h("button", {
      type: "button", className: "wb-btn", "data-tone": "warn", "data-bridge-force": target.id,
      disabled: busy, title: "确认覆盖非托管内容后接入（force=true）",
      onClick: function () { bridgeRunAction("link", target.id, { force: true }); },
    }, "强制覆盖") : null));
}
function bridgeCustomRow(state) {
  return h("div", { className: "wb-bridge-custom", "data-bridge-custom": "true" },
    h("span", { className: "wb-muted" }, "自定义客户端 skills 目录（绝对路径或工作区相对路径）"),
    h("div", { className: "wb-bridge-row" },
      h("input", {
        className: "wb-input", style: { flex: 1 }, value: state.customSkillDir || "",
        "data-bridge-custom-dir": "true", placeholder: "例如 E:\\proj\\.agents\\skills\\dsh-workbench",
        onChange: function (e) { store.set({ customSkillDir: e.target.value }); },
      }),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link",
        "data-bridge-custom-action": "link", disabled: state.bridgeBusy === "custom",
        onClick: function () { bridgeRunAction("link", "custom"); },
      }, "接入自定义目录")));
}
function bridgeWakeBar(state) {
  var prompt = bridgeWakePrompt(state);
  return h("div", { className: "wb-bridge-wake", "data-bridge-wake": "true" },
    h("span", { className: "wb-bridge-wake-label" }, "唤醒口令（去外部客户端直接粘贴）"),
    h("div", { className: "wb-bridge-row" },
      h("code", { className: "wb-bridge-wake-text", "data-bridge-wake-text": "true" }, prompt),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": "link", "data-bridge-copy": "true",
        onClick: function () { bridgeCopyText(prompt, "已复制唤醒口令"); },
      }, "一键复制")));
}
function bridgeManualDrawer(state) {
  var data = state.manualData || null;
  var sections = data && Array.isArray(data.sections) ? data.sections : [];
  return h("div", { className: "wb-manual-drawer", "data-bridge-manual": "true" },
    h("div", { className: "wb-bridge-row", style: { justifyContent: "space-between" } },
      h("span", { className: "wb-manual-title" }, "📖 内置活说明书 /manual（内核实时生成）"),
      h("button", {
        type: "button", className: "wb-btn", "data-tone": state.manualOpen ? "plain" : "link",
        "data-bridge-manual-toggle": "true",
        onClick: function () { toggleBridgeManual(); },
      }, state.manualOpen ? "收起说明书" : "展开 5 大场景速查")),
    state.manualOpen
      ? (state.manualError
        ? h("p", { className: "wb-muted", "data-bridge-manual-error": "true" }, "加载失败：" + state.manualError)
        : (state.manualLoading && !data
          ? h("p", { className: "wb-muted", "data-bridge-manual-loading": "true" }, "正在向内核请求 /manual …")
          : h("div", { style: { display: "grid", gap: 7 } },
            h("div", { className: "wb-manual-cards", "data-manual-cards": "true" }, sections.map(function (sec, idx) {
              var steps = Array.isArray(sec.steps) ? sec.steps : [];
              return h("div", { key: sec.id || idx, className: "wb-manual-card", "data-manual-card": String(sec.id || idx) },
                h("strong", null, String(idx + 1) + ". " + String(sec.title || sec.id || "场景")),
                h("p", { className: "wb-muted" }, String(sec.summary || "")),
                h("ul", { className: "wb-manual-steps" }, steps.map(function (step, k) { return h("li", { key: k }, String(step)); })));
            })),
            h("div", { className: "wb-bridge-row", style: { justifyContent: "space-between" } },
              h("span", { className: "wb-muted" }, "GET /manual 原文（含热插拔单文件零件）"),
              data && data.generatedAt ? h("span", { className: "wb-muted" }, String(data.generatedAt)) : null),
            h("pre", { className: "wb-manual-pre", "data-bridge-manual-markdown": "true" }, String((data && data.markdown) || "")))))
      : null);
}
function clientBridgeBody(state, compact) {
  var targets = bridgeTargets(state);
  var isCompact = compact === true;
  if (isCompact && state.bridgeCardOpen !== true) {
    return h("div", { className: "wb-card wb-bridge-root", "data-bridge-root": "true", "data-bridge-compact": "true" },
      h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
        h("div", null,
          h("h4", { className: "wb-card-title" }, "🔌 跨端大脑触手"),
          h("p", { className: "wb-muted" }, "让 Antigravity / Claude Code / Codex / OpenCode 免 MCP 直接遥控本外骨骼工作台；平时 0 上下文，仅写受管 15 行门铃。")),
        h("button", {
          type: "button", className: "wb-btn", "data-tone": "link", "data-bridge-expand": "true",
          onClick: function () { store.set({ bridgeCardOpen: true }); },
        }, "展开接入面板")));
  }
  return h("div", {
    className: "wb-card wb-bridge-root", "data-bridge-root": "true",
    "data-bridge-compact": isCompact ? "true" : "false",
  },
  h("div", { className: "wb-row", style: { justifyContent: "space-between" } },
    h("div", null,
      h("h4", { className: "wb-card-title" }, "🔌 跨端大脑触手"),
      h("p", { className: "wb-muted" }, "探测本机外部 AI 客户端的官方 skills/ 目录；一键发放或按托管指纹安全拔除约 15 行门铃（平时休眠 0 上下文）。")),
    isCompact ? h("button", {
      type: "button", className: "wb-btn", "data-bridge-collapse": "true",
      onClick: function () { store.set({ bridgeCardOpen: false }); },
    }, "收起") : null),
  h("div", { className: "wb-bridge-grid", "data-bridge-grid": "true" },
    targets.length
      ? targets.map(function (target) { return bridgeTargetCard(state, target); })
      : h("div", { className: "wb-empty" },
        h("span", { style: { fontSize: 20, lineHeight: 1 } }, "🔌"),
        h("span", { style: { fontWeight: 600, fontSize: 12 } }, "还没探测到外部客户端"),
        h("span", { className: "wb-muted" }, "先在本机打开一次 Antigravity / Claude Code / Codex，再回来点表格里任意按钮即可接入。"))),
  bridgeCustomRow(state),
  bridgeWakeBar(state),
  bridgeManualDrawer(state),
  h("div", { className: "wb-bridge-pills", "data-bridge-pills": "true" },
    h("span", { className: "wb-bridge-pill" }, "✓ 绝不静默偷写"),
    h("span", { className: "wb-bridge-pill" }, "✓ 绝不修改私有配置/二进制"),
    h("span", { className: "wb-bridge-pill" }, "✓ 受管标记校验、1 键 0 残留收回")));
}
