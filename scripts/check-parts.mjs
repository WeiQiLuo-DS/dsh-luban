import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const partsDir = join(root, "parts");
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
      const importRe = /(?:from|import)\s*\(?["']([^"']+)["']\)?/g;
      for (const m of content.matchAll(importRe)) {
        const spec = m[1];
        if (spec.includes("/parts/") || /^\.\.\/(?!\.\.\/core)/.test(spec)) {
          errors.push(`CROSS_PART_IMPORT: ${rel} imports "${spec}" (parts may only import core/ or local files)`);
        }
      }
    }
  }
}

if (errors.length > 0) {
  console.error("Part architecture check failed:\n" + errors.map((e) => "  - " + e).join("\n"));
  process.exit(1);
}
console.log("Parts check passed: zero cross-part imports, all modules within LOC limit.");
