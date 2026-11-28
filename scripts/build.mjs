import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

const bootPy = join(root, "parts", "python-runtime", "boot.py");
if (existsSync(bootPy)) copyFileSync(bootPy, join(releaseDir, "boot.py"));

const { assertClassicScript, bundleClientSource } = await import("../parts/virtual-cursors/client/bundle.mjs");
const clientSource = bundleClientSource();
assertClassicScript(clientSource);
mkdirSync(join(root, "client"), { recursive: true });
writeFileSync(join(root, "client", "index.js"), clientSource, "utf8");

// Auto-generate parts-manifest.json directly from mounted parts & tools (single source of truth)
const mod = await import(`${pathToFileURL(outfile).href}?manifest=${Date.now()}`);
if (Array.isArray(mod.ALL_PARTS) && typeof mod.bootKernel === "function") {
  const probeDir = join(tmpdir(), `wb-v2-manifest-${Date.now()}`);
  const k = await mod.bootKernel({ workspaceDir: probeDir, homeDir: probeDir });
  const toolOwner = new Map();
  for (const p of mod.ALL_PARTS) {
    for (const prov of p.provides ?? []) {
      if (typeof prov === "string" && prov.startsWith("tool:")) toolOwner.set(prov.slice(5), p.id);
    }
  }
  const tools = k.getChassis().getTools().map((t) => ({
    name: t.name,
    partId: toolOwner.get(t.name) ?? "",
    description: t.description,
    roles: t.roles,
    parameters: t.parameters,
  }));
  await k.dispose();
  const manifest = {
    schemaVersion: 1,
    generatedFrom: "core/entry.ts",
    parts: mod.ALL_PARTS.map((p) => ({
      id: p.id,
      name: p.name,
      summary: p.summary,
      requires: p.requires,
      provides: p.provides,
      standalone: p.standalone,
      path: `parts/${p.id}`,
    })),
    tools,
  };
  writeFileSync(join(root, "parts-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
}

const activeFile = join(distDir, "active.json");
const prevPtr = existsSync(activeFile) ? JSON.parse(readFileSync(activeFile, "utf8")) : {};
const nextPtr = {
  current: `releases/${releaseId}/kernel.mjs`,
  prev: prevPtr.current ?? null,
};
const tmp = `${activeFile}.tmp`;
writeFileSync(tmp, JSON.stringify(nextPtr, null, 2) + "\n", "utf8");
renameSync(tmp, activeFile);

console.log(`Built kernel release: ${nextPtr.current} (prev: ${nextPtr.prev ?? "none"}) + client/index.js + parts-manifest.json`);
