/**
 * dropin-parts: zero-compile single-file hot-discovery slot for user & agent extensions.
 * Drop `.mjs`/`.ts` or `.py` (`# @wb-part`) into `<workspace>/.workbench/parts/` or `<homeDir>/parts/`.
 */
import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { MountedPartReport, PartDefinition, PartEnv, WorkbenchChassis, WorkbenchToolDef } from "../../core/contracts.ts";
import { parsePythonDropinHeader, runPythonDropin, seedDropinExamples, type DropinModule } from "./loader-helpers.ts";

export { parsePythonDropinHeader, seedDropinExamples, type DropinModule };

const DROPIN_KEY = Symbol.for("dsh-workbench-v2.dropin-parts");

export interface DropinRegistry {
  dirs: string[];
  list: () => MountedPartReport[];
  seedExamples: (targetDir?: string) => string[];
  rescan: () => Promise<MountedPartReport[]>;
}

function resolveDropinDirs(env: PartEnv): string[] {
  const configured = env.config.dropinDirs;
  if (Array.isArray(configured)) {
    return configured.filter((d): d is string => typeof d === "string" && d.trim().length > 0);
  }
  return [join(env.workspaceDir, ".workbench", "parts"), join(env.homeDir, "parts")];
}

export function getDropinRegistry(chassis: WorkbenchChassis): DropinRegistry | undefined {
  return (chassis as unknown as Record<symbol, unknown>)[DROPIN_KEY] as DropinRegistry | undefined;
}

