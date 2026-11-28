/**
 * DSH browser client plugin for dsh-workbench-v2. Pure ES5 JS, no JSX, no ESM imports.
 * Registers two real DSH native slots via `slots.inject(name, () => slots.register(..., Comp))`:
 *   1. `shell.overlay`    — bottom-right zero-intrusion capsule, semantic drawer, virtual cursors.
 *   2. `settings.section` — native DSH Settings -> "工作台" human control panel (part toggles, bind, role models).
 */
(function () {
  "use strict";
  if (typeof window === "undefined" || !window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== "function") return;

  window.__ModuleLoader__.load({
    id: "dsh-workbench-v2",
    factory: function (require) {
      var React = require("react");
      var API = (typeof window !== "undefined" && window.__DSH_WORKBENCH_V2_API__) || "/api/workbench-v2";
      var EVENTS_URL = API + "/events", PARTS_URL = API + "/parts", TOGGLE_URL = API + "/parts/toggle";
      var CONFIG_URL = API + "/config", BIND_URL = API + "/bind", INTERVENE_URL = API + "/intervene";
      var CURSOR_TTL_MS = 15000;
      var C = {
        bg: "var(--dsw-alias-bg-layer-2, #fff)",
        bgSoft: "var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.03))",
        text: "var(--dsw-alias-label-primary, #1f2329)",
        muted: "var(--dsw-alias-label-secondary, #646a73)",
        border: "var(--dsw-alias-border-l2, rgba(0,0,0,0.12))",
        link: "var(--dsw-alias-label-link, #3370ff)",
        ok: "#16a34a",
      };
      var h = function () { return React.createElement.apply(React, arguments); };
      function useState(initial) {
        var pair = null;
        try { if (typeof React.useState === "function") pair = React.useState(initial); } catch (e) {}
        return pair && typeof pair[1] === "function" ? pair : [initial, function () {}];
      }
      function useEffect(fn, deps) { try { if (typeof React.useEffect === "function") React.useEffect(fn, deps); } catch (e) {} }
      function roleLabel(raw) {
        var name = raw.roleName || raw.agentName || raw.agent || raw.agentId || "";
        if (/coordinator|lead|main|主控/i.test(name)) return "主控代理";
        if (/qa|review|验收/i.test(name)) return "QA 验收代理";
        if (/worker|dev|执行/i.test(name)) return "执行代理";
        return name || "执行代理";
      }
      function timeOf(v, fb) { var p = typeof v === "string" ? Date.parse(v) : NaN; return isNaN(p) ? fb : p; }
      function anchorPoint(id) {
        if (!id || typeof document === "undefined" || !document.querySelector) return { x: 24, y: 24 };
        var n = null;
        try { n = document.querySelector('[data-cursor-anchor="' + String(id).replace(/"/g, '\\"') + '"]'); } catch (e) {}
        if (!n || typeof n.getBoundingClientRect !== "function") return { x: 24, y: 24 };
        var r = n.getBoundingClientRect();
        return { x: r.left + Math.min(10, (r.width || 0) / 2), y: r.top + Math.min(10, (r.height || 0) / 2) };
      }

      var store = (function () {
        var state = {
          open: false, pinned: false, settings: false, showPartsList: false, tab: "blueprint",
          pos: { right: 20, bottom: 76 }, parts: [], partsLoaded: false, workspaceDir: "",
          roleModels: {}, busyId: null, notice: "", pressure: null, drafts: {}, cursors: {},
          events: [], tickets: [], selectedTicketId: null, intervention: "", preview: null,
        };
        var subs = [];
        function set(patch) {
          state = Object.assign({}, state, patch);
          subs.slice().forEach(function (fn) { try { fn(state); } catch (e) {} });
        }
        function prune(cursors, now) {
          var kept = {};
          Object.keys(cursors).forEach(function (id) { if (now - (cursors[id].seenAt || 0) <= CURSOR_TTL_MS) kept[id] = cursors[id]; });
          return kept;
        }
        function ingest(raw) {
          if (!raw || typeof raw !== "object") return;
          var now = Date.now(), type = String(raw.event || raw.type || ""), cursors = prune(state.cursors, now);
          var drafts = state.drafts, events = state.events, tickets = state.tickets, parts = state.parts;
          if (type === "agent.cursor" || raw.anchorId || raw.anchor) {
            var aid = String(raw.agentId || raw.agent || raw.roleName || "agent");
            cursors = Object.assign({}, cursors);
            cursors[aid] = { agentId: aid, roleName: roleLabel(raw), color: raw.color || C.link, anchorId: String(raw.anchorId || raw.anchor || ""), action: String(raw.action || "move"), ticketId: raw.ticketId || null, seenAt: timeOf(raw.at, now) };
          }
          if (type === "ticket.draft.field" || raw.field) {
            var tid = String(raw.ticketId || raw.id || "draft"), prev = state.drafts[tid] || { fields: {} }, fields = Object.assign({}, prev.fields);
            if (raw.fields && typeof raw.fields === "object") Object.keys(raw.fields).forEach(function (k) { fields[k] = String(raw.fields[k] == null ? "" : raw.fields[k]); });
            if (raw.field) fields[raw.field] = String(raw.value == null ? "" : raw.value);
            drafts = Object.assign({}, state.drafts);
            drafts[tid] = Object.assign({}, prev, { ticketId: tid, nodeId: raw.nodeId || prev.nodeId, fields: fields, updatedAt: raw.at || new Date().toISOString() });
          }
          if (Array.isArray(raw.tickets)) tickets = raw.tickets;
          if (Array.isArray(raw.parts)) parts = raw.parts;
          if (type !== "agent.cursor" && type !== "ticket.draft.field") {
            events = [{ id: raw.id || String(now) + "-" + String(events.length), event: type || raw.kind || "system", kind: raw.kind || type, actor: raw.actor || raw.roleName || "系统", summary: raw.summary || raw.topic || type || "系统事件", at: raw.at || new Date().toISOString() }].concat(state.events).slice(0, 100);
          }
          set({ cursors: cursors, drafts: drafts, events: events, tickets: tickets, parts: parts });
        }
        return { get: function () { return state; }, set: set, ingest: ingest, subscribe: function (fn) { subs.push(fn); return function () { subs = subs.filter(function (x) { return x !== fn; }); }; } };
      })();

      var eventSource = null;
      function connectEvents() {
        if (eventSource || typeof EventSource !== "function") return eventSource;
        try {
          eventSource = new EventSource(EVENTS_URL);
          var receive = function (m) { try { store.ingest(JSON.parse(m.data)); } catch (e) {} };
          eventSource.onmessage = receive;
          if (typeof eventSource.addEventListener === "function") {
            eventSource.addEventListener("agent.cursor", receive);
            eventSource.addEventListener("ticket.draft.field", receive);
            eventSource.addEventListener("surface.changed", receive);
          }
        } catch (e) { eventSource = null; }
        return eventSource;
      }
      function fetchJson(url, opts) {
        if (typeof fetch !== "function") return Promise.reject(new Error("fetch unavailable"));
        return fetch(url, opts).then(function (r) { return r.json(); });
      }
      function postJson(url, body) { return fetchJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
      function loadParts() {
        if (typeof fetch !== "function") { store.set({ partsLoaded: true }); return; }
        fetchJson(PARTS_URL).then(function (b) { store.set({ parts: Array.isArray(b) ? b : b && Array.isArray(b.parts) ? b.parts : [], partsLoaded: true }); }).catch(function () { store.set({ partsLoaded: true }); });
        fetchJson(CONFIG_URL).then(function (c) { if (c && typeof c === "object") store.set({ workspaceDir: c.workspaceDir || "", roleModels: c.roleModels || {} }); }).catch(function () {});
      }
      function togglePart(partId, enabled) {
        store.set({ busyId: partId, notice: "" });
        postJson(TOGGLE_URL, { partId: partId, enabled: enabled }).then(function (res) {
          store.set({ busyId: null, parts: Array.isArray(res.parts) ? res.parts : store.get().parts, notice: (enabled ? "已启用零件：" : "已停用零件并同步注销工具：") + partId });
        }).catch(function (err) { store.set({ busyId: null, notice: "切换失败：" + String(err && err.message || err) }); });
      }
      function bindCurrentProject() {
        store.set({ busyId: "__bind__", notice: "" });
        postJson(BIND_URL, { workspaceDir: store.get().workspaceDir || undefined }).then(function (res) {
          store.set({ busyId: null, notice: res && res.ok ? "已绑定当前工程主控会话：" + (res.sessionId || "") : "绑定返回异常" });
        }).catch(function (err) { store.set({ busyId: null, notice: "绑定失败：" + String(err && err.message || err) }); });
      }
      function seedExamples() {
        store.set({ busyId: "__seed__", notice: "" });
        postJson(CONFIG_URL, { seedDropin: true }).then(function () { store.set({ busyId: null, notice: "已在 .workbench/parts/ 生成 15 行 JS 与 Python 单文件零件样板。" }); }).catch(function (err) { store.set({ busyId: null, notice: "生成失败：" + String(err && err.message || err) }); });
      }
      function saveRoleModels() {
        store.set({ busyId: "__models__", notice: "" });
        postJson(CONFIG_URL, { roleModels: store.get().roleModels }).then(function () { store.set({ busyId: null, notice: "角色模型配置已保存并热生效（留空即沿用 DSH 当前模型）。" }); }).catch(function (err) { store.set({ busyId: null, notice: "保存失败：" + String(err && err.message || err) }); });
      }
      function setRoleModelText(roleId, text) {
        var next = Object.assign({}, store.get().roleModels), t = String(text || "").trim();
        if (!t) delete next[roleId]; else next[roleId] = { model: t };
        store.set({ roleModels: next });
      }
      function subscribeSessions(ctx) {
        if (!ctx || typeof ctx.get !== "function") return;
        var s = null;
        try { s = ctx.get("sessions"); } catch (e) { return; }
        if (!s) return;
        var next = function (v) { store.set({ pressure: v }); };
        if (s.contextPressure !== undefined) next(s.contextPressure);
        try { if (typeof s.subscribe === "function") s.subscribe(next); else if (typeof s.on === "function") s.on("contextPressure", next); } catch (e) {}
      }
      function startDrag(ev) {
        if (!ev || typeof ev.clientX !== "number" || typeof window === "undefined" || !window.addEventListener) return;
        var sx = ev.clientX, sy = ev.clientY, base = store.get().pos;
        function move(n) { store.set({ pos: { right: Math.max(8, base.right - (n.clientX - sx)), bottom: Math.max(8, base.bottom - (n.clientY - sy)) } }); }
        function up() { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); }
        window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
      }
      function intervene() {
        var cur = store.get(), text = String(cur.intervention || "").trim();
        if (!text) return;
        if (typeof fetch === "function") { try { postJson(INTERVENE_URL, { ticketId: cur.selectedTicketId, text: text }).catch(function () {}); } catch (e) {} }
        store.set({ intervention: "" });
      }

      var cardStyle = { background: C.bg, color: C.text, border: "1px solid " + C.border, borderRadius: 10, padding: "10px 12px", minHeight: 0, overflow: "auto" };
      var buttonStyle = { pointerEvents: "auto", border: "1px solid " + C.border, background: "transparent", color: C.text, borderRadius: 999, padding: "4px 11px", cursor: "pointer", font: "inherit", fontSize: 12 };
      var inputStyle = { pointerEvents: "auto", width: "100%", boxSizing: "border-box", padding: "5px 8px", border: "1px solid " + C.border, borderRadius: 7, background: C.bg, color: C.text, font: "inherit", fontSize: 12 };
      var smallStyle = { fontSize: 11, color: C.muted, margin: "2px 0" };
      function card(k, title, body) { return h("section", { key: k, "data-dsh-card": k, style: cardStyle }, h("h3", { style: { margin: "0 0 8px", fontSize: 13, color: C.text } }, title), body); }
      function tab(label, active, onClick) { return h("button", { type: "button", onClick: onClick, style: Object.assign({}, buttonStyle, { color: active ? C.link : C.text, borderColor: active ? C.link : C.border }) }, label); }

      function controlsBody(state, expandedByDefault) {
        var activeCount = (state.parts || []).filter(function (p) { return p.status === "active"; }).length;
        var showList = expandedByDefault || state.showPartsList;
        var roleSpecs = [{ id: "coordinator", label: "主控代理（规划与派单）" }, { id: "worker.dev", label: "执行代理（隔离开发）" }, { id: "qa.blackbox", label: "黑盒 QA 验收代理" }];
        return h("div", { style: { display: "grid", gap: 10 } },
          h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 } },
            h("span", { style: { fontSize: 12, fontWeight: 600 } }, "默认整装就绪 · 已启用 " + activeCount + " / " + (state.parts || []).length + " 个零件"),
            h("button", { type: "button", disabled: state.busyId === "__bind__", onClick: bindCurrentProject, style: Object.assign({}, buttonStyle, { borderColor: C.link, color: C.link }) }, "一键绑定当前工程为主控"),
            h("button", { type: "button", disabled: state.busyId === "__seed__", onClick: seedExamples, style: buttonStyle }, "生成单文件零件样板"),
            h("button", { type: "button", onClick: loadParts, style: buttonStyle }, "刷新状态")),
          state.workspaceDir ? h("p", { style: smallStyle }, "当前工作区：" + state.workspaceDir) : null,
          state.notice ? h("p", { style: { fontSize: 11, color: C.link, margin: 0 } }, state.notice) : null,
          h("div", { style: { display: "grid", gap: 6, padding: "8px 10px", background: C.bgSoft, borderRadius: 8 } },
            h("div", { style: { fontSize: 12, fontWeight: 600 } }, "角色模型覆盖（留空 = 自动沿用 DSH 当前模型）"),
            h("div", { style: { display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6 } }, roleSpecs.map(function (r) {
              var val = state.roleModels && state.roleModels[r.id] ? state.roleModels[r.id].model || "" : "";
              return h("label", { key: r.id, style: { display: "grid", gap: 3, fontSize: 11 } }, r.label,
                h("input", { value: val, placeholder: "沿用 DSH 当前模型", onChange: function (e) { setRoleModelText(r.id, e.target.value); }, style: inputStyle }));
            })),
            h("div", null, h("button", { type: "button", disabled: state.busyId === "__models__", onClick: saveRoleModels, style: buttonStyle }, "保存模型设置"))),
          h("div", null,
            !expandedByDefault ? h("button", { type: "button", onClick: function () { store.set({ showPartsList: !state.showPartsList }); }, style: buttonStyle }, (showList ? "▾ 收起" : "▸ 展开") + "按需零件开关（含用户单文件零件）") : h("div", { style: { fontSize: 12, fontWeight: 600, marginBottom: 6 } }, "按需开关零件（关闭后同步从 DSH 工具表注销，0 残留）"),
            showList ? (state.partsLoaded ? (state.parts.length ? h("div", { style: { display: "grid", gap: 6, marginTop: 6 } }, state.parts.map(function (part) {
              var on = part.status === "active";
              return h("div", { key: part.id, style: { display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", border: "1px solid " + C.border, borderRadius: 8 } },
                h("div", { style: { flex: 1, minWidth: 0 } },
                  h("div", { style: { fontSize: 12, fontWeight: 600 } }, (part.name || part.id) + " ", h("span", { style: { fontSize: 10, fontWeight: 400, color: on ? C.ok : C.muted } }, on ? "● 已启用" : "○ 已停用")),
                  h("div", { style: smallStyle }, part.summary || part.id)),
                h("button", { type: "button", "data-part-toggle": part.id, disabled: state.busyId === part.id, onClick: function () { togglePart(part.id, !on); },
                  style: Object.assign({}, buttonStyle, { borderColor: on ? C.link : C.border, color: on ? C.link : C.muted }) }, on ? "停用" : "启用"));
            })) : h("p", { style: smallStyle }, "暂未读取到零件列表，请点刷新状态。")) : h("p", { style: smallStyle }, "正在读取 /api/workbench-v2/parts …")) : null));
      }

      function blueprint(state) {
        var nodes = [];
        state.events.forEach(function (ev) { if (ev.kind === "decision" && ev.topic) nodes.push({ id: ev.topic, title: ev.summary || ev.topic }); });
        var drafts = Object.keys(state.drafts).map(function (id) { return state.drafts[id]; });
        return h("div", null,
          h("div", { style: { display: "flex", gap: 6, marginBottom: 8 } },
            tab("蓝图", state.tab === "blueprint", function () { store.set({ tab: "blueprint" }); }),
            tab("草稿本", state.tab === "draft", function () { store.set({ tab: "draft" }); })),
          state.tab === "blueprint"
            ? (nodes.length ? nodes.slice(0, 6).map(function (n) { return h("p", { key: n.id, style: smallStyle }, "◆ " + n.title); }) : h("p", { style: smallStyle }, "还没有定稿蓝图。在对话里和主控代理聊清楚目标，确认后会自动落在这里。"))
            : (drafts.length ? drafts.map(function (d) { return h("div", { key: d.ticketId, style: { marginBottom: 6 } }, h("strong", { style: { fontSize: 11, color: C.link } }, d.ticketId), Object.keys(d.fields).map(function (k) { return h("p", { key: k, style: smallStyle }, k + "：" + d.fields[k]); })); }) : h("p", { style: smallStyle }, "草稿本还是空的。")));
      }
      function collectTickets(state) {
        var map = {};
        (state.tickets || []).forEach(function (t) { if (t && t.ticketId) map[t.ticketId] = Object.assign({}, t); });
        state.events.forEach(function (ev) { if (ev.kind === "ticket" && ev.topic && !map[ev.topic]) map[ev.topic] = { ticketId: ev.topic, title: ev.summary, column: ev.data && ev.data.column || "backlog" }; });
        return Object.keys(map).map(function (id) { return map[id]; });
      }
      function columnOf(t) {
        var v = String(t.column || t.status || "backlog").toLowerCase();
        if (v === "in-progress" || v === "inprogress" || v === "进行中") return "inProgress";
        if (v === "in-review" || v === "inreview" || v === "待验收") return "inReview";
        return v === "done" || v === "已完成" ? "done" : "backlog";
      }
      function board(state) {
        var cols = [{ key: "backlog", label: "待办" }, { key: "inProgress", label: "进行中" }, { key: "inReview", label: "待验收" }, { key: "done", label: "已完成" }];
        var tickets = collectTickets(state);
        return h("div", null,
          h("div", { style: { display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 5 } }, cols.map(function (col) {
            var list = tickets.filter(function (t) { return columnOf(t) === col.key; });
            return h("div", { key: col.key, style: { background: C.bg, border: "1px solid " + C.border, borderRadius: 8, padding: 5, minHeight: 54 } },
              h("div", { style: { fontSize: 10, fontWeight: 600, marginBottom: 4 } }, col.label + " (" + list.length + ")"),
              list.slice(0, 4).map(function (t) {
                var sel = state.selectedTicketId === t.ticketId;
                return h("button", { key: t.ticketId, type: "button", title: t.title || t.ticketId, onClick: function () { store.set({ selectedTicketId: t.ticketId }); },
                  style: { pointerEvents: "auto", display: "block", width: "100%", textAlign: "left", padding: "3px 4px", marginBottom: 3, border: "1px solid " + (sel ? C.link : C.border), borderRadius: 5, background: "transparent", color: sel ? C.link : C.text, font: "inherit", fontSize: 10, cursor: "pointer" } }, t.ticketId);
              }));
          })),
          h("div", { style: { display: "flex", gap: 5, marginTop: 8 } },
            h("input", { value: state.intervention, "aria-label": "实时干预", placeholder: "实时干预：选中工单后说一句…", onChange: function (e) { store.set({ intervention: e.target.value }); }, style: Object.assign({}, inputStyle, { flex: 1, fontSize: 11 }) }),
            h("button", { type: "button", onClick: intervene, style: buttonStyle }, "发送")));
      }
      function eventStream(state) {
        if (!state.events.length) return h("p", { style: smallStyle }, "还没有事件。主控、执行和 QA 验收代理的动作会实时汇到这里。");
        return h("ul", { style: { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 4 } }, state.events.slice(0, 8).map(function (ev, i) {
          return h("li", { key: ev.id || i, style: { fontSize: 10, borderLeft: "2px solid " + C.link, paddingLeft: 6 } }, h("span", { style: { opacity: 0.65 } }, ev.actor || "系统"), " · ", ev.summary || ev.event);
        }));
      }
      function panel(state) {
        var hasData = state.events.length || Object.keys(state.drafts).length || Object.keys(state.cursors).length || collectTickets(state).length;
        return h("section", { "data-dsh-workbench-panel": "true", style: { position: "fixed", right: state.pos.right, bottom: state.pos.bottom, width: "min(780px, calc(100vw - 28px))", height: "min(580px, calc(100vh - 100px))", pointerEvents: "auto", display: "flex", flexDirection: "column", background: C.bg, color: C.text, border: "1px solid " + (state.pinned ? C.link : C.border), borderRadius: 14, boxShadow: "0 18px 50px " + C.border, overflow: "hidden", fontFamily: "inherit", zIndex: 2147483001 } },
          h("header", { style: { display: "flex", alignItems: "center", gap: 6, padding: "9px 12px", borderBottom: "1px solid " + C.border, color: C.text, userSelect: "none" } },
            h("span", { onPointerDown: startDrag, title: "拖动面板", style: { cursor: "grab", opacity: 0.7 } }, "⠿"),
            h("strong", { style: { fontSize: 13 } }, "DSH 工作台"),
            state.pinned ? h("span", { style: { fontSize: 10, color: C.link } }, "已钉住") : null,
            h("span", { style: { flex: 1 } }),
            h("button", { type: "button", title: "钉住", onClick: function () { store.set({ pinned: !state.pinned }); }, style: buttonStyle }, "📌 钉住"),
            h("button", { type: "button", title: "关闭", onClick: function () { store.set({ open: false }); }, style: buttonStyle }, "关闭")),
          h("div", { style: { padding: 10, overflow: "auto", display: "grid", gap: 8, gridTemplateColumns: "repeat(2, minmax(0, 1fr))" } },
            hasData ? null : h("div", { "data-dsh-empty": "true", style: { gridColumn: "1 / -1", padding: "8px 10px", border: "1px dashed " + C.border, borderRadius: 10 } },
              h("p", { style: { margin: 0, fontSize: 12 } }, "工作台已就绪。点下方「⚙ 设置」可随时逐个开关零件或绑定当前工程。")),
            card("prototype", "原型沙盘", state.preview && (state.preview.url || state.preview.path) ? h("a", { href: state.preview.url || state.preview.path, target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 12 } }, state.preview.label || state.preview.path) : h("p", { style: smallStyle }, "还没有定稿原型。让主控代理注册 HTML / 图片 / Markdown 后会在这里打开。")),
            card("blueprint", "蓝图与草稿本", blueprint(state)),
            card("board", "任务看板", board(state)),
            card("events", "实时事件流", eventStream(state)),
            state.settings ? h("section", { style: Object.assign({}, cardStyle, { gridColumn: "1 / -1" }) }, h("h3", { style: { margin: "0 0 8px", fontSize: 12 } }, "⚙ 设置与按需零件开关"), controlsBody(state, false)) : null),
          h("footer", { style: { padding: "6px 12px", borderTop: "1px solid " + C.border, display: "flex", justifyContent: "space-between", alignItems: "center" } },
            h("span", { style: smallStyle }, "零侵入桌面浮层 · 支持原生设置页同步操控"),
            h("button", { type: "button", title: "设置", onClick: function () { var next = !state.settings; store.set({ settings: next }); if (next) loadParts(); }, style: buttonStyle }, "⚙ 设置")));
      }
      function cursorLayer(state) {
        var now = Date.now(), list = Object.keys(state.cursors).map(function (id) { return state.cursors[id]; }).filter(function (c) { return now - (c.seenAt || 0) <= CURSOR_TTL_MS; });
        return h("svg", { "data-cursor-layer": "true", width: "100%", height: "100%", style: { position: "fixed", inset: 0, width: "100%", height: "100%", pointerEvents: "none", overflow: "visible", zIndex: 2147483002 } },
          list.map(function (c) {
            var p = anchorPoint(c.anchorId);
            return h("g", { key: c.agentId, transform: "translate(" + p.x + "," + p.y + ")" },
              h("path", { d: "M0 0 L0 18 L5 13 L9 21 L13 19 L9 11 L16 11 Z", fill: c.color, stroke: C.bg, strokeWidth: 1 }),
              h("text", { x: 18, y: 14, fill: c.color, fontSize: 11, fontWeight: 600 }, c.roleName + (c.action ? " · " + c.action : "")));
          }));
      }
      function capsule(state) {
        return h("button", { type: "button", "data-dsh-workbench-capsule": "true", title: "打开工作台抽屉", onClick: function () { var next = !state.open; store.set({ open: next }); if (next) { connectEvents(); loadParts(); } },
          style: { position: "fixed", right: 20, bottom: 20, pointerEvents: "auto", background: C.bg, color: C.text, border: "1px solid " + C.border, borderRadius: 999, padding: "7px 14px", font: "inherit", fontSize: 12, cursor: "pointer", opacity: state.open ? 1 : 0.82, boxShadow: "0 6px 18px " + C.border, zIndex: 2147483003 } }, "🧰 工作台");
      }
      function useStoreTick(watchOpen) {
        var pair = useState(0), tick = pair[1], state = store.get();
        useEffect(function () {
          var off = store.subscribe(function () { try { tick(function (v) { return (v || 0) + 1; }); } catch (e) { try { tick(1); } catch (ignored) {} } });
          var timer = watchOpen && state.open && typeof setInterval === "function" ? setInterval(function () { store.set({}); }, 3000) : null;
          return function () { off(); if (timer) clearInterval(timer); };
        }, [watchOpen ? state.open : true]);
        return state;
      }
      function Overlay() {
        var state = useStoreTick(true);
        return h("div", { "data-dsh-workbench-overlay": "true", style: { position: "fixed", inset: 0, pointerEvents: "none", background: "transparent", overflow: "hidden", zIndex: 2147483000 } },
          cursorLayer(state), state.open ? panel(state) : null, capsule(state));
      }
      function SettingsSection() {
        var state = useStoreTick(false);
        useEffect(function () { loadParts(); }, []);
        return h("div", { "data-dsh-workbench-settings": "true", style: { padding: "12px 4px", color: C.text, display: "grid", gap: 12 } },
          h("div", null,
            h("h2", { style: { margin: "0 0 4px", fontSize: 16 } }, "🧰 DSH 工作台（V2 可拆装多代理底板）"),
            h("p", { style: smallStyle }, "默认整装开箱即用；下方可按需逐个开关任意零件（含 .workbench/parts/ 下的单文件 JS/Python 零件），关闭后同步从 DSH 原生工具表注销。")),
          controlsBody(state, true));
      }
      function apply(ctx) {
        var slots = ctx && ctx.slots;
        if (!slots && ctx && typeof ctx.get === "function") { try { slots = ctx.get("slots"); } catch (e) { slots = null; } }
        subscribeSessions(ctx); connectEvents();
        if (!slots || typeof slots.inject !== "function") return;
        var hasReg = typeof slots.register === "function";
        try {
          var ov = hasReg
            ? slots.inject("shell.overlay", function () { return slots.register({ name: "shell.overlay", id: "dsh-workbench-v2-overlay", order: 90, label: function () { return "DSH 工作台"; } }, Overlay); })
            : slots.inject("shell.overlay", Overlay);
          if (hasReg) slots.inject("settings.section", function () { return slots.register({ name: "settings.section", id: "dsh-workbench-v2", order: 45, label: function () { return "工作台"; } }, SettingsSection); });
          return ov;
        } catch (e) { return; }
      }

      var module = { exports: {} };
      module.exports = {
        name: "dsh-workbench-v2",
        inject: ["slots"],
        apply: apply,
        __internals: {
          Overlay: Overlay, SettingsSection: SettingsSection, Capsule: capsule, Panel: panel, panel: panel, capsule: capsule,
          cursorLayer: cursorLayer, roleLabel: roleLabel, store: store, cssVars: C,
          endpoints: { events: EVENTS_URL, parts: PARTS_URL, toggle: TOGGLE_URL, config: CONFIG_URL, bind: BIND_URL, intervene: INTERVENE_URL },
          anchorPoint: anchorPoint, connectEvents: connectEvents, loadParts: loadParts, togglePart: togglePart,
          startDrag: startDrag, cursorTtlMs: CURSOR_TTL_MS, CURSOR_TTL_MS: CURSOR_TTL_MS,
        },
      };
      return module.exports;
    },
  });
})();
