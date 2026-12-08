import type { RegisteredRoute } from "../../core/contracts.ts";

/** Browser bridge prefix shared by the overlay client and the host backend. */
export const API_PREFIX = "/api/workbench-v2";

type Listener = (event: string, payload: unknown, workspaceKey?: string) => void;
type Req = any;
type Res = any;
export type WebServer = {
  register: (route: { kind: "exact" | "prefix"; path: string; handler: (req: Req, res: Res) => unknown }) => unknown;
  tapIndex?: (transform: (html: string) => string) => unknown;
};

export type BridgeDeps = {
  getState: (req?: Req, url?: URL) => unknown | Promise<unknown>;
  handleSurface: (body: Record<string, unknown>, req?: Req, url?: URL) => unknown | Promise<unknown>;
  listParts: (req?: Req, url?: URL) => unknown | Promise<unknown>;
  onEvent: any;
  resolveWorkspaceKey?: (url: URL) => string;
  signal?: AbortSignal;
  onClientsChanged?: (count: number) => void;
  togglePart?: (body: Record<string, unknown>, req?: Req, url?: URL) => unknown | Promise<unknown>;
  getConfig?: (req?: Req, url?: URL) => unknown | Promise<unknown>;
  updateConfig?: (body: Record<string, unknown>, req?: Req, url?: URL) => unknown | Promise<unknown>;
  refreshModels?: (body: Record<string, unknown>, req?: Req, url?: URL) => unknown | Promise<unknown>;
  bindProject?: (body: Record<string, unknown>, req?: Req, url?: URL) => unknown | Promise<unknown>;
  invokeTool?: (body: Record<string, unknown>, req?: Req, url?: URL) => unknown | Promise<unknown>;
  /** Emit one workbench event on the chassis serving the request (used by POST /cursor). */
  emitEvent?: (event: string, payload: unknown, url?: URL) => unknown;
  /** Disk truth for the browser bundle; served verbatim at GET /client-bundle.js. */
  clientBundle?: () => { source: string; hash?: string } | string | null;
  /** Disk hash of the shipped bundle, attached to /state so a stale page can self-heal. */
  getClientBundleHash?: () => string;
  /** Human-triggered reload entry (POST /reload): status / hot / restart / cancel. */
  reloadHost?: (body: Record<string, unknown>, req?: Req, url?: URL) => unknown | Promise<unknown>;
  /** Dynamic part-contributed routes mounted under API_PREFIX + suffix (e.g. /preview). */
  extraRoutes?: () => RegisteredRoute[];
};

/** Whitelist a pointer payload so external QA scripts cannot smuggle arbitrary event fields. */
const normalizeCursorBody = (body: Record<string, unknown>): Record<string, unknown> => {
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
};

const ALL_SSE_EVENTS = [
  "surface.changed",
  "surface.cursor",
  "surface.draft",
  "agent.cursor",
  "ticket.draft.field",
  "agent.sync",
  "plan.drafted",
  "blueprint.updated",
  "preview.updated",
  "preview.approved",
  "ticket.dispatched",
  "ticket.released",
  "ticket.submitted",
  "ticket.reworked",
  "ticket.intervene",
  "question.opened",
  "question.resolved",
  "worktree.merged",
  "worktree.conflict",
  "qa.reviewed",
  "session.bound",
  "session.spawned",
  "session.failed",
  "role.updated",
  "client.reload",
  "reload.status", "reload.recovered", "remote.updated", "remote.notify", "coordinator.reincarnated",
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const json = (value: unknown): string => {
  try { return JSON.stringify(value) ?? "null"; } catch { return "null"; }
};

const sendJson = (res: Res, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(json(body));
};

const sendError = (res: Res, status: number, error: unknown): void =>
  sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });

const allow = (req: Req, res: Res, method: string): boolean => {
  if ((req.method ?? "GET").toUpperCase() === method) return true;
  res.setHeader?.("allow", method);
  sendJson(res, 405, { error: `Method ${req.method ?? ""} not allowed` });
  return false;
};

const toText = (chunk: unknown): string =>
  typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");

async function readJsonBody(req: Req): Promise<Record<string, unknown>> {
  let text = "";
  if (req.body !== undefined) text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  else for await (const chunk of req as AsyncIterable<unknown>) text += toText(chunk);
  let body: unknown = {};
  try { body = text.trim() ? JSON.parse(text) : {}; } catch { throw new Error("Invalid JSON body"); }
  if (!isRecord(body)) throw new Error("Request body must be a JSON object");
  return body;
}

const parseUrl = (req: Req): URL => {
  try { return new URL(typeof req?.url === "string" ? req.url : "/", "http://127.0.0.1"); }
  catch { return new URL("http://127.0.0.1/"); }
};

const apiScript = (html: string): string => {
  const script = `<script>window.__DSH_WORKBENCH_V2_API__ = "${API_PREFIX}";</script>`;
  if (html.includes("__DSH_WORKBENCH_V2_API__")) return html;
  const head = html.search(/<\/head>/i);
  return head < 0 ? script + html : html.slice(0, head) + script + html.slice(head);
};

