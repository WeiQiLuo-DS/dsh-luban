/**
 * 官方单文件热插拔生态零件：无线移动伴侣生态桥（无线伴侣 v2 协议）。
 * 放入 `<homeDir>/parts/mobile-companion.mjs` 或 `<workspace>/.workbench/parts/mobile-companion.mjs`
 * 即可零编译热挂载 `worker.errand`、`wb_mobile`、`/remote/ping`、`/remote/mobile/{poll,result,discover,pair}`、
 * `:8952` 局域网网关以及零防火墙出站反连引擎（`:8953` + UDP `:8954` + mDNS `:5353`）。
 */
import { execFile } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, hostname, networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";

const PRESENCE_TTL_MS = 90_000;
const DEFAULT_COMPANION_PORT = 8953;
const DISCOVER_UDP_PORT = 8954;
const MDNS_PORT = 5353;
const MDNS_MULTICAST_ADDR = "224.0.0.251";
const MDNS_SERVICE_TYPE = "_dsh-exoskeleton._tcp.local.";
const MDNS_META_QUERY = "_services._dns-sd._udp.local.";
const FALLBACK_LAN_PORTS = [8955, 8956, 8957, 8958, 8959, 8960, 8961, 8962, 0];
const OUTBOX_MAX_PROCESSED = 256;
const HUB_KEY = Symbol.for("dsh-workbench-v2.mobile-companion.hub");
const APPROVAL_REGISTRY_KEY = Symbol.for("dsh-workbench-v2.remote-approval-registry");
const HTTP_STATUS_SYM = Symbol("companionHttpStatus");
const VIRTUAL_NIC_RE = /vethernet|wsl|hyper-v|docker|vbox|vmware|virtual|loopback|tun|tap/i;
const DEFAULT_ERRAND_MODEL = { provider: "external-agy", model: "gemini-4-hydrogen-high" };
const FALLBACK_FLASH_MODEL = { provider: "deepseek-account", model: "deepseek-flash" };

function resolveRoleModelFromConfig(env, roleId) {
  const fromEnv = env?.config?.roleModels?.[roleId];
  if (fromEnv && typeof fromEnv === "object" && typeof fromEnv.model === "string" && fromEnv.model.trim()) {
    return {
      ...(typeof fromEnv.provider === "string" && fromEnv.provider.trim() ? { provider: fromEnv.provider.trim() } : {}),
      model: fromEnv.model.trim(),
      ...(typeof fromEnv.reasoningEffort === "string" && fromEnv.reasoningEffort.trim()
        ? { reasoningEffort: fromEnv.reasoningEffort.trim() }
        : {}),
    };
  }
  const homeDir = typeof env?.homeDir === "string" ? env.homeDir.trim() : "";
  if (homeDir) {
    try {
      const cfgPath = join(homeDir, "config.json");
      if (existsSync(cfgPath)) {
        const disk = JSON.parse(readFileSync(cfgPath, "utf8"));
        const m = disk?.roleModels?.[roleId];
        if (m && typeof m === "object" && typeof m.model === "string" && m.model.trim()) {
          return {
            ...(typeof m.provider === "string" && m.provider.trim() ? { provider: m.provider.trim() } : {}),
            model: m.model.trim(),
            ...(typeof m.reasoningEffort === "string" && m.reasoningEffort.trim()
              ? { reasoningEffort: m.reasoningEffort.trim() }
              : {}),
          };
        }
      }
    } catch { /* ignore */ }
  }
  return null;
}

function getActiveTurnFromRegistry(sessionId) {
  const reg = globalThis[APPROVAL_REGISTRY_KEY];
  if (!reg || !(reg.activeTurns instanceof Map)) return null;
  if (sessionId && reg.activeTurns.has(sessionId)) return reg.activeTurns.get(sessionId);
  let latest = null;
  for (const t of reg.activeTurns.values()) latest = t;
  return latest;
}

function shouldPreferFlashFromRegistry(sessionId) {
  const reg = globalThis[APPROVAL_REGISTRY_KEY];
  if (!reg || !(reg.turnPreferFlash instanceof Map)) return false;
  if (sessionId && reg.turnPreferFlash.get(sessionId)) return true;
  for (const v of reg.turnPreferFlash.values()) {
    if (v) return true;
  }
  return false;
}

function clipUtf8Bytes(text, maxBytes = 1150) {
  const str = String(text ?? "").trim();
  if (!str) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let end = Math.min(str.length, maxBytes);
  while (end > 0 && Buffer.byteLength(str.slice(0, end), "utf8") > maxBytes - 3) {
    end -= 1;
  }
  return `${str.slice(0, end)}…`;
}

function normalizeWorkspaceKey(dir) {
  const abs = resolve(String(dir || process.cwd()));
  const normalized = abs.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function getOrCreateHub() {
  if (!globalThis[HUB_KEY]) {
    globalThis[HUB_KEY] = {
      server: null,
      port: 0,
      listening: false,
      error: undefined,
      fallbackFrom: undefined,
      udpSocket: null,
      udpPort: 0,
      mdnsSocket: null,
      mdnsPort: 0,
      workspaces: new Map(),
      starting: null,
      requestedPort: -1,
      strictLanPort: false,
      chain: Promise.resolve(),
    };
  }
  return globalThis[HUB_KEY];
}

function resolveHubWorkspace(hub, url) {
  const wsParam = url?.searchParams?.get("workspaceDir")?.trim();
  if (wsParam) {
    return hub.workspaces.get(normalizeWorkspaceKey(wsParam)) || null;
  }
  for (const entry of hub.workspaces.values()) {
    try {
      if (entry.isHostAttached?.()) return entry;
    } catch { /* ignore */ }
  }
  for (const entry of hub.workspaces.values()) {
    try {
      if (entry.cfgReader?.snapshot?.().enabled !== false) return entry;
    } catch { /* ignore */ }
  }
  return hub.workspaces.values().next().value || null;
}

async function closeHubUdpResponder(hub) {
  const sock = hub.udpSocket;
  hub.udpSocket = null;
  hub.udpPort = 0;
  if (!sock) return;
  await new Promise((resolveDone) => {
    try {
      sock.close(() => resolveDone());
    } catch {
      resolveDone();
    }
  });
}

async function openHubUdpResponder(hub, port) {
  await closeHubUdpResponder(hub);
  if (!Number.isInteger(port) || port <= 0) return;
  await new Promise((resolveDone) => {
    let sock;
    try {
      sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    } catch {
      resolveDone();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolveDone();
    };
    sock.on("error", () => {
      if (!settled) {
        try { sock.close(); } catch { /* ignore */ }
        done();
      }
    });
    sock.on("message", (msg, rinfo) => {
      if (!hub.listening || hub.port <= 0) return;
      if (!isPrivateOrLoopbackPeer(rinfo?.address)) return;
      const raw = msg.toString("utf8").trim();
      let isFindHub = raw === "DSH_EXOSKELETON_FIND_HUB";
      if (!isFindHub && raw.startsWith("{")) {
        try {
          const parsed = JSON.parse(raw);
          isFindHub = Boolean(parsed && typeof parsed === "object" && parsed.op === "discover_hub");
        } catch { /* ignore */ }
      }
      if (!isFindHub) return;
      const reply = Buffer.from(JSON.stringify({
        ok: true,
        service: "dsh-exoskeleton",
        role: "desktop-hub",
        contractVersion: 2,
        hostname: hostname(),
        lanPort: hub.port,
        urls: computeCandidateUrls(hub.port),
      }), "utf8");
      try {
        sock.send(reply, rinfo.port, rinfo.address);
      } catch { /* ignore */ }
    });
    try {
      sock.bind(port, "0.0.0.0", () => {
        hub.udpSocket = sock;
        hub.udpPort = port;
        sock.unref?.();
        done();
      });
    } catch {
      try { sock.close(); } catch { /* ignore */ }
      done();
    }
  });
}

function decodeDnsName(buf, startOffset) {
  const labels = [];
  let offset = startOffset;
  let endOffset = -1;
  let jumps = 0;
  while (offset < buf.length) {
    const len = buf[offset];
    if (len === 0) {
      if (endOffset === -1) endOffset = offset + 1;
      return { name: labels.length ? `${labels.join(".")}.` : ".", nextOffset: endOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) return null;
      if (endOffset === -1) endOffset = offset + 2;
      jumps += 1;
      if (jumps > 16) return null;
      const ptr = ((len & 0x3f) << 8) | buf[offset + 1];
      if (ptr >= buf.length) return null;
      offset = ptr;
      continue;
    }
    if ((len & 0xc0) !== 0) return null;
    offset += 1;
    if (offset + len > buf.length) return null;
    labels.push(buf.subarray(offset, offset + len).toString("utf8"));
    offset += len;
  }
  return null;
}

function encodeDnsName(fqdn) {
  const parts = String(fqdn || "").replace(/\.+$/, "").split(".").filter(Boolean);
  const chunks = [];
  for (const part of parts) {
    const b = Buffer.from(part, "utf8");
    if (b.length === 0 || b.length > 63) continue;
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function encodeDnsTxtRdata(entries) {
  const chunks = [];
  for (const entry of entries) {
    const b = Buffer.from(String(entry), "utf8");
    if (b.length > 255) continue;
    chunks.push(Buffer.from([b.length]), b);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : Buffer.from([0]);
}

function encodeDnsSrvRdata(port, targetFqdn) {
  const head = Buffer.alloc(6);
  head.writeUInt16BE(0, 0);
  head.writeUInt16BE(0, 2);
  head.writeUInt16BE(port, 4);
  return Buffer.concat([head, encodeDnsName(targetFqdn)]);
}

function encodeDnsARdata(ip) {
  const parts = String(ip).split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(parts);
}

function encodeDnsRr(name, type, rrClass, ttl, rdata) {
  const nameBuf = encodeDnsName(name);
  const meta = Buffer.alloc(10);
  meta.writeUInt16BE(type, 0);
  meta.writeUInt16BE(rrClass, 2);
  meta.writeUInt32BE(ttl, 4);
  meta.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, meta, rdata]);
}

function buildMdnsResponsePacket(msg, hubPort) {
  if (!Buffer.isBuffer(msg) || msg.length < 12) return null;
  const reqId = msg.readUInt16BE(0);
  const flags = msg.readUInt16BE(2);
  if ((flags & 0x8000) !== 0) return null;
  const qdcount = msg.readUInt16BE(4);
  if (qdcount === 0) return null;

  let offset = 12;
  const questions = [];
  for (let i = 0; i < qdcount; i += 1) {
    const decoded = decodeDnsName(msg, offset);
    if (!decoded) return null;
    offset = decoded.nextOffset;
    if (offset + 4 > msg.length) return null;
    const qtype = msg.readUInt16BE(offset);
    const qclass = msg.readUInt16BE(offset + 2);
    offset += 4;
    const baseClass = qclass & 0x7fff;
    if (baseClass !== 1 && baseClass !== 255) continue;
    questions.push({ qname: decoded.name.toLowerCase(), qtype, isQu: (qclass & 0x8000) !== 0 });
  }
  if (questions.length === 0) return null;

  const rawHost = String(hostname() || "dsh-exoskeleton")
    .replace(/\.local\.?$/i, "")
    .replace(/[^a-zA-Z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "") || "dsh-exoskeleton";
  const hostFqdn = `${rawHost.slice(0, 63)}.local.`;
  const instanceFqdn = `${rawHost.slice(0, 48)}.${MDNS_SERVICE_TYPE}`;
  const txtRdata = encodeDnsTxtRdata([
    "v=2",
    "service=dsh-exoskeleton",
    "path=/api/workbench-v2/remote",
    "mcp=/api/workbench-v2/remote/mcp",
    "skill=/api/workbench-v2/remote/skill.md",
  ]);
  const srvRdata = encodeDnsSrvRdata(hubPort, hostFqdn);
  const lanIps = listRankedLanIpv4().map((r) => r.ip);
  if (lanIps.length === 0) lanIps.push("127.0.0.1");

  const answerMap = new Map();
  const extraMap = new Map();
  const addRec = (targetMap, name, type, cacheFlush, ttl, rdata) => {
    if (!rdata) return;
    const key = `${name.toLowerCase()}|${type}|${rdata.toString("hex")}`;
    if (!targetMap.has(key)) targetMap.set(key, { name, type, cacheFlush, ttl, rdata });
  };
  const addARecs = (targetMap, cacheFlush) => {
    for (const ip of lanIps) {
      addRec(targetMap, hostFqdn, 1, cacheFlush, 120, encodeDnsARdata(ip));
    }
  };

  let matchedAny = false;
  let anyQu = false;
  for (const q of questions) {
    const { qname, qtype, isQu } = q;
    if (qname === MDNS_META_QUERY) {
      if (qtype === 12 || qtype === 255) {
        matchedAny = true;
        if (isQu) anyQu = true;
        addRec(answerMap, MDNS_META_QUERY, 12, false, 4500, encodeDnsName(MDNS_SERVICE_TYPE));
      }
    } else if (qname === MDNS_SERVICE_TYPE) {
      if (qtype === 12 || qtype === 255) {
        matchedAny = true;
        if (isQu) anyQu = true;
        addRec(answerMap, MDNS_SERVICE_TYPE, 12, false, 4500, encodeDnsName(instanceFqdn));
        addRec(extraMap, instanceFqdn, 33, true, 120, srvRdata);
        addRec(extraMap, instanceFqdn, 16, true, 4500, txtRdata);
        addARecs(extraMap, true);
      }
    } else if (qname === instanceFqdn.toLowerCase()) {
      if (qtype === 33 || qtype === 16 || qtype === 255) {
        matchedAny = true;
        if (isQu) anyQu = true;
        if (qtype === 33 || qtype === 255) {
          addRec(answerMap, instanceFqdn, 33, true, 120, srvRdata);
          addARecs(extraMap, true);
        }
        if (qtype === 16 || qtype === 255) {
          addRec(answerMap, instanceFqdn, 16, true, 4500, txtRdata);
        }
      }
    } else if (qname === hostFqdn.toLowerCase()) {
      if (qtype === 1 || qtype === 255) {
        matchedAny = true;
        if (isQu) anyQu = true;
        addARecs(answerMap, true);
      }
    }
  }
  if (!matchedAny || answerMap.size === 0) return null;

  for (const key of answerMap.keys()) extraMap.delete(key);
  return {
    reqId,
    anyQu,
    buildBytes(sendUnicast) {
      const header = Buffer.alloc(12);
      header.writeUInt16BE(sendUnicast ? reqId : 0, 0);
      header.writeUInt16BE(0x8400, 2);
      header.writeUInt16BE(0, 4);
      header.writeUInt16BE(answerMap.size, 6);
      header.writeUInt16BE(0, 8);
      header.writeUInt16BE(extraMap.size, 10);
      const chunks = [header];
      for (const rec of answerMap.values()) {
        const cls = !sendUnicast && rec.cacheFlush ? 0x8001 : 0x0001;
        chunks.push(encodeDnsRr(rec.name, rec.type, cls, rec.ttl, rec.rdata));
      }
      for (const rec of extraMap.values()) {
        const cls = !sendUnicast && rec.cacheFlush ? 0x8001 : 0x0001;
        chunks.push(encodeDnsRr(rec.name, rec.type, cls, rec.ttl, rec.rdata));
      }
      return Buffer.concat(chunks);
    },
  };
}

async function closeHubMdnsResponder(hub) {
  const sock = hub.mdnsSocket;
  hub.mdnsSocket = null;
  hub.mdnsPort = 0;
  if (!sock) return;
  await new Promise((resolveDone) => {
    try {
      sock.close(() => resolveDone());
    } catch {
      resolveDone();
    }
  });
}

async function openHubMdnsResponder(hub, mdnsPort = MDNS_PORT) {
  await closeHubMdnsResponder(hub);
  if (!Number.isInteger(mdnsPort) || mdnsPort <= 0) return;
  await new Promise((resolveDone) => {
    let sock;
    try {
      sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    } catch {
      resolveDone();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolveDone();
    };
    sock.on("error", () => {
      if (!settled) {
        try { sock.close(); } catch { /* ignore */ }
        done();
      }
    });
    sock.on("message", (msg, rinfo) => {
      if (!hub.listening || hub.port <= 0) return;
      if (!isPrivateOrLoopbackPeer(rinfo?.address)) return;
      const built = buildMdnsResponsePacket(msg, hub.port);
      if (!built) return;
      const sendUnicast = built.anyQu || rinfo.port !== MDNS_PORT;
      const packet = built.buildBytes(sendUnicast);
      try {
        if (sendUnicast) {
          sock.send(packet, rinfo.port, rinfo.address);
        } else {
          sock.send(packet, mdnsPort, MDNS_MULTICAST_ADDR);
        }
      } catch { /* ignore */ }
    });
    try {
      sock.bind(mdnsPort, "0.0.0.0", () => {
        hub.mdnsSocket = sock;
        hub.mdnsPort = mdnsPort;
        let joined = false;
        for (const nic of listRankedLanIpv4()) {
          try {
            sock.addMembership(MDNS_MULTICAST_ADDR, nic.ip);
            joined = true;
          } catch { /* ignore */ }
        }
        if (!joined) {
          try { sock.addMembership(MDNS_MULTICAST_ADDR); } catch { /* ignore */ }
        }
        try { sock.setMulticastTTL?.(255); } catch { /* ignore */ }
        try { sock.setMulticastLoopback?.(true); } catch { /* ignore */ }
        sock.unref?.();
        done();
      });
    } catch {
      try { sock.close(); } catch { /* ignore */ }
      done();
    }
  });
}

async function closeHubServer(hub) {
  await closeHubUdpResponder(hub);
  await closeHubMdnsResponder(hub);
  const srv = hub.server;
  hub.server = null;
  hub.listening = false;
  hub.port = 0;
  hub.fallbackFrom = undefined;
  if (!srv) return;
  await new Promise((resolveDone) => {
    try {
      srv.closeAllConnections?.();
      srv.close(() => resolveDone());
    } catch {
      resolveDone();
    }
  });
}

function createHubHttpServer(hub) {
  return http.createServer((req, res) => {
    const peer = req.socket?.remoteAddress ?? req.connection?.remoteAddress;
    if (!isPrivateOrLoopbackPeer(peer)) { sendJson(res, 403, { ok: false, error: "拒绝非局域网/热点私有网段访问。" }); return; }
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "authorization, content-type, x-workbench-remote, accept, mcp-session-id, mcp-protocol-version");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    if ((req.method || "GET").toUpperCase() === "OPTIONS") { res.statusCode = 204; res.end(); return; }

    const url = new URL(req.url || "/", `http://${req.headers.host || `127.0.0.1:${hub.port}`}`);
    const prefix = "/api/workbench-v2/remote";
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
      sendJson(res, 404, { ok: false, error: "无线伴侣网关仅开放 /api/workbench-v2/remote/* 路由。" });
      return;
    }
    const suffix = url.pathname.slice("/api/workbench-v2".length);
    if (suffix === "/remote/ping") {
      if (String(req?.method ?? "GET").toUpperCase() !== "GET") {
        res.setHeader?.("allow", "GET");
        sendJson(res, 405, { ok: false, error: "仅支持 GET" });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        service: "dsh-exoskeleton",
        contractVersion: 2,
        hostname: hostname(),
        lanPort: hub.port,
        lanListening: hub.listening,
        workspaceCount: hub.workspaces.size,
      });
      return;
    }
    const targetEntry = resolveHubWorkspace(hub, url);
    if (!targetEntry) {
      const explicitWs = url.searchParams.get("workspaceDir")?.trim();
      sendJson(res, explicitWs ? 404 : 503, {
        ok: false,
        error: explicitWs ? `未找到目标工作区：${explicitWs}` : "当前没有已启用的工作区。",
      });
      return;
    }
    Promise.resolve(targetEntry.handleHttpRequest(req, res, url)).catch((err) => {
      if (!res.writableEnded) sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    });
  });
}

