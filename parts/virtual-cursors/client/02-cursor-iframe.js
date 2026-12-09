/* Multi-cursor semicircle flocking for overlapping targets (< 28px apart). ES5 only. */
function applyCursorFlocking(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 2) return pairs;
  var n = pairs.length;
  var visited = [];
  var i, j;
  for (i = 0; i < n; i += 1) visited.push(false);
  var vp = viewport();
  var maxVx = Math.max(24, vp.w - 24);
  var maxVy = Math.max(TOP_SAFE_Y, vp.h - 24);

  for (i = 0; i < n; i += 1) {
    if (visited[i]) continue;
    var queue = [i];
    var cluster = [];
    visited[i] = true;
    while (queue.length > 0) {
      var idx = queue.shift();
      cluster.push(pairs[idx]);
      var pA = pairs[idx].p;
      for (j = 0; j < n; j += 1) {
        if (visited[j]) continue;
        var pB = pairs[j].p;
        var dx = pA.x - pB.x;
        var dy = pA.y - pB.y;
        if (Math.sqrt(dx * dx + dy * dy) < 28) {
          visited[j] = true;
          queue.push(j);
        }
      }
    }
    if (cluster.length < 2) continue;
    var sumX = 0;
    var sumY = 0;
    for (j = 0; j < cluster.length; j += 1) {
      sumX += cluster[j].p.x;
      sumY += cluster[j].p.y;
    }
    var cx = sumX / cluster.length;
    var cy = sumY / cluster.length;
    cluster.sort(function (a, b) {
      var idA = String((a.c && a.c.agentId) || "");
      var idB = String((b.c && b.c.agentId) || "");
      if (idA < idB) return -1;
      if (idA > idB) return 1;
      return 0;
    });
    var count = cluster.length;
    var radius = Math.min(22 + count * 6, 68);
    for (j = 0; j < count; j += 1) {
      var deg = count === 2 ? (j === 0 ? -55 : 55) : (-135 + (270 * j) / (count - 1));
      var rad = (deg * Math.PI) / 180;
      var nx = clamp(Math.round(cx + Math.cos(rad) * radius), 12, maxVx);
      var ny = clamp(Math.round(cy + Math.sin(rad) * radius), TOP_SAFE_Y, maxVy);
      cluster[j].p = Object.assign({}, cluster[j].p, { x: nx, y: ny });
    }
  }
  return pairs;
}
