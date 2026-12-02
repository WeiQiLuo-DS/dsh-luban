/**
 * System proxy resolution & DSH-canonical usage normalization for external ACP subprocesses.
 * On Windows/macOS, CLIs spawned from Electron may lack HTTP_PROXY/HTTPS_PROXY in env,
 * while localhost/127.0.0.1 must always bypass proxy.
 */
import { execFileSync } from "node:child_process";
import type { DshStreamChunk } from "./protocol.ts";

const LOCAL_BYPASS = ["127.0.0.1", "localhost", "::1"];

let cachedSystemProxy: { resolved: true; proxyUrl: string | null } | null = null;

function normalizeProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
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

function parseDarwinScutilProxy(out: string): string | null {
  const pick = (enableKey: string, hostKey: string, portKey: string): string | null => {
    if (!new RegExp(`${enableKey}\\s*:\\s*1\\b`).test(out)) return null;
    const host = new RegExp(`${hostKey}\\s*:\\s*(\\S+)`).exec(out)?.[1];
    if (!host) return null;
    const port = new RegExp(`${portKey}\\s*:\\s*(\\d+)`).exec(out)?.[1];
    return normalizeProxyUrl(port ? `${host}:${port}` : host);
  };
  return pick("HTTPSEnable", "HTTPSProxy", "HTTPSPort") ?? pick("HTTPEnable", "HTTPProxy", "HTTPPort");
}

/** Detect OS system proxy once per process (Windows Registry or macOS `scutil --proxy`). */
export function detectSystemProxy(): string | null {
  if (cachedSystemProxy) return cachedSystemProxy.proxyUrl;
  let proxyUrl: string | null = null;
  try {
    if (process.platform === "win32") {
      const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
      const out = execFileSync("reg", ["query", key], {
        timeout: 2000,
        windowsHide: true,
        encoding: "utf8",
      });
      if (/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(out)) {
        const m = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(out);
        if (m?.[1]) proxyUrl = normalizeProxyUrl(m[1]);
      }
    } else if (process.platform === "darwin") {
      const out = execFileSync("scutil", ["--proxy"], {
        timeout: 2000,
        encoding: "utf8",
      });
      proxyUrl = parseDarwinScutilProxy(out);
    }
  } catch {
    proxyUrl = null;
  }
  cachedSystemProxy = { resolved: true, proxyUrl };
  return proxyUrl;
}

/** @deprecated Use `detectSystemProxy()` directly. */
export function detectWindowsSystemProxy(): string | null {
  return process.platform === "win32" ? detectSystemProxy() : null;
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

/** Build child process env inheriting explicit proxy env or cached OS system proxy, with localhost bypass. */
export function buildChildProxyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...extra };
  const hasExplicit = Boolean(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy);
  if (!hasExplicit) {
    const sysProxy = detectSystemProxy();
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
    if (promptSum === 0 || promptSum > liveUsed) {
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