function tryListenHubPort(hub, candidatePort) {
  return new Promise((resolveAttempt) => {
    const srv = createHubHttpServer(hub);
    const onError = (err) => {
      srv.off("listening", onListening);
      try { srv.close(); } catch { /* ignore */ }
      resolveAttempt({ ok: false, err });
    };
    const onListening = () => {
      srv.off("error", onError);
      const addr = srv.address();
      const actualPort = addr && typeof addr === "object" ? addr.port : candidatePort;
      resolveAttempt({ ok: true, srv, port: actualPort });
    };
    srv.once("error", onError);
    srv.once("listening", onListening);
    srv.listen(candidatePort, "0.0.0.0");
    srv.unref?.();
  });
}

async function applyHubServerState(hub, desiredPort, opts = {}) {
  const strictLanPort = opts.strictLanPort === true;
  const udpDiscoverPort = Number.isInteger(opts.udpDiscoverPort) && opts.udpDiscoverPort > 0
    ? opts.udpDiscoverPort
    : DISCOVER_UDP_PORT;
  const disableUdpResponder = opts.disableUdpResponder === true;
  const mdnsPort = Number.isInteger(opts.mdnsPort) && opts.mdnsPort > 0 ? opts.mdnsPort : MDNS_PORT;
  const disableMdnsResponder = opts.disableMdnsResponder === true;

  if (hub.workspaces.size === 0) {
    hub.requestedPort = desiredPort;
    hub.error = undefined;
    await closeHubServer(hub);
    return;
  }
  const alreadyMatches = desiredPort === 0
    || hub.port === desiredPort
    || (hub.requestedPort === desiredPort && !strictLanPort);
  if (hub.server && hub.listening && alreadyMatches) {
    hub.error = undefined;
    if (!disableUdpResponder && (!hub.udpSocket || hub.udpPort !== udpDiscoverPort)) {
      await openHubUdpResponder(hub, udpDiscoverPort);
    }
    if (!disableMdnsResponder && (!hub.mdnsSocket || hub.mdnsPort !== mdnsPort)) {
      await openHubMdnsResponder(hub, mdnsPort);
    }
    return;
  }
  await closeHubServer(hub);

  hub.requestedPort = desiredPort;
  hub.strictLanPort = strictLanPort;
  const candidates = desiredPort > 0 && !strictLanPort
    ? [...new Set([desiredPort, ...FALLBACK_LAN_PORTS])]
    : [desiredPort];

  const listenPromise = (async () => {
    for (let i = 0; i < candidates.length; i += 1) {
      const candidatePort = candidates[i];
      const attempt = await tryListenHubPort(hub, candidatePort);
      if (attempt.ok) {
        hub.server = attempt.srv;
        hub.port = attempt.port;
        hub.listening = true;
        hub.error = undefined;
        hub.fallbackFrom = desiredPort > 0 && attempt.port !== desiredPort ? desiredPort : undefined;
        if (!disableUdpResponder) {
          await openHubUdpResponder(hub, udpDiscoverPort);
        }
        if (!disableMdnsResponder) {
          await openHubMdnsResponder(hub, mdnsPort);
        }
        return;
      }
      const isAddrInUse = attempt.err?.code === "EADDRINUSE";
      if (isAddrInUse && i < candidates.length - 1) {
        continue;
      }
      hub.listening = false;
      hub.server = null;
      hub.port = 0;
      hub.fallbackFrom = undefined;
      hub.error = isAddrInUse ? `端口 ${desiredPort} 已被占用` : (attempt.err?.message || "启动失败");
      return;
    }
  })().finally(() => {
    if (hub.starting === listenPromise) hub.starting = null;
  });
  hub.starting = listenPromise;
  await listenPromise;
}

function escapeHtmlText(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeIp(raw) {
  return String(raw ?? "").trim().replace(/%\S+$/, "").replace(/^::ffff:/i, "").toLowerCase();
}

function isLoopbackAddr(raw) {
  const addr = normalizeIp(raw);
  return addr === "127.0.0.1" || addr === "::1";
}

function isPrivateOrLoopbackPeer(raw) {
  const addr = normalizeIp(raw);
  if (!addr) return false;
  if (addr === "::1" || addr.startsWith("fe80:") || addr.startsWith("fc") || addr.startsWith("fd")) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (!m) return false;
  const nums = m.slice(1).map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 127 || a === 10 || (a === 192 && b === 168)) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return a === 169 && b === 254;
}

function normalizeCompanionHost(raw, defaultPort = DEFAULT_COMPANION_PORT) {
  let text = String(raw ?? "").trim();
  if (!text) return "";
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    text = `http://${text}`;
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, "").trim().toLowerCase();
  if (!bareHost) return "";
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "";
  const isIpv4 = /^\d+\.\d+\.\d+\.\d+$/.test(bareHost);
  const isIpv6 = bareHost.includes(":");
  if (isIpv4 || isIpv6) {
    if (!isPrivateOrLoopbackPeer(bareHost)) return "";
  } else if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(bareHost)) {
    return "";
  }
  return isIpv6 ? `[${bareHost}]:${port}` : `${bareHost}:${port}`;
}

function headerValue(req, name) {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = headers[key];
    const val = Array.isArray(raw) ? raw[0] : raw;
    return typeof val === "string" ? val.trim() : "";
  }
  return "";
}

function hasProxyHop(req) {
  return ["x-forwarded-for", "x-real-ip", "forwarded"].some((h) => headerValue(req, h) !== "");
}

function checkSameHostOrigin(req) {
  const origin = headerValue(req, "origin");
  if (!origin) return true;
  if (origin === "null") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = headerValue(req, "host");
    return Boolean(host) && parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(JSON.stringify(body ?? null));
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  let text = "";
  if (req.body !== undefined) {
    text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`请求体超过上限（${maxBytes} bytes）`);
  } else if (typeof req?.[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(typeof chunk === "string" ? chunk : chunk);
      total += buf.length;
      if (total > maxBytes) throw new Error(`请求体超过上限（${maxBytes} bytes）`);
      chunks.push(buf);
    }
    text = Buffer.concat(chunks).toString("utf8");
  }
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("请求体必须是 JSON 对象");
  return parsed;
}

function ipv4ToUint32(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || "").trim());
  if (!m) return null;
  const nums = m.slice(1).map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return (((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0);
}

function uint32ToIpv4(n) {
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

function computeBroadcastIpv4(ip, netmask) {
  const ipInt = ipv4ToUint32(ip);
  const maskInt = ipv4ToUint32(netmask);
  if (ipInt === null || maskInt === null) return "";
  if (maskInt === 0xffffffff || maskInt === 0xfffffffe) return "";
  return uint32ToIpv4((ipInt | (~maskInt >>> 0)) >>> 0);
}

function listRankedLanIpv4() {
  const ranked = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (!Array.isArray(list)) continue;
    const lower = name.toLowerCase();
    const isVirtual = VIRTUAL_NIC_RE.test(lower);
    const isWifi = /wi-?fi|wlan|wireless|无线/.test(lower);
    const isEth = /ethernet|以太网|en0|eth0/.test(lower);
    for (const item of list) {
      if (!item || item.family !== "IPv4" || item.internal) continue;
      if (item.address.startsWith("169.254.") || item.address.startsWith("198.18.")) continue;
      let score = 50;
      if (isVirtual) score -= 40;
      if (isWifi) score += 40;
      else if (isEth) score += 25;
      if (item.address.startsWith("192.168.")) score += 10;
      ranked.push({ score, ip: item.address, netmask: item.netmask || "", isVirtual });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip));
  return ranked;
}

function computeCandidateUrls(port) {
  if (!port || port <= 0) return [];
  const seen = new Set();
  const urls = [];
  for (const r of listRankedLanIpv4()) {
    if (seen.has(r.ip)) continue;
    seen.add(r.ip);
    urls.push(`http://${r.ip}:${port}/api/workbench-v2/remote`);
  }
  return urls;
}

function resolvePortOption(cfgVal, diskVal, envRaw, fallback) {
  if (Number.isInteger(cfgVal) && cfgVal >= 1 && cfgVal <= 65535) return cfgVal;
  if (Number.isInteger(diskVal) && diskVal >= 1 && diskVal <= 65535) return diskVal;
  const trimmed = typeof envRaw === "string" ? envRaw.trim() : "";
  if (trimmed) {
    const envNum = Number(trimmed);
    if (Number.isInteger(envNum) && envNum >= 1 && envNum <= 65535) return envNum;
  }
  return fallback;
}

function findAdbBinary() {
  const exe = process.platform === "win32" ? "adb.exe" : "adb";
  const home = homedir();
  const envCandidates = [
    typeof process.env.DSH_ADB_PATH === "string" ? process.env.DSH_ADB_PATH.trim() : "",
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, "platform-tools", exe) : "",
    process.env.ANDROID_SDK_ROOT ? join(process.env.ANDROID_SDK_ROOT, "platform-tools", exe) : "",
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", exe) : "",
    home ? join(home, "Library", "Android", "sdk", "platform-tools", exe) : "",
    home ? join(home, "Android", "Sdk", "platform-tools", exe) : "",
  ].filter(Boolean);
  for (const candidate of envCandidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return exe;
}

function runAdbCommand(adbBin, args, timeoutMs = 1500) {
  return new Promise((resolveDone) => {
    try {
      execFile(adbBin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        resolveDone({ ok: !err, stdout: String(stdout || "") });
      });
    } catch {
      resolveDone({ ok: false, stdout: "" });
    }
  });
}