function nearestExistingDir(target: string): string | null {
  let cur = resolve(target);
  while (true) {
    if (existsSync(cur)) {
      try { if (statSync(cur).isDirectory()) return cur; } catch { /* walk up */ }
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

async function loadDropinFile(
  filePath: string,
  mtimeMs: number,
  chassis: WorkbenchChassis,
  env: PartEnv,
  disabled: Set<string>,
): Promise<{ report: MountedPartReport; toolNames: string[] } | null> {
  const ext = extname(filePath).toLowerCase();
  const base = basename(filePath);
  if (base.startsWith("_") || base.startsWith(".") || base.includes(".test.")) return null;

  if (ext === ".py") {
    const header = parsePythonDropinHeader(filePath, readFileSync(filePath, "utf8"));
    if (!header) return null;
    const meta = {
      id: header.id, name: header.name, summary: header.summary,
      requires: ["python"], provides: [`tool:${header.toolName}`, "dropin:python"], standalone: true,
    };
    if (disabled.has(header.id)) return { report: { ...meta, status: "disabled" }, toolNames: [] };
    const pythonBin = typeof env.config.pythonBin === "string" ? env.config.pythonBin : "";
    const timeoutMs = typeof env.config.dropinTimeoutMs === "number" ? env.config.dropinTimeoutMs : 30_000;
    chassis.registerTool({
      name: header.toolName,
      description: `${header.name}：${header.summary}`,
      roles: header.roles,
      parameters: header.parameters,
      execute: (args, callCtx) => runPythonDropin(filePath, header.func, args, callCtx, pythonBin, timeoutMs),
    });
    return { report: { ...meta, status: "active" }, toolNames: [header.toolName] };
  }

  if (ext === ".mjs" || ext === ".ts") {
    const mod = (await import(`${pathToFileURL(filePath).href}?dropin=${mtimeMs}`)) as { default?: DropinModule };
    const def = mod.default;
    if (!def || typeof def !== "object" || typeof def.id !== "string" || !def.id.trim()) return null;
    const tools = [...(def.tool ? [def.tool] : []), ...(Array.isArray(def.tools) ? def.tools : [])];
    const meta = {
      id: def.id.trim(),
      name: (def.name || def.id).trim(),
      summary: (def.summary || `用户单文件零件（${base}）`).trim(),
      requires: [],
      provides: [...tools.map((t) => `tool:${t.name}`), "dropin:js"],
      standalone: true,
    };
    if (disabled.has(meta.id)) return { report: { ...meta, status: "disabled" }, toolNames: [] };
    const toolNames: string[] = [];
    const trackedChassis: WorkbenchChassis = {
      ...chassis,
      registerTool(t: WorkbenchToolDef) {
        toolNames.push(t.name);
        chassis.registerTool(t);
      },
    };
    for (const tool of tools) trackedChassis.registerTool(tool);
    if (typeof def.mount === "function") await def.mount(trackedChassis, env);
    return { report: { ...meta, status: "active" }, toolNames };
  }
  return null;
}

export const dropinPartsPart: PartDefinition = {
  id: "dropin-parts",
  name: "单文件热收录零件槽",
  summary: "自动发现与热监听 .workbench/parts/ 下的单文件 .mjs/.ts 与带声明头的 .py，零编译直接升格为工作台原生工具与可开关零件。",
  requires: [],
  provides: ["parts:dropin-js", "parts:dropin-python"],
  standalone: true,
  async mount(chassis: WorkbenchChassis, env: PartEnv) {
    const dirs = resolveDropinDirs(env);
    const disabled = new Set(
      Array.isArray(env.config.disabledParts) ? env.config.disabledParts.filter((x): x is string => typeof x === "string") : [],
    );
    const mountedFiles = new Map<string, { id: string; mtimeMs: number; toolNames: string[] }>();
    const reportsById = new Map<string, MountedPartReport>();
    const watchersByDir = new Map<string, FSWatcher>();
    let scanQueue: Promise<MountedPartReport[]> = Promise.resolve([]);
    let debounceTimer: NodeJS.Timeout | undefined;
    let initialDone = false;

    const unregisterTools = (names: string[]) => {
      for (const name of names) chassis.unregisterTool?.(name);
    };

    const runScan = async (): Promise<MountedPartReport[]> => {
      let changed = false;
      const seenFiles = new Set<string>();
      for (const dir of dirs) {
        if (!existsSync(dir)) continue;
        let entries: string[];
        try { entries = readdirSync(dir).sort((a, b) => a.localeCompare(b)); } catch { continue; }
        for (const name of entries) {
          const full = join(dir, name);
          try {
            const st = statSync(full);
            if (!st.isFile()) continue;
            seenFiles.add(full);
            const mtimeMs = Math.trunc(st.mtimeMs);
            const prev = mountedFiles.get(full);
            if (prev && prev.mtimeMs === mtimeMs) continue;
            if (prev) unregisterTools(prev.toolNames);
            const loaded = await loadDropinFile(full, mtimeMs, chassis, env, disabled);
            if (!loaded || (!prev && reportsById.has(loaded.report.id))) continue;
            mountedFiles.set(full, { id: loaded.report.id, mtimeMs, toolNames: loaded.toolNames });
            reportsById.set(loaded.report.id, loaded.report);
            changed = true;
          } catch (err) {
            chassis.emit("dropin.error", { file: full, message: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      for (const [file, info] of [...mountedFiles.entries()]) {
        if (seenFiles.has(file)) continue;
        unregisterTools(info.toolNames);
        mountedFiles.delete(file);
        reportsById.delete(info.id);
        changed = true;
      }
      ensureWatchers();
      const snapshot = [...reportsById.values()].map((r) => ({ ...r }));
      if (initialDone && changed) chassis.emit("dropin.changed", { parts: snapshot });
      return snapshot;
    };

    const rescan = (): Promise<MountedPartReport[]> => {
      scanQueue = scanQueue.then(runScan, runScan);
      return scanQueue;
    };

    const scheduleRescan = () => {
      if (chassis.signal.aborted) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => { void rescan(); }, 150);
      debounceTimer.unref();
    };

    function ensureWatchers(): void {
      if (chassis.signal.aborted) return;
      const desired = new Set<string>();
      for (const dir of dirs) {
        const target = existsSync(dir) ? resolve(dir) : nearestExistingDir(dir);
        if (target) desired.add(target);
      }
      for (const [watched, w] of [...watchersByDir.entries()]) {
        if (!desired.has(watched)) {
          try { w.close(); } catch { /* ignore */ }
          watchersByDir.delete(watched);
        }
      }
      for (const dir of desired) {
        if (watchersByDir.has(dir)) continue;
        try {
          const w = watch(dir, { persistent: false }, scheduleRescan);
          w.unref?.();
          watchersByDir.set(dir, w);
        } catch { /* watching is best-effort */ }
      }
    }

    await rescan();
    initialDone = true;
    ensureWatchers();

    chassis.signal.addEventListener("abort", () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const w of watchersByDir.values()) { try { w.close(); } catch { /* ignore */ } }
      watchersByDir.clear();
    }, { once: true });

    (chassis as unknown as Record<symbol, unknown>)[DROPIN_KEY] = {
      dirs,
      list: () => [...reportsById.values()].map((r) => ({ ...r })),
      seedExamples: (targetDir?: string) => {
        const created = seedDropinExamples(targetDir ?? dirs[0]);
        ensureWatchers();
        return created;
      },
      rescan,
    } satisfies DropinRegistry;
  },
};
