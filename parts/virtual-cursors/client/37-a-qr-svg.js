/* Pure ES5 zero-dependency ISO 18004 QR SVG encoder (Versions 1..10, Byte mode, ECC Level L). */
var QR_L_SPECS = [
  null, [17, 19, 7, 1, 19, 0, 0], [32, 34, 10, 1, 34, 0, 0], [53, 55, 15, 1, 55, 0, 0],
  [78, 80, 20, 1, 80, 0, 0], [106, 108, 26, 1, 108, 0, 0], [134, 136, 18, 2, 68, 0, 0],
  [154, 156, 20, 2, 78, 0, 0], [192, 194, 24, 2, 97, 0, 0], [230, 232, 30, 2, 116, 0, 0],
  [271, 274, 18, 2, 68, 2, 69]
];
var QR_EXP = [];
var QR_LOG = [];
(function () {
  var x = 1;
  for (var i = 0; i < 255; i += 1) {
    QR_EXP[i] = x; QR_LOG[x] = i;
    x <<= 1; if (x & 256) x ^= 0x11d;
  }
  for (var j = 255; j < 512; j += 1) QR_EXP[j] = QR_EXP[j - 255];
})();

function qrUtf8Bytes(str) {
  var s = String(str || ""), out = [];
  for (var i = 0; i < s.length; i += 1) {
    var c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      var c2 = s.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        var cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        i += 1;
      } else out.push(0xef, 0xbf, 0xbd);
    } else if (c >= 0xd800 && c <= 0xdfff) out.push(0xef, 0xbf, 0xbd);
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return out;
}

function qrGfMul(a, b) { return (a && b) ? QR_EXP[QR_LOG[a] + QR_LOG[b]] : 0; }
function qrRsEcc(data, ecLen) {
  var gen = [1], i, j, k;
  for (i = 0; i < ecLen; i += 1) {
    var next = new Array(gen.length + 1);
    for (k = 0; k < next.length; k += 1) next[k] = 0;
    for (j = 0; j < gen.length; j += 1) { next[j] ^= gen[j]; next[j + 1] ^= qrGfMul(gen[j], QR_EXP[i]); }
    gen = next;
  }
  var buf = data.slice();
  for (i = 0; i < ecLen; i += 1) buf.push(0);
  for (i = 0; i < data.length; i += 1) {
    var coef = buf[i];
    if (!coef) continue;
    for (j = 1; j < gen.length; j += 1) buf[i + j] ^= qrGfMul(gen[j], coef);
  }
  return buf.slice(data.length);
}

function qrBchRem(val, poly, polyDeg, dataBits) {
  var d = val << polyDeg;
  for (var b = dataBits + polyDeg - 1; b >= polyDeg; b -= 1) if ((d >> b) & 1) d ^= poly << (b - polyDeg);
  return (val << polyDeg) | d;
}

