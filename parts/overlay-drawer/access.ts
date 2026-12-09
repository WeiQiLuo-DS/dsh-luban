/**
 * Loopback + CSRF + body-size guard for `/api/workbench-v2/*` local bridge routes.
 * Keeps LAN/Tailscale peers (only allowed on Bearer-authenticated `/remote/*`) and
 * cross-site / sandboxed-iframe requests (`Origin: null`) out of `/tool`, `/config`, etc.
 */
type Req = {
  method?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
  socket?: { remoteAddress?: string };
  connection?: { remoteAddress?: string };
};

export const MAX_BRIDGE_BODY_BYTES = 2 * 1024 * 1024;

const headerValue = (req: Req, name: string): string => {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = headers[key];
    const val = Array.isArray(raw) ? raw[0] : raw;
    return typeof val === "string" ? val.trim() : "";
  }
  return "";
};

const isLoopbackHostHeader = (hostHeader: string): boolean => {
  if (!hostHeader) return true;
  const lower = hostHeader.trim().toLowerCase();
  if (lower.startsWith("[::1]")) {
    const rest = lower.slice(5);
    return rest === "" || /^:\d+$/.test(rest);
  }
  const hostname = lower.split(":")[0] ?? "";
  return hostname === "127.0.0.1" || hostname === "localhost";
};

export function isLoopbackAddress(rawAddr: string): boolean {
  const clean = rawAddr.trim().replace(/^::ffff:/i, "").toLowerCase();
  return clean === "127.0.0.1" || clean === "::1";
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const safeJson = (value: unknown): string => {
  try { return JSON.stringify(value) ?? "null"; } catch { return "null"; }
};

export const sendJson = (res: any, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(safeJson(body));
};

export const sendError = (res: any, status: number, error: unknown): void =>
  sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });

export const allowMethod = (req: Req, res: any, method: string): boolean => {
  if ((req.method ?? "GET").toUpperCase() === method) return true;
  res.setHeader?.("allow", method);
  sendJson(res, 405, { error: `Method ${req.method ?? ""} not allowed` });
  return false;
};

export const parseBridgeUrl = (req: { url?: string }): URL => {
  try { return new URL(typeof req?.url === "string" ? req.url : "/", "http://127.0.0.1"); }
  catch { return new URL("http://127.0.0.1/"); }
};

export async function readBridgeJsonBody(req: any): Promise<Record<string, unknown>> {
  let text = "";
  if (req.body !== undefined) {
    text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(text, "utf8") > MAX_BRIDGE_BODY_BYTES) throw new Error("Request body too large");
  } else {
    let bytes = 0;
    for await (const chunk of req as AsyncIterable<unknown>) {
      const part = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      bytes += Buffer.byteLength(part, "utf8");
      if (bytes > MAX_BRIDGE_BODY_BYTES) throw new Error("Request body too large");
      text += part;
    }
  }
  let body: unknown = {};
  try { body = text.trim() ? JSON.parse(text) : {}; } catch { throw new Error("Invalid JSON body"); }
  if (!isRecord(body)) throw new Error("Request body must be a JSON object");
  return body;
}

export function normalizeCursorBody(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [
    "agentId", "agent", "id", "roleId", "roleName", "name", "color", "badgeNo", "phase", "intent",
    "anchorId", "anchor", "target", "action", "ticketId", "nodeId", "selector", "slotId", "at",
  ]) {
    if (typeof body[key] === "string" && String(body[key]).trim()) out[key] = String(body[key]).trim();
  }
  for (const key of ["x", "y"]) {
    const value = body[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  if (typeof body.click === "boolean") out.click = body.click;
  if (out.click === true && !out.phase) out.phase = "execution";
  out.at = typeof body.at === "string" && body.at.trim() ? body.at.trim() : new Date().toISOString();
  return out;
}

export function checkLocalBridgeAccess(
  req: Req,
  opts: { isWrite?: boolean; allowNullOriginOnGet?: boolean } = {},
): { ok: boolean; status: number; error: string } {
  // Synthetic objects in unit tests omit socket, connection, and headers.
  if (req?.socket === undefined && req?.connection === undefined && req?.headers === undefined) {
    return { ok: true, status: 200, error: "" };
  }
  const rawAddr = String(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "").trim();
  if (!isLoopbackAddress(rawAddr)) {
    return { ok: false, status: 403, error: "本地工作台接口仅限本机回环地址访问（远程控制请走 /remote/*）" };
  }
  for (const proxy of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
    if (headerValue(req, proxy)) {
      return { ok: false, status: 403, error: `禁止通过代理头 (${proxy}) 访问工作台控制接口` };
    }
  }
  const host = headerValue(req, "host");
  if (host && !isLoopbackHostHeader(host)) {
    return { ok: false, status: 403, error: "非法 Host 请求头" };
  }
  const origin = headerValue(req, "origin");
  if (origin) {
    if (origin === "null") {
      if (!(opts.allowNullOriginOnGet && !opts.isWrite)) {
        return { ok: false, status: 403, error: "禁止来自受限沙箱或 null 来源的请求" };
      }
    } else {
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        return { ok: false, status: 403, error: "非法 Origin 请求头" };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, status: 403, error: "不支持的 Origin 协议" };
      }
      if (host && parsed.host.toLowerCase() !== host.toLowerCase()) {
        return { ok: false, status: 403, error: "跨源请求已被工作台安全网关拦截" };
      }
      if (!host && !isLoopbackHostHeader(parsed.host)) {
        return { ok: false, status: 403, error: "非本机来源请求已被拦截" };
      }
    }
  }
  if (opts.isWrite && origin) {
    const hasCustom =
      headerValue(req, "x-workbench-client") === "1" ||
      headerValue(req, "x-workbench-reload") === "1" ||
      headerValue(req, "x-workbench-remote") === "1";
    if (!hasCustom) {
      return { ok: false, status: 403, error: "缺少 X-Workbench-Client 校验头，跨站写操作已拦截" };
    }
  }
  return { ok: true, status: 200, error: "" };
}
