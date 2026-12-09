/** Process-wide wireless 0.0.0.0:8952 LAN/Hotspot HTTP server (strictly /api/workbench-v2/remote/* only). */
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { isPrivateOrLoopbackPeer, sendJson } from "./auth.ts";

export interface RegisteredRemoteWorkspace {
  workspaceDir: string;
  enabled: boolean;
  dispatch: (suffix: string, req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> | boolean;
}

interface SingletonState {
  server: http.Server | null;
  port: number;
  requestedPort: number;
  listening: boolean;
  error?: string;
  activeWorkspaceDir: string;
  workspaces: Map<string, RegisteredRemoteWorkspace>;
  starting?: Promise<void>;
}

const SINGLETON_KEY = "__dshWorkbenchLanRemoteServer" as const;

function getSingleton(): SingletonState {
  const g = globalThis as unknown as Record<string, SingletonState | undefined>;
  if (!g[SINGLETON_KEY]) {
    g[SINGLETON_KEY] = {
      server: null,
      port: 8952,
      requestedPort: 8952,
      listening: false,
      activeWorkspaceDir: "",
      workspaces: new Map(),
    };
  }
  return g[SINGLETON_KEY]!;
}

export function computeCandidateUrls(port: number): string[] {
  if (!port || port <= 0) return [];
  const ifs = networkInterfaces();
  const ranked: Array<{ score: number; ip: string }> = [];
  for (const [name, list] of Object.entries(ifs)) {
    if (!Array.isArray(list)) continue;
    const lower = name.toLowerCase();
    const isVirtual = /vethernet|wsl|hyper-v|docker|vbox|vmware|virtual|loopback|tailscale|tun|tap/.test(lower);
    const isPhysicalWifi = /wi-?fi|wlan|wireless|无线/.test(lower);
    const isEthernet = /ethernet|以太网|en0|eth0/.test(lower);
    for (const item of list) {
      if (!item || item.family !== "IPv4" || item.internal) continue;
      if (item.address.startsWith("169.254.")) continue;
      let score = 50;
      if (isVirtual) score -= 40;
      if (isPhysicalWifi) score += 40;
      else if (isEthernet) score += 25;
      if (item.address.startsWith("192.168.")) score += 10;
      ranked.push({ score, ip: item.address });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip));
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const r of ranked) {
    if (seen.has(r.ip)) continue;
    seen.add(r.ip);
    urls.push(`http://${r.ip}:${port}/api/workbench-v2/remote`);
  }
  return urls;
}

function writeCors(res: ServerResponse): void {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "authorization, content-type, x-workbench-remote");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
}

function handleLanRequest(st: SingletonState, req: IncomingMessage, res: ServerResponse): void {
  const peer = req.socket?.remoteAddress;
  if (!isPrivateOrLoopbackPeer(peer)) {
    sendJson(res, 403, { ok: false, error: "拒绝非局域网/热点私有网段访问。" });
    return;
  }
  writeCors(res);
  if ((req.method || "GET").toUpperCase() === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }
  const url = new URL(req.url || "/", `http://${req.headers.host || `127.0.0.1:${st.port}`}`);
  const prefix = "/api/workbench-v2/remote";
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    sendJson(res, 404, { ok: false, error: "无线伴侣网关仅开放 /api/workbench-v2/remote/* 路由。" });
    return;
  }
  const suffix = url.pathname.slice("/api/workbench-v2".length);
  const wsParam = url.searchParams.get("workspaceDir")?.trim();
  const target = (wsParam && st.workspaces.get(wsParam)) || st.workspaces.get(st.activeWorkspaceDir) || [...st.workspaces.values()][0];
  if (!target) {
    sendJson(res, 503, { ok: false, error: "工作台远程引擎尚未就绪。" });
    return;
  }
  Promise.resolve(target.dispatch(suffix, req, res, url))
    .then((handled) => {
      if (!handled && !res.writableEnded) {
        sendJson(res, 404, { ok: false, error: `未知远程路由：${suffix}` });
      }
    })
    .catch((err) => {
      if (!res.writableEnded) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
}

async function ensureListening(st: SingletonState, desiredPort: number): Promise<void> {
  if (st.server && st.listening && st.requestedPort === desiredPort) return;
  if (st.starting) return st.starting;
  st.starting = (async () => {
    if (st.server && st.requestedPort !== desiredPort) {
      await stopServer(st);
    }
    if (!st.server) {
      const server = http.createServer((req, res) => handleLanRequest(st, req, res));
      st.server = server;
      st.requestedPort = desiredPort;
      await new Promise<void>((resolve) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.off("listening", onListening);
          st.listening = false;
          st.error = err?.code === "EADDRINUSE" ? `端口 ${desiredPort} 已被其他程序占用` : (err?.message || "启动无线网关失败");
          try { server.close(); } catch { /* ignore */ }
          st.server = null;
          resolve();
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address();
          st.port = addr && typeof addr === "object" ? addr.port : desiredPort;
          st.listening = true;
          st.error = undefined;
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(desiredPort, "0.0.0.0");
        server.unref?.();
      });
    }
  })().finally(() => {
    st.starting = undefined;
  });
  return st.starting;
}

async function stopServer(st: SingletonState): Promise<void> {
  const srv = st.server;
  st.server = null;
  st.listening = false;
  if (!srv) return;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

export async function syncLanRemoteServer(opts: {
  entry: RegisteredRemoteWorkspace;
  lanPort?: number;
  disableLanServer?: boolean;
}): Promise<void> {
  const st = getSingleton();
  st.workspaces.set(opts.entry.workspaceDir, opts.entry);
  if (opts.entry.enabled || !st.activeWorkspaceDir) st.activeWorkspaceDir = opts.entry.workspaceDir;
  const anyEnabled = !opts.disableLanServer && [...st.workspaces.values()].some((w) => w.enabled);
  const desiredPort = typeof opts.lanPort === "number" && Number.isFinite(opts.lanPort) && opts.lanPort >= 0 ? opts.lanPort : 8952;
  if (anyEnabled) {
    await ensureListening(st, desiredPort);
  } else {
    st.requestedPort = desiredPort;
    st.port = desiredPort;
    await stopServer(st);
  }
}

export async function unregisterLanRemoteWorkspace(workspaceDir: string, disableLanServer?: boolean): Promise<void> {
  const st = getSingleton();
  st.workspaces.delete(workspaceDir);
  if (st.activeWorkspaceDir === workspaceDir) {
    st.activeWorkspaceDir = [...st.workspaces.keys()][0] ?? "";
  }
  const anyEnabled = !disableLanServer && [...st.workspaces.values()].some((w) => w.enabled);
  if (!anyEnabled) await stopServer(st);
}

export function getLanServerStatus(): { lanPort: number; lanListening: boolean; lanError?: string; candidateUrls: string[] } {
  const st = getSingleton();
  const port = st.listening ? st.port : st.requestedPort;
  return {
    lanPort: port,
    lanListening: st.listening,
    ...(st.error ? { lanError: st.error } : {}),
    candidateUrls: computeCandidateUrls(port),
  };
}
