import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const root = process.cwd();
const partsDir = join(root, "parts");
const coreDir = join(root, "core");
const MAX_LINES = 350;
const errors = [];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

function isInside(parent, target) {
  const rel = relative(parent, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(`..${sep}`) && rel !== "..");
}

if (statSync(partsDir, { throwIfNoEntry: false })?.isDirectory()) {
  for (const partName of readdirSync(partsDir)) {
    const partPath = join(partsDir, partName);
    if (!statSync(partPath).isDirectory()) continue;
    for (const file of walk(partPath)) {
      const rel = relative(root, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf8");
      const lines = content.split(/\r?\n/).length;
      if (!rel.includes(".test.") && lines > MAX_LINES) {
        errors.push(`LOC_LIMIT: ${rel} has ${lines} lines (max ${MAX_LINES})`);
      }
      if (rel.startsWith("parts/virtual-cursors/client/") && rel.endsWith(".js") && content.includes("setInterval(")) {
        errors.push(`NO_SET_INTERVAL: ${rel} must not call setInterval(`);
      }
      const importRe = /(?:from|import)\s*\(?["']([^"']+)["']\)?/g;
      for (const m of content.matchAll(importRe)) {
        const spec = m[1];
        if (!spec.startsWith(".")) {
          if (spec.includes("/parts/")) {
            errors.push(`CROSS_PART_IMPORT: ${rel} imports "${spec}" (parts may only import core/ or local files)`);
          }
          continue;
        }
        const target = resolve(dirname(file), spec);
        if (!isInside(partPath, target) && !isInside(coreDir, target)) {
          errors.push(`CROSS_PART_IMPORT: ${rel} imports "${spec}" (resolved outside part & core/: ${relative(root, target).replace(/\\/g, "/")})`);
        }
      }
    }
  }
}

for (const dirName of ["loader", "scripts"]) {
  const dir = join(root, dirName);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
  for (const file of walk(dir)) {
    if (!/\.(js|mjs|cjs)$/.test(file) || file.includes(".test.")) continue;
    try {
      execFileSync(process.execPath, ["--check", file], {
        stdio: "pipe",
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
    } catch (err) {
      const rel = relative(root, file).replace(/\\/g, "/");
      errors.push(`SYNTAX_CHECK: ${rel} failed node --check: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

if (errors.length > 0) {
  console.error("Part architecture check failed:\n" + errors.map((e) => "  - " + e).join("\n"));
  process.exit(1);
}
console.log("Parts check passed: zero cross-part imports, all modules within LOC limit, loader & scripts syntax valid.");
