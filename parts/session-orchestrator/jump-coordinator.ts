/**
 * jump-coordinator: route the desktop back to whoever is currently the coordinator.
 * Records the external client window an operator reports, then answers jump requests
 * with internal / external / unbound so the client can switch session or raise a window.
 */
import { execFile } from "node:child_process";

type HttpResLike = { statusCode?: number; setHeader?: (key: string, value: string) => void; end?: (body?: string) => void };
type HttpReqLike = { method?: string; on?: (event: string, fn: (chunk?: unknown) => void) => void };

export interface ClientWindowRecord {
  clientTitle?: string;
  clientPid?: number;
  updatedAt: string;
}

export interface JumpCoordinatorDeps {
  /** engine.snapshot().hostSessionId — the session currently bound as coordinator. */
  getHostSessionId: () => string | undefined;
  disableOsFocus?: boolean;
  /** Injectable for tests: return whether the window was really raised. */
  focusWindow?: (title: string) => Promise<boolean> | boolean;
}

const WINDOW_BY_NAME: Record<string, string> = {
  antigravity: "Antigravity",
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
};

/** Prefer the operator-registered title, else infer a window name from `external:<name>`. */
export function inferClientTitle(sessionId: string, record?: ClientWindowRecord): string {
  const registered = record?.clientTitle?.trim();
  if (registered) return registered;
  const bare = String(sessionId || "").replace(/^external:/, "").trim().toLowerCase();
  for (const key of Object.keys(WINDOW_BY_NAME)) {
    if (bare === key || bare.startsWith(key)) return WINDOW_BY_NAME[key];
  }
  return bare || "外部主控";
}

function sendJson(res: unknown, status: number, body: unknown): void {
  const httpRes = res as HttpResLike;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}

/** Read a small JSON POST body; never throws (a malformed body becomes {}). */
function readJsonBody(req: HttpReqLike): Promise<Record<string, unknown>> {
  return new Promise((resolveBody) => {
    const on = req.on;
    if (typeof on !== "function") { resolveBody({}); return; }
    let raw = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        const parsed = raw ? JSON.parse(raw) : {};
        resolveBody(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {});
      } catch { resolveBody({}); }
    };
    on.call(req, "data", (chunk) => { if (raw.length < 64_000) raw += String(chunk ?? ""); });
    on.call(req, "end", finish);
    on.call(req, "error", finish);
  });
}

function osFocus(title: string): Promise<boolean> {
  const safe = title.replace(/[\r\n\0]/g, " ").trim().slice(0, 80);
  if (!safe) return Promise.resolve(false);
  return new Promise((resolveFocus) => {
    if (process.platform === "win32") {
      const script = "$ws = New-Object -ComObject WScript.Shell; if ($ws.AppActivate($env:WB_JUMP_TITLE)) { exit 0 } else { exit 1 }";
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: 4000, env: { ...process.env, WB_JUMP_TITLE: safe } },
        (err) => resolveFocus(!err),
      );
      return;
    }
    if (process.platform === "darwin") {
      const appleSafe = safe.replace(/["\\]/g, " ");
      execFile("osascript", ["-e", `tell application "${appleSafe}" to activate`], { timeout: 4000 }, (err) => resolveFocus(!err));
      return;
    }
    resolveFocus(false);
  });
}

export function createJumpCoordinatorHandler(deps: JumpCoordinatorDeps) {
  let record: ClientWindowRecord | null = null;

  const shouldSkipOsFocus = (): boolean => Boolean(process.env.VITEST) || deps.disableOsFocus === true;

  const activate = async (title: string): Promise<boolean> => {
    if (typeof deps.focusWindow === "function") {
      try { return Boolean(await deps.focusWindow(title)); } catch { return false; }
    }
    if (shouldSkipOsFocus()) return false;
    try { return await osFocus(title); } catch { return false; }
  };

  return async function jumpCoordinatorRoute(ctx: { req: unknown; res: unknown }): Promise<void> {
    const req = ctx.req as HttpReqLike;
    const method = String(req.method ?? "GET").toUpperCase();
    if (method !== "POST") {
      sendJson(ctx.res, 405, { ok: false, error: `jump-coordinator 只支持 POST，收到 ${method}` });
      return;
    }
    const body = await readJsonBody(req);
    const action = typeof body.action === "string" && body.action.trim() ? body.action.trim() : "jump";

    if (action === "register") {
      const title = typeof body.clientTitle === "string" ? body.clientTitle.trim() : "";
      const pid = typeof body.clientPid === "number" && Number.isFinite(body.clientPid) ? body.clientPid : undefined;
      record = {
        ...(title ? { clientTitle: title } : {}),
        ...(pid !== undefined ? { clientPid: pid } : {}),
        updatedAt: new Date().toISOString(),
      };
      sendJson(ctx.res, 200, { ok: true, registered: record });
      return;
    }
    if (action !== "jump") {
      sendJson(ctx.res, 400, { ok: false, error: `未知 action：${action}` });
      return;
    }

    const coordinatorSessionId = deps.getHostSessionId() || null;
    if (!coordinatorSessionId) {
      sendJson(ctx.res, 200, { ok: true, mode: "unbound", coordinatorSessionId: null, activated: false });
      return;
    }
    if (!coordinatorSessionId.startsWith("external:")) {
      sendJson(ctx.res, 200, { ok: true, mode: "internal", coordinatorSessionId, activated: true });
      return;
    }
    const title = inferClientTitle(coordinatorSessionId, record ?? undefined);
    const activated = await activate(title);
    sendJson(ctx.res, 200, { ok: true, mode: "external", coordinatorSessionId, clientTitle: title, activated });
  };
}
