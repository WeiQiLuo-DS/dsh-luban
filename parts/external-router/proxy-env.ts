/**
 * System proxy resolution & DSH-canonical usage normalization for external ACP/CLI subprocesses.
 * On Windows, Go/Node CLIs spawned from Electron do not read Registry Internet Settings unless
 * HTTP_PROXY/HTTPS_PROXY are present in env, while localhost/127.0.0.1 must always bypass proxy.
 */
import { execFileSync } from "node:child_process";
import type { DshStreamChunk } from "./protocol.ts";

const PROXY_CACHE_KEY = Symbol.for("dsh-workbench-v2.system-proxy-cache");
const PROXY_CACHE_TTL_MS = 60_000;
const LOCAL_BYPASS = ["127.0.0.1", "localhost", "::1"];

type ProxyCacheEntry = { expiresAt: number; proxyUrl: string | null };

function normalizeProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Windows ProxyServer may be "127.0.0.1:7890" or "http=127.0.0.1:7890;https=127.0.0.1:7890"
  let picked = trimmed;
  if (trimmed.includes("=")) {
    const parts = trimmed.split(";").map((s) => s.trim()).filter(Boolean);
    const httpsEntry = parts.find((p) => /^https=/i.test(p));
    const httpEntry = parts.find((p) => /^http=/i.test(p));
    const chosen = httpsEntry ?? httpEntry ?? parts[0] ?? "";
    picked = chosen.replace(/^[a-z]+=/i, "").trim();
  }
  if (!picked) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(picked)) return picked;
  return `http://${picked}`;
}

/** Read Windows Registry HKCU Internet Settings proxy if enabled; cached for 60s. */
export function detectWindowsSystemProxy(): string | null {
  if (process.platform !== "win32") return null;
  const g = globalThis as Record<symbol, ProxyCacheEntry | undefined>;
  const cached = g[PROXY_CACHE_KEY];
  if (cached && Date.now() < cached.expiresAt) return cached.proxyUrl;
  let proxyUrl: string | null = null;
  try {
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const enabledOut = execFileSync("reg", ["query", key, "/v", "ProxyEnable"], {
      timeout: 2000,
      windowsHide: true,
      encoding: "utf8",
    });
    if (/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(enabledOut)) {
      const serverOut = execFileSync("reg", ["query", key, "/v", "ProxyServer"], {
        timeout: 2000,
        windowsHide: true,
        encoding: "utf8",
      });
      const m = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(serverOut);
      if (m?.[1]) proxyUrl = normalizeProxyUrl(m[1]);
    }
  } catch {
    proxyUrl = null;
  }
  g[PROXY_CACHE_KEY] = { expiresAt: Date.now() + PROXY_CACHE_TTL_MS, proxyUrl };
  return proxyUrl;
}

function mergeNoProxy(existing?: string): string {
  const items = new Set(
    String(existing ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  for (const host of LOCAL_BYPASS) items.add(host);
  return [...items].join(",");
}

/** Build child process env inheriting explicit proxy env or Windows system proxy, with localhost bypass. */
export function buildChildProxyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...extra };
  const hasExplicit = Boolean(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy);
  if (!hasExplicit) {
    const sysProxy = detectWindowsSystemProxy();
    if (sysProxy) {
      env.HTTP_PROXY = sysProxy;
      env.HTTPS_PROXY = sysProxy;
      env.http_proxy = sysProxy;
      env.https_proxy = sysProxy;
    }
  }
  const noProxy = mergeNoProxy(env.NO_PROXY || env.no_proxy);
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

/**
 * Normalize ACP usage into DSH token-meter's uncached convention (`pressureFrom = inputTokens + cacheRead + cacheWrite`).
 * Auto-detects inclusive vs already-uncached `inputTokens` via `totalTokens`, and anchors multi-step
 * cumulative sums to ACP's live `usage_update.used` window occupancy so context % stays accurate.
 */
export function normalizeAcpUsage(
  rawUsage: Record<string, unknown> | undefined,
  liveWindowUsedTokens?: number,
): DshStreamChunk["usage"] | null {
  const u = rawUsage && typeof rawUsage === "object" ? rawUsage : {};
  const rawInput = Math.max(0, Math.round(Number(u.inputTokens ?? u.input_tokens ?? 0) || 0));
  const outputTokens = Math.max(0, Math.round(Number(u.outputTokens ?? u.output_tokens ?? 0) || 0));
  const cacheReadTokens = Math.max(0, Math.round(Number(u.cachedReadTokens ?? u.cacheReadTokens ?? 0) || 0));
  const cacheWriteTokens = Math.max(0, Math.round(Number(u.cachedWriteTokens ?? u.cacheWriteTokens ?? 0) || 0));
  const reasoningTokens = Math.max(0, Math.round(Number(u.thoughtTokens ?? u.reasoningTokens ?? 0) || 0));
  const rawTotal = Math.max(0, Math.round(Number(u.totalTokens ?? 0) || 0));
  const liveUsed = Math.max(0, Math.round(Number(liveWindowUsedTokens ?? 0) || 0));
  if (rawInput === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0 && liveUsed === 0) {
    return null;
  }
  const uncachedSum = rawInput + cacheReadTokens + cacheWriteTokens + outputTokens;
  const inclusiveSum = rawInput + outputTokens;
  const isInclusive =
    cacheReadTokens > 0 &&
    rawInput >= cacheReadTokens &&
    (rawTotal === 0 || Math.abs(inclusiveSum - rawTotal) < Math.abs(uncachedSum - rawTotal));
  let inputTokens = isInclusive ? rawInput - cacheReadTokens : rawInput;
  let finalCacheRead = cacheReadTokens;
  let finalCacheWrite = cacheWriteTokens;

  const promptSum = inputTokens + finalCacheRead + finalCacheWrite;
  if (liveUsed > 0) {
    const targetPrompt = Math.max(0, liveUsed - outputTokens);
    if (promptSum === 0 || promptSum > liveUsed * 1.2) {
      finalCacheRead = Math.min(finalCacheRead, targetPrompt);
      finalCacheWrite = Math.min(finalCacheWrite, Math.max(0, targetPrompt - finalCacheRead));
      inputTokens = Math.max(0, targetPrompt - finalCacheRead - finalCacheWrite);
    }
  }
  const totalTokens = inputTokens + finalCacheRead + finalCacheWrite + outputTokens;
  return {
    inputTokens,
    outputTokens,
    ...(finalCacheRead > 0 ? { cacheReadTokens: finalCacheRead } : {}),
    ...(finalCacheWrite > 0 ? { cacheWriteTokens: finalCacheWrite } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens,
  };
}