/** Register the JSON + SSE overlay, dynamic part routes, and human control routes on DSH webServer. */
export function mountWebServerBridge(
  webServer: WebServer,
  deps: BridgeDeps,
): { paths: string[]; dispose: () => void } {
  if (typeof webServer?.register !== "function") {
    throw new TypeError("mountWebServerBridge requires webServer.register");
  }
  const clients = new Map<Res, { wsKey: string; isCoordinator: boolean }>();
  const disposers: Array<() => void> = [];
  let unsubscribe: (() => void) | void;
  let stopped = false;

  const isCoordinatorWatching = (wsKey: string): boolean => {
    for (const c of clients.values()) {
      if (c.isCoordinator && (!wsKey || !c.wsKey || c.wsKey === wsKey)) return true;
    }
    return false;
  };

  const computeOnline = (raw: unknown, wsKey: string): { coordinatorWatching: boolean; coordinatorOnline: boolean } => {
    const rec = isRecord(raw) ? raw : {};
    const watching = isCoordinatorWatching(wsKey);
    const hasCoordId = typeof rec.coordinatorSessionId === "string" && rec.coordinatorSessionId.trim().length > 0;
    let hasNative = hasCoordId && !String(rec.coordinatorSessionId).trim().startsWith("external:");
    if (!hasCoordId && isRecord(rec.sessions)) {
      hasNative = Object.entries(rec.sessions).some(([sid, b]) =>
        isRecord(b) && b.roleId === "coordinator" && !sid.startsWith("external:"));
    }
    return { coordinatorWatching: watching, coordinatorOnline: watching || hasNative };
  };

  const broadcastPresence = (wsKey: string): void => {
    const watching = isCoordinatorWatching(wsKey);
    const frame = `event: coordinator.presence\ndata: ${json({ event: "coordinator.presence", coordinatorWatching: watching, coordinatorOnline: watching })}\n\n`;
    for (const [client, meta] of clients.entries()) {
      if (meta.isCoordinator) continue;
      if (wsKey && meta.wsKey && wsKey !== meta.wsKey) continue;
      client.write?.(frame);
    }
  };

  const notifyCount = () => {
    let uiCount = 0;
    for (const c of clients.values()) if (!c.isCoordinator) uiCount += 1;
    try { deps.onClientsChanged?.(uiCount); } catch { /* ignore */ }
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    deps.signal?.removeEventListener("abort", stop);
    if (typeof unsubscribe === "function") unsubscribe();
    unsubscribe = undefined;
    for (const client of clients.keys()) client.end?.();
    clients.clear();
    notifyCount();
  };
  if (deps.signal?.aborted) stop();
  else deps.signal?.addEventListener("abort", stop, { once: true });

  const subscribe = (listener: Listener): (() => void) | void => {
    if (deps.onEvent.length >= 2) {
      const offs = ALL_SSE_EVENTS.map((name) => deps.onEvent(name, (payload: unknown) => listener(name, payload)));
      return () => { for (const off of offs) if (typeof off === "function") (off as () => void)(); };
    }
    return deps.onEvent(listener);
  };

  const ensureEvents = (): void => {
    if (unsubscribe || stopped) return;
    unsubscribe = subscribe((event, payload, eventWsKey) => {
      const name = event.replace(/[^a-zA-Z0-9_.-]/g, "") || "message";
      const data = isRecord(payload) && typeof payload.event !== "string" ? { event: name, ...payload } : payload;
      const frame = `event: ${name}\ndata: ${json(data)}\n\n`;
      for (const [client, meta] of clients.entries()) {
        if (eventWsKey && meta.wsKey && eventWsKey !== meta.wsKey) continue;
        client.write?.(frame);
      }
    });
  };

  const postRoute = (fn?: (body: Record<string, unknown>, req?: Req, url?: URL) => unknown | Promise<unknown>) =>
    async (req: Req, res: Res) => {
      if (!allow(req, res, "POST")) return;
      if (!fn) { sendError(res, 501, "Handler not configured"); return; }
      sendJson(res, 200, (await fn(await readJsonBody(req), req, parseUrl(req))) ?? { ok: true });
    };

  const eventsHandler = (req: Req, res: Res): void => {
    if (!allow(req, res, "GET")) return;
    res.statusCode = 200;
    res.setHeader?.("content-type", "text/event-stream; charset=utf-8");
    res.setHeader?.("cache-control", "no-cache, no-transform");
    res.setHeader?.("connection", "keep-alive");
    if (stopped) { res.end?.(); return; }
    const url = parseUrl(req);
    const wsKey = deps.resolveWorkspaceKey ? deps.resolveWorkspaceKey(url) : "";
    const isCoordinator = url.searchParams.get("role") === "coordinator";
    clients.set(res, { wsKey, isCoordinator });
    notifyCount();
    res.write?.("retry: 1000\n\n");
    ensureEvents();
    if (isCoordinator) broadcastPresence(wsKey);
    const drop = (): void => {
      const prev = clients.get(res);
      if (!clients.delete(res)) return;
      notifyCount();
      if (prev?.isCoordinator) broadcastPresence(prev.wsKey);
    };
    req.on?.("close", drop);
    res.on?.("close", drop);
  };

  const configHandler = async (req: Req, res: Res): Promise<void> => {
    const m = (req.method ?? "GET").toUpperCase();
    const url = parseUrl(req);
    if (m === "GET") { sendJson(res, 200, deps.getConfig ? await deps.getConfig(req, url) : {}); return; }
    if (m === "POST") {
      if (!deps.updateConfig) { sendError(res, 501, "Config update not configured"); return; }
      sendJson(res, 200, (await deps.updateConfig(await readJsonBody(req), req, url)) ?? { ok: true });
      return;
    }
    res.setHeader?.("allow", "GET, POST");
    sendJson(res, 405, { error: `Method ${m} not allowed` });
  };

  const entries: Array<[string, (req: Req, res: Res) => unknown, "exact" | "prefix"]> = [
    ["/state", async (req, res) => {
      if (!allow(req, res, "GET")) return;
      const url = parseUrl(req);
      const wsKey = deps.resolveWorkspaceKey ? deps.resolveWorkspaceKey(url) : "";
      const raw = await deps.getState(req, url);
      const body = isRecord(raw) ? { ...raw, ...computeOnline(raw, wsKey) } : raw;
      // Disk truth: a page whose CLIENT_BUNDLE_HASH differs from this swaps itself in place.
      const clientHash = typeof deps.getClientBundleHash === "function" ? deps.getClientBundleHash() : "";
      if (isRecord(body) && clientHash) body.clientBundleHash = clientHash;
      sendJson(res, 200, body);
    }, "exact"],
    ["/parts", async (req, res) => { if (allow(req, res, "GET")) sendJson(res, 200, await deps.listParts(req, parseUrl(req))); }, "exact"],
    ["/surface", postRoute(deps.handleSurface), "exact"],
    ["/events", eventsHandler, "exact"],
    ["/parts/toggle", postRoute(deps.togglePart), "exact"],
    ["/config", configHandler, "exact"],
    ["/refresh-models", postRoute(deps.refreshModels), "exact"],
    ["/bind", postRoute(deps.bindProject), "exact"],
    ["/tool", postRoute(deps.invokeTool), "exact"],
    ["/cursor", postRoute((body, _req, url) => {
      if (typeof deps.emitEvent !== "function") return { ok: false, error: "Cursor channel not configured" };
      const payload = normalizeCursorBody(body);
      deps.emitEvent("agent.cursor", payload, url);
      return { ok: true };
    }), "exact"],
    ["/client-bundle.js", (req: Req, res: Res) => {
      if (!allow(req, res, "GET")) return;
      const bundle = typeof deps.clientBundle === "function" ? deps.clientBundle() : null;
      const source = typeof bundle === "string" ? bundle : bundle && typeof bundle.source === "string" ? bundle.source : "";
      const hash = bundle && typeof bundle === "object" && typeof bundle.hash === "string" ? bundle.hash : "";
      if (!source) { sendError(res, 404, "client bundle not built"); return; }
      res.statusCode = 200;
      res.setHeader?.("content-type", "application/javascript; charset=utf-8");
      res.setHeader?.("cache-control", "no-store");
      if (hash) res.setHeader?.("x-workbench-client-hash", hash);
      res.end?.(source);
    }, "exact"],
    ["/reload", postRoute(deps.reloadHost), "exact"],
  ];

  const reserved = new Set(entries.map(([s]) => s));
  /* A hot-reloadable part may take over `/reload`: the built-in handler is only the honest
     fallback for builds where host-reloader is not mounted (e.g. the part was disabled). */
  const OVERRIDABLE = new Set(["/reload"]);
  for (const route of deps.extraRoutes?.() ?? []) {
    const suffix = route.suffix.startsWith("/") ? route.suffix : `/${route.suffix}`;
    const kind: "exact" | "prefix" = route.kind === "prefix" ? "prefix" : "exact";
    const handler = (req: Req, res: Res): unknown => route.handler({ req, res, url: parseUrl(req) });
    if (reserved.has(suffix)) {
      if (!OVERRIDABLE.has(suffix)) continue;
      const index = entries.findIndex(([existing]) => existing === suffix);
      if (index >= 0) entries[index] = [suffix, handler, kind];
      continue;
    }
    reserved.add(suffix);
    entries.push([suffix, handler, kind]);
  }

  for (const [suffix, handler, kind] of entries) {
    const wrapped = async (req: Req, res: Res): Promise<void> => {
      try { await handler(req, res); } catch (error) { sendError(res, 400, error); }
    };
    const result = webServer.register({ kind, path: `${API_PREFIX}${suffix}`, handler: wrapped });
    if (typeof result === "function") disposers.push(result as () => void);
  }
  if (typeof webServer.tapIndex === "function") webServer.tapIndex(apiScript);

  return {
    paths: entries.map(([suffix]) => `${API_PREFIX}${suffix}`),
    dispose: () => {
      stop();
      for (const dispose of disposers) dispose();
      disposers.length = 0;
    },
  };
}