function qrBuildCodewords(bytes, ver, spec) {
  var totalData = spec[1], bits = [], i, j, k;
  function pushBits(val, len) { for (var b = len - 1; b >= 0; b -= 1) bits.push((val >> b) & 1); }
  pushBits(4, 4);
  pushBits(bytes.length, ver >= 10 ? 16 : 8);
  for (i = 0; i < bytes.length; i += 1) pushBits(bytes[i], 8);
  for (i = 0; i < 4 && bits.length < totalData * 8; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  var cw = [];
  for (j = 0; j < bits.length; j += 8) {
    var v = 0;
    for (k = 0; k < 8; k += 1) v = (v << 1) | bits[j + k];
    cw.push(v);
  }
  for (i = 0; cw.length < totalData; i += 1) cw.push(i % 2 === 0 ? 0xec : 0x11);
  var ecLen = spec[2], b1 = spec[3], d1 = spec[4], b2 = spec[5], d2 = spec[6];
  var dataBlocks = [], eccBlocks = [], off = 0;
  for (i = 0; i < b1 + b2; i += 1) {
    var len = i < b1 ? d1 : d2, blk = cw.slice(off, off + len);
    off += len; dataBlocks.push(blk); eccBlocks.push(qrRsEcc(blk, ecLen));
  }
  var out = [], maxD = Math.max(d1, d2);
  for (j = 0; j < maxD; j += 1) for (i = 0; i < dataBlocks.length; i += 1) if (j < dataBlocks[i].length) out.push(dataBlocks[i][j]);
  for (j = 0; j < ecLen; j += 1) for (i = 0; i < eccBlocks.length; i += 1) out.push(eccBlocks[i][j]);
  return out;
}

function qrMakeBase(ver) {
  var n = 17 + 4 * ver, mat = [], fixed = [], r, c, dr, dc, i;
  for (r = 0; r < n; r += 1) { mat[r] = []; fixed[r] = []; for (c = 0; c < n; c += 1) { mat[r][c] = 0; fixed[r][c] = false; } }
  function setF(rr, cc, v) { if (rr >= 0 && rr < n && cc >= 0 && cc < n) { mat[rr][cc] = v ? 1 : 0; fixed[rr][cc] = true; } }
  function finder(r0, c0) {
    for (dr = -1; dr <= 7; dr += 1) for (dc = -1; dc <= 7; dc += 1) {
      setF(r0 + dr, c0 + dc, dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)));
    }
  }
  finder(0, 0); finder(0, n - 7); finder(n - 7, 0);
  var aligns = ver === 1 ? [] : (ver <= 6 ? [6, n - 7] : [6, (6 + n - 7) >> 1, n - 7]);
  for (i = 0; i < aligns.length; i += 1) for (var j = 0; j < aligns.length; j += 1) {
    var ar = aligns[i], ac = aligns[j];
    if ((ar === 6 && ac === 6) || (ar === 6 && ac === n - 7) || (ar === n - 7 && ac === 6)) continue;
    for (dr = -2; dr <= 2; dr += 1) for (dc = -2; dc <= 2; dc += 1) setF(ar + dr, ac + dc, Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0));
  }
  for (i = 8; i < n - 8; i += 1) { setF(6, i, i % 2 === 0); setF(i, 6, i % 2 === 0); }
  setF(n - 8, 8, 1);
  for (i = 0; i < 9; i += 1) {
    if (i !== 6) { fixed[8][i] = true; fixed[i][8] = true; }
    if (i < 8) { fixed[8][n - 1 - i] = true; if (i < 7) fixed[n - 1 - i][8] = true; }
  }
  if (ver >= 7) {
    var vb = qrBchRem(ver, 0x1f25, 12, 6);
    for (i = 0; i < 18; i += 1) {
      var bit = (vb >> i) & 1;
      setF(n - 11 + (i % 3), Math.floor(i / 3), bit);
      setF(Math.floor(i / 3), n - 11 + (i % 3), bit);
    }
  }
  return { n: n, mat: mat, fixed: fixed };
}

