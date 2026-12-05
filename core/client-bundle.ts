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

/** The one line every hash computation normalizes, so build output and disk edits agree. */
export const HASH_PLACEHOLDER = 'var CLIENT_BUNDLE_HASH = "__CLIENT_BUNDLE_HASH__";';
const HASH_LINE_RE = /var CLIENT_BUNDLE_HASH = "[^"]*";/;

export const shortHash = (text: string): string =>
  createHash("sha256").update(String(text), "utf8").digest("hex").slice(0, 12);

/** Canonical text: LF line endings, hash declaration replaced by the fixed placeholder. */
export function normalizeBundleSource(source: string): string {
  return String(source ?? "")
    .replace(/\r\n/g, "\n")
    .replace(HASH_LINE_RE, HASH_PLACEHOLDER);
}

/**
 * The single authoritative bundle hash: sha256 of the whole file with only the hash
 * declaration normalized. Content edits (even a hand-appended comment, no rebuild) change
 * it, and `scripts/build.mjs` injects the same value this function would compute.
 */
export function computeClientBundleHash(source: string): string {
  return shortHash(normalizeBundleSource(source));
}

/** The browser bundle served at `/client-bundle.js`, or null when this package was never built. */
export function readClientBundle(pkgRoot: string): { source: string; hash: string } | null {
  if (typeof pkgRoot !== "string" || !pkgRoot.trim()) return null;
  const file = join(pkgRoot, "client", "index.js");
  if (!existsSync(file)) return null;
  try {
    const source = readFileSync(file, "utf8");
    return { source, hash: computeClientBundleHash(source) };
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
