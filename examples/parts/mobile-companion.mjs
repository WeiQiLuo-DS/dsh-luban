/**
 * 官方单文件热插拔生态零件：无线移动伴侣生态桥（ShellMind 无线伴侣协议）。
 * 放入 `<homeDir>/parts/mobile-companion.mjs` 或 `<workspace>/.workbench/parts/mobile-companion.mjs`
 * 即可零编译热挂载 `worker.errand`、`wb_mobile`、`/remote/ping`、`/remote/mobile/{poll,result}` 与 `:8952` 局域网网关。
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";

const PRESENCE_TTL_MS = 90_000;
const LOCK_KEY = Symbol.for("dsh-workbench-v2.mobile-companion.server-lock");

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
  if (a === 127 || a === 10 || a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return a === 169 && b === 254;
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

function computeCandidateUrls(port) {
  if (!port || port <= 0) return [];
  const ranked = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (!Array.isArray(list)) continue;
    const lower = name.toLowerCase();
    const isVirtual = /vethernet|wsl|hyper-v|docker|vbox|vmware|virtual|loopback|tailscale|tun|tap/.test(lower);
    const isWifi = /wi-?fi|wlan|wireless|无线/.test(lower);
    const isEth = /ethernet|以太网|en0|eth0/.test(lower);
    for (const item of list) {
      if (!item || item.family !== "IPv4" || item.internal || item.address.startsWith("169.254.")) continue;
      let score = 50;
      if (isVirtual) score -= 40;
      if (isWifi) score += 40;
      else if (isEth) score += 25;
      if (item.address.startsWith("192.168.")) score += 10;
      ranked.push({ score, ip: item.address });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip));
  const seen = new Set();
  const urls = [];
  for (const r of ranked) {
    if (seen.has(r.ip)) continue;
    seen.add(r.ip);
    urls.push(`http://${r.ip}:${port}/api/workbench-v2/remote`);
  }
  return urls;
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
      const enabled = typeof envConfig?.enabled === "boolean" ? envConfig.enabled : disk.enabled === true;
      const token = typeof disk.token === "string" ? disk.token.trim() : "";
      return { enabled, token, lanPort };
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

export default {
  id: "mobile-companion",
  name: "无线移动伴侣生态桥",
  summary: "热插拔无线移动伴侣生态：动态注册 worker.errand、开放式 wb_mobile 工具、ShellMind 伴侣路由与局域网 HTTP 网关。",
  async mount(chassis, env) {
    const config = env?.config ?? {};
    const cfgReader = createConfigReader(env.homeDir, config);
    const disableLan = config.disableLanServer === true;

    chassis.registerRole({
      id: "worker.errand",
      category: "worker",
      name: "外勤轻骑",
      icon: "🏃",
      color: "#0ea5e9",
      skipQa: true,
      promptInjection: "你是轻量外勤代理，可通过 wb_mobile 操纵手机副屏执行外勤检索与比价，完成后调 wb_submit 直接结单（免 QA 审核）。",
      tools: {
        allow: ["wb_mobile", "wb_submit", "wb_sync", "wb_vault"],
        deny: ["ask_user_question", "ask_user", "ask_question", "user_questions", "wb_review", "wb_ticket", "wb_plan", "wb_role"],
      },
      knowledgeMounts: ["workbench:capabilities", "workbench:lessons"],
      runtime: { preset: "standard", isolation: "none" },
      workflowSteps: ["读取需求并调用 wb_mobile 操控手机副屏", "提纯结构化结论并调 wb_submit 直接结单"],
      rules: ["遇阻塞通过 wb_sync 上报主控，完成后及时释放资源并调 wb_submit。"],
      qaHint: "外勤轻骑凭结构化结论免 QA 直结。",
    });

    let device = { online: false, guardState: "normal" };
    let lastPollMs = 0;
    const queue = [];
    const inflight = new Map();
    let pollWaiter = null;
    let disposed = false;

    const getPresence = () => {
      const fresh = lastPollMs > 0 && Date.now() - lastPollMs < PRESENCE_TTL_MS;
      return { ...device, online: fresh, ...(device.capabilities ? { capabilities: [...device.capabilities] } : {}) };
    };

    const emitProgress = (summary, data = {}) => {
      try { chassis.timeline.append({ kind: "system", topic: "mobile", actor: "mobile-companion", summary, data }); } catch { /* ignore */ }
      try { chassis.emit("mobile.updated", { ...getPresence(), ...data, at: new Date().toISOString() }); } catch { /* ignore */ }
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

    let lanServer = null;
    let lanListening = false;
    let lanPort = cfgReader.snapshot().lanPort;
    let requestedPort = lanPort;
    let lanError;
    let syncChain = Promise.resolve();

    const stopServer = async () => {
      const srv = lanServer;
      lanServer = null;
      lanListening = false;
      if (!srv) return;
      const p = new Promise((resolve) => {
        try {
          srv.closeAllConnections?.();
          srv.close(() => resolve());
        } catch { resolve(); }
      });
      globalThis[LOCK_KEY] = p;
      await p;
    };

    const syncLan = () => {
      syncChain = syncChain.then(async () => {
        if (disposed) { await stopServer(); return; }
        const snap = cfgReader.snapshot();
        const shouldListen = !disableLan && snap.enabled;
        if (!shouldListen) {
          requestedPort = snap.lanPort;
          lanPort = snap.lanPort;
          lanError = undefined;
          await stopServer();
          return;
        }
        if (lanServer && lanListening && requestedPort === snap.lanPort) return;
        await stopServer();
        const prevLock = globalThis[LOCK_KEY];
        if (prevLock) await prevLock.catch(() => {});

        const srv = http.createServer((req, res) => {
          const peer = req.socket?.remoteAddress ?? req.connection?.remoteAddress;
          if (!isPrivateOrLoopbackPeer(peer)) { sendJson(res, 403, { ok: false, error: "拒绝非局域网/热点私有网段访问。" }); return; }
          res.setHeader("access-control-allow-origin", "*");
          res.setHeader("access-control-allow-headers", "authorization, content-type, x-workbench-remote");
          res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
          if ((req.method || "GET").toUpperCase() === "OPTIONS") { res.statusCode = 204; res.end(); return; }

          const url = new URL(req.url || "/", `http://${req.headers.host || `127.0.0.1:${lanPort}`}`);
          const prefix = "/api/workbench-v2/remote";
          if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
            sendJson(res, 404, { ok: false, error: "无线伴侣网关仅开放 /api/workbench-v2/remote/* 路由。" });
            return;
          }
          const suffix = url.pathname.slice("/api/workbench-v2".length);
          const routes = chassis.getRoutes?.() ?? [];
          let matched = routes.find((r) => r.kind !== "prefix" && r.suffix === suffix);
          if (!matched) {
            matched = routes.find((r) => r.kind === "prefix" && (suffix === r.suffix || suffix.startsWith(`${r.suffix}/`)));
          }
          if (!matched) { sendJson(res, 404, { ok: false, error: `未知远程路由：${suffix}` }); return; }
          Promise.resolve(matched.handler({ req, res, url })).catch((err) => {
            if (!res.writableEnded) sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
          });
        });

        requestedPort = snap.lanPort;
        await new Promise((resolve) => {
          const onError = (err) => {
            srv.off("listening", onListening);
            lanListening = false;
            lanError = err?.code === "EADDRINUSE" ? `端口 ${snap.lanPort} 已被占用` : (err?.message || "启动失败");
            try { srv.close(); } catch { /* ignore */ }
            lanServer = null;
            resolve();
          };
          const onListening = () => {
            srv.off("error", onError);
            const addr = srv.address();
            lanPort = addr && typeof addr === "object" ? addr.port : snap.lanPort;
            lanServer = srv;
            lanListening = true;
            lanError = undefined;
            resolve();
          };
          srv.once("error", onError);
          srv.once("listening", onListening);
          srv.listen(snap.lanPort, "0.0.0.0");
          srv.unref?.();
        });
      }).catch(() => {});
      return syncChain;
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
      sendJson(res, 200, { ok: true, service: "dsh-luban", contractVersion: 2, hostname: hostname(), lanPort, lanListening });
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
      const deviceId = typeof body.deviceId === "string" && body.deviceId.trim() ? body.deviceId.trim() : device.deviceId || "mobile-companion";
      const deviceName = typeof body.deviceName === "string" && body.deviceName.trim() ? body.deviceName.trim() : device.deviceName;
      const caps = Array.isArray(body.capabilities)
        ? body.capabilities.filter((c) => typeof c === "string" && c.trim().length > 0)
        : device.capabilities;
      const wasOnline = getPresence().online;
      lastPollMs = Date.now();
      device = {
        online: true,
        deviceId,
        ...(deviceName ? { deviceName } : {}),
        ...(caps ? { capabilities: caps } : {}),
        guardState: device.guardState,
        lastSeenAt: new Date(lastPollMs).toISOString(),
      };
      if (!wasOnline) emitProgress(`手机伴侣 ${deviceName || deviceId} 已上线就绪`, { deviceId });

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

    chassis.registerTool({
      name: "wb_mobile",
      description: "开放式无线移动伴侣工具（透传任意手机副屏操作与参数，返回结构化结果与截图）。",
      roles: ["coordinator", "worker"],
      parameters: {
        op: { type: "string", description: "任意手机副屏操作指令（如 bg_open / bg_snapshot / bg_act_batch / bg_recipe / bg_handoff_human / bg_close 或自定义扩展 op）", required: true },
        packageName: { type: "string", description: "可选：目标应用包名" },
        steps: { type: "array", description: "可选：批量 UI 操作步骤数组", items: { type: "object", additionalProperties: true } },
        recipeId: { type: "string", description: "可选：经验配方 ID" },
        reason: { type: "string", description: "可选：交由机主接管说明" },
        ticketId: { type: "string", description: "可选：关联工单号" },
        readOnly: { type: "boolean", description: "可选：只读标志" },
        timeoutMs: { type: "number", description: "可选：等待手机回传超时毫秒（默认 25000，上限 45000）" },
        allowQueueOffline: { type: "boolean", description: "可选：允许设备未轮询上线前预先入队" },
      },
      async execute(args, callCtx) {
        const op = typeof args.op === "string" ? args.op.trim() : "";
        if (!op) throw new Error("wb_mobile 需要非空的 op 参数。");
        const presence = getPresence();
        if (!presence.online && !pollWaiter && args.allowQueueOffline !== true) {
          throw new Error("当前无在线的移动伴侣客户端，请先在手机端开启伴侣连接或传 allowQueueOffline: true。");
        }
        const timeoutRaw = typeof args.timeoutMs === "number" ? args.timeoutMs : 25_000;
        const timeoutMs = Math.min(45_000, Math.max(500, Math.floor(timeoutRaw)));
        const ticketId = typeof args.ticketId === "string" && args.ticketId.trim() ? args.ticketId.trim() : undefined;
        const params = { ...args };
        delete params.op;
        delete params.timeoutMs;
        delete params.allowQueueOffline;

        const action = { actionId: `mob-${randomUUID().slice(0, 8)}`, op, params, createdAt: new Date().toISOString(), ...(ticketId ? { ticketId } : {}) };
        emitProgress(`向手机副屏下发 ${op}`, { actionId: action.actionId, op, actor: callCtx?.actor, ...(ticketId ? { ticketId } : {}) });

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
        const { screenshotJpegB64, actionId: _aid, ok: resOk, ...rest } = res ?? {};
        const b64 = typeof screenshotJpegB64 === "string" ? screenshotJpegB64.trim() : "";
        const out = {
          ok: resOk !== false,
          actionId: action.actionId,
          op,
          guardState: typeof res?.guardState === "string" ? res.guardState : device.guardState,
          ...rest,
        };
        if (b64) out.images = [{ mimeType: "image/jpeg", base64: b64 }];
        return out;
      },
    });

    chassis.contributeState?.("mobileCompanion", () => ({
      contractVersion: 2,
      lanPort,
      lanListening,
      ...(lanError ? { lanError } : {}),
      candidateUrls: computeCandidateUrls(lanPort),
      mobileDevice: getPresence(),
      pendingMobileActions: queue.map((a) => ({ actionId: a.actionId, op: a.op, createdAt: a.createdAt, ...(a.ticketId ? { ticketId: a.ticketId } : {}) })),
    }));

    const offRemoteUpdated = chassis.on("remote.updated", () => { void syncLan(); });

    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      offRemoteUpdated();
      if (pollWaiter) { clearTimeout(pollWaiter.timer); pollWaiter.resolve(null); pollWaiter = null; }
      for (const [id, w] of inflight.entries()) {
        clearTimeout(w.timer);
        w.reject(new Error("mobile-companion 正在卸载，手机操作已中断"));
        inflight.delete(id);
      }
      queue.length = 0;
      await stopServer();
    };

    chassis.signal.addEventListener("abort", () => { void dispose(); }, { once: true });
    await syncLan();
    return dispose;
  },
};
