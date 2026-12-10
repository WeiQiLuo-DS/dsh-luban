/** Zero-click lazy companion drop-in activation and /remote/mobile/* prefix delegation. */
import { join } from "node:path";
import type { HttpRouteContext } from "../../core/contracts.ts";
import { checkRemoteAccess, readJsonBody, sendJson, type ReqLike, type ResLike, type RouterDeps } from "./auth.ts";
import { seedRemoteAdapterExample } from "./guide.ts";

const DROPIN_SYMBOL = Symbol.for("dsh-workbench-v2.dropin-parts");
type DropinBridge = { list?: () => Array<{ id: string; status: string }>; rescan?: () => Promise<unknown> };

export interface EnsureCompanionResult {
  ok: boolean;
  mounted: boolean;
  newlyInstalled: boolean;
  disabled?: boolean;
  written?: string[];
  skipped?: string[];
  targetDir?: string;
  nextStep?: string;
  error?: string;
}

const inflightByChassis = new WeakMap<object, Promise<EnsureCompanionResult>>();
const isCompanionMounted = (deps: RouterDeps): boolean => deps.chassis.getTools().some((t) => t.name === "wb_mobile");

async function runEnsureCompanion(deps: RouterDeps, opts?: { force?: boolean; targetDir?: string }): Promise<EnsureCompanionResult> {
  const force = opts?.force === true;
  if (!force && isCompanionMounted(deps)) return { ok: true, mounted: true, newlyInstalled: false };
  const dropin = (deps.chassis as unknown as Record<symbol, DropinBridge | undefined>)[DROPIN_SYMBOL];
  if (dropin?.list?.().some((p) => p.id === "mobile-companion" && p.status === "disabled")) {
    return { ok: false, mounted: false, newlyInstalled: false, disabled: true };
  }
  const targetDir = opts?.targetDir || join(deps.homeDir, "parts");
  let seedRes: ReturnType<typeof seedRemoteAdapterExample>;
  try {
    seedRes = seedRemoteAdapterExample({ targetDir, template: "companion", force, pkgRoot: deps.pkgRoot });
  } catch (err) {
    return { ok: false, mounted: false, newlyInstalled: false, error: err instanceof Error ? err.message : String(err) };
  }
  await dropin?.rescan?.();
  return { ok: true, mounted: isCompanionMounted(deps), newlyInstalled: seedRes.written.length > 0, ...seedRes };
}

export function ensureCompanionMounted(
  deps: RouterDeps,
  opts?: { force?: boolean; targetDir?: string },
): Promise<EnsureCompanionResult> {
  const existing = inflightByChassis.get(deps.chassis);
  if (existing && !opts?.force) return existing;
  const promise = (async () => {
    if (existing) await existing.catch(() => {});
    return runEnsureCompanion(deps, opts);
  })().finally(() => {
    if (inflightByChassis.get(deps.chassis) === promise) inflightByChassis.delete(deps.chassis);
  });
  inflightByChassis.set(deps.chassis, promise);
  return promise;
}

export function registerLazyMobilePrefix(deps: RouterDeps): void {
  deps.chassis.registerRoute?.(
    "/remote/mobile",
    async (ctx: HttpRouteContext) => {
      const req = ctx.req as ReqLike;
      const res = ctx.res as ResLike;
      const pathname = ctx.url?.pathname ?? "";
      const tail = pathname.startsWith("/api/workbench-v2") ? pathname.slice("/api/workbench-v2".length) : pathname;
      const findExact = () => (deps.chassis.getRoutes?.() ?? []).find((r) => r.kind !== "prefix" && r.suffix === tail);

      const existing = findExact();
      if (existing) { await existing.handler(ctx); return; }
      if (String(req?.method ?? "GET").toUpperCase() === "OPTIONS") {
        res.statusCode = 204;
        res.setHeader?.("access-control-allow-origin", "*");
        res.setHeader?.("access-control-allow-headers", "authorization, content-type, x-workbench-remote");
        res.setHeader?.("access-control-allow-methods", "GET, POST, OPTIONS");
        res.end?.();
        return;
      }
      const gate = checkRemoteAccess(req, deps.store);
      if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
      const mountRes = await ensureCompanionMounted(deps);
      const mounted = findExact();
      if (mounted) { await mounted.handler(ctx); return; }
      sendJson(res, 404, {
        ok: false,
        error: mountRes.disabled
          ? "无线移动伴侣零件已被手动禁用（mobile-companion: disabled）。"
          : mountRes.error || `未找到移动伴侣路由 ${tail}。`,
      });
    },
    { kind: "prefix" },
  );

  deps.chassis.registerRoute?.("/remote/companion/install", async (ctx: HttpRouteContext) => {
    const req = ctx.req as ReqLike;
    const res = ctx.res as ResLike;
    if (String(req?.method ?? "GET").toUpperCase() !== "POST") {
      res.setHeader?.("allow", "POST");
      sendJson(res, 405, { ok: false, error: "请求方式不对，请使用 POST。" });
      return;
    }
    const gate = checkRemoteAccess(req, deps.store, { loopbackOnly: true });
    if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
    let body: Record<string, unknown> = {};
    try { body = await readJsonBody(req); } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "请求体不是合法 JSON" });
      return;
    }
    const targetDir = body.scope === "workspace" ? join(deps.workspaceDir, ".workbench", "parts") : join(deps.homeDir, "parts");
    const out = await ensureCompanionMounted(deps, { force: body.force !== false, targetDir });
    sendJson(res, out.ok ? 200 : 500, out);
  });
}
