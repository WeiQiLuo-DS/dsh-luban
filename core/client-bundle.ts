/**
 * Disk truth for the shipped browser bundle and the static loader shell.
 *
 * Two hashes decide whether a live page can be fixed without a restart:
 *  - `clientBundleHash` describes `client/index.js`; a mismatch means the page runs stale
 *    UI code and can be swapped in place through `client.reload`.
 *  - `shellHash` describes `loader/*.js`; a mismatch means the thin static shell itself
 *    changed and only a process restart can pick it up (never faked).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Matches the hash declaration the built artifact must expose exactly once. */
export const BUNDLE_HASH_RE = /var CLIENT_BUNDLE_HASH = "([0-9a-f]{12})";/;

export const shortHash = (text: string): string =>
  createHash("sha256").update(String(text), "utf8").digest("hex").slice(0, 12);

/** The browser bundle served at `/client-bundle.js`, or null when this package was never built. */
export function readClientBundle(pkgRoot: string): { source: string; hash: string } | null {
  if (typeof pkgRoot !== "string" || !pkgRoot.trim()) return null;
  const file = join(pkgRoot, "client", "index.js");
  if (!existsSync(file)) return null;
  try {
    const source = readFileSync(file, "utf8");
    const match = BUNDLE_HASH_RE.exec(source);
    return { source, hash: match ? match[1] : shortHash(source) };
  } catch {
    return null;
  }
}

/** Hash of the shipped artifact; "" when nothing was built yet (honest, never invented). */
export function readClientBundleHash(pkgRoot: string): string {
  return readClientBundle(pkgRoot)?.hash ?? "";
}

/** Concatenated sha256 of every `loader/*.js` file, i.e. the static shell fingerprint. */
export function computeShellHash(loaderDir: string): string {
  if (typeof loaderDir !== "string" || !loaderDir.trim() || !existsSync(loaderDir)) return "";
  try {
    const files = readdirSync(loaderDir)
      .filter((name) => name.endsWith(".js") && !name.includes(".test."))
      .sort();
    const parts = files.map((name) => {
      const body = readFileSync(join(loaderDir, name), "utf8").replace(/\r\n/g, "\n");
      return `${name}\n${body}`;
    });
    return parts.length ? shortHash(parts.join("\n")) : "";
  } catch {
    return "";
  }
}

/** `shellDirty` is only true when both sides are real and actually differ. */
export function shellIsDirty(bootShellHash: string, diskShellHash: string): boolean {
  return Boolean(bootShellHash) && Boolean(diskShellHash) && bootShellHash !== diskShellHash;
}