function qrPlaceData(base, cw) {
  var n = base.n, mat = base.mat, fixed = base.fixed, bitIdx = 0, totalBits = cw.length * 8, dir = -1;
  for (var col = n - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (var s = 0; s < n; s += 1) {
      var r = dir === -1 ? n - 1 - s : s;
      for (var d = 0; d < 2; d += 1) {
        var c = col - d;
        if (fixed[r][c]) continue;
        mat[r][c] = bitIdx < totalBits ? ((cw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) : 0;
        bitIdx += 1;
      }
    }
    dir = -dir;
  }
}

function qrMaskCond(m, r, c) {
  if (m === 0) return (r + c) % 2 === 0;
  if (m === 1) return r % 2 === 0;
  if (m === 2) return c % 3 === 0;
  if (m === 3) return (r + c) % 3 === 0;
  if (m === 4) return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
  if (m === 5) return ((r * c) % 2) + ((r * c) % 3) === 0;
  if (m === 6) return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
  return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
}

function qrApplyMaskAndFmt(base, m) {
  var n = base.n, out = [], r, c, i;
  for (r = 0; r < n; r += 1) {
    out[r] = base.mat[r].slice();
    for (c = 0; c < n; c += 1) if (!base.fixed[r][c] && qrMaskCond(m, r, c)) out[r][c] ^= 1;
  }
  var fmt = qrBchRem((1 << 3) | m, 0x537, 10, 5) ^ 0x5412;
  var c1 = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  for (i = 0; i < 15; i += 1) {
    var b = (fmt >> (14 - i)) & 1;
    out[c1[i][0]][c1[i][1]] = b;
    if (i < 7) out[n - 1 - i][8] = b; else out[8][n - 15 + i] = b;
  }
  return out;
}

function qrPenalty(mat) {
  var n = mat.length, pen = 0, dark = 0;
  for (var r = 0; r < n; r += 1) {
    var rRun = 1, cRun = 1;
    for (var c = 0; c < n; c += 1) {
      dark += mat[r][c];
      if (c > 0) {
        if (mat[r][c] === mat[r][c - 1]) rRun += 1; else { if (rRun >= 5) pen += rRun - 2; rRun = 1; }
        if (mat[c][r] === mat[c - 1][r]) cRun += 1; else { if (cRun >= 5) pen += cRun - 2; cRun = 1; }
      }
      if (r < n - 1 && c < n - 1) {
        var s = mat[r][c] + mat[r][c + 1] + mat[r + 1][c] + mat[r + 1][c + 1];
        if (s === 0 || s === 4) pen += 3;
      }
      if (c <= n - 11) {
        var rRow = 0, rCol = 0;
        for (var k = 0; k < 11; k += 1) { rRow = (rRow << 1) | mat[r][c + k]; rCol = (rCol << 1) | mat[c + k][r]; }
        if (rRow === 0x5d0 || rRow === 0x05d) pen += 40;
        if (rCol === 0x5d0 || rCol === 0x05d) pen += 40;
      }
    }
    if (rRun >= 5) pen += rRun - 2;
    if (cRun >= 5) pen += cRun - 2;
  }
  return pen + Math.floor(Math.abs(dark * 100 / (n * n) - 50) / 5) * 10;
}

function encodeQrMatrix(text) {
  var bytes = qrUtf8Bytes(text);
  if (bytes.length > 271) bytes = bytes.slice(0, 271);
  var ver = 1;
  while (ver < 10 && bytes.length > QR_L_SPECS[ver][0]) ver += 1;
  var cw = qrBuildCodewords(bytes, ver, QR_L_SPECS[ver]);
  var base = qrMakeBase(ver);
  qrPlaceData(base, cw);
  var bestMat = null, bestPen = 1e9;
  for (var m = 0; m < 8; m += 1) {
    var cand = qrApplyMaskAndFmt(base, m), p = qrPenalty(cand);
    if (p < bestPen) { bestPen = p; bestMat = cand; }
  }
  return bestMat;
}

function renderPairingQrSvg(text, sizePx) {
  var mat = encodeQrMatrix(text), n = mat.length, quiet = 4, total = n + quiet * 2, sz = sizePx || 148, parts = [];
  for (var r = 0; r < n; r += 1) for (var c = 0; c < n; c += 1) {
    if (mat[r][c]) parts.push("M" + (c + quiet) + " " + (r + quiet) + "h1v1h-1z");
  }
  return h("svg", {
    viewBox: "0 0 " + total + " " + total, width: sz, height: sz,
    role: "img", "aria-label": String(text || ""), "data-qr-svg": "true",
    style: { display: "block", borderRadius: 6, border: "1px solid " + C.border, background: "#ffffff" }
  },
  h("rect", { x: 0, y: 0, width: total, height: total, fill: "#ffffff" }),
  h("path", { d: parts.join(""), fill: "#0f172a" }));
}

function renderQrPreviewBox(url, title, onClose) {
  var u = String(url || "");
  if (!u) return null;
  return h("div", {
    className: "wb-card", "data-qr-preview-box": "true", "data-qr-url": u,
    style: { display: "grid", gap: 6, justifyItems: "center", padding: 10, background: C.bgSoft }
  },
  h("div", { className: "wb-row", style: { width: "100%", justifyContent: "space-between", alignItems: "center" } },
    h("span", { style: { fontSize: 12, fontWeight: 600 } }, title || "手机扫码直连"),
    onClose ? h("button", { type: "button", className: "wb-btn", "data-qr-close": "true", onClick: onClose }, "关闭") : null),
  renderPairingQrSvg(u, 148),
  h("code", { style: { fontSize: 11, wordBreak: "break-all", textAlign: "center" } }, u));
}
