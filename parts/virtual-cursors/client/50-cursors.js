/* Figma-style agent cursors: semantic anchor lookup, colored name capsule, CSS spring transition. */
function cursorLayer(state) {
  var parts = state.parts || [];
  for (var i = 0; i < parts.length; i += 1) {
    if (parts[i] && parts[i].id === "virtual-cursors" && parts[i].status === "disabled") return null;
  }
  var now = Date.now();
  var list = Object.keys(state.cursors)
    .map(function (id) { return state.cursors[id]; })
    .filter(function (c) { return c && now - (c.seenAt || 0) <= CURSOR_TTL_MS; });
  if (!list.length) return null;
  return h("div", { className: "wb-cursors", "data-cursor-layer": "true", "aria-hidden": "true" },
    list.map(function (c) {
      var p = anchorPoint(c.anchorId);
      return h("div", {
        key: c.agentId,
        className: "wb-cursor",
        "data-cursor-agent": c.agentId,
        style: { transform: "translate3d(" + p.x + "px," + p.y + "px,0)", color: c.color },
      },
      h("svg", { width: 14, height: 20, viewBox: "0 0 16 22", fill: "none", "aria-hidden": "true" },
        h("path", {
          d: "M0 0 L0 17 L4.5 12.5 L8 20 L11 18.6 L7.6 11.4 L14.5 11.4 Z",
          fill: "currentColor", stroke: "rgba(255,255,255,.85)", strokeWidth: 1,
        })),
      h("span", { className: "wb-cursor-name", style: { background: c.color } },
        c.roleName + (c.action ? " · " + c.action : "")));
    }));
}
