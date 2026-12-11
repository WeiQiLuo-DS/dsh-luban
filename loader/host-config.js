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

function normalizeArrayItems(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { type: "string" };
  if (Array.isArray(raw.oneOf) && raw.oneOf.length > 0) {
    return { ...raw, oneOf: raw.oneOf.map((branch) => normalizeArrayItems(branch)) };
  }
  const type = typeof raw.type === "string" && raw.type.trim() ? raw.type.trim() : "";
  if (!type || type === "json") return { type: "string" };
  const out = { ...raw, type };
  if (type === "object" && out.additionalProperties === undefined) out.additionalProperties = true;
  if (type === "array") out.items = normalizeArrayItems(out.items);
  return out;
}

export function toDshParameters(params = {}) {
  const out = {};
  for (const [key, spec] of Object.entries(params)) {
    if (!spec || typeof spec !== "object") continue;
    const entry = { type: spec.type, description: spec.description };
    if (spec.required === true) entry.required = true;
    if (spec.type === "array") entry.items = normalizeArrayItems(spec.items);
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

function extractPromptReply(res) {
  if (typeof res === "string") return res.trim();
  if (!res || typeof res !== "object") return "";
  for (const val of [res.reply, res.text, res.output, res.answer, res.message?.text]) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  const content = res.content ?? res.message?.content;
  if (typeof content === "string" && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const joined = content
      .map((b) => (typeof b === "string" ? b : typeof b?.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
    if (joined) return joined;
  }
  return "";
}

function extractAssistantReplyFromRecords(records) {
  if (!Array.isArray(records)) return { reply: "", model: undefined, provider: undefined };
  const ordered = records
    .map((rec, idx) => {
      const ev = rec && typeof rec === "object" && rec.event && typeof rec.event === "object" ? rec.event : rec;
      const seq = typeof ev?.seq === "number" ? ev.seq : (typeof rec?.seq === "number" ? rec.seq : null);
      return { rec, idx, seq };
    })
    .sort((a, b) => {
      if (a.seq !== null && b.seq !== null && a.seq !== b.seq) return b.seq - a.seq;
      return a.idx - b.idx;
    });
  for (const { rec } of ordered) {
    if (!rec || typeof rec !== "object") continue;
    const ev = rec.event && typeof rec.event === "object" ? rec.event : rec;
    const evType = ev.type ?? rec.type;
    const msg = ev.data?.message ?? ev.message ?? rec.data?.message ?? (evType === "assistant/message" ? ev.data : undefined);
    if (!msg || typeof msg !== "object") continue;
    const isAssistant = evType === "assistant/message" || msg.role === "assistant";
    if (!isAssistant) continue;
    let reply = "";
    if (Array.isArray(msg.content)) {
      reply = msg.content
        .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .filter((t) => t.trim().length > 0)
        .join("\n\n")
        .trim();
    } else if (typeof msg.content === "string") {
      reply = msg.content.trim();
    }
    if (!reply && typeof msg.text === "string") {
      reply = msg.text.trim();
    }
    if (!reply) continue;
    const src = msg.source && typeof msg.source === "object" ? msg.source : undefined;
    const model = typeof src?.model === "string" && src.model.trim() ? src.model.trim() : undefined;
    const provider = typeof src?.provider === "string" && src.provider.trim() ? src.provider.trim() : undefined;
    return { reply, model, provider };
  }
  return { reply: "", model: undefined, provider: undefined };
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
        created = await sc.create({ cwd: opts.cwd });
      } catch (err) {
        if (typeof undoPending === "function") undoPending();
        throw err;
      }
      const sessionId = created?.sessionId ?? created?.id ?? created?.session?.id ?? "";
      if (!sessionId) {
        if (typeof undoPending === "function") undoPending();
        throw new Error("DSH sessionController.create returned no sessionId");
      }
      if (opts.title && typeof sc.rename === "function") {
        await sc.rename({ sessionId, title: opts.title }).catch(() => {});
      }
      const modelId = typeof opts.model?.model === "string" ? opts.model.model.trim() : "";
      if (modelId && typeof sc.selectModel === "function") {
        try {
          await sc.selectModel({
            sessionId,
            ...(opts.model.provider ? { provider: opts.model.provider } : {}),
            model: modelId,
            ...(opts.model.reasoningEffort ? { reasoningEffort: opts.model.reasoningEffort } : {}),
          });
        } catch (err) {
          console.warn(
            `[dsh-workbench-v2] selectModel fallback to host default for role "${opts.roleId}" (${opts.model.provider ? `${opts.model.provider}/` : ""}${modelId}):`,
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
        const res = await trySend(mode);
        const reply = extractPromptReply(res);
        return reply ? { accepted: true, reply } : { accepted: true };
      } catch (err) {
        if (mode === "steer") {
          const res = await trySend("queue");
          const reply = extractPromptReply(res);
          return reply ? { accepted: true, reply } : { accepted: true };
        }
        throw err;
      }
    },
    async getState(sessionId) {
      if (typeof sc.state !== "function" || !sessionId) return null;
      try {
        const st = await sc.state({ sessionId }, AbortSignal.timeout(5000));
        if (!st || typeof st !== "object") return null;
        return {
          cursor: typeof st.cursor === "number" ? st.cursor : -1,
          active: st.active !== undefined ? Boolean(st.active) : true,
          running: Boolean(st.running),
          queue: Array.isArray(st.queue) ? st.queue : [],
          pendingInput: st.pendingInput ?? null,
        };
      } catch {
        return null;
      }
    },
    async waitForReply(sessionId, opts = {}) {
      if (typeof sc.wait !== "function") {
        throw new Error("DSH sessionController.wait is unavailable");
      }
      const out = await sc.wait(
        {
          sessionId,
          ...(typeof opts.afterSeq === "number" ? { afterSeq: opts.afterSeq } : {}),
          ...(typeof opts.timeoutMs === "number" ? { timeoutMs: opts.timeoutMs } : {}),
          maxMessages: typeof opts.maxMessages === "number" ? opts.maxMessages : 50,
        },
        opts.signal,
      );
      const rawRecords = Array.isArray(out?.output?.records) ? out.output.records : out?.records;
      const extracted = extractAssistantReplyFromRecords(rawRecords);
      const rawCursor = out?.state?.cursor ?? out?.cursor;
      const pendingInput = out?.state?.pendingInput ?? out?.pendingInput ?? null;
      return {
        reason: typeof out?.reason === "string" ? out.reason : "unknown",
        cursor: typeof rawCursor === "number" ? rawCursor : (typeof opts.afterSeq === "number" ? opts.afterSeq : -1),
        reply: extracted.reply,
        model: extracted.model,
        provider: extracted.provider,
        pendingInput,
      };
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
    if (!text || text.startsWith("[DSH 外骨骼") || text.startsWith("[DSH 工作台") || text.startsWith("【验收结论】")) continue;
    const clipped = text.length <= 400 ? text : `${text.slice(0, 399)}…`;
    if (total + clipped.length > maxChars) break;
    total += clipped.length;
    out.push({ at: atStr || new Date().toISOString(), text: clipped });
  }
  return out;
}
