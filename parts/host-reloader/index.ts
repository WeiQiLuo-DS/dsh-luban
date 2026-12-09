/**
 * Part 15 · host-reloader.
 *
 * Owns the last 1% of edits: the static shell. Instead of a full-screen countdown or a forced
 * popup, it arms a silent self-restart, waits for the whole host to be idle and the user's hands
 * to leave the keyboard, then hands the actual kill/relaunch to an external no-steal script.
 * Everything here is observable and refuses loudly instead of guessing.
 */
import type { HttpRouteContext, PartDefinition, ToolParamSpec } from "../../core/contracts.ts";
import { HostReloader } from "./reloader.ts";
import { normalizeReloadMode, type ReloadRequest } from "./types.ts";

interface ReqLike {
  method?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
  socket?: { remoteAddress?: string };
  connection?: { remoteAddress?: string };
  on?: (event: string, fn: () => void) => void;
}

interface ResLike {
  statusCode?: number;
  setHeader?: (name: string, value: string) => void;
  end?: (body?: string) => void;
}

export interface ReloadGate {
  ok: boolean;
  reason?: string;
}

const headerValue = (req: ReqLike, name: string): string => {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = headers[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" ? value.trim() : "";
  }
  return "";
};

const hasHeader = (req: ReqLike, name: string): boolean => {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted && String(headers[key] ?? "").trim() !== "");
};

/** `::1`, `127.0.0.1`, and their IPv4-mapped form are the only peers allowed to write. */
export function isLoopbackPeer(req: ReqLike): boolean {
  const raw = String(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "").trim();
  const addr = raw.replace(/^::ffff:/i, "").toLowerCase();
  return addr === "127.0.0.1" || addr === "::1";
}

/**
 * Write routes are loopback-only, refuse any proxy hop, and require a header a cross-site form
 * cannot send. An Origin, when present, must be same-host as the request.
 */
export function checkReloadAccess(req: ReqLike): ReloadGate {
  if (!isLoopbackPeer(req)) return { ok: false, reason: "remote-not-loopback" };
  for (const proxy of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
    if (hasHeader(req, proxy)) return { ok: false, reason: `proxy-header:${proxy}` };
  }
  if (headerValue(req, "x-workbench-reload") !== "1") return { ok: false, reason: "missing-x-workbench-reload" };
  const origin = headerValue(req, "origin");
  if (origin) {
    if (origin === "null") return { ok: false, reason: "null-origin" };
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return { ok: false, reason: "bad-origin" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "bad-origin" };
    const host = headerValue(req, "host");
    if (!host || parsed.host.toLowerCase() !== host.toLowerCase()) return { ok: false, reason: "cross-origin" };
  }
  return { ok: true };
}

const sendJson = (res: ResLike, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(JSON.stringify(body ?? null));
};

