/**
 * DSH home/config persistence, manifest tool loading, and native sessionController adapter.
 */
import { randomUUID, createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function resolveDshRoot(env = process.env) {
  const explicit = env.DSH_HOME?.trim();
  return explicit ? resolve(explicit) : join(homedir(), ".dsh");
}

export function resolveWorkbenchHome(explicitHome, env = process.env) {
  if (typeof explicitHome === "string" && explicitHome.trim()) return resolve(explicitHome.trim());
  const fromEnv = env.DSH_WORKBENCH_HOME?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(resolveDshRoot(env), "workbench-v2");
}

/**
 * Concatenated sha256 of every `loader/*.js` file: the static shell fingerprint.
 * A disk value that differs from the boot-time value means only a restart can pick it up.
 */
export function computeShellHash(loaderDir) {
  if (typeof loaderDir !== "string" || !loaderDir.trim() || !existsSync(loaderDir)) return "";
  try {
    const files = readdirSync(loaderDir)
      .filter((name) => name.endsWith(".js") && !name.includes(".test."))
      .sort();
    const parts = files.map((name) => `${name}\n${readFileSync(join(loaderDir, name), "utf8").replace(/\r\n/g, "\n")}`);
    if (!parts.length) return "";
    return createHash("sha256").update(parts.join("\n"), "utf8").digest("hex").slice(0, 12);
  } catch {
    return "";
  }
}

export async function loadDefineTool() {
  try {
    const mod = await import("@deepseek-ai/dsh-tools");
    if (typeof mod?.defineTool === "function") return mod.defineTool;
  } catch { /* fallback below */ }
  const resourceDirs = [];
  if (typeof process.resourcesPath === "string" && process.resourcesPath.trim()) resourceDirs.push(process.resourcesPath.trim());
  if (typeof process.execPath === "string" && process.execPath.trim()) resourceDirs.push(join(dirname(process.execPath), "resources"));
  for (const resDir of resourceDirs) {
    for (const seg of ["app.asar", "app.asar.unpacked", "app"]) {
      const entry = join(resDir, seg, "dsh", "node_modules", "@deepseek-ai", "dsh-tools", "lib", "index.js");
      if (!existsSync(entry)) continue;
      try {
        const mod = await import(pathToFileURL(entry).href);
        if (typeof mod?.defineTool === "function") return mod.defineTool;
      } catch { /* try next */ }
    }
  }
  return null;
}

export function toDshParameters(params = {}) {
  const out = {};
  for (const [key, spec] of Object.entries(params)) {
    const entry = { type: spec.type, description: spec.description };
    if (spec.required === true) entry.required = true;
    if (spec.type === "array") {
      entry.items =
        spec.items &&
        typeof spec.items === "object" &&
        (typeof spec.items.type === "string" || Array.isArray(spec.items.oneOf))
          ? spec.items
          : { type: "json" };
    }
    if (spec.type === "object") entry.additionalProperties = true;
    out[key] = entry;
  }
  return out;
}

export function readManifestTools(pkgRoot) {
  const manifestPath = join(pkgRoot, "parts-manifest.json");
  if (!existsSync(manifestPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    return Array.isArray(parsed.tools) ? parsed.tools : [];
  } catch { return []; }
}

export function readUserConfig(configPath) {
  if (!configPath || !existsSync(configPath)) return { disabledParts: [], roleModels: {} };
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    const maxWorkers =
      typeof raw.maxConcurrentWorkers === "number" &&
      Number.isFinite(raw.maxConcurrentWorkers) &&
      raw.maxConcurrentWorkers >= 0
        ? Math.floor(raw.maxConcurrentWorkers)
        : undefined;
    return {
      disabledParts: Array.isArray(raw.disabledParts) ? raw.disabledParts.filter((x) => typeof x === "string") : [],
      roleModels: raw.roleModels && typeof raw.roleModels === "object" && !Array.isArray(raw.roleModels) ? raw.roleModels : {},
      ...(maxWorkers !== undefined ? { maxConcurrentWorkers: maxWorkers } : {}),
      externalRouters: Array.isArray(raw.externalRouters) ? raw.externalRouters : undefined,
      corpusDirs: Array.isArray(raw.corpusDirs) ? raw.corpusDirs.filter((x) => typeof x === "string" && x.trim()) : undefined,
      memoryDir: typeof raw.memoryDir === "string" && raw.memoryDir.trim() ? raw.memoryDir.trim() : undefined,
      workspaceDir: typeof raw.workspaceDir === "string" && raw.workspaceDir.trim() ? raw.workspaceDir.trim() : undefined,
    };
  } catch { return { disabledParts: [], roleModels: {} }; }
}

export function writeUserConfig(configPath, data) {
  mkdirSync(dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, configPath);
}

export function persistRuntimeEndpoint(apiBase, origin, filePath = join(resolveWorkbenchHome(), "runtime-endpoint.json")) {
  if (!apiBase) return;
  try {
    if (existsSync(filePath)) {
      const prev = JSON.parse(readFileSync(filePath, "utf8"));
      if (prev?.apiBase === apiBase && prev?.origin === origin && prev?.pid === process.pid) return;
    }
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ apiBase, origin, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
    renameSync(tmp, filePath);
  } catch { /* best-effort */ }
}

/** Wrap DSH's native `sessionController` into our generic AgentRuntimeDriver (`dsh.session`). */
export function createDshSessionRuntime(sc, onBeforeCreate) {
  if (!sc || typeof sc.create !== "function") return null;
  return {
    id: "dsh.session",
    name: "DSH 原生会话",
    isAvailable: () => true,
    async spawn(opts) {
      const undoPending = typeof onBeforeCreate === "function" ? onBeforeCreate({ roleId: opts.roleId, cwd: opts.cwd }) : null;
      let created;
      try {
        created = await sc.create({ cwd: opts.cwd, title: opts.title });
      } catch (err) {
        if (typeof undoPending === "function") undoPending();
        throw err;
      }
      const sessionId = created?.sessionId ?? created?.id ?? created?.session?.id ?? "";
      if (!sessionId) {
        if (typeof undoPending === "function") undoPending();
        throw new Error("DSH sessionController.create returned no sessionId");
      }
      if (opts.model?.model && typeof sc.selectModel === "function") {
        try {
          await sc.selectModel({
            sessionId,
            ...(opts.model.provider ? { provider: opts.model.provider } : {}),
            model: opts.model.model,
            ...(opts.model.reasoningEffort ? { reasoningEffort: opts.model.reasoningEffort } : {}),
          });
        } catch (err) {
          console.warn(
            `[dsh-workbench-v2] selectModel fallback to host default for role "${opts.roleId}" (${opts.model.provider ? `${opts.model.provider}/` : ""}${opts.model.model}):`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      return { sessionId, driverId: "dsh.session", roleId: opts.roleId };
    },
    async send(sessionId, content, mode = "steer") {
      if (typeof sc.prompt !== "function") return { accepted: false };
      const blocks = [{ type: "text", text: String(content ?? "") }];
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const trySend = (m) =>
        sc.prompt({ requestId: randomUUID(), sessionId, mode: m, content: blocks, clientTimeZone: tz }, AbortSignal.timeout(30_000));
      try {
        await trySend(mode);
        return { accepted: true };
      } catch (err) {
        if (mode === "steer") {
          await trySend("queue");
          return { accepted: true };
        }
        throw err;
      }
    },
    async stop(sessionId) {
      if (typeof sc.cancel === "function") await sc.cancel({ sessionId }).catch(() => {});
    },
  };
}

/** Read genuine human user messages from host session history since `sinceIso` (for QA Dream Context). */
export async function readRecentHumanMessages(ctx, sessionId, sinceIso, maxChars = 2500) {
  if (!sessionId || typeof sessionId !== "string") return [];
  const sessionsSvc = ctx?.root?.get?.("sessions") ?? ctx?.get?.("sessions") ?? null;
  if (!sessionsSvc || typeof sessionsSvc.get !== "function") return [];
  let sessionObj;
  try {
    sessionObj = await Promise.resolve(sessionsSvc.get(sessionId));
  } catch {
    return [];
  }
  const rawList = Array.isArray(sessionObj)
    ? sessionObj
    : Array.isArray(sessionObj?.events)
      ? sessionObj.events
      : Array.isArray(sessionObj?.messages)
        ? sessionObj.messages
        : [];
  const sinceMs = typeof sinceIso === "string" && sinceIso ? Date.parse(sinceIso) : 0;
  const blockedKinds = new Set(["time-context", "system-reminder", "user-approval"]);
  const out = [];
  let total = 0;

  for (const ev of rawList) {
    if (!ev || typeof ev !== "object") continue;
    const role = ev.role ?? ev.author ?? ev.message?.role;
    const type = ev.type ?? "";
    if (role !== "user" && type !== "user_message" && type !== "user") continue;
    const srcKind = ev.source?.kind ?? ev.metadata?.source?.kind ?? "";
    if (typeof srcKind === "string" && blockedKinds.has(srcKind)) continue;
    const atStr = typeof ev.at === "string" ? ev.at : typeof ev.timestamp === "string" ? ev.timestamp : typeof ev.createdAt === "string" ? ev.createdAt : "";
    const evMs = atStr ? Date.parse(atStr) : NaN;
    if (sinceMs && Number.isFinite(evMs) && evMs <= sinceMs) continue;
    const content = ev.content ?? ev.message?.content ?? ev.text ?? "";
    const text = Array.isArray(content)
      ? content.map((b) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : "")).filter(Boolean).join(" ").trim()
      : String(content || "").trim();
    if (!text || text.startsWith("[DSH 工作台") || text.startsWith("【验收结论】")) continue;
    const clipped = text.length <= 400 ? text : `${text.slice(0, 399)}…`;
    if (total + clipped.length > maxChars) break;
    total += clipped.length;
    out.push({ at: atStr || new Date().toISOString(), text: clipped });
  }
  return out;
}
