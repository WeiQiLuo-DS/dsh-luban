/**
 * DSH browser client plugin for the workbench overlay. Pure JS, no JSX, no ESM imports.
 * Loaded through window.__ModuleLoader__.load({ id: "dsh-workbench-v2", factory }).
 */
(function () {
  "use strict";
  if (typeof window === "undefined" || !window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== "function") return;

  window.__ModuleLoader__.load({
    id: "dsh-workbench-v2",
    factory: function (require) {
      var React = require("react");
      var EVENTS_URL = "/api/workbench-v2/events";
      var PARTS_URL = "/api/workbench-v2/parts";
      var INTERVENE_URL = "/api/workbench-v2/intervene";
      var CURSOR_TTL_MS = 15000;
      var C = {
        bg: "var(--dsw-alias-bg-layer-2, #fff)",
        text: "var(--dsw-alias-label-primary, #1f2329)",
        border: "var(--dsw-alias-border-l2, rgba(0,0,0,0.12))",
        link: "var(--dsw-alias-label-link, #3370ff)",
      };

      function h(type, props) {
        return React.createElement.apply(React, [type, props].concat(Array.prototype.slice.call(arguments, 2)));
      }
      function useState(initial) {
        var pair = null;
        try { if (typeof React.useState === "function") pair = React.useState(initial); } catch (error) { pair = null; }
        return pair && typeof pair[1] === "function" ? pair : [initial, function () {}];
      }
      function useEffect(fn, deps) {
        try { if (typeof React.useEffect === "function") React.useEffect(fn, deps); } catch (error) { /* direct-render test */ }
      }
      function roleLabel(raw) {
        var name = raw.roleName || raw.agentName || raw.agent || raw.agentId || "";
        if (/coordinator|lead|main|主控/i.test(name)) return "主控代理";
        if (/qa|review|验收/i.test(name)) return "QA 验收代理";
        if (/worker|dev|执行/i.test(name)) return "执行代理";
        return name || "执行代理";
      }
      function timeOf(value, fallback) { var parsed = typeof value === "string" ? Date.parse(value) : NaN; return isNaN(parsed) ? fallback : parsed; }
      function anchorPoint(anchorId) {
        if (!anchorId || typeof document === "undefined" || !document.querySelector) return { x: 24, y: 24 };
        var node = null;
        try { node = document.querySelector('[data-cursor-anchor="' + String(anchorId).replace(/"/g, '\\"') + '"]'); } catch (error) { node = null; }
        if (!node || typeof node.getBoundingClientRect !== "function") return { x: 24, y: 24 };
        var rect = node.getBoundingClientRect();
        return { x: rect.left + Math.min(10, (rect.width || 0) / 2), y: rect.top + Math.min(10, (rect.height || 0) / 2) };
      }

      var store = (function () {
        var state = {
          open: false, pinned: false, settings: false, tab: "blueprint", pos: { right: 20, bottom: 76 },
          parts: [], partsLoaded: false, pressure: null, drafts: {}, cursors: {}, events: [], tickets: [],
          selectedTicketId: null, intervention: "", preview: null,
        };
        var subscribers = [];
        function set(patch) {
          state = Object.assign({}, state, patch);
          subscribers.slice().forEach(function (fn) { try { fn(state); } catch (error) { /* keep the rest alive */ } });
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
            var agentId = String(raw.agentId || raw.agent || raw.roleName || "agent");
            cursors = Object.assign({}, cursors);
            cursors[agentId] = {
              agentId: agentId, roleName: roleLabel(raw), color: raw.color || C.link,
              anchorId: String(raw.anchorId || raw.anchor || ""), action: String(raw.action || "move"),
              ticketId: raw.ticketId || null, seenAt: timeOf(raw.at, now),
            };
          }
          if (type === "ticket.draft.field" || raw.field) {
            var ticketId = String(raw.ticketId || raw.id || "draft"), previous = state.drafts[ticketId] || { fields: {} };
            var fields = Object.assign({}, previous.fields);
            if (raw.fields && typeof raw.fields === "object") Object.keys(raw.fields).forEach(function (key) { fields[key] = String(raw.fields[key] == null ? "" : raw.fields[key]); });
            if (raw.field) fields[raw.field] = String(raw.value == null ? "" : raw.value);
            drafts = Object.assign({}, state.drafts);
            drafts[ticketId] = Object.assign({}, previous, { ticketId: ticketId, nodeId: raw.nodeId || previous.nodeId, fields: fields, updatedAt: raw.at || new Date().toISOString() });
          }
          if (Array.isArray(raw.tickets)) tickets = raw.tickets;
          if (Array.isArray(raw.parts)) parts = raw.parts;
          if (type !== "agent.cursor" && type !== "ticket.draft.field") {
            events = [{ id: raw.id || String(now) + "-" + String(events.length), event: type || raw.kind || "system", kind: raw.kind || type,
              actor: raw.actor || raw.roleName || "系统", summary: raw.summary || raw.topic || type || "系统事件", at: raw.at || new Date().toISOString() }].concat(state.events).slice(0, 100);
          }
          set({ cursors: cursors, drafts: drafts, events: events, tickets: tickets, parts: parts });
        }
        return {
          get: function () { return state; },
          set: set,
          ingest: ingest,
          subscribe: function (fn) {
            subscribers.push(fn);
            return function () { subscribers = subscribers.filter(function (item) { return item !== fn; }); };
          },
        };
      })();

      var eventSource = null;
      function connectEvents() {
        if (eventSource || typeof EventSource !== "function") return eventSource;
        try {
          eventSource = new EventSource(EVENTS_URL);
          var receive = function (message) { try { store.ingest(JSON.parse(message.data)); } catch (error) { /* ignore malformed frames */ } };
          eventSource.onmessage = receive;
          if (typeof eventSource.addEventListener === "function") {
            eventSource.addEventListener("agent.cursor", receive);
            eventSource.addEventListener("ticket.draft.field", receive);
          }
        } catch (error) { eventSource = null; }
        return eventSource;
      }
      function loadParts() {
        if (typeof fetch !== "function") { store.set({ partsLoaded: true }); return; }
        try {
          fetch(PARTS_URL).then(function (response) { return response.json(); }).then(function (body) {
            var list = Array.isArray(body) ? body : body && Array.isArray(body.parts) ? body.parts : [];
            store.set({ parts: list, partsLoaded: true });
          }).catch(function () { store.set({ partsLoaded: true }); });
        } catch (error) { store.set({ partsLoaded: true }); }
      }
      function subscribeSessions(ctx) {
        if (!ctx || typeof ctx.get !== "function") return;
        var sessions = null;
        try { sessions = ctx.get("sessions"); } catch (error) { return; }
        if (!sessions) return;
        var next = function (value) { store.set({ pressure: value }); };
        if (sessions.contextPressure !== undefined) next(sessions.contextPressure);
        try {
          if (typeof sessions.subscribe === "function") sessions.subscribe(next);
          else if (typeof sessions.on === "function") sessions.on("contextPressure", next);
        } catch (error) { /* optional DSH session signal */ }
      }
      function startDrag(event) {
        if (!event || typeof event.clientX !== "number" || typeof window === "undefined" || !window.addEventListener) return;
        var startX = event.clientX, startY = event.clientY, base = store.get().pos;
        function move(next) {
          store.set({ pos: { right: Math.max(8, base.right - (next.clientX - startX)), bottom: Math.max(8, base.bottom - (next.clientY - startY)) } });
        }
        function up() { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); }
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }
      function intervene() {
        var current = store.get(), text = String(current.intervention || "").trim();
        if (!text) return;
        if (typeof fetch === "function") {
          try {
            fetch(INTERVENE_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticketId: current.selectedTicketId, text: text }) }).catch(function () {});
          } catch (error) { /* offline is harmless */ }
        }
        store.set({ intervention: "" });
      }

      var cardStyle = { background: C.bg, color: C.text, border: "1px solid " + C.border, borderRadius: 10, padding: "10px 12px", minHeight: 0, overflow: "auto" };
      var buttonStyle = { pointerEvents: "auto", border: "1px solid " + C.border, background: "transparent", color: C.text, borderRadius: 999, padding: "3px 10px", cursor: "pointer", font: "inherit" };
      var smallStyle = { fontSize: 11, opacity: 0.7, margin: "2px 0" };
      function card(key, title, body) {
        return h("section", { key: key, "data-dsh-card": key, style: cardStyle }, h("h3", { style: { margin: "0 0 8px", fontSize: 13, color: C.text } }, title), body);
      }
      function tab(label, active, onClick) {
        return h("button", { type: "button", onClick: onClick, style: Object.assign({}, buttonStyle, { color: active ? C.link : C.text, borderColor: active ? C.link : C.border }) }, label);
      }
      function emptyState() {
        return h("div", { "data-dsh-empty": "true", style: { padding: "8px 10px", border: "1px dashed " + C.border, borderRadius: 10, color: C.text } },
          h("p", { style: { margin: 0, fontSize: 12 } }, "工作台还没有接到活。"),
          h("p", { style: { margin: "4px 0 0", fontSize: 12, opacity: 0.7 } }, "让主控代理先写蓝图或派单，这里就会自动长出面板。"));
      }
      function prototype(state) {
        if (state.preview && (state.preview.url || state.preview.path)) {
          return h("a", { href: state.preview.url || state.preview.path, target: "_blank", rel: "noreferrer", style: { color: C.link, fontSize: 12 } }, state.preview.label || state.preview.path);
        }
        return h("div", null, h("p", { style: smallStyle }, "还没有定稿原型。"), h("p", { style: smallStyle }, "让主控代理用 wb_plan 注册 HTML、图片或 Markdown，原型会在这里打开。"));
      }
      function blueprint(state) {
        var nodes = [];
        state.events.forEach(function (event) { if (event.kind === "decision" && event.topic) nodes.push({ id: event.topic, title: event.summary || event.topic }); });
        var drafts = Object.keys(state.drafts).map(function (id) { return state.drafts[id]; });
        return h("div", null,
          h("div", { style: { display: "flex", gap: 6, marginBottom: 8 } },
            tab("蓝图", state.tab === "blueprint", function () { store.set({ tab: "blueprint" }); }),
            tab("草稿本", state.tab === "draft", function () { store.set({ tab: "draft" }); })),
          state.tab === "blueprint"
            ? (nodes.length ? nodes.slice(0, 6).map(function (node) { return h("p", { key: node.id, style: smallStyle }, "◆ " + node.title); }) : h("p", { style: smallStyle }, "还没有定稿蓝图。先和主控代理论清楚，再让它在草稿本里落笔。"))
            : (drafts.length ? drafts.map(function (draft) {
              return h("div", { key: draft.ticketId, style: { marginBottom: 6 } }, h("strong", { style: { fontSize: 11, color: C.link } }, draft.ticketId),
                Object.keys(draft.fields).map(function (key) { return h("p", { key: key, style: smallStyle }, key + "：" + draft.fields[key]); }));
            }) : h("p", { style: smallStyle }, "草稿本还是空的。主控代理每写一个字段，这里会实时显示。")));
      }
      function collectTickets(state) {
        var map = {};
        (state.tickets || []).forEach(function (ticket) { if (ticket && ticket.ticketId) map[ticket.ticketId] = Object.assign({}, ticket); });
        state.events.forEach(function (event) {
          if (event.kind === "ticket" && event.topic && !map[event.topic]) map[event.topic] = { ticketId: event.topic, title: event.summary, column: event.data && event.data.column || "backlog" };
        });
        return Object.keys(map).map(function (id) { return map[id]; });
      }
      function columnOf(ticket) {
        var value = String(ticket.column || ticket.status || "backlog").toLowerCase();
        if (value === "in-progress" || value === "inprogress" || value === "进行中") return "inProgress";
        if (value === "in-review" || value === "inreview" || value === "待验收") return "inReview";
        if (value === "done" || value === "已完成") return "done";
        return "backlog";
      }
      function board(state) {
        var columns = [{ key: "backlog", label: "待办" }, { key: "inProgress", label: "进行中" }, { key: "inReview", label: "待验收" }, { key: "done", label: "已完成" }];
        var tickets = collectTickets(state);
        return h("div", null,
          h("div", { style: { display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 5 } }, columns.map(function (column) {
            var list = tickets.filter(function (ticket) { return columnOf(ticket) === column.key; });
            return h("div", { key: column.key, style: { background: C.bg, border: "1px solid " + C.border, borderRadius: 8, padding: 5, minHeight: 58 } },
              h("div", { style: { fontSize: 10, fontWeight: 600, marginBottom: 4 } }, column.label + " (" + list.length + ")"),
              list.slice(0, 4).map(function (ticket) {
                var selected = state.selectedTicketId === ticket.ticketId;
                return h("button", { key: ticket.ticketId, type: "button", title: ticket.title || ticket.ticketId, onClick: function () { store.set({ selectedTicketId: ticket.ticketId }); },
                  style: { pointerEvents: "auto", display: "block", width: "100%", textAlign: "left", padding: "3px 4px", marginBottom: 3, border: "1px solid " + (selected ? C.link : C.border), borderRadius: 5, background: "transparent", color: selected ? C.link : C.text, font: "inherit", fontSize: 10, cursor: "pointer" } }, ticket.ticketId);
              }));
          })),
          h("div", { style: { display: "flex", gap: 5, marginTop: 8 } },
            h("input", { value: state.intervention, "aria-label": "实时干预", placeholder: "实时干预：选中工单后说一句…", onChange: function (event) { store.set({ intervention: event.target.value }); },
              style: { pointerEvents: "auto", flex: 1, minWidth: 0, padding: "5px 8px", border: "1px solid " + C.border, borderRadius: 7, background: C.bg, color: C.text, font: "inherit", fontSize: 11 } }),
            h("button", { type: "button", onClick: intervene, style: buttonStyle }, "发送")));
      }
      function eventStream(state) {
        if (!state.events.length) return h("p", { style: smallStyle }, "还没有事件。主控代理、执行代理和 QA 验收代理的动作会实时汇到这里。");
        return h("ul", { style: { listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 4 } }, state.events.slice(0, 8).map(function (event, index) {
          return h("li", { key: event.id || index, style: { fontSize: 10, borderLeft: "2px solid " + C.link, paddingLeft: 6 } }, h("span", { style: { opacity: 0.65 } }, event.actor || "系统"), " · ", event.summary || event.event);
        }));
      }
      function thirdParty(state) {
        var extras = (state.parts || []).filter(function (part) { return part && part.id && part.id !== "virtual-cursors"; });
        return h("section", { style: Object.assign({}, cardStyle, { gridColumn: "1 / -1" }) }, h("div", { style: { fontSize: 11, fontWeight: 600, marginBottom: 4 } }, "第三方面板"),
          extras.length ? h("div", { style: { display: "flex", flexWrap: "wrap", gap: 4 } }, extras.map(function (part) {
            return h("span", { key: part.id, style: { fontSize: 10, border: "1px solid " + C.border, borderRadius: 999, padding: "2px 7px" } }, part.name || part.id);
          })) : h("span", { style: smallStyle }, "暂无第三方面板；安装零件后会自动出现在这里。"));
      }
      function settings(state) {
        return h("section", { style: Object.assign({}, cardStyle, { gridColumn: "1 / -1" }) }, h("h3", { style: { margin: "0 0 6px", fontSize: 12 } }, "⚙ 设置 · 零件自述"),
          state.partsLoaded ? (state.parts.length ? h("ul", { style: { margin: 0, paddingLeft: 16, fontSize: 11 } }, state.parts.map(function (part) {
            return h("li", { key: part.id }, (part.name || part.id) + " · " + (part.summary || ""));
          })) : h("p", { style: smallStyle }, "没有读取到零件。")) : h("p", { style: smallStyle }, "正在读取 /api/workbench-v2/parts …"));
      }
      function header(state) {
        return h("header", { style: { display: "flex", alignItems: "center", gap: 6, padding: "9px 12px", borderBottom: "1px solid " + C.border, color: C.text, userSelect: "none" } },
          h("span", { onPointerDown: startDrag, title: "拖动面板", style: { cursor: "grab", opacity: 0.7 } }, "⠿"),
          h("strong", { style: { fontSize: 13 } }, "DSH 工作台"),
          state.pinned ? h("span", { style: { fontSize: 10, color: C.link } }, "已钉住") : null,
          h("span", { style: { flex: 1 } }),
          h("button", { type: "button", title: "钉住", onClick: function () { store.set({ pinned: !state.pinned }); }, style: buttonStyle }, "📌 钉住"),
          h("button", { type: "button", title: "关闭", onClick: function () { store.set({ open: false }); }, style: buttonStyle }, "关闭"));
      }
      function panel(state) {
        var hasData = state.events.length || Object.keys(state.drafts).length || Object.keys(state.cursors).length || collectTickets(state).length;
        return h("section", { "data-dsh-workbench-panel": "true", style: { position: "fixed", right: state.pos.right, bottom: state.pos.bottom, width: "min(760px, calc(100vw - 28px))", height: "min(560px, calc(100vh - 100px))", pointerEvents: "auto", display: "flex", flexDirection: "column", background: C.bg, color: C.text, border: "1px solid " + (state.pinned ? C.link : C.border), borderRadius: 14, boxShadow: "0 18px 50px " + C.border, overflow: "hidden", fontFamily: "inherit", zIndex: 2147483001 } },
          header(state),
          h("div", { style: { padding: 10, overflow: "auto", display: "grid", gap: 8, gridTemplateColumns: "repeat(2, minmax(0, 1fr))" } },
            hasData ? null : h("div", { style: { gridColumn: "1 / -1" } }, emptyState()),
            card("prototype", "原型沙盘", prototype(state)),
            card("blueprint", "蓝图与草稿本", blueprint(state)),
            card("board", "任务看板", board(state)),
            card("events", "实时事件流", eventStream(state)),
            thirdParty(state),
            state.settings ? settings(state) : null),
          h("footer", { style: { padding: "6px 12px", borderTop: "1px solid " + C.border, display: "flex", justifyContent: "flex-end" } },
            h("button", { type: "button", title: "设置", onClick: function () { store.set({ settings: !state.settings }); if (!state.settings) loadParts(); }, style: buttonStyle }, "⚙ 设置")));
      }
      function cursorLayer(state) {
        var now = Date.now();
        var list = Object.keys(state.cursors).map(function (id) { return state.cursors[id]; }).filter(function (cursor) { return now - (cursor.seenAt || 0) <= CURSOR_TTL_MS; });
        return h("svg", { "data-cursor-layer": "true", width: "100%", height: "100%", style: { position: "fixed", inset: 0, width: "100%", height: "100%", pointerEvents: "none", overflow: "visible", zIndex: 2147483002 } },
          list.map(function (cursor) {
            var point = anchorPoint(cursor.anchorId);
            return h("g", { key: cursor.agentId, transform: "translate(" + point.x + "," + point.y + ")" },
              h("path", { d: "M0 0 L0 18 L5 13 L9 21 L13 19 L9 11 L16 11 Z", fill: cursor.color, stroke: C.bg, strokeWidth: 1 }),
              h("text", { x: 18, y: 14, fill: cursor.color, fontSize: 11, fontWeight: 600 }, cursor.roleName + (cursor.action ? " · " + cursor.action : "")));
          }));
      }
      function capsule(state) {
        return h("button", { type: "button", "data-dsh-workbench-capsule": "true", title: "打开工作台抽屉", onClick: function () { store.set({ open: !state.open }); if (!state.open) connectEvents(); },
          style: { position: "fixed", right: 20, bottom: 20, pointerEvents: "auto", background: C.bg, color: C.text, border: "1px solid " + C.border, borderRadius: 999, padding: "7px 14px", font: "inherit", fontSize: 12, cursor: "pointer", opacity: state.open ? 1 : 0.82, boxShadow: "0 6px 18px " + C.border, zIndex: 2147483003 } }, "🧰 工作台");
      }
      function Overlay() {
        var tickPair = useState(0), tick = tickPair[1], state = store.get();
        useEffect(function () {
          var off = store.subscribe(function () {
            try { tick(function (value) { return (value || 0) + 1; }); } catch (error) { try { tick(1); } catch (ignored) {} }
          });
          var timer = state.open && typeof setInterval === "function" ? setInterval(function () { store.set({}); }, 3000) : null;
          return function () { off(); if (timer) clearInterval(timer); };
        }, [state.open]);
        return h("div", { "data-dsh-workbench-overlay": "true", style: { position: "fixed", inset: 0, pointerEvents: "none", background: "transparent", overflow: "hidden", zIndex: 2147483000 } },
          cursorLayer(state), state.open ? panel(state) : null, capsule(state));
      }
      function apply(ctx) {
        var slots = ctx && ctx.slots;
        if (!slots && ctx && typeof ctx.get === "function") { try { slots = ctx.get("slots"); } catch (error) { slots = null; } }
        subscribeSessions(ctx);
        connectEvents();
        if (!slots || typeof slots.inject !== "function") return;
        try { return slots.inject("shell.overlay", Overlay); } catch (error) { return; }
      }

      var module = { exports: {} };
      module.exports = {
        name: "dsh-workbench-v2",
        inject: ["slots"],
        apply: apply,
        __internals: {
          Overlay: Overlay, Capsule: capsule, Panel: panel, panel: panel, capsule: capsule,
          cursorLayer: cursorLayer, roleLabel: roleLabel, store: store, cssVars: C,
          endpoints: { events: EVENTS_URL, parts: PARTS_URL, intervene: INTERVENE_URL },
          anchorPoint: anchorPoint, connectEvents: connectEvents, loadParts: loadParts,
          startDrag: startDrag, cursorTtlMs: CURSOR_TTL_MS, CURSOR_TTL_MS: CURSOR_TTL_MS,
        },
      };
      return module.exports;
    },
  });
})();