async function readBody(req: ReqLike): Promise<Record<string, unknown>> {
  let text = "";
  if (req.body !== undefined) {
    text = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  } else if (typeof (req as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
    for await (const chunk of req as AsyncIterable<unknown>) {
      text += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    }
  }
  if (!text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

const methodOf = (req: ReqLike): string => String(req?.method ?? "GET").toUpperCase();

/** Build the four route handlers around one live controller (exported for tests). */
export function createReloadRoutes(reloader: HostReloader) {
  const stateRoute = (ctx: HttpRouteContext): void => {
    const req = ctx.req as ReqLike;
    const res = ctx.res as ResLike;
    if (methodOf(req) !== "GET") {
      res.setHeader?.("allow", "GET");
      sendJson(res, 405, { ok: false, error: "method-not-allowed" });
      return;
    }
    sendJson(res, 200, reloader.status());
  };

  const writeRoute = (fn: (body: Record<string, unknown>) => unknown) => async (ctx: HttpRouteContext): Promise<void> => {
    const req = ctx.req as ReqLike;
    const res = ctx.res as ResLike;
    if (methodOf(req) !== "POST") {
      res.setHeader?.("allow", "POST");
      sendJson(res, 405, { ok: false, error: "method-not-allowed" });
      return;
    }
    const gate = checkReloadAccess(req);
    if (!gate.ok) {
      sendJson(res, 403, { ok: false, error: "forbidden", reason: gate.reason });
      return;
    }
    let body: Record<string, unknown> = {};
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid-json-body" });
      return;
    }
    sendJson(res, 200, await fn(body));
  };

  return {
    "/reload/state": stateRoute,
    "/reload": writeRoute((body) => reloader.handle(body as ReloadRequest)),
    "/reload/cancel": writeRoute(() => reloader.cancel()),
    "/reload/activity": writeRoute((body) => {
      const at = Number(body.at);
      return reloader.markActivity(Number.isFinite(at) ? at : undefined);
    }),
  };
}

const PARAMETERS: Record<string, ToolParamSpec> = {
  mode: {
    type: "string",
    description: 'auto（默认：99% 直接原地热换芯，仅外壳变了才静默重启）| hot | restart | status | cancel',
    required: true,
  },
  quietWindowSec: { type: "number", description: "用户键鼠静默窗口秒数（默认 8）" },
  countdownSec: { type: "number", description: "判定全空闲后的倒计时秒数（默认 5）" },
  enableParts: { type: "array", description: "重启恢复时要自动重新启用的零件 ID 列表", items: { type: "string" } },
  dryRun: { type: "boolean", description: "只校验启动计划并写 dryRun 预览，绝不真杀进程/真重启" },
};

export interface ReloadHub {
  controller: HostReloader | null;
}

export const hostReloaderPart: PartDefinition = {
  id: "host-reloader",
  name: "双空闲静默自重启",
  summary:
    "99% 原地热换芯 + 1% 外壳变更的双空闲静默自重启：校验启动计划、等全宿主空闲与用户静默，再交给独立防抢焦点脚本交接续连；dryRun 只预览绝不杀进程。",
  requires: [],
  provides: ["tool:wb_reload", "route:/reload/state", "route:/reload", "route:/reload/cancel", "route:/reload/activity"],
  standalone: true,
  mount(chassis, env) {
    /*
     * Restart is process-wide, so its state must be too. The loader owns one hub object shared by
     * every workspace kernel; a second mount reuses that controller and only re-points its emitter.
     * Otherwise workspace B would show `idle` and be unable to cancel a countdown armed in A.
     */
    const hub = env.config.reloadHub as ReloadHub | undefined;
    const existing = hub?.controller;
    let reloader: HostReloader;
    if (existing && typeof existing.rebindChassis === "function") {
      existing.rebindChassis(chassis);
      reloader = existing;
    } else {
      reloader = new HostReloader({
        workspaceDir: env.workspaceDir,
        homeDir: env.homeDir,
        config: env.config,
        chassis,
      });
      if (hub && typeof hub === "object") hub.controller = reloader;
    }
    chassis.contributeState?.("reloadStatus", () => reloader.status());
    chassis.registerTool({
      name: "wb_reload",
      description:
        "工作台双层热更新与静默重启：auto 默认先原地热换芯，只有静态外壳变更才在双空闲后静默重启；status 查看待命/倒计时，cancel 取消，dryRun 只校验计划。",
      roles: ["coordinator"],
      parameters: PARAMETERS,
      async execute(args) {
        return reloader.handle({
          mode: normalizeReloadMode(args.mode),
          quietWindowSec: typeof args.quietWindowSec === "number" ? args.quietWindowSec : undefined,
          countdownSec: typeof args.countdownSec === "number" ? args.countdownSec : undefined,
          enableParts: Array.isArray(args.enableParts) ? args.enableParts.filter((p): p is string => typeof p === "string") : undefined,
          dryRun: args.dryRun === true,
        });
      },
    });
    const routes = createReloadRoutes(reloader);
    chassis.registerRoute?.("/reload/state", routes["/reload/state"], { kind: "exact" });
    chassis.registerRoute?.("/reload", routes["/reload"], { kind: "exact" });
    chassis.registerRoute?.("/reload/cancel", routes["/reload/cancel"], { kind: "exact" });
    chassis.registerRoute?.("/reload/activity", routes["/reload/activity"], { kind: "exact" });
  },
};