function createConfigReader(homeDir, envConfig) {
  const filePath = join(homeDir, "remote-commander.json");
  let cachedMtime = -1;
  let cached = {};
  const readDisk = () => {
    if (!existsSync(filePath)) return {};
    try {
      const mtime = statSync(filePath).mtimeMs;
      if (mtime !== cachedMtime) {
        cachedMtime = mtime;
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        cached = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      }
    } catch { /* keep cached */ }
    return cached;
  };
  return {
    snapshot() {
      const disk = readDisk();
      const envPort = Number(process.env.DSH_WORKBENCH_LAN_PORT);
      const lanPort = typeof envConfig?.lanPort === "number"
        ? envConfig.lanPort
        : typeof disk.lanPort === "number"
          ? disk.lanPort
          : Number.isInteger(envPort) && envPort >= 0
            ? envPort
            : 8952;
      const companionPort = resolvePortOption(
        envConfig?.companionPort,
        disk.companionPort,
        process.env.DSH_WORKBENCH_COMPANION_PORT,
        DEFAULT_COMPANION_PORT,
      );
      const discoverUdpPort = resolvePortOption(
        envConfig?.discoverUdpPort,
        disk.discoverUdpPort,
        process.env.DSH_WORKBENCH_UDP_PORT,
        DISCOVER_UDP_PORT,
      );
      const strictLanPort = envConfig?.strictLanPort === true || disk.strictLanPort === true;
      const enabled = typeof envConfig?.enabled === "boolean" ? envConfig.enabled : disk.enabled === true;
      const token = typeof disk.token === "string" ? disk.token.trim() : "";
      const rawHost = typeof envConfig?.companionHost === "string" && envConfig.companionHost.trim()
        ? envConfig.companionHost
        : typeof disk.companionHost === "string"
          ? disk.companionHost
          : "";
      const companionHost = normalizeCompanionHost(rawHost, companionPort);
      return { enabled, token, lanPort, companionPort, discoverUdpPort, strictLanPort, companionHost };
    },
    savePatch(patch) {
      if (!patch || typeof patch !== "object") return;
      const tmpPath = join(homeDir, `remote-commander.json.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        cachedMtime = -1;
        const disk = readDisk();
        const next = { ...disk, ...patch };
        writeFileSync(tmpPath, JSON.stringify(next, null, 2), "utf8");
        renameSync(tmpPath, filePath);
        cachedMtime = -1;
        cached = next;
      } catch {
        try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      }
    },
    verifyToken(candidate) {
      const expected = this.snapshot().token;
      const clean = String(candidate ?? "").trim();
      if (!clean || !expected) return false;
      const a = Buffer.from(clean, "utf8");
      const b = Buffer.from(expected, "utf8");
      return a.length === b.length && timingSafeEqual(a, b);
    },
  };
}

/** Direct HTTP JSON client over Node `http.request` (bypasses HTTP_PROXY/HTTPS_PROXY). */
async function requestCompanionJson(phoneHost, method, path, { token = "", body, timeoutMs = 3000 } = {}) {
  const normalized = normalizeCompanionHost(phoneHost);
  if (!normalized) throw new Error(`无效的手机伴侣地址：${phoneHost}`);
  const parsedUrl = new URL(`http://${normalized}`);
  const hostnameOnly = parsedUrl.hostname.replace(/^\[|\]$/g, "");
  const port = Number(parsedUrl.port) || DEFAULT_COMPANION_PORT;
  const payload = body !== undefined ? JSON.stringify(body) : "";

  return new Promise((resolve, reject) => {
    let settled = false;
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(payload, "utf8"));

    const req = http.request(
      {
        hostname: hostnameOnly,
        port,
        method: String(method || "GET").toUpperCase(),
        path: path.startsWith("/") ? path : `/${path}`,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          let out = {};
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              out = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { data: parsed };
            } catch {
              out = { ok: false, raw };
            }
          }
          const status = res.statusCode ?? 0;
          if (status >= 400 && out.ok === undefined) out.ok = false;
          Object.defineProperty(out, HTTP_STATUS_SYM, { value: status, enumerable: false });
          resolve(out);
        });
      },
    );

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const timer = setTimeout(() => {
      const err = new Error(`请求手机伴侣超时（>${timeoutMs}ms）`);
      err.code = "ETIMEDOUT";
      req.destroy(err);
      fail(err);
    }, Math.max(50, timeoutMs));
    timer.unref?.();

    req.on("error", fail);
    if (body !== undefined) req.write(payload);
    req.end();
  });
}

function isTransportFailure(err) {
  const code = String(err?.code ?? "");
  return ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "EPIPE"].includes(code)
    || /超时|timeout|socket hang up/i.test(String(err?.message ?? ""));
}

function cleanManifestStr(val) {
  return typeof val === "string" ? val.trim() : "";
}

function sanitizeManifestItems(arr, limit, kind) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (out.length >= limit) break;
    if (typeof item === "string") {
      const s = item.trim();
      if (s) out.push(s);
    } else if (kind !== "ops" && item && typeof item === "object" && !Array.isArray(item)) {
      const clean = {};
      for (const k of ["id", "name", "title", "description", "packageName", "appName", "label"]) {
        const v = cleanManifestStr(item[k]);
        if (v) clean[k] = v;
      }
      if (Object.keys(clean).length > 0) out.push(clean);
    } else if (kind === "ops" && item && typeof item === "object") {
      const opName = cleanManifestStr(item.op || item.name);
      if (opName) out.push(opName);
    }
  }
  return out;
}

function hasTopLevelManifestKeys(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  return Boolean(
    cleanManifestStr(raw.mcpPath)
    || cleanManifestStr(raw.skillPath)
    || cleanManifestStr(raw.summary)
    || Array.isArray(raw.savedRecipes)
    || Array.isArray(raw.recentApps)
    || Array.isArray(raw.ops),
  );
}

function normalizeCompanionManifest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const name = cleanManifestStr(raw.name) || cleanManifestStr(raw.deviceName);
  const cvRaw = Number(raw.contractVersion);
  const contractVersion = Number.isInteger(cvRaw) && cvRaw > 0 ? cvRaw : undefined;
  const portRaw = Number(raw.port);
  const port = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : undefined;
  const mcpPath = cleanManifestStr(raw.mcpPath);
  const skillPath = cleanManifestStr(raw.skillPath);
  const summary = cleanManifestStr(raw.summary);
  const savedRecipes = sanitizeManifestItems(raw.savedRecipes, 32, "recipes");
  const recentApps = sanitizeManifestItems(raw.recentApps, 32, "apps");
  const ops = sanitizeManifestItems(raw.ops, 48, "ops");
  const hasAny = Boolean(
    name || mcpPath || skillPath || summary || savedRecipes.length > 0 || recentApps.length > 0 || ops.length > 0,
  );
  if (!hasAny) return null;
  const fetchedAt = cleanManifestStr(raw.fetchedAt) || new Date().toISOString();
  return {
    ...(name ? { name } : {}),
    ...(contractVersion !== undefined ? { contractVersion } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(mcpPath ? { mcpPath } : {}),
    ...(skillPath ? { skillPath } : {}),
    ...(summary ? { summary } : {}),
    savedRecipes,
    recentApps,
    ops,
    fetchedAt,
  };
}

async function fetchCompanionManifest(normalizedHost, token = "", timeoutMs = 1100) {
  if (!normalizedHost) return null;
  try {
    const res = await requestCompanionJson(normalizedHost, "GET", "/companion/manifest", { token, timeoutMs });
    const status = res?.[HTTP_STATUS_SYM] || 0;
    if (status >= 400 || res?.ok === false) return null;
    if (res?.manifest && typeof res.manifest === "object") {
      return normalizeCompanionManifest(res.manifest);
    }
    return normalizeCompanionManifest(res);
  } catch {
    return null;
  }
}

function buildMockRes() {
  const state = { statusCode: 200, headers: {}, chunks: [] };
  const res = {
    get statusCode() { return state.statusCode; },
    set statusCode(code) { state.statusCode = Number(code) || 200; },
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = String(v); },
    getHeader(k) { return state.headers[String(k).toLowerCase()]; },
    write(chunk) {
      if (chunk !== undefined) state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.write(chunk);
      this.writableEnded = true;
    },
    writableEnded: false,
  };
  const readResult = () => {
    const text = Buffer.concat(state.chunks).toString("utf8").trim();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    return { status: state.statusCode, text, json };
  };
  return { res, readResult };
}

function matchChassisRoute(routes, suffix) {
  let matched = routes.find((r) => r.kind !== "prefix" && r.suffix === suffix);
  if (!matched) {
    matched = routes.find((r) => r.kind === "prefix" && (suffix === r.suffix || suffix.startsWith(`${r.suffix}/`)));
  }
  return matched;
}

