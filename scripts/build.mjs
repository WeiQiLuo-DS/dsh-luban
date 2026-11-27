import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const distDir = join(root, "dist");
const releaseId = `v${Date.now()}`;
const releaseDir = join(distDir, "releases", releaseId);
const outfile = join(releaseDir, "kernel.mjs");
mkdirSync(releaseDir, { recursive: true });

await build({
  entryPoints: [join(root, "core", "entry.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outfile,
  external: ["node:*"],
});

const activeFile = join(distDir, "active.json");
const prevPtr = existsSync(activeFile) ? JSON.parse(readFileSync(activeFile, "utf8")) : {};
const nextPtr = {
  current: `releases/${releaseId}/kernel.mjs`,
  prev: prevPtr.current ?? null,
};
const tmp = `${activeFile}.tmp`;
writeFileSync(tmp, JSON.stringify(nextPtr, null, 2) + "\n", "utf8");
renameSync(tmp, activeFile);

console.log(`Built kernel release: ${nextPtr.current} (prev: ${nextPtr.prev ?? "none"})`);