export default {
  id: "mobile-companion",
  name: "无线移动伴侣生态桥",
  summary: "热插拔无线移动伴侣生态：动态注册 worker.errand、开放式 wb_mobile 工具、无线移动伴侣客户端 :8953 零防火墙直连、UDP :8954 / mDNS 自动发现与 :8952 局域网网关。",
  async mount(chassis, env) {
    const config = env?.config ?? {};
    const cfgReader = createConfigReader(env.homeDir, config);
    const disableLan = config.disableLanServer === true;
    const disableLanDiscovery = config.disableLanDiscovery === true;
    const disableOutboundLoop = config.disableOutboundLoop === true;
    const disableUdpResponder = config.disableUdpResponder === true;
    const disableMdnsResponder = config.disableMdnsResponder === true || (Boolean(process.env.VITEST) && config.enableMdnsInTest !== true);
    const mdnsPort = Number.isInteger(config.mdnsPort) && config.mdnsPort > 0 ? config.mdnsPort : MDNS_PORT;
    const getCompanionPort = () => cfgReader.snapshot().companionPort;
    const getDiscoverUdpPort = () => cfgReader.snapshot().discoverUdpPort;

    const errandModel = resolveRoleModelFromConfig(env, "worker.errand") || { ...DEFAULT_ERRAND_MODEL };
    chassis.registerRole({
      id: "worker.errand",
      category: "worker",
      name: "外勤轻骑",
      icon: "🏃",
      color: "#0ea5e9",
      skipQa: true,
      promptInjection: "你是轻量外勤代理，可通过 wb_mobile 操纵手机副屏执行外勤检索与比价，完成后直接输出 <1.2KB 的结构化结论（免 QA 审核）。",
      tools: {
        allow: ["wb_mobile", "wb_submit", "wb_sync", "wb_vault"],
        deny: ["ask_user_question", "ask_user", "ask_question", "user_questions", "wb_review", "wb_ticket", "wb_plan", "wb_role"],
      },
      knowledgeMounts: ["workbench:capabilities", "workbench:lessons"],
      runtime: { preset: "standard", isolation: "none", model: errandModel },
      workflowSteps: ["读取需求并调用 wb_mobile 操控手机副屏", "提纯结构化结论直接返回（遇登录/验证码立即调 bg_handoff_human）"],
      rules: ["遇阻塞通过 wb_sync 上报主控，遇登录/验证码立即调 wb_mobile(op='bg_handoff_human') 暂停并上报。"],
      qaHint: "外勤轻骑凭结构化结论免 QA 直结。",
    });

    chassis.registerRole({
      id: "companion.brain",
      category: "chat",
      name: "随身主脑",
      icon: "📱",
      color: "#a855f7",
      skipQa: true,
      promptInjection:
        "你是 📱 ShellMind 随身主脑，直接负责手机端推理、汇总与日常问答。对于任何手机 App 搜索、比价、订票或多步 UI 操作，严禁在主会话遍历 UI 树，请单次调用 wb_mobile({ op: \"delegate_errand\", goal, app }) 委派给外勤轻骑（worker.errand）执行并汇总返回的紧凑摘要；若收到 skipMobileTools 或 resumeAfterHandoff 标记则直接推理回答。",
      tools: {
        allow: ["wb_mobile", "wb_vault"],
        deny: ["wb_plan", "wb_ticket", "wb_submit", "wb_review", "wb_role", "wb_reload"],
      },
      runtime: { preset: "standard", isolation: "none" },
      rules: [
        "手机 App 搜索/比价/操作统一调 wb_mobile({ op: 'delegate_errand', goal, app }) 委派外勤轻骑执行。",
        "收到 skipMobileTools 或 resumeAfterHandoff 标记时不再调用手机工具。",
      ],
      qaHint: "随身主脑为日常对话角色，免 QA 审核。",
    });

    let device = { online: false, guardState: "normal" };
    let lastPollMs = 0;
    let last8952PollMs = 0;
    const queue = [];
    const inflight = new Map();
    let pollWaiter = null;
    let disposed = false;

    // Outbound :8953 companion state
    let activePhoneHost = "";
    let outboundPaired = false;
    let virtualDisplayReady = false;
    let relayedCount = 0;
    let lastOutboundError = "";
    let consecutiveTransportFailures = 0;
    let lastAutoHealAtMs = 0;
    const processedReqIds = new Set();
    let outboundTimer = null;
    let outboundTickRunning = false;
    const activeAbortControllers = new Set();
    let backgroundAppActive = false;
    let currentAppName = "";
    let handoffTriggeredInErrand = false;
    let lastHandoffInfo = null;

    const getSessionRuntime = () => {
      const runtimes = chassis.getRuntimes?.() ?? [];
      return (
        runtimes.find((r) => r && r.id === "dsh.session" && typeof r.spawn === "function") ||
        (config.sessionRuntime && typeof config.sessionRuntime.spawn === "function" ? config.sessionRuntime : null) ||
        runtimes.find((r) => r && typeof r.spawn === "function" && typeof r.send === "function") ||
        null
      );
    };

    const pushProgressToPhone = async (payload) => {
      if (disposed || chassis.signal.aborted) return;
      const snap = cfgReader.snapshot();
      const targetHost = activePhoneHost || snap.companionHost;
      if (!targetHost || !snap.token) return;
      try {
        await requestCompanionJson(targetHost, "POST", "/companion/progress", {
          token: snap.token,
          body: payload,
          timeoutMs: 2500,
        });
      } catch { /* best-effort progress push */ }
    };

    const emitMobileOpProgress = ({ op, stepText, appName, nextBackgroundActive, callCtx }) => {
      if (typeof appName === "string" && appName.trim()) currentAppName = appName.trim();
      if (typeof nextBackgroundActive === "boolean") backgroundAppActive = nextBackgroundActive;
      const turn = getActiveTurnFromRegistry(callCtx?.sessionId);
      const progressPayload = {
        requestId: turn?.requestId || "",
        mobileSessionId: turn?.mobileSessionId || "default",
        stepText,
        backgroundAppActive,
        appName: currentAppName,
        op,
        at: new Date().toISOString(),
      };
      try { chassis.emit("remote.progress", progressPayload); } catch { /* ignore */ }
      void pushProgressToPhone({
        requestId: progressPayload.requestId,
        mobileSessionId: progressPayload.mobileSessionId,
        stepText: progressPayload.stepText,
        backgroundAppActive: progressPayload.backgroundAppActive,
        appName: progressPayload.appName,
      });
    };

    const getPresence = () => {
      const fresh = lastPollMs > 0 && Date.now() - lastPollMs < PRESENCE_TTL_MS;
      return {
        ...device,
        online: fresh,
        ...(device.capabilities ? { capabilities: [...device.capabilities] } : {}),
        ...(device.manifest ? {
          manifest: {
            ...device.manifest,
            ...(Array.isArray(device.manifest.savedRecipes) ? { savedRecipes: [...device.manifest.savedRecipes] } : {}),
            ...(Array.isArray(device.manifest.recentApps) ? { recentApps: [...device.manifest.recentApps] } : {}),
            ...(Array.isArray(device.manifest.ops) ? { ops: [...device.manifest.ops] } : {}),
          },
        } : {}),
      };
    };

    const getOutboundState = () => ({
      active: Boolean(activePhoneHost),
      ...(activePhoneHost ? { companionUrl: `http://${activePhoneHost}` } : {}),
      paired: outboundPaired,
      virtualDisplayReady,
      relayedCount,
      ...(lastOutboundError ? { error: lastOutboundError } : {}),
    });

    const emitProgress = (summary, data = {}) => {
      try { chassis.timeline.append({ kind: "system", topic: "mobile", actor: "mobile-companion", summary, data }); } catch { /* ignore */ }
      try { chassis.emit("mobile.updated", { ...getPresence(), outbound: getOutboundState(), ...data, at: new Date().toISOString() }); } catch { /* ignore */ }
    };

    const checkAuth = (req) => {
      const auth = headerValue(req, "authorization");
      if (/^Bearer\s+/i.test(auth)) {
        const token = auth.replace(/^Bearer\s+/i, "").trim();
        if (cfgReader.verifyToken(token)) return { ok: true, status: 200, message: "ok" };
        return { ok: false, status: 401, message: "访问密钥不对，请在电脑端「手机遥控」里复制最新的密钥。" };
      }
      const peer = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "";
      if (!isLoopbackAddr(peer) || hasProxyHop(req)) {
        return { ok: false, status: 401, message: "需要访问密钥：请在请求头带上 Authorization: Bearer <token>。" };
      }
      if (!checkSameHostOrigin(req)) return { ok: false, status: 403, message: "请求来源不匹配。" };
      return { ok: true, status: 200, message: "ok" };
    };

    const hub = getOrCreateHub();
    const wsKey = normalizeWorkspaceKey(env.workspaceDir);

    const isHostAttached = () => {
      if (typeof config.isHostAttached === "function") {
        try { if (config.isHostAttached()) return true; } catch { /* ignore */ }
      }
      try {
        const raw = JSON.parse(readFileSync(join(env.workspaceDir, ".workbench", "sessions.json"), "utf8").replace(/^\uFEFF/, ""));
        if (raw && (raw.hostAttached === true || (typeof raw.hostSessionId === "string" && raw.hostSessionId.trim()))) return true;
      } catch { /* ignore */ }
      return config.primary === true || config.isPrimary === true;
    };

    const handleHttpRequest = async (req, res, url) => {
      const prefix = "/api/workbench-v2/remote";
      if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
        sendJson(res, 404, { ok: false, error: "无线伴侣网关仅开放 /api/workbench-v2/remote/* 路由。" });
        return;
      }
      const suffix = url.pathname.slice("/api/workbench-v2".length);
      const routes = chassis.getRoutes?.() ?? [];
      const matched = matchChassisRoute(routes, suffix);
      if (!matched) { sendJson(res, 404, { ok: false, error: `未知远程路由：${suffix}` }); return; }
      await matched.handler({ req, res, url });
    };

    const hubEntry = {
      wsKey,
      workspaceDir: env.workspaceDir,
      chassis,
      cfgReader,
      handleHttpRequest,
      isHostAttached,
      getPresence,
      last8952PollAt: 0,
    };

    const isEntryActiveInHub = () => !disposed && !disableLan && cfgReader.snapshot().enabled && hub.workspaces.get(wsKey) === hubEntry;
    const activeLanPort = () => (isEntryActiveInHub() && hub.listening && hub.port > 0 ? hub.port : 0);

    const buildHubOpts = (snap) => ({
      strictLanPort: snap.strictLanPort,
      udpDiscoverPort: snap.discoverUdpPort,
      disableUdpResponder,
      mdnsPort,
      disableMdnsResponder,
    });

    const unregisterFromHub = () => {
      hub.chain = hub.chain.then(async () => {
        if (hub.workspaces.get(wsKey) === hubEntry) {
          hub.workspaces.delete(wsKey);
        }
        if (hub.workspaces.size === 0) {
          const snap = cfgReader.snapshot();
          await applyHubServerState(hub, snap.lanPort, buildHubOpts(snap));
        }
      }).catch(() => {});
      return hub.chain;
    };

    const syncLan = () => {
      hub.chain = hub.chain.then(async () => {
        const snap = cfgReader.snapshot();
        if (disposed || disableLan || !snap.enabled) {
          if (hub.workspaces.get(wsKey) === hubEntry) hub.workspaces.delete(wsKey);
          if (hub.workspaces.size === 0) await applyHubServerState(hub, snap.lanPort, buildHubOpts(snap));
          return;
        }
        hub.workspaces.set(wsKey, hubEntry);
        await applyHubServerState(hub, snap.lanPort, buildHubOpts(snap));
      }).catch(() => {});
      return hub.chain;
    };

    const probeCompanionHost = async (rawHost, timeoutMs = 1200) => {
      const host = normalizeCompanionHost(rawHost, getCompanionPort());
      if (!host) return null;
      try {
        const res = await requestCompanionJson(host, "GET", "/companion/ping", { timeoutMs });
        if (res?.ok === true && (
          res.service === "mobile-companion"
          || Number(res.contractVersion) >= 2
          || (typeof res.service === "string" && res.service.endsWith("-mobile"))
        )) {
          return { host, ping: res };
        }
      } catch { /* unreachable */ }
      return null;
    };

    const probeLoopbackCompanions = async (timeoutMs = 350) => {
      const companionPort = getCompanionPort();
      const loopbackHosts = [...new Set([`127.0.0.1:${companionPort}`, "127.0.0.1:18953"])];
      for (const host of loopbackHosts) {
        const hit = await probeCompanionHost(host, timeoutMs);
        if (hit) return hit;
      }
      return null;
    };

    const trySetupAdbTunnel = async () => {
      const skipAdb = disableLanDiscovery
        || config.disableAdb === true
        || (Boolean(process.env.VITEST) && config.enableAdbInTest !== true);
      if (skipAdb || disposed || chassis.signal.aborted) return false;
      const adbBin = findAdbBinary();
      const devRes = await runAdbCommand(adbBin, ["devices"], 1500);
      if (!devRes.ok || !/^\S+\s+device(?:\s|$)/m.test(devRes.stdout)) return false;
      const companionPort = getCompanionPort();
      if (hub.listening && hub.port > 0) {
        await runAdbCommand(adbBin, ["reverse", `tcp:${hub.port}`, `tcp:${hub.port}`], 1500);
      }
      await runAdbCommand(adbBin, ["forward", "tcp:18953", `tcp:${companionPort}`], 1500);
      return true;
    };

    const discoverViaUdp = async (timeoutMs = 800) => {
      if (disposed || chassis.signal.aborted) return null;
      const companionPort = getCompanionPort();
      const discoverPort = getDiscoverUdpPort();
      const targets = new Set(["255.255.255.255"]);
      for (const r of listRankedLanIpv4()) {
        if (r.isVirtual) continue;
        const bcast = computeBroadcastIpv4(r.ip, r.netmask);
        if (bcast) targets.add(bcast);
      }

      return new Promise((resolve) => {
        let finished = false;
        let sock = null;
        let timer = null;
        let pendingProbes = 0;

        const finish = (hit) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          chassis.signal.removeEventListener("abort", onAbort);
          try { sock?.close(); } catch { /* ignore */ }
          resolve(hit);
        };
        const onAbort = () => finish(null);
        chassis.signal.addEventListener("abort", onAbort, { once: true });

        try {
          sock = dgram.createSocket("udp4");
        } catch {
          finish(null);
          return;
        }

        sock.on("error", () => finish(null));
        sock.on("message", (msg, rinfo) => {
          if (finished) return;
          let parsed = null;
          try { parsed = JSON.parse(msg.toString("utf8")); } catch { parsed = null; }
          const ip = parsed && typeof parsed.ip === "string" && parsed.ip.trim() ? parsed.ip.trim() : rinfo.address;
          const port = parsed && Number(parsed.port) > 0 ? Number(parsed.port) : companionPort;
          const candidate = normalizeCompanionHost(`${ip}:${port}`, companionPort);
          if (!candidate) return;
          pendingProbes += 1;
          void probeCompanionHost(candidate, 1200).then((hit) => {
            pendingProbes -= 1;
            if (hit) finish(hit);
            else if (pendingProbes <= 0 && !timer) finish(null);
          });
        });

        sock.bind(0, () => {
          if (finished) return;
          try { sock.setBroadcast(true); } catch { /* ignore */ }
          const packet = Buffer.from("DSH_EXOSKELETON_DISCOVER", "utf8");
          for (const addr of targets) {
            try { sock.send(packet, discoverPort, addr); } catch { /* ignore */ }
          }
          sock.unref?.();
        });

        timer = setTimeout(() => {
          timer = null;
          if (pendingProbes <= 0) finish(null);
          else {
            const grace = setTimeout(() => finish(null), 500);
            grace.unref?.();
          }
        }, timeoutMs);
        timer.unref?.();
      });
    };

    const discoverViaSubnetScan = async () => {
      if (disposed || chassis.signal.aborted) return null;
      const companionPort = getCompanionPort();
      const localNics = listRankedLanIpv4().filter((r) => !r.isVirtual);
      if (localNics.length === 0) return null;
      const seenPrefixes = new Set();
      const targets = [];
      for (const nic of localNics) {
        const parts = nic.ip.split(".");
        if (parts.length !== 4) continue;
        const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
        if (seenPrefixes.has(prefix)) continue;
        seenPrefixes.add(prefix);
        for (let i = 1; i <= 254; i += 1) {
          const candidateIp = `${prefix}.${i}`;
          if (candidateIp !== nic.ip) targets.push(`${candidateIp}:${companionPort}`);
        }
        if (seenPrefixes.size >= 2) break;
      }
      if (targets.length === 0) return null;

      const controller = new AbortController();
      activeAbortControllers.add(controller);
      const onChassisAbort = () => controller.abort();
      chassis.signal.addEventListener("abort", onChassisAbort, { once: true });

      let cursor = 0;
      let winner = null;
      const worker = async () => {
        while (!winner && !disposed && !controller.signal.aborted) {
          const idx = cursor;
          cursor += 1;
          if (idx >= targets.length) break;
          const hit = await probeCompanionHost(targets[idx], 650);
          if (hit && !winner) {
            winner = hit;
            controller.abort();
            break;
          }
        }
      };

      try {
        const poolSize = Math.min(32, targets.length);
        await Promise.all(Array.from({ length: poolSize }, () => worker()));
      } finally {
        chassis.signal.removeEventListener("abort", onChassisAbort);
        activeAbortControllers.delete(controller);
      }
      return winner;
    };

    const discoverCompanion = async ({ quickOnly = false } = {}) => {
      const snap = cfgReader.snapshot();
      const candidates = [];
      const seen = new Set();
      const addCandidate = (h) => {
        if (h && !seen.has(h)) { seen.add(h); candidates.push(h); }
      };

      // Stage 1: Known Host Fast Ping
      for (const known of [activePhoneHost, snap.companionHost]) {
        if (!known) continue;
        addCandidate(known);
        const hit = await probeCompanionHost(known, 1200);
        if (hit) return { found: hit.host, ping: hit.ping, stage: "known", candidates };
      }

      if (disableLanDiscovery) {
        return { found: null, candidates };
      }

      // Stage 2: Loopback / Existing ADB Tunnel Probe
      const loopbackHit = await probeLoopbackCompanions(350);
      if (loopbackHit) {
        addCandidate(loopbackHit.host);
        return { found: loopbackHit.host, ping: loopbackHit.ping, stage: "loopback", candidates };
      }

      // Stage 3: UDP Broadcast Discovery
      const udpHit = await discoverViaUdp(800);
      if (udpHit) {
        addCandidate(udpHit.host);
        return { found: udpHit.host, ping: udpHit.ping, stage: "udp", candidates };
      }

      // Stage 4: Auto-configure ADB USB Tunnel if online Android device present
      if (await trySetupAdbTunnel()) {
        const adbHit = await probeCompanionHost("127.0.0.1:18953", 350);
        if (adbHit) {
          addCandidate(adbHit.host);
          return { found: adbHit.host, ping: adbHit.ping, stage: "adb", candidates };
        }
      }

      // Stage 5: /24 Fast Parallel HTTP Scan Fallback
      if (!quickOnly) {
        const scanHit = await discoverViaSubnetScan();
        if (scanHit) {
          addCandidate(scanHit.host);
          return { found: scanHit.host, ping: scanHit.ping, stage: "scan", candidates };
        }
      }

      return { found: null, candidates };
    };

    const updateDeviceFromCompanion = (normalizedHost, pingRes = {}) => {
      lastPollMs = Date.now();
      virtualDisplayReady = Boolean(pingRes.virtualDisplayReady ?? virtualDisplayReady);
      const guardRaw = typeof pingRes.guardState === "string" ? pingRes.guardState.trim() : "";
      const guardState = guardRaw === "captcha_or_login" || guardRaw === "payment_blocked"
        ? guardRaw
        : (device.guardState || "normal");
      const incomingManifest = pingRes.manifest && typeof pingRes.manifest === "object"
        ? normalizeCompanionManifest(pingRes.manifest)
        : hasTopLevelManifestKeys(pingRes)
          ? normalizeCompanionManifest(pingRes)
          : null;
      const nextManifest = incomingManifest || device.manifest || null;
      const caps = Array.isArray(pingRes.capabilities)
        ? pingRes.capabilities.filter((c) => typeof c === "string" && c.trim().length > 0)
        : device.capabilities || (nextManifest?.ops?.length ? [...nextManifest.ops] : undefined);
      const nextDeviceName = typeof pingRes.deviceName === "string" && pingRes.deviceName.trim()
        ? pingRes.deviceName.trim()
        : (device.deviceName || nextManifest?.name || "");
      device = {
        ...device,
        online: true,
        deviceId: typeof pingRes.deviceId === "string" && pingRes.deviceId.trim()
          ? pingRes.deviceId.trim()
          : (device.deviceId || "mobile-companion"),
        ...(nextDeviceName ? { deviceName: nextDeviceName } : {}),
        ...(caps ? { capabilities: caps } : {}),
        ...(nextManifest ? { manifest: nextManifest } : {}),
        guardState,
        transport: "outbound-8953",
        companionUrl: `http://${normalizedHost}`,
        paired: outboundPaired,
        lastSeenAt: new Date(lastPollMs).toISOString(),
      };
    };

    const scheduleNextOutboundTick = (delayMs) => {
      if (disableOutboundLoop || disposed || chassis.signal.aborted) return;
      if (outboundTimer) {
        clearTimeout(outboundTimer);
        outboundTimer = null;
      }
      outboundTimer = setTimeout(() => {
        outboundTimer = null;
        void runOutboundTick();
      }, delayMs);
      outboundTimer.unref?.();
    };

    const connectAndPairPhone = async (rawHost, pairingCode = "") => {
      const normalizedHost = normalizeCompanionHost(rawHost, getCompanionPort());
      if (!normalizedHost) {
        return {
          ok: false,
          status: 400,
          error: "无效的手机伴侣地址，请输入合法的局域网 IP[:端口]（例如 192.168.x.x:8953）。",
        };
      }

      let pingRes;
      try {
        pingRes = await requestCompanionJson(normalizedHost, "GET", "/companion/ping", { timeoutMs: 2500 });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastOutboundError = msg;
        return { ok: false, status: 502, error: `无法连接手机伴侣 (${normalizedHost})：${msg}` };
      }

      if (pingRes?.ok !== true) {
        const msg = typeof pingRes?.error === "string" ? pingRes.error : "手机伴侣健康检查未返回 ok: true";
        lastOutboundError = msg;
        return { ok: false, status: 502, error: `手机伴侣响应异常 (${normalizedHost})：${msg}` };
      }

      const snap = cfgReader.snapshot();
      const code = String(pairingCode ?? "").trim();
      if (snap.token || code || pingRes.paired !== true) {
        let pairRes;
        try {
          const lanPort = activeLanPort();
          const hubUrls = computeCandidateUrls(lanPort);
          pairRes = await requestCompanionJson(normalizedHost, "POST", "/companion/pair", {
            token: snap.token,
            body: {
              pairingCode: code,
              hubUrl: hubUrls[0] || "",
              hubUrls,
              lanPort,
              hubToken: snap.token,
              desktopName: hostname(),
            },
            timeoutMs: 3000,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastOutboundError = msg;
          return { ok: false, status: 502, error: `手机配对请求失败 (${normalizedHost})：${msg}` };
        }
        const pairStatus = pairRes?.[HTTP_STATUS_SYM] || 0;
        const accepted = pairRes?.ok === true || (!code && pingRes.paired === true);
        if (!accepted) {
          const errStatus = pairStatus >= 400 && pairStatus < 500 ? pairStatus : 400;
          const msg = typeof pairRes?.error === "string" && pairRes.error.trim()
            ? pairRes.error.trim()
            : "配对码不正确或手机端拒绝了本次配对。";
          lastOutboundError = msg;
          return { ok: false, status: errStatus, error: msg };
        }
      }

      cfgReader.savePatch({ companionHost: normalizedHost });
      activePhoneHost = normalizedHost;
      outboundPaired = true;
      consecutiveTransportFailures = 0;
      lastOutboundError = "";
      const pingManifest = pingRes.manifest && typeof pingRes.manifest === "object"
        ? normalizeCompanionManifest(pingRes.manifest)
        : hasTopLevelManifestKeys(pingRes)
          ? normalizeCompanionManifest(pingRes)
          : null;
      const fetchedManifest = pingManifest ? null : await fetchCompanionManifest(normalizedHost, snap.token, 1100);
      updateDeviceFromCompanion(normalizedHost, fetchedManifest ? { ...pingRes, manifest: fetchedManifest } : pingRes);
      emitProgress(`已直连配对手机伴侣 ${device.manifest?.name || device.deviceName || normalizedHost}`, {
        deviceId: device.deviceId,
        companionUrl: `http://${normalizedHost}`,
      });
      scheduleNextOutboundTick(50);
      return { ok: true, status: 200, host: normalizedHost, device: getPresence(), outbound: getOutboundState() };
    };

    const invokeChassisRoute = async (route, method, url, body) => {
      const snap = cfgReader.snapshot();
      const { res, readResult } = buildMockRes();
      const req = {
        method,
        headers: {
          "content-type": "application/json",
          host: "127.0.0.1",
          ...(snap.token ? { authorization: `Bearer ${snap.token}` } : {}),
        },
        socket: { remoteAddress: "127.0.0.1" },
        connection: { remoteAddress: "127.0.0.1" },
        ...(method !== "GET" && method !== "HEAD" ? { body: body ?? {} } : {}),
      };
      await route.handler({ req, res, url });
      return readResult();
    };

    const executeRelayedPayload = async (rawPayload) => {
      const payload = rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload) ? rawPayload : {};
      const routes = chassis.getRoutes?.() ?? [];
      const rawPath = typeof payload.path === "string" ? payload.path.trim() : "";

      // 1) Role dialogue (/dialogue or target + message)
      const isDialogue = rawPath === "/dialogue" || rawPath.startsWith("/dialogue?")
        || (typeof payload.target === "string" && typeof payload.message === "string" && !rawPath);
      if (isDialogue) {
        const targetUrl = new URL(`http://127.0.0.1/api/workbench-v2${rawPath.startsWith("/dialogue") ? rawPath : "/dialogue"}`);
        const body = payload.body && typeof payload.body === "object"
          ? payload.body
          : {
              target: payload.target,
              message: payload.message,
              ...(payload.ticketId ? { ticketId: payload.ticketId } : {}),
              ...(payload.urgent !== undefined ? { urgent: payload.urgent } : {}),
              actor: payload.actor || payload.senderId || "human:mobile",
            };
        const route = matchChassisRoute(routes, "/dialogue");
        if (route) {
          const method = typeof payload.method === "string" && payload.method.trim()
            ? payload.method.trim().toUpperCase()
            : "POST";
          const res = await invokeChassisRoute(route, method, targetUrl, body);
          const ok = res.status < 400 && res.json?.ok !== false;
          const reply = typeof res.json?.reply === "string"
            ? res.json.reply
            : ok
              ? `已投递给 ${res.json?.target || body.target || "@coordinator"}`
              : String(res.json?.error || "对话投递失败");
          return { ok, status: res.status, reply, tier: "dialogue", data: res.json ?? res.text };
        }
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message) {
          return { ok: false, status: 400, reply: "dialogue 需要非空的 message 内容", tier: "dialogue", data: null };
        }
        const rawT = typeof body.target === "string" ? body.target.trim() : "";
        const target = !rawT ? "@coordinator" : rawT.startsWith("@") ? rawT : `@${rawT}`;
        const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "human:mobile";
        const event = chassis.timeline.append({
          kind: "sync",
          topic: "dialogue.chat",
          actor,
          to: target,
          summary: message,
          data: { fromRole: actor, ...(body.ticketId ? { ticketId: body.ticketId } : {}) },
        });
        chassis.emit("agent.sync", {
          ...event,
          actor,
          fromRole: actor,
          to: target,
          topic: "dialogue.chat",
          message,
          ts: event.recordedAt,
        });
        const data = { ok: true, target, queued: true, seq: event.seq };
        return { ok: true, status: 200, reply: `已投递给 ${target}`, tier: "dialogue", data };
      }

      // 2) Explicit workbench route
      if (rawPath.startsWith("/")) {
        const targetUrl = new URL(`http://127.0.0.1/api/workbench-v2${rawPath}`);
        const suffix = targetUrl.pathname.slice("/api/workbench-v2".length);
        const route = matchChassisRoute(routes, suffix);
        if (route) {
          const defaultGet = suffix === "/state" || suffix === "/remote/state" || suffix === "/remote/ping" || suffix === "/remote/discover" || suffix === "/remote/guide" || suffix === "/remote/skill.md" || suffix === "/remote/replies";
          const method = typeof payload.method === "string" && payload.method.trim()
            ? payload.method.trim().toUpperCase()
            : defaultGet ? "GET" : "POST";
          const body = payload.body && typeof payload.body === "object" ? payload.body : payload;
          const res = await invokeChassisRoute(route, method, targetUrl, body);
          const ok = res.status < 400 && res.json?.ok !== false;
          const reply = typeof res.json?.reply === "string"
            ? res.json.reply
            : typeof res.json?.message === "string"
              ? res.json.message
              : typeof res.json?.error === "string"
                ? res.json.error
                : ok ? "ok" : `HTTP ${res.status}`;
          const tier = typeof res.json?.effectiveTier === "string" ? res.json.effectiveTier : "route";
          return { ok, status: res.status, reply, tier, data: res.json ?? res.text };
        }
        if (suffix.startsWith("/remote/") || suffix === "/sessions/recycle" || suffix === "/state") {
          return {
            ok: false,
            status: 404,
            reply: `未找到工作台路由：${suffix}`,
            tier: "route",
            data: { ok: false, error: `Unknown route: ${suffix}` },
          };
        }
      }

      // 3) Default remote command via wb_remote
      const tools = chassis.getTools?.() ?? [];
      const wbRemote = tools.find((t) => t.name === "wb_remote");
      if (!wbRemote) {
        return { ok: false, status: 404, reply: "wb_remote 工具当前未启用", tier: "remote", data: null };
      }
      const normalizedArgs = {
        action: typeof payload.action === "string" && payload.action.trim()
          ? payload.action.trim()
          : (payload.questionId ? "resolve_question" : "command"),
        ...(payload.text || payload.command || payload.message
          ? { text: String(payload.text || payload.command || payload.message) }
          : {}),
        ...(payload.questionId !== undefined ? { questionId: payload.questionId } : {}),
        ...(payload.answer !== undefined ? { answer: payload.answer } : {}),
        channel: typeof payload.channel === "string" && payload.channel.trim() ? payload.channel.trim() : "mobile-companion",
        senderId: typeof payload.senderId === "string" && payload.senderId.trim() ? payload.senderId.trim() : "mobile",
      };
      try {
        const res = await wbRemote.execute(normalizedArgs, {
          actor: normalizedArgs.senderId,
          role: "coordinator",
          workspaceDir: env.workspaceDir,
        });
        const ok = res?.ok !== false;
        const reply = typeof res?.reply === "string"
          ? res.reply
          : typeof res?.message === "string"
            ? res.message
            : JSON.stringify(res ?? {});
        const tier = typeof res?.effectiveTier === "string"
          ? res.effectiveTier
          : typeof res?.mode === "string"
            ? res.mode
            : "remote";
        return { ok, status: ok ? 200 : 400, reply, tier, data: res };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, status: 500, reply: msg, tier: "error", data: { ok: false, error: msg } };
      }
    };

    const tryAutoHealCompanionHost = async (snap) => {
      if (disableLanDiscovery || disposed || chassis.signal.aborted) return false;
      if (!snap.companionHost || consecutiveTransportFailures < 2) return false;
      const now = Date.now();
      if (now - lastAutoHealAtMs < 30_000) return false;
      lastAutoHealAtMs = now;

      const hit = (await probeLoopbackCompanions(350)) || (await discoverViaUdp(800));
      if (!hit) return false;

      const knownId = typeof device.deviceId === "string" ? device.deviceId.trim() : "";
      const hitId = typeof hit.ping?.deviceId === "string" ? hit.ping.deviceId.trim() : "";
      if (knownId && knownId !== "mobile-companion" && hitId && hitId !== knownId) {
        return false;
      }

      activePhoneHost = hit.host;
      outboundPaired = Boolean(hit.ping.paired || snap.token);
      consecutiveTransportFailures = 0;
      lastOutboundError = "";
      updateDeviceFromCompanion(hit.host, hit.ping);
      if (hit.host !== snap.companionHost) {
        cfgReader.savePatch({ companionHost: hit.host });
      }
      emitProgress(`自动重连手机伴侣 ${device.manifest?.name || device.deviceName || hit.host}`, {
        deviceId: device.deviceId,
        companionUrl: `http://${hit.host}`,
      });
      return true;
    };

    const runOutboundTick = async () => {
      if (outboundTickRunning || disableOutboundLoop || disposed || chassis.signal.aborted) return;
      outboundTickRunning = true;
      const snap = cfgReader.snapshot();
      try {
        if (!activePhoneHost && snap.companionHost) {
          const hit = await probeCompanionHost(snap.companionHost, 1200);
          if (hit) {
            activePhoneHost = hit.host;
            outboundPaired = Boolean(hit.ping.paired || snap.token);
            consecutiveTransportFailures = 0;
            lastOutboundError = "";
            updateDeviceFromCompanion(hit.host, hit.ping);
          } else {
            consecutiveTransportFailures += 1;
            await tryAutoHealCompanionHost(snap);
          }
        }

        if (activePhoneHost && !device.manifest) {
          const m = await fetchCompanionManifest(activePhoneHost, snap.token, 1100);
          if (m) {
            device = {
              ...device,
              manifest: m,
              ...(!device.capabilities && m.ops?.length ? { capabilities: [...m.ops] } : {}),
              ...(!device.deviceName && m.name ? { deviceName: m.name } : {}),
            };
          }
        }

        if (activePhoneHost && snap.token) {
          const outboxRes = await requestCompanionJson(activePhoneHost, "GET", "/companion/outbox", {
            token: snap.token,
            timeoutMs: 4000,
          });
          const status = outboxRes?.[HTTP_STATUS_SYM] || 0;
          if (status === 200) {
            consecutiveTransportFailures = 0;
            lastOutboundError = "";
            updateDeviceFromCompanion(activePhoneHost, outboxRes);
            const requests = Array.isArray(outboxRes?.requests) ? outboxRes.requests : [];
            for (const item of requests) {
              if (disposed || chassis.signal.aborted) break;
              const reqId = typeof item?.reqId === "string" ? item.reqId.trim() : "";
              if (!reqId || processedReqIds.has(reqId)) continue;
              if (processedReqIds.size >= OUTBOX_MAX_PROCESSED) {
                const oldest = processedReqIds.values().next().value;
                if (oldest !== undefined) processedReqIds.delete(oldest);
              }
              processedReqIds.add(reqId);

              const execRes = await executeRelayedPayload(item?.payload);
              try {
                await requestCompanionJson(activePhoneHost, "POST", "/companion/inbox", {
                  token: snap.token,
                  body: {
                    reqId,
                    ok: execRes.ok,
                    status: execRes.status,
                    reply: execRes.reply,
                    tier: execRes.tier,
                    data: execRes.data,
                  },
                  timeoutMs: 4000,
                });
                relayedCount += 1;
                try {
                  chassis.emit("mobile.updated", {
                    ...getPresence(),
                    outbound: getOutboundState(),
                    direction: "outbound",
                    actorRole: "coordinator",
                    op: execRes.tier || "relay",
                    ...(typeof item?.payload?.ticketId === "string" && item.payload.ticketId.trim()
                      ? { ticketId: item.payload.ticketId.trim() }
                      : {}),
                    at: new Date().toISOString(),
                  });
                } catch { /* ignore */ }
              } catch (err) {
                lastOutboundError = err instanceof Error ? err.message : String(err);
              }
            }
          } else {
            lastOutboundError = typeof outboxRes?.error === "string" ? outboxRes.error : `outbox HTTP ${status}`;
            if (status === 401 || status === 403) outboundPaired = false;
          }
        }
      } catch (err) {
        lastOutboundError = err instanceof Error ? err.message : String(err);
        if (isTransportFailure(err)) {
          activePhoneHost = "";
          consecutiveTransportFailures += 1;
          await tryAutoHealCompanionHost(snap);
        }
      } finally {
        outboundTickRunning = false;
        scheduleNextOutboundTick(activePhoneHost ? 1500 : 12_000);
      }
    };

    const saveAndRegisterArtifact = async ({
      imageJpegB64 = "",
      audioWavB64 = "",
      mediaBase64 = "",
      mimeType = "",
      html = "",
      label = "",
      ticketId = "",
      note = "",
      actor = "mobile-companion",
      notifyTicket = false,
    }) => {
      const rawImg = typeof imageJpegB64 === "string" ? imageJpegB64.trim() : "";
      const cleanImgB64 = rawImg.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, "").trim();
      const rawAudio = typeof audioWavB64 === "string" ? audioWavB64.trim() : "";
      const cleanAudioB64 = rawAudio.replace(/^data:audio\/[a-z0-9+.-]+;base64,/i, "").trim();
      const rawMedia = typeof mediaBase64 === "string" ? mediaBase64.trim() : "";
      const cleanMediaB64 = rawMedia.replace(/^data:[^;]+;base64,/i, "").trim();
      const normMime = typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
      const rawHtml = typeof html === "string" ? html : "";
      if (!cleanImgB64 && !cleanAudioB64 && !cleanMediaB64 && !rawHtml.trim()) {
        throw new Error("需要提供 imageJpegB64、audioWavB64、mediaBase64 或 html 内容");
      }
      const assetId = `mob-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
      const previewDir = join(env.workspaceDir, ".workbench", "preview");
      mkdirSync(previewDir, { recursive: true });

      let imageFile;
      let imageFileName = "";
      let audioFile;
      let audioFileName = "";
      let mediaFile;
      let mediaFileName = "";
      const effectiveImgB64 = cleanImgB64 || (normMime.startsWith("image/") ? cleanMediaB64 : "");
      if (effectiveImgB64) {
        const imgBuf = Buffer.from(effectiveImgB64, "base64");
        if (imgBuf.length === 0) throw new Error("imageJpegB64 解码结果为空");
        const imgExt = normMime === "image/png" ? "png" : "jpg";
        imageFileName = `${assetId}.${imgExt}`;
        writeFileSync(join(previewDir, imageFileName), imgBuf);
        imageFile = `.workbench/preview/${imageFileName}`;
      }
      const effectiveAudioB64 = cleanAudioB64 || (!effectiveImgB64 && normMime.startsWith("audio/") ? cleanMediaB64 : "");
      if (effectiveAudioB64) {
        const audioBuf = Buffer.from(effectiveAudioB64, "base64");
        if (audioBuf.length === 0) throw new Error("audioWavB64 解码结果为空");
        const audioExt = normMime.includes("mp3") || normMime.includes("mpeg") ? "mp3" : normMime.includes("ogg") ? "ogg" : "wav";
        audioFileName = `${assetId}.${audioExt}`;
        writeFileSync(join(previewDir, audioFileName), audioBuf);
        audioFile = `.workbench/preview/${audioFileName}`;
      } else if (!effectiveImgB64 && cleanMediaB64) {
        const mediaBuf = Buffer.from(cleanMediaB64, "base64");
        if (mediaBuf.length === 0) throw new Error("mediaBase64 解码结果为空");
        mediaFileName = `${assetId}.bin`;
        writeFileSync(join(previewDir, mediaFileName), mediaBuf);
        mediaFile = `.workbench/preview/${mediaFileName}`;
      }

      const cleanTicketId = typeof ticketId === "string" ? ticketId.trim() : "";
      const displayLabel = (typeof label === "string" && label.trim())
        || (cleanTicketId ? `手机回传 (${cleanTicketId})` : (audioFile ? "手机语音回传" : "手机实拍产物"));
      const noteText = typeof note === "string" ? note.trim() : "";
      const htmlContent = rawHtml.trim()
        ? rawHtml
        : [
            "<!doctype html>",
            '<html lang="zh-CN">',
            '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
            `<title>${escapeHtmlText(displayLabel)}</title>`,
            "<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,sans-serif;padding:16px;box-sizing:border-box}img{max-width:100%;max-height:85vh;border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.45)}audio{width:min(420px,100%);margin-top:12px}.meta{margin-top:12px;font-size:13px;opacity:.85}</style>",
            "</head>",
            "<body>",
            ...(imageFileName ? [`<img src="${imageFileName}" alt="${escapeHtmlText(displayLabel)}">`] : []),
            ...(audioFileName ? [`<audio controls src="${audioFileName}"></audio>`] : []),
            ...(mediaFileName ? [`<a href="${mediaFileName}" style="color:#38bdf8">下载媒体附件 (${mediaFileName})</a>`] : []),
            ...(noteText ? [`<div class="meta">${escapeHtmlText(noteText)}</div>`] : []),
            "</body></html>",
          ].join("\n");
      const entryFile = `.workbench/preview/${assetId}.html`;
      writeFileSync(join(previewDir, `${assetId}.html`), htmlContent, "utf8");

      const versionId = assetId;
      let previewRegistered = false;
      const wbPlan = (chassis.getTools?.() ?? []).find((t) => t.name === "wb_plan");
      if (wbPlan) {
        await wbPlan.execute(
          { action: "preview", op: "register", versionId, label: displayLabel, filePath: entryFile, entryFile },
          { actor: actor || "mobile-companion", role: "coordinator", workspaceDir: env.workspaceDir },
        );
        await wbPlan.execute(
          { action: "preview", op: "switch", versionId },
          { actor: actor || "mobile-companion", role: "coordinator", workspaceDir: env.workspaceDir },
        );
        previewRegistered = true;
      }

      if (notifyTicket && cleanTicketId) {
        const syncMsg = noteText
          ? `手机回传实拍/产物（${displayLabel}，预览：${entryFile}）：${noteText}`
          : `手机回传实拍/产物（${displayLabel}，预览：${entryFile}）`;
        const event = chassis.timeline.append({
          kind: "sync",
          topic: "mobile.artifact",
          actor: "mobile-companion",
          to: `@${cleanTicketId}`,
          summary: syncMsg,
          data: {
            ticketId: cleanTicketId,
            assetId,
            versionId,
            entryFile,
            ...(imageFile ? { imageFile } : {}),
            ...(audioFile ? { audioFile } : {}),
            ...(mediaFile ? { mediaFile } : {}),
            ...(normMime ? { mimeType: normMime } : {}),
            ...(noteText ? { note: noteText } : {}),
          },
        });
        chassis.emit("agent.sync", {
          ...event,
          actor: "mobile-companion",
          to: `@${cleanTicketId}`,
          ticketId: cleanTicketId,
          topic: "mobile.artifact",
          message: syncMsg,
        });
      }

      return {
        assetId,
        versionId,
        label: displayLabel,
        entryFile,
        ...(imageFile ? { imageFile } : {}),
        ...(audioFile ? { audioFile } : {}),
        ...(mediaFile ? { mediaFile } : {}),
        ...(normMime ? { mimeType: normMime } : {}),
        previewRegistered,
      };
    };

    chassis.registerRoute?.("/remote/ping", (ctx) => {
      const { req, res } = ctx;
      if (String(req?.method ?? "GET").toUpperCase() !== "GET") {
        res.setHeader?.("allow", "GET");
        sendJson(res, 405, { ok: false, error: "仅支持 GET" });
        return;
      }
      const peer = String(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "").trim();
      if (!isPrivateOrLoopbackPeer(peer)) { sendJson(res, 403, { ok: false, error: "仅允许局域网或热点私有网段探测。" }); return; }
      sendJson(res, 200, {
        ok: true,
        service: "dsh-exoskeleton",
        contractVersion: 2,
        hostname: hostname(),
        lanPort: activeLanPort(),
        lanListening: isEntryActiveInHub() && hub.listening,
        workspaceCount: hub.workspaces.size,
      });
    });

    chassis.registerRoute?.("/remote/mobile/artifact", async (ctx) => {
      const { req, res } = ctx;
      const method = String(req?.method ?? "GET").toUpperCase();
      if (method === "OPTIONS") { res.statusCode = 204; res.end?.(); return; }
      if (method !== "POST") {
        res.setHeader?.("allow", "POST, OPTIONS");
        sendJson(res, 405, { ok: false, error: "仅支持 POST" });
        return;
      }
      const gate = checkAuth(req);
      if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
      let body = {};
      try { body = await readJsonBody(req, 12 * 1024 * 1024); } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, msg.includes("上限") ? 413 : 400, { ok: false, error: msg });
        return;
      }
      try {
        const artifact = await saveAndRegisterArtifact({
          imageJpegB64: typeof body.imageJpegB64 === "string" ? body.imageJpegB64 : (typeof body.screenshotJpegB64 === "string" ? body.screenshotJpegB64 : ""),
          audioWavB64: typeof body.audioWavB64 === "string" ? body.audioWavB64 : "",
          mediaBase64: typeof body.mediaBase64 === "string" ? body.mediaBase64 : "",
          mimeType: typeof body.mimeType === "string" ? body.mimeType : "",
          html: typeof body.html === "string" ? body.html : "",
          label: typeof body.label === "string" ? body.label : "",
          ticketId: typeof body.ticketId === "string" ? body.ticketId : "",
          note: typeof body.note === "string" ? body.note : "",
          actor: "mobile-companion",
          notifyTicket: true,
        });
        lastPollMs = Date.now();
        last8952PollMs = lastPollMs;
        hubEntry.last8952PollAt = lastPollMs;
        device = { ...device, online: true, lastSeenAt: new Date(lastPollMs).toISOString() };
        emitProgress(`手机端回传实拍产物 (${artifact.label})`, {
          assetId: artifact.assetId,
          versionId: artifact.versionId,
          ...(typeof body.ticketId === "string" && body.ticketId.trim() ? { ticketId: body.ticketId.trim() } : {}),
        });
        sendJson(res, 200, { ok: true, ...artifact });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });

    chassis.registerRoute?.("/remote/mobile/discover", async (ctx) => {
      const { req, res } = ctx;
      const method = String(req?.method ?? "GET").toUpperCase();
      if (method === "OPTIONS") { res.statusCode = 204; res.end?.(); return; }
      if (method !== "POST") {
        res.setHeader?.("allow", "POST, OPTIONS");
        sendJson(res, 405, { ok: false, error: "仅支持 POST" });
        return;
      }
      const gate = checkAuth(req);
      if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
      let body = {};
      try { body = await readJsonBody(req); } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const disc = await discoverCompanion({ quickOnly: false });
      let pairError;
      let discManifest = null;
      if (disc.found) {
        const pairingCode = typeof body.pairingCode === "string" ? body.pairingCode.trim() : "";
        const pairRes = await connectAndPairPhone(disc.found, pairingCode);
        if (!pairRes.ok) pairError = pairRes.error;
        discManifest = device.manifest
          || (disc.ping?.manifest && typeof disc.ping.manifest === "object" ? normalizeCompanionManifest(disc.ping.manifest) : null)
          || (hasTopLevelManifestKeys(disc.ping) ? normalizeCompanionManifest(disc.ping) : null);
        if (!discManifest) {
          discManifest = await fetchCompanionManifest(disc.found, cfgReader.snapshot().token, 1100);
        }
        if (discManifest) {
          device = {
            ...device,
            manifest: discManifest,
            ...(!device.capabilities && discManifest.ops?.length ? { capabilities: [...discManifest.ops] } : {}),
            ...(!device.deviceName && discManifest.name ? { deviceName: discManifest.name } : {}),
          };
        }
      }
      const presence = getPresence();
      const deviceHosts = [...new Set([...(disc.found ? [disc.found] : []), ...disc.candidates])];
      const devices = deviceHosts.map((host) => {
        const isFound = host === disc.found;
        const m = isFound ? (discManifest || presence.manifest) : undefined;
        const name = isFound
          ? String(m?.name || disc.ping?.deviceName || presence.deviceName || host)
          : host;
        return {
          host,
          name,
          ...(m ? { manifest: m, ...(m.summary ? { summary: m.summary } : {}) } : {}),
        };
      });
      sendJson(res, 200, {
        ok: true,
        found: disc.found,
        phoneHost: disc.found || "",
        ...(disc.stage ? { stage: disc.stage } : {}),
        ...(pairError ? { pairError } : {}),
        message: disc.found
          ? (pairError ? `发现手机 ${disc.found}（${pairError}）` : `已发现并连接手机 ${disc.found}`)
          : "未在局域网发现开启伴侣服务的手机",
        devices,
        device: presence,
        outbound: getOutboundState(),
        candidates: disc.candidates,
      });
    });

    chassis.registerRoute?.("/remote/mobile/pair", async (ctx) => {
      const { req, res } = ctx;
      const method = String(req?.method ?? "GET").toUpperCase();
      if (method === "OPTIONS") { res.statusCode = 204; res.end?.(); return; }
      if (method !== "POST") {
        res.setHeader?.("allow", "POST, OPTIONS");
        sendJson(res, 405, { ok: false, error: "仅支持 POST" });
        return;
      }
      const gate = checkAuth(req);
      if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
      let body = {};
      try { body = await readJsonBody(req); } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const rawPhoneHost = typeof body.phoneHost === "string" ? body.phoneHost.trim() : "";
      const pairingCode = typeof body.pairingCode === "string" ? body.pairingCode.trim() : "";

      let targetHost = rawPhoneHost;
      if (!targetHost) {
        const disc = await discoverCompanion({ quickOnly: false });
        if (!disc.found) {
          sendJson(res, 404, {
            ok: false,
            error: "局域网内未发现开启无线移动伴侣客户端（:8953）的手机，请确认手机与电脑同网段后手动输入手机 IP。",
            candidates: disc.candidates,
          });
          return;
        }
        targetHost = disc.found;
      }

      const pairRes = await connectAndPairPhone(targetHost, pairingCode);
      if (!pairRes.ok) {
        sendJson(res, pairRes.status || 400, { ok: false, error: pairRes.error });
        return;
      }
      sendJson(res, 200, { ok: true, device: pairRes.device, outbound: pairRes.outbound });
    });

    chassis.registerRoute?.("/remote/mobile/poll", async (ctx) => {
      const { req, res } = ctx;
      if (String(req?.method ?? "GET").toUpperCase() !== "POST") {
        res.setHeader?.("allow", "POST");
        sendJson(res, 405, { ok: false, error: "仅支持 POST" });
        return;
      }
      const gate = checkAuth(req);
      if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
      let body = {};
      try { body = await readJsonBody(req); } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const incomingManifest = body.manifest && typeof body.manifest === "object"
        ? normalizeCompanionManifest(body.manifest)
        : null;
      const nextManifest = incomingManifest || device.manifest || null;
      const deviceId = typeof body.deviceId === "string" && body.deviceId.trim() ? body.deviceId.trim() : device.deviceId || "mobile-companion";
      const deviceName = typeof body.deviceName === "string" && body.deviceName.trim()
        ? body.deviceName.trim()
        : (device.deviceName || nextManifest?.name);
      const caps = Array.isArray(body.capabilities)
        ? body.capabilities.filter((c) => typeof c === "string" && c.trim().length > 0)
        : device.capabilities || (nextManifest?.ops?.length ? [...nextManifest.ops] : undefined);
      const wasOnline = getPresence().online;
      lastPollMs = Date.now();
      last8952PollMs = lastPollMs;
      hubEntry.last8952PollAt = lastPollMs;
      device = {
        ...device,
        online: true,
        deviceId,
        ...(deviceName ? { deviceName } : {}),
        ...(caps ? { capabilities: caps } : {}),
        ...(nextManifest ? { manifest: nextManifest } : {}),
        guardState: device.guardState,
        lastSeenAt: new Date(lastPollMs).toISOString(),
      };
      if (!wasOnline) emitProgress(`手机伴侣 ${nextManifest?.name || deviceName || deviceId} 已上线就绪`, { deviceId });

      const immediate = queue.shift();
      if (immediate) { sendJson(res, 200, { ok: true, contractVersion: 2, action: immediate, serverTime: new Date().toISOString() }); return; }
      const rawWait = typeof body.waitMs === "number" ? body.waitMs : Number(body.waitMs ?? 0);
      const waitMs = Number.isFinite(rawWait) ? Math.min(25_000, Math.max(0, Math.floor(rawWait))) : 0;
      if (waitMs <= 0) { sendJson(res, 200, { ok: true, contractVersion: 2, action: null, serverTime: new Date().toISOString() }); return; }

      if (pollWaiter) { clearTimeout(pollWaiter.timer); pollWaiter.resolve(null); pollWaiter = null; }
      const action = await new Promise((resolve) => {
        const finish = (act) => {
          clearTimeout(timer);
          req.off?.("close", onClose);
          chassis.signal.removeEventListener("abort", onClose);
          if (pollWaiter?.resolve === finish) pollWaiter = null;
          resolve(act);
        };
        const onClose = () => finish(null);
        const timer = setTimeout(() => finish(null), waitMs);
        timer.unref?.();
        pollWaiter = { resolve: finish, timer };
        req.on?.("close", onClose);
        chassis.signal.addEventListener("abort", onClose, { once: true });
      });
      sendJson(res, 200, { ok: true, contractVersion: 2, action, serverTime: new Date().toISOString() });
    });

    chassis.registerRoute?.("/remote/mobile/result", async (ctx) => {
      const { req, res } = ctx;
      if (String(req?.method ?? "GET").toUpperCase() !== "POST") {
        res.setHeader?.("allow", "POST");
        sendJson(res, 405, { ok: false, error: "仅支持 POST" });
        return;
      }
      const gate = checkAuth(req);
      if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
      let body = {};
      try { body = await readJsonBody(req, 8 * 1024 * 1024); } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, msg.includes("上限") ? 413 : 400, { ok: false, error: msg });
        return;
      }
      const actionId = typeof body.actionId === "string" ? body.actionId.trim() : "";
      if (!actionId) { sendJson(res, 400, { ok: false, error: "缺少 actionId" }); return; }
      const guardRaw = typeof body.guardState === "string" ? body.guardState.trim() : "";
      const guardState = guardRaw === "captcha_or_login" || guardRaw === "payment_blocked" ? guardRaw : "normal";
      lastPollMs = Date.now();
      last8952PollMs = lastPollMs;
      hubEntry.last8952PollAt = lastPollMs;
      device = { ...device, online: true, guardState, lastSeenAt: new Date(lastPollMs).toISOString() };
      emitProgress(`手机伴侣回传结果 (${actionId})`, { actionId, guardState });
      const waiter = inflight.get(actionId);
      if (waiter) {
        inflight.delete(actionId);
        clearTimeout(waiter.timer);
        waiter.resolve(body);
      }
      sendJson(res, 200, { ok: true, actionId, guardState });
    });

    const formatMobileStepText = (op, args = {}, appName = "") => {
      const appLabel = appName || String(args.app || args.appName || args.packageName || "").trim();
      if (op === "delegate_errand") return `🏃 正在派发外勤轻骑${appLabel ? `（${appLabel}）` : ""}…`;
      if (op === "bg_open") return `📱 正在后台打开 ${appLabel || "目标应用"}…`;
      if (op === "bg_search") {
        const q = String(args.query || args.keyword || args.goal || "").trim().slice(0, 24);
        return `🔍 正在${appLabel ? `在 ${appLabel} 中` : ""}检索${q ? `「${q}」` : ""}…`;
      }
      if (op === "bg_action" || op === "bg_act_batch") return `👆 正在操作${appLabel || "手机副屏"}界面…`;
      if (op === "bg_snapshot") return `📸 正在读取${appLabel || "手机副屏"}当前画面…`;
      if (op === "bg_handoff_human") return "⏸️ 需要机主接管完成登录或验证码验证…";
      if (op === "bg_close") return "🧹 已关闭手机副屏应用";
      return `📱 正在执行 ${op}…`;
    };

    const executeMobileOp = async (op, args = {}, callCtx = {}) => {
      const timeoutRaw = typeof args.timeoutMs === "number" ? args.timeoutMs : 25_000;
      const timeoutMs = Math.min(45_000, Math.max(500, Math.floor(timeoutRaw)));
      const ticketId = typeof args.ticketId === "string" && args.ticketId.trim() ? args.ticketId.trim() : undefined;
      const actorRole = (typeof callCtx?.roleId === "string" && callCtx.roleId.trim())
        || (typeof callCtx?.role === "string" && callCtx.role.trim())
        || "coordinator";
      const registerPreview = args.registerPreview === true;
      const previewLabel = typeof args.previewLabel === "string" ? args.previewLabel.trim() : "";
      const params = { ...args };
      delete params.op;
      delete params.timeoutMs;
      delete params.allowQueueOffline;
      delete params.registerPreview;
      delete params.previewLabel;
      if (registerPreview && params.includeScreenshot === undefined && params.screenshot === undefined) {
        params.includeScreenshot = true;
      }

      const explicitApp = String(args.app || args.appName || args.packageName || "").trim();
      const nextActive = op === "bg_close"
        ? false
        : /^(?:bg_open|bg_search|bg_action|bg_act_batch|bg_snapshot|bg_handoff_human|bg_recipe)$/i.test(op)
          ? true
          : undefined;
      if (op === "bg_handoff_human") {
        handoffTriggeredInErrand = true;
        lastHandoffInfo = {
          appName: explicitApp || currentAppName,
          reason: typeof args.reason === "string" ? args.reason.trim() : "需要人工接管登录或验证",
          at: new Date().toISOString(),
        };
      }
      emitMobileOpProgress({
        op,
        stepText: formatMobileStepText(op, args, explicitApp),
        appName: explicitApp,
        nextBackgroundActive: nextActive,
        callCtx,
      });

      const action = { actionId: `mob-${randomUUID().slice(0, 8)}`, op, params, createdAt: new Date().toISOString(), ...(ticketId ? { ticketId } : {}) };
      const snap = cfgReader.snapshot();

      if (!activePhoneHost && snap.companionHost) {
        const hit = await probeCompanionHost(snap.companionHost, 900);
        if (hit) {
          activePhoneHost = hit.host;
          outboundPaired = Boolean(hit.ping.paired || snap.token);
          lastOutboundError = "";
          updateDeviceFromCompanion(hit.host, hit.ping);
        }
      }

      const buildResult = async (res, extraTransport) => {
        const { screenshotJpegB64, imageJpegB64, actionId: _aid, ok: resOk, ...rest } = res ?? {};
        const rawB64 = typeof screenshotJpegB64 === "string" && screenshotJpegB64.trim()
          ? screenshotJpegB64.trim()
          : typeof imageJpegB64 === "string" && imageJpegB64.trim()
            ? imageJpegB64.trim()
            : "";
        const guardState = typeof res?.guardState === "string" ? res.guardState : device.guardState;
        if (guardState === "captcha_or_login" || guardState === "payment_blocked") {
          handoffTriggeredInErrand = true;
          lastHandoffInfo = {
            appName: explicitApp || currentAppName,
            guardState,
            reason: typeof res?.reason === "string" ? res.reason : "触发登录、验证码或支付保护",
          };
        }
        const out = {
          ok: resOk !== false,
          actionId: action.actionId,
          op,
          guardState,
          ...(extraTransport ? { transport: extraTransport } : {}),
          ...rest,
        };
        if (rawB64) out.images = [{ mimeType: "image/jpeg", base64: rawB64 }];
        if (registerPreview && (rawB64 || (typeof res?.html === "string" && res.html.trim()))) {
          out.preview = await saveAndRegisterArtifact({
            imageJpegB64: rawB64,
            html: typeof res?.html === "string" ? res.html : "",
            label: previewLabel || `手机截图 · ${op}`,
            ticketId: ticketId || "",
            note: typeof res?.note === "string" ? res.note : "",
            actor: callCtx?.actor || actorRole,
            notifyTicket: false,
          });
        }
        return out;
      };

      if (activePhoneHost) {
        const targetHost = activePhoneHost;
        emitProgress(`向手机副屏直连下发 ${op}`, {
          actionId: action.actionId,
          op,
          direction: "outbound",
          actorRole,
          transport: "outbound-8953",
          actor: callCtx?.actor,
          ...(ticketId ? { ticketId } : {}),
        });
        try {
          const res = await requestCompanionJson(targetHost, "POST", "/companion/exec", {
            token: snap.token,
            body: {
              actionId: action.actionId,
              ...(ticketId ? { ticketId } : {}),
              op,
              ...(params.includeScreenshot === true ? { includeScreenshot: true } : {}),
              params,
            },
            timeoutMs,
          });
          const guardRaw = typeof res?.guardState === "string" ? res.guardState.trim() : "";
          const guardState = guardRaw === "captcha_or_login" || guardRaw === "payment_blocked" ? guardRaw : "normal";
          lastOutboundError = "";
          updateDeviceFromCompanion(targetHost, { ...res, guardState });
          emitProgress(`手机伴侣直连回传结果 (${action.actionId})`, {
            actionId: action.actionId,
            op,
            actorRole,
            guardState,
            transport: "outbound-8953",
            ...(ticketId ? { ticketId } : {}),
          });
          return await buildResult({ ...res, guardState }, "outbound-8953");
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          lastOutboundError = errMsg;
          if (isTransportFailure(err)) {
            activePhoneHost = "";
          }
          const has8952Fallback = Boolean(pollWaiter)
            || (last8952PollMs > 0 && Date.now() - last8952PollMs < PRESENCE_TTL_MS);
          if (!has8952Fallback) {
            throw new Error(`手机伴侣直连执行 ${op} 失败 (${targetHost})：${errMsg}`);
          }
        }
      }

      const presence = getPresence();
      if (!presence.online && !pollWaiter && args.allowQueueOffline !== true) {
        throw new Error("当前无在线的移动伴侣客户端，请先在手机端开启伴侣连接或传 allowQueueOffline: true。");
      }
      emitProgress(`向手机副屏下发 ${op}`, {
        actionId: action.actionId,
        op,
        direction: "outbound",
        actorRole,
        actor: callCtx?.actor,
        ...(ticketId ? { ticketId } : {}),
      });

      const resPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          inflight.delete(action.actionId);
          reject(new Error(`手机伴侣执行 ${op} 超时（>${timeoutMs}ms）`));
        }, timeoutMs);
        timer.unref?.();
        inflight.set(action.actionId, { resolve, reject, timer });
      });

      if (pollWaiter) {
        const waiter = pollWaiter;
        pollWaiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve(action);
      } else {
        queue.push(action);
      }

      const res = await resPromise;
      return await buildResult(res);
    };

    const runDelegateErrand = async (args = {}, callCtx = {}) => {
      const goal = String(args.goal || args.text || args.query || "").trim();
      const app = String(args.app || args.appName || args.packageName || "").trim();
      if (!goal) {
        return { ok: false, op: "delegate_errand", failureKind: "invalid_args", humanReason: "delegate_errand 需要非空的 goal 参数。" };
      }

      const snap = cfgReader.snapshot();
      if (!activePhoneHost && snap.companionHost) {
        const hit = await probeCompanionHost(snap.companionHost, 900);
        if (hit) {
          activePhoneHost = hit.host;
          outboundPaired = Boolean(hit.ping.paired || snap.token);
          lastOutboundError = "";
          updateDeviceFromCompanion(hit.host, hit.ping);
        }
      }
      const phoneOnline = Boolean(
        activePhoneHost ||
        getPresence().online ||
        pollWaiter ||
        (last8952PollMs > 0 && Date.now() - last8952PollMs < PRESENCE_TTL_MS),
      );
      if (!phoneOnline) {
        return { ok: false, op: "delegate_errand", failureKind: "phone_offline", humanReason: "手机后台伴侣当前未连上电脑" };
      }

      const rt = getSessionRuntime();
      if (!rt || typeof rt.spawn !== "function" || typeof rt.send !== "function") {
        return { ok: false, op: "delegate_errand", failureKind: "runtime_unavailable", humanReason: "电脑端会话引擎尚未就绪" };
      }

      emitMobileOpProgress({
        op: "delegate_errand",
        stepText: formatMobileStepText("delegate_errand", args, app),
        appName: app,
        callCtx,
      });

      const errandCwd = join(env.homeDir, "mobile-errand-tmp");
      mkdirSync(errandCwd, { recursive: true });
      const preferFlash = args.preferFallbackFlash === true || shouldPreferFlashFromRegistry(callCtx?.sessionId);
      const configuredErrand = resolveRoleModelFromConfig(env, "worker.errand") || { ...DEFAULT_ERRAND_MODEL };
      const primaryModel = preferFlash ? { ...FALLBACK_FLASH_MODEL } : configuredErrand;
      const totalTimeoutMs = typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? Math.min(180_000, Math.max(5_000, Math.floor(args.timeoutMs)))
        : 90_000;

      const isFallbackTrigger = (errText, replyText) =>
        /429|rate[_\s-]?limit|quota|RESOURCE_EXHAUSTED|capacity|外部 ACP 路由.*异常|external-agy/i.test(
          `${errText || ""}\n${replyText || ""}`,
        );

      const runAttempt = async (modelSpec) => {
        handoffTriggeredInErrand = false;
        lastHandoffInfo = null;
        let sid = "";
        let replyText = "";
        let toolError = "";
        let stepReached = "spawn";
        try {
          const spawned = await rt.spawn({
            roleId: "worker.errand",
            title: "🏃 外勤轻骑",
            cwd: errandCwd,
            model: modelSpec,
          });
          sid = typeof spawned?.sessionId === "string" ? spawned.sessionId.trim() : "";
          if (!sid) throw new Error("创建外勤轻骑会话未返回 sessionId");
          stepReached = "send";
          let cursor = -1;
          if (typeof rt.getState === "function") {
            cursor = (await rt.getState(sid).catch(() => null))?.cursor ?? -1;
          }
          const prompt = [
            `【外勤任务】${goal}`,
            ...(app ? [`【目标应用】${app}`] : []),
            "请调用 wb_mobile（bg_catalog / bg_search / bg_open / bg_snapshot / bg_action / bg_close）完成任务。",
            "- 若遇到登录页、验证码或支付保护，立即调用 wb_mobile({ op: \"bg_handoff_human\", reason: \"...\" }) 并说明阻塞位置。",
            "- 完成后仅返回 <1.2KB 的结构化结论，勿输出整棵 UI 树。",
          ].join("\n");
          const sent = await rt.send(sid, prompt, "queue");
          if (sent?.accepted === false) {
            toolError = sent.reply || "外勤会话暂忙";
          } else if (typeof rt.waitForReply === "function") {
            stepReached = "wait";
            const deadline = Date.now() + totalTimeoutMs;
            let graceUsed = false;
            while (!chassis.signal.aborted) {
              const rem = deadline - Date.now();
              if (rem <= 0) { toolError = "外勤任务执行超时"; break; }
              const waited = await rt.waitForReply(sid, {
                afterSeq: cursor,
                timeoutMs: Math.min(30_000, rem),
                maxMessages: 50,
                signal: chassis.signal,
              });
              if (typeof waited?.cursor === "number" && waited.cursor > cursor) cursor = waited.cursor;
              if (Array.isArray(waited?.stepSummaries) && waited.stepSummaries.length > 0) {
                stepReached = waited.stepSummaries[waited.stepSummaries.length - 1];
              }
              if (waited?.reason === "idle") {
                if (waited.lastToolError) {
                  toolError = waited.lastToolError;
                  break;
                }
                const txt = typeof waited.reply === "string" ? waited.reply.trim() : "";
                if (txt) { replyText = txt; break; }
                const st = typeof rt.getState === "function" ? await rt.getState(sid).catch(() => null) : null;
                if (st?.running) continue;
                if (!graceUsed) { graceUsed = true; continue; }
                toolError = "外勤轻骑未返回结果";
                break;
              }
              if (waited?.reason === "input-required") {
                toolError = "approval_required";
                break;
              }
              if (waited?.reason === "timeout") continue;
              toolError = waited?.lastToolError || waited?.reason || "errand_interrupted";
              break;
            }
          } else {
            replyText = typeof sent?.reply === "string" ? sent.reply.trim() : "";
          }
          return {
            ok: !toolError && Boolean(replyText) && !isFallbackTrigger("", replyText),
            replyText,
            toolError: toolError || (isFallbackTrigger("", replyText) ? replyText : ""),
            stepReached,
            modelSpec,
          };
        } catch (err) {
          return {
            ok: false,
            replyText,
            toolError: err instanceof Error ? err.message : String(err),
            stepReached,
            modelSpec,
          };
        } finally {
          if (backgroundAppActive && !handoffTriggeredInErrand && device.guardState === "normal") {
            await executeMobileOp("bg_close", { ...(currentAppName ? { app: currentAppName } : {}), timeoutMs: 3000 }, callCtx).catch(() => {});
          }
          if (sid && typeof rt.deleteSession === "function") {
            await rt.deleteSession(sid).catch(() => {});
          }
        }
      };

      let attempt = await runAttempt(primaryModel);
      const canFallback =
        primaryModel.provider !== FALLBACK_FLASH_MODEL.provider ||
        primaryModel.model !== FALLBACK_FLASH_MODEL.model;
      if (!attempt.ok && canFallback && !handoffTriggeredInErrand && (isFallbackTrigger(attempt.toolError, attempt.replyText) || !attempt.replyText)) {
        emitMobileOpProgress({
          op: "delegate_errand",
          stepText: "⚡ 外勤主模型暂时受限，正在自动切换极速备选模型重试…",
          appName: app,
          callCtx,
        });
        attempt = await runAttempt({ ...FALLBACK_FLASH_MODEL });
      }

      const summary = clipUtf8Bytes(attempt.replyText, 1150);
      if (handoffTriggeredInErrand || device.guardState === "captcha_or_login" || device.guardState === "payment_blocked") {
        return {
          ok: false,
          op: "delegate_errand",
          failureKind: "handoff_required",
          stepReached: "bg_handoff_human",
          humanReason: "手机端遇到登录或验证码，已保留现场交由机主处理。",
          handoffPackage: lastHandoffInfo || { appName: currentAppName || app, guardState: device.guardState },
          ...(summary ? { summary } : {}),
        };
      }
      if (!attempt.ok) {
        const errLower = `${attempt.toolError}\n${attempt.replyText}`;
        const failureKind = /phone_offline|未连上|无在线/.test(errLower)
          ? "phone_offline"
          : /429|rate|quota|RESOURCE_EXHAUSTED|external-agy/i.test(errLower)
            ? "model_rate_limit"
            : /approval_required|防误杀|权限/.test(errLower)
              ? "approval_required"
              : /timeout|超时/i.test(errLower)
                ? "tool_timeout"
                : "tool_failed";
        return {
          ok: false,
          op: "delegate_errand",
          failureKind,
          stepReached: attempt.stepReached,
          humanReason: attempt.toolError || "外勤任务未完成，请稍后重试。",
          ...(summary ? { summary } : {}),
        };
      }
      return {
        ok: true,
        op: "delegate_errand",
        summary,
        modelUsed: attempt.modelSpec.model,
        ...(attempt.modelSpec.provider ? { providerUsed: attempt.modelSpec.provider } : {}),
      };
    };

    chassis.registerTool({
      name: "wb_mobile",
      description: "开放式无线移动伴侣工具（支持 delegate_errand 双层外勤调度及 :8953 直连手机副屏执行、真机 QA 验收与截图直入原型沙盘）。",
      roles: ["coordinator", "worker", "qa", "chat", "companion.brain"],
      parameters: {
        op: { type: "string", description: "手机副屏操作指令（如 delegate_errand / bg_open / bg_search / bg_snapshot / bg_action / bg_act_batch / bg_recipe / bg_handoff_human / bg_close 或自定义扩展 op）", required: true },
        goal: { type: "string", description: "可选：委派外勤轻骑执行的任务目标（delegate_errand 时使用）" },
        app: { type: "string", description: "可选：目标手机应用名称（如 小红书 / 美团 / 淘宝）" },
        preferFallbackFlash: { type: "boolean", description: "可选：delegate_errand 时优先使用极速备选模型 deepseek-flash" },
        packageName: { type: "string", description: "可选：目标应用包名" },
        steps: { type: "array", description: "可选：批量 UI 操作步骤数组", items: { type: "object", additionalProperties: true } },
        recipeId: { type: "string", description: "可选：经验配方 ID" },
        reason: { type: "string", description: "可选：交由机主接管说明" },
        ticketId: { type: "string", description: "可选：关联工单号" },
        readOnly: { type: "boolean", description: "可选：只读标志" },
        includeScreenshot: { type: "boolean", description: "可选：要求手机伴侣回传当前画面截图（registerPreview 为 true 时自动开启）" },
        registerPreview: { type: "boolean", description: "可选：将手机回传截图保存至原型目录并注册到原型沙盘（wb_plan preview）" },
        previewLabel: { type: "string", description: "可选：注册到原型沙盘时的可读标签" },
        timeoutMs: { type: "number", description: "可选：等待手机回传超时毫秒（默认 25000，上限 45000）" },
        allowQueueOffline: { type: "boolean", description: "可选：允许设备未轮询上线前预先入队" },
      },
      async execute(args, callCtx) {
        const op = typeof args.op === "string" ? args.op.trim() : "";
        if (!op) throw new Error("wb_mobile 需要非空的 op 参数。");
        if (op === "delegate_errand") {
          return runDelegateErrand(args, callCtx);
        }
        return executeMobileOp(op, args, callCtx);
      },
    });

    const buildCompanionSummary = () => {
      const presence = getPresence();
      const m = presence.manifest;
      const name = m?.name || presence.deviceName || "无线移动伴侣客户端";
      const statusLabel = presence.online ? "在线" : "离线";
      const parts = [`${name}（${statusLabel}）`];
      if (m?.summary) parts.push(`能力简介：${m.summary}`);
      const formatEntry = (x) => {
        if (typeof x === "string") return x;
        if (x && typeof x === "object") return x.name || x.title || x.appName || x.label || x.id || x.packageName || "";
        return "";
      };
      const recipes = Array.isArray(m?.savedRecipes) ? m.savedRecipes.map(formatEntry).filter(Boolean) : [];
      if (recipes.length > 0) parts.push(`已存配方：${recipes.slice(0, 12).join("、")}`);
      const apps = Array.isArray(m?.recentApps) ? m.recentApps.map(formatEntry).filter(Boolean) : [];
      if (apps.length > 0) parts.push(`最近应用：${apps.slice(0, 12).join("、")}`);
      const ops = Array.isArray(m?.ops) && m.ops.length > 0
        ? m.ops
        : Array.isArray(presence.capabilities) ? presence.capabilities : [];
      if (ops.length > 0) parts.push(`可用操作：${ops.slice(0, 24).join(", ")}`);
      parts.push("单步快查可直调 wb_mobile（如 bg_search），多步翻页或长链路 UI 操作请委派轻量隔离角色 worker.errand 执行并只回传结构化摘要，避免原始 UI 树污染主控上下文。");
      return parts.join(" | ");
    };

    chassis.contributeState?.("mobileCompanion", () => {
      const listening = isEntryActiveInHub() && hub.listening;
      const port = activeLanPort();
      const snap = cfgReader.snapshot();
      return {
        contractVersion: 2,
        lanPort: port,
        requestedLanPort: snap.lanPort,
        ...(hub.fallbackFrom && listening ? { lanFallbackFrom: hub.fallbackFrom } : {}),
        lanListening: listening,
        workspaceCount: hub.workspaces.size,
        ...(hub.error && !listening ? { lanError: hub.error } : {}),
        candidateUrls: computeCandidateUrls(port),
        mobileDevice: getPresence(),
        companionSummary: buildCompanionSummary(),
        pendingMobileActions: queue.map((a) => ({ actionId: a.actionId, op: a.op, createdAt: a.createdAt, ...(a.ticketId ? { ticketId: a.ticketId } : {}) })),
        outbound: getOutboundState(),
      };
    });

    const pushRemoteReplyToPhone = async (rec) => {
      if (disposed || chassis.signal.aborted || !rec || typeof rec !== "object") return;
      const snap = cfgReader.snapshot();
      const targetHost = activePhoneHost || snap.companionHost;
      if (!targetHost || !snap.token) return;
      const postOnce = async (host, token) => {
        const res = await requestCompanionJson(host, "POST", "/companion/reply", {
          token,
          body: rec,
          timeoutMs: 4000,
        });
        const status = res?.[HTTP_STATUS_SYM] || 0;
        if (status >= 500 || status === 429) {
          throw new Error(`HTTP ${status}`);
        }
        return res;
      };
      try {
        await postOnce(targetHost, snap.token);
      } catch (err) {
        if (disposed || chassis.signal.aborted) return;
        await new Promise((r) => {
          const t = setTimeout(r, 1500);
          t.unref?.();
        });
        if (disposed || chassis.signal.aborted) return;
        const nextSnap = cfgReader.snapshot();
        const retryHost = activePhoneHost || nextSnap.companionHost || targetHost;
        try {
          await postOnce(retryHost, nextSnap.token || snap.token);
        } catch (retryErr) {
          lastOutboundError = retryErr instanceof Error ? retryErr.message : String(retryErr);
        }
      }
    };

    const offRemoteReply = chassis.on("remote.reply", (rec) => {
      void pushRemoteReplyToPhone(rec);
    });

    const offRemoteApproval = chassis.on("remote.approval", (ev) => {
      if (!ev || typeof ev !== "object" || ev.resolved === true) return;
      void pushProgressToPhone({
        requestId: ev.requestId || "",
        mobileSessionId: ev.mobileSessionId || "default",
        stepText: ev.reason || "⏸️ 电脑端操作需要你确认授权",
        backgroundAppActive,
        appName: currentAppName,
        approvalId: ev.approvalId,
      });
    });

    const offRemoteUpdated = chassis.on("remote.updated", () => {
      if (!disposed) {
        void syncLan();
        if (cfgReader.snapshot().companionHost) scheduleNextOutboundTick(50);
      }
    });

    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      offRemoteReply();
      offRemoteApproval();
      offRemoteUpdated();
      if (outboundTimer) { clearTimeout(outboundTimer); outboundTimer = null; }
      for (const ctrl of activeAbortControllers) {
        try { ctrl.abort(); } catch { /* ignore */ }
      }
      activeAbortControllers.clear();
      if (pollWaiter) { clearTimeout(pollWaiter.timer); pollWaiter.resolve(null); pollWaiter = null; }
      for (const [id, w] of inflight.entries()) {
        clearTimeout(w.timer);
        w.reject(new Error("mobile-companion 正在卸载，手机操作已中断"));
        inflight.delete(id);
      }
      queue.length = 0;
      await syncLan();
      await unregisterFromHub();
    };

    chassis.signal.addEventListener("abort", () => { void dispose(); }, { once: true });
    await syncLan();
    if (!disableOutboundLoop) {
      const initialSnap = cfgReader.snapshot();
      scheduleNextOutboundTick(initialSnap.companionHost ? 50 : 12_000);
    }
    return dispose;
  },
};
