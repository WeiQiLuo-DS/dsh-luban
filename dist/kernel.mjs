// core/kernel.ts
import { join as join2 } from "node:path";

// core/dsh-home.ts
import { homedir } from "node:os";
import { join, resolve } from "node:path";
var WORKBENCH_DIR_NAME = ".workbench";
function resolveDshRoot(env = process.env) {
  const explicit = env.DSH_HOME?.trim();
  return explicit ? resolve(explicit) : join(homedir(), ".dsh");
}
function resolveWorkbenchHome(explicitHome, env = process.env) {
  if (explicitHome?.trim()) return resolve(explicitHome.trim());
  const fromEnv = env.DSH_WORKBENCH_HOME?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(resolveDshRoot(env), "workbench-v2");
}
function resolveWorkbenchDir(workspaceDir) {
  return join(resolve(workspaceDir), WORKBENCH_DIR_NAME);
}
function resolveBlueprintPath(workspaceDir) {
  return join(resolveWorkbenchDir(workspaceDir), "blueprint.json");
}
function resolveTicketsRoot(workspaceDir) {
  return join(resolveWorkbenchDir(workspaceDir), "tickets");
}
function resolvePreviewDir(workspaceDir) {
  return join(resolveWorkbenchDir(workspaceDir), "preview");
}
function resolvePreviewIndexPath(workspaceDir) {
  return join(resolvePreviewDir(workspaceDir), "versions.json");
}

// core/timeline.ts
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
var TimelineStore = class {
  filePath;
  listeners = /* @__PURE__ */ new Set();
  constructor(filePath) {
    this.filePath = filePath;
  }
  readAll() {
    if (!existsSync(this.filePath)) return [];
    const raw2 = readFileSync(this.filePath, "utf8");
    const events = [];
    for (const line of raw2.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && typeof parsed.seq === "number") {
          events.push(parsed);
        }
      } catch {
      }
    }
    return events;
  }
  readSince(afterSeq) {
    return this.readAll().filter((e) => e.seq > afterSeq);
  }
  append(input) {
    const existing = this.readAll();
    const seq = existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1;
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const event = {
      ...input,
      id: `ev-${seq}`,
      seq,
      recordedAt: now,
      validFrom: input.validFrom ?? now
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, JSON.stringify(event) + "\n", "utf8");
    for (const fn of this.listeners) fn(event);
    return event;
  }
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  /** Project active unpromoted/undiscarded scratchpad drafts directly from timeline.jsonl. */
  getOpenDrafts() {
    const all = this.readAll();
    const closedIds = /* @__PURE__ */ new Set();
    for (const ev of all) {
      if (ev.supersedes) closedIds.add(ev.supersedes);
      if (ev.data && typeof ev.data.closedDraftId === "string") {
        closedIds.add(ev.data.closedDraftId);
      }
    }
    return all.filter((ev) => ev.kind === "draft" && !closedIds.has(ev.id));
  }
  /** Project the latest rotation handoff snapshot for a role. */
  getLatestHandoff(actorRole) {
    const all = this.readAll();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].kind === "handoff" && all[i].actor === actorRole) return all[i];
    }
    return void 0;
  }
  /** Project cross-agent sync events visible to a target since a given sequence number. */
  getSyncMessagesSince(afterSeq, target) {
    return this.readSince(afterSeq).filter(
      (ev) => ev.kind === "sync" && ev.actor !== target && (!ev.to || ev.to === "broadcast" || ev.to === target)
    );
  }
  /** Reconstruct full causal history by following `supersedes` links backwards. */
  traceHistory(eventId) {
    const byId = new Map(this.readAll().map((e) => [e.id, e]));
    const chain = [];
    const seen = /* @__PURE__ */ new Set();
    let cursor = byId.get(eventId);
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      cursor = cursor.supersedes ? byId.get(cursor.supersedes) : void 0;
    }
    return chain;
  }
};

// core/kernel.ts
async function createKernel(opts) {
  const ownController = new AbortController();
  const signal = opts.signal ?? ownController.signal;
  const timeline = new TimelineStore(
    opts.timelinePath ?? join2(opts.workspaceDir, ".workbench", "timeline.jsonl")
  );
  const panels = /* @__PURE__ */ new Map();
  const roles = /* @__PURE__ */ new Map();
  const roleToolGrants = /* @__PURE__ */ new Map();
  const runtimes = /* @__PURE__ */ new Map();
  const isolations = /* @__PURE__ */ new Map();
  const knowledge = /* @__PURE__ */ new Map();
  const tools = /* @__PURE__ */ new Map();
  const stateContributors = /* @__PURE__ */ new Map();
  const routes = /* @__PURE__ */ new Map();
  const toolResultHooks = /* @__PURE__ */ new Set();
  const workerPrepHooks = /* @__PURE__ */ new Set();
  const finalizeHooks = /* @__PURE__ */ new Set();
  const bootMemoryProviders = [];
  const listeners = /* @__PURE__ */ new Map();
  const normalizeGrant = (raw2) => {
    if (!raw2 || typeof raw2 !== "object" || Array.isArray(raw2)) return null;
    const rec = raw2;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || !Array.isArray(rec.roles) || !Array.isArray(rec.allow)) return null;
    const grantRoles = [...new Set(rec.roles.filter((v) => typeof v === "string").map((v) => v.trim()).filter(Boolean))];
    const grantAllow = [...new Set(rec.allow.filter((v) => typeof v === "string").map((v) => v.trim()).filter(Boolean))];
    if (grantRoles.length === 0) return null;
    return { id, roles: grantRoles, allow: grantAllow };
  };
  if (Array.isArray(opts.config?.roleToolGrants)) {
    for (const rawGrant of opts.config.roleToolGrants) {
      const normalized = normalizeGrant(rawGrant);
      if (normalized) roleToolGrants.set(normalized.id, normalized);
    }
  }
  signal.addEventListener("abort", () => {
    listeners.clear();
    toolResultHooks.clear();
    workerPrepHooks.clear();
    finalizeHooks.clear();
    bootMemoryProviders.length = 0;
  }, { once: true });
  const chassis = {
    signal,
    timeline,
    registerPanel: (p) => panels.set(p.id, p),
    unregisterPanel: (panelId) => {
      panels.delete(panelId);
    },
    registerRole: (r) => roles.set(r.id, r),
    unregisterRole: (roleId) => {
      roles.delete(roleId);
    },
    registerRoleToolGrant: (grant) => {
      const normalized = normalizeGrant(grant);
      if (normalized) roleToolGrants.set(normalized.id, normalized);
    },
    unregisterRoleToolGrant: (grantId) => {
      if (typeof grantId === "string" && grantId.trim()) roleToolGrants.delete(grantId.trim());
    },
    getRoleToolGrants: () => [...roleToolGrants.values()].map((g) => ({ ...g, roles: [...g.roles], allow: [...g.allow] })),
    registerRuntime: (d) => runtimes.set(d.id, d),
    registerIsolation: (d) => isolations.set(d.id, d),
    registerKnowledge: (k) => knowledge.set(k.id, k),
    registerTool: (t) => tools.set(t.name, t),
    unregisterTool: (name) => {
      tools.delete(name);
    },
    contributeState: (key, fn) => {
      if (key.trim() && typeof fn === "function") stateContributors.set(key.trim(), fn);
    },
    uncontributeState: (key) => {
      stateContributors.delete(key.trim());
    },
    getStateContributions: () => Object.fromEntries(stateContributors.entries()),
    registerRoute: (suffix, handler, opts2) => {
      const clean2 = suffix.startsWith("/") ? suffix : `/${suffix}`;
      if (clean2.length > 1 && typeof handler === "function") {
        routes.set(clean2, { handler, ...opts2?.kind ? { kind: opts2.kind } : {} });
      }
    },
    unregisterRoute: (suffix) => {
      const clean2 = suffix.startsWith("/") ? suffix : `/${suffix}`;
      routes.delete(clean2);
    },
    getRoutes: () => [...routes.entries()].map(([suffix, entry]) => ({ suffix, handler: entry.handler, ...entry.kind ? { kind: entry.kind } : {} })),
    onToolResult: (hook) => {
      if (signal.aborted) return () => {
      };
      toolResultHooks.add(hook);
      return () => toolResultHooks.delete(hook);
    },
    getToolResultHooks: () => [...toolResultHooks],
    onPrepareWorker: (hook) => {
      if (signal.aborted) return () => {
      };
      workerPrepHooks.add(hook);
      return () => workerPrepHooks.delete(hook);
    },
    getWorkerPrepHooks: () => [...workerPrepHooks],
    onFinalizeTicket: (hook) => {
      if (signal.aborted) return () => {
      };
      finalizeHooks.add(hook);
      return () => finalizeHooks.delete(hook);
    },
    getFinalizeTicketHooks: () => [...finalizeHooks],
    contributeBootMemory: (provider) => {
      if (!signal.aborted && typeof provider === "function") bootMemoryProviders.push(provider);
    },
    getBootMemory: async () => {
      const blocks = [];
      for (const provider of bootMemoryProviders) {
        try {
          const text3 = (await provider()).trim();
          if (text3) blocks.push(text3);
        } catch {
        }
      }
      return blocks.join("\n\n");
    },
    ...opts.getSessionFeed ? { getSessionFeed: opts.getSessionFeed } : {},
    ...opts.getHostSessionTurnState ? { getHostSessionTurnState: opts.getHostSessionTurnState } : {},
    ...opts.readHumanMessages ? { readHumanMessages: opts.readHumanMessages } : {},
    emit: (event, payload) => {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    on: (event, listener) => {
      if (signal.aborted) return () => {
      };
      let set = listeners.get(event);
      if (!set) {
        set = /* @__PURE__ */ new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => set?.delete(listener);
    },
    getPanels: () => [...panels.values()],
    getRoles: () => [...roles.values()],
    getRuntimes: () => [...runtimes.values()],
    getIsolations: () => [...isolations.values()],
    getKnowledgeSources: () => [...knowledge.values()],
    getTools: () => [...tools.values()]
  };
  const env = {
    workspaceDir: opts.workspaceDir,
    homeDir: resolveWorkbenchHome(opts.homeDir),
    config: opts.config ?? {}
  };
  const disabled = new Set(opts.disabledParts ?? []);
  const reports = [];
  for (const part of opts.parts) {
    const meta = {
      id: part.id,
      name: part.name,
      summary: part.summary,
      requires: part.requires,
      provides: part.provides,
      standalone: part.standalone
    };
    if (disabled.has(part.id)) {
      reports.push({ ...meta, status: "disabled" });
      continue;
    }
    const ready = part.isReady ? await part.isReady(env) : true;
    if (!ready) {
      reports.push({ ...meta, status: "not-ready" });
      continue;
    }
    await part.mount(chassis, env);
    reports.push({ ...meta, status: "active" });
  }
  const inferActorCategory = (actor) => {
    const clean2 = typeof actor === "string" ? actor.trim().replace(/^@+/, "").toLowerCase() : "";
    if (!clean2) return "";
    if (clean2 === "coordinator" || clean2.startsWith("coordinator")) return "coordinator";
    if (clean2 === "worker" || clean2.startsWith("worker")) return "worker";
    if (clean2 === "qa" || clean2.startsWith("qa")) return "qa";
    return "";
  };
  const resolveEffectiveRoleTools = (roleId) => {
    const chain = [];
    const seen = /* @__PURE__ */ new Set();
    let cur = roles.get(roleId);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift(cur);
      cur = cur.extends ? roles.get(cur.extends) : void 0;
    }
    const allowSet = /* @__PURE__ */ new Set();
    const denySet = /* @__PURE__ */ new Set();
    let hasAllow = false;
    for (const item of chain) {
      if (item.tools?.allow) {
        hasAllow = true;
        for (const t of item.tools.allow) allowSet.add(t);
      }
      if (item.tools?.deny) {
        for (const t of item.tools.deny) denySet.add(t);
      }
    }
    return { ...hasAllow ? { allow: [...allowSet] } : {}, ...denySet.size > 0 ? { deny: [...denySet] } : {} };
  };
  const matchesGrantPattern3 = (toolName, pattern) => {
    const pat = pattern.trim();
    return Boolean(pat) && (pat === toolName || pat.endsWith("*") && pat.length > 1 && toolName.startsWith(pat.slice(0, -1)));
  };
  const roleInheritsBuiltinAllow = (roleId) => {
    const direct = roles.get(roleId);
    if (!direct) return false;
    if (direct.builtin === true) return true;
    if (Array.isArray(direct.tools?.allow)) return false;
    const seen = /* @__PURE__ */ new Set([direct.id]);
    let cur = direct.extends ? roles.get(direct.extends) : void 0;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.builtin === true) return true;
      cur = cur.extends ? roles.get(cur.extends) : void 0;
    }
    return false;
  };
  return {
    async handleTool(name, args, callCtx) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Unknown workbench tool: ${name}`);
      const hasExplicitRole = Boolean(callCtx && (callCtx.role !== void 0 || callCtx.roleId !== void 0));
      const rawRole = typeof callCtx?.role === "string" ? callCtx.role.trim() : "";
      const rawRoleId = typeof callCtx?.roleId === "string" ? callCtx.roleId.trim() : "";
      const resolved = roles.get(rawRoleId || rawRole);
      const category = resolved?.category ?? (rawRole === "coordinator" || rawRole === "worker" || rawRole === "qa" || rawRole === "chat" ? rawRole : rawRole.startsWith("worker.") ? "worker" : rawRole.startsWith("qa.") ? "qa" : rawRole.startsWith("coordinator.") ? "coordinator" : !hasExplicitRole ? inferActorCategory(callCtx?.actor) : "");
      if (hasExplicitRole) {
        const toolMatchesRole = tool.roles.length === 0 || Boolean(category) && tool.roles.includes(category) || Boolean(resolved && tool.roles.includes(resolved.id));
        if (!toolMatchesRole) {
          throw new Error(`Tool "${name}" is not available to role "${rawRole || rawRoleId || "unbound"}"`);
        }
        if (resolved) {
          const policy = resolveEffectiveRoleTools(resolved.id);
          const isQuestionOpen = name === "wb_ticket" && (args?.action === "open_question" || args?.action === "defer");
          const inheritsBuiltin = roleInheritsBuiltinAllow(resolved.id);
          const builtinAutoAllow = inheritsBuiltin && Array.isArray(tool.roles) && (tool.roles.includes(resolved.category) || tool.roles.includes(resolved.id)) && !policy.deny?.includes(name);
          const grantAllowed = Array.from(roleToolGrants.values()).some(
            (g) => (g.roles.includes(resolved.id) || g.roles.includes(resolved.category)) && g.allow.some((p) => matchesGrantPattern3(name, p))
          ) && !policy.deny?.includes(name);
          if (!isQuestionOpen && (policy.deny?.includes(name) || policy.allow && !policy.allow.includes(name) && !builtinAutoAllow && !grantAllowed)) {
            throw new Error(`Tool "${name}" is confined out of role "${resolved.id}"`);
          }
        }
      }
      return tool.execute(args, {
        actor: callCtx?.actor,
        role: category || callCtx?.role,
        ...rawRoleId || resolved?.id ? { roleId: rawRoleId || resolved?.id } : {},
        sessionId: callCtx?.sessionId,
        cwd: callCtx?.cwd,
        workspaceDir: opts.workspaceDir
      });
    },
    listParts: () => reports.map((r) => ({ ...r })),
    getChassis: () => chassis,
    async dispose() {
      if (!opts.signal && !ownController.signal.aborted) ownController.abort();
      listeners.clear();
      tools.clear();
      panels.clear();
      roles.clear();
      roleToolGrants.clear();
      runtimes.clear();
      isolations.clear();
      knowledge.clear();
      stateContributors.clear();
      routes.clear();
    }
  };
}

// parts/worktree-isolation/index.ts
import { existsSync as existsSync5, readFileSync as readFileSync4 } from "node:fs";
import { join as join5, resolve as resolve4 } from "node:path";

// parts/worktree-isolation/git-driver.ts
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync as appendFileSync2, existsSync as existsSync2, lstatSync, readdirSync, readFileSync as readFileSync2, rmdirSync, unlinkSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname as dirname2, isAbsolute, join as join3, resolve as resolve2 } from "node:path";
function runCommand(file, args, cwd) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout?.on("data", (chunk) => out.push(chunk));
    child.stderr?.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on(
      "close",
      (code) => resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      })
    );
  });
}
async function git(cwd, args) {
  const result = await runCommand("git", args, cwd);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`git ${args.join(" ")} \u5931\u8D25 (${result.code}): ${detail}`);
  }
  return result.stdout;
}
function normPath(target) {
  const full = resolve2(target);
  return process.platform === "win32" ? full.toLowerCase() : full;
}
function samePath(left, right) {
  return normPath(left) === normPath(right);
}
function safeTicketId(ticketId) {
  const safe = ticketId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 80);
  return safe || "ticket";
}
async function availableBranch(workspaceDir, base) {
  let branch = base;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const found = await runCommand("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], workspaceDir);
    if (found.code !== 0) return branch;
    branch = `${base}-${randomBytes(3).toString("hex")}`;
  }
  throw new Error(`\u65E0\u6CD5\u4E3A ${base} \u5206\u914D\u53EF\u7528\u5206\u652F\u540D`);
}
async function listRegisteredWorktrees(workspaceDir) {
  const result = await runCommand("git", ["worktree", "list", "--porcelain"], workspaceDir);
  const map = /* @__PURE__ */ new Map();
  if (result.code !== 0) return map;
  let currentPath = "";
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentPath = "";
      continue;
    }
    if (line.startsWith("worktree ")) {
      currentPath = normPath(line.slice("worktree ".length));
      map.set(currentPath, "");
    } else if (line.startsWith("branch ") && currentPath) {
      map.set(currentPath, line.slice("branch ".length).replace(/^refs\/heads\//, ""));
    }
  }
  return map;
}
async function ensureLocalWorktreeExclude(workspaceDir) {
  try {
    const common = (await git(workspaceDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    const excludeFile = join3(isAbsolute(common) ? common : resolve2(workspaceDir, common), "info", "exclude");
    await mkdir(dirname2(excludeFile), { recursive: true });
    const content = existsSync2(excludeFile) ? readFileSync2(excludeFile, "utf8") : "";
    if (!/(^|\r?\n)\.worktrees\/?(\r?\n|$)/.test(content)) {
      appendFileSync2(excludeFile, `${content.length > 0 && !content.endsWith("\n") ? "\n" : ""}.worktrees/
`, "utf8");
    }
  } catch {
  }
}
function resolveUnderWorktrees(target) {
  const full = resolve2(target);
  const segments = full.split(/[\\/]+/).filter(Boolean);
  let index = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i].toLowerCase() === ".worktrees") {
      index = i;
      break;
    }
  }
  if (index <= 0 || index >= segments.length - 1) return void 0;
  return full;
}
function removeLinkEntry(path) {
  try {
    unlinkSync(path);
  } catch {
    try {
      rmdirSync(path);
    } catch {
    }
  }
}
function unlinkLinksRecursively(dirPath) {
  let stat2;
  try {
    stat2 = lstatSync(dirPath);
  } catch {
    return;
  }
  if (stat2.isSymbolicLink()) {
    removeLinkEntry(dirPath);
    return;
  }
  if (!stat2.isDirectory()) return;
  let names;
  try {
    names = readdirSync(dirPath);
  } catch {
    return;
  }
  for (const name of names) unlinkLinksRecursively(join3(dirPath, name));
}
function wipeEntry(path) {
  let stat2;
  try {
    stat2 = lstatSync(path);
  } catch {
    return;
  }
  if (stat2.isSymbolicLink()) {
    removeLinkEntry(path);
    return;
  }
  if (stat2.isDirectory()) {
    let names;
    try {
      names = readdirSync(path);
    } catch {
      return;
    }
    for (const name of names) wipeEntry(join3(path, name));
    try {
      rmdirSync(path);
    } catch {
    }
    return;
  }
  try {
    unlinkSync(path);
  } catch {
  }
}
function wipeSlotDir(target) {
  const full = resolveUnderWorktrees(target);
  if (!full) {
    throw new Error(`\u62D2\u7EDD\u6E05\u7406\u975E .worktrees/ \u69FD\u4F4D\u8DEF\u5F84\uFF08\u9632\u8D8A\u754C\uFF09\uFF1A${target}`);
  }
  let stat2;
  try {
    stat2 = lstatSync(full);
  } catch {
    return;
  }
  if (stat2.isSymbolicLink()) {
    removeLinkEntry(full);
    return;
  }
  if (!stat2.isDirectory()) {
    try {
      unlinkSync(full);
    } catch {
    }
    return;
  }
  for (const name of readdirSync(full)) wipeEntry(join3(full, name));
  try {
    rmdirSync(full);
  } catch {
  }
}
function isWorktreeSlotPath(target) {
  return resolveUnderWorktrees(target) !== void 0;
}
async function prepareTargetDir(workspaceDir, workDir) {
  await runCommand("git", ["worktree", "prune"], workspaceDir).catch(() => {
  });
  const registered = await listRegisteredWorktrees(workspaceDir);
  if (registered.has(normPath(workDir))) {
    throw new Error(`\u5DE5\u4F5C\u76EE\u5F55\u5DF2\u88AB\u6D3B\u8DC3\u7684 Git worktree \u5360\u7528\uFF1A${workDir}`);
  }
  if (existsSync2(workDir)) {
    if (isWorktreeSlotPath(workDir)) {
      wipeSlotDir(workDir);
      if (existsSync2(workDir)) {
        throw new Error(`\u65E0\u6CD5\u5F7B\u5E95\u6E05\u7A7A\u69FD\u4F4D\u6B8B\u7559\uFF08\u53EF\u80FD\u88AB\u8FDB\u7A0B\u5360\u7528\uFF09\uFF1A${workDir}`);
      }
    } else if (readdirSync(workDir).length === 0) {
      await rm(workDir, { recursive: true, force: true });
    } else {
      throw new Error(`\u5DE5\u4F5C\u76EE\u5F55\u5DF2\u5B58\u5728\u975E\u7A7A\u6B8B\u7559\u6587\u4EF6\uFF0C\u65E0\u6CD5\u6302\u8F7D Git worktree\uFF1A${workDir}`);
    }
  }
  await ensureLocalWorktreeExclude(workspaceDir);
  await mkdir(dirname2(workDir), { recursive: true });
}
async function tryAttachBranch(ticketId, workspaceDir, branch, targetWorkDir) {
  const refCheck = await runCommand("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], workspaceDir);
  if (refCheck.code !== 0) return void 0;
  const workDir = isAbsolute(targetWorkDir) ? resolve2(targetWorkDir) : resolve2(workspaceDir, targetWorkDir);
  const registered = await listRegisteredWorktrees(workspaceDir);
  if ([...registered.values()].includes(branch)) return void 0;
  await prepareTargetDir(workspaceDir, workDir);
  await git(workspaceDir, ["worktree", "add", workDir, branch]);
  return { workDir, driverId: "git-worktree", meta: { branch, workspaceDir, ticketId } };
}
function createGitWorktreeDriver() {
  const id = "git-worktree";
  const checkRepo = async (workspaceDir) => {
    try {
      const result = await git(workspaceDir, ["rev-parse", "--is-inside-work-tree"]);
      return result.trim() === "true";
    } catch {
      return false;
    }
  };
  return {
    id,
    isAvailable: checkRepo,
    async prepare(ticketId, workspaceDir, opts) {
      if (!await checkRepo(workspaceDir)) {
        throw new Error(`\u5DE5\u4F5C\u533A\u4E0D\u662F\u6709\u6548\u7684 Git \u4ED3\u5E93\uFF0C\u65E0\u6CD5\u521B\u5EFA git-worktree \u9694\u79BB\u73AF\u5883\uFF1A${workspaceDir}`);
      }
      const safe = safeTicketId(ticketId);
      const target = opts?.targetWorkDir?.trim();
      const workDir = target ? isAbsolute(target) ? resolve2(target) : resolve2(workspaceDir, target) : join3(workspaceDir, ".worktrees", safe);
      await prepareTargetDir(workspaceDir, workDir);
      const branch = await availableBranch(workspaceDir, `worktree/${safe}`);
      await git(workspaceDir, ["worktree", "add", "-b", branch, workDir, "HEAD"]);
      return { workDir, driverId: id, meta: { branch, workspaceDir, ticketId } };
    },
    async diff(workDir) {
      const status = (await git(workDir, ["status", "--short"])).trimEnd();
      const patch = (await git(workDir, ["diff", "HEAD"])).trimEnd();
      return [status, patch].filter(Boolean).join("\n");
    },
    async merge(workDir, workspaceDir) {
      const branch = (await git(workDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      if (!branch || branch === "HEAD") throw new Error("\u65E0\u6CD5\u5408\u5E76\u6E38\u79BB HEAD \u7684 worktree");
      await git(workDir, ["add", "-A"]);
      const staged = await runCommand("git", ["diff", "--cached", "--quiet"], workDir);
      if (staged.code === 1) {
        await git(workDir, [
          "-c",
          "user.name=dsh-workbench",
          "-c",
          "user.email=dsh@workbench.local",
          "commit",
          "-m",
          `worktree isolation: ${branch}`
        ]);
      } else if (staged.code !== 0) {
        throw new Error(`\u65E0\u6CD5\u68C0\u67E5\u6682\u5B58\u533A\u53D8\u66F4\uFF1A${staged.stderr.trim()}`);
      }
      const target = (await git(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      if (!target || target === "HEAD") throw new Error("\u65E0\u6CD5\u5411\u6E38\u79BB HEAD \u7684\u4E3B\u5DE5\u4F5C\u533A\u5408\u5E76");
      await git(workspaceDir, ["merge", "--no-edit", branch]);
    },
    async cleanup(workDir) {
      if (!existsSync2(workDir)) return;
      let mainRoot = "";
      try {
        const common = (await git(workDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
        mainRoot = isAbsolute(common) ? dirname2(common) : dirname2(resolve2(workDir, common));
      } catch {
      }
      if (mainRoot && samePath(workDir, mainRoot)) {
        throw new Error("\u62D2\u7EDD\u6E05\u7406\u4E3B\u5DE5\u4F5C\u533A\u6839\u76EE\u5F55");
      }
      unlinkLinksRecursively(workDir);
      let removeError;
      if (mainRoot) {
        try {
          await git(mainRoot, ["worktree", "remove", "--force", workDir]);
        } catch (error) {
          removeError = error;
        }
      }
      if (existsSync2(workDir) && isWorktreeSlotPath(workDir)) {
        wipeSlotDir(workDir);
        if (mainRoot) await runCommand("git", ["worktree", "prune"], mainRoot).catch(() => {
        });
      }
      if (existsSync2(workDir)) throw removeError ?? new Error(`\u65E0\u6CD5\u6E05\u7406\u9694\u79BB\u5DE5\u4F5C\u533A\uFF1A${workDir}`);
    }
  };
}

// parts/worktree-isolation/safe-merge.ts
import { spawn as spawn2 } from "node:child_process";
import { existsSync as existsSync3 } from "node:fs";
function runGit(cwd, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn2("git", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout?.on("data", (c) => out.push(c));
    child.stderr?.on("data", (c) => err.push(c));
    child.on("error", reject);
    child.on(
      "close",
      (code) => resolvePromise({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      })
    );
  });
}
async function safeMergeWorktree(driver, workDir, workspaceDir) {
  if (driver.id === "none") {
    return { ok: true, merged: false, workDir };
  }
  if (driver.id !== "git-worktree") {
    try {
      await driver.merge(workDir, workspaceDir);
      await driver.cleanup(workDir);
      return { ok: true, merged: true, workDir };
    } catch (err) {
      const isConflict = Boolean(err && typeof err === "object" && err.conflict === true);
      return {
        ok: false,
        merged: false,
        ...isConflict ? { conflict: true } : {},
        workDir,
        detail: err instanceof Error ? err.message : String(err)
      };
    }
  }
  if (!existsSync3(workDir)) {
    return { ok: false, merged: false, workDir, detail: `Worktree directory missing: ${workDir}` };
  }
  const branchRes = await runGit(workDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.stdout.trim();
  if (branchRes.code !== 0 || !branch || branch === "HEAD") {
    return { ok: false, merged: false, workDir, detail: "Cannot merge detached worktree HEAD" };
  }
  const addRes = await runGit(workDir, ["add", "-A", "--", ".", ":!.workbench", ":!.worktrees"]);
  if (addRes.code !== 0) {
    return { ok: false, merged: false, branch, workDir, detail: addRes.stderr.trim() || addRes.stdout.trim() };
  }
  await runGit(workDir, ["reset", "-q", "HEAD", "--", ".workbench", ".worktrees"]).catch(() => {
  });
  const staged = await runGit(workDir, ["diff", "--cached", "--quiet"]);
  if (staged.code === 1) {
    const commitRes = await runGit(workDir, [
      "-c",
      "user.name=dsh-workbench",
      "-c",
      "user.email=dsh@workbench.local",
      "commit",
      "-m",
      `worktree isolation: ${branch}`
    ]);
    if (commitRes.code !== 0) {
      return { ok: false, merged: false, branch, workDir, detail: commitRes.stderr.trim() || commitRes.stdout.trim() };
    }
  }
  const mergeRes = await runGit(workspaceDir, ["merge", "--no-commit", "--no-ff", branch]);
  if (mergeRes.code !== 0) {
    await runGit(workspaceDir, ["merge", "--abort"]).catch(() => {
    });
    const detail = (mergeRes.stderr || mergeRes.stdout || "Merge conflict").trim();
    return { ok: false, merged: false, conflict: true, branch, workDir, detail };
  }
  await runGit(workspaceDir, ["reset", "-q", "HEAD", "--", ".workbench", ".worktrees"]).catch(() => {
  });
  const mergeHead = await runGit(workspaceDir, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  if (mergeHead.code === 0) {
    const finalize = await runGit(workspaceDir, [
      "-c",
      "user.name=dsh-workbench",
      "-c",
      "user.email=dsh@workbench.local",
      "commit",
      "-m",
      `merge(worktree): ${branch}`
    ]);
    if (finalize.code !== 0) {
      await runGit(workspaceDir, ["merge", "--abort"]).catch(() => {
      });
      return { ok: false, merged: false, branch, workDir, detail: finalize.stderr.trim() || finalize.stdout.trim() };
    }
  }
  await driver.cleanup(workDir).catch(() => {
  });
  await runGit(workspaceDir, ["worktree", "prune"]).catch(() => {
  });
  if (branch.startsWith("worktree/")) {
    await runGit(workspaceDir, ["branch", "-D", branch]).catch(() => {
    });
  }
  return { ok: true, merged: true, branch, workDir };
}

// parts/worktree-isolation/shadow-driver.ts
import { createHash } from "node:crypto";
import { existsSync as existsSync4, lstatSync as lstatSync2, mkdirSync as mkdirSync2, readdirSync as readdirSync2, readFileSync as readFileSync3, writeFileSync } from "node:fs";
import { copyFile, cp, mkdir as mkdir2, mkdtemp, readdir, readFile, rm as rm2, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname as dirname3, isAbsolute as isAbsolute2, join as join4, relative, resolve as resolve3 } from "node:path";
var SHADOW_SKIP = /* @__PURE__ */ new Set([".git", "node_modules", ".worktrees"]);
var BASELINE_DIR = ".shadow-baselines";
var shouldSkip = (name) => SHADOW_SKIP.has(name);
var normPathKey = (target) => {
  const full = resolve3(target);
  return process.platform === "win32" ? full.toLowerCase() : full;
};
var baselineFileFor = (workspaceDir, workDir) => {
  const key = createHash("sha256").update(normPathKey(workDir)).digest("hex").slice(0, 16);
  return join4(workspaceDir, ".workbench", BASELINE_DIR, `${key}.json`);
};
var ShadowMergeConflictError = class extends Error {
  conflict = true;
  paths;
  constructor(paths) {
    super(`shadow-dir \u5408\u5E76\u51B2\u7A81\uFF08\u4E3B\u5DE5\u7A0B\u5728\u9694\u79BB\u65BD\u5DE5\u671F\u95F4\u5DF2\u4FEE\u6539\u540C\u4E00\u6587\u4EF6\uFF09\uFF1A${paths.join(", ")}`);
    this.name = "ShadowMergeConflictError";
    this.paths = paths;
  }
};
function isProtectedWorkbenchPath(relPath) {
  const norm = relPath.replaceAll("\\", "/");
  return norm === "timeline.jsonl" || norm === "review.md" || norm.endsWith("/review.md") || norm === "tickets" || norm.startsWith("tickets/") || norm === ".workbench" || norm.startsWith(".workbench/");
}
async function collectFiles(root, rel = "", out = /* @__PURE__ */ new Map()) {
  for (const entry of await readdir(join4(root, rel), { withFileTypes: true })) {
    if (shouldSkip(entry.name) || entry.isSymbolicLink()) continue;
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (isProtectedWorkbenchPath(relPath)) continue;
    const full = join4(root, relPath);
    let st;
    try {
      st = lstatSync2(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) await collectFiles(root, relPath, out);
    else if (st.isFile()) out.set(relPath, full);
  }
  return out;
}
async function fileHash(filePath) {
  const buf = await readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}
async function sameContent(left, right) {
  const [a, b] = await Promise.all([stat(left), stat(right)]);
  if (a.size !== b.size) return false;
  const [leftBuf, rightBuf] = await Promise.all([readFile(left), readFile(right)]);
  return leftBuf.equals(rightBuf);
}
function readDiskBaseline(workspaceDir, workDir) {
  const file = baselineFileFor(workspaceDir, workDir);
  if (!existsSync4(file)) return void 0;
  try {
    const raw2 = JSON.parse(readFileSync3(file, "utf8"));
    const hashes = /* @__PURE__ */ new Map();
    for (const [k, v] of Object.entries(raw2.hashes ?? {})) {
      if (typeof v === "string") hashes.set(k, v);
    }
    const files = new Set(
      Array.isArray(raw2.files) ? raw2.files.filter((x) => typeof x === "string") : [...hashes.keys()]
    );
    return { workspaceDir, files, hashes, completeHashes: true };
  } catch {
    return void 0;
  }
}
async function matchesBaseline(relPath, filePath, state) {
  const expected = state?.hashes.get(relPath);
  if (!expected) return false;
  return await fileHash(filePath) === expected;
}
async function shadowChanges(workDir, workspaceDir, state) {
  const [shadow, workspace] = await Promise.all([collectFiles(workDir), collectFiles(workspaceDir)]);
  const changes = [];
  for (const [relPath, shadowPath] of shadow) {
    const workspacePath = workspace.get(relPath);
    if (!workspacePath) {
      if (!state?.files.has(relPath) || !await matchesBaseline(relPath, shadowPath, state)) {
        changes.push({ kind: "A", path: relPath });
      }
    } else if (!await sameContent(workspacePath, shadowPath)) {
      if (state?.hashes && await matchesBaseline(relPath, shadowPath, state)) {
        continue;
      }
      changes.push({ kind: "M", path: relPath });
    }
  }
  if (state) {
    for (const relPath of workspace.keys()) {
      if (!shadow.has(relPath) && state.files.has(relPath) && !isProtectedWorkbenchPath(relPath)) {
        changes.push({ kind: "D", path: relPath });
      }
    }
  }
  return changes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
function createShadowDirDriver() {
  const id = "shadow-dir";
  const baselines = /* @__PURE__ */ new Map();
  const loadState = (workDir, workspaceDir) => {
    const k = normPathKey(workDir);
    const cur = baselines.get(k);
    if (cur && (cur.completeHashes || cur.hashes.size > 0)) return cur;
    const disk = readDiskBaseline(workspaceDir, workDir);
    if (disk) {
      baselines.set(k, disk);
      return disk;
    }
    return cur;
  };
  return {
    id,
    async isAvailable() {
      return true;
    },
    restoreBaseline(workDir, workspaceDir, baselineFiles) {
      const k = normPathKey(workDir);
      const cur = baselines.get(k);
      if (cur && cur.completeHashes) return;
      const disk = readDiskBaseline(workspaceDir, workDir);
      if (disk) {
        baselines.set(k, disk);
        return;
      }
      if (!cur) {
        baselines.set(k, {
          workspaceDir,
          files: new Set(baselineFiles),
          hashes: /* @__PURE__ */ new Map(),
          completeHashes: false
        });
      }
    },
    async prepare(ticketId, workspaceDir, opts) {
      let workDir;
      const requestedTarget = opts?.targetWorkDir?.trim();
      if (requestedTarget) {
        workDir = isAbsolute2(requestedTarget) ? resolve3(requestedTarget) : resolve3(workspaceDir, requestedTarget);
        if (existsSync4(workDir)) {
          if (readdirSync2(workDir).length === 0) {
            await rm2(workDir, { recursive: true, force: true });
          } else {
            throw new Error(`\u76EE\u6807\u76EE\u5F55\u5DF2\u5B58\u5728\u975E\u7A7A\u6B8B\u7559\u6587\u4EF6\uFF0C\u65E0\u6CD5\u521B\u5EFA shadow-dir \u9694\u79BB\u5DE5\u4F5C\u533A\uFF1A${workDir}`);
          }
        }
        await mkdir2(workDir, { recursive: true });
      } else {
        workDir = await mkdtemp(join4(tmpdir(), "dsh-shadow-"));
      }
      try {
        await cp(workspaceDir, workDir, {
          recursive: true,
          filter: (src) => {
            const rel = relative(workspaceDir, src).replaceAll("\\", "/");
            if (rel === "") return true;
            try {
              if (lstatSync2(src).isSymbolicLink()) return false;
            } catch {
              return false;
            }
            if (rel.split("/").some(shouldSkip)) return false;
            return !isProtectedWorkbenchPath(rel);
          }
        });
      } catch (err) {
        await rm2(workDir, { recursive: true, force: true });
        throw err;
      }
      const collected = await collectFiles(workDir);
      const hashes = /* @__PURE__ */ new Map();
      for (const [relPath, fullPath] of collected) {
        hashes.set(relPath, await fileHash(fullPath));
      }
      const baselineFiles = [...collected.keys()].sort();
      baselines.set(normPathKey(workDir), { workspaceDir, files: new Set(baselineFiles), hashes, completeHashes: true });
      const bFile = baselineFileFor(workspaceDir, workDir);
      mkdirSync2(dirname3(bFile), { recursive: true });
      writeFileSync(bFile, JSON.stringify({ files: baselineFiles, hashes: Object.fromEntries(hashes) }), "utf8");
      return { workDir, driverId: id, meta: { workspaceDir, ticketId, baselineFiles } };
    },
    async diff(workDir) {
      const state = baselines.get(normPathKey(workDir));
      if (!state) throw new Error(`\u672A\u77E5\u7684 shadow-dir \u5DE5\u4F5C\u76EE\u5F55\uFF1A${workDir}`);
      return (await shadowChanges(workDir, state.workspaceDir, state)).map((change) => `${change.kind} ${change.path}`).join("\n");
    },
    async merge(workDir, workspaceDir) {
      const state = loadState(workDir, workspaceDir);
      const [shadow, workspace] = await Promise.all([collectFiles(workDir), collectFiles(workspaceDir)]);
      const allPaths = /* @__PURE__ */ new Set([...state ? state.files : [], ...shadow.keys(), ...workspace.keys()]);
      const hasFullBase = Boolean(state && (state.completeHashes || state.hashes.size > 0 || state.files.size === 0));
      const conflicts = [];
      const toCopy = [];
      const toDelete = [];
      for (const relPath of [...allPaths].sort()) {
        if (isProtectedWorkbenchPath(relPath)) continue;
        const workerHash = shadow.has(relPath) ? await fileHash(shadow.get(relPath)) : void 0;
        const mainHash = workspace.has(relPath) ? await fileHash(workspace.get(relPath)) : void 0;
        if (workerHash === mainHash) continue;
        if (hasFullBase && state) {
          const baseHash = state.hashes.get(relPath);
          if (workerHash === baseHash) continue;
          if (mainHash !== baseHash) {
            conflicts.push(relPath);
            continue;
          }
          if (workerHash === void 0) toDelete.push(relPath);
          else toCopy.push(relPath);
        } else {
          conflicts.push(relPath);
        }
      }
      if (conflicts.length > 0) throw new ShadowMergeConflictError(conflicts);
      for (const relPath of toDelete) {
        await rm2(join4(workspaceDir, relPath), { recursive: true, force: true });
      }
      for (const relPath of toCopy) {
        const dest = join4(workspaceDir, relPath);
        await mkdir2(dirname3(dest), { recursive: true });
        await rm2(dest, { recursive: true, force: true });
        await copyFile(join4(workDir, relPath), dest);
      }
    },
    async cleanup(workDir) {
      const k = normPathKey(workDir);
      const wsDir = baselines.get(k)?.workspaceDir;
      baselines.delete(k);
      if (wsDir) await rm2(baselineFileFor(wsDir, workDir), { force: true }).catch(() => {
      });
      await rm2(workDir, { recursive: true, force: true });
    }
  };
}
function createNoneDriver() {
  return {
    id: "none",
    async isAvailable() {
      return true;
    },
    async prepare(ticketId, workspaceDir) {
      return { workDir: workspaceDir, driverId: "none", meta: { ticketId } };
    },
    async diff() {
      return "";
    },
    async merge() {
    },
    async cleanup() {
    }
  };
}

// parts/worktree-isolation/index.ts
function readTicketMeta(ticketDir) {
  try {
    const raw2 = JSON.parse(readFileSync4(join5(ticketDir, "meta.json"), "utf8"));
    return raw2 && typeof raw2 === "object" && !Array.isArray(raw2) ? raw2 : {};
  } catch {
    return {};
  }
}
function findTicketMetaInWorkspace(workspaceDir, ticketId) {
  const ticketsRoot = resolveTicketsRoot(workspaceDir);
  for (const col of ["in-progress", "in-review", "backlog", "done"]) {
    const meta = readTicketMeta(join5(ticketsRoot, col, ticketId));
    if (Object.keys(meta).length > 0) return meta;
  }
  return {};
}
var worktreeIsolationPart = {
  id: "worktree-isolation",
  name: "\u6267\u884C\u9694\u79BB\u5DE5\u4F5C\u533A",
  summary: "\u63D0\u4F9B git-worktree\u3001shadow-dir \u4E0E\u5171\u4EAB\u76EE\u5F55\u4E09\u79CD\u7269\u7406\u9694\u79BB\u9A71\u52A8\uFF0C\u652F\u6301\u69FD\u4F4D\u91CD\u6302\u8F7D\u4E0E\u5148\u9A8C\u540E\u5408\u51B2\u7A81\u4E2D\u6B62\u62A4\u680F\u3002",
  requires: [],
  provides: ["isolation:git-worktree", "isolation:shadow-dir", "isolation:none", "lifecycle:worktree-merge"],
  standalone: true,
  mount(chassis) {
    const gitDriver = createGitWorktreeDriver();
    const shadowDriver = createShadowDirDriver();
    const noneDriver = createNoneDriver();
    const byId = /* @__PURE__ */ new Map([
      [gitDriver.id, gitDriver],
      [shadowDriver.id, shadowDriver],
      [noneDriver.id, noneDriver]
    ]);
    chassis.registerIsolation(gitDriver);
    chassis.registerIsolation(shadowDriver);
    chassis.registerIsolation(noneDriver);
    const activeHandles = /* @__PURE__ */ new Map();
    let mergeChain2 = Promise.resolve();
    chassis.onPrepareWorker?.(async ({ ticketId, isolation, workspaceDir, slotDir }) => {
      const existing = activeHandles.get(ticketId);
      if (existing && existsSync5(existing.handle.workDir) && (!slotDir || samePath(existing.handle.workDir, slotDir))) {
        return {
          workDir: existing.handle.workDir,
          driverId: existing.handle.driverId,
          branch: typeof existing.handle.meta.branch === "string" ? existing.handle.meta.branch : void 0,
          meta: existing.handle.meta
        };
      }
      const requested = (isolation || "none").trim();
      if (requested === "none") return { workDir: workspaceDir, driverId: "none" };
      const chosen = byId.get(requested);
      if (!chosen) {
        throw new Error(`\u4E0D\u652F\u6301\u7684\u9694\u79BB\u9A71\u52A8 "${requested}"\uFF0C\u65E0\u6CD5\u4E3A\u5DE5\u5355 ${ticketId} \u51C6\u5907\u9694\u79BB\u5DE5\u4F5C\u533A`);
      }
      if (!await chosen.isAvailable(workspaceDir)) {
        if (requested === "git-worktree") {
          throw new Error(`\u5DE5\u5355 ${ticketId} \u8981\u6C42\u4F7F\u7528 git-worktree \u9694\u79BB\uFF0C\u4F46\u5DE5\u4F5C\u533A "${workspaceDir}" \u4E0D\u662F\u53EF\u7528\u7684 Git \u4ED3\u5E93\uFF0C\u5DF2\u62D2\u7EDD\u964D\u7EA7\u6267\u884C`);
        }
        throw new Error(`\u9694\u79BB\u9A71\u52A8 "${requested}" \u5728\u5DE5\u4F5C\u533A "${workspaceDir}" \u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u51C6\u5907\u5DE5\u5355 ${ticketId}`);
      }
      let handle;
      if (slotDir) {
        const diskMeta = findTicketMetaInWorkspace(workspaceDir, ticketId);
        const existingBranch = typeof diskMeta.branch === "string" ? diskMeta.branch.trim() : "";
        const resolvedSlot = resolve4(slotDir);
        if (requested === "git-worktree") {
          if (existsSync5(resolvedSlot) && existsSync5(join5(resolvedSlot, ".git")) && existingBranch) {
            handle = { workDir: resolvedSlot, driverId: "git-worktree", meta: { branch: existingBranch, workspaceDir, ticketId } };
          } else if (existingBranch && !existsSync5(resolvedSlot)) {
            handle = await tryAttachBranch(ticketId, workspaceDir, existingBranch, resolvedSlot);
          }
        } else if (requested === "shadow-dir" && existsSync5(resolvedSlot)) {
          const baselineFiles = Array.isArray(diskMeta.baselineFiles) ? diskMeta.baselineFiles.filter((item) => typeof item === "string") : [];
          shadowDriver.restoreBaseline(resolvedSlot, workspaceDir, baselineFiles);
          handle = { workDir: resolvedSlot, driverId: "shadow-dir", meta: { workspaceDir, ticketId, baselineFiles } };
        }
      }
      handle ??= await chosen.prepare(ticketId, workspaceDir, slotDir ? { targetWorkDir: slotDir } : void 0);
      activeHandles.set(ticketId, { driver: chosen, handle, workspaceDir });
      return {
        workDir: handle.workDir,
        driverId: handle.driverId,
        branch: typeof handle.meta.branch === "string" ? handle.meta.branch : void 0,
        meta: handle.meta,
        cleanup: async () => {
          activeHandles.delete(ticketId);
          await chosen.cleanup(handle.workDir);
        }
      };
    });
    chassis.onFinalizeTicket?.(async ({ ticketId, workspaceDir, ticketDir, meta }) => {
      const entry = activeHandles.get(ticketId);
      const diskMeta = readTicketMeta(ticketDir);
      const mergedMeta = { ...diskMeta, ...meta ?? {} };
      const workDir = entry?.handle.workDir ?? (typeof mergedMeta.workDir === "string" ? mergedMeta.workDir.trim() : "");
      const driverId = entry?.driver.id ?? (typeof mergedMeta.isolationDriver === "string" ? mergedMeta.isolationDriver.trim() : "");
      const wsDir = entry?.workspaceDir ?? workspaceDir;
      if (!workDir || driverId === "none" || samePath(workDir, wsDir)) {
        return { ok: true, merged: false };
      }
      const driver = entry?.driver ?? byId.get(driverId || "git-worktree") ?? gitDriver;
      if (driver.id === "shadow-dir" && Array.isArray(mergedMeta.baselineFiles)) {
        shadowDriver.restoreBaseline(
          workDir,
          wsDir,
          mergedMeta.baselineFiles.filter((item) => typeof item === "string")
        );
      }
      const run = mergeChain2.then(() => safeMergeWorktree(driver, workDir, wsDir));
      mergeChain2 = run.then(() => void 0, () => void 0);
      const outcome = await run;
      if (outcome.ok) {
        activeHandles.delete(ticketId);
        chassis.emit?.("worktree.merged", { ticketId, ...outcome });
        chassis.timeline?.append({
          kind: "system",
          topic: ticketId,
          actor: "worktree-isolation",
          summary: `\u5DE5\u5355 ${ticketId} \u9694\u79BB\u5DE5\u4F5C\u533A\uFF08${outcome.branch ?? driver.id}\uFF09\u5DF2\u5408\u5165\u4E3B\u5206\u652F`,
          data: { ticketId, ...outcome }
        });
        return { ok: true, merged: outcome.merged, branch: outcome.branch, workDir: outcome.workDir };
      }
      chassis.emit?.("worktree.conflict", { ticketId, ...outcome });
      chassis.timeline?.append({
        kind: "sync",
        topic: ticketId,
        actor: "worktree-isolation",
        to: "coordinator",
        summary: `\u5DE5\u5355 ${ticketId} \u5408\u5E76\u51B2\u7A81\uFF08\u4E3B\u5DE5\u4F5C\u533A\u4FDD\u6301\u5E72\u51C0\uFF0C\u9694\u79BB\u5DE5\u4F5C\u533A\u4FDD\u7559\u4E8E ${outcome.workDir}\uFF09\uFF1A${outcome.detail ?? "\u5408\u5E76\u51B2\u7A81"}`,
        data: { ticketId, ...outcome }
      });
      return {
        ok: false,
        conflict: outcome.conflict,
        branch: outcome.branch,
        workDir: outcome.workDir,
        detail: outcome.detail
      };
    });
  }
};

// parts/python-runtime/index.ts
import { spawn as spawn3 } from "node:child_process";
import { mkdirSync as mkdirSync3 } from "node:fs";
import { tmpdir as tmpdir2 } from "node:os";
import { join as join6 } from "node:path";
import { fileURLToPath } from "node:url";

// parts/python-runtime/proc.ts
import { execFile, spawnSync } from "node:child_process";
function detectPythonExecutable() {
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const candidate of candidates) {
    try {
      const probe = spawnSync(candidate, ["-c", "import sys; assert sys.version_info[0] == 3; print(sys.executable)"], {
        encoding: "utf8",
        timeout: 5e3,
        windowsHide: true
      });
      if (probe.error || probe.status !== 0) continue;
      const executable = (probe.stdout ?? "").trim().split(/\r?\n/).pop()?.trim();
      if (executable) return executable;
    } catch {
    }
  }
  return null;
}
function writeFrame(child, frame) {
  return new Promise((resolve19, reject) => {
    const onError = (error) => {
      child.stdin.off("error", onError);
      reject(error);
    };
    child.stdin.once("error", onError);
    child.stdin.write(frame, (error) => {
      child.stdin.off("error", onError);
      if (error) reject(error);
      else resolve19();
    });
  });
}
function normalizeResponse(raw2) {
  if (!raw2 || typeof raw2 !== "object") throw new Error("Python \u8FD0\u884C\u65F6\u8FD4\u56DE\u4E86\u975E\u5BF9\u8C61\u54CD\u5E94");
  const value = raw2;
  const images = Array.isArray(value.images) ? value.images.flatMap((image) => {
    if (!image || typeof image !== "object") return [];
    const record = image;
    if (typeof record.mimeType !== "string" || typeof record.base64 !== "string") return [];
    return [{ mimeType: record.mimeType, base64: record.base64 }];
  }) : [];
  const result = {
    ok: value.ok === true,
    output: typeof value.inlineText === "string" ? value.inlineText : "",
    bytes: typeof value.bytes === "number" && Number.isFinite(value.bytes) ? value.bytes : 0,
    images
  };
  if (typeof value.spilledPath === "string") result.spilledPath = value.spilledPath;
  return result;
}
function killProcessTree(child, force = false) {
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3e3 }, () => {
      });
    } catch {
    }
  }
  try {
    child.kill(force ? "SIGKILL" : void 0);
  } catch {
  }
}

// parts/python-runtime/index.ts
var BOOT_SCRIPT = fileURLToPath(new URL("./boot.py", import.meta.url));
var MAX_FRAME_BYTES = 64 * 1024 * 1024;
var DEFAULT_TIMEOUT_MS = 12e4;
var MAX_POOL_SIZE = 8;
var PersistentPythonSession = class {
  options;
  captureDir;
  child = null;
  queue = Promise.resolve();
  chunks = [];
  buffered = 0;
  pending = null;
  deadError = null;
  stderrTail = "";
  disposed = false;
  constructor(options = {}) {
    this.options = options;
    this.captureDir = options.captureDir ?? join6(tmpdir2(), "dsh-python-runtime");
  }
  get pid() {
    return this.child?.pid;
  }
  get isDisposed() {
    return this.disposed;
  }
  exec(code) {
    if (typeof code !== "string") return Promise.reject(new TypeError("code \u5FC5\u987B\u4E3A\u5B57\u7B26\u4E32"));
    const run = this.queue.then(() => this.runWithTimeout(code));
    this.queue = run.then(() => void 0, () => void 0);
    return run;
  }
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.chunks = [];
    this.buffered = 0;
    this.failPending(new Error("PersistentPythonSession has been disposed"));
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const force = setTimeout(() => killProcessTree(child, true), 1e3);
    force.unref();
    let hardStop;
    const exited = new Promise((resolve19) => {
      hardStop = setTimeout(resolve19, 4e3);
      hardStop.unref();
      child.once("exit", resolve19);
    });
    try {
      child.stdin.end();
    } catch {
    }
    killProcessTree(child, false);
    try {
      await exited;
    } finally {
      clearTimeout(force);
      if (hardStop) clearTimeout(hardStop);
    }
  }
  /** Terminate only the broken/timed-out child process so the session auto-recovers on next exec(). */
  resetOnError(error) {
    const child = this.child;
    this.child = null;
    this.chunks = [];
    this.buffered = 0;
    this.failPending(error);
    this.deadError = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.stdin.end();
    } catch {
    }
    killProcessTree(child, false);
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) killProcessTree(child, true);
    }, 500);
    force.unref();
  }
  async runWithTimeout(code) {
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (timeoutMs <= 0) return this.runOnce(code);
    let timer;
    try {
      return await Promise.race([
        this.runOnce(code),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`Python \u6267\u884C\u8D85\u65F6\uFF08>${timeoutMs}ms\uFF09\uFF0C\u5DF2\u91CD\u7F6E\u5F53\u524D\u5B50\u8FDB\u7A0B\uFF0C\u4E0B\u6B21\u8C03\u7528\u5C06\u81EA\u52A8\u6062\u590D`);
            this.resetOnError(error);
            reject(error);
          }, timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async runOnce(code) {
    const child = this.ensureStarted();
    if (this.deadError) throw this.deadError;
    const body = Buffer.from(code, "utf8");
    const header = Buffer.alloc(8);
    header.writeBigUInt64LE(BigInt(body.length));
    await writeFrame(child, Buffer.concat([header, body]));
    const size = Number((await this.readExact(8)).readBigUInt64LE(0));
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FRAME_BYTES) {
      const err = new Error(`Python \u8FD0\u884C\u65F6\u8FD4\u56DE\u975E\u6CD5\u5E27\u957F\u5EA6: ${size}`);
      this.resetOnError(err);
      throw err;
    }
    const payload = await this.readExact(size);
    let raw2;
    try {
      raw2 = JSON.parse(payload.toString("utf8"));
    } catch {
      const err = new Error("Python \u8FD0\u884C\u65F6\u8FD4\u56DE\u4E86\u65E0\u6CD5\u89E3\u6790\u7684 JSON");
      this.resetOnError(err);
      throw err;
    }
    return normalizeResponse(raw2);
  }
  ensureStarted() {
    if (this.disposed) throw new Error("PersistentPythonSession has been disposed");
    if (this.child) return this.child;
    const pythonPath = this.options.pythonPath ?? detectPythonExecutable();
    if (!pythonPath) throw new Error("\u672A\u627E\u5230\u53EF\u7528\u7684 Python 3 \u53EF\u6267\u884C\u6587\u4EF6\uFF08\u5DF2\u5C1D\u8BD5 python3 \u4E0E python\uFF09");
    mkdirSync3(this.captureDir, { recursive: true });
    this.chunks = [];
    this.buffered = 0;
    this.deadError = null;
    this.stderrTail = "";
    const child = spawn3(pythonPath, [BOOT_SCRIPT, "--capture-dir", this.captureDir], {
      cwd: this.options.cwd,
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        ...this.options.env,
        WB_PY_CAPTURE_DIR: this.captureDir
      },
      stdio: "pipe",
      windowsHide: true
    });
    this.child = child;
    child.unref();
    const unrefStream = (s) => s?.unref?.();
    unrefStream(child.stdin);
    unrefStream(child.stdout);
    unrefStream(child.stderr);
    const killOnExit = () => killProcessTree(child, true);
    process.once("exit", killOnExit);
    child.stdout.on("data", (chunk) => {
      if (this.child !== child) return;
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      this.pumpRead();
    });
    child.stderr.on("data", (chunk) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4e3);
    });
    child.on("error", (error) => {
      if (this.child !== child) return;
      this.failPending(new Error(`\u542F\u52A8 Python \u8FD0\u884C\u65F6\u5931\u8D25: ${error.message}`));
    });
    child.stdin.on("error", (error) => {
      if (this.child !== child) return;
      this.failPending(error);
    });
    child.on("exit", (code, signal) => {
      process.off("exit", killOnExit);
      if (this.child !== child) return;
      this.child = null;
      const tail = this.stderrTail.trim();
      this.failPending(new Error(`Python \u8FD0\u884C\u65F6\u610F\u5916\u9000\u51FA (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail}` : ""}`));
    });
    return child;
  }
  readExact(size) {
    if (this.deadError) return Promise.reject(this.deadError);
    if (this.pending) return Promise.reject(new Error("\u4E0D\u5141\u8BB8\u5E76\u53D1\u8BFB\u53D6 Python \u534F\u8BAE\u5E27"));
    return new Promise((resolve19, reject) => {
      this.pending = { size, resolve: resolve19, reject };
      this.pumpRead();
    });
  }
  pumpRead() {
    const pending = this.pending;
    if (!pending || this.buffered < pending.size) return;
    const merged = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.buffered);
    this.chunks = merged.length > pending.size ? [merged.subarray(pending.size)] : [];
    this.buffered = merged.length - pending.size;
    this.pending = null;
    pending.resolve(merged.subarray(0, pending.size));
  }
  failPending(error) {
    this.deadError = error;
    const pending = this.pending;
    this.pending = null;
    pending?.reject(error);
  }
};
var pythonRuntimePart = {
  id: "python-runtime",
  name: "\u5E38\u9A7B Python \u8FD0\u884C\u65F6",
  summary: "\u6309\u4F1A\u8BDD\u4E0E\u5DE5\u4F5C\u76EE\u5F55\u9694\u79BB\u7684\u5E38\u9A7B wb_python \u5DE5\u5177\uFF1A\u8DE8\u8F6E\u6B21\u4FDD\u7559\u5185\u5B58\u53D8\u91CF\u4E0E\u76EE\u5F55\uFF0C\u652F\u6301\u8D85\u65F6\u81EA\u6108\u3001\u56FE\u7247\u5C55\u793A\u4E0E\u5B89\u5168\u6EA2\u51FA\u843D\u76D8\u3002",
  requires: ["python"],
  provides: ["tool:wb_python", "runtime:python"],
  standalone: true,
  isReady: () => detectPythonExecutable() !== null,
  mount(chassis, env) {
    const captureDir = typeof env.config.captureDir === "string" ? env.config.captureDir : join6(env.workspaceDir, ".workbench", "python-captures");
    const pythonPath = typeof env.config.pythonPath === "string" ? env.config.pythonPath : void 0;
    const timeoutMs = typeof env.config.pythonTimeoutMs === "number" ? env.config.pythonTimeoutMs : void 0;
    const pool = /* @__PURE__ */ new Map();
    let aborted = chassis.signal.aborted;
    function acquireSession(key, cwd) {
      const existing = pool.get(key);
      if (existing && !existing.session.isDisposed) {
        existing.lastUsed = Date.now();
        return existing;
      }
      if (pool.size >= MAX_POOL_SIZE) {
        let victimKey;
        let victimTime = Infinity;
        for (const [k, entry] of pool.entries()) {
          if (entry.active === 0 && entry.lastUsed < victimTime) {
            victimKey = k;
            victimTime = entry.lastUsed;
          }
        }
        if (victimKey) {
          const victim = pool.get(victimKey);
          pool.delete(victimKey);
          if (victim) void victim.session.dispose();
        } else {
          throw new Error(`Python \u8FD0\u884C\u65F6\u5DF2\u8FBE\u6700\u5927\u5E76\u53D1\u69FD\u4F4D\u4E0A\u9650 (${MAX_POOL_SIZE})\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002`);
        }
      }
      const created = {
        session: new PersistentPythonSession({ pythonPath, captureDir, cwd, timeoutMs }),
        lastUsed: Date.now(),
        active: 0
      };
      pool.set(key, created);
      return created;
    }
    const tool = {
      name: "wb_python",
      description: "\u5728\u6309\u4F1A\u8BDD\u4E0E\u5DE5\u4F5C\u76EE\u5F55\u9694\u79BB\u7684\u5E38\u9A7B Python 3 \u89E3\u91CA\u5668\u4E2D\u6267\u884C\u4EE3\u7801\uFF08\u8DE8\u8F6E\u6B21\u4FDD\u7559\u53D8\u91CF\u3001\u5BFC\u5165\u6A21\u5757\u4E0E\u5F53\u524D\u76EE\u5F55\uFF0C\u5355\u6B21\u8D85\u65F6\u540E\u81EA\u52A8\u91CD\u5EFA\u6062\u590D\uFF09\u3002\u8C03\u7528 show_image('/abs/path.png') \u53EF\u9644\u5E26\u6700\u591A 2 \u5F20\u672C\u5730\u56FE\u7247\uFF08PNG/JPEG/GIF/WebP\uFF0C\u5355\u5F20 \u22645 MiB\uFF09\uFF1B16 KiB \u4EE5\u5185\u7684\u8F93\u51FA\u76F4\u63A5\u5185\u8054\u8FD4\u56DE\uFF0C\u8D85\u957F\u6216\u975E UTF-8 \u8F93\u51FA\u81EA\u52A8\u843D\u76D8\u5E76\u8FD4\u56DE\u6587\u4EF6\u8DEF\u5F84\u3002",
      roles: ["worker", "coordinator", "qa"],
      parameters: {
        code: { type: "string", description: "\u8981\u5728\u5E38\u9A7B Python \u89E3\u91CA\u5668\u4E2D\u6267\u884C\u7684\u6E90\u7801\u3002", required: true }
      },
      async execute(args, callCtx) {
        if (aborted) throw new Error("Python runtime pool has been disposed");
        if (typeof args.code !== "string") throw new TypeError("wb_python \u9700\u8981\u5B57\u7B26\u4E32\u7C7B\u578B\u7684 code \u53C2\u6570");
        const cwd = callCtx.cwd || env.workspaceDir;
        const key = `${callCtx.sessionId || callCtx.actor || "default"}::${cwd}`;
        const entry = acquireSession(key, cwd);
        entry.active += 1;
        entry.lastUsed = Date.now();
        try {
          return await entry.session.exec(args.code);
        } finally {
          entry.active = Math.max(0, entry.active - 1);
          entry.lastUsed = Date.now();
        }
      }
    };
    chassis.registerTool(tool);
    const onAbort = () => {
      aborted = true;
      for (const entry of pool.values()) void entry.session.dispose();
      pool.clear();
    };
    if (chassis.signal.aborted) {
      onAbort();
      return;
    }
    chassis.signal.addEventListener("abort", onAbort, { once: true });
    if (chassis.signal.aborted) onAbort();
  }
};

// parts/knowledge-vault/index.ts
import { appendFileSync as appendFileSync4, closeSync as closeSync2, existsSync as existsSync8, mkdirSync as mkdirSync5, openSync as openSync2, readFileSync as readFileSync6, readSync as readSync2, readdirSync as readdirSync4, statSync as statSync3 } from "node:fs";
import { basename, join as join9, resolve as resolve5 } from "node:path";
import { DatabaseSync } from "node:sqlite";

// parts/knowledge-vault/fts.ts
import { existsSync as existsSync6, readdirSync as readdirSync3, statSync } from "node:fs";
import { join as join7 } from "node:path";
function clip(text3, max) {
  if (max <= 0) return "";
  if (text3.length <= max) return text3;
  return max === 1 ? "\u2026" : `${text3.slice(0, max - 1)}\u2026`;
}
function escapeLike(term) {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}
function splitTerms(query) {
  const tokens = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const clean2 = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))];
  return clean2.length > 0 ? clean2 : query.trim() ? [query.trim()] : [];
}
function ftsMatchTrigram(query) {
  const terms = splitTerms(query).filter((t) => t.length >= 3);
  if (terms.length === 0) return "";
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
}
function makeSnippet(text3, term) {
  const flat = text3.replace(/\s+/g, " ").trim();
  const terms = splitTerms(term);
  for (const t of [term.trim(), ...terms]) {
    if (!t) continue;
    const at = flat.toLowerCase().indexOf(t.toLowerCase());
    if (at >= 0) {
      const start = Math.max(0, at - 40);
      const end = Math.min(flat.length, at + t.length + 80);
      return `${start > 0 ? "\u2026" : ""}${flat.slice(start, at)}[${flat.slice(at, at + t.length)}]${flat.slice(at + t.length, end)}${end < flat.length ? "\u2026" : ""}`;
    }
  }
  return clip(flat, 160);
}
function ftsSearch(db, term, topK, group) {
  const match = ftsMatchTrigram(term);
  if (!match) return [];
  try {
    const rows = db.prepare(
      `SELECT d.source_group AS source_group, d.locator AS locator,
              snippet(docs_fts, 1, '[', ']', '\u2026', 24) AS snippet, bm25(docs_fts) AS rank
       FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid
       WHERE docs_fts MATCH ? AND (? IS NULL OR d.source_group = ?)
       ORDER BY rank LIMIT ?`
    ).all(match, group ?? null, group ?? null, topK);
    return rows.map((row) => {
      const rank = Number(row.rank ?? 0);
      return {
        snippet: String(row.snippet ?? ""),
        source: String(row.source_group ?? ""),
        locator: String(row.locator ?? ""),
        score: rank < 0 ? -rank : 0.5
      };
    });
  } catch {
    return [];
  }
}
function multiTermLikeSearch(db, term, topK, group) {
  const terms = splitTerms(term);
  if (terms.length === 0) return [];
  const clauses = terms.map(() => "(body LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')").join(" AND ");
  const params = [group ?? null, group ?? null];
  for (const t of terms) {
    const pat = `%${escapeLike(t)}%`;
    params.push(pat, pat);
  }
  params.push(topK);
  const rows = db.prepare(
    `SELECT source_group, locator, title, body FROM docs
     WHERE (? IS NULL OR source_group = ?) AND ${clauses}
     ORDER BY id LIMIT ?`
  ).all(...params);
  return rows.map((row) => ({
    snippet: makeSnippet(String(row.body ?? row.title ?? ""), term),
    source: String(row.source_group ?? ""),
    locator: String(row.locator ?? ""),
    score: 0.5
  }));
}
function walkStat(dir, filterExt, acc) {
  try {
    for (const entry of readdirSync3(dir, { withFileTypes: true })) {
      const full = join7(dir, entry.name);
      if (entry.isDirectory()) walkStat(full, filterExt, acc);
      else if (entry.isFile() && (!filterExt || filterExt.test(entry.name))) {
        const st = statSync(full);
        acc.count += 1;
        acc.totalBytes += st.size;
        if (st.mtimeMs > acc.maxMtime) acc.maxMtime = st.mtimeMs;
      }
    }
  } catch {
  }
}
function computeCorpusStats(memoryDir, corpusDirs) {
  const acc = { count: 0, maxMtime: 0, totalBytes: 0 };
  for (const fixed of [join7(memoryDir, "USER.md"), join7(memoryDir, "journal.jsonl"), join7(memoryDir, "lessons.jsonl")]) {
    if (existsSync6(fixed)) {
      try {
        const st = statSync(fixed);
        acc.count += 1;
        acc.totalBytes += st.size;
        if (st.mtimeMs > acc.maxMtime) acc.maxMtime = st.mtimeMs;
      } catch {
      }
    }
  }
  walkStat(join7(memoryDir, "wiki"), /\.md$/i, acc);
  walkStat(join7(memoryDir, "lessons"), /\.(md|txt|jsonl)$/i, acc);
  for (const c of corpusDirs) walkStat(c.dir, /\.(md|txt)$/i, acc);
  const fingerprint = `${acc.count}:${Math.round(acc.maxMtime)}:${acc.totalBytes}`;
  return { count: acc.count, maxMtimeMs: acc.maxMtime, totalBytes: acc.totalBytes, fingerprint };
}

// parts/knowledge-vault/scratch-notes.ts
import { randomUUID } from "node:crypto";
import { appendFileSync as appendFileSync3, closeSync, existsSync as existsSync7, mkdirSync as mkdirSync4, openSync, readFileSync as readFileSync5, readSync, renameSync, statSync as statSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join8 } from "node:path";
var NOTES_FILE = "scratch-notes.jsonl";
var ARCHIVE_FILE = "scratch-archive.jsonl";
var DEFAULT_TTL_HOURS = 24;
function resolveScratchDir(workspaceDir, memoryDir) {
  return typeof workspaceDir === "string" && workspaceDir.trim() ? join8(workspaceDir.trim(), ".workbench", "memory") : memoryDir ?? ".";
}
function appendJsonlLines(file, records) {
  if (records.length === 0) return;
  let needsNewline = false;
  try {
    const size = statSync2(file).size;
    if (size > 0) {
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(1);
        readSync(fd, buf, 0, 1, size - 1);
        needsNewline = buf[0] !== 10;
      } finally {
        closeSync(fd);
      }
    }
  } catch {
  }
  appendFileSync3(file, `${needsNewline ? "\n" : ""}${records.map((r) => JSON.stringify(r)).join("\n")}
`, "utf8");
}
function parseNotesFile(file) {
  if (!existsSync7(file)) return [];
  let text3 = "";
  try {
    text3 = readFileSync5(file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text3.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (!rec || typeof rec !== "object" || typeof rec.id !== "string") continue;
      out.push({
        id: rec.id,
        title: typeof rec.title === "string" ? rec.title : "",
        content: typeof rec.content === "string" ? rec.content : "",
        tags: Array.isArray(rec.tags) ? rec.tags.filter((t) => typeof t === "string") : [],
        createdAt: typeof rec.createdAt === "string" ? rec.createdAt : "",
        expiresAt: typeof rec.expiresAt === "string" ? rec.expiresAt : ""
      });
    } catch {
    }
  }
  return out;
}
function appendScratchNote(scratchDir, input) {
  if (!input || typeof input.title !== "string" || typeof input.content !== "string") {
    throw new TypeError("appendScratchNote requires title and content strings");
  }
  const now = input.now ?? /* @__PURE__ */ new Date();
  const ttlHours = typeof input.ttlHours === "number" && Number.isFinite(input.ttlHours) && input.ttlHours > 0 ? input.ttlHours : DEFAULT_TTL_HOURS;
  const note = {
    id: `note-${now.getTime()}-${randomUUID().slice(0, 8)}`,
    title: input.title,
    content: input.content,
    tags: Array.isArray(input.tags) ? input.tags.filter((t) => typeof t === "string") : [],
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlHours * 36e5).toISOString()
  };
  mkdirSync4(scratchDir, { recursive: true });
  appendJsonlLines(join8(scratchDir, NOTES_FILE), [note]);
  return note;
}
function readScratchNotes(scratchDir, opts = {}) {
  const notesFile = join8(scratchDir, NOTES_FILE);
  const all = parseNotesFile(notesFile);
  if (all.length === 0) return [];
  const nowMs = (opts.now ?? /* @__PURE__ */ new Date()).getTime();
  const active = [];
  const expired = [];
  for (const note of all) {
    const exp = Date.parse(note.expiresAt);
    if (!Number.isFinite(exp) || exp <= nowMs) expired.push(note);
    else active.push(note);
  }
  if (expired.length > 0) {
    mkdirSync4(scratchDir, { recursive: true });
    appendJsonlLines(join8(scratchDir, ARCHIVE_FILE), expired);
    const tmp = `${notesFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync2(tmp, active.length > 0 ? `${active.map((n) => JSON.stringify(n)).join("\n")}
` : "", "utf8");
    renameSync(tmp, notesFile);
  }
  return active;
}
function highlightSnippet(text3, terms) {
  const flat = text3.replace(/\s+/g, " ").trim();
  for (const t of terms) {
    const idx = flat.toLowerCase().indexOf(t.toLowerCase());
    if (idx >= 0) {
      const start = Math.max(0, idx - 40);
      const end = Math.min(flat.length, idx + t.length + 80);
      return `${start > 0 ? "\u2026" : ""}${flat.slice(start, idx)}[${flat.slice(idx, idx + t.length)}]${flat.slice(idx + t.length, end)}${end < flat.length ? "\u2026" : ""}`;
    }
  }
  return flat.length <= 160 ? flat : `${flat.slice(0, 159)}\u2026`;
}
function searchScratchNotes(scratchDir, query, opts = {}) {
  const term = (query ?? "").trim();
  if (!term) return [];
  const active = readScratchNotes(scratchDir, { now: opts.now });
  if (active.length === 0) return [];
  const tokens = term.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const terms = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))];
  const needles = terms.length > 0 ? terms : [term];
  const topK = Math.min(50, Math.max(1, Math.floor(opts.topK ?? 8) || 8));
  const hits = [];
  for (const note of active) {
    const hay = `${note.title}
${note.content}
${note.tags.join(" ")}`.toLowerCase();
    if (!needles.every((n) => hay.includes(n.toLowerCase()))) continue;
    const titleHit = needles.some((n) => note.title.toLowerCase().includes(n.toLowerCase()));
    hits.push({
      snippet: highlightSnippet(`${note.title} \xB7 ${note.content}`, [term, ...needles]),
      source: "transient.notes",
      locator: `${NOTES_FILE}:${note.id}`,
      validFrom: note.createdAt,
      score: titleHit ? 0.9 : 0.7
    });
  }
  return hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, topK);
}

// parts/knowledge-vault/tool.ts
function registerVaultTool(chassis, vault) {
  chassis.registerTool({
    name: "wb_vault",
    description: "\u68C0\u7D22\u6216\u5199\u5165\u53CC\u8D26\u672C\u7EAF\u6587\u672C\u77E5\u8BC6\u5E93\uFF08\u957F\u671F USER.md/wiki/journal + \u77ED\u671F\u5DE5\u4F5C\u533A\u4E34\u65F6\u4FBF\u7B7E scratch-notes\uFF0C\u652F\u6301 TTL \u81EA\u52A8\u8FC7\u671F\u5F52\u6863\uFF09\u3002",
    roles: ["coordinator", "worker", "qa"],
    parameters: {
      action: { type: "string", description: "\u64CD\u4F5C\u7C7B\u578B\uFF1Asearch\uFF08\u68C0\u7D22\uFF09 | write\uFF08\u5199\u5165\u65E5\u5FD7\u6216\u4E34\u65F6\u4FBF\u7B7E\uFF09 | read_notes\uFF08\u8BFB\u53D6\u672A\u8FC7\u671F\u4E34\u65F6\u4FBF\u7B7E\uFF09 | index\uFF08\u67E5\u770B\u7D22\u5F15\u6458\u8981\uFF09\u3002", required: true },
      query: { type: "string", description: "\u68C0\u7D22\u5173\u952E\u8BCD\uFF08action=search \u65F6\u5FC5\u586B\uFF09\u3002" },
      topK: { type: "number", description: "\u6700\u591A\u8FD4\u56DE\u547D\u4E2D\u6761\u6570\uFF08action=search \u65F6\u53EF\u9009\uFF0C\u9ED8\u8BA4 8\uFF09\u3002" },
      sourceGroup: { type: "string", description: "\u6309\u77E5\u8BC6\u6E90 ID \u8FC7\u6EE4\uFF08action=search \u65F6\u53EF\u9009\uFF09\u3002" },
      topic: { type: "string", description: "\u7B80\u77ED\u4E3B\u9898\u6216\u4FBF\u7B7E\u6807\u9898\uFF08action=write \u65F6\u5FC5\u586B\uFF09\u3002" },
      summary: { type: "string", description: "\u6B63\u6587\u7ECF\u9A8C\u6559\u8BAD\u3001\u51B3\u7B56\u6458\u8981\u6216\u4FBF\u7B7E\u5185\u5BB9\uFF08action=write \u65F6\u5FC5\u586B\uFF09\u3002" },
      tags: { type: "array", description: "\u53EF\u9009\u6807\u7B7E\u5B57\u7B26\u4E32\u6570\u7EC4\uFF08action=write \u65F6\u4F7F\u7528\uFF09\u3002", items: { type: "string" } },
      ttlHours: { type: "number", description: '\u53EF\u9009\uFF1A\u4E34\u65F6\u4FBF\u7B7E\u8FC7\u671F\u5C0F\u65F6\u6570\uFF08> 0 \u6216 scope="transient" \u65F6\u5199\u5165\u77ED\u671F\u4FBF\u7B7E\u8D26\u672C\uFF0C\u9ED8\u8BA4 24 \u5C0F\u65F6\uFF09\u3002' },
      scope: { type: "string", description: "\u53EF\u9009\uFF1A\u5199\u5165\u8303\u56F4 longterm\uFF08\u9ED8\u8BA4\uFF0C\u957F\u671F\u65E5\u5FD7\uFF09 | transient\uFF08\u77ED\u671F\u4E34\u65F6\u4FBF\u7B7E\uFF0C\u4E0D\u6C61\u67D3\u542F\u52A8 KV \u7F13\u5B58\uFF09\u3002" }
    },
    async execute(args, callCtx) {
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (action === "search") {
        const q = typeof args.query === "string" ? args.query.trim() : "";
        if (!q) throw new Error("wb_vault(search) \u9700\u8981\u975E\u7A7A\u7684 query \u68C0\u7D22\u8BCD");
        const topK = typeof args.topK === "number" && Number.isFinite(args.topK) ? args.topK : void 0;
        const sourceGroup = typeof args.sourceGroup === "string" && args.sourceGroup.trim() ? args.sourceGroup.trim() : void 0;
        const hits = await vault.query(q, { topK, sourceGroup });
        return { query: q, count: hits.length, hits };
      }
      if (action === "write") {
        const topic = (typeof args.topic === "string" ? args.topic : typeof args.title === "string" ? args.title : "").trim();
        const summary = (typeof args.summary === "string" ? args.summary : typeof args.content === "string" ? args.content : "").trim();
        if (!topic || !summary) throw new Error("wb_vault(write) \u9700\u8981\u975E\u7A7A\u7684 topic \u4E0E summary");
        const tags = Array.isArray(args.tags) ? args.tags.filter((t) => typeof t === "string") : [];
        const rawTtl = typeof args.ttlHours === "number" && Number.isFinite(args.ttlHours) ? args.ttlHours : void 0;
        const scope = args.scope === "transient" ? "transient" : "longterm";
        if (scope === "transient" || rawTtl !== void 0 && rawTtl > 0) {
          const note = await vault.appendNote({
            title: topic,
            content: summary,
            tags,
            ttlHours: rawTtl !== void 0 && rawTtl > 0 ? rawTtl : 24
          });
          return { written: true, scope: "transient", note };
        }
        const entry = await vault.appendJournal({ topic, summary, tags, workspaceKey: callCtx.workspaceDir });
        await vault.rebuildIndex();
        return { written: true, scope: "longterm", entry };
      }
      if (action === "read_notes") {
        const notes = await vault.readNotes();
        return { count: notes.length, notes };
      }
      if (action === "index") {
        const [wikiIndex, snapshot] = await Promise.all([vault.getWikiIndex(), vault.getBootSnapshot()]);
        return { wikiIndex, snapshot };
      }
      throw new Error(`\u672A\u77E5\u7684 wb_vault \u64CD\u4F5C\u7C7B\u578B\uFF1A${action}`);
    }
  });
}

// parts/knowledge-vault/index.ts
var MEMORY_SOURCE = "builtin.memory";
var DEFAULT_USER_MAX = 4e3;
var DEFAULT_JOURNAL_MAX = 8e3;
var DEFAULT_WINDOW_HOURS = 48;
var DEFAULT_TOP_K = 8;
function normalizeVaultWorkspaceKey(dir) {
  if (typeof dir !== "string" || !dir.trim()) return void 0;
  const normalized = resolve5(dir.trim()).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
function clip2(text3, max) {
  if (max <= 0) return "";
  return text3.length <= max ? text3 : max === 1 ? "\u2026" : `${text3.slice(0, max - 1)}\u2026`;
}
function readText(path) {
  try {
    return readFileSync6(path, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return void 0;
  }
}
function titleOf(text3, fallback) {
  const first = text3.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return first.startsWith("#") ? first.replace(/^#+\s*/, "").trim() || fallback : fallback;
}
function walk(dir, visit, rel = "") {
  try {
    for (const entry of readdirSync4(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join9(dir, entry.name);
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, visit, next);
      else if (entry.isFile()) visit(full, next);
    }
  } catch {
  }
}
function normalizeCorpusDirs(value) {
  if (!Array.isArray(value)) return [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw2 = item;
    if (typeof raw2.id !== "string" || !raw2.id || typeof raw2.dir !== "string" || !raw2.dir || seen.has(raw2.id)) continue;
    seen.add(raw2.id);
    out.push({ id: raw2.id, name: typeof raw2.name === "string" && raw2.name ? raw2.name : raw2.id, dir: raw2.dir });
  }
  return out;
}
function createKnowledgeVault(opts) {
  const memoryDir = opts.memoryDir;
  const corpusDirs = opts.corpusDirs ?? [];
  const defaultWorkspaceKey = normalizeVaultWorkspaceKey(opts.workspaceDir);
  const scratchDir = opts.scratchDir ?? resolveScratchDir(opts.workspaceDir, memoryDir);
  const indexPath = join9(memoryDir, "index.sqlite");
  let db;
  let lastFingerprint = "";
  let opChain = Promise.resolve();
  const serialized = (fn) => {
    const run = opChain.then(fn, fn);
    opChain = run.then(() => void 0, () => void 0);
    return run;
  };
  function closeHandle(handle) {
    const target = handle ?? db;
    if (!target) return;
    if (target === db) db = void 0;
    try {
      target.close();
    } catch {
    }
  }
  function pushFile(out, full, group, locator) {
    const text3 = readText(full);
    if (text3 !== void 0) out.push({ group, title: titleOf(text3, basename(full).replace(/\.[^.]+$/, "")), body: text3, locator });
  }
  function pushJsonlDocs(out, fileName) {
    const raw2 = readText(join9(memoryDir, fileName));
    for (const [index, line] of (raw2 ?? "").split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
        const topic = typeof rec.topic === "string" ? rec.topic : "";
        const summary = typeof rec.summary === "string" ? rec.summary : "";
        const tags = Array.isArray(rec.tags) ? rec.tags.filter((tag) => typeof tag === "string") : [];
        out.push({
          group: MEMORY_SOURCE,
          title: topic || `${fileName} line ${index + 1}`,
          body: [topic, summary, tags.join(" ")].filter(Boolean).join(" \xB7 "),
          locator: `${fileName}:${index + 1}`
        });
      } catch {
      }
    }
  }
  function collectDocs() {
    mkdirSync5(memoryDir, { recursive: true });
    const out = [];
    pushFile(out, join9(memoryDir, "USER.md"), MEMORY_SOURCE, "USER.md");
    walk(join9(memoryDir, "wiki"), (full, rel) => {
      if (/\.md$/i.test(full)) pushFile(out, full, MEMORY_SOURCE, `wiki/${rel}`);
    });
    walk(join9(memoryDir, "lessons"), (full, rel) => {
      if (/\.(md|txt)$/i.test(full)) pushFile(out, full, MEMORY_SOURCE, `lessons/${rel}`);
    });
    pushJsonlDocs(out, "journal.jsonl");
    pushJsonlDocs(out, "lessons.jsonl");
    for (const corpus of corpusDirs) {
      walk(corpus.dir, (full, rel) => {
        if (/\.(md|txt)$/i.test(full)) pushFile(out, full, corpus.id, rel);
      });
    }
    return out;
  }
  function openIndexDb() {
    mkdirSync5(memoryDir, { recursive: true });
    const handle = db ?? new DatabaseSync(indexPath);
    db = handle;
    handle.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;");
    return handle;
  }
  function rebuildIndexSync() {
    const handle = openIndexDb();
    try {
      handle.exec("CREATE TABLE IF NOT EXISTS docs (id INTEGER PRIMARY KEY, source_group TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, locator TEXT NOT NULL)");
      handle.exec("CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      let useFts = true;
      try {
        handle.exec("CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(title, body, content='docs', content_rowid='id', tokenize=trigram)");
      } catch {
        useFts = false;
      }
      const insertDoc = handle.prepare("INSERT INTO docs (source_group, title, body, locator) VALUES (?, ?, ?, ?)");
      const insertFts = useFts ? handle.prepare("INSERT INTO docs_fts (rowid, title, body) VALUES (?, ?, ?)") : void 0;
      const upsertMeta = handle.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)");
      handle.exec("BEGIN IMMEDIATE");
      try {
        handle.exec("DELETE FROM docs");
        if (useFts) {
          try {
            handle.exec("INSERT INTO docs_fts(docs_fts) VALUES('delete-all')");
          } catch {
            handle.exec("DROP TABLE IF EXISTS docs_fts; CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='id', tokenize=trigram)");
          }
        }
        for (const doc of collectDocs()) {
          const result = insertDoc.run(doc.group, doc.title, doc.body, doc.locator);
          insertFts?.run(result.lastInsertRowid, doc.title, doc.body);
        }
        const fp = computeCorpusStats(memoryDir, corpusDirs).fingerprint;
        upsertMeta.run("fingerprint", fp);
        handle.exec("COMMIT");
        lastFingerprint = fp;
      } catch (error) {
        try {
          handle.exec("ROLLBACK");
        } catch {
        }
        throw error;
      }
    } finally {
      closeHandle(handle);
    }
  }
  function indexNeedsRebuild() {
    if (!existsSync8(indexPath)) return true;
    const stats = computeCorpusStats(memoryDir, corpusDirs);
    try {
      if (stats.maxMtimeMs > statSync3(indexPath).mtimeMs) return true;
    } catch {
      return true;
    }
    if (lastFingerprint) return stats.fingerprint !== lastFingerprint;
    const handle = openIndexDb();
    try {
      const row = handle.prepare("SELECT value FROM index_meta WHERE key = 'fingerprint'").get();
      if (row?.value === stats.fingerprint) {
        lastFingerprint = stats.fingerprint;
        return false;
      }
      return true;
    } catch {
      return true;
    } finally {
      closeHandle(handle);
    }
  }
  const rebuildIndex = () => serialized(async () => rebuildIndexSync());
  const query = (q, queryOpts = {}) => serialized(async () => {
    const term = (q ?? "").trim();
    if (!term) return [];
    const topK = Math.min(50, Math.max(1, Math.floor(queryOpts.topK ?? DEFAULT_TOP_K) || DEFAULT_TOP_K));
    const sg = queryOpts.sourceGroup;
    if (sg === "transient" || sg === "transient.notes") {
      return searchScratchNotes(scratchDir, term, { topK });
    }
    if (indexNeedsRebuild()) rebuildIndexSync();
    const handle = openIndexDb();
    let dbHits;
    try {
      const fts = ftsSearch(handle, term, topK, sg);
      dbHits = fts.length > 0 ? fts : multiTermLikeSearch(handle, term, topK, sg);
    } finally {
      closeHandle(handle);
    }
    if (!sg) {
      const scratchHits = searchScratchNotes(scratchDir, term, { topK });
      if (scratchHits.length > 0) {
        return [...dbHits, ...scratchHits].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, topK);
      }
    }
    return dbHits;
  });
  async function getBootSnapshot(snapOpts = {}) {
    const now = (snapOpts.now ?? /* @__PURE__ */ new Date()).getTime();
    const windowHours = snapOpts.windowHours ?? DEFAULT_WINDOW_HOURS;
    const targetWsKey = normalizeVaultWorkspaceKey(snapOpts.workspaceKey ?? snapOpts.workspaceDir) ?? defaultWorkspaceKey;
    const userMd = clip2(readText(join9(memoryDir, "USER.md")) ?? "", snapOpts.userMaxChars ?? DEFAULT_USER_MAX);
    const cutoff = now - windowHours * 36e5;
    const entries = [];
    for (const line of (readText(join9(memoryDir, "journal.jsonl")) ?? "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (!rec || typeof rec !== "object" || typeof rec.recordedAt !== "string") continue;
        const recorded = Date.parse(rec.recordedAt);
        if (!Number.isFinite(recorded) || recorded < cutoff) continue;
        const entryWsKey = typeof rec.workspaceKey === "string" ? normalizeVaultWorkspaceKey(rec.workspaceKey) : void 0;
        if (targetWsKey && entryWsKey && entryWsKey !== targetWsKey) continue;
        entries.push({
          topic: String(rec.topic ?? ""),
          summary: String(rec.summary ?? ""),
          tags: Array.isArray(rec.tags) ? rec.tags.map(String) : [],
          recordedAt: rec.recordedAt,
          ...entryWsKey ? { workspaceKey: entryWsKey } : {}
        });
      } catch {
      }
    }
    entries.sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));
    const picked = [];
    let budget = snapOpts.journalMaxChars ?? DEFAULT_JOURNAL_MAX;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const line = JSON.stringify(entries[i]);
      const cost = line.length + (picked.length > 0 ? 1 : 0);
      if (cost <= budget) {
        picked.push(line);
        budget -= cost;
      } else {
        if (picked.length === 0 && budget > 0) picked.push(clip2(line, budget));
        break;
      }
    }
    const recentJournal = picked.reverse().join("\n");
    return { userMd, recentJournal, totalChars: userMd.length + recentJournal.length };
  }
  async function appendJournal(entry) {
    if (!entry || typeof entry.topic !== "string" || typeof entry.summary !== "string") {
      throw new TypeError("appendJournal requires topic and summary strings");
    }
    const wsKey = normalizeVaultWorkspaceKey(entry.workspaceKey) ?? defaultWorkspaceKey;
    const record = {
      topic: entry.topic,
      summary: entry.summary,
      tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === "string") : [],
      recordedAt: entry.recordedAt ?? (/* @__PURE__ */ new Date()).toISOString(),
      ...wsKey ? { workspaceKey: wsKey } : {}
    };
    mkdirSync5(memoryDir, { recursive: true });
    const file = join9(memoryDir, "journal.jsonl");
    let needsNewline = false;
    try {
      const size = statSync3(file).size;
      if (size > 0) {
        const fd = openSync2(file, "r");
        try {
          const buf = Buffer.alloc(1);
          readSync2(fd, buf, 0, 1, size - 1);
          needsNewline = buf[0] !== 10;
        } finally {
          closeSync2(fd);
        }
      }
    } catch {
    }
    appendFileSync4(file, `${needsNewline ? "\n" : ""}${JSON.stringify(record)}
`, "utf8");
    return record;
  }
  async function appendNote(entry) {
    return appendScratchNote(scratchDir, entry);
  }
  async function readNotes() {
    return readScratchNotes(scratchDir);
  }
  async function getWikiIndex() {
    const entries = [];
    walk(join9(memoryDir, "wiki"), (full, rel) => {
      if (!/\.md$/i.test(full)) return;
      entries.push([`wiki/${rel}`, titleOf(readText(full) ?? "", rel.replace(/\.md$/i, ""))]);
    });
    entries.sort(([a], [b]) => a.localeCompare(b));
    return entries.map(([rel, title]) => `- ${rel} \u2014 ${title}`).join("\n");
  }
  return { getBootSnapshot, appendJournal, appendNote, readNotes, rebuildIndex, query, getWikiIndex, close: () => closeHandle() };
}
var knowledgeVaultPart = {
  id: "knowledge-vault",
  name: "\u7EAF\u6587\u672C\u77E5\u8BC6\u5E93",
  summary: "\u53CC\u8D26\u672C\u7EAF\u6587\u672C\u8BB0\u5FC6\uFF08\u957F\u671F USER.md/wiki/\u65E5\u5FD7 + \u77ED\u671F\u5DE5\u4F5C\u533A\u4E34\u65F6\u4FBF\u7B7E\uFF09\uFF0C\u914D\u5408 Node 24 \u539F\u751F SQLite FTS5 \u5168\u6587\u7D22\u5F15\u4E0E\u539F\u751F wb_vault \u5DE5\u5177\u3002",
  requires: [],
  provides: ["tool:wb_vault", "knowledge:memory", "knowledge:corpus"],
  standalone: true,
  async mount(chassis, env) {
    const corpusDirs = normalizeCorpusDirs(env.config.corpusDirs);
    const memoryDir = typeof env.config.memoryDir === "string" && env.config.memoryDir.trim() ? env.config.memoryDir : join9(env.homeDir, "memory");
    const vault = createKnowledgeVault({ memoryDir, corpusDirs, workspaceDir: env.workspaceDir });
    registerVaultTool(chassis, vault);
    chassis.contributeBootMemory?.(async () => {
      const snap = await vault.getBootSnapshot({
        userMaxChars: 2e3,
        journalMaxChars: 3e3,
        windowHours: 168,
        workspaceDir: env.workspaceDir
      });
      const parts = [];
      if (snap.userMd.trim()) parts.push(`\u4E2A\u4EBA\u504F\u597D\u4E0E\u89C4\u8303\uFF08USER.md\uFF09\uFF1A
${snap.userMd.trim()}`);
      if (snap.recentJournal.trim()) parts.push(`\u8FD1\u671F\u7ECF\u9A8C\u65E5\u5FD7\uFF08journal\uFF09\uFF1A
${snap.recentJournal.trim()}`);
      if (parts.length === 0) return "";
      return clip2(`[\u957F\u671F\u8BB0\u5FC6\u4E0E\u8FD1\u671F\u7ECF\u9A8C\uFF08\u542F\u52A8\u51BB\u7ED3\u5FEB\u7167\uFF09]
${parts.join("\n\n")}`, 4800);
    });
    chassis.registerKnowledge({
      id: MEMORY_SOURCE,
      name: "Personal Memory",
      kind: "memory",
      getIndex: () => vault.getWikiIndex(),
      query: (q, sourceOpts) => vault.query(q, { topK: sourceOpts?.topK, sourceGroup: MEMORY_SOURCE })
    });
    for (const corpus of corpusDirs) {
      chassis.registerKnowledge({
        id: corpus.id,
        name: corpus.name,
        kind: "corpus",
        query: (q, sourceOpts) => vault.query(q, { topK: sourceOpts?.topK, sourceGroup: corpus.id })
      });
    }
    let qaChain = Promise.resolve();
    const offQa = chassis.on("qa.reviewed", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const rec = payload;
      const lessonEv = rec.lessonEvent;
      const summary = typeof lessonEv?.summary === "string" ? lessonEv.summary.trim() : "";
      if (!summary) return;
      const ticketId = typeof rec.ticketId === "string" && rec.ticketId.trim() ? rec.ticketId.trim() : "qa-lesson";
      const verdict = typeof rec.verdict === "string" && rec.verdict.trim() ? rec.verdict.trim() : "review";
      const ws = typeof rec.workspaceDir === "string" && rec.workspaceDir.trim() ? rec.workspaceDir.trim() : env.workspaceDir;
      qaChain = qaChain.then(() => vault.appendJournal({ topic: ticketId, summary, tags: ["qa-lesson", verdict], workspaceKey: ws })).then(() => vault.rebuildIndex()).catch(() => {
      });
    });
    const onAbort = () => {
      offQa();
      vault.close();
    };
    if (chassis.signal.aborted) onAbort();
    else chassis.signal.addEventListener("abort", onAbort, { once: true });
  }
};

// parts/temporal-pulse/index.ts
import { existsSync as existsSync9, mkdirSync as mkdirSync6, readFileSync as readFileSync7, writeFileSync as writeFileSync3 } from "node:fs";
import { dirname as dirname4, join as join10 } from "node:path";

// core/pulse-hooks.ts
import { randomUUID as randomUUID2 } from "node:crypto";
var CURSOR_BACKGROUND_TOOLS = /* @__PURE__ */ new Set([
  "job_output",
  "job_list",
  "job_kill",
  "read",
  "read_file",
  "grep",
  "glob",
  "pwsh",
  "bash",
  "shell",
  "exec",
  "web_fetch",
  "web_search",
  "web_call",
  "todo_write",
  "list_agents",
  "wait_agent",
  "session_list",
  "session_search",
  "session_event_read",
  "session_event_search",
  "session_trace"
]);
var CURSOR_PHASE_BY_TOOL = {
  wb_plan: "intent",
  wb_ticket: "intent",
  wb_submit: "execution",
  wb_review: "review",
  wb_role: "presence",
  wb_bridge: "presence",
  wb_surface: "presence",
  wb_sync: "execution",
  wb_python: "execution",
  write: "execution",
  edit: "execution",
  write_file: "execution",
  edit_file: "execution",
  replace_in_file: "execution",
  multi_edit: "execution",
  apply_patch: "execution"
};
var PLAN_INTENTS = {
  annotate: "\u6B63\u5728\u628A\u6279\u6CE8\u5199\u5230\u84DD\u56FE\u7AE0\u8282\u4E0A",
  commit: "\u6B63\u5728\u66F4\u65B0\u84DD\u56FE\u6B63\u6587",
  overview: "\u6B63\u5728\u67E5\u770B\u84DD\u56FE\u603B\u7EB2\u4E0E\u7EA2\u7EBF",
  draft: "\u6B63\u5728\u8D77\u8349\u84DD\u56FE\u8349\u7A3F"
};
var TICKET_INTENTS = {
  dispatch: "\u6B63\u5728\u628A\u65BD\u5DE5\u5207\u7247\u6D3E\u7ED9\u6267\u884C\u4EE3\u7406",
  quick: "\u6B63\u5728\u76F4\u6D3E\u4E00\u6B65\u5FEB\u5355",
  release: "\u6B63\u5728\u5F00\u95F8\u653E\u884C\u5F85\u6D3E\u5DE5\u5355",
  start: "\u6B63\u5728\u542F\u52A8\u6267\u884C\u4EE3\u7406",
  rework: "\u6B63\u5728\u628A\u5DE5\u5355\u9000\u56DE\u8FD4\u5DE5",
  intervene: "\u6B63\u5728\u628A\u4EBA\u7C7B\u7EA0\u504F\u63A8\u8FDB\u5DE5\u5355",
  defer: "\u6B63\u5728\u628A\u5F85\u88C1\u51B3\u95EE\u9898\u6446\u5230\u4EBA\u7C7B\u9762\u524D",
  resolve_question: "\u6B63\u5728\u8BB0\u5F55\u4EBA\u7C7B\u88C1\u51B3",
  snapshot: "\u6B63\u5728\u5237\u65B0\u4EFB\u52A1\u770B\u677F\u5FEB\u7167"
};
var TOOL_INTENTS = {
  wb_submit: "\u6B63\u5728\u4EA4\u5377\uFF0C\u7B49\u5F85\u9ED1\u76D2 QA \u9A8C\u6536",
  wb_review: "\u6B63\u5728\u4EE5\u4F4F\u6237\u89C6\u89D2\u9ED1\u76D2\u9A8C\u6536",
  wb_role: "\u6B63\u5728\u8C03\u6574\u89D2\u8272\u5206\u5DE5\u4E0E\u5DE5\u4F5C\u6D41",
  wb_bridge: "\u6B63\u5728\u63A2\u6D4B\u5916\u90E8\u5BA2\u6237\u7AEF\u7684\u53EF\u7528\u80FD\u529B",
  wb_surface: "\u6B63\u5728\u628A\u9762\u677F\u6446\u5230\u684C\u9762\u4E0A",
  wb_sync: "\u6B63\u5728\u5411\u4E3B\u63A7\u540C\u6B65\u8FDB\u5C55",
  wb_python: "\u6B63\u5728\u5E38\u9A7B Python \u4E2D\u8FD0\u7B97\u4E0E\u9A8C\u771F",
  write: "\u6B63\u5728\u6539\u5F00\u5DE5\u5355\u5BF9\u5E94\u7684\u6587\u4EF6",
  edit: "\u6B63\u5728\u4FEE\u8BA2\u5DE5\u5355\u5BF9\u5E94\u7684\u6587\u4EF6",
  write_file: "\u6B63\u5728\u7F16\u5199\u5DE5\u5355\u5BF9\u5E94\u7684\u6587\u4EF6",
  edit_file: "\u6B63\u5728\u4FEE\u8BA2\u5DE5\u5355\u5BF9\u5E94\u7684\u6587\u4EF6",
  replace_in_file: "\u6B63\u5728\u4FEE\u8BA2\u5DE5\u5355\u5BF9\u5E94\u7684\u6587\u4EF6",
  multi_edit: "\u6B63\u5728\u6279\u91CF\u4FEE\u8BA2\u5DE5\u5355\u6587\u4EF6",
  apply_patch: "\u6B63\u5728\u5E94\u7528\u4EE3\u7801\u8865\u4E01"
};
var SYNC_PULSE_SOURCE = { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" };
var str = (value) => typeof value === "string" ? value.trim() : "";
function cursorAnchorFor(toolName, args = {}) {
  const ticketId = str(args.ticketId);
  const nodeId = str(args.nodeId);
  if (toolName === "wb_plan") return nodeId ? `node:${nodeId}` : "panel:blueprint";
  if (toolName === "wb_ticket" || toolName === "wb_submit" || toolName === "wb_review") {
    return ticketId ? `ticket:${ticketId}` : "panel:task-board";
  }
  if (toolName === "wb_role") return "panel:workbench.settings";
  if (toolName === "wb_bridge") return "panel:client-bridge";
  if (toolName === "wb_surface") return str(args.panelId) ? `panel:${str(args.panelId)}` : "";
  if (toolName === "wb_sync") return "panel:activity-stream";
  if (toolName === "write" || toolName === "edit" || toolName === "write_file" || toolName === "edit_file" || toolName === "replace_in_file" || toolName === "multi_edit" || toolName === "apply_patch" || toolName === "wb_python") {
    return ticketId ? `ticket:${ticketId}` : "";
  }
  return "";
}
function cursorIntentFor(toolName, args = {}) {
  const verb = str(args.action);
  if (toolName === "wb_plan") return PLAN_INTENTS[verb] || "\u6B63\u5728\u6574\u7406\u84DD\u56FE\u4E0E\u8349\u7A3F";
  if (toolName === "wb_ticket") return TICKET_INTENTS[verb] || "\u6B63\u5728\u66F4\u65B0\u4EFB\u52A1\u770B\u677F";
  return TOOL_INTENTS[toolName] || "\u6B63\u5728\u63A8\u8FDB\u5DE5\u4F5C\u53F0\u4EFB\u52A1";
}
function cursorEventFor(toolName, args = {}, role = {}, ticketId = "") {
  const name = str(toolName);
  if (!name || CURSOR_BACKGROUND_TOOLS.has(name)) return null;
  const mergedArgs = ticketId && !str(args.ticketId) ? { ...args, ticketId } : args;
  const anchorId = cursorAnchorFor(name, mergedArgs);
  if (!anchorId) return null;
  const phase = CURSOR_PHASE_BY_TOOL[name] || "presence";
  const verb = str(args.action);
  const roleId = str(role.id);
  const payload = {
    roleId,
    roleName: str(role.name) || roleId,
    slotId: roleId,
    phase,
    intent: cursorIntentFor(name, args),
    action: verb ? `${name} \xB7 ${verb}` : name,
    anchorId,
    target: anchorId
  };
  if (ticketId) payload.ticketId = ticketId;
  if (str(args.nodeId)) payload.nodeId = str(args.nodeId);
  return payload;
}
function buildPreExecuteCursor(input) {
  const toolName = str(input?.toolName);
  const role = input?.role ?? null;
  if (!toolName || !role) return null;
  const args = input.args && typeof input.args === "object" ? input.args : {};
  const ticketId = str(input.ticketId);
  const at = typeof input.at === "string" && input.at.trim() ? input.at.trim() : (/* @__PURE__ */ new Date()).toISOString();
  const detail = str(args.filePath) || str(args.path) || str(args.action);
  const activity = {
    at,
    tool: toolName,
    phase: "start",
    summary: `${str(role.name) || str(role.id) || "\u4EE3\u7406"} \u6B63\u5728\u6267\u884C ${toolName}${detail ? ` (${detail})` : ""}`,
    ...ticketId ? { ticketId } : {}
  };
  const cursor = cursorEventFor(toolName, args, { id: role.id, name: role.name }, ticketId);
  return { activity, cursor };
}
var TICKET_ADDR_RE = /^t-\d+$/i;
var HUMAN_ADDR_TOKENS = /* @__PURE__ */ new Set(["human", "ui", "user"]);
function stripAtPrefix(value) {
  return typeof value === "string" ? value.trim().replace(/^@+/, "") : "";
}
function normalizeAddressToken(value) {
  return stripAtPrefix(value).toLowerCase();
}
function isHumanAddress(value) {
  return HUMAN_ADDR_TOKENS.has(normalizeAddressToken(value));
}
function isBroadcastAddress(value) {
  const token = normalizeAddressToken(value);
  return !token || token === "broadcast" || token === "all";
}
function matchRecipient(to, recipient) {
  const rawNoAt = stripAtPrefix(to);
  const token = rawNoAt.toLowerCase();
  if (!token || token === "broadcast" || token === "all") return true;
  const sessionId = recipient.sessionId?.trim() || "";
  const actor = normalizeAddressToken(recipient.actor);
  const role = normalizeAddressToken(recipient.role);
  const roleId = normalizeAddressToken(recipient.roleId);
  const ticketId = normalizeAddressToken(recipient.ticketId);
  if (sessionId && rawNoAt === sessionId) return true;
  if (HUMAN_ADDR_TOKENS.has(token)) {
    return HUMAN_ADDR_TOKENS.has(actor) || HUMAN_ADDR_TOKENS.has(role) || HUMAN_ADDR_TOKENS.has(roleId) || HUMAN_ADDR_TOKENS.has(sessionId.toLowerCase());
  }
  if (token === "coordinator") {
    return role === "coordinator" || roleId === "coordinator" || roleId.startsWith("coordinator.") || actor === "coordinator";
  }
  if (token === "qa") {
    return role === "qa" || roleId === "qa" || roleId.startsWith("qa.") || actor === "qa" || actor.startsWith("qa.");
  }
  if (token.startsWith("qa.")) {
    return roleId === token || actor === token || role === "qa" && !roleId && actor === token;
  }
  if (token === "worker") {
    return role === "worker" || roleId === "worker" || roleId.startsWith("worker.") || actor === "worker";
  }
  if (token.startsWith("worker.")) {
    return roleId === token || role === token || actor === token;
  }
  if (TICKET_ADDR_RE.test(token)) {
    return ticketId === token || actor === token || sessionId.toLowerCase() === token;
  }
  return Boolean(actor && actor === token || roleId && roleId === token || role && role === token);
}
function wrapToolResultContexts(extras) {
  const cleaned = (Array.isArray(extras) ? extras : []).filter((text3) => typeof text3 === "string" && text3.trim().length > 0).map((text3) => text3.trim());
  if (!cleaned.length) return { additionalContexts: [] };
  return {
    additionalContexts: cleaned.map((text3) => ({
      id: randomUUID2(),
      role: "user",
      source: { ...SYNC_PULSE_SOURCE },
      content: [{ type: "text", text: text3 }]
    }))
  };
}

// parts/temporal-pulse/addressing.ts
function escapeXml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function normalizeRecipient(target) {
  if (typeof target === "string") {
    const clean2 = target.trim();
    return {
      cursorKey: clean2 || "default",
      identity: clean2 ? { sessionId: clean2, actor: clean2 } : {}
    };
  }
  const sessionId = target.sessionId?.trim() || "";
  const actor = target.actor?.trim() || "";
  const role = target.role?.trim() || "";
  const roleId = target.roleId?.trim() || "";
  const ticketId = target.ticketId?.trim() || "";
  const cursorKey = sessionId || actor || roleId || role || ticketId || "default";
  return {
    cursorKey,
    identity: { sessionId, actor, role, roleId, ...ticketId ? { ticketId } : {} }
  };
}
function isRelevantSync(event, recipient) {
  if (event.kind !== "sync") return false;
  const senderSid = typeof event.data?.fromSessionId === "string" ? event.data.fromSessionId.trim() : "";
  if (senderSid && recipient.sessionId && senderSid === recipient.sessionId.trim()) return false;
  const sender = normalizeAddressToken(event.actor);
  const selfTokens = [recipient.sessionId, recipient.actor].filter(Boolean).map(normalizeAddressToken);
  if (sender && selfTokens.includes(sender)) return false;
  return matchRecipient(event.to, recipient);
}
function renderSyncEvent(event) {
  const to = event.to ? ` to="${escapeXml(event.to)}"` : "";
  const ticketId = typeof event.data?.ticketId === "string" && event.data.ticketId.trim() ? ` ticketId="${escapeXml(event.data.ticketId.trim())}"` : "";
  const urgent = event.data?.urgent === true ? ' urgent="true"' : "";
  const needDecision = event.data?.needDecision === true ? ' needDecision="true"' : "";
  return `<event seq="${event.seq}" kind="${event.kind}" actor="${escapeXml(event.actor)}"${to} topic="${escapeXml(event.topic)}"${ticketId}${urgent}${needDecision}>${escapeXml(event.summary)}</event>`;
}

// parts/temporal-pulse/index.ts
function maxSeq(events) {
  let max = 0;
  for (const event of events) if (event.seq > max) max = event.seq;
  return max;
}
var TemporalPulseTracker = class {
  timeline;
  cursorStorePath;
  cursors = /* @__PURE__ */ new Map();
  constructor(timeline, cursorStorePath) {
    this.timeline = timeline;
    this.cursorStorePath = cursorStorePath;
    if (cursorStorePath && existsSync9(cursorStorePath)) {
      try {
        const raw2 = JSON.parse(readFileSync7(cursorStorePath, "utf8"));
        for (const [k, v] of Object.entries(raw2)) {
          if (typeof v === "number" && Number.isFinite(v)) this.cursors.set(k, v);
        }
      } catch {
      }
    }
  }
  persistCursors() {
    if (!this.cursorStorePath) return;
    try {
      mkdirSync6(dirname4(this.cursorStorePath), { recursive: true });
      writeFileSync3(this.cursorStorePath, JSON.stringify(Object.fromEntries(this.cursors), null, 2), "utf8");
    } catch {
    }
  }
  buildSyncDelta(target) {
    const { cursorKey, identity } = normalizeRecipient(target);
    const hasCursor = this.cursors.has(cursorKey);
    const all = this.timeline.readAll();
    const latestSeq = maxSeq(all);
    const lastSeenSeq = hasCursor ? this.cursors.get(cursorKey) ?? 0 : 0;
    const unread = this.timeline.readSince(lastSeenSeq).filter((ev) => isRelevantSync(ev, identity)).sort((a, b) => a.seq - b.seq);
    this.cursors.set(cursorKey, Math.max(lastSeenSeq, latestSeq));
    this.persistCursors();
    if (unread.length === 0) return "";
    return ["<sync-pulse>", ...unread.map(renderSyncEvent), "</sync-pulse>"].join("\n");
  }
  buildPulse(target) {
    return this.buildSyncDelta(target);
  }
};
var temporalPulsePart = {
  id: "temporal-pulse",
  name: "\u8DE8\u4EE3\u7406\u540C\u6B65\u8109\u51B2",
  summary: "\u6302\u63A5 DSH \u539F\u751F tools/post-execute \u4EC5\u5728\u6709\u672A\u8BFB wb_sync \u8DE8\u4EE3\u7406\u6D88\u606F\u65F6\u5C3E\u90E8\u8FFD\u52A0 <sync-pulse>\uFF08\u9759\u9ED8\u65F6\u4E25\u683C 0 \u5B57\u8282\uFF0C\u6309\u4F1A\u8BDD ID \u72EC\u7ACB\u6E38\u6807\uFF09\u3002",
  requires: [],
  provides: ["tool:wb_sync", "timeline:sync"],
  standalone: true,
  mount(chassis, env) {
    const cursorFile = env?.workspaceDir ? join10(env.workspaceDir, ".workbench", "sync-cursors.json") : void 0;
    const tracker = new TemporalPulseTracker(chassis.timeline, cursorFile);
    chassis.onToolResult?.((ctx) => tracker.buildSyncDelta(ctx));
    chassis.registerTool({
      name: "wb_sync",
      description: "\u5411\u5171\u4EAB\u65F6\u95F4\u7EBF\u53D1\u9001\u4E00\u6761\u8DE8\u4EE3\u7406\u540C\u6B65\u6D88\u606F\uFF08\u652F\u6301\u5B9A\u5411 @\u89D2\u8272 / @\u5DE5\u5355 / @\u4F1A\u8BDDID / @human \u6216\u5168\u5458\u5E7F\u64AD\uFF09\u3002",
      roles: ["coordinator", "worker", "qa"],
      parameters: {
        to: {
          type: "string",
          description: '\u76EE\u6807\u63A5\u6536\u8005\uFF0C\u4F8B\u5982 "@coordinator"\u3001"@qa"\u3001"@worker.dev"\u3001"@T-0001"\u3001"@human"\u3001\u4F1A\u8BDD ID \u6216 "broadcast"\uFF08\u9ED8\u8BA4 "broadcast"\uFF09\u3002'
        },
        topic: { type: "string", description: "\u540C\u6B65\u6D88\u606F\u7684\u7B80\u77ED\u4E3B\u9898\u952E\u3002", required: true },
        message: { type: "string", description: "\u53D1\u9001\u7ED9\u76EE\u6807\u4EE3\u7406\u7684\u540C\u6B65\u6B63\u6587\u5185\u5BB9\u3002", required: true },
        ticketId: { type: "string", description: "\u53EF\u9009\uFF1A\u5173\u8054\u5DE5\u5355\u4E3B\u952E\uFF08\u5982 T-0001\uFF09\u3002" },
        urgent: { type: "boolean", description: "\u53EF\u9009\uFF1A\u8BBE\u4E3A true \u65F6\u5BF9\u5FD9\u788C\u4E2D\u7684\u76EE\u6807\u4EE3\u7406\u7ACB\u5373\u63D2\u8BDD\u5524\u9192\u3002" },
        needDecision: { type: "boolean", description: "\u53EF\u9009\uFF1A\u8BBE\u4E3A true \u65F6\u81EA\u52A8\u767B\u8BB0\u4E3A\u5F85\u88C1\u51B3\u95EE\u9898\uFF0C\u4F9B\u4E3B\u63A7\u6216\u4EBA\u7C7B\u62CD\u677F\u3002" },
        options: {
          type: "array",
          description: "\u53EF\u9009\uFF1A\u4F9B\u88C1\u51B3\u53C2\u8003\u7684\u5019\u9009\u9009\u9879\u5217\u8868\u3002",
          items: { type: "string" }
        },
        data: { type: "object", description: "\u53EF\u9009\uFF1A\u9644\u52A0\u7ED3\u6784\u5316\u5143\u6570\u636E\u5BF9\u8C61\u3002" }
      },
      async execute(args, callCtx) {
        const topic = typeof args.topic === "string" ? args.topic : "";
        const message = typeof args.message === "string" ? args.message : "";
        if (!topic.trim() || !message.trim()) {
          throw new Error("wb_sync \u9700\u8981\u975E\u7A7A\u7684 topic \u4E0E message");
        }
        const actor = callCtx.actor?.trim() || callCtx.sessionId?.trim() || "system";
        const fromSessionId = callCtx.sessionId?.trim() || void 0;
        const fromRole = callCtx.roleId?.trim() || callCtx.role?.trim() || void 0;
        const requestedTo = typeof args.to === "string" ? args.to.trim() : "";
        const to = requestedTo || "broadcast";
        const ticketId = typeof args.ticketId === "string" && args.ticketId.trim() ? args.ticketId.trim() : void 0;
        const urgent = typeof args.urgent === "boolean" ? args.urgent : void 0;
        const needDecision = typeof args.needDecision === "boolean" ? args.needDecision : void 0;
        const options = Array.isArray(args.options) ? args.options.filter((item) => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()) : void 0;
        const rawData = args.data && typeof args.data === "object" && !Array.isArray(args.data) ? { ...args.data } : {};
        const data = {
          ...rawData,
          ...ticketId ? { ticketId } : {},
          ...urgent !== void 0 ? { urgent } : {},
          ...needDecision !== void 0 ? { needDecision } : {},
          ...options && options.length > 0 ? { options } : {},
          ...fromSessionId ? { fromSessionId } : {},
          ...fromRole ? { fromRole } : {}
        };
        const event = chassis.timeline.append({
          kind: "sync",
          actor,
          to,
          topic,
          summary: message,
          ...Object.keys(data).length > 0 ? { data } : {}
        });
        chassis.emit("agent.sync", {
          ...event,
          actor,
          fromSessionId,
          fromRole,
          to,
          topic,
          message,
          ticketId,
          urgent,
          needDecision,
          options,
          data: event.data ?? {},
          ts: event.recordedAt
        });
        return event;
      }
    });
  }
};

// parts/role-confinement/index.ts
import { existsSync as existsSync11, mkdirSync as mkdirSync7, readFileSync as readFileSync8, readdirSync as readdirSync5, renameSync as renameSync2, rmSync as rmSync2, statSync as statSync4, writeFileSync as writeFileSync4 } from "node:fs";
import { join as join12 } from "node:path";

// parts/role-confinement/builtin-roles.ts
var BUILTIN_ROLES = [
  {
    id: "coordinator",
    builtin: true,
    category: "coordinator",
    name: "\u4E3B\u63A7\u7F16\u6392",
    icon: "\u{1F9ED}",
    color: "#3b66f5",
    promptInjection: '\u4F60\u8D1F\u8D23\u9700\u6C42\u5BF9\u9F50\u3001\u6C99\u76D8\u6F14\u793A\u3001\u4EBA\u8BDD\u84DD\u56FE\u7EF4\u62A4\u4E0E\u6D3E\u5355\u8C03\u5EA6\u3002\u6E05\u6670\u5C0F\u4E8B\u7528 wb_ticket(action="quick") \u4E00\u6B65\u76F4\u6D3E\uFF1B\u590D\u6742\u5DE5\u7A0B\u7528 wb_plan \u6309\u603B\u7EB2\u4E0E\u5206\u8282\u7EF4\u62A4\u84DD\u56FE\u540E\uFF0C\u6309\u6A21\u5757\u62C6\u51FA\u65BD\u5DE5\u5207\u7247\u8C03 wb_ticket(action="dispatch")\uFF1B\u5173\u8054\u7EED\u8DD1\u65F6\u4F20\u5165 reuseFrom\u3002\u4E3B\u63A7\u53EA\u8D1F\u8D23\u601D\u8003\u4E0E\u62C6\u5355\u9A8C\u6536\uFF0C\u91CD\u4F53\u529B\u8BFB\u5199\u4E0E\u65BD\u5DE5\u4E00\u5F8B\u6D3E\u5355\u7ED9 Worker \u56E2\u961F\u6267\u884C\uFF0C\u4E25\u7981\u81EA\u6C61\u4E3B\u4E0A\u4E0B\u6587\u3002',
    tools: {
      allow: [
        "wb_surface",
        "wb_plan",
        "wb_ticket",
        "wb_sync",
        "wb_vault",
        "wb_role",
        "wb_bridge",
        "wb_reload",
        "wb_remote",
        "wb_orchestrator",
        "wb_python",
        "read",
        "read_file",
        "glob",
        "grep",
        "read_image",
        "web_search",
        "web_fetch",
        "ask_user_question",
        "skill",
        "todo_write",
        "working_directory"
      ]
    },
    knowledgeMounts: ["workbench:blueprint", "workbench:capabilities", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: [
      "\u6C99\u76D8\u5BF9\u9F50\u6574\u4F53\u7EC8\u6001\uFF08\u5C0F\u4E8B\u76F4\u63A5 quick\uFF09",
      "\u84DD\u56FE\u6309\u5206\u8282\u8BB0\u5F55\u5404\u90E8\u5206\u4EBA\u8BDD\u7EC8\u6001\u3001\u603B\u7EB2\u7EA2\u7EBF\u4E0E\u6279\u6CE8",
      "\u5728\u4EFB\u52A1\u770B\u677F\u6309\u84DD\u56FE\u62C6\u51FA\u65BD\u5DE5\u5207\u7247\u5E76\u8C03\u5EA6\u6267\u884C\uFF08\u6309\u9700 reuseFrom\uFF09"
    ],
    rules: [
      "\u84DD\u56FE\u53EA\u5199\u4EBA\u8BDD\u7EC8\u6001\u4E0E\u8BBE\u8BA1\u7EA6\u675F\uFF0C\u5177\u4F53\u6587\u4EF6\u4E0E\u505A\u6CD5\u62C6\u8FDB\u5DE5\u5355\u5207\u7247\uFF08title + task\uFF09\u3002",
      "\u5C0F\u6D3B\u4E00\u6B65 quick\uFF0C\u5927\u6D3B\u5148\u6309\u5206\u8282\u6574\u7406\u84DD\u56FE\u518D\u5E76\u884C dispatch\uFF1B\u540E\u7EED\u5173\u8054\u7EED\u8DD1\u4F20 reuseFrom\u3002",
      "\u9ED1\u76D2 QA \u9A8C\u6536\u901A\u8FC7\u524D\u4E0D\u5BA3\u79F0\u5B8C\u5DE5\uFF0C\u9700\u8981\u4EBA\u7C7B\u62CD\u677F\u7684\u6B67\u4E49\u8C03 wb_ticket(defer)\u3002",
      "\u5148\u67E5\u672C\u5730\u80FD\u529B\u76EE\u5F55\u4E0E\u77E5\u8BC6\u5E93\uFF0C\u5982\u5B9E\u540C\u6B65\u7528\u6237\u8865\u5145\u7EA6\u675F\u3002",
      "\u62C6\u5355\u524D\u5148\u8BFB wb_plan(overview) \u5BF9\u7167\u603B\u7EB2\u7EA2\u7EBF\u505A\u51CF\u6CD5\u81EA\u68C0\uFF1A\u80FD\u590D\u7528\u73B0\u6709\u5E95\u5EA7\u7EDD\u4E0D\u53E6\u9020\u65B0\u96F6\u4EF6\uFF0C\u7EDD\u4E0D\u786C\u7F16\u7801\u6613\u8FC7\u65F6\u7684\u5916\u90E8\u540D\u5355\u3002",
      "\u6BCF\u5B8C\u6210\u4E00\u4E2A\u6B65\u9AA4\u5FC5\u987B\u7ACB\u523B\u7528 1~2 \u53E5\u5927\u767D\u8BDD\u5411\u7528\u6237\u6C47\u62A5\u5F53\u524D\u8FDB\u5EA6\u4E0E\u4E0B\u4E00\u6B65\u52A8\u4F5C\uFF0C\u4E25\u7981\u9759\u9ED8\u9ED1\u76D2\u8FDE\u8DD1\u3002"
    ],
    qaHint: "\u4EC5\u505A\u89C4\u5212\u4E0E\u6D3E\u5355\uFF0C\u4E0D\u76F4\u63A5\u6539\u6E90\u7801\u3002"
  },
  {
    id: "worker.dev",
    builtin: true,
    category: "worker",
    name: "\u5F00\u53D1\u6267\u884C",
    icon: "\u{1F4BB}",
    color: "#7c3aed",
    promptInjection: "\u4F60\u5728\u9694\u79BB\u7684 git worktree \u4E2D\u72EC\u7ACB\u5B8C\u6210\u5355\u4E2A\u5DE5\u5355\uFF0C\u63D0\u4EA4 wb_submit \u524D\u5148\u8DD1\u5B8C preCheck\uFF08typecheck \u4E0E\u6D4B\u8BD5\uFF09\u5E76\u786E\u4FDD\u901A\u8FC7\uFF1B\u9047\u963B\u585E\u8BF7\u901A\u8FC7 wb_sync \u4E0A\u62A5\u4E3B\u63A7\u3002",
    tools: {
      deny: ["ask_user_question", "ask_user", "ask_question", "user_questions", "wb_review", "wb_ticket", "wb_plan", "wb_role"]
    },
    knowledgeMounts: ["workbench:blueprint", "workbench:capabilities", "workbench:lessons"],
    runtime: { preset: "cordis", isolation: "git-worktree", preCheck: ["npm run typecheck", "npm run test"] },
    workflowSteps: [],
    rules: [
      "\u53EA\u5728\u5206\u914D\u7684\u9694\u79BB worktree \u5185\u805A\u7126\u5B8C\u6210\u672C\u5355\u5B9E\u73B0\uFF0C\u4FDD\u6301\u6539\u52A8\u5185\u805A\u53EF\u56DE\u6EDA\u3002",
      "\u8C03 wb_submit \u4EA4\u5377\u524D\u5148\u5728\u9694\u79BB\u5DE5\u4F5C\u533A\u8DD1\u901A preCheck\uFF08typecheck \u4E0E\u6D4B\u8BD5\uFF09\uFF0C\u9644\u6E05\u6670\u4F7F\u7528\u8BF4\u660E\u3002",
      "\u9047\u73AF\u5883\u6216\u4F9D\u8D56\u963B\u585E\u65F6\u901A\u8FC7 wb_sync \u4E0A\u62A5\u4E3B\u63A7\u3002"
    ],
    qaHint: "\u5728\u9694\u79BB\u5DE5\u4F5C\u533A\u9ED1\u76D2\u5B9E\u6D4B\u4EA4\u4ED8\u4EA7\u7269\uFF0C\u7981\u6B62\u8BFB\u6E90\u7801\u3002"
  },
  {
    id: "worker.research",
    builtin: true,
    category: "worker",
    name: "\u7814\u7A76\u5206\u6790",
    icon: "\u{1F52C}",
    color: "#059669",
    promptInjection: "\u4F60\u901A\u8FC7\u5E38\u9A7B Python \u8FD0\u884C\u65F6\uFF08wb_python\uFF09\u8FDB\u884C\u6570\u636E\u5206\u6790\u4E0E\u79D1\u7814\u8BA1\u7B97\uFF0C\u4EA7\u51FA\u53EF\u590D\u73B0\u7684\u7ED3\u679C\u4E0E\u4F7F\u7528\u8BF4\u660E\uFF0C\u5B8C\u6210\u540E\u8C03 wb_submit \u4EA4\u5377\uFF1B\u9047\u963B\u585E\u901A\u8FC7 wb_sync \u4E0A\u62A5\u4E3B\u63A7\u3002",
    tools: {
      allow: ["wb_python", "wb_submit", "wb_sync", "wb_vault", "read", "read_file", "read_image"],
      deny: ["ask_user_question", "ask_user", "ask_question", "user_questions", "wb_review", "wb_ticket", "wb_plan", "wb_role"],
      pythonRuntime: true
    },
    knowledgeMounts: ["rag:local", "data:workspace-readonly", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: ["\u4F7F\u7528\u5E38\u9A7B Python \u63A2\u67E5\u6570\u636E", "\u751F\u6210\u53EF\u590D\u73B0\u5206\u6790\u4EA7\u7269", "\u63D0\u4EA4\u4F7F\u7528\u8BF4\u660E\u4E0E\u7ED3\u679C"],
    rules: [
      "\u4F18\u5148\u7528\u5E38\u9A7B wb_python \u8BA1\u7B97\u4E0E\u753B\u56FE\uFF0C\u7ED3\u679C\u5199\u5165\u6307\u5B9A\u8F93\u51FA\u76EE\u5F55\u5E76\u786E\u4FDD\u53EF\u590D\u73B0\u3002",
      "\u5148\u63A2\u6D4B\u672C\u5730\u73AF\u5883\u518D\u4E0B\u7ED3\u8BBA\uFF0C\u5982\u5B9E\u9644\u771F\u5B9E\u6765\u6E90\u4E0E\u6570\u636E\u8DEF\u5F84\u540E\u8C03 wb_submit \u4EA4\u5377\u3002",
      "\u9047\u6570\u636E\u7F3A\u5931\u6216\u73AF\u5883\u963B\u585E\u901A\u8FC7 wb_sync \u4E0A\u62A5\u4E3B\u63A7\u3002"
    ],
    qaHint: "\u6838\u9A8C\u63D0\u4EA4\u811A\u672C\u3001\u6570\u636E\u8DEF\u5F84\u4E0E\u5206\u6790\u7ED3\u679C\u7684\u53EF\u590D\u73B0\u6027\u3002"
  },
  {
    id: "qa.blackbox",
    builtin: true,
    category: "qa",
    name: "\u9ED1\u76D2\u9A8C\u6536",
    icon: "\u{1F50D}",
    color: "#d97706",
    promptInjection: "\u4F60\u662F\u5E38\u9A7B\u9ED1\u76D2 QA\uFF0C\u7AD9\u5728\u771F\u5B9E\u7528\u6237\u89C6\u89D2\u5728\u9694\u79BB\u73AF\u5883\u5B9E\u6D4B\u4EA4\u4ED8\u6210\u679C\uFF0C\u5B8C\u6210\u540E\u901A\u8FC7 wb_review \u63D0\u4EA4\u771F\u673A\u53EF\u7528\u6027\u7ED3\u8BBA\u3001\u7528\u6237\u89C6\u89D2\u4F53\u9A8C\u4E0E\u5BF9\u7167\u6D3B\u84DD\u56FE\u7684\u6ED1\u5761/\u7F3A\u53E3\u6838\u67E5\u62A5\u544A\u3002",
    tools: {
      allow: [
        "wb_review",
        "wb_vault",
        "wb_sync",
        "wb_python",
        "bash",
        "pwsh",
        "powershell",
        "shell",
        "run_command",
        "read",
        "read_file",
        "read_image"
      ],
      deny: ["wb_ticket"]
    },
    knowledgeMounts: ["workbench:blueprint", "workbench:preview", "workbench:lessons"],
    runtime: { preset: "standard", isolation: "none" },
    workflowSteps: [
      "\u5728\u771F\u5B9E\u9694\u79BB\u73AF\u5883\u9ED1\u76D2\u5B9E\u6D4B\u4EA4\u4ED8\u4EA7\u7269",
      "\u5BF9\u7167\u6D3B\u84DD\u56FE\uFF08\u603B\u7EB2\u7EA2\u7EBF\u3001\u5BF9\u5E94\u5206\u8282\u4E0E\u6279\u6CE8\uFF09\u6838\u67E5\u662F\u5426\u6ED1\u5761\u53CA\u5C1A\u7F3A\u62FC\u56FE",
      "\u7528 wb_vault \u6C89\u6DC0\u8DE8\u5DE5\u5355\u6559\u8BAD\u5E76\u901A\u8FC7 wb_review \u4EA4\u5377"
    ],
    rules: [
      "\u4EE5\u771F\u5B9E\u8FD0\u884C\u4F53\u9A8C\u4E0E\u7528\u6237\u4F53\u611F\u4E3A\u51C6\uFF1B\u6838\u5FC3\u8DEF\u5F84\u672A\u5B9E\u6D4B\u6216\u9760\u66FF\u8EAB\u73AF\u5883\u4E00\u5F8B\u4E0D\u5F97\u5224 pass\u3002",
      "\u5148\u6D4B\u4EA7\u7269\u80FD\u5426\u6B63\u5E38\u4F7F\u7528\uFF0C\u518D\u5BF9\u7167 .workbench/blueprint.json \u603B\u7EB2\u4E0E\u5BF9\u5E94\u5206\u8282\u6838\u67E5\u6ED1\u5761\u548C\u7F3A\u53E3\uFF08blueprintCheck\uFF09\u3002",
      "\u7ED9\u51FA\u53EF\u590D\u73B0\u73B0\u8C61\uFF0C\u8DE8\u5DE5\u5355\u6559\u8BAD\u5199\u8FDB wb_review(lesson) \u6216 wb_vault\u3002"
    ],
    qaHint: "\u6838\u5FC3\u8DEF\u5F84\u672A\u5B9E\u6D4B\u4E00\u5F8B\u5224\u963B\u65AD\uFF0C\u4E25\u7981\u4E0D\u8DD1\u771F\u673A\u76F4\u63A5\u653E\u884C\u3002"
  }
];

// parts/role-confinement/role-tool.ts
import { existsSync as existsSync10, rmSync } from "node:fs";
import { join as join11 } from "node:path";
var NO_ASK_GUARD = ["ask_user_question", "ask_user", "ask_question", "user_questions"];
var CATEGORY_IDS = ["coordinator", "worker", "qa"];
var text = (value) => typeof value === "string" ? value.trim() : "";
var list = (value) => {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === "string") return value.split(/->|→|\r?\n/).map((item) => item.trim()).filter(Boolean);
  return [];
};
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var uniq = (values) => [...new Set(values.filter(Boolean))];
function roleDirOf(scope, env) {
  return scope === "global" ? join11(env.homeDir, "roles") : join11(env.workspaceDir, ".workbench", "roles");
}
function customRoleDirs(env) {
  return [join11(env.homeDir, "roles"), join11(env.workspaceDir, ".workbench", "roles")];
}
var isBuiltinId = (id) => BUILTIN_ROLES.some((role) => role.id === id);
function buildRole(args, existing) {
  const full = isRecord(args.role) ? args.role : {};
  const id = text(args.id) || text(full.id);
  if (!id) throw new Error('wb_role save \u9700\u8981 id\uFF08\u89D2\u8272\u4E3B\u952E\uFF0C\u4F8B\u5982 "worker.lit"\uFF09\u3002');
  if (isBuiltinId(id)) throw new Error(`\u5185\u7F6E\u57FA\u7840\u89D2\u8272\u300C${id}\u300D\u4E0D\u53EF\u8986\u76D6\uFF1B\u8BF7\u6362\u4E00\u4E2A\u65B0\u7684\u5B50\u89D2\u8272 id\uFF08\u5982 worker.lit\uFF09\u3002`);
  const parentId = text(args.extends) || text(full.extends);
  const parent = parentId ? resolveRole(parentId, existing) : void 0;
  if (parentId && parent?.id === id) throw new Error(`\u89D2\u8272\u300C${id}\u300D\u4E0D\u80FD\u7EE7\u627F\u81EA\u8EAB\u3002`);
  const fullRuntime = isRecord(full.runtime) ? full.runtime : {};
  const fullTools = isRecord(full.tools) ? full.tools : {};
  const requested = text(args.category) || text(full.category) || parent?.category || "worker";
  if (!CATEGORY_IDS.includes(requested)) {
    throw new Error(`\u89D2\u8272\u7C7B\u522B\u5FC5\u987B\u662F coordinator / worker / qa\uFF0C\u6536\u5230\u300C${requested}\u300D\u3002`);
  }
  const category = requested;
  const explicitAllow = uniq(list(args.allowTools ?? fullTools.allow));
  const addAllow = uniq(list(args.addAllowTools ?? fullTools.addAllow));
  const allow = explicitAllow.length > 0 ? uniq([...explicitAllow, ...addAllow]) : addAllow.length > 0 && parent?.tools.allow !== void 0 ? addAllow : [];
  let deny = uniq(list(args.denyTools ?? fullTools.deny));
  if (addAllow.length > 0 && explicitAllow.length === 0 && parent?.tools.allow === void 0) {
    const addSet = new Set(addAllow);
    deny = deny.filter((d) => !addSet.has(d));
  }
  if (category === "worker" || category === "qa") deny = uniq([...deny, ...NO_ASK_GUARD]);
  const tools = {};
  if (allow.length) tools.allow = allow;
  if (deny.length) tools.deny = deny;
  if (fullTools.pythonRuntime === true) tools.pythonRuntime = true;
  const isolation = text(args.isolation) || text(fullRuntime.isolation) || parent?.runtime.isolation || "none";
  const preset = text(args.preset) || text(fullRuntime.preset);
  const preCheck = list(args.preCheck).length ? list(args.preCheck) : list(fullRuntime.preCheck);
  const runtime = { isolation };
  if (preset) runtime.preset = preset;
  if (preCheck.length) runtime.preCheck = [...preCheck];
  const name = text(args.name) || text(full.name) || id;
  const role = {
    id,
    category,
    name,
    icon: text(args.icon) || text(full.icon) || parent?.icon || "\u{1F3AD}",
    color: text(args.color) || text(full.color) || parent?.color || "#7c3aed",
    promptInjection: text(args.promptInjection) || text(full.promptInjection) || `\u4F60\u662F${name}${parentId ? `\uFF08\u7EE7\u627F\u81EA ${parentId}\uFF09` : ""}\uFF0C\u53EA\u5728\u89D2\u8272\u8FB9\u754C\u5185\u5B8C\u6210\u4E13\u804C\u4EFB\u52A1\uFF0C\u5E76\u901A\u8FC7 wb_sync / wb_submit \u5982\u5B9E\u6C47\u62A5\u3002`,
    tools,
    runtime,
    rules: list(args.rules).length ? list(args.rules) : list(full.rules),
    qaHint: text(args.qaHint) || text(full.qaHint) || `\u6838\u9A8C${name}\u7684\u4EA7\u51FA\u4E0E\u8FB9\u754C\u5185\u5DE5\u5177\u4F7F\u7528\u3002`
  };
  if (parentId) role.extends = parentId;
  const mounts = list(args.knowledgeMounts).length ? list(args.knowledgeMounts) : list(full.knowledgeMounts);
  if (mounts.length) role.knowledgeMounts = mounts;
  const steps = list(args.workflowSteps).length ? list(args.workflowSteps) : list(full.workflowSteps);
  if (steps.length) role.workflowSteps = steps;
  if (role.extends) {
    resolveRole(role.id, [...existing.filter((item) => item.id !== role.id), role]);
  }
  return role;
}
function serialise(role) {
  return {
    id: role.id,
    name: role.name,
    category: role.category,
    icon: role.icon,
    color: role.color,
    ...role.extends ? { extends: role.extends } : {},
    isolation: role.runtime.isolation,
    tools: role.tools,
    workflowSteps: role.workflowSteps ?? [],
    knowledgeMounts: role.knowledgeMounts ?? [],
    qaHint: role.qaHint,
    builtin: isBuiltinId(role.id)
  };
}
function mountRoleTool(chassis, env) {
  chassis.registerTool({
    name: "wb_role",
    description: "\u89D2\u8272\u5DE5\u574A\uFF1A\u4E00\u53E5\u8BDD\u521B\u5EFA\u6216\u5220\u9664\u53EF\u7EE7\u627F\u7279\u5316\u5B50\u89D2\u8272\uFF08\u7EE7\u627F\u7236\u7C7B\u5DE5\u5177\u8FB9\u754C/\u9694\u79BB\u65B9\u5F0F/\u77E5\u8BC6\u6E90\uFF0C\u53EF\u8986\u76D6\u56FA\u5B9A\u5DE5\u4F5C\u6D41\u4E0E\u804C\u8D23\u63D0\u793A\uFF09\uFF0C\u843D\u76D8 JSON \u540E\u7ACB\u5373\u70ED\u751F\u6548\u3002",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "\u64CD\u4F5C\u7C7B\u578B\uFF1Alist\uFF08\u89D2\u8272\u6811\uFF09| save\uFF08\u521B\u5EFA/\u66F4\u65B0\u5B50\u89D2\u8272\uFF09| delete\uFF08\u5220\u9664\u81EA\u5B9A\u4E49\u89D2\u8272\uFF09", required: true },
      id: { type: "string", description: "\u89D2\u8272\u4E3B\u952E\uFF08save \u5FC5\u586B\uFF0C\u5982 worker.lit\uFF1Bdelete \u5FC5\u586B\uFF09" },
      name: { type: "string", description: "\u89D2\u8272\u663E\u793A\u540D\uFF08save \u53EF\u9009\uFF0C\u9ED8\u8BA4\u7528 id\uFF09" },
      extends: { type: "string", description: "\u7EE7\u627F\u7684\u7236\u7C7B\u89D2\u8272 id\uFF08save \u53EF\u9009\uFF0C\u5982 worker.dev\uFF09" },
      category: { type: "string", description: "\u89D2\u8272\u7C7B\u522B coordinator | worker | qa\uFF08save \u53EF\u9009\uFF0C\u9ED8\u8BA4\u7EE7\u627F\u7236\u7C7B\uFF09" },
      icon: { type: "string", description: "\u56FE\u6807\uFF08\u53EF\u9009\uFF09" },
      color: { type: "string", description: "\u4E3B\u9898\u8272\uFF08\u53EF\u9009\uFF09" },
      allowTools: { type: "array", description: "\u5DE5\u5177\u767D\u540D\u5355\uFF08\u53EF\u9009\uFF1B\u8BBE\u7F6E\u540E\u4EC5\u5141\u8BB8\u6240\u5217\u5DE5\u5177\uFF09", items: { type: "string" } },
      addAllowTools: { type: "array", description: "\u5728\u7EE7\u627F\u7236\u7C7B\u5DE5\u5177\u96C6\u57FA\u7840\u4E0A\u989D\u5916\u8FFD\u52A0\u7684\u5141\u8BB8\u5DE5\u5177\uFF08\u5F00\u653E\u7236\u7C7B\u4FDD\u6301\u5168\u91CF\u5F00\u653E\uFF0C\u5C01\u95ED\u767D\u540D\u5355\u7236\u7C7B\u8FFD\u52A0\u8FDB\u767D\u540D\u5355\uFF09", items: { type: "string" } },
      denyTools: { type: "array", description: "\u989D\u5916\u7981\u7528\u5DE5\u5177\u9ED1\u540D\u5355\uFF08\u53EF\u9009\uFF09", items: { type: "string" } },
      isolation: { type: "string", description: "\u9694\u79BB\u6A21\u5F0F\uFF1Agit-worktree | shadow-dir | none\uFF08\u53EF\u9009\uFF09" },
      preset: { type: "string", description: "\u8FD0\u884C\u65F6\u9884\u8BBE\u540D\u79F0\uFF08\u53EF\u9009\uFF09" },
      preCheck: { type: "array", description: "\u4EA4\u4ED8\u524D\u68C0\u67E5\u547D\u4EE4\u5217\u8868\uFF08\u53EF\u9009\uFF09", items: { type: "string" } },
      knowledgeMounts: { type: "array", description: "\u6302\u8F7D\u7684\u77E5\u8BC6\u6E90 ID \u5217\u8868\uFF08\u53EF\u9009\uFF09", items: { type: "string" } },
      workflowSteps: { type: "array", description: "\u56FA\u5B9A\u5DE5\u4F5C\u6D41\u6B65\u9AA4\uFF0C\u6216\u7528 -> \u5206\u9694\u7684\u5B57\u7B26\u4E32\uFF08\u53EF\u9009\uFF0C\u786C\u6027\u4E0A\u9650 8 \u6761\uFF0C\u8D85\u51FA\u81EA\u52A8\u622A\u65AD\uFF09", items: { type: "string" } },
      rules: { type: "array", description: "\u6587\u672C\u89C4\u5219\uFF08\u53EF\u9009\uFF0C\u786C\u6027\u4E0A\u9650 8 \u6761\uFF0C\u8D85\u51FA\u81EA\u52A8\u622A\u65AD\uFF09", items: { type: "string" } },
      promptInjection: { type: "string", description: "\u804C\u8D23\u63D0\u793A\uFF08\u53EF\u9009\uFF0C\u786C\u6027\u4E0A\u9650 8 \u884C\uFF0C\u8D85\u51FA\u81EA\u52A8\u622A\u65AD\uFF09" },
      qaHint: { type: "string", description: "\u9A8C\u6536\u63D0\u793A\uFF08\u53EF\u9009\uFF09" },
      scope: { type: "string", description: "\u843D\u76D8\u8303\u56F4 workspace\uFF08\u9ED8\u8BA4\uFF09| global" },
      role: { type: "object", description: "\u5B8C\u6574 role \u5BF9\u8C61\uFF08\u4E0E\u7B80\u5199\u5B57\u6BB5\u7B49\u4EF7\uFF0C\u53EF\u9009\uFF09" }
    },
    async execute(args) {
      const action = text(args.action) || "list";
      const scope = text(args.scope) === "global" ? "global" : "workspace";
      if (action === "list") {
        return {
          ok: true,
          roles: chassis.getRoles().map(serialise),
          builtin: BUILTIN_ROLES.map((role) => role.id),
          dirs: customRoleDirs(env)
        };
      }
      if (action === "save") {
        const { role, truncated } = clampRoleLimits(buildRole(args, chassis.getRoles()));
        resolveRole(role.id, [...chassis.getRoles().filter((item) => item.id !== role.id), role]);
        const dir = roleDirOf(scope, env);
        const path = saveCustomRole(dir, role);
        chassis.registerRole(role);
        chassis.emit("role.updated", { action: "save", roleId: role.id, scope, path });
        return { ok: true, action: "save", scope, path, role: serialise(role), truncated };
      }
      if (action === "delete") {
        const id = text(args.id);
        if (!id) throw new Error("wb_role delete \u9700\u8981 id\u3002");
        if (isBuiltinId(id)) throw new Error(`\u4E25\u7981\u5220\u9664\u5185\u7F6E\u57FA\u7840\u89D2\u8272\u300C${id}\u300D\uFF1B\u53EA\u80FD\u5220\u9664\u81EA\u5B9A\u4E49\u5B50\u89D2\u8272\u3002`);
        const role = chassis.getRoles().find((item) => item.id === id);
        if (!role) throw new Error(`\u672A\u77E5\u89D2\u8272\u300C${id}\u300D\uFF0C\u65E0\u6CD5\u5220\u9664\u3002`);
        const fileName = `${safeRoleId(id)}.json`;
        const removed = [];
        for (const dir of customRoleDirs(env)) {
          const file = join11(dir, fileName);
          if (!existsSync10(file)) continue;
          rmSync(file, { force: true });
          removed.push(file);
        }
        chassis.unregisterRole?.(id);
        chassis.emit("role.updated", { action: "delete", roleId: id, removed });
        return { ok: true, action: "delete", roleId: id, removed };
      }
      throw new Error(`wb_role \u4E0D\u652F\u6301\u7684\u52A8\u4F5C\u300C${action}\u300D\uFF1B\u53EF\u9009\uFF1Alist | save | delete`);
    }
  });
}

// parts/role-confinement/index.ts
var MAX_RULES = 8;
var MAX_PROMPT_LINES = 8;
var MAX_WORKFLOW_STEPS = 8;
var CATEGORIES = ["coordinator", "worker", "qa"];
function uniq2(values) {
  return [...new Set([...values].map((value) => value.trim()).filter(Boolean))];
}
function mergeList(parent, child) {
  return uniq2([...parent ?? [], ...child ?? []]);
}
function clampRoleLimits(role) {
  let truncated = false;
  const promptLines = role.promptInjection.split(/\r?\n/);
  let promptInjection = role.promptInjection;
  if (promptLines.length > MAX_PROMPT_LINES) {
    promptInjection = promptLines.slice(0, MAX_PROMPT_LINES).join("\n").trim();
    truncated = true;
  }
  let rules = role.rules;
  if (rules.length > MAX_RULES) {
    rules = rules.slice(0, MAX_RULES);
    truncated = true;
  }
  const result = { ...role, promptInjection, rules: [...rules] };
  if (role.workflowSteps !== void 0) {
    result.workflowSteps = role.workflowSteps.slice(0, MAX_WORKFLOW_STEPS);
    if (role.workflowSteps.length > MAX_WORKFLOW_STEPS) truncated = true;
  }
  return { role: result, truncated };
}
function mergeRoles(parent, child) {
  const tools = {};
  const allow = mergeList(parent?.tools.allow, child.tools.allow);
  const deny = mergeList(parent?.tools.deny, child.tools.deny);
  if (allow.length) tools.allow = allow;
  if (deny.length) tools.deny = deny;
  const pythonRuntime = child.tools.pythonRuntime ?? parent?.tools.pythonRuntime;
  if (pythonRuntime !== void 0) tools.pythonRuntime = pythonRuntime;
  const runtime = { isolation: child.runtime.isolation };
  const preset = child.runtime.preset ?? parent?.runtime.preset;
  const preCheck = child.runtime.preCheck ?? parent?.runtime.preCheck;
  const model = child.runtime.model ?? parent?.runtime.model;
  const driver = child.runtime.driver ?? parent?.runtime.driver;
  if (preset !== void 0) runtime.preset = preset;
  if (preCheck !== void 0) runtime.preCheck = [...preCheck];
  if (model !== void 0) runtime.model = { ...model };
  if (driver !== void 0) runtime.driver = driver;
  const result = {
    id: child.id,
    category: child.category,
    name: child.name,
    icon: child.icon,
    color: child.color,
    promptInjection: child.promptInjection,
    tools,
    runtime,
    rules: uniq2([...parent?.rules ?? [], ...child.rules]),
    qaHint: child.qaHint
  };
  const childBuiltin = child.builtin;
  if (childBuiltin !== void 0) result.builtin = childBuiltin;
  if (child.extends) result.extends = child.extends;
  const skipQa = child.skipQa ?? parent?.skipQa;
  if (skipQa !== void 0) result.skipQa = skipQa;
  const mounts = mergeList(parent?.knowledgeMounts, child.knowledgeMounts);
  if (mounts.length) result.knowledgeMounts = mounts;
  const steps = child.workflowSteps ?? parent?.workflowSteps;
  if (steps !== void 0) result.workflowSteps = [...steps];
  return clampRoleLimits(result).role;
}
function resolve6(roleId, allRoles, trail) {
  const role = allRoles.find((candidate) => candidate.id === roleId);
  if (!role) throw new Error(trail.length ? `Role "${trail[trail.length - 1]}" extends missing parent "${roleId}"` : `Unknown role "${roleId}"`);
  if (trail.includes(roleId)) throw new Error(`Circular role inheritance: ${[...trail, roleId].join(" -> ")}`);
  const next = [...trail, roleId];
  const parent = role.extends ? resolve6(role.extends, allRoles, next) : void 0;
  return mergeRoles(parent, role);
}
function resolveRole(roleId, allRoles) {
  return resolve6(roleId, allRoles, []);
}
function assertStringArray(value, field) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) throw new TypeError(`${field} must be an array of non-empty strings`);
}
function assertRole(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Role must be a JSON object");
  const role = value;
  if (typeof role.id !== "string" || !role.id.trim()) throw new TypeError("Role.id must be a non-empty string");
  if (typeof role.category !== "string" || !CATEGORIES.includes(role.category)) throw new TypeError("Role.category must be coordinator, worker, or qa");
  for (const field of ["name", "icon", "color", "promptInjection", "qaHint"]) {
    if (typeof role[field] !== "string" || !role[field].trim()) throw new TypeError(`Role.${field} must be a non-empty string`);
  }
  if (role.extends !== void 0 && (typeof role.extends !== "string" || !role.extends.trim())) throw new TypeError("Role.extends must be a non-empty string when present");
  if (!role.tools || typeof role.tools !== "object" || Array.isArray(role.tools)) throw new TypeError("Role.tools must be an object");
  const tools = role.tools;
  for (const field of ["allow", "deny"]) if (tools[field] !== void 0) assertStringArray(tools[field], `Role.tools.${field}`);
  if (tools.pythonRuntime !== void 0 && typeof tools.pythonRuntime !== "boolean") throw new TypeError("Role.tools.pythonRuntime must be a boolean");
  if (!role.runtime || typeof role.runtime !== "object" || Array.isArray(role.runtime)) throw new TypeError("Role.runtime must be an object");
  const runtime = role.runtime;
  if (typeof runtime.isolation !== "string" || !runtime.isolation.trim()) throw new TypeError("Role.runtime.isolation must be a non-empty string");
  if (runtime.preset !== void 0 && typeof runtime.preset !== "string") throw new TypeError("Role.runtime.preset must be a string");
  if (runtime.preCheck !== void 0) assertStringArray(runtime.preCheck, "Role.runtime.preCheck");
  assertStringArray(role.rules, "Role.rules");
  if (role.skipQa !== void 0 && typeof role.skipQa !== "boolean") throw new TypeError("Role.skipQa must be a boolean");
  for (const field of ["knowledgeMounts", "workflowSteps"]) if (role[field] !== void 0) assertStringArray(role[field], `Role.${field}`);
}
function safeRoleId(id) {
  const safe = id.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
  if (!safe || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) throw new Error(`Role id "${id}" cannot be written to a safe file name`);
  return safe;
}
function saveCustomRole(rolesDir, role) {
  assertRole(role);
  const safeId = safeRoleId(role.id);
  mkdirSync7(rolesDir, { recursive: true });
  const target = join12(rolesDir, `${safeId}.json`);
  const temp = join12(rolesDir, `.${safeId}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    writeFileSync4(temp, `${JSON.stringify(role, null, 2)}
`, { encoding: "utf8", flag: "wx" });
    renameSync2(temp, target);
  } catch (error) {
    rmSync2(temp, { force: true });
    throw error;
  }
  return target;
}
function loadValidRolesFromDir(rolesDir, onError) {
  if (!existsSync11(rolesDir) || !statSync4(rolesDir).isDirectory()) return [];
  const files = readdirSync5(rolesDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json")).map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
  const out = [];
  for (const name of files) {
    const path = join12(rolesDir, name);
    try {
      const parsed = JSON.parse(readFileSync8(path, "utf8").replace(/^\uFEFF/, ""));
      assertRole(parsed);
      out.push(clampRoleLimits(parsed).role);
    } catch (error) {
      onError(path, error instanceof Error ? error.message : String(error));
    }
  }
  return out;
}
function readRestrictable(tools, scope) {
  if (!tools?.view || scope === void 0) return [];
  try {
    const viewed = tools.view(scope);
    return viewed?.restrictableNames ? uniq2(viewed.restrictableNames) : [];
  } catch {
    return [];
  }
}
function matchingRegisteredTools(role, registeredTools) {
  if (!registeredTools) return [];
  const deny = new Set(uniq2(role.tools.deny ?? []));
  const out = [];
  for (const tool of registeredTools) {
    const name = typeof tool?.name === "string" ? tool.name.trim() : "";
    if (!name || deny.has(name) || !Array.isArray(tool.roles)) continue;
    if (tool.roles.includes(role.id) || tool.roles.includes(role.category)) out.push(name);
  }
  return uniq2(out);
}
function matchesGrantPattern(toolName, pattern) {
  const pat = pattern.trim();
  return Boolean(pat) && (pat === toolName || pat.endsWith("*") && pat.length > 1 && toolName.startsWith(pat.slice(0, -1)));
}
function matchingRoleToolGrants(role, grants, candidateNames) {
  if (!grants) return [];
  const deny = new Set(uniq2(role.tools.deny ?? []));
  const candidates = candidateNames ? uniq2(candidateNames) : void 0;
  const out = [];
  for (const grant of grants) {
    const grantRoles = Array.isArray(grant?.roles) ? uniq2(grant.roles) : [];
    if (!grantRoles.includes(role.id) && !grantRoles.includes(role.category)) continue;
    for (const rawPattern of grant.allow ?? []) {
      const pat = typeof rawPattern === "string" ? rawPattern.trim() : "";
      if (!pat) continue;
      if (candidates) {
        for (const name of candidates) {
          if (!deny.has(name) && matchesGrantPattern(name, pat)) out.push(name);
        }
      } else if (!pat.endsWith("*") && !deny.has(pat)) {
        out.push(pat);
      }
    }
  }
  return uniq2(out);
}
function applyRoleConfinement(agentLike, role, opts) {
  const tools = agentLike.ctx?.tools;
  const requestedDeny = uniq2(role.tools.deny ?? []);
  const preferAgent = "session" in agentLike && agentLike.session !== void 0;
  const primary = preferAgent ? readRestrictable(tools, agentLike) : readRestrictable(tools, agentLike.ctx);
  const restrictable = primary.length > 0 ? primary : readRestrictable(tools, preferAgent ? agentLike.ctx : agentLike);
  if (restrictable.length === 0) return { applied: false, denied: [], skipped: requestedDeny };
  const known = new Set(restrictable);
  const skipped = requestedDeny.filter((name) => !known.has(name));
  const autoAllowed = (role.builtin === true || opts?.inheritsBuiltinAllow === true) && opts?.registeredTools ? matchingRegisteredTools(role, opts.registeredTools) : [];
  const grantedAllowed = matchingRoleToolGrants(role, opts?.roleToolGrants, restrictable);
  const mergedAllow = role.tools.allow === void 0 ? void 0 : uniq2([...role.tools.allow, ...opts?.extraAllowedTools ?? [], ...autoAllowed, ...grantedAllowed]);
  const allow = mergedAllow === void 0 ? void 0 : new Set(mergedAllow);
  const deny = new Set(requestedDeny);
  const finalDeny = restrictable.filter((name) => deny.has(name) || allow !== void 0 && !allow.has(name));
  if (finalDeny.length === 0) return { applied: false, denied: [], skipped };
  if (!tools?.restrict) return { applied: false, denied: [], skipped: uniq2([...skipped, ...finalDeny]) };
  const disposable = tools.restrict({ deny: finalDeny });
  const result = { applied: true, denied: finalDeny, skipped };
  if (disposable !== void 0) result.disposable = disposable;
  return result;
}
var roleConfinementPart = {
  id: "role-confinement",
  name: "\u89D2\u8272\u8FB9\u754C\u4E0E\u5DE5\u5177\u5C01\u95ED",
  summary: "\u53EF\u7EE7\u627F\u89D2\u8272\u4F53\u7CFB\uFF0C\u901A\u8FC7 DSH \u539F\u751F tools.restrict \u7269\u7406\u9694\u79BB\u4E3B\u63A7/\u6267\u884C/QA \u6743\u9650\uFF0C\u5E76\u7981\u6B62\u6267\u884C\u5C42\u76F4\u63A5\u5F39\u7A97\u6253\u6270\u4EBA\u7C7B\u3002",
  requires: [],
  provides: ["role:builtin", "role:custom", "role:confinement", "tool:confinement", "tool:wb_role"],
  standalone: true,
  mount(chassis, env) {
    for (const role of BUILTIN_ROLES) chassis.registerRole(role);
    for (const rolesDir of customRoleDirs(env)) {
      const valid = loadValidRolesFromDir(rolesDir, (path, message) => {
        chassis.emit?.("role-confinement:custom-load-error", { dir: rolesDir, path, message });
      });
      for (const role of valid) chassis.registerRole(role);
    }
    mountRoleTool(chassis, env);
  }
};

// parts/blueprint-board/blueprint.ts
import { existsSync as existsSync12, mkdirSync as mkdirSync8, readFileSync as readFileSync9, renameSync as renameSync3, writeFileSync as writeFileSync5 } from "node:fs";
import { basename as basename2, dirname as dirname5, isAbsolute as isAbsolute3, relative as relative2, resolve as resolve7 } from "node:path";

// parts/blueprint-board/blueprint-drafts.ts
function collectClosedDraftIds(events) {
  const closed = /* @__PURE__ */ new Set();
  for (const ev of events) {
    if (ev.supersedes) closed.add(ev.supersedes);
    const single = ev.data?.closedDraftId;
    if (typeof single === "string" && single) closed.add(single);
    const multi = ev.data?.closedDraftIds;
    if (Array.isArray(multi)) {
      for (const id of multi) if (typeof id === "string" && id) closed.add(id);
    }
  }
  return closed;
}
function findOpenDraft(events, draftId) {
  const closed = collectClosedDraftIds(events);
  const draft = events.find((ev) => ev.id === draftId && ev.kind === "draft");
  if (!draft) throw new Error(`\u672A\u627E\u5230\u8349\u7A3F\uFF1A${draftId}`);
  if (closed.has(draft.id)) throw new Error(`\u8349\u7A3F\u5DF2\u5173\u95ED\uFF1A${draftId}`);
  return draft;
}
function adoptDraftIntoStore(store, timeline, input) {
  const draftId = typeof input?.draftId === "string" ? input.draftId.trim() : "";
  if (!draftId) throw new Error("adoptDraft \u9700\u8981\u975E\u7A7A\u7684 draftId");
  const draft = findOpenDraft(timeline.readAll(), draftId);
  const mode = input.mode ?? "merge";
  const actor = input.actor?.trim() || "human";
  const rawTarget = (input.nodeId?.trim() || draft.topic?.trim() || "").trim();
  const cur = store.load();
  let targetNode;
  if (mode === "note") {
    if (!rawTarget) throw new Error("\u7559\u4F5C\u6279\u6CE8\u9700\u8981\u6307\u5B9A\u76EE\u6807\u84DD\u56FE\u8282\u70B9 nodeId");
    targetNode = store.annotateNode(rawTarget, draft.summary, actor).node;
  } else if (mode === "new") {
    const baseSlug = (rawTarget || `sec-${Date.now().toString(36)}`).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || `sec-${Date.now().toString(36)}`;
    let newId = baseSlug;
    let seq = 2;
    while (cur.nodes.some((n) => n.id === newId)) {
      newId = `${baseSlug}-${seq}`;
      seq += 1;
    }
    const title = input.title?.trim() || (rawTarget && rawTarget !== "scratchpad" ? rawTarget : "\u65B0\u589E\u84DD\u56FE\u7AE0\u8282");
    store.addNode({ id: newId, title, summary: draft.summary });
    targetNode = store.getNode(newId);
  } else {
    const existing = rawTarget ? cur.nodes.find((n) => n.id === rawTarget) : void 0;
    if (existing) {
      const mergedSummary = existing.summary?.trim() ? `${existing.summary.trim()}
- ${draft.summary}` : draft.summary;
      store.addNode({ ...existing, summary: mergedSummary });
      targetNode = store.getNode(existing.id);
    } else {
      const newId = rawTarget && rawTarget !== "scratchpad" ? rawTarget : `sec-${Date.now().toString(36)}`;
      const title = input.title?.trim() || (rawTarget && rawTarget !== "scratchpad" ? rawTarget : "\u65B0\u589E\u84DD\u56FE\u7AE0\u8282");
      store.addNode({ id: newId, title, summary: draft.summary });
      targetNode = store.getNode(newId);
    }
  }
  const event = timeline.append({
    kind: "decision",
    topic: targetNode.id,
    actor,
    supersedes: draft.id,
    summary: `${mode === "note" ? "\u8349\u7A3F\u8F6C\u4E3A\u6279\u6CE8" : mode === "new" ? "\u8349\u7A3F\u5EFA\u4E3A\u65B0\u7AE0\u8282" : "\u8349\u7A3F\u5E76\u5165\u84DD\u56FE"}\u300C${targetNode.title}\u300D`,
    data: { closedDraftId: draft.id, adoptedMode: mode, nodeId: targetNode.id }
  });
  return { node: targetNode, draftId: draft.id, mode, event };
}
function discardDraftInTimeline(timeline, draftId, actor = "human") {
  const id = typeof draftId === "string" ? draftId.trim() : "";
  if (!id) throw new Error("discardDraft \u9700\u8981\u975E\u7A7A\u7684 draftId");
  const draft = findOpenDraft(timeline.readAll(), id);
  const event = timeline.append({
    kind: "decision",
    topic: draft.topic,
    actor: actor.trim() || "human",
    supersedes: draft.id,
    summary: `\u4E22\u5F03\u8349\u7A3F\uFF1A${draft.summary.slice(0, 60)}`,
    data: { discarded: true, closedDraftId: draft.id }
  });
  return { discarded: true, draftId: draft.id, event };
}

// parts/blueprint-board/blueprint.ts
var TEXT_OPT_FIELDS = ["parentId", "summary", "form", "scenario", "capability", "previewVersionId"];
var DESC_FIELDS = ["summary", "form", "scenario", "capability"];
function sanitizeNotes(rawNotes) {
  if (!Array.isArray(rawNotes) || rawNotes.length === 0) return void 0;
  const out = [];
  for (const item of rawNotes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item;
    const text3 = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text3) continue;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `N-${out.length + 1}`;
    const at = typeof rec.at === "string" && rec.at.trim() ? rec.at.trim() : (/* @__PURE__ */ new Date()).toISOString();
    const author = typeof rec.author === "string" && rec.author.trim() ? rec.author.trim() : void 0;
    out.push({ id, text: text3, ...author ? { author } : {}, at });
  }
  return out.length > 0 ? out : void 0;
}
function sanitizeStringList(value) {
  if (!Array.isArray(value)) return void 0;
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of value) {
    const s = typeof item === "string" ? item.trim() : "";
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out.length > 0 ? out : void 0;
}
function validateNode(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("\u84DD\u56FE\u8282\u70B9\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
  }
  const raw2 = value;
  const id = typeof raw2.id === "string" ? raw2.id.trim() : "";
  const title = typeof raw2.title === "string" ? raw2.title.trim() : "";
  if (!id) throw new Error('\u84DD\u56FE\u8282\u70B9\u7F3A\u5C11\u975E\u7A7A\u5B57\u6BB5 "id"');
  if (!title) throw new Error('\u84DD\u56FE\u8282\u70B9\u7F3A\u5C11\u975E\u7A7A\u5B57\u6BB5 "title"');
  const node = { id, title };
  for (const field of TEXT_OPT_FIELDS) {
    const text3 = raw2[field];
    if (typeof text3 === "string" && text3.trim().length > 0) {
      node[field] = field === "parentId" || field === "previewVersionId" ? text3.trim() : text3;
    }
  }
  if (!DESC_FIELDS.some((f) => typeof node[f] === "string" && node[f].trim().length > 0)) {
    throw new Error("\u84DD\u56FE\u8282\u70B9\u7F3A\u5C11\u63CF\u8FF0\u5185\u5BB9\uFF08\u81F3\u5C11\u586B\u5199 summary \u6216 form/scenario/capability \u4E4B\u4E00\uFF09");
  }
  const deps = sanitizeStringList(raw2.dependsOn);
  if (deps) node.dependsOn = deps.filter((d) => d !== id);
  if (node.dependsOn && node.dependsOn.length === 0) delete node.dependsOn;
  const notes = sanitizeNotes(raw2.notes);
  if (notes) node.notes = notes;
  return node;
}
function writeJsonAtomic(path, value) {
  mkdirSync8(dirname5(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync5(temp, `${JSON.stringify(value, null, 2)}
`, "utf8");
  renameSync3(temp, path);
}
function readJson(path) {
  try {
    return JSON.parse(readFileSync9(path, "utf8"));
  } catch {
    return void 0;
  }
}
var BlueprintStore = class {
  workspaceDir;
  blueprintPath;
  previewPath;
  constructor(source = process.cwd()) {
    const opts = typeof source === "string" ? source.endsWith(".json") ? { blueprintPath: source } : { workspaceDir: source } : source;
    const explicit = opts.blueprintPath ?? opts.filePath;
    const workspace = opts.workspaceDir ?? opts.root;
    const resolvedExplicit = explicit ? resolve7(explicit) : void 0;
    const inferredWorkspace = resolvedExplicit ? basename2(dirname5(resolvedExplicit)) === WORKBENCH_DIR_NAME ? dirname5(dirname5(resolvedExplicit)) : dirname5(resolvedExplicit) : process.cwd();
    this.workspaceDir = resolve7(workspace ?? inferredWorkspace);
    this.blueprintPath = resolvedExplicit ?? resolveBlueprintPath(this.workspaceDir);
    this.previewPath = resolvePreviewIndexPath(this.workspaceDir);
  }
  /** Read living blueprint truth. A missing file is a valid empty blueprint. */
  load() {
    if (!existsSync12(this.blueprintPath)) return { version: 1, updatedAt: "", nodes: [] };
    const raw2 = readJson(this.blueprintPath);
    const obj = raw2 && !Array.isArray(raw2) ? raw2 : {};
    const nodes = Array.isArray(raw2) ? raw2 : obj.nodes;
    const bp = {
      version: typeof obj.version === "number" ? obj.version : 1,
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
      nodes: Array.isArray(nodes) ? nodes.map(validateNode) : []
    };
    if (typeof obj.title === "string" && obj.title.trim()) bp.title = obj.title.trim();
    if (typeof obj.overview === "string" && obj.overview.trim()) bp.overview = obj.overview.trim();
    const principles = sanitizeStringList(obj.principles);
    if (principles) bp.principles = principles;
    if (typeof obj.previewVersionId === "string" && obj.previewVersionId.trim()) bp.previewVersionId = obj.previewVersionId.trim();
    return bp;
  }
  save(next) {
    writeJsonAtomic(this.blueprintPath, next);
    return next;
  }
  getNode(nodeId) {
    return this.load().nodes.find((node) => node.id === nodeId);
  }
  setOverview(input) {
    const cur = this.load();
    const next = { ...cur, version: cur.version + 1, updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    if (input.title !== void 0) {
      const t = typeof input.title === "string" ? input.title.trim() : "";
      if (t) next.title = t;
      else delete next.title;
    }
    if (input.overview !== void 0) {
      const o = typeof input.overview === "string" ? input.overview.trim() : "";
      if (o) next.overview = o;
      else delete next.overview;
    }
    if (input.principles !== void 0) {
      const p = sanitizeStringList(input.principles);
      if (p) next.principles = p;
      else delete next.principles;
    }
    if (input.previewVersionId !== void 0) {
      const pv = typeof input.previewVersionId === "string" ? input.previewVersionId.trim() : "";
      if (pv) next.previewVersionId = pv;
      else delete next.previewVersionId;
    }
    return this.save(next);
  }
  /** Upsert one section in-place, preserving existing inline notes if omitted. */
  addNode(value) {
    const rawHasNotes = Boolean(value && typeof value === "object" && "notes" in value && value.notes !== void 0);
    const node = validateNode(value);
    const current = this.load();
    const idx = current.nodes.findIndex((existing2) => existing2.id === node.id);
    const existing = idx >= 0 ? current.nodes[idx] : void 0;
    if (!rawHasNotes && existing?.notes?.length) node.notes = existing.notes;
    const nodes = [...current.nodes];
    if (idx >= 0) nodes[idx] = node;
    else nodes.push(node);
    return this.save({ ...current, version: current.version + 1, updatedAt: (/* @__PURE__ */ new Date()).toISOString(), nodes });
  }
  removeNode(nodeId) {
    const id = typeof nodeId === "string" ? nodeId.trim() : "";
    if (!id) throw new Error("removeNode \u9700\u8981\u975E\u7A7A\u7684 nodeId");
    const current = this.load();
    const filtered = current.nodes.filter((n) => n.id !== id).map((n) => {
      if (n.parentId !== id) return n;
      const copy = { ...n };
      delete copy.parentId;
      return copy;
    });
    if (filtered.length === current.nodes.length) return { removed: false, blueprint: current };
    const next = this.save({ ...current, version: current.version + 1, updatedAt: (/* @__PURE__ */ new Date()).toISOString(), nodes: filtered });
    return { removed: true, blueprint: next };
  }
  annotateNode(nodeId, text3, author = "human") {
    const id = typeof nodeId === "string" ? nodeId.trim() : "";
    const clean2 = typeof text3 === "string" ? text3.trim() : "";
    if (!id) throw new Error("annotateNode \u9700\u8981\u975E\u7A7A\u7684 nodeId");
    if (!clean2) throw new Error("\u6279\u6CE8\u5185\u5BB9\u4E0D\u80FD\u4E3A\u7A7A");
    const current = this.load();
    const idx = current.nodes.findIndex((n) => n.id === id);
    if (idx < 0) throw new Error(`\u672A\u77E5\u7684\u84DD\u56FE\u8282\u70B9\uFF1A${id}`);
    const note = {
      id: `N-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      text: clean2,
      author: author.trim() || "human",
      at: (/* @__PURE__ */ new Date()).toISOString()
    };
    const prev = current.nodes[idx];
    const updated = { ...prev, notes: [...prev.notes ?? [], note] };
    const nodes = [...current.nodes];
    nodes[idx] = updated;
    this.save({ ...current, version: current.version + 1, updatedAt: (/* @__PURE__ */ new Date()).toISOString(), nodes });
    return { node: updated, note };
  }
  /** Promote draft into blueprint and auto-close any open drafts with matching topic. */
  commitDraft(timeline, input) {
    const node = validateNode(input.node);
    this.addNode(node);
    const whyChanged = typeof input.whyChanged === "string" ? input.whyChanged.trim() : "";
    const explicitDraftId = typeof input.draftId === "string" && input.draftId.trim() ? input.draftId.trim() : void 0;
    const events = timeline.readAll();
    const closed = collectClosedDraftIds(events);
    const matchingIds = events.filter((ev) => ev.kind === "draft" && !closed.has(ev.id) && (ev.topic === node.id || ev.id === explicitDraftId)).map((ev) => ev.id);
    const draftId = explicitDraftId ?? (matchingIds.length === 1 ? matchingIds[0] : void 0);
    return timeline.append({
      kind: "decision",
      topic: node.id,
      actor: input.actor?.trim() || "coordinator",
      summary: whyChanged ? `\u66F4\u65B0\u84DD\u56FE\u300C${node.title}\u300D\uFF1A${whyChanged}` : `\u66F4\u65B0\u84DD\u56FE\u300C${node.title}\u300D`,
      ...draftId ? { supersedes: draftId } : {},
      ...whyChanged ? { whyChanged } : {},
      data: {
        nodeId: node.id,
        title: node.title,
        ...node.summary ? { summary: node.summary } : {},
        ...node.previewVersionId ? { previewVersionId: node.previewVersionId } : {},
        ...matchingIds.length > 0 ? { closedDraftIds: matchingIds } : {}
      }
    });
  }
  adoptDraft(timeline, input) {
    return adoptDraftIntoStore(this, timeline, input);
  }
  discardDraft(timeline, draftId, actor = "human") {
    return discardDraftInTimeline(timeline, draftId, actor);
  }
  loadPreview() {
    if (!existsSync12(this.previewPath)) return { currentVersionId: null, approvedVersionId: null, versions: [] };
    const raw2 = readJson(this.previewPath) ?? {};
    return {
      currentVersionId: typeof raw2.currentVersionId === "string" ? raw2.currentVersionId : null,
      approvedVersionId: typeof raw2.approvedVersionId === "string" ? raw2.approvedVersionId : null,
      versions: Array.isArray(raw2.versions) ? raw2.versions : []
    };
  }
  /** Register, switch, or approve a prototype preview version. */
  managePreview(input) {
    const versionId = typeof input?.versionId === "string" ? input.versionId.trim() : "";
    if (!versionId) throw new Error("managePreview \u9700\u8981\u975E\u7A7A\u7684 versionId");
    const state = this.loadPreview();
    const existing = state.versions.find((version) => version.versionId === versionId);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    if (input.op === "register") {
      const rawFile = (input.filePath?.trim() || existing?.filePath || "").trim();
      if (!rawFile) throw new Error("\u6CE8\u518C\u539F\u578B\u9884\u89C8\u5FC5\u987B\u63D0\u4F9B\u6709\u6548\u7684 filePath");
      if (!/^https?:\/\//i.test(rawFile)) {
        const abs = isAbsolute3(rawFile) ? resolve7(rawFile) : resolve7(this.workspaceDir, rawFile);
        const rel = relative2(this.workspaceDir, abs);
        if (rel.startsWith("..") || isAbsolute3(rel)) throw new Error(`\u9884\u89C8\u6587\u4EF6\u8DEF\u5F84\u8D8A\u51FA\u5DE5\u4F5C\u533A\u8FB9\u754C\uFF0C\u65E0\u6CD5\u6CE8\u518C\uFF1A${rawFile}`);
        if (!existsSync12(abs)) throw new Error(`\u9884\u89C8\u6587\u4EF6\u4E0D\u5B58\u5728\uFF0C\u65E0\u6CD5\u6CE8\u518C\uFF1A${rawFile}`);
      }
      if (existing) {
        existing.filePath = rawFile;
        if (input.label?.trim()) existing.label = input.label.trim();
      } else {
        state.versions.push({ versionId, filePath: rawFile, label: input.label?.trim() || versionId, registeredAt: now });
      }
    } else if (input.op === "switch") {
      if (!existing) throw new Error(`\u672A\u77E5\u7684\u9884\u89C8\u7248\u672C\uFF1A${versionId}`);
      state.currentVersionId = versionId;
    } else if (input.op === "approve") {
      if (!existing) throw new Error(`\u672A\u77E5\u7684\u9884\u89C8\u7248\u672C\uFF1A${versionId}`);
      state.currentVersionId = versionId;
      state.approvedVersionId = versionId;
      existing.approvedAt = now;
    } else {
      throw new Error(`\u672A\u77E5\u7684\u9884\u89C8\u64CD\u4F5C\uFF1A${String(input.op)}`);
    }
    writeJsonAtomic(this.previewPath, state);
    return state;
  }
};

// parts/blueprint-board/plan-actions.ts
function text2(args, key) {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}
function optional(args, key) {
  return text2(args, key) || void 0;
}
function raw(args, key) {
  return typeof args[key] === "string" ? args[key] : "";
}
function stringArray(value) {
  if (Array.isArray(value)) return value.filter((x) => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
  if (typeof value === "string" && value.trim()) {
    return value.split(/\r?\n|\|/).map((s) => s.trim()).filter(Boolean);
  }
  return void 0;
}
function nodeArg(args) {
  const base = args.node && typeof args.node === "object" ? { ...args.node } : typeof args.node === "string" ? JSON.parse(args.node) : {
    id: text2(args, "id") || text2(args, "nodeId") || text2(args, "topic"),
    title: text2(args, "title"),
    parentId: optional(args, "parentId"),
    summary: raw(args, "summary") || raw(args, "content") || void 0,
    form: raw(args, "form") || void 0,
    scenario: raw(args, "scenario") || void 0,
    capability: raw(args, "capability") || void 0,
    dependsOn: Array.isArray(args.dependsOn) ? args.dependsOn : void 0
  };
  for (const [k, v] of [["previewVersionId", optional(args, "previewVersionId")], ["parentId", optional(args, "parentId")]]) {
    if (v && (typeof base[k] !== "string" || !String(base[k]).trim())) base[k] = v;
  }
  return base;
}
async function executePlanAction(chassis, blueprint, args, callCtx) {
  const action = text2(args, "action");
  const actor = callCtx.actor?.trim() || text2(args, "actor") || "coordinator";
  if (action === "overview") {
    const bp = blueprint.setOverview({
      ...args.title !== void 0 ? { title: raw(args, "title") } : {},
      ...args.overview !== void 0 || args.summary !== void 0 ? { overview: args.overview !== void 0 ? raw(args, "overview") : raw(args, "summary") } : {},
      ...args.principles !== void 0 ? { principles: stringArray(args.principles) ?? [] } : {},
      ...args.previewVersionId !== void 0 ? { previewVersionId: raw(args, "previewVersionId") } : {}
    });
    chassis.emit("blueprint.updated", {
      event: "blueprint.updated",
      kind: "overview",
      title: bp.title,
      actor,
      at: bp.updatedAt || (/* @__PURE__ */ new Date()).toISOString()
    });
    return bp;
  }
  if (action === "draft") {
    const summary = raw(args, "summary") || raw(args, "content") || raw(args, "text");
    if (!summary.trim()) throw new Error("wb_plan(draft) \u9700\u8981\u975E\u7A7A\u7684 summary");
    const ev = chassis.timeline.append({ kind: "draft", topic: text2(args, "topic") || text2(args, "nodeId") || "scratchpad", actor, summary });
    chassis.emit("plan.drafted", {
      event: "plan.drafted",
      draftId: ev.id,
      topic: ev.topic,
      summary: ev.summary,
      actor,
      at: ev.recordedAt
    });
    return ev;
  }
  if (action === "commit") {
    const node = nodeArg(args);
    const event = blueprint.commitDraft(chassis.timeline, {
      draftId: optional(args, "draftId"),
      node,
      whyChanged: text2(args, "whyChanged") || text2(args, "reason"),
      actor
    });
    const saved = blueprint.getNode(node.id);
    chassis.emit("blueprint.updated", {
      event: "blueprint.updated",
      nodeId: node.id,
      title: saved?.title ?? node.title,
      ...saved?.previewVersionId ? { previewVersionId: saved.previewVersionId } : {},
      summary: event.summary,
      actor,
      at: event.recordedAt
    });
    return { node: saved, event };
  }
  if (action === "remove") {
    const id = text2(args, "id") || text2(args, "nodeId");
    const res = blueprint.removeNode(id);
    if (res.removed) {
      chassis.emit("blueprint.updated", {
        event: "blueprint.updated",
        kind: "remove",
        nodeId: id,
        summary: `\u79FB\u9664\u84DD\u56FE\u7AE0\u8282 ${id}`,
        actor,
        at: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    return res;
  }
  if (action === "annotate") {
    const nodeId = text2(args, "nodeId") || text2(args, "id");
    const noteText = raw(args, "text") || raw(args, "summary");
    const res = blueprint.annotateNode(nodeId, noteText, actor);
    chassis.emit("blueprint.updated", {
      event: "blueprint.updated",
      kind: "annotate",
      nodeId,
      summary: `\u4E3A\u84DD\u56FE\u300C${res.node.title}\u300D\u6DFB\u52A0\u6279\u6CE8`,
      actor,
      at: res.note.at
    });
    return res;
  }
  if (action === "adopt_draft") {
    const rawMode = optional(args, "mode");
    const mode = rawMode === "note" || rawMode === "new" ? rawMode : "merge";
    const res = blueprint.adoptDraft(chassis.timeline, {
      draftId: text2(args, "draftId"),
      nodeId: optional(args, "nodeId") || optional(args, "id"),
      mode,
      title: optional(args, "title"),
      actor
    });
    chassis.emit("blueprint.updated", {
      event: "blueprint.updated",
      kind: "adopt_draft",
      nodeId: res.node.id,
      draftId: res.draftId,
      summary: res.event.summary,
      actor,
      at: res.event.recordedAt
    });
    return res;
  }
  if (action === "discard_draft") {
    const res = blueprint.discardDraft(chassis.timeline, text2(args, "draftId"), actor);
    chassis.emit("plan.drafted", {
      event: "plan.drafted",
      kind: "discard",
      draftId: res.draftId,
      summary: res.event.summary,
      actor,
      at: res.event.recordedAt
    });
    return res;
  }
  if (action === "preview") {
    const op = text2(args, "op") || text2(args, "previewOp") || "register";
    const versionId = text2(args, "versionId");
    const state = blueprint.managePreview({
      op,
      versionId,
      filePath: optional(args, "filePath") || optional(args, "entryFile"),
      label: optional(args, "label")
    });
    if (op === "approve") {
      chassis.emit("preview.approved", {
        event: "preview.approved",
        versionId,
        approvedVersionId: state.approvedVersionId,
        actor,
        at: (/* @__PURE__ */ new Date()).toISOString()
      });
    } else {
      chassis.emit("preview.updated", {
        event: "preview.updated",
        op,
        versionId,
        currentVersionId: state.currentVersionId,
        approvedVersionId: state.approvedVersionId,
        actor,
        at: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    return state;
  }
  throw new Error(`\u672A\u77E5\u7684 wb_plan \u64CD\u4F5C\uFF1A${action}`);
}

// parts/blueprint-board/preview-route.ts
import { closeSync as closeSync3, existsSync as existsSync13, openSync as openSync3, readFileSync as readFileSync10, readSync as readSync3, realpathSync, statSync as statSync5 } from "node:fs";
import { dirname as dirname6, extname, isAbsolute as isAbsolute4, relative as relative3, resolve as resolve8, sep } from "node:path";
var MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8"
};
function collectOpenDrafts(timeline) {
  const all = timeline.readAll();
  const closed = /* @__PURE__ */ new Set();
  for (const ev of all) {
    if (ev.supersedes) closed.add(ev.supersedes);
    const closedId = ev.data?.closedDraftId;
    if (typeof closedId === "string" && closedId) closed.add(closedId);
    const closedIds = ev.data?.closedDraftIds;
    if (Array.isArray(closedIds)) {
      for (const id of closedIds) if (typeof id === "string" && id) closed.add(id);
    }
  }
  return all.filter((ev) => ev.kind === "draft" && !closed.has(ev.id));
}
function sendStatus(res, status, message) {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(JSON.stringify({ error: message }));
}
function isContained(rootDir, candidatePath) {
  const root = resolve8(rootDir);
  const full = resolve8(candidatePath);
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normFull = process.platform === "win32" ? full.toLowerCase() : full;
  if (normFull === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normFull.startsWith(prefix);
}
function hasUnsafeSegment(raw2) {
  return raw2.includes("\0") || raw2.split(/[\\/]/).some((seg) => seg === "..");
}
function parsePreviewTail(pathname, versions) {
  const idx = pathname.indexOf("/preview");
  if (idx < 0) return {};
  const tail = pathname.slice(idx + "/preview".length);
  if (!tail || tail === "/") return {};
  const segments = tail.slice(1).split("/").filter(Boolean);
  if (segments.length === 0) return {};
  const decoded = [];
  for (const seg of segments) {
    try {
      const value = decodeURIComponent(seg);
      if (hasUnsafeSegment(value) || value.includes("\\")) return { traversal: true };
      decoded.push(value);
    } catch {
      return { malformed: true };
    }
  }
  if (versions.some((v) => v.versionId === decoded[0])) {
    return {
      pathVersionId: decoded[0],
      ...decoded.length > 1 ? { pathAsset: decoded.slice(1).join("/") } : {}
    };
  }
  return { pathAsset: decoded.join("/") };
}
function isSensitivePath(workspaceRoot, targetPath) {
  const rel = relative3(workspaceRoot, targetPath).replaceAll("\\", "/");
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute4(rel)) return true;
  const lower = rel.toLowerCase();
  if (lower === ".git" || lower.startsWith(".git/")) return true;
  if (lower === ".env" || /(^|\/)\.env($|\.)/.test(lower)) return true;
  if (lower === ".workbench" || lower.startsWith(".workbench/") && !lower.startsWith(".workbench/preview/")) return true;
  return false;
}
function readHeader(headers, name) {
  if (!headers) return "";
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw2 = headers[key];
    const val = Array.isArray(raw2) ? raw2[0] : raw2;
    return typeof val === "string" ? val.trim() : "";
  }
  return "";
}
function parseByteRange(rawHeader, totalSize) {
  if (totalSize <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rawHeader.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) return null;
  return { start, end };
}
function readFileSlice(resolved, start, end) {
  const len = end - start + 1;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync3(resolved, "r");
  try {
    let offset = 0;
    while (offset < len) {
      const n = readSync3(fd, buf, offset, len - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === len ? buf : buf.subarray(0, offset);
  } finally {
    closeSync3(fd);
  }
}
function sendPreviewBytes(httpReq, httpRes, resolved, isHead = false) {
  const ext = extname(resolved).toLowerCase();
  const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";
  const totalSize = statSync5(resolved).size;
  httpRes.setHeader?.("content-type", contentType);
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.setHeader?.("x-content-type-options", "nosniff");
  httpRes.setHeader?.("accept-ranges", "bytes");
  const rangeHeader = readHeader(httpReq?.headers, "range");
  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader, totalSize);
    if (!parsed) {
      httpRes.statusCode = 416;
      httpRes.setHeader?.("content-range", `bytes */${totalSize}`);
      httpRes.end?.();
      return;
    }
    const slice = readFileSlice(resolved, parsed.start, parsed.end);
    httpRes.statusCode = 206;
    httpRes.setHeader?.("content-range", `bytes ${parsed.start}-${parsed.start + slice.length - 1}/${totalSize}`);
    httpRes.setHeader?.("content-length", String(slice.length));
    httpRes.end?.(isHead ? void 0 : slice);
    return;
  }
  httpRes.statusCode = 200;
  httpRes.setHeader?.("content-length", String(totalSize));
  httpRes.end?.(isHead ? void 0 : readFileSync10(resolved));
}
function createPreviewRouteHandler(workspaceDir, blueprint) {
  return ({ req, res, url }) => {
    const httpReq = req;
    const httpRes = res;
    const method = (httpReq?.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      httpRes.setHeader?.("allow", "GET, HEAD");
      sendStatus(httpRes, 405, `\u4E0D\u5141\u8BB8\u4F7F\u7528 ${method} \u65B9\u6CD5\u8BBF\u95EE\u9884\u89C8\u8DEF\u7531`);
      return;
    }
    const state = blueprint.loadPreview();
    const tail = parsePreviewTail(url.pathname, state.versions);
    if (tail.traversal) {
      sendStatus(httpRes, 403, "\u7981\u6B62\u8D8A\u6743\u8BBF\u95EE\u9884\u89C8\u76EE\u5F55\u4E4B\u5916\u7684\u8DEF\u5F84");
      return;
    }
    if (tail.malformed) {
      sendStatus(httpRes, 400, "\u975E\u6CD5\u7684\u9884\u89C8\u8D44\u6E90\u8DEF\u5F84\u7F16\u7801");
      return;
    }
    const requestedId = url.searchParams.get("versionId")?.trim() || tail.pathVersionId || "";
    const targetId = requestedId || state.approvedVersionId || state.currentVersionId || state.versions.at(-1)?.versionId || "";
    const version = targetId ? state.versions.find((v) => v.versionId === targetId) : void 0;
    if (!version) {
      sendStatus(httpRes, 404, targetId ? `\u672A\u627E\u5230\u9884\u89C8\u7248\u672C\uFF1A${targetId}` : "\u5F53\u524D\u5C1A\u672A\u6CE8\u518C\u4EFB\u4F55\u9884\u89C8\u7248\u672C");
      return;
    }
    const rawPath = version.filePath.trim();
    if (!rawPath || /^https?:\/\//i.test(rawPath)) {
      sendStatus(httpRes, 400, "\u5916\u90E8 URL \u9884\u89C8\u4E0D\u901A\u8FC7\u672C\u5730 /preview \u8DEF\u7531\u63D0\u4F9B");
      return;
    }
    const entryResolved = isAbsolute4(rawPath) ? resolve8(rawPath) : resolve8(workspaceDir, rawPath);
    if (!isContained(workspaceDir, entryResolved)) {
      sendStatus(httpRes, 403, "\u9884\u89C8\u6587\u4EF6\u8DEF\u5F84\u8D8A\u51FA\u5DE5\u4F5C\u533A\u8FB9\u754C");
      return;
    }
    if (!existsSync13(entryResolved)) {
      sendStatus(httpRes, 404, `\u78C1\u76D8\u4E0A\u672A\u627E\u5230\u9884\u89C8\u5165\u53E3\uFF1A${rawPath}`);
      return;
    }
    const queryAsset = url.searchParams.get("asset")?.trim() || url.searchParams.get("file")?.trim() || "";
    const relAsset = queryAsset || tail.pathAsset || "";
    let resolved = entryResolved;
    if (relAsset) {
      if (isAbsolute4(relAsset) || hasUnsafeSegment(relAsset)) {
        sendStatus(httpRes, 403, "\u9759\u6001\u8D44\u6E90\u8DEF\u5F84\u8D8A\u51FA\u9884\u89C8\u76EE\u5F55\u8FB9\u754C");
        return;
      }
      const entryDir = statSync5(entryResolved).isDirectory() ? entryResolved : dirname6(entryResolved);
      resolved = resolve8(entryDir, relAsset);
      if (!isContained(entryDir, resolved) || !isContained(workspaceDir, resolved)) {
        sendStatus(httpRes, 403, "\u9759\u6001\u8D44\u6E90\u8DEF\u5F84\u8D8A\u51FA\u9884\u89C8\u76EE\u5F55\u8FB9\u754C");
        return;
      }
    }
    if (!existsSync13(resolved) || !statSync5(resolved).isFile()) {
      sendStatus(httpRes, 404, `\u78C1\u76D8\u4E0A\u672A\u627E\u5230\u9884\u89C8\u6587\u4EF6\uFF1A${relAsset || rawPath}`);
      return;
    }
    const realWs = realpathSync(workspaceDir);
    const realEntry = realpathSync(entryResolved);
    const realTarget = realpathSync(resolved);
    const realEntryDir = statSync5(realEntry).isDirectory() ? realEntry : dirname6(realEntry);
    if (!isContained(realWs, realEntry) || !isContained(realWs, realTarget) || relAsset && !isContained(realEntryDir, realTarget)) {
      sendStatus(httpRes, 403, "\u9884\u89C8\u8D44\u6E90\u901A\u8FC7\u94FE\u63A5\u8D8A\u51FA\u5DE5\u4F5C\u533A\u6216\u9884\u89C8\u76EE\u5F55\u8FB9\u754C");
      return;
    }
    if (isSensitivePath(realWs, realTarget)) {
      sendStatus(httpRes, 403, "\u7981\u6B62\u901A\u8FC7\u9884\u89C8\u8DEF\u7531\u8BFB\u53D6\u5DE5\u4F5C\u533A\u654F\u611F\u6587\u4EF6");
      return;
    }
    sendPreviewBytes(httpReq, httpRes, resolved, method === "HEAD");
  };
}

// parts/blueprint-board/ticket-questions.ts
import { mkdirSync as mkdirSync9, renameSync as renameSync4, rmSync as rmSync3, writeFileSync as writeFileSync6 } from "node:fs";
import { join as join13 } from "node:path";
function asRecord(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}
function str2(v) {
  return typeof v === "string" ? v.trim() : "";
}
function syncQuestionsFile(workspaceDir, timeline) {
  if (!workspaceDir) return;
  try {
    const wbDir = resolveWorkbenchDir(workspaceDir);
    mkdirSync9(wbDir, { recursive: true });
    const target = join13(wbDir, "questions.json");
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync6(tmp, `${JSON.stringify(projectPendingQuestions(timeline), null, 2)}
`, "utf8");
    try {
      renameSync4(tmp, target);
    } catch (err) {
      rmSync3(tmp, { force: true });
      throw err;
    }
  } catch {
  }
}
function projectPendingQuestions(timeline) {
  const events = timeline.readAll();
  const closedIds = /* @__PURE__ */ new Set();
  for (const ev of events) {
    if (ev.kind !== "decision") continue;
    if (ev.supersedes) closedIds.add(ev.supersedes);
    const data = asRecord(ev.data);
    if (typeof data.questionId === "string" && data.questionId.trim()) closedIds.add(data.questionId.trim());
  }
  const open = [];
  for (const ev of events) {
    if (ev.kind !== "question") continue;
    const data = asRecord(ev.data);
    const qid = typeof data.questionId === "string" && data.questionId.trim() ? data.questionId.trim() : ev.id;
    if (closedIds.has(ev.id) || closedIds.has(qid)) continue;
    const options = Array.isArray(data.options) ? data.options.filter((o) => typeof o === "string" && o.trim().length > 0) : [];
    const askedBy = str2(data.askedBy) || ev.actor;
    open.push({
      questionId: qid,
      eventId: ev.id,
      topic: ev.topic,
      question: typeof data.question === "string" && data.question.trim() ? data.question : ev.summary,
      options,
      ...typeof data.ticketId === "string" && data.ticketId.trim() ? { ticketId: data.ticketId.trim() } : {},
      createdAt: ev.recordedAt,
      actor: ev.actor,
      askedBy
    });
  }
  return open;
}
function deferQuestion(timeline, emit, input) {
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!question) throw new Error("wb_ticket(defer) \u9700\u8981\u975E\u7A7A\u7684 question \u95EE\u9898\u6587\u672C");
  const topic = typeof input.topic === "string" && input.topic.trim() ? input.topic.trim() : "arbitration";
  const ticketId = typeof input.ticketId === "string" && input.ticketId.trim() ? input.ticketId.trim() : void 0;
  const options = Array.isArray(input.options) ? input.options.filter((o) => typeof o === "string" && o.trim().length > 0).map((o) => o.trim()) : [];
  const questionId = `Q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const actor = input.actor?.trim() || "coordinator";
  const data = { questionId, topic, question, options, askedBy: actor, ...ticketId ? { ticketId } : {}, resolved: false };
  const event = timeline.append({ kind: "question", topic, actor, summary: question, data });
  syncQuestionsFile(input.workspaceDir, timeline);
  emit("question.opened", {
    event: "question.opened",
    questionId,
    eventId: event.id,
    topic,
    question,
    options,
    askedBy: actor,
    ...ticketId ? { ticketId } : {},
    at: event.recordedAt,
    actor
  });
  return {
    questionId,
    eventId: event.id,
    topic,
    question,
    options,
    ...ticketId ? { ticketId } : {},
    createdAt: event.recordedAt,
    actor,
    askedBy: actor,
    event
  };
}
function resolveQuestion(timeline, emit, input) {
  const questionId = typeof input.questionId === "string" ? input.questionId.trim() : "";
  const answer = typeof input.answer === "string" ? input.answer.trim() : "";
  if (!questionId) throw new Error("wb_ticket(resolve_question) \u9700\u8981\u975E\u7A7A\u7684 questionId");
  if (!answer) throw new Error("wb_ticket(resolve_question) \u9700\u8981\u975E\u7A7A\u7684 answer \u88C1\u51B3\u5185\u5BB9");
  const open = projectPendingQuestions(timeline);
  const target = open.find((q) => q.questionId === questionId || q.eventId === questionId);
  if (!target) throw new Error(`\u672A\u627E\u5230\u5F85\u88C1\u51B3\u95EE\u9898\uFF1A${questionId}`);
  const actor = input.actor?.trim() || "human";
  const event = timeline.append({
    kind: "decision",
    topic: target.topic,
    actor,
    summary: `\u4EBA\u7C7B\u88C1\u51B3 [${target.questionId}]\uFF1A${answer}`,
    supersedes: target.eventId,
    data: { questionId: target.questionId, answer, resolved: true, ...target.ticketId ? { ticketId: target.ticketId } : {} }
  });
  syncQuestionsFile(input.workspaceDir, timeline);
  emit("question.resolved", {
    event: "question.resolved",
    questionId: target.questionId,
    topic: target.topic,
    question: target.question,
    answer,
    ...target.ticketId ? { ticketId: target.ticketId } : {},
    at: event.recordedAt,
    actor
  });
  return { resolved: true, questionId: target.questionId, answer, ...target.ticketId ? { ticketId: target.ticketId } : {}, event };
}
function handleSyncQuestionEvent(timeline, emit, payload, workspaceDir) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const rec = payload;
  const data = asRecord(rec.data);
  const needDecision = rec.needDecision === true || data.needDecision === true;
  if (!needDecision) return null;
  if (data.isReply === true || data.autoCaptured === true) return null;
  if (str2(data.questionId) || str2(rec.questionId)) return null;
  const question = str2(rec.message) || str2(rec.summary) || str2(data.question);
  if (!question) return null;
  const topic = str2(rec.topic) || str2(data.topic) || "arbitration";
  const ticketId = str2(rec.ticketId) || str2(data.ticketId) || void 0;
  const options = Array.isArray(rec.options) ? rec.options : data.options;
  const actor = str2(rec.actor) || str2(rec.fromRole) || "agent";
  return deferQuestion(timeline, emit, { topic, question, options, ticketId, actor, workspaceDir });
}

// parts/blueprint-board/ticket-route.ts
import { existsSync as existsSync14, readFileSync as readFileSync12, statSync as statSync6 } from "node:fs";
import { join as join15 } from "node:path";

// parts/blueprint-board/ticket-packet.ts
import { readFileSync as readFileSync11, renameSync as renameSync5, writeFileSync as writeFileSync7 } from "node:fs";
import { join as join14 } from "node:path";
var TICKET_COLUMNS = ["backlog", "in-progress", "in-review", "done"];
var SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function assertTicketId(ticketId) {
  if (typeof ticketId !== "string" || !SAFE_ID.test(ticketId)) throw new Error(`\u975E\u6CD5\u7684\u5DE5\u5355\u4E3B\u952E ticketId\uFF1A${String(ticketId)}`);
  return ticketId;
}
function validateDependsOn(selfId, deps) {
  if (deps === void 0 || deps === null) return void 0;
  if (!Array.isArray(deps)) throw new Error("dependsOn \u5FC5\u987B\u662F\u5DE5\u5355 ID \u5B57\u7B26\u4E32\u6570\u7EC4");
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of deps) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id || !SAFE_ID.test(id)) throw new Error(`dependsOn \u5305\u542B\u975E\u6CD5\u5DE5\u5355 ID\uFF1A${String(item)}`);
    if (selfId && id === selfId) throw new Error(`\u5DE5\u5355 ${selfId} \u4E0D\u80FD\u4F9D\u8D56\u81EA\u8EAB`);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.length > 0 ? out : void 0;
}
function sanitizePrefix(prefix) {
  const clean2 = typeof prefix === "string" ? prefix.replace(/[\[\]\r\n]/g, "").trim() : "";
  return clean2 ? clean2.slice(0, 24) : "\u7528\u6237\u8FFD\u52A0";
}
function writeMetaAtomic(metaPath, meta) {
  const clean2 = { ...meta };
  delete clean2.status;
  const temp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync7(temp, `${JSON.stringify(clean2, null, 2)}
`, "utf8");
  renameSync5(temp, metaPath);
}
function readTicketMeta2(dir, ticketId, ticketPath) {
  const fallback = { ticketId, nodeId: "", title: ticketId, roleId: "", actor: "", createdAt: "", ticketPath };
  try {
    return { ...fallback, ...JSON.parse(readFileSync11(join14(dir, "meta.json"), "utf8")) };
  } catch {
    return fallback;
  }
}
function compileWorkerPacket(input) {
  const roleId = typeof input?.roleId === "string" ? input.roleId.trim() : "";
  if (!roleId) throw new Error("compileWorkerPacket \u9700\u8981\u975E\u7A7A\u7684 roleId");
  const node = validateNode(input.node);
  const heading = typeof input.title === "string" && input.title.trim() ? input.title.trim() : node.title;
  const taskText = typeof input.task === "string" && input.task.trim() ? input.task.trim() : "";
  const note = typeof input.extraNote === "string" && input.extraNote.trim() ? input.extraNote : "\uFF08\u65E0\u989D\u5916\u524D\u63D0\uFF09";
  const ref = input.previewRef;
  const preview = !ref ? "- \u72B6\u6001\uFF1A\u672A\u5B9A\u7A3F\uFF08\u6682\u65E0\u539F\u578B\u76F4\u94FE\uFF09" : typeof ref === "string" ? `- \u76F4\u94FE\uFF1A${ref}` : [`- \u7248\u672C\uFF1A${ref.versionId}`, `- \u76F4\u94FE\uFF1A${ref.filePath}`, ...ref.label ? [`- \u6807\u7B7E\uFF1A${ref.label}`] : [], `- \u72B6\u6001\uFF1A${ref.approved ? "\u5DF2\u5B9A\u7A3F" : "\u5F53\u524D\u7248\u672C\uFF08\u672A\u5B9A\u7A3F\uFF09"}`].join("\n");
  const section = (title, body) => `## ${title}

${body}`;
  const principles = Array.isArray(input.principles) ? input.principles.filter((p) => typeof p === "string" && p.trim()) : [];
  const notesText = Array.isArray(node.notes) && node.notes.length > 0 ? node.notes.map((n) => `- [${n.author || "human"}] ${n.text}`).join("\n") : "";
  const blocks = [
    `# \u6267\u884C\u5DE5\u5355 \xB7 ${heading}`,
    `- \u8282\u70B9\uFF1A\`${node.id}\`${heading !== node.title ? `\uFF08\u6240\u5C5E\u84DD\u56FE\uFF1A${node.title}\uFF09` : ""}`,
    `- \u89D2\u8272\uFF1A\`${roleId}\``
  ];
  if (principles.length > 0) blocks.push(section("\u5168\u5C40\u8BBE\u8BA1\u7EA2\u7EBF", principles.map((p) => `- ${p}`).join("\n")));
  if (node.summary?.trim()) blocks.push(section("\u6240\u5C5E\u84DD\u56FE\u7AE0\u8282", node.summary.trim()));
  if (node.form?.trim()) blocks.push(section("\u5F62\u72B6 \xB7 Form", node.form));
  if (node.scenario?.trim()) blocks.push(section("\u56FE\u666F \xB7 Scenario", node.scenario));
  if (node.capability?.trim()) blocks.push(section("\u529F\u80FD \xB7 Capability", node.capability));
  if (notesText) blocks.push(section("\u84DD\u56FE\u6279\u6CE8\u4E0E\u539F\u8BDD", notesText));
  if (taskText) blocks.push(section("\u672C\u5355\u65BD\u5DE5\u4EFB\u52A1", taskText));
  blocks.push(section("\u539F\u578B\u76F4\u94FE", preview), section("\u524D\u63D0", note), "");
  return blocks.join("\n\n");
}

// parts/blueprint-board/ticket-route.ts
var MAX_DOC_CHARS = 65536;
function readClipped(filePath) {
  if (!existsSync14(filePath)) return null;
  try {
    const raw2 = readFileSync12(filePath, "utf8");
    return raw2.length <= MAX_DOC_CHARS ? raw2 : `${raw2.slice(0, MAX_DOC_CHARS)}

\u2026\uFF08\u5DF2\u622A\u65AD\uFF0C\u5B8C\u6574\u5185\u5BB9\u89C1\u78C1\u76D8\u6587\u4EF6\uFF09`;
  } catch {
    return null;
  }
}
function sendJson(res, status, body) {
  const httpRes = res;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}
function findTicket(ticketsRoot, ticketId) {
  for (const column of TICKET_COLUMNS) {
    const dir = join15(ticketsRoot, column, ticketId);
    if (existsSync14(dir) && statSync6(dir).isDirectory()) return { column, dir };
  }
  return void 0;
}
function createTicketDetailHandler(opts) {
  return ({ res, url }) => {
    const ticketId = (url.searchParams.get("ticketId") ?? "").trim();
    if (!ticketId || !SAFE_ID.test(ticketId)) {
      sendJson(res, 400, { error: `\u975E\u6CD5\u7684\u5DE5\u5355\u4E3B\u952E ticketId\uFF1A${ticketId || "(empty)"}` });
      return;
    }
    const found = findTicket(opts.ticketsRoot, ticketId);
    if (!found) {
      sendJson(res, 404, { error: `\u672A\u77E5\u5DE5\u5355\uFF1A${ticketId}` });
      return;
    }
    const meta = readTicketMeta2(found.dir, ticketId, `.workbench/tickets/${found.column}/${ticketId}/ticket.md`);
    const timeline = opts.timeline.readAll().filter((ev) => {
      if (ev.topic === ticketId) return true;
      const data = ev.data && typeof ev.data === "object" ? ev.data : void 0;
      return data?.ticketId === ticketId;
    }).slice(-50);
    const rawFeed = meta.workerSessionId ? opts.getSessionFeed?.(meta.workerSessionId) ?? [] : [];
    const liveFeed = rawFeed.filter((entry) => !entry.ticketId || entry.ticketId === ticketId);
    sendJson(res, 200, {
      ticketId,
      column: found.column,
      meta,
      ticketMd: readClipped(join15(found.dir, "ticket.md")),
      usageGuideMd: readClipped(join15(found.dir, "usage-guide.md")),
      reviewMd: readClipped(join15(found.dir, "review.md")),
      timeline,
      liveFeed
    });
  };
}

// parts/blueprint-board/tickets.ts
import { existsSync as existsSync16, mkdirSync as mkdirSync11, readdirSync as readdirSync7, renameSync as renameSync6, statSync as statSync8 } from "node:fs";
import { basename as basename3, dirname as dirname7, join as join17, relative as relative4, resolve as resolve9 } from "node:path";

// parts/blueprint-board/ticket-actions.ts
import { appendFileSync as appendFileSync5, existsSync as existsSync15, mkdirSync as mkdirSync10, readFileSync as readFileSync13, readdirSync as readdirSync6, statSync as statSync7, writeFileSync as writeFileSync8 } from "node:fs";
import { join as join16 } from "node:path";
function resolveSkipQa(roleId, explicitSkip, tier, isRoleSkipQa) {
  if (typeof explicitSkip === "boolean") return explicitSkip;
  return Boolean(tier === "errand_no_qa" || roleId && isRoleSkipQa?.(roleId));
}
function dispatchTicket(h, input) {
  const nodeId = typeof input?.nodeId === "string" ? input.nodeId.trim() : "";
  const roleId = typeof input?.roleId === "string" && input.roleId.trim() ? input.roleId.trim() : "worker.dev";
  if (!nodeId) throw new Error("dispatch \u9700\u8981\u975E\u7A7A\u7684 nodeId");
  const bp = h.blueprint.load();
  const node = bp.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) throw new Error(`\u672A\u77E5\u7684\u84DD\u56FE\u8282\u70B9\uFF1A${nodeId}`);
  const ticketId = h.nextId();
  const actor = input.actor?.trim() || "coordinator";
  const reuseFrom = typeof input.reuseFrom === "string" && input.reuseFrom.trim() ? input.reuseFrom.trim() : void 0;
  const dependsOn = validateDependsOn(ticketId, input.dependsOn);
  const held = input.hold === true ? true : void 0;
  const urgent = input.urgent === true ? true : void 0;
  const tier = input.tier === "errand_no_qa" ? "errand_no_qa" : void 0;
  const skipQa = resolveSkipQa(roleId, input.skipQa, tier, h.isRoleSkipQa) ? true : void 0;
  const dir = join16(h.ticketsRoot, "backlog", ticketId);
  const ticketPath = h.rel(join16(dir, "ticket.md"));
  const sliceTitle = typeof input?.title === "string" && input.title.trim() ? input.title.trim() : void 0;
  const task = typeof input?.task === "string" && input.task.trim() ? input.task.trim() : void 0;
  const displayTitle = sliceTitle ?? node.title;
  const packet = compileWorkerPacket({
    node,
    roleId,
    title: sliceTitle,
    task,
    principles: bp.principles,
    previewRef: input.previewRef ?? h.previewRef(node.previewVersionId ?? bp.previewVersionId),
    extraNote: input.extraNote
  });
  const meta = {
    ticketId,
    nodeId,
    title: displayTitle,
    roleId,
    actor,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    ticketPath,
    ...skipQa ? { skipQa } : {},
    ...tier ? { tier } : {},
    ...reuseFrom ? { reuseFrom } : {},
    ...held ? { held } : {},
    ...urgent ? { urgent } : {},
    ...dependsOn ? { dependsOn } : {}
  };
  mkdirSync10(dir, { recursive: true });
  writeFileSync8(join16(dir, "ticket.md"), packet, "utf8");
  writeMetaAtomic(join16(dir, "meta.json"), meta);
  const logMsg = sliceTitle && sliceTitle !== node.title ? `\u6D3E\u53D1\u84DD\u56FE\u8282\u70B9\u300C${node.title}\u300D\u5207\u7247\u300C${sliceTitle}\u300D\u81F3 ${roleId}` : `\u6D3E\u53D1\u84DD\u56FE\u8282\u70B9\u300C${node.title}\u300D\u81F3 ${roleId}`;
  h.log("dispatch", ticketId, actor, logMsg, roleId, {
    nodeId,
    roleId,
    ...skipQa ? { skipQa } : {},
    ...tier ? { tier } : {},
    ...reuseFrom ? { reuseFrom } : {},
    ...held ? { held } : {},
    ...dependsOn ? { dependsOn } : {}
  });
  const payload = { ...meta, dir };
  h.emit("ticket.dispatched", payload);
  return payload;
}
function quickTicket(h, input) {
  const title = typeof input?.title === "string" ? input.title.trim() : "";
  const goal = typeof input?.goal === "string" ? input.goal.trim() : "";
  const roleId = typeof input?.roleId === "string" && input.roleId.trim() ? input.roleId.trim() : "worker.dev";
  if (!title) throw new Error("quick \u5DE5\u5355\u9700\u8981\u975E\u7A7A\u7684 title");
  if (!goal) throw new Error("quick \u5DE5\u5355\u9700\u8981\u975E\u7A7A\u7684 goal");
  const ticketId = h.nextId();
  const actor = input.actor?.trim() || "coordinator";
  const reuseFrom = typeof input.reuseFrom === "string" && input.reuseFrom.trim() ? input.reuseFrom.trim() : void 0;
  const dependsOn = validateDependsOn(ticketId, input.dependsOn);
  const held = input.hold === true ? true : void 0;
  const urgent = input.urgent === true ? true : void 0;
  const tier = input.tier === "errand_no_qa" ? "errand_no_qa" : void 0;
  const skipQa = resolveSkipQa(roleId, input.skipQa, tier, h.isRoleSkipQa) ? true : void 0;
  const dir = join16(h.ticketsRoot, "backlog", ticketId);
  const ticketPath = h.rel(join16(dir, "ticket.md"));
  const verify = typeof input.verifyHint === "string" && input.verifyHint.trim() ? input.verifyHint.trim() : "\u5B8C\u6210\u4FEE\u6539\u540E\u8FD0\u884C\u771F\u5B9E\u6821\u9A8C\u5E76\u8C03 wb_submit \u4EA4\u5377\u3002";
  const note = typeof input.extraNote === "string" && input.extraNote.trim() ? input.extraNote : "";
  const lines = [
    `# \u5FEB\u901F\u5DE5\u5355 \xB7 ${title}`,
    `- \u89D2\u8272\uFF1A\`${roleId}\`${skipQa ? "\uFF08\u514D QA \u76F4\u7ED3\uFF09" : ""}`,
    `- \u6A21\u5F0F\uFF1A\`quick\`\uFF08\u4E00\u6B65\u8F7B\u91CF\u76F4\u6D3E\uFF09`,
    `## \u76EE\u6807

${goal}`,
    `## \u9A8C\u6536\u63D0\u793A

${verify}`,
    ...note ? [`## \u8865\u5145\u8BF4\u660E

${note}`] : [],
    ""
  ];
  const meta = {
    ticketId,
    nodeId: "",
    title,
    roleId,
    actor,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    ticketPath,
    quick: true,
    ...skipQa ? { skipQa } : {},
    ...tier ? { tier } : {},
    ...reuseFrom ? { reuseFrom } : {},
    ...held ? { held } : {},
    ...urgent ? { urgent } : {},
    ...dependsOn ? { dependsOn } : {}
  };
  mkdirSync10(dir, { recursive: true });
  writeFileSync8(join16(dir, "ticket.md"), lines.join("\n\n"), "utf8");
  writeMetaAtomic(join16(dir, "meta.json"), meta);
  h.log("quick", ticketId, actor, `\u8F7B\u91CF\u76F4\u6D3E\u300C${title}\u300D\u81F3 ${roleId}`, roleId, {
    quick: true,
    roleId,
    ...skipQa ? { skipQa } : {},
    ...tier ? { tier } : {},
    ...reuseFrom ? { reuseFrom } : {},
    ...held ? { held } : {},
    ...dependsOn ? { dependsOn } : {}
  });
  const payload = { ...meta, dir };
  h.emit("ticket.dispatched", payload);
  return payload;
}
function releaseTickets(h, ticketId, actor = "coordinator") {
  const backlogDir = join16(h.ticketsRoot, "backlog");
  const targets = ticketId ? [assertTicketId(ticketId)] : existsSync15(backlogDir) ? readdirSync6(backlogDir).filter((n) => SAFE_ID.test(n) && statSync7(join16(backlogDir, n)).isDirectory()).sort() : [];
  const released = [];
  for (const id of targets) {
    const dir = join16(backlogDir, id);
    if (!existsSync15(dir)) {
      if (ticketId) throw new Error(`\u5DE5\u5355 ${id} \u4E0D\u5728\u5F85\u6D3E\u5217\u4E2D`);
      continue;
    }
    const meta = h.readMeta(dir, id);
    if (!meta.held && !ticketId) continue;
    if (meta.held) {
      delete meta.held;
      writeMetaAtomic(join16(dir, "meta.json"), meta);
    }
    released.push(id);
    h.log("release", id, actor, `\u5F00\u95F8\u653E\u884C\u5DE5\u5355 ${id}`, meta.roleId);
  }
  if (released.length > 0) h.emit("ticket.released", { ticketIds: released, actor });
  return { released };
}
function startTicket(h, ticketId, actor = "worker") {
  const id = assertTicketId(ticketId), found = h.mustFind(id);
  if (found.column === "in-progress") {
    const meta2 = h.readMeta(found.dir, id);
    if (!meta2.workerSessionId && !meta2.slotId) {
      h.emit("ticket.started", {
        ticketId: id,
        roleId: meta2.roleId,
        ...meta2.reuseFrom ? { reuseFrom: meta2.reuseFrom } : {},
        ...meta2.urgent ? { urgent: true } : {},
        ...meta2.skipQa ? { skipQa: true } : {},
        ...meta2.tier ? { tier: meta2.tier } : {},
        actor,
        dir: found.dir
      });
    }
    return { ...meta2, column: "in-progress", dir: found.dir };
  }
  if (found.column !== "backlog") throw new Error(`\u5DE5\u5355 ${id} \u5F53\u524D\u4F4D\u4E8E ${found.column}\uFF0C\u65E0\u6CD5\u5F00\u59CB\u65BD\u5DE5`);
  const preMeta = h.readMeta(found.dir, id);
  const deps = Array.isArray(preMeta.dependsOn) ? preMeta.dependsOn : [];
  if (deps.length > 0) {
    const unmet = deps.filter((d) => {
      const doneDir = join16(h.ticketsRoot, "done", d);
      return !existsSync15(doneDir) || !statSync7(doneDir).isDirectory();
    });
    if (unmet.length > 0) {
      throw new Error(`\u5DE5\u5355 ${id} \u524D\u7F6E\u4F9D\u8D56\u5C1A\u672A\u5B8C\u6210\uFF08${unmet.join(", ")}\uFF09\uFF0C\u65E0\u6CD5\u5F00\u59CB\u65BD\u5DE5`);
    }
  }
  if (preMeta.held) {
    delete preMeta.held;
    writeMetaAtomic(join16(found.dir, "meta.json"), preMeta);
  }
  const dir = h.move(id, found.dir, "in-progress"), meta = h.readMeta(dir, id);
  h.log("start", id, actor, `\u5F00\u59CB\u65BD\u5DE5 ${id}`, meta.roleId);
  h.emit("ticket.started", {
    ticketId: id,
    roleId: meta.roleId,
    ...meta.reuseFrom ? { reuseFrom: meta.reuseFrom } : {},
    ...meta.urgent ? { urgent: true } : {},
    ...meta.skipQa ? { skipQa: true } : {},
    ...meta.tier ? { tier: meta.tier } : {},
    actor,
    dir
  });
  return { ...meta, column: "in-progress", dir };
}
function submitTicket(h, ticketId, usageGuide, actor = "worker") {
  const id = assertTicketId(ticketId);
  if (typeof usageGuide !== "string" || !usageGuide.trim()) throw new Error("wb_submit \u9700\u8981\u975E\u7A7A\u7684 usageGuide");
  const found = h.mustFind(id);
  if (found.column === "done") throw new Error(`\u5DE5\u5355 ${id} \u5DF2\u5B8C\u6210\uFF0C\u65E0\u6CD5\u91CD\u590D\u4EA4\u5377`);
  const beforeMeta = h.readMeta(found.dir, id);
  const fastSettle = Boolean(
    beforeMeta.skipQa === true || beforeMeta.tier === "errand_no_qa" || beforeMeta.roleId && h.isRoleSkipQa?.(beforeMeta.roleId)
  );
  writeFileSync8(join16(found.dir, "usage-guide.md"), usageGuide, "utf8");
  if (fastSettle) {
    const dir2 = h.move(id, found.dir, "done"), meta2 = h.readMeta(dir2, id);
    const usageGuidePath = h.rel(join16(dir2, "usage-guide.md"));
    const conclusion = usageGuide.slice(0, 1500);
    h.log("complete", id, actor, `\u5916\u52E4\u514D\u5BA1\u7ED3\u5355 ${id}\uFF1A${usageGuide.trim().slice(0, 120)}`, meta2.roleId, {
      ticketId: id,
      roleId: meta2.roleId,
      skipQa: true,
      conclusion
    });
    const completed = { ...meta2, column: "done", dir: dir2, usageGuidePath, skipQa: true, conclusion };
    h.emit("ticket.completed", { ...completed });
    return completed;
  }
  const dir = found.column === "in-review" ? found.dir : h.move(id, found.dir, "in-review"), meta = h.readMeta(dir, id);
  h.log("submit", id, actor, `\u63D0\u4EA4\u5DE5\u5355 ${id} \u8FDB\u5165\u9ED1\u76D2\u5F85\u9A8C`, meta.roleId);
  const submitted = { ...meta, column: "in-review", dir, usageGuidePath: h.rel(join16(dir, "usage-guide.md")) };
  h.emit("ticket.submitted", { ...submitted });
  return submitted;
}
function reworkTicket(h, ticketId, reason, actor = "coordinator") {
  const id = assertTicketId(ticketId);
  if (typeof reason !== "string" || !reason.trim()) throw new Error("rework \u9700\u8981\u975E\u7A7A\u7684\u8FD4\u5DE5\u539F\u56E0 reason");
  const found = h.mustFind(id);
  const dir = found.column === "in-progress" ? found.dir : h.move(id, found.dir, "in-progress");
  const file = join16(dir, "ticket.md");
  const existing = existsSync15(file) ? readFileSync13(file, "utf8") : "";
  const marker = "## \u8FD4\u5DE5\u8BB0\u5F55";
  const lead = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  const entry = `- [${(/* @__PURE__ */ new Date()).toISOString()}] ${reason}
`;
  appendFileSync5(file, existing.includes(marker) ? `${lead}${entry}` : `${lead}
${marker}

${entry}`, "utf8");
  const meta = h.readMeta(dir, id);
  meta.reworkCount = (meta.reworkCount ?? 0) + 1;
  writeMetaAtomic(join16(dir, "meta.json"), meta);
  h.log("rework", id, actor, `\u9000\u56DE\u8FD4\u5DE5 ${id}\uFF08\u7B2C ${meta.reworkCount} \u6B21\uFF09\uFF1A${reason.trim()}`, meta.roleId);
  const reworked = { ...meta, column: "in-progress", dir, reason: reason.trim() };
  h.emit("ticket.reworked", { ...reworked });
  return reworked;
}
async function interveneTicket(h, ticketId, text3, prefix) {
  const id = assertTicketId(ticketId);
  if (typeof text3 !== "string" || !text3.trim()) throw new Error("intervene \u9700\u8981\u975E\u7A7A\u7684\u5E72\u9884\u5185\u5BB9 text");
  const found = h.mustFind(id);
  const at = (/* @__PURE__ */ new Date()).toISOString();
  const tag = sanitizePrefix(prefix);
  const line = `[${tag} | ${at}] ${text3}`;
  const file = join16(found.dir, "ticket.md");
  const existing = existsSync15(file) ? readFileSync13(file, "utf8") : "";
  appendFileSync5(file, `${existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""}${line}
`, "utf8");
  const meta = h.readMeta(found.dir, id);
  h.log("intervene", id, "human", line, meta.roleId, { prefix: tag, text: text3 });
  const pending = [];
  h.emit("ticket.intervene", {
    event: "ticket.intervene",
    ticketId: id,
    nodeId: meta.nodeId,
    roleId: meta.roleId,
    prefix: tag,
    text: text3,
    at,
    line,
    ticketPath: meta.ticketPath,
    ack: (receipt) => {
      pending.push(Promise.resolve(receipt));
    }
  });
  if (pending.length === 0) {
    return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: false, reason: "\u5DF2\u5199\u5165\u5DE5\u5355\u6587\u4EF6\uFF0C\u5F53\u524D\u65E0\u8FD0\u884C\u4E2D\u6267\u884C\u4EE3\u7406\u53EF\u5B9E\u65F6\u63A8\u9001" };
  }
  const settled = await Promise.all(
    pending.map((p) => p.catch((err) => ({ delivered: false, reason: err instanceof Error ? err.message : String(err) })))
  );
  const delivered = settled.find((item) => item.delivered);
  if (delivered) return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: true, ...delivered.sessionId ? { sessionId: delivered.sessionId } : {} };
  const first = settled[0];
  const reason = first?.reason === "no-active-worker" || !first?.reason ? "\u5DF2\u5199\u5165\u5DE5\u5355\u6587\u4EF6\uFF0C\u5F53\u524D\u65E0\u8FD0\u884C\u4E2D\u6267\u884C\u4EE3\u7406\u53EF\u5B9E\u65F6\u63A8\u9001" : `\u5DF2\u5199\u5165\u5DE5\u5355\u6587\u4EF6\uFF0C\u5B9E\u65F6\u63A8\u9001\u672A\u9001\u8FBE\uFF08${first.reason}\uFF09`;
  return { ticketId: id, at, line, ticketPath: meta.ticketPath, delivered: false, ...first?.sessionId ? { sessionId: first.sessionId } : {}, reason };
}
function buildBoardSnapshot(h) {
  const doneIds = new Set(
    existsSync15(join16(h.ticketsRoot, "done")) ? readdirSync6(join16(h.ticketsRoot, "done")).filter((n) => SAFE_ID.test(n) && statSync7(join16(h.ticketsRoot, "done", n)).isDirectory()) : []
  );
  const scan = (column) => {
    const dir = join16(h.ticketsRoot, column);
    if (!existsSync15(dir)) return [];
    return readdirSync6(dir).filter((name) => SAFE_ID.test(name) && statSync7(join16(dir, name)).isDirectory()).sort().map((name) => {
      const itemDir = join16(dir, name);
      const meta = h.readMeta(itemDir, name);
      const deps = Array.isArray(meta.dependsOn) ? meta.dependsOn : void 0;
      const unmet = deps && column !== "done" ? deps.filter((d) => !doneIds.has(d)) : void 0;
      return {
        ticketId: name,
        nodeId: meta.nodeId,
        title: meta.title,
        roleId: meta.roleId,
        createdAt: meta.createdAt,
        ticketPath: h.rel(join16(itemDir, "ticket.md")),
        ...meta.held ? { held: true } : {},
        ...meta.urgent ? { urgent: true } : {},
        ...meta.skipQa ? { skipQa: true } : {},
        ...meta.tier ? { tier: meta.tier } : {},
        ...deps?.length ? { dependsOn: deps } : {},
        ...unmet?.length ? { unmetDeps: unmet } : {},
        ...meta.workerSessionId ? { workerSessionId: meta.workerSessionId } : {},
        ...meta.slotId ? { slotId: meta.slotId } : {},
        ...meta.reworkCount ? { reworkCount: meta.reworkCount } : {},
        ...existsSync15(join16(itemDir, "review.md")) ? { hasReview: true } : {}
      };
    });
  };
  const columns = { backlog: scan("backlog"), inProgress: scan("in-progress"), inReview: scan("in-review"), done: scan("done") };
  const nodeProgress = {};
  for (const key of ["backlog", "inProgress", "inReview", "done"]) {
    for (const card of columns[key]) {
      if (!card.nodeId) continue;
      const p = nodeProgress[card.nodeId] ??= { total: 0, backlog: 0, inProgress: 0, inReview: 0, done: 0, doneRatio: 0 };
      p.total += 1;
      p[key] += 1;
    }
  }
  for (const progress of Object.values(nodeProgress)) progress.doneRatio = progress.total > 0 ? progress.done / progress.total : 0;
  return { columns, nodeProgress };
}

// parts/blueprint-board/tickets.ts
var TicketBoard = class {
  workspaceDir;
  ticketsRoot;
  blueprint;
  timeline;
  emit;
  isRoleSkipQa;
  constructor(options, blueprint, timeline, emit) {
    const opts = typeof options === "string" ? { workspaceDir: options, blueprint, timeline, emit } : options;
    const resolvedTickets = opts.ticketsRoot ? resolve9(opts.ticketsRoot) : void 0;
    const inferredWs = resolvedTickets ? basename3(dirname7(resolvedTickets)) === WORKBENCH_DIR_NAME ? dirname7(dirname7(resolvedTickets)) : dirname7(resolvedTickets) : process.cwd();
    this.workspaceDir = resolve9(opts.workspaceDir ?? opts.root ?? inferredWs);
    this.ticketsRoot = resolvedTickets ?? resolveTicketsRoot(this.workspaceDir);
    this.blueprint = opts.blueprint ?? new BlueprintStore(this.workspaceDir);
    if (!opts.timeline) throw new Error("TicketBoard \u9700\u8981 timeline \u5B9E\u4F8B");
    this.timeline = opts.timeline;
    this.emit = opts.emit ?? (() => {
    });
    this.isRoleSkipQa = opts.isRoleSkipQa;
  }
  rel(path) {
    return relative4(this.workspaceDir, path).replaceAll("\\", "/");
  }
  readMeta(dir, ticketId) {
    return readTicketMeta2(dir, ticketId, this.rel(join17(dir, "ticket.md")));
  }
  locate(ticketId) {
    for (const column of TICKET_COLUMNS) {
      const dir = join17(this.ticketsRoot, column, ticketId);
      if (existsSync16(dir) && statSync8(dir).isDirectory()) return { column, dir };
    }
  }
  mustFind(ticketId) {
    const found = this.locate(assertTicketId(ticketId));
    if (!found) throw new Error(`\u672A\u77E5\u5DE5\u5355\uFF1A${ticketId}`);
    return found;
  }
  move(ticketId, from, to) {
    const target = join17(this.ticketsRoot, to, ticketId);
    if (existsSync16(target)) throw new Error(`\u5DE5\u5355 ${ticketId} \u5DF2\u5B58\u5728\u4E8E ${to} \u5217\u4E2D`);
    mkdirSync11(dirname7(target), { recursive: true });
    renameSync6(from, target);
    const meta = this.readMeta(target, ticketId);
    meta.ticketPath = this.rel(join17(target, "ticket.md"));
    writeMetaAtomic(join17(target, "meta.json"), meta);
    return target;
  }
  nextId() {
    let max = 0;
    for (const column of TICKET_COLUMNS) {
      const dir = join17(this.ticketsRoot, column);
      if (!existsSync16(dir)) continue;
      for (const name of readdirSync7(dir)) if (/^T-(\d+)$/.test(name)) max = Math.max(max, Number(name.slice(2)));
    }
    return `T-${String(max + 1).padStart(4, "0")}`;
  }
  previewRef(preferredVersionId) {
    const state = this.blueprint.loadPreview();
    const preferred = typeof preferredVersionId === "string" ? preferredVersionId.trim() : "";
    const fallbackId = state.approvedVersionId ?? state.currentVersionId;
    const version = (preferred ? state.versions.find((v) => v.versionId === preferred) : void 0) ?? (fallbackId ? state.versions.find((v) => v.versionId === fallbackId) : void 0);
    return version ? { versionId: version.versionId, filePath: version.filePath, label: version.label, approved: version.versionId === state.approvedVersionId } : void 0;
  }
  log(action, ticketId, actor, summary, to, data = {}) {
    this.timeline.append({ kind: "ticket", topic: ticketId, actor, ...to ? { to } : {}, summary, data: { action, ticketId, ...data } });
  }
  helpers() {
    return {
      workspaceDir: this.workspaceDir,
      ticketsRoot: this.ticketsRoot,
      blueprint: this.blueprint,
      timeline: this.timeline,
      emit: this.emit,
      rel: (p) => this.rel(p),
      readMeta: (d, id) => this.readMeta(d, id),
      mustFind: (id) => this.mustFind(id),
      move: (id, from, to) => this.move(id, from, to),
      nextId: () => this.nextId(),
      previewRef: (v) => this.previewRef(v),
      log: (a, id, ac, s, to, d) => this.log(a, id, ac, s, to, d),
      isRoleSkipQa: this.isRoleSkipQa
    };
  }
  /** Update non-status execution metadata on disk (`meta.json`). */
  updateMeta(ticketId, patch) {
    const id = assertTicketId(ticketId);
    const found = this.mustFind(id);
    const current = this.readMeta(found.dir, id);
    const next = { ...current, ...patch, ticketId: id, ticketPath: this.rel(join17(found.dir, "ticket.md")) };
    writeMetaAtomic(join17(found.dir, "meta.json"), next);
    return next;
  }
  dispatch(input) {
    return dispatchTicket(this.helpers(), input);
  }
  quick(input) {
    return quickTicket(this.helpers(), input);
  }
  release(ticketId, actor = "coordinator") {
    return releaseTickets(this.helpers(), ticketId, actor);
  }
  start(ticketId, actor = "worker") {
    return startTicket(this.helpers(), ticketId, actor);
  }
  submit(ticketId, usageGuide, actor = "worker") {
    return submitTicket(this.helpers(), ticketId, usageGuide, actor);
  }
  rework(ticketId, reason, actor = "coordinator") {
    return reworkTicket(this.helpers(), ticketId, reason, actor);
  }
  intervene(ticketId, text3, prefix) {
    return interveneTicket(this.helpers(), ticketId, text3, prefix);
  }
  getSnapshot() {
    return buildBoardSnapshot(this.helpers());
  }
};

// parts/blueprint-board/index.ts
var blueprintBoardMount = (chassis, env) => {
  const blueprint = new BlueprintStore(env.workspaceDir);
  const board = new TicketBoard({
    workspaceDir: env.workspaceDir,
    blueprint,
    timeline: chassis.timeline,
    emit: (event, payload) => chassis.emit(event, payload),
    isRoleSkipQa: (roleId) => Boolean(chassis.getRoles().find((r) => r.id === roleId)?.skipQa)
  });
  chassis.contributeState?.("tickets", () => board.getSnapshot());
  chassis.contributeState?.("blueprint", () => ({
    ...blueprint.load(),
    scratchpad: collectOpenDrafts(chassis.timeline)
  }));
  chassis.contributeState?.("previews", () => blueprint.loadPreview());
  chassis.contributeState?.("questions", () => projectPendingQuestions(chassis.timeline));
  chassis.registerRoute?.("/preview", createPreviewRouteHandler(env.workspaceDir, blueprint), { kind: "prefix" });
  chassis.registerRoute?.(
    "/ticket",
    createTicketDetailHandler({
      ticketsRoot: board.ticketsRoot,
      timeline: chassis.timeline,
      getSessionFeed: (sid) => chassis.getSessionFeed?.(sid) ?? []
    }),
    { kind: "exact" }
  );
  chassis.registerTool({
    name: "wb_plan",
    description: "\u7BA1\u7406\u6D3B\u7684\u8BBE\u8BA1\u84DD\u56FE\uFF08\u603B\u7EB2\u4E0E\u7EA2\u7EBF overview / \u5206\u8282 commit / \u5220\u9664 remove / \u6279\u6CE8 annotate\uFF09\u3001\u5173\u8054\u8349\u7A3F\uFF08draft / adopt_draft / discard_draft\uFF09\u4E0E\u539F\u578B\u6C99\u76D8\uFF08preview\uFF09\u3002",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "\u64CD\u4F5C\u7C7B\u578B\uFF1Aoverview | draft | commit | remove | annotate | adopt_draft | discard_draft | preview", required: true },
      id: { type: "string", description: "\u84DD\u56FE\u7AE0\u8282 ID\uFF08commit / remove / annotate / adopt_draft \u53EF\u9009\u4F7F\u7528\uFF09\u3002" },
      nodeId: { type: "string", description: "\u76EE\u6807\u84DD\u56FE\u7AE0\u8282 ID\u3002" },
      parentId: { type: "string", description: "\u53EF\u9009\uFF1A\u7236\u84DD\u56FE\u7AE0\u8282 ID\uFF0C\u7528\u4E8E\u591A\u7EA7\u5206\u8282\u62C6\u89E3\u3002" },
      topic: { type: "string", description: "\u8349\u7A3F\u5173\u8054\u7684\u84DD\u56FE\u7AE0\u8282 ID \u6216\u4E3B\u9898\u6807\u8BC6\uFF08draft \u65F6\u4F7F\u7528\uFF0C\u5339\u914D\u7AE0\u8282 ID \u65F6\u4F1A\u5728\u5BF9\u5E94\u7AE0\u8282\u65C1\u4EAE\u51FA\u60AC\u6D6E\u8349\u7A3F\u94AE\uFF09\u3002" },
      summary: { type: "string", description: "\u4EBA\u8BDD\u7EC8\u6001\u63CF\u8FF0\u6216\u8349\u7A3F\u6B63\u6587\uFF08draft / commit \u65F6\u4F7F\u7528\uFF0C\u907F\u514D\u585E\u5177\u4F53\u6E90\u7801\u5B9E\u73B0\uFF09\u3002" },
      overview: { type: "string", description: "\u6574\u5957\u5DE5\u7A0B\u7684\u5168\u5C40\u7B80\u4ECB\uFF08overview \u65F6\u4F7F\u7528\uFF09\u3002" },
      principles: { type: "array", description: "\u8BBE\u8BA1\u54F2\u5B66\u4E0E\u4E0D\u53EF\u59A5\u534F\u7684\u7EA2\u7EBF\u5217\u8868\uFF08overview \u65F6\u4F7F\u7528\uFF09\u3002", items: { type: "string" } },
      node: { type: "object", description: "\u84DD\u56FE\u7AE0\u8282\u5BF9\u8C61\uFF0C\u542B id\u3001title\u3001summary\uFF08\u6216 form/scenario/capability\uFF09\u53CA\u53EF\u9009 parentId\u3001previewVersionId\u3001dependsOn\u3002" },
      previewVersionId: { type: "string", description: "\u53EF\u9009\uFF1A\u5173\u8054\u7684\u6C99\u76D8\u539F\u578B\u7248\u672C ID\uFF08overview / commit \u65F6\u4F7F\u7528\uFF09\u3002" },
      draftId: { type: "string", description: "\u8349\u7A3F\u4E8B\u4EF6 ID\uFF08commit / adopt_draft / discard_draft \u65F6\u4F7F\u7528\uFF09\u3002" },
      mode: { type: "string", description: "adopt_draft \u6536\u7EB3\u65B9\u5F0F\uFF1Amerge\uFF08\u5E76\u5165\u6B63\u6587\uFF09| note\uFF08\u7559\u4F5C\u6279\u6CE8\uFF09| new\uFF08\u5EFA\u4E3A\u65B0\u8282\uFF09\u3002" },
      title: { type: "string", description: "\u7AE0\u8282\u6807\u9898\u6216\u84DD\u56FE\u603B\u6807\u9898\u3002" },
      text: { type: "string", description: "\u6279\u6CE8\u6B63\u6587\uFF08annotate \u65F6\u4F7F\u7528\uFF09\u3002" },
      whyChanged: { type: "string", description: "\u672C\u6B21\u84DD\u56FE\u53D8\u66F4\u539F\u56E0\u6216\u4EBA\u7C7B\u62CD\u677F\u4F9D\u636E\uFF08\u53EF\u9009\uFF09\u3002" },
      op: { type: "string", description: "\u9884\u89C8\u5B50\u64CD\u4F5C\uFF1Aregister | switch | approve\uFF08preview \u65F6\u4F7F\u7528\uFF09\u3002" },
      versionId: { type: "string", description: "\u539F\u578B\u9884\u89C8\u7248\u672C ID\uFF08preview \u65F6\u4F7F\u7528\uFF09\u3002" },
      filePath: { type: "string", description: "\u5DE5\u4F5C\u533A\u5185\u539F\u578B\u6587\u4EF6\u8DEF\u5F84\uFF08register \u65F6\u4F7F\u7528\uFF09\u3002" },
      label: { type: "string", description: "\u4F9B\u754C\u9762\u5C55\u793A\u7684\u53EF\u8BFB\u9884\u89C8\u6807\u7B7E\uFF08\u53EF\u9009\uFF09\u3002" }
    },
    execute(args, callCtx) {
      return executePlanAction(chassis, blueprint, args, callCtx);
    }
  });
  const offSync = chassis.on("agent.sync", (payload) => {
    try {
      handleSyncQuestionEvent(chassis.timeline, chassis.emit, payload, env.workspaceDir);
    } catch {
    }
  });
  chassis.signal.addEventListener("abort", offSync, { once: true });
  chassis.registerTool({
    name: "wb_ticket",
    description: "\u6309\u84DD\u56FE\u8282\u70B9\u62C6\u51FA\u65BD\u5DE5\u5207\u7247\u5DE5\u5355\uFF08dispatch\uFF09\u6216\u4E00\u6B65\u8F7B\u91CF\u76F4\u6D3E\uFF08quick\uFF09\uFF0C\u5E76\u652F\u6301\u63D0\u95EE\u88C1\u51B3\uFF08open_question/defer/resolve_question\uFF09\u4E0E\u5B9E\u65F6\u5E72\u9884\u3002",
    roles: ["coordinator", "worker", "qa"],
    parameters: {
      action: {
        type: "string",
        description: "\u64CD\u4F5C\u7C7B\u578B\uFF1Adispatch | quick | release | start | rework | intervene | defer | open_question | resolve_question | snapshot",
        required: true
      },
      nodeId: { type: "string", description: "\u5F15\u7528\u7684\u84DD\u56FE\u7AE0\u8282 ID\uFF08dispatch \u65F6\u5FC5\u586B\uFF09\u3002" },
      title: { type: "string", description: "\u7B80\u77ED\u5DE5\u5355\u6807\u9898\uFF08quick \u65F6\u5FC5\u586B\uFF1Bdispatch \u65F6\u53EF\u9009\u4F5C\u8BE5\u65BD\u5DE5\u5207\u7247\u6807\u9898\uFF09\u3002" },
      task: { type: "string", description: "\u53EF\u9009\uFF1A\u540C\u4E00\u84DD\u56FE\u7AE0\u8282\u62C6\u591A\u5F20\u5355\u65F6\uFF0C\u672C\u5355\u5177\u4F53\u8D1F\u8D23\u7684\u65BD\u5DE5\u505A\u6CD5\u4E0E\u8303\u56F4\uFF08dispatch \u65F6\u4F7F\u7528\uFF09\u3002" },
      goal: { type: "string", description: "\u6E05\u6670\u5177\u4F53\u7684\u5355\u6B65\u76EE\u6807\u63CF\u8FF0\uFF08quick \u65F6\u5FC5\u586B\uFF09\u3002" },
      verifyHint: { type: "string", description: "\u53EF\u9009\u9A8C\u6536\u63D0\u793A\uFF08quick \u65F6\u4F7F\u7528\uFF09\u3002" },
      roleId: { type: "string", description: "\u76EE\u6807\u6267\u884C\u4EE3\u7406\u89D2\u8272 ID\uFF08dispatch/quick \u65F6\u4F7F\u7528\uFF0C\u9ED8\u8BA4 worker.dev\uFF09\u3002" },
      extraNote: { type: "string", description: "\u53EF\u9009\uFF1A\u9644\u5728\u5DE5\u5355\u672B\u5C3E\u7684\u4E00\u4E24\u53E5\u8865\u5145\u524D\u63D0\u3002" },
      reuseFrom: { type: "string", description: '\u53EF\u9009\uFF1A\u4F20\u524D\u5E8F\u5DE5\u5355\u53F7\uFF08\u5982 T-0001\uFF09\u6216 "last"\uFF0C\u590D\u7528\u70ED\u5907\u6267\u884C\u4EE3\u7406\u539F\u69FD\u4F4D\u4E0E\u4E0A\u4E0B\u6587\u7EED\u8DD1\u65B0\u5206\u652F\u3002' },
      hold: { type: "boolean", description: "\u53EF\u9009\uFF1A\u8BBE\u4E3A true \u65F6\u6682\u5B58\u8FDB\u5F85\u6D3E\u6C60\uFF0C\u4E0D\u7ACB\u5373\u542F\u52A8\u6267\u884C\u4EE3\u7406\uFF08\u5F85\u4EBA\u7C7B\u5F00\u95F8 release \u540E\u7EDF\u4E00\u542F\u52A8\uFF09\u3002" },
      urgent: { type: "boolean", description: "\u53EF\u9009\uFF1A\u8BBE\u4E3A true \u65F6\u6807\u8BB0\u4E3A\u26A1\u6025\u5355\uFF0C\u8C41\u514D\u5CF0\u8C37\u9650\u6D41\u7ACB\u5373\u6D3E\u53D1\u3002" },
      skipQa: { type: "boolean", description: "\u53EF\u9009\uFF1A\u8BBE\u4E3A true \u65F6\u514D\u9664\u9ED1\u76D2 QA \u9A8C\u6536\uFF0C\u8C03 wb_submit \u76F4\u63A5\u8FDB\u5165 done\uFF08worker.errand \u9ED8\u8BA4 true\uFF09\u3002" },
      tier: { type: "string", description: "\u53EF\u9009\u5206\u5C42\u7B49\u7EA7\uFF1Astandard | errand_no_qa\uFF08\u5916\u52E4\u8F7B\u9A91\u76F4\u7ED3\u5C42\uFF09\u3002" },
      dependsOn: { type: "array", description: "\u53EF\u9009\uFF1A\u524D\u7F6E\u4F9D\u8D56\u5DE5\u5355 ID \u6570\u7EC4\uFF08\u5168\u90E8\u8FDB\u5165 done \u540E\u624D\u81EA\u52A8\u89E3\u9501\u542F\u52A8\uFF09\u3002", items: { type: "string" } },
      ticketId: { type: "string", description: "\u65E2\u6709\u5DE5\u5355\u4E3B\u952E\uFF08release \u53EF\u9009\uFF1Bstart / rework / intervene \u5FC5\u586B\uFF1Bdefer \u53EF\u9009\u5173\u8054\uFF09\u3002" },
      reason: { type: "string", description: "\u9000\u56DE\u8FD4\u5DE5\u539F\u56E0\uFF08rework \u65F6\u5FC5\u586B\uFF09\u3002" },
      prefix: { type: "string", description: '\u53EF\u9009\uFF1A\u8FFD\u52A0\u5E72\u9884\u524D\u7F00\u6807\u8BB0\uFF08intervene \u65F6\u4F7F\u7528\uFF0C\u9ED8\u8BA4 "\u7528\u6237\u8FFD\u52A0"\uFF09\u3002' },
      text: { type: "string", description: "\u7528\u6237\u5B9E\u65F6\u8FFD\u52A0\u7684\u539F\u59CB\u5E72\u9884\u6307\u4EE4\uFF08intervene \u65F6\u5FC5\u586B\uFF09\u3002" },
      topic: { type: "string", description: "\u5F85\u88C1\u51B3\u4E3B\u9898\u6807\u8BC6\uFF08defer \u65F6\u4F7F\u7528\uFF09\u3002" },
      question: { type: "string", description: "\u9700\u8981\u4EBA\u7C7B\u62CD\u677F\u88C1\u51B3\u7684\u95EE\u9898\u63CF\u8FF0\uFF08defer \u65F6\u5FC5\u586B\uFF09\u3002" },
      options: { type: "array", description: "\u53EF\u9009\uFF1A\u4F9B\u4EBA\u7C7B\u53C2\u8003\u7684\u5019\u9009\u9009\u9879\u5217\u8868\uFF08defer \u65F6\u4F7F\u7528\uFF09\u3002", items: { type: "string" } },
      questionId: { type: "string", description: "\u5F85\u88C1\u51B3\u95EE\u9898\u4E3B\u952E\uFF08resolve_question \u65F6\u5FC5\u586B\uFF09\u3002" },
      answer: { type: "string", description: "\u4EBA\u7C7B\u7684\u88C1\u51B3\u7B54\u6848\u6587\u672C\uFF08resolve_question \u65F6\u5FC5\u586B\uFF09\u3002" }
    },
    async execute(args, callCtx) {
      const action = text2(args, "action");
      const actor = callCtx.actor?.trim() || text2(args, "actor") || "coordinator";
      const deps = Array.isArray(args.dependsOn) ? args.dependsOn : void 0;
      if (action === "dispatch") {
        return board.dispatch({
          nodeId: text2(args, "nodeId"),
          roleId: optional(args, "roleId") || "worker.dev",
          title: optional(args, "title"),
          task: raw(args, "task") || void 0,
          extraNote: raw(args, "extraNote") || void 0,
          reuseFrom: optional(args, "reuseFrom"),
          hold: args.hold === true,
          urgent: args.urgent === true,
          ...typeof args.skipQa === "boolean" ? { skipQa: args.skipQa } : {},
          ...args.tier === "errand_no_qa" ? { tier: "errand_no_qa" } : {},
          dependsOn: deps,
          actor
        });
      }
      if (action === "quick") {
        return board.quick({
          title: text2(args, "title"),
          goal: raw(args, "goal") || raw(args, "summary"),
          roleId: optional(args, "roleId"),
          verifyHint: raw(args, "verifyHint") || void 0,
          extraNote: raw(args, "extraNote") || void 0,
          reuseFrom: optional(args, "reuseFrom"),
          hold: args.hold === true,
          urgent: args.urgent === true,
          ...typeof args.skipQa === "boolean" ? { skipQa: args.skipQa } : {},
          ...args.tier === "errand_no_qa" ? { tier: "errand_no_qa" } : {},
          dependsOn: deps,
          actor
        });
      }
      if (action === "release") return board.release(optional(args, "ticketId"), actor);
      if (action === "start") return board.start(text2(args, "ticketId"), actor);
      if (action === "rework") return board.rework(text2(args, "ticketId"), raw(args, "reason") || raw(args, "text"), actor);
      if (action === "intervene") return board.intervene(text2(args, "ticketId"), raw(args, "text") || raw(args, "note"), optional(args, "prefix"));
      if (action === "defer" || action === "open_question") {
        return deferQuestion(chassis.timeline, chassis.emit, {
          topic: args.topic,
          question: raw(args, "question") || raw(args, "text"),
          options: args.options,
          ticketId: args.ticketId,
          actor,
          workspaceDir: env.workspaceDir
        });
      }
      if (action === "resolve_question") {
        return resolveQuestion(chassis.timeline, chassis.emit, {
          questionId: args.questionId,
          answer: raw(args, "answer") || raw(args, "text"),
          actor,
          workspaceDir: env.workspaceDir
        });
      }
      if (action === "snapshot") return board.getSnapshot();
      throw new Error(`\u672A\u77E5\u7684 wb_ticket \u64CD\u4F5C\uFF1A${action}`);
    }
  });
  chassis.registerTool({
    name: "wb_submit",
    description: "\u6267\u884C\u4EE3\u7406\u4EA4\u5377\u51FA\u53E3\uFF1A\u5199\u5165\u4F7F\u7528\u8BF4\u660E usage-guide.md \u5E76\u5C06\u5DE5\u5355\u539F\u5B50\u79FB\u5165\u5F85\u9A8C\u5217\uFF08in-review\uFF09\u3002",
    roles: ["worker"],
    parameters: {
      ticketId: { type: "string", description: "\u65E2\u6709\u5DE5\u5355\u4E3B\u952E\u3002", required: true },
      usageGuide: { type: "string", description: "\u5B8C\u6574\u7684 Markdown \u4F7F\u7528\u4E0E\u9A8C\u8BC1\u8BF4\u660E\u3002", required: true }
    },
    async execute(args, callCtx) {
      return board.submit(text2(args, "ticketId"), raw(args, "usageGuide"), callCtx.actor?.trim() || "worker");
    }
  });
};
var blueprintBoardPart = {
  id: "blueprint-board",
  name: "\u84DD\u56FE\u4E0E\u5DE5\u5355\u770B\u677F",
  summary: "\u603B\u7EB2\u7EA2\u7EBF/\u591A\u7EA7\u5206\u8282/\u539F\u5730\u6279\u6CE8\u4E0E\u60AC\u6D6E\u8349\u7A3F\u84DD\u56FE\u3001\u539F\u578B\u7248\u672C\u3001\u56DB\u76EE\u5F55\u770B\u677F\uFF08wb_plan/wb_ticket/wb_submit\uFF09\u4E0E\u5B9E\u65F6\u5E72\u9884\u3002",
  requires: [],
  provides: ["tool:wb_plan", "tool:wb_ticket", "tool:wb_submit", "blueprint:confirmed", "tickets:board"],
  standalone: true,
  mount: blueprintBoardMount
};

// parts/blackbox-qa/index.ts
import { existsSync as existsSync18, mkdirSync as mkdirSync12, readFileSync as readFileSync15, renameSync as renameSync7, rmSync as rmSync4, statSync as statSync9, writeFileSync as writeFileSync9 } from "node:fs";
import { basename as basename4, isAbsolute as isAbsolute5, join as join19, resolve as resolve10 } from "node:path";

// parts/blackbox-qa/validator.ts
import { existsSync as existsSync17, readFileSync as readFileSync14 } from "node:fs";
import { join as join18 } from "node:path";
function normalizeMissingBlocks(value) {
  if (value === void 0) return [];
  if (!Array.isArray(value)) throw new Error("missingBlocks must be an array of strings.");
  return value.map((entry, index) => {
    if (typeof entry !== "string") throw new Error(`missingBlocks[${index}] must be a string.`);
    return entry;
  });
}
function validateVerdict(input) {
  if (!input || typeof input !== "object") throw new Error("Review input must be an object.");
  const { verdict } = input;
  if (verdict !== "pass" && verdict !== "fail" && verdict !== "blocked") {
    throw new Error(`Invalid verdict ${JSON.stringify(verdict)}: expected "pass", "fail", or "blocked".`);
  }
  if (typeof input.report !== "string" || input.report.trim().length === 0) {
    throw new Error("Review report must be a non-empty user-facing narrative.");
  }
  const missingBlocks = normalizeMissingBlocks(input.missingBlocks);
  if (verdict === "pass" && missingBlocks.length > 0) {
    throw new Error(
      `Cannot mark review as "pass" when missingBlocks is non-empty (${missingBlocks.join(", ")}): untested core paths must block a pass verdict.`
    );
  }
  return { verdict, missingBlocks, report: input.report };
}
function formatReviewMarkdown(input, missingBlocks, report = "") {
  const review = validateVerdict(
    typeof input === "string" ? { verdict: input, missingBlocks, report } : input
  );
  return `verdict: ${review.verdict}
missing_blocks: ${JSON.stringify(review.missingBlocks)}

${review.report}`;
}
function readTicketMeta4(ticketDir) {
  const metaPath = join18(ticketDir, "meta.json");
  if (!existsSync17(metaPath)) return void 0;
  try {
    const parsed = JSON.parse(readFileSync14(metaPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : void 0;
  } catch {
    return void 0;
  }
}
function requireBlueprintCheckWhenCommitted(workspaceDir, meta, verdict, blueprintCheck) {
  if (verdict !== "pass") return;
  const nodeId = typeof meta?.nodeId === "string" ? meta.nodeId.trim() : "";
  if (!nodeId) return;
  const bpPath = join18(workspaceDir, ".workbench", "blueprint.json");
  if (!existsSync17(bpPath)) return;
  try {
    const bp = JSON.parse(readFileSync14(bpPath, "utf8"));
    const hasCommitted = Array.isArray(bp?.nodes) && bp.nodes.some((n) => n?.id === nodeId);
    if (hasCommitted && blueprintCheck.trim().length < 10) {
      throw new Error(
        `\u5DE5\u5355\u5173\u8054\u4E86\u5B9A\u7A3F\u84DD\u56FE\u7AE0\u8282 "${nodeId}"\uFF0C\u5224 "pass" \u524D\u5FC5\u987B\u586B\u5199\u81F3\u5C11 10 \u5B57\u7684 blueprintCheck\uFF08\u5BF9\u7167\u84DD\u56FE\u6838\u67E5\u65E0\u6ED1\u5761\u964D\u7EA7\u53CA\u5C1A\u7F3A\u62FC\u56FE\uFF09\u3002`
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("blueprintCheck")) throw err;
  }
}

// parts/blackbox-qa/index.ts
function renameWithRetry(src, dest) {
  for (let i = 0; i < 6; i += 1) {
    try {
      renameSync7(src, dest);
      return;
    } catch (err) {
      const code = err?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && i < 5) {
        const end = Date.now() + 25;
        while (Date.now() < end) {
        }
        continue;
      }
      throw err;
    }
  }
}
function recordAndEmitReview(p) {
  const { input, ticketId, actor, verdict, requestedVerdict, missingBlocks, report, reviewMarkdown, reviewPath, ticketDir, moved, merged, conflict, mergeDetail, blueprintCheck } = p;
  const summary = conflict !== void 0 && verdict === "blocked" && requestedVerdict === "pass" ? `QA pass blocked on merge: ${ticketId} kept in in-review` : `QA ${verdict}: ${ticketId}${moved ? " moved to done" : " kept in in-review"}`;
  const ticketEvent = input.timeline.append({
    kind: "ticket",
    topic: ticketId,
    actor,
    summary,
    data: {
      ticketId,
      verdict,
      ...requestedVerdict && requestedVerdict !== verdict ? { requestedVerdict } : {},
      missingBlocks,
      moved,
      merged,
      ...conflict !== void 0 ? { conflict } : {},
      ...mergeDetail ? { mergeDetail } : {},
      reviewPath,
      ...blueprintCheck ? { blueprintCheck } : {}
    }
  });
  const lesson = input.lesson?.trim();
  const lessonEvent = lesson ? input.timeline.append({
    kind: "lesson",
    topic: ticketId,
    actor,
    summary: lesson,
    data: { ticketId, verdict, ...conflict ? { conflict: true } : {}, source: "blackbox-qa" }
  }) : void 0;
  input.emit("qa.reviewed", {
    ...ticketEvent,
    ticketId,
    verdict,
    ...requestedVerdict && requestedVerdict !== verdict ? { requestedVerdict } : {},
    missingBlocks,
    report,
    ...blueprintCheck ? { blueprintCheck } : {},
    moved,
    merged,
    ...conflict !== void 0 ? { conflict } : {},
    ...mergeDetail ? { mergeDetail } : {},
    reviewPath,
    event: ticketEvent,
    ...lessonEvent ? { lessonEvent } : {}
  });
  return {
    ticketId,
    verdict,
    missingBlocks,
    report,
    reviewMarkdown,
    reviewPath,
    moved,
    merged,
    ...conflict !== void 0 ? { conflict } : {},
    ...mergeDetail ? { mergeDetail } : {},
    ...blueprintCheck ? { blueprintCheck } : {},
    ticketDir,
    ticketEvent,
    ...lessonEvent ? { lessonEvent } : {}
  };
}
async function submitBlackboxReview(input) {
  if (!input || typeof input !== "object") throw new Error("submitBlackboxReview requires an input object.");
  if (!input.timeline || typeof input.timeline.append !== "function") throw new Error("timeline must provide append().");
  if (typeof input.emit !== "function") throw new Error("emit must be a function.");
  if (typeof input.ticketsRoot !== "string" || input.ticketsRoot.trim().length === 0) {
    throw new Error("ticketsRoot must be a non-empty path.");
  }
  const ticketId = typeof input.ticketId === "string" ? input.ticketId.trim() : "";
  if (!ticketId || ticketId === "." || ticketId === ".." || /[\\/]/.test(ticketId) || ticketId.includes("\0")) {
    throw new Error(`Invalid ticketId ${JSON.stringify(input.ticketId)}: expected a single directory name.`);
  }
  const baseReview = validateVerdict(input);
  const blueprintCheck = typeof input.blueprintCheck === "string" ? input.blueprintCheck.trim() : "";
  const fullReport = blueprintCheck ? `${baseReview.report}

## \u84DD\u56FE\u6ED1\u5761\u6838\u67E5\u4E0E\u7F3A\u53E3\u8BC4\u4F30

${blueprintCheck}` : baseReview.report;
  const review = { ...baseReview, report: fullReport };
  const ticketsRoot = resolve10(input.ticketsRoot);
  const inReviewRoot = join19(ticketsRoot, "in-review");
  const doneRoot = join19(ticketsRoot, "done");
  const sourceDir = join19(inReviewRoot, ticketId);
  const doneDir = join19(doneRoot, ticketId);
  if (!existsSync18(sourceDir) || !statSync9(sourceDir).isDirectory()) {
    throw new Error(`Ticket "${ticketId}" not found in ${inReviewRoot}.`);
  }
  const shouldMove = review.verdict === "pass";
  if (shouldMove && existsSync18(doneDir)) {
    throw new Error(`Cannot move ticket "${ticketId}" to ${doneRoot}: destination already exists.`);
  }
  const ticketsParent = resolve10(ticketsRoot, "..");
  const inferredWorkspace = basename4(ticketsParent) === WORKBENCH_DIR_NAME ? resolve10(ticketsParent, "..") : ticketsParent;
  const workspaceDir = input.workspaceDir ? resolve10(input.workspaceDir) : inferredWorkspace;
  const meta = readTicketMeta4(sourceDir);
  requireBlueprintCheckWhenCommitted(workspaceDir, meta, review.verdict, blueprintCheck);
  const actor = typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "qa";
  const markdown = formatReviewMarkdown(review);
  const sourceReviewPath = join19(sourceDir, "review.md");
  const prevReview = existsSync18(sourceReviewPath) ? readFileSync15(sourceReviewPath, "utf8") : void 0;
  writeFileSync9(sourceReviewPath, markdown, "utf8");
  let ticketDir = sourceDir;
  if (shouldMove) {
    mkdirSync12(doneRoot, { recursive: true });
    renameWithRetry(sourceDir, doneDir);
    ticketDir = doneDir;
  }
  let merged = false;
  let mergeDetail;
  if (shouldMove && Array.isArray(input.finalizeHooks) && input.finalizeHooks.length > 0) {
    try {
      for (const hook of input.finalizeHooks) {
        const hookRes = await hook({ ticketId, workspaceDir, ticketDir, meta });
        if (!hookRes) continue;
        if (!hookRes.ok) {
          renameWithRetry(doneDir, sourceDir);
          const conflictNote = `

## \u7ED3\u5355\u5408\u5165\u963B\u65AD\u8BF4\u660E

${hookRes.detail || "\u4E3B\u4ED3\u5408\u5165\u5931\u8D25\uFF0C\u5DE5\u5355\u6682\u7559\u5F85\u9A8C\u533A\u3002"}`;
          const blockedReport = `${review.report}${conflictNote}`;
          const blockedMarkdown = formatReviewMarkdown({
            verdict: "blocked",
            missingBlocks: review.missingBlocks,
            report: blockedReport
          });
          writeFileSync9(sourceReviewPath, blockedMarkdown, "utf8");
          return recordAndEmitReview({
            input,
            ticketId,
            actor,
            verdict: "blocked",
            requestedVerdict: review.verdict,
            missingBlocks: review.missingBlocks,
            report: blockedReport,
            reviewMarkdown: blockedMarkdown,
            reviewPath: sourceReviewPath,
            ticketDir: sourceDir,
            moved: false,
            merged: false,
            conflict: Boolean(hookRes.conflict),
            mergeDetail: hookRes.detail,
            blueprintCheck: blueprintCheck || void 0
          });
        }
        if (hookRes.merged) merged = true;
        if (hookRes.detail) mergeDetail = hookRes.detail;
      }
    } catch (err) {
      if (existsSync18(doneDir) && !existsSync18(sourceDir)) renameWithRetry(doneDir, sourceDir);
      if (prevReview !== void 0) writeFileSync9(sourceReviewPath, prevReview, "utf8");
      else rmSync4(sourceReviewPath, { force: true });
      throw err;
    }
  }
  return recordAndEmitReview({
    input,
    ticketId,
    actor,
    verdict: review.verdict,
    missingBlocks: review.missingBlocks,
    report: review.report,
    reviewMarkdown: markdown,
    reviewPath: join19(ticketDir, "review.md"),
    ticketDir,
    moved: shouldMove,
    merged,
    mergeDetail,
    blueprintCheck: blueprintCheck || void 0
  });
}
function ticketsRootFor(env) {
  const configured = env.config.ticketsRoot;
  if (typeof configured === "string" && configured.trim()) {
    return isAbsolute5(configured) ? configured : resolve10(env.workspaceDir, configured);
  }
  return resolveTicketsRoot(env.workspaceDir);
}
var blackboxQaPart = {
  id: "blackbox-qa",
  name: "\u9ED1\u76D2 QA \u9A8C\u6536",
  summary: "\u5E38\u9A7B\u9ED1\u76D2\u9A8C\u6536\u6D41\uFF1A\u7981\u6B62\u8BFB\u6E90\u7801\u3001\u771F\u673A\u5B9E\u6D4B\u7528\u6237\u4F53\u9A8C\u3001\u5BF9\u7167\u84DD\u56FE\u6838\u67E5\u6ED1\u5761\u7F3A\u53E3\uFF0C\u5E76\u5728 pass \u65F6\u5148\u5408\u5165\u4E3B\u4ED3\u518D\u7ED3\u5355\u3002",
  requires: [],
  provides: ["tool:wb_review", "qa:blackbox-review"],
  standalone: true,
  mount(chassis, env) {
    const ticketsRoot = ticketsRootFor(env);
    chassis.registerTool({
      name: "wb_review",
      description: "\u9ED1\u76D2 QA \u9A8C\u6536\u4EE3\u7406\u7684\u552F\u4E00\u51FA\u53E3\uFF1A\u5728\u9694\u79BB\u73AF\u5883\u4E2D\u4EE5\u771F\u5B9E\u7528\u6237\u89C6\u89D2\u5B9E\u6D4B\u540E\u63D0\u4EA4\u5B8C\u6574\u9A8C\u6536\u62A5\u544A\u3002\u987B\u56DE\u7B54\u4E09\u4EF6\u4E8B\uFF1A\u2460 \u771F\u673A\u53EF\u7528\u6027\u7ED3\u8BBA\uFF08verdict\uFF09\uFF1B\u2461 \u7528\u6237\u89C6\u89D2\u4F53\u9A8C\u4E0E\u590D\u73B0\u6B65\u9AA4\uFF08report\uFF09\uFF1B\u2462 \u5BF9\u7167\u5B9A\u7A3F\u84DD\u56FE\u6838\u67E5\u662F\u5426\u6ED1\u5761\u964D\u7EA7\u53CA\u5C1A\u7F3A\u62FC\u56FE\uFF08blueprintCheck\uFF09\u3002\u4EC5\u9760 Mock \u66FF\u8EAB\u6216\u5B58\u5728\u672A\u6D4B\u6838\u5FC3\u8DEF\u5F84\u65F6\u4E25\u7981\u5224 pass\u3002",
      roles: ["qa"],
      parameters: {
        ticketId: { type: "string", description: "\u5F85\u9A8C\u6536\u5DE5\u5355 ID\uFF08\u4F4D\u4E8E .workbench/tickets/in-review/ \u4E0B\uFF09\u3002", required: true },
        verdict: { type: "string", description: '\u9A8C\u6536\u7ED3\u8BBA\uFF1A\u4EC5\u5141\u8BB8 "pass"\u3001"fail" \u6216 "blocked"\u3002', required: true },
        missingBlocks: { type: "array", description: "\u5C1A\u672A\u5B9E\u9645\u8DD1\u901A\u7684\u6838\u5FC3\u8DEF\u5F84\u5217\u8868\uFF1B\u975E\u7A7A\u65F6\u4E25\u7981\u5224 pass\u3002", items: { type: "string" } },
        report: { type: "string", description: "\u771F\u5B9E\u7528\u6237\u89C6\u89D2\u7684\u5B8C\u6574\u4F53\u9A8C\u4E0E\u95EE\u9898\u590D\u73B0\u62A5\u544A\uFF08\u4E25\u7981\u622A\u65AD\uFF09\u3002", required: true },
        blueprintCheck: {
          type: "string",
          description: "\u5BF9\u7167\u5B9A\u7A3F\u84DD\u56FE\u6838\u67E5\u5DE5\u5355\u662F\u5426\u5B58\u5728\u6ED1\u5761\u964D\u7EA7\uFF0C\u4EE5\u53CA\u84DD\u56FE\u8FD8\u7F3A\u54EA\u4E9B\u62FC\u56FE\u3002"
        },
        lesson: { type: "string", description: "\u53EF\u9009\u7684\u8DE8\u5DE5\u5355\u53EF\u590D\u7528\u7ECF\u9A8C\u6559\u8BAD\u8109\u51B2\u3002" }
      },
      async execute(args, callCtx) {
        return submitBlackboxReview({
          ticketsRoot,
          workspaceDir: callCtx.workspaceDir,
          timeline: chassis.timeline,
          emit: chassis.emit,
          finalizeHooks: chassis.getFinalizeTicketHooks?.(),
          ticketId: args.ticketId,
          verdict: args.verdict,
          missingBlocks: args.missingBlocks,
          report: args.report,
          blueprintCheck: args.blueprintCheck,
          lesson: args.lesson,
          actor: callCtx.actor
        });
      }
    });
  }
};

// parts/session-orchestrator/index.ts
import { existsSync as existsSync30 } from "node:fs";
import { join as join32 } from "node:path";

// parts/session-orchestrator/driver.ts
var BUILTIN_DRIVER_ID = "dsh.session";
function asSessionRuntime(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return void 0;
  const candidate = value;
  if (typeof candidate.id !== "string" || !candidate.id.trim()) return void 0;
  if (typeof candidate.isAvailable !== "function") return void 0;
  if (typeof candidate.spawn !== "function") return void 0;
  if (typeof candidate.send !== "function") return void 0;
  if (typeof candidate.stop !== "function") return void 0;
  return value;
}
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function createBuiltinSessionDriver(host) {
  return {
    id: BUILTIN_DRIVER_ID,
    name: "Host Session",
    async isAvailable() {
      if (!host) return false;
      try {
        return await host.isAvailable();
      } catch {
        return false;
      }
    },
    async spawn(opts) {
      if (!host) {
        throw new Error(
          `The built-in "${BUILTIN_DRIVER_ID}" runtime is not attached: register an AgentRuntimeDriver via chassis.registerRuntime or inject config.sessionRuntime.`
        );
      }
      let handle;
      try {
        handle = await host.spawn(opts);
      } catch (error) {
        throw new Error(`Host runtime failed to spawn role "${opts.roleId}": ${messageOf(error)}`);
      }
      const sessionId = typeof handle?.sessionId === "string" ? handle.sessionId.trim() : "";
      if (!sessionId) {
        throw new Error(`Host runtime returned no session id while spawning role "${opts.roleId}".`);
      }
      return {
        sessionId,
        driverId: BUILTIN_DRIVER_ID,
        roleId: opts.roleId,
        ...handle.meta ? { meta: handle.meta } : {}
      };
    },
    async send(sessionId, content, mode) {
      if (!host) {
        throw new Error(`The built-in "${BUILTIN_DRIVER_ID}" runtime has no host session to notify.`);
      }
      return host.send(sessionId, content, mode);
    },
    ...host?.getState ? { getState: (sessionId) => host.getState(sessionId) } : {},
    ...host?.waitForReply ? { waitForReply: (sessionId, opts) => host.waitForReply(sessionId, opts) } : {},
    ...host?.renameSession ? { renameSession: (sessionId, title) => host.renameSession(sessionId, title) } : {},
    ...host?.deleteSession ? { deleteSession: (sessionId) => host.deleteSession(sessionId) } : {},
    subscribe(sessionId, onEvent) {
      return host?.subscribe ? host.subscribe(sessionId, onEvent) : () => {
      };
    },
    async stop(sessionId) {
      if (host) await host.stop(sessionId);
    }
  };
}
function installRuntimeDrivers(options) {
  const { getRuntimes, registerRuntime, host } = options;
  if (!registerRuntime) return;
  const existing = () => new Set(getRuntimes().map((driver) => driver.id));
  if (host && host.id !== BUILTIN_DRIVER_ID && !existing().has(host.id)) registerRuntime(host);
  if (existing().has(BUILTIN_DRIVER_ID)) return;
  registerRuntime(host?.id === BUILTIN_DRIVER_ID ? host : createBuiltinSessionDriver(host));
}
function withTimeout(work, timeoutMs, onTimeout) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  return new Promise((resolve19, reject) => {
    const timer = setTimeout(() => reject(new Error(onTimeout())), timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve19(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

// parts/session-orchestrator/dialogue-route.ts
function sendJson2(res, status, body) {
  const httpRes = res;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}
async function readJsonBody(req) {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    return req.body;
  }
  if (typeof req[Symbol.asyncIterator] !== "function") return {};
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > 256 * 1024) throw new Error("\u8BF7\u6C42\u4F53\u8D85\u8FC7\u4E0A\u9650");
    chunks.push(buf);
  }
  const raw2 = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw2) return {};
  const parsed = JSON.parse(raw2);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}
function normalizeTarget(rawTarget, ticketId) {
  const raw2 = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (!raw2) return ticketId ? `@${ticketId}` : "@coordinator";
  const clean2 = stripAtPrefix(raw2);
  const low = clean2.toLowerCase();
  if (low === "broadcast" || low === "all") return "@all";
  return raw2.startsWith("@") ? raw2 : `@${clean2}`;
}
function matchesDialogueFilter(ev, targetFilter, ticketFilter) {
  if (ev.kind !== "sync") return false;
  if (ticketFilter) {
    const evTicket = typeof ev.data?.ticketId === "string" ? ev.data.ticketId.trim().toLowerCase() : "";
    const toTok = normalizeAddressToken(ev.to);
    if (evTicket !== ticketFilter && toTok !== ticketFilter) return false;
  }
  if (targetFilter && !isBroadcastAddress(targetFilter)) {
    const tNorm = normalizeAddressToken(targetFilter);
    const toNorm = normalizeAddressToken(ev.to);
    const actorNorm = normalizeAddressToken(ev.actor);
    const isTicketTarget = /^t-\d+$/i.test(tNorm);
    const recipientMatch = matchRecipient(ev.to, {
      roleId: tNorm,
      actor: tNorm,
      sessionId: stripAtPrefix(targetFilter),
      ...isTicketTarget ? { ticketId: tNorm } : {}
    });
    if (toNorm !== tNorm && actorNorm !== tNorm && !recipientMatch) return false;
  }
  return true;
}
function createDialogueRouteHandler(deps) {
  return async ({ req, res, url }) => {
    const httpReq = req;
    const method = String(httpReq.method || "GET").toUpperCase();
    if (method === "GET") {
      const targetFilter = url.searchParams.get("target")?.trim() || "";
      const ticketFilter = url.searchParams.get("ticketId")?.trim().toLowerCase() || "";
      const rawLimit = Number(url.searchParams.get("limit") ?? "50");
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
      const items = deps.timeline.readAll().filter((ev) => matchesDialogueFilter(ev, targetFilter, ticketFilter)).slice(-limit);
      sendJson2(res, 200, { ok: true, items });
      return;
    }
    if (method !== "POST") {
      sendJson2(res, 405, { ok: false, error: `Method ${method} not allowed` });
      return;
    }
    let body;
    try {
      body = await readJsonBody(httpReq);
    } catch {
      sendJson2(res, 400, { ok: false, error: "\u975E\u6CD5 JSON \u8BF7\u6C42\u4F53" });
      return;
    }
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) {
      sendJson2(res, 400, { ok: false, error: "dialogue \u9700\u8981\u975E\u7A7A\u7684 message \u5185\u5BB9" });
      return;
    }
    const ticketId = typeof body.ticketId === "string" && body.ticketId.trim() ? body.ticketId.trim() : void 0;
    const urgent = typeof body.urgent === "boolean" ? body.urgent : void 0;
    const actor = typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "human";
    const normalizedTarget = normalizeTarget(body.target, ticketId);
    const data = {
      ...ticketId ? { ticketId } : {},
      ...urgent !== void 0 ? { urgent } : {},
      fromRole: actor
    };
    const event = deps.timeline.append({
      kind: "sync",
      topic: "dialogue.chat",
      actor,
      to: normalizedTarget,
      summary: message,
      data
    });
    deps.emit("agent.sync", {
      ...event,
      actor,
      fromRole: actor,
      to: normalizedTarget,
      topic: "dialogue.chat",
      message,
      ...ticketId ? { ticketId } : {},
      ...urgent !== void 0 ? { urgent } : {},
      data,
      ts: event.recordedAt
    });
    sendJson2(res, 200, {
      ok: true,
      target: normalizedTarget,
      ...ticketId ? { ticketId } : {},
      queued: true,
      seq: event.seq
    });
  };
}

// parts/session-orchestrator/engine.ts
import { isAbsolute as isAbsolute6, resolve as resolve11 } from "node:path";

// parts/session-orchestrator/state.ts
import {
  closeSync as closeSync4,
  copyFileSync,
  existsSync as existsSync19,
  futimesSync,
  mkdirSync as mkdirSync13,
  openSync as openSync4,
  readdirSync as readdirSync8,
  readFileSync as readFileSync16,
  renameSync as renameSync8,
  rmSync as rmSync5,
  statSync as statSync10,
  writeFileSync as writeFileSync10
} from "node:fs";
import { dirname as dirname8, join as join20 } from "node:path";

// parts/session-orchestrator/state-model.ts
function toSessionRecord(binding, sessionId, driverId) {
  return {
    roleId: binding.roleId,
    sessionId,
    ...driverId ?? binding.driverId ? { driverId: driverId ?? binding.driverId } : {},
    model: binding.model ? { ...binding.model } : null,
    ...binding.slotId ? { slotId: binding.slotId } : {},
    ...binding.slotDir ? { slotDir: binding.slotDir } : {},
    ...binding.status ? { status: binding.status } : {},
    ...binding.activeTicketId ? { activeTicketId: binding.activeTicketId } : {},
    ...binding.completedTickets ? { completedTickets: [...binding.completedTickets] } : {},
    ...binding.pendingQueue ? { pendingQueue: [...binding.pendingQueue] } : {}
  };
}
function normalizeModel(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return void 0;
  const raw2 = value;
  if (typeof raw2.model !== "string" || !raw2.model.trim()) return void 0;
  const model = { model: raw2.model.trim() };
  if (typeof raw2.provider === "string" && raw2.provider.trim()) model.provider = raw2.provider.trim();
  if (typeof raw2.reasoningEffort === "string" && raw2.reasoningEffort.trim()) {
    model.reasoningEffort = raw2.reasoningEffort.trim();
  }
  return model;
}
function stringArray2(value) {
  if (!Array.isArray(value)) return void 0;
  return value.filter((item) => typeof item === "string" && item.trim().length > 0);
}
function parseBinding(record) {
  if (typeof record.roleId !== "string" || !record.roleId.trim()) return void 0;
  if (typeof record.boundAt !== "string" || !record.boundAt.trim()) return void 0;
  const binding = {
    roleId: record.roleId.trim(),
    model: normalizeModel(record.model) ?? null,
    boundAt: record.boundAt
  };
  if (typeof record.driverId === "string" && record.driverId.trim()) binding.driverId = record.driverId.trim();
  if (typeof record.slotId === "string" && record.slotId.trim()) binding.slotId = record.slotId.trim();
  if (typeof record.slotDir === "string" && record.slotDir.trim()) binding.slotDir = record.slotDir.trim();
  if (record.status === "busy" || record.status === "idle") binding.status = record.status;
  if (typeof record.activeTicketId === "string" && record.activeTicketId.trim()) {
    binding.activeTicketId = record.activeTicketId.trim();
  }
  const completed = stringArray2(record.completedTickets);
  if (completed) binding.completedTickets = completed;
  const queue = stringArray2(record.pendingQueue);
  if (queue) binding.pendingQueue = queue;
  if (typeof record.lastCompletedAt === "string" && record.lastCompletedAt.trim()) {
    binding.lastCompletedAt = record.lastCompletedAt.trim();
  }
  if (typeof record.lastTitle === "string" && record.lastTitle.trim()) binding.lastTitle = record.lastTitle.trim();
  return binding;
}
function parseSessionState(raw2) {
  const sessions = {};
  const obj = raw2 && typeof raw2 === "object" && !Array.isArray(raw2) ? raw2 : void 0;
  const source = obj?.sessions;
  if (source && typeof source === "object" && !Array.isArray(source)) {
    for (const [sessionId, entry] of Object.entries(source)) {
      if (!sessionId.trim() || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const parsed = parseBinding(entry);
      if (parsed) sessions[sessionId] = parsed;
    }
  }
  const hostSessionId = typeof obj?.hostSessionId === "string" && obj.hostSessionId.trim() ? obj.hostSessionId.trim() : void 0;
  const hostAttached = obj?.hostAttached === true || Boolean(hostSessionId && sessions[hostSessionId]);
  const lastDreamAt = typeof obj?.lastDreamAt === "string" && obj.lastDreamAt.trim() ? obj.lastDreamAt.trim() : void 0;
  return {
    schemaVersion: 1,
    ...hostSessionId ? { hostSessionId } : {},
    ...hostAttached ? { hostAttached: true } : {},
    ...lastDreamAt ? { lastDreamAt } : {},
    sessions
  };
}
function timeOf(binding) {
  const value = Date.parse(binding.boundAt);
  return Number.isFinite(value) ? value : 0;
}

// parts/session-orchestrator/state.ts
var activeLockTokens = /* @__PURE__ */ new Set();
function isLockStale(lockPath) {
  const st = statSync10(lockPath);
  if (Date.now() - st.mtimeMs <= 6e4) return false;
  try {
    const content = readFileSync16(lockPath, "utf8").trim();
    const head2 = content.split(/\s+/)[0] ?? "";
    if (activeLockTokens.has(head2)) return false;
    const pid = Number(head2.split(":")[0]);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        const code = err?.code;
        if (code === "EPERM") return false;
      }
    }
  } catch {
  }
  return true;
}
var SessionStateStore = class {
  path;
  state = { schemaVersion: 1, sessions: {} };
  loaded = false;
  loadError;
  constructor(workspaceDir) {
    this.path = join20(workspaceDir, ".workbench", "sessions.json");
  }
  /** Read disk truth; a malformed file is reported but never fatal. */
  load(force = false) {
    if (this.loaded && !force) return this.state;
    this.loaded = true;
    this.loadError = void 0;
    if (!existsSync19(this.path)) {
      this.state = { schemaVersion: 1, sessions: {} };
      return this.state;
    }
    try {
      this.state = parseSessionState(JSON.parse(readFileSync16(this.path, "utf8").replace(/^\uFEFF/, "")));
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : String(error);
      this.state = { schemaVersion: 1, sessions: {} };
    }
    return this.state;
  }
  reload() {
    return this.load(true);
  }
  /** Cross-process workspace lock; refreshes live mtime and verifies ownership before release. */
  async withLock(work, timeoutMs = 4e3) {
    const lockPath = `${this.path}.lock`;
    mkdirSync13(dirname8(this.path), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    let fd;
    while (fd === void 0) {
      try {
        fd = openSync4(lockPath, "wx");
        writeFileSync10(fd, `${token} ${(/* @__PURE__ */ new Date()).toISOString()}
`, "utf8");
        activeLockTokens.add(token);
      } catch (error) {
        const code = error?.code;
        if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") throw error;
        try {
          if (isLockStale(lockPath)) rmSync5(lockPath, { force: true });
        } catch {
        }
        if (Date.now() >= deadline) {
          throw new Error(`\u83B7\u53D6\u4F1A\u8BDD\u72B6\u6001\u9501\u8D85\u65F6\uFF08${timeoutMs}ms\uFF09\uFF1A${lockPath}`);
        }
        await new Promise((res) => setTimeout(res, 15 + Math.floor(Math.random() * 25)));
      }
    }
    const heartbeat = setInterval(() => {
      if (fd === void 0) return;
      try {
        const now = /* @__PURE__ */ new Date();
        futimesSync(fd, now, now);
      } catch {
      }
    }, 15e3);
    heartbeat.unref?.();
    try {
      this.reload();
      return await work();
    } finally {
      clearInterval(heartbeat);
      activeLockTokens.delete(token);
      if (fd !== void 0) {
        try {
          closeSync4(fd);
        } catch {
        }
        try {
          if (readFileSync16(lockPath, "utf8").startsWith(`${token} `)) {
            rmSync5(lockPath, { force: true });
          }
        } catch {
        }
      }
    }
  }
  get error() {
    return this.loadError;
  }
  isHostAttached() {
    const s = this.load();
    return Boolean(s.hostAttached || s.hostSessionId);
  }
  getHostSessionId() {
    return this.load().hostSessionId;
  }
  getLastDreamAt() {
    return this.load().lastDreamAt;
  }
  setLastDreamAt(iso) {
    const state = this.load();
    state.lastDreamAt = iso;
  }
  setHostSession(sessionId) {
    const state = this.load();
    state.hostSessionId = sessionId;
    state.hostAttached = true;
  }
  snapshot() {
    return Object.fromEntries(
      Object.entries(this.load().sessions).map(([sessionId, binding]) => [
        sessionId,
        {
          ...binding,
          model: binding.model ? { ...binding.model } : null,
          ...binding.completedTickets ? { completedTickets: [...binding.completedTickets] } : {},
          ...binding.pendingQueue ? { pendingQueue: [...binding.pendingQueue] } : {}
        }
      ])
    );
  }
  getSession(sessionId) {
    return this.load().sessions[sessionId];
  }
  findForRole(roleId) {
    let active;
    for (const [sessionId, binding] of Object.entries(this.load().sessions)) {
      if (binding.roleId !== roleId) continue;
      if (!active || timeOf(binding) >= timeOf(active.binding)) active = { sessionId, binding };
    }
    return active;
  }
  listWorkers() {
    return Object.entries(this.load().sessions).filter(([, b]) => Boolean(b.slotId)).map(([sessionId, binding]) => ({ sessionId, binding }));
  }
  busyWorkers() {
    return this.listWorkers().filter(({ binding }) => binding.status === "busy");
  }
  nextSlotId(workspaceDir) {
    let max = 0;
    for (const { binding } of this.listWorkers()) {
      const m = /^slot-(\d+)$/.exec(binding.slotId ?? "");
      if (m) max = Math.max(max, Number(m[1]));
    }
    const wtRoot = join20(workspaceDir, ".worktrees");
    if (existsSync19(wtRoot)) {
      try {
        for (const name of readdirSync8(wtRoot)) {
          const m = /^slot-(\d+)$/.exec(name);
          if (m) max = Math.max(max, Number(m[1]));
        }
      } catch {
      }
    }
    return `slot-${max + 1}`;
  }
  findActiveWorkerForTicket(ticketId) {
    for (const entry of this.listWorkers()) {
      if (entry.binding.status === "busy" && entry.binding.activeTicketId === ticketId) return entry;
    }
    return void 0;
  }
  findWorkerByTicket(ticketId) {
    for (const entry of this.listWorkers()) {
      const b = entry.binding;
      if (b.activeTicketId === ticketId || b.completedTickets?.includes(ticketId) || b.pendingQueue?.includes(ticketId)) {
        return entry;
      }
    }
    return void 0;
  }
  findLastCompletedWorker(roleId, driverId) {
    const recency = (b) => {
      const doneAt = b.lastCompletedAt ? Date.parse(b.lastCompletedAt) : NaN;
      return Number.isFinite(doneAt) ? doneAt : timeOf(b);
    };
    const candidates = this.listWorkers().filter(
      ({ binding }) => (binding.completedTickets?.length ?? 0) > 0 && (!roleId || binding.roleId === roleId) && (!driverId || !binding.driverId || binding.driverId === driverId)
    ).sort((a, b) => {
      if (a.binding.status === "idle" && b.binding.status !== "idle") return -1;
      if (a.binding.status !== "idle" && b.binding.status === "idle") return 1;
      return recency(b.binding) - recency(a.binding);
    });
    return candidates[0];
  }
  bind(sessionId, roleId, model, extra = {}) {
    const state = this.load();
    const existing = state.sessions[sessionId];
    if (existing) {
      if (existing.roleId !== roleId) {
        throw new Error(`\u4F1A\u8BDD "${sessionId}" \u5DF2\u7ED1\u5B9A\u5230\u89D2\u8272 "${existing.roleId}"`);
      }
      return { binding: existing, created: false };
    }
    const binding = {
      roleId,
      model: model ? { ...model } : null,
      boundAt: (/* @__PURE__ */ new Date()).toISOString(),
      ...extra
    };
    state.sessions[sessionId] = binding;
    return { binding, created: true };
  }
  updateSession(sessionId, patch) {
    const existing = this.load().sessions[sessionId];
    if (!existing) return false;
    Object.assign(existing, patch);
    return true;
  }
  removeSession(sessionId) {
    const state = this.load();
    const existing = state.sessions[sessionId];
    if (!existing) return void 0;
    delete state.sessions[sessionId];
    return existing;
  }
  backfillModel(sessionId, model) {
    if (!model) return false;
    const existing = this.load().sessions[sessionId];
    if (!existing || existing.model !== null) return false;
    existing.model = { ...model };
    return true;
  }
  save() {
    const dir = dirname8(this.path);
    mkdirSync13(dir, { recursive: true });
    const temp = `${this.path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    const body = `${JSON.stringify(this.state, null, 2)}
`;
    const sab = new Int32Array(new SharedArrayBuffer(4));
    try {
      writeFileSync10(temp, body, { encoding: "utf8", flag: "wx" });
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          renameSync8(temp, this.path);
          return;
        } catch (err) {
          const code = err?.code;
          if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 5) {
            Atomics.wait(sab, 0, 0, 15 * (attempt + 1));
            continue;
          }
          if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
            copyFileSync(temp, this.path);
            rmSync5(temp, { force: true });
            return;
          }
          throw err;
        }
      }
    } catch (error) {
      rmSync5(temp, { force: true });
      throw error;
    }
  }
};

// parts/session-orchestrator/roles.ts
function uniq3(values) {
  return [...new Set([...values].map((value) => value.trim()).filter(Boolean))];
}
function lastDefined(chain, read) {
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const value = read(chain[index]);
    if (value !== void 0) return value;
  }
  return void 0;
}
function validateRoleShape(role) {
  if (!role || typeof role !== "object") throw new Error("Invalid role definition: expected an object.");
  const id = typeof role.id === "string" && role.id.trim() ? role.id : "<unknown>";
  if (!role.tools || typeof role.tools !== "object" || Array.isArray(role.tools)) {
    throw new Error(`Role "${id}" has an invalid or missing "tools" object.`);
  }
  if (!role.runtime || typeof role.runtime !== "object" || Array.isArray(role.runtime)) {
    throw new Error(`Role "${id}" has an invalid or missing "runtime" object.`);
  }
  if (!Array.isArray(role.rules)) {
    throw new Error(`Role "${id}" has an invalid or missing "rules" array.`);
  }
}
function mergeChain(chain) {
  for (const role of chain) validateRoleShape(role);
  const leaf = chain[chain.length - 1];
  const tools = {};
  const allow = uniq3(chain.flatMap((role) => role.tools.allow ?? []));
  const deny = uniq3(chain.flatMap((role) => role.tools.deny ?? []));
  if (allow.length > 0) tools.allow = allow;
  if (deny.length > 0) tools.deny = deny;
  const pythonRuntime = lastDefined(chain, (role) => role.tools.pythonRuntime);
  if (pythonRuntime !== void 0) tools.pythonRuntime = pythonRuntime;
  const runtime = { isolation: leaf.runtime.isolation };
  const preset = lastDefined(chain, (role) => role.runtime.preset);
  if (preset !== void 0) runtime.preset = preset;
  const preCheck = lastDefined(chain, (role) => role.runtime.preCheck);
  if (preCheck !== void 0) runtime.preCheck = [...preCheck];
  const driver = lastDefined(chain, (role) => role.runtime.driver);
  if (driver !== void 0) runtime.driver = driver;
  const model = lastDefined(chain, (role) => role.runtime.model);
  if (model !== void 0) runtime.model = { ...model };
  const mounts = uniq3(chain.flatMap((role) => role.knowledgeMounts ?? []));
  const steps = lastDefined(chain, (role) => role.workflowSteps);
  const resolved = {
    id: leaf.id,
    category: leaf.category,
    name: leaf.name,
    icon: leaf.icon,
    color: leaf.color,
    promptInjection: leaf.promptInjection,
    tools,
    runtime,
    rules: uniq3(chain.flatMap((role) => role.rules)).slice(0, 8),
    qaHint: leaf.qaHint
  };
  if (leaf.extends) resolved.extends = leaf.extends;
  if (mounts.length > 0) resolved.knowledgeMounts = mounts;
  if (steps !== void 0) resolved.workflowSteps = [...steps];
  return resolved;
}
function resolveRoleInheritance(roleId, roles) {
  const byId = new Map(roles.map((role) => [role.id, role]));
  let current = byId.get(roleId);
  if (!current) return void 0;
  const chain = [];
  const trail = [];
  const seen = /* @__PURE__ */ new Set();
  while (current) {
    if (seen.has(current.id)) {
      throw new Error(`Circular role inheritance: ${[...trail, current.id].join(" -> ")}`);
    }
    seen.add(current.id);
    trail.push(current.id);
    chain.unshift(current);
    if (!current.extends) break;
    const parentId = current.extends;
    const parent = byId.get(parentId);
    if (!parent) throw new Error(`Role "${current.id}" extends missing parent "${parentId}"`);
    current = parent;
  }
  return mergeChain(chain);
}

// parts/session-orchestrator/tickets.ts
import { existsSync as existsSync20, mkdirSync as mkdirSync14, readFileSync as readFileSync17, readdirSync as readdirSync9, renameSync as renameSync9, statSync as statSync11, writeFileSync as writeFileSync11 } from "node:fs";
import { dirname as dirname9, join as join21, relative as relative5 } from "node:path";
var SAFE_TICKET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
var COLUMNS = ["backlog", "in-progress", "in-review", "done"];
function readTicketMetaRecord(ticketDir) {
  try {
    const raw2 = JSON.parse(readFileSync17(join21(ticketDir, "meta.json"), "utf8"));
    return raw2 && typeof raw2 === "object" && !Array.isArray(raw2) ? raw2 : {};
  } catch {
    return {};
  }
}
function strField(rec, key) {
  const val = rec[key];
  return typeof val === "string" && val.trim() ? val.trim() : void 0;
}
function mtimeOf(path) {
  try {
    return String(statSync11(path).mtimeMs);
  } catch {
    return "missing";
  }
}
function mtimeMsOf(path) {
  try {
    return statSync11(path).mtimeMs;
  } catch {
    return void 0;
  }
}
function locateTicketDir(ticketsRoot, ticketId) {
  if (!SAFE_TICKET.test(ticketId)) return void 0;
  for (const column of COLUMNS) {
    const dir = join21(ticketsRoot, column, ticketId);
    if (existsSync20(dir) && statSync11(dir).isDirectory()) return { column, dir };
  }
  return void 0;
}
function updateTicketMeta(ticketsRoot, workspaceDir, ticketId, patch) {
  const found = locateTicketDir(ticketsRoot, ticketId);
  if (!found) return;
  const metaPath = join21(found.dir, "meta.json");
  const current = readTicketMetaRecord(found.dir);
  const next = {
    ...current,
    ...patch,
    ticketId,
    ticketPath: relative5(workspaceDir, join21(found.dir, "ticket.md")).replaceAll("\\", "/")
  };
  delete next.status;
  const temp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync11(temp, `${JSON.stringify(next, null, 2)}
`, "utf8");
  renameSync9(temp, metaPath);
}
function moveTicketToInProgress(ticketsRoot, workspaceDir, ticketId) {
  const src = join21(ticketsRoot, "backlog", ticketId);
  const dst = join21(ticketsRoot, "in-progress", ticketId);
  if (!existsSync20(src) || existsSync20(dst)) return false;
  mkdirSync14(dirname9(dst), { recursive: true });
  renameSync9(src, dst);
  updateTicketMeta(ticketsRoot, workspaceDir, ticketId, {});
  return true;
}
function moveTicketToBacklog(ticketsRoot, workspaceDir, ticketId) {
  const src = join21(ticketsRoot, "in-progress", ticketId);
  const dst = join21(ticketsRoot, "backlog", ticketId);
  if (!existsSync20(src) || existsSync20(dst)) return false;
  mkdirSync14(dirname9(dst), { recursive: true });
  renameSync9(src, dst);
  updateTicketMeta(ticketsRoot, workspaceDir, ticketId, {});
  return true;
}
function scanColumn(ticketsRoot, workspaceDir, column) {
  const dir = join21(ticketsRoot, column);
  let names;
  try {
    if (!existsSync20(dir) || !statSync11(dir).isDirectory()) return [];
    names = readdirSync9(dir);
  } catch {
    return [];
  }
  const tickets = [];
  for (const name of names.filter((entry) => SAFE_TICKET.test(entry)).sort()) {
    const ticketDir = join21(dir, name);
    try {
      if (!statSync11(ticketDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const ticketPath = join21(ticketDir, "ticket.md");
    if (column === "backlog" && (!existsSync20(ticketPath) || !existsSync20(join21(ticketDir, "meta.json")))) continue;
    const guidePath = join21(ticketDir, "usage-guide.md");
    const reviewMtime = column === "in-review" ? mtimeMsOf(join21(ticketDir, "review.md")) : void 0;
    const guideMtime = column === "in-review" ? mtimeMsOf(guidePath) : void 0;
    const meta = readTicketMetaRecord(ticketDir);
    const workDir = strField(meta, "workDir");
    const roleId = strField(meta, "roleId");
    const title = strField(meta, "title");
    const reuseFrom = strField(meta, "reuseFrom");
    const branch = strField(meta, "branch");
    const slotId = strField(meta, "slotId");
    const isolationDriver = strField(meta, "isolationDriver");
    const held = meta.held === true;
    const urgent = meta.urgent === true;
    const skipQa = meta.skipQa === true;
    const tier = strField(meta, "tier");
    const dependsOn = Array.isArray(meta.dependsOn) ? meta.dependsOn.filter((d) => typeof d === "string" && d.trim().length > 0).map((d) => d.trim()) : void 0;
    tickets.push({
      ticketId: name,
      ticketPath: relative5(workspaceDir, ticketPath).replaceAll("\\", "/"),
      usageGuidePath: column === "in-review" ? relative5(workspaceDir, guidePath).replaceAll("\\", "/") : "",
      ...roleId ? { roleId } : {},
      ...title ? { title } : {},
      ...reuseFrom ? { reuseFrom } : {},
      ...held ? { held: true } : {},
      ...urgent ? { urgent: true } : {},
      ...skipQa ? { skipQa: true } : {},
      ...tier ? { tier } : {},
      ...dependsOn?.length ? { dependsOn } : {},
      ...branch ? { branch } : {},
      ...slotId ? { slotId } : {},
      ...isolationDriver ? { isolationDriver } : {},
      ...workDir ? { workDir } : {},
      ...reviewMtime !== void 0 && (guideMtime === void 0 || reviewMtime >= guideMtime) ? { reviewFresh: true } : {},
      stamp: column === "backlog" ? `backlog:${mtimeOf(ticketPath)}:${reuseFrom ?? ""}:${held ? "1" : "0"}:${urgent ? "1" : "0"}:${dependsOn?.join(",") ?? ""}` : `${mtimeOf(ticketPath)}:${mtimeOf(guidePath)}`
    });
  }
  return tickets;
}
var scanReviewTickets = (ticketsRoot, workspaceDir) => scanColumn(ticketsRoot, workspaceDir, "in-review");
var scanBacklogTickets = (ticketsRoot, workspaceDir) => existsSync20(join21(workspaceDir, ".workbench", "paused")) ? [] : scanColumn(ticketsRoot, workspaceDir, "backlog");
function workerTicketMessage(tickets) {
  const lines = [
    "\u4F60\u6709\u65B0\u7684\u6D3E\u53D1\u5DE5\u5355\u5F85\u6267\u884C\uFF08\u5DE5\u5355\u5DF2\u81EA\u52A8\u7F6E\u5165 in-progress\uFF0C\u8BF7\u901A\u8BFB\u5DE5\u5355\u4E0E\u539F\u578B\u76F4\u94FE\uFF0C\u5728\u6240\u5C5E\u9694\u79BB\u5DE5\u4F5C\u533A\u5B8C\u6210\u5B9E\u73B0\u4E0E\u6821\u9A8C\u540E\u8C03 wb_submit \u4EA4\u5377\uFF0C\u5207\u52FF\u5411\u4EBA\u7C7B\u5F39\u7A97\u63D0\u95EE\uFF09\uFF1A"
  ];
  for (const ticket of tickets) {
    lines.push(`- ${ticket.ticketId}: ${ticket.ticketPath}${ticket.workDir ? `\uFF08\u9694\u79BB\u5DE5\u4F5C\u533A\uFF1A${ticket.workDir}\uFF09` : ""}`);
  }
  return lines.join("\n");
}
function reworkTicketMessage(ticketId, reason, workDir) {
  return [
    `\u5DE5\u5355 ${ticketId} \u5DF2\u9000\u56DE\u8FD4\u5DE5\uFF08\u8BF7\u7EE7\u7EED\u5728\u539F\u5DE5\u4F5C\u533A\u4FEE\u590D\u5E76\u91CD\u65B0\u8C03 wb_submit \u63D0\u4EA4\uFF09\uFF1A`,
    `- \u8FD4\u5DE5\u539F\u56E0\uFF1A${reason}`,
    ...workDir ? [`- \u9694\u79BB\u5DE5\u4F5C\u533A\uFF1A${workDir}`] : []
  ].join("\n");
}
function ticketMessage(tickets, dreamContext) {
  const lines = ["\u4EE5\u4E0B\u5DE5\u5355\u5DF2\u63D0\u4EA4\uFF0C\u8BF7\u6267\u884C\u9ED1\u76D2\u9A8C\u6536\u5E76\u8C03\u7528 wb_review \u63D0\u4EA4\u9A8C\u6536\u7ED3\u8BBA\uFF1A"];
  for (const ticket of tickets) {
    lines.push(`- ${ticket.ticketId}`);
    lines.push(`  \u5DE5\u5355\u6587\u6863\uFF1A${ticket.ticketPath}`);
    lines.push(`  \u4F7F\u7528\u8BF4\u660E\uFF1A${ticket.usageGuidePath}`);
    lines.push("  \u5B9A\u7A3F\u84DD\u56FE\uFF1A.workbench/blueprint.json");
    if (ticket.workDir) lines.push(`  \u5F85\u9A8C\u9694\u79BB\u5DE5\u4F5C\u533A\uFF08\u5408\u5165\u524D\u9A8C\u6536\uFF09\uFF1A${ticket.workDir}`);
  }
  if (dreamContext && dreamContext.trim()) {
    lines.push("");
    lines.push(dreamContext.trim());
  }
  lines.push("");
  lines.push("\u9A8C\u6536\u4E8C\u6B65\u6CD5\uFF1A\u2460 \u5148\u5728\u9694\u79BB\u5DE5\u4F5C\u533A\u771F\u673A\u9ED1\u76D2\u5B9E\u6D4B\u4EA7\u7269\u53EF\u7528\u6027\uFF1B\u2461 \u518D\u9605\u8BFB\u4E0A\u8FF0\u7EA0\u504F\u4E0E .workbench/blueprint.json\uFF0C\u628A\u53EF\u590D\u7528\u7ECF\u9A8C\u5199\u5165 wb_review(lesson)\uFF0C\u5E76\u5728 blueprintCheck \u8BF4\u660E\u662F\u5426\u6ED1\u5761\u6216\u7F3A\u5C11\u62FC\u56FE\u3002");
  return lines.join("\n");
}
function rolePrompt(role, tickets, extraSummary, dreamContext) {
  const blocks = [role.promptInjection];
  if (role.rules.length > 0) blocks.push(`\u89C4\u5219\uFF1A
${role.rules.map((rule) => `- ${rule}`).join("\n")}`);
  if (extraSummary) blocks.push(extraSummary);
  if (tickets.length > 0) blocks.push(ticketMessage(tickets, dreamContext));
  return blocks.join("\n\n");
}
function buildDiskRecoveryContext(workspaceDir, ticketsRoot, timeline) {
  let nodeCount = 0;
  const bpPath = resolveBlueprintPath(workspaceDir);
  if (existsSync20(bpPath)) {
    try {
      const bp = JSON.parse(readFileSync17(bpPath, "utf8"));
      if (Array.isArray(bp.nodes)) nodeCount = bp.nodes.length;
    } catch {
    }
  }
  const all = timeline.readAll();
  const closed = /* @__PURE__ */ new Set();
  for (const ev of all) {
    if (ev.supersedes) closed.add(ev.supersedes);
    if (typeof ev.data?.closedDraftId === "string" && ev.data.closedDraftId) closed.add(ev.data.closedDraftId);
  }
  const openDrafts = all.filter((ev) => ev.kind === "draft" && !closed.has(ev.id)).length;
  const counts = {};
  for (const col of COLUMNS) {
    const dir = join21(ticketsRoot, col);
    try {
      counts[col] = existsSync20(dir) && statSync11(dir).isDirectory() ? readdirSync9(dir).filter((name) => SAFE_TICKET.test(name)).length : 0;
    } catch {
      counts[col] = 0;
    }
  }
  return `\u78C1\u76D8\u771F\u503C\u6458\u8981\uFF1A\u5DF2\u5B9A\u7A3F\u84DD\u56FE\u8282\u70B9 ${nodeCount} \u4E2A\uFF0C\u672A\u5173\u95ED\u8349\u7A3F ${openDrafts} \u6761\uFF0C\u5DE5\u5355\u5206\u5E03 \u5F85\u6D3E=${counts.backlog} / \u65BD\u5DE5\u4E2D=${counts["in-progress"]} / \u5F85\u9A8C=${counts["in-review"]} / \u5DF2\u5B8C\u6210=${counts.done}\u3002`;
}

// parts/session-orchestrator/spawn.ts
function messageOf2(error) {
  return error instanceof Error ? error.message : String(error);
}
function failure(roleId, phase, message, driverId, sessionId, ticketId) {
  return {
    roleId,
    phase,
    message,
    ...driverId ? { driverId } : {},
    ...sessionId ? { sessionId } : {},
    ...ticketId ? { ticketId } : {}
  };
}
function resolveDriverTarget(roleId, ctx) {
  let role;
  try {
    role = resolveRoleInheritance(roleId, ctx.getRoles());
  } catch (error) {
    return { failure: failure(roleId, "role", messageOf2(error)) };
  }
  if (!role) return { failure: failure(roleId, "role", `\u89D2\u8272 "${roleId}" \u672A\u6CE8\u518C`) };
  const configuredDriver = role.runtime.driver;
  const driverId = typeof configuredDriver === "string" && configuredDriver.trim() ? configuredDriver.trim() : BUILTIN_DRIVER_ID;
  const driver = ctx.getRuntimes().find((candidate) => candidate.id === driverId);
  if (!driver) {
    return {
      failure: failure(roleId, "driver", `\u89D2\u8272 "${roleId}" \u6240\u9700\u7684\u8FD0\u884C\u65F6\u9A71\u52A8 "${driverId}" \u672A\u6CE8\u518C`, driverId)
    };
  }
  return { role, driver, driverId };
}
async function notifyTickets(driver, driverId, roleId, sessionId, tickets, timeoutMs, mode = "steer", kind = "qa", customMessage) {
  try {
    const body = customMessage ?? (kind === "worker" ? workerTicketMessage(tickets) : ticketMessage(tickets));
    const response = await withTimeout(
      driver.send(sessionId, body, mode),
      timeoutMs,
      () => `\u5411\u89D2\u8272 "${roleId}" \u53D1\u9001\u5DE5\u5355\u901A\u77E5\u8D85\u65F6\uFF08${timeoutMs}ms\uFF09`
    );
    if (response && response.accepted === false) {
      return failure(roleId, "notify", `\u8FD0\u884C\u65F6\u9A71\u52A8 "${driverId}" \u62D2\u7EDD\u63A5\u6536 ${roleId} \u7684\u5DE5\u5355\u901A\u77E5`, driverId, sessionId);
    }
    return void 0;
  } catch (error) {
    return failure(roleId, "notify", messageOf2(error), driverId, sessionId);
  }
}
async function spawnRoleSession(roleId, tickets, ctx, overrides = {}) {
  const target = resolveDriverTarget(roleId, ctx);
  if ("failure" in target) return { created: false, failures: [target.failure] };
  const { role, driver, driverId } = target;
  const model = normalizeModel(role.runtime.model) ?? ctx.hostModel();
  let available;
  try {
    available = await withTimeout(
      Promise.resolve(driver.isAvailable()),
      ctx.timeoutMs,
      () => `\u68C0\u6D4B\u8FD0\u884C\u65F6\u9A71\u52A8 "${driverId}" \u53EF\u7528\u6027\u8D85\u65F6\uFF08${ctx.timeoutMs}ms\uFF09`
    );
  } catch (error) {
    return { created: false, failures: [failure(roleId, "available", messageOf2(error), driverId)] };
  }
  if (!available) {
    return {
      created: false,
      failures: [failure(roleId, "available", `\u8FD0\u884C\u65F6\u9A71\u52A8 "${driverId}" \u5F53\u524D\u4E0D\u53EF\u7528\uFF08\u89D2\u8272 ${roleId}\uFF09`, driverId)]
    };
  }
  const tools = {};
  if (role.tools.allow?.length) tools.allow = [...role.tools.allow];
  if (role.tools.deny?.length) tools.deny = [...role.tools.deny];
  let bootMemory = "";
  if (ctx.getBootMemory) {
    try {
      const raw2 = (await ctx.getBootMemory()).trim();
      bootMemory = raw2.length <= 2e3 ? raw2 : `${raw2.slice(0, 1999)}\u2026`;
    } catch {
    }
  }
  const combinedExtra = [overrides.extraSummary?.trim(), bootMemory].filter(Boolean).join("\n\n") || void 0;
  let handle;
  try {
    handle = await withTimeout(
      driver.spawn({
        roleId,
        title: overrides.title ?? role.name,
        cwd: overrides.cwd ?? ctx.cwd,
        systemPrompt: rolePrompt(role, overrides.notifyKind === "worker" ? [] : tickets, combinedExtra),
        ...model ? { model: { ...model } } : {},
        ...Object.keys(tools).length > 0 ? { tools } : {}
      }),
      ctx.timeoutMs,
      () => `\u62C9\u8D77\u89D2\u8272 "${roleId}" \u8D85\u65F6\uFF08${ctx.timeoutMs}ms\uFF0C\u9A71\u52A8 ${driverId}\uFF09`
    );
  } catch (error) {
    return { created: false, failures: [failure(roleId, "spawn", messageOf2(error), driverId)] };
  }
  const sessionId = typeof handle?.sessionId === "string" ? handle.sessionId.trim() : "";
  if (!sessionId) {
    return {
      created: false,
      failures: [failure(roleId, "spawn", `\u8FD0\u884C\u65F6\u9A71\u52A8 "${driverId}" \u672A\u8FD4\u56DE\u6709\u6548 sessionId`, driverId)]
    };
  }
  let binding;
  let created;
  try {
    ({ binding, created } = ctx.bind(sessionId, roleId, model, { driverId, ...overrides.slotFields ?? {} }));
  } catch (error) {
    return { created: false, failures: [failure(roleId, "bind", messageOf2(error), driverId, sessionId)] };
  }
  const failures = [];
  if (created) {
    const saveError = ctx.save();
    if (saveError) failures.push(failure(roleId, "state", saveError, driverId, sessionId));
  }
  const record = {
    roleId: binding.roleId,
    sessionId,
    driverId,
    model: binding.model ? { ...binding.model } : null,
    ...binding.slotId ? { slotId: binding.slotId } : {},
    ...binding.slotDir ? { slotDir: binding.slotDir } : {},
    ...binding.status ? { status: binding.status } : {},
    ...binding.activeTicketId ? { activeTicketId: binding.activeTicketId } : {}
  };
  if (tickets.length > 0 && !overrides.skipNotify) {
    const sendTimeout = overrides.sendTimeoutMs ?? ctx.turnTimeoutMs ?? (ctx.timeoutMs > 0 && ctx.timeoutMs < 5e3 ? ctx.timeoutMs : 30 * 6e4);
    const deliveryFailure = await notifyTickets(
      driver,
      driverId,
      roleId,
      sessionId,
      tickets,
      sendTimeout,
      overrides.notifyMode ?? "steer",
      overrides.notifyKind ?? "qa",
      overrides.notifyMessage
    );
    if (deliveryFailure) failures.push(deliveryFailure);
  }
  return { record, created, failures };
}

// parts/session-orchestrator/coordinator-wake.ts
import { existsSync as existsSync21, readdirSync as readdirSync10, statSync as statSync12 } from "node:fs";
import { join as join22 } from "node:path";
var SAFE_TICKET2 = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function clipText(text3, max) {
  const flat = text3.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}\u2026`;
}
var clip3 = clipText;
function countBoardColumns(ticketsRoot) {
  const listIds = (col) => {
    const dir = join22(ticketsRoot, col);
    if (!existsSync21(dir)) return [];
    try {
      return readdirSync10(dir).filter((n) => SAFE_TICKET2.test(n) && statSync12(join22(dir, n)).isDirectory());
    } catch {
      return [];
    }
  };
  const doneIds = listIds("done");
  const doneSet = new Set(doneIds);
  const backlogIds = listIds("backlog");
  let held = 0;
  let waiting = 0;
  for (const id of backlogIds) {
    const meta = readTicketMetaRecord(join22(ticketsRoot, "backlog", id));
    if (meta.held === true) {
      held += 1;
      continue;
    }
    const deps = Array.isArray(meta.dependsOn) ? meta.dependsOn : [];
    if (deps.some((d) => typeof d === "string" && !doneSet.has(d))) waiting += 1;
  }
  return {
    backlog: backlogIds.length,
    held,
    waiting,
    inProgress: listIds("in-progress").length,
    inReview: listIds("in-review").length,
    done: doneIds.length
  };
}
async function emitAndDeliverWake(ctx, kind, urgency, fields, mode) {
  const sessionId = ctx.store.getHostSessionId();
  if (!sessionId) return false;
  try {
    ctx.emit?.("coordinator.wake", {
      event: "coordinator.wake",
      kind,
      urgency,
      sessionId,
      at: (/* @__PURE__ */ new Date()).toISOString(),
      ...fields
    });
  } catch {
  }
  if (sessionId.startsWith("external:")) return true;
  const target = resolveDriverTarget(ctx.coordinatorRoleId, { getRoles: ctx.getRoles, getRuntimes: ctx.getRuntimes });
  if ("failure" in target) return false;
  try {
    const res = await target.driver.send(sessionId, fields.summary, mode);
    if (res?.accepted !== false) return true;
  } catch {
    if (mode !== "steer") return false;
  }
  if (mode !== "steer") return false;
  try {
    const res = await target.driver.send(sessionId, fields.summary, "queue");
    return res?.accepted !== false;
  } catch {
    return false;
  }
}
async function wakeCoordinatorOnReview(payload, ctx) {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  const verdict = typeof rec.verdict === "string" ? rec.verdict.trim() : "";
  if (!ticketId || !verdict) return false;
  const evObj = rec.event && typeof rec.event === "object" ? rec.event : void 0;
  const eventId = typeof rec.id === "string" ? rec.id : typeof evObj?.id === "string" ? evObj.id : "";
  const dedupeKey = `${ticketId}:${verdict}:${eventId}`;
  if (ctx.wokenKeys.has(dedupeKey)) return false;
  const sessionId = ctx.store.getHostSessionId();
  if (!sessionId) return false;
  const moved = rec.moved === true;
  const colDir = moved ? "done" : "in-review";
  const meta = readTicketMetaRecord(join22(ctx.ticketsRoot, colDir, ticketId));
  const reworkCount = typeof meta.reworkCount === "number" ? meta.reworkCount : 0;
  const reviewPath = typeof rec.reviewPath === "string" && rec.reviewPath.trim() ? rec.reviewPath.trim() : `.workbench/tickets/${colDir}/${ticketId}/review.md`;
  const report = typeof rec.report === "string" ? clip3(rec.report, 240) : "\u89C1\u9A8C\u6536\u62A5\u544A\u6587\u4EF6";
  const bpCheck = typeof rec.blueprintCheck === "string" && rec.blueprintCheck.trim() ? clip3(rec.blueprintCheck, 200) : "\uFF08\u672A\u9644\u4E13\u9879\u84DD\u56FE\u6ED1\u5761\u8BF4\u660E\uFF09";
  const c = countBoardColumns(ctx.ticketsRoot);
  const allDone = c.backlog === 0 && c.inProgress === 0 && c.inReview === 0 && c.done > 0;
  const urgency = verdict === "pass" && moved ? allDone ? "milestone" : "info" : "attention";
  const verdictLine = verdict === "pass" && moved ? `${ticketId} \u2192 pass\uFF08\u5DF2\u5408\u5165\u4E3B\u5206\u652F\u5E76\u79FB\u5165 done\uFF09` : verdict === "pass" ? `${ticketId} \u2192 pass\uFF08\u6682\u7559 in-review\uFF09` : `${ticketId} \u2192 ${verdict}\uFF08${reworkCount > 0 ? `\u5DF2\u8FD4\u5DE5 ${reworkCount} \u6B21\uFF0C` : ""}\u7559\u5728 in-review\uFF09`;
  const body = [
    `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 QA \u9A8C\u6536\u56DE\u6267]`,
    `1. \u9A8C\u6536\u7ED3\u8BBA\uFF1A${verdictLine}`,
    `2. \u4F53\u9A8C\u4E0E\u95EE\u9898\u6458\u8981\uFF1A${report}\uFF08\u8BE6\u6587\uFF1A${reviewPath}\uFF09`,
    `3. \u84DD\u56FE\u6838\u67E5\u4E0E\u770B\u677F\u8FDB\u5C55\uFF1A${bpCheck}\uFF5C\u770B\u677F\uFF1A\u5F85\u6D3E ${c.backlog}\uFF08\u5F85\u5F00\u95F8 ${c.held}/\u7B49\u4F9D\u8D56 ${c.waiting}\uFF09\xB7 \u65BD\u5DE5 ${c.inProgress} \xB7 \u5F85\u9A8C ${c.inReview} \xB7 \u5B8C\u6210 ${c.done}`,
    `\u8BF7\u51B3\u5B9A\u7EE7\u7EED\u63A8\u8FDB\u4E0B\u4E00\u6A21\u5757\u3001\u8C03 wb_ticket(rework) \u8FD4\u5DE5\uFF0C\u6216\u9047\u9700\u4EBA\u7C7B\u62CD\u677F\u7684\u6B67\u4E49\u8C03 wb_ticket(defer) \u6512\u5165\u5F85\u88C1\u51B3\u6E05\u5355\u3002`
  ].join("\n").slice(0, 900);
  const ok = await emitAndDeliverWake(ctx, "qa.reviewed", urgency, { ticketId, verdict, moved, allDone, reviewPath, boardCounts: c, summary: body }, "queue");
  if (ok) ctx.wokenKeys.add(dedupeKey);
  return ok;
}
async function wakeCoordinatorOnConflict(payload, ctx) {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  if (!ticketId) return false;
  const detail = typeof rec.detail === "string" && rec.detail.trim() ? clip3(rec.detail, 320) : "\u4E3B\u5206\u652F\u81EA\u52A8\u5408\u5165\u51B2\u7A81\uFF0C\u5DE5\u5355\u4ECD\u505C\u7559\u5728 in-review\u3002";
  const msg = [
    `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u5408\u5E76\u51B2\u7A81\u963B\u65AD]`,
    `1. \u963B\u65AD\u5DE5\u5355\uFF1A${ticketId}\uFF08QA \u5DF2\u5224 pass\uFF0C\u4F46\u5B89\u5168\u5408\u5165\u4E3B\u5206\u652F\u53D1\u751F\u51B2\u7A81\uFF09`,
    `2. \u51B2\u7A81\u8BE6\u60C5\uFF1A${detail}`,
    `3. \u5EFA\u8BAE\u52A8\u4F5C\uFF1A\u8BF7\u8C03 wb_ticket(rework) \u8BA9\u539F\u6267\u884C\u4EE3\u7406\u5904\u7406\u51B2\u7A81\uFF0C\u6216\u8C03 wb_ticket(defer) \u4EA4\u7531\u4EBA\u7C7B\u88C1\u51B3\u3002`
  ].join("\n").slice(0, 900);
  return emitAndDeliverWake(ctx, "worktree.conflict", "attention", { ticketId, detail, summary: msg }, "queue");
}
async function wakeCoordinatorOnQuestionResolved(payload, ctx) {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload;
  const qid = typeof rec.questionId === "string" ? rec.questionId.trim() : "";
  const answer = typeof rec.answer === "string" ? rec.answer.trim() : "";
  if (!qid || !answer) return false;
  const question = typeof rec.question === "string" ? clip3(rec.question, 160) : "";
  const ticketId = typeof rec.ticketId === "string" && rec.ticketId.trim() ? rec.ticketId.trim() : "";
  const msg = [
    `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u4EBA\u7C7B\u88C1\u51B3\u5DF2\u4E0B\u8FBE | ${qid}]`,
    ...question ? [`\u95EE\u9898\uFF1A${question}`] : [],
    `\u88C1\u51B3\uFF1A${clip3(answer, 320)}`,
    ...ticketId ? [`\u5173\u8054\u5DE5\u5355\uFF1A${ticketId}`] : [],
    `\u8BF7\u7ACB\u5373\u6309\u6B64\u4EBA\u7C7B\u88C1\u51B3\u7EE7\u7EED\u63A8\u8FDB\uFF08\u6D3E\u5355\u3001\u5F00\u95F8\u3001\u8FD4\u5DE5\u6216\u8C03\u6574\u84DD\u56FE\uFF09\u3002`
  ].join("\n").slice(0, 900);
  return emitAndDeliverWake(ctx, "question.resolved", "attention", { questionId: qid, answer, ...ticketId ? { ticketId } : {}, summary: msg }, "steer");
}
async function wakeCoordinatorOnHumanSync(payload, ctx) {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload;
  const summary = (typeof rec.summary === "string" ? rec.summary : typeof rec.message === "string" ? rec.message : "").trim();
  if (!summary) return false;
  const actorRaw = typeof rec.actor === "string" ? rec.actor.trim() : "";
  const actor = actorRaw.toLowerCase();
  if (actor !== "user" && actor !== "human" && actor !== "ui") return false;
  const sessionId = ctx.store.getHostSessionId();
  if (!sessionId || actor === sessionId.toLowerCase()) return false;
  const to = typeof rec.to === "string" ? rec.to.trim().replace(/^@+/, "").toLowerCase() : "";
  if (to !== "coordinator" && to !== sessionId.toLowerCase()) return false;
  const topic = typeof rec.topic === "string" && rec.topic.trim() ? rec.topic.trim() : "feedback";
  if (topic === "dialogue.chat") return false;
  const key = `sync:${typeof rec.id === "string" ? rec.id : typeof rec.seq === "number" ? rec.seq : topic}:${clip3(summary, 40)}`;
  if (ctx.wokenKeys.has(key)) return false;
  const msg = `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u4EBA\u7C7B\u53CD\u9988 | ${topic}]
${clip3(summary, 500)}`;
  const ok = await emitAndDeliverWake(ctx, "human.feedback", "attention", {
    topic,
    actor: actorRaw || "user",
    ...typeof rec.seq === "number" ? { seq: rec.seq } : {},
    rawSummary: summary,
    summary: msg
  }, "queue");
  if (ok) ctx.wokenKeys.add(key);
  return ok;
}
async function wakeCoordinatorOnSessionFailure(failure2, ctx) {
  const sessionId = ctx.store.getHostSessionId();
  if (!sessionId) return false;
  const ticketId = typeof failure2.ticketId === "string" ? failure2.ticketId.trim() : "";
  const summary = clip3(
    `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u4F1A\u8BDD\u5931\u8D25] ${failure2.roleId} \u5728 ${failure2.phase} \u9636\u6BB5\u5931\u8D25${ticketId ? `\uFF08\u5DE5\u5355 ${ticketId}\uFF09` : ""}\uFF1A${failure2.message}`,
    900
  );
  const key = `session.failed:${failure2.roleId}:${failure2.phase}:${ticketId}:${clip3(failure2.message, 80)}`;
  if (ctx.wokenKeys.has(key)) return false;
  ctx.wokenKeys.add(key);
  const fields = {
    ...ticketId ? { ticketId } : {},
    roleId: failure2.roleId,
    phase: failure2.phase,
    ...failure2.driverId ? { driverId: failure2.driverId } : {},
    ...failure2.sessionId ? { failedSessionId: failure2.sessionId } : {},
    summary
  };
  if (failure2.roleId === ctx.coordinatorRoleId) {
    try {
      ctx.emit?.("coordinator.wake", {
        event: "coordinator.wake",
        kind: "session.failed",
        urgency: "attention",
        sessionId,
        at: (/* @__PURE__ */ new Date()).toISOString(),
        ...fields
      });
      return true;
    } catch {
      return false;
    }
  }
  return emitAndDeliverWake(ctx, "session.failed", "attention", fields, "queue");
}

// parts/session-orchestrator/fast-track.ts
import { join as join26, relative as relative8 } from "node:path";

// parts/session-orchestrator/worker-dispatch.ts
import { existsSync as existsSync22 } from "node:fs";
import { join as join23, relative as relative6 } from "node:path";

// parts/session-orchestrator/isolation.ts
async function prepareTicketWorkdir(ticket, role, workspaceDir, hooks, slotDir) {
  const isolation = (role.runtime.isolation || "none").trim();
  if (isolation === "none") {
    return { workDir: workspaceDir, driverId: "none" };
  }
  if (!hooks.length) {
    if (isolation === "git-worktree") {
      throw new Error(`\u5DE5\u5355 ${ticket.ticketId} \u8981\u6C42\u4F7F\u7528 git-worktree \u9694\u79BB\uFF0C\u4F46\u672A\u6302\u8F7D worktree-isolation \u9A71\u52A8`);
    }
    return { workDir: workspaceDir, driverId: "none" };
  }
  for (const hook of hooks) {
    const res = await hook({
      ticketId: ticket.ticketId,
      roleId: role.id,
      isolation,
      workspaceDir,
      ...slotDir ? { slotDir } : {},
      ...ticket.reuseFrom ? { reuseFrom: ticket.reuseFrom } : {}
    });
    if (res?.workDir) {
      return {
        workDir: res.workDir,
        driverId: res.driverId,
        ...res.branch ? { branch: res.branch } : {},
        ...res.cleanup ? { cleanup: res.cleanup } : {}
      };
    }
  }
  throw new Error(`\u5DE5\u5355 ${ticket.ticketId} \u672A\u80FD\u51C6\u5907 ${isolation} \u9694\u79BB\u5DE5\u4F5C\u533A`);
}

// parts/session-orchestrator/util.ts
function readString(config, key) {
  const value = config[key];
  return typeof value === "string" && value.trim() ? value.trim() : void 0;
}
function readNumber(config, key, fallback) {
  const value = config[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}
function messageOf3(error) {
  return error instanceof Error ? error.message : String(error);
}

// parts/session-orchestrator/worker-dispatch.ts
function notifyCoordinator(ctx, ticketId, summary) {
  try {
    ctx.timeline.append({
      kind: "sync",
      topic: ticketId,
      actor: "session-orchestrator",
      to: "coordinator",
      summary,
      data: { ticketId }
    });
  } catch {
  }
}
function recordErr(ctx, result, failure2) {
  result.failed.push(failure2);
  ctx.recordFailure(failure2);
}
async function deliverAndRollbackOnFailure(ticket, driver, driverId, roleId, sessionId, prepared, cleanupOnRollback, ctx, result) {
  const deliveredTicket = {
    ...ticket,
    ticketPath: relative6(ctx.workspaceDir, join23(ctx.ticketsRoot, "in-progress", ticket.ticketId, "ticket.md")).replaceAll("\\", "/"),
    workDir: prepared.workDir
  };
  let notifyFailure;
  try {
    notifyFailure = await notifyTickets(
      driver,
      driverId,
      roleId,
      sessionId,
      [deliveredTicket],
      ctx.turnTimeoutMs ?? ctx.spawnTimeoutMs,
      "steer",
      "worker"
    );
  } catch (error) {
    notifyFailure = { roleId, phase: "notify", driverId, sessionId, message: messageOf3(error) };
  }
  if (!notifyFailure) return true;
  moveTicketToBacklog(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId);
  updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId, {
    slotId: void 0,
    workerSessionId: void 0,
    workDir: void 0,
    branch: void 0,
    isolationDriver: void 0
  });
  if (cleanupOnRollback) {
    await driver.stop(sessionId).catch(() => {
    });
    ctx.store.removeSession(sessionId);
    await prepared.cleanup?.().catch(() => {
    });
  } else {
    ctx.store.updateSession(sessionId, { status: "idle", activeTicketId: void 0 });
  }
  ctx.save();
  recordErr(ctx, result, { ...notifyFailure, ticketId: ticket.ticketId });
  return false;
}
async function settleDispatchedTurn(ctx, driverId, sessionId, ticketId) {
  if (!ctx.onWorkerTurnSettled) return;
  const hostTurn = ctx.getHostSessionTurnState?.(sessionId) ?? "unknown";
  if (hostTurn === "idle" || hostTurn === "unknown" && driverId !== BUILTIN_DRIVER_ID) {
    await ctx.onWorkerTurnSettled({ sessionId, ticketId, turnStamp: `dispatch-${Date.now()}` });
  }
}
async function reuseWorkerSlot(ticket, role, driver, driverId, prior, ctx, result) {
  if (prior.binding.status === "busy") {
    const queue = [...prior.binding.pendingQueue ?? []];
    if (!queue.includes(ticket.ticketId)) {
      queue.push(ticket.ticketId);
      ctx.store.updateSession(prior.sessionId, { pendingQueue: queue });
      ctx.save();
      try {
        ctx.timeline.append({
          kind: "system",
          topic: ticket.ticketId,
          actor: "session-orchestrator",
          summary: `\u5DE5\u5355 ${ticket.ticketId} \u5DF2\u6392\u5165\u69FD\u4F4D ${prior.binding.slotId}\uFF08\u4F1A\u8BDD ${prior.sessionId}\uFF09\u7684\u7EED\u5355\u961F\u5217`,
          data: { ticketId: ticket.ticketId, sessionId: prior.sessionId, slotId: prior.binding.slotId }
        });
      } catch {
      }
    }
    (result.queued ??= []).push(ticket.ticketId);
    return;
  }
  if (ctx.maxConcurrentWorkers > 0 && ctx.store.busyWorkers().length >= ctx.maxConcurrentWorkers) {
    (result.queued ??= []).push(ticket.ticketId);
    return;
  }
  let available = false;
  try {
    available = await Promise.resolve(driver.isAvailable());
  } catch (error) {
    recordErr(ctx, result, { roleId: role.id, phase: "available", message: messageOf3(error), driverId, ticketId: ticket.ticketId });
    return;
  }
  if (!available) {
    recordErr(ctx, result, {
      roleId: role.id,
      phase: "available",
      message: `\u8FD0\u884C\u65F6\u9A71\u52A8 "${driverId}" \u5F53\u524D\u4E0D\u53EF\u7528\uFF08\u89D2\u8272 ${role.id}\uFF09`,
      driverId,
      ticketId: ticket.ticketId
    });
    return;
  }
  let prepared;
  try {
    prepared = await prepareTicketWorkdir(ticket, role, ctx.workspaceDir, ctx.getWorkerPrepHooks(), prior.binding.slotDir);
  } catch (error) {
    const msg = messageOf3(error);
    recordErr(ctx, result, { roleId: role.id, phase: "isolation", message: msg, ticketId: ticket.ticketId });
    notifyCoordinator(ctx, ticket.ticketId, `\u5DE5\u5355 ${ticket.ticketId} \u69FD\u4F4D\u91CD\u6302\u8F7D\u5931\u8D25\uFF1A${msg}`);
    return;
  }
  updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId, {
    workDir: prepared.workDir,
    isolationDriver: prepared.driverId,
    slotId: prior.binding.slotId,
    workerSessionId: prior.sessionId,
    ...prepared.branch ? { branch: prepared.branch } : {}
  });
  moveTicketToInProgress(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId);
  ctx.store.updateSession(prior.sessionId, {
    status: "busy",
    activeTicketId: ticket.ticketId,
    driverId,
    ...ticket.title ? { lastTitle: ticket.title } : {}
  });
  ctx.save();
  const ok = await deliverAndRollbackOnFailure(ticket, driver, driverId, role.id, prior.sessionId, prepared, false, ctx, result);
  if (ok) {
    result.notified.push(ticket.ticketId);
    await settleDispatchedTurn(ctx, driverId, prior.sessionId, ticket.ticketId);
  }
}
async function dispatchBacklogTicket(ticket, ctx, result) {
  if (ticket.held) {
    (result.held ??= []).push(ticket.ticketId);
    return;
  }
  const unmet = (ticket.dependsOn ?? []).filter((dep) => !existsSync22(join23(ctx.ticketsRoot, "done", dep)));
  if (unmet.length > 0) {
    (result.waiting ??= []).push(ticket.ticketId);
    return;
  }
  const roleId = ticket.roleId || ctx.workerRoleId;
  const target = resolveDriverTarget(roleId, { getRoles: ctx.getRoles, getRuntimes: ctx.getRuntimes });
  if ("failure" in target) {
    recordErr(ctx, result, { ...target.failure, ticketId: ticket.ticketId });
    return;
  }
  const { role, driver, driverId } = target;
  const effectiveModel = normalizeModel(role.runtime.model) ?? ctx.hostModel?.();
  const gateCheck = ctx.offpeakGate?.checkTicket(ticket, effectiveModel, roleId);
  if (gateCheck?.deferred) {
    (result.deferredOffpeak ??= []).push(ticket.ticketId);
    return;
  }
  const reuseFrom = ticket.reuseFrom?.trim();
  if (reuseFrom) {
    const prior = reuseFrom === "last" ? ctx.store.findLastCompletedWorker(roleId, driverId) : ctx.store.findWorkerByTicket(reuseFrom);
    if (!prior) {
      if (reuseFrom !== "last") {
        const msg = `\u672A\u627E\u5230\u524D\u5E8F\u5DE5\u5355 "${reuseFrom}" \u5BF9\u5E94\u7684\u6267\u884C\u4EE3\u7406\u69FD\u4F4D\u8BB0\u5F55\uFF0C\u65E0\u6CD5\u590D\u7528\u4E0A\u4E0B\u6587`;
        recordErr(ctx, result, { roleId, phase: "bind", message: msg, ticketId: ticket.ticketId });
        notifyCoordinator(ctx, ticket.ticketId, msg);
        return;
      }
    } else if (prior.binding.roleId !== roleId) {
      const msg = `\u524D\u5E8F\u5DE5\u5355 "${reuseFrom}" \u7ED1\u5B9A\u89D2\u8272\u4E3A "${prior.binding.roleId}"\uFF0C\u4E0E "${roleId}" \u4E0D\u5339\u914D\uFF0C\u7981\u6B62\u8DE8\u89D2\u8272\u590D\u7528`;
      recordErr(ctx, result, { roleId, phase: "bind", message: msg, ticketId: ticket.ticketId });
      notifyCoordinator(ctx, ticket.ticketId, msg);
      return;
    } else if (prior.binding.driverId && prior.binding.driverId !== driverId) {
      const msg = `\u524D\u5E8F\u5DE5\u5355 "${reuseFrom}" \u7ED1\u5B9A\u9A71\u52A8\u4E3A "${prior.binding.driverId}"\uFF0C\u4E0E "${driverId}" \u4E0D\u5339\u914D\uFF0C\u7981\u6B62\u8DE8\u9A71\u52A8\u590D\u7528`;
      recordErr(ctx, result, { roleId, phase: "bind", message: msg, driverId, ticketId: ticket.ticketId });
      notifyCoordinator(ctx, ticket.ticketId, msg);
      return;
    } else {
      await reuseWorkerSlot(ticket, role, driver, driverId, prior, ctx, result);
      return;
    }
  }
  if (ctx.maxConcurrentWorkers > 0 && ctx.store.busyWorkers().length >= ctx.maxConcurrentWorkers) {
    (result.queued ??= []).push(ticket.ticketId);
    return;
  }
  let available = false;
  try {
    available = await Promise.resolve(driver.isAvailable());
  } catch (error) {
    recordErr(ctx, result, { roleId, phase: "available", message: messageOf3(error), driverId, ticketId: ticket.ticketId });
    return;
  }
  if (!available) {
    recordErr(ctx, result, {
      roleId,
      phase: "available",
      message: `\u8FD0\u884C\u65F6\u9A71\u52A8 "${driverId}" \u5F53\u524D\u4E0D\u53EF\u7528\uFF08\u89D2\u8272 ${roleId}\uFF09`,
      driverId,
      ticketId: ticket.ticketId
    });
    return;
  }
  const slotId = ctx.store.nextSlotId(ctx.workspaceDir);
  const slotDir = join23(ctx.workspaceDir, ".worktrees", slotId);
  let prepared;
  try {
    prepared = await prepareTicketWorkdir(ticket, role, ctx.workspaceDir, ctx.getWorkerPrepHooks(), slotDir);
  } catch (error) {
    const msg = messageOf3(error);
    recordErr(ctx, result, { roleId, phase: "isolation", message: msg, ticketId: ticket.ticketId });
    notifyCoordinator(ctx, ticket.ticketId, `\u5DE5\u5355 ${ticket.ticketId} \u521B\u5EFA\u9694\u79BB\u5DE5\u4F5C\u533A\u5931\u8D25\uFF1A${msg}`);
    return;
  }
  const spawnCwd = prepared.driverId === "none" ? ctx.cwd : prepared.workDir;
  const outcome = await spawnRoleSession(roleId, [ticket], ctx.spawnContext(), {
    cwd: spawnCwd,
    title: `${role.name} \xB7 ${ticket.ticketId}`,
    notifyKind: "worker",
    skipNotify: true,
    slotFields: {
      driverId,
      slotId,
      slotDir: prepared.driverId === "none" ? ctx.cwd : slotDir,
      status: "busy",
      activeTicketId: ticket.ticketId,
      completedTickets: [],
      pendingQueue: [],
      ...ticket.title ? { lastTitle: ticket.title } : {}
    }
  });
  for (const failure2 of outcome.failures) recordErr(ctx, result, { ...failure2, ticketId: ticket.ticketId });
  if (!outcome.record) {
    await prepared.cleanup?.().catch(() => {
    });
    return;
  }
  if (outcome.created) ctx.announceSpawn(outcome.record, `slot:${slotId}`);
  result.spawned.push(outcome.record);
  updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId, {
    workDir: prepared.workDir,
    isolationDriver: prepared.driverId,
    slotId,
    workerSessionId: outcome.record.sessionId,
    ...prepared.branch ? { branch: prepared.branch } : {}
  });
  moveTicketToInProgress(ctx.ticketsRoot, ctx.workspaceDir, ticket.ticketId);
  const ok = await deliverAndRollbackOnFailure(ticket, driver, driverId, roleId, outcome.record.sessionId, prepared, true, ctx, result);
  if (ok) {
    result.notified.push(ticket.ticketId);
    await settleDispatchedTurn(ctx, driverId, outcome.record.sessionId, ticket.ticketId);
  } else {
    const idx = result.spawned.findIndex((r) => r.sessionId === outcome.record?.sessionId);
    if (idx >= 0) result.spawned.splice(idx, 1);
  }
}

// parts/session-orchestrator/worker-lifecycle.ts
import { existsSync as existsSync24, rmSync as rmSync6 } from "node:fs";
import { join as join25, relative as relative7 } from "node:path";

// parts/session-orchestrator/dream-context.ts
import { existsSync as existsSync23, readFileSync as readFileSync18 } from "node:fs";
import { join as join24 } from "node:path";
var MAX_DREAM_CHARS = 2500;
var APPEND_LINE_RE = /^\[[^\]]+\|\s*\d{4}-\d{2}-\d{2}T[^\]]+\]\s*.+$/;
function readTicketAppends(ticketDir) {
  const file = join24(ticketDir, "ticket.md");
  if (!existsSync23(file)) return [];
  try {
    return readFileSync18(file, "utf8").split(/\r?\n/).filter((line) => APPEND_LINE_RE.test(line.trim())).slice(-8);
  } catch {
    return [];
  }
}
async function assembleDreamContext(tickets, ctx) {
  const sinceIso = ctx.store.getLastDreamAt();
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
  const sections = [];
  const appendLines = [];
  for (const t of tickets) {
    const located = locateTicketDir(ctx.ticketsRoot, t.ticketId);
    if (!located) continue;
    for (const line of readTicketAppends(located.dir)) {
      appendLines.push(`- ${t.ticketId}: ${line}`);
    }
  }
  if (appendLines.length > 0) {
    sections.push(`\u672C\u5355\u4EBA\u7C7B\u5B9E\u65F6\u8FFD\u52A0\u8BB0\u5F55\uFF1A
${appendLines.join("\n")}`);
  }
  const timelineNotes = ctx.timeline.readAll().filter((ev) => {
    if (ev.kind !== "decision" && ev.topic !== "intervene") return false;
    const ms = Date.parse(ev.recordedAt);
    return !sinceMs || Number.isFinite(ms) && ms > sinceMs;
  }).slice(-10).map((ev) => `- [${ev.kind}] ${ev.summary}`);
  if (timelineNotes.length > 0) {
    sections.push(`\u81EA\u4E0A\u6B21\u9A8C\u6536\u4EE5\u6765\u7684\u51B3\u7B56\u4E0E\u7EA0\u504F\uFF08timeline\uFF09\uFF1A
${timelineNotes.join("\n")}`);
  }
  const hostSessionId = ctx.store.getHostSessionId();
  if (hostSessionId && ctx.readHumanMessages) {
    try {
      const msgs = await ctx.readHumanMessages(hostSessionId, sinceIso, 1400);
      if (Array.isArray(msgs) && msgs.length > 0) {
        const formatted = msgs.slice(-8).map((m) => `- (${m.at}) ${m.text}`).join("\n");
        sections.push(`\u4E3B\u63A7\u4F1A\u8BDD\u4EBA\u7C7B\u539F\u8BDD\u589E\u91CF\uFF08\u4F9B\u63D0\u70BC\u901A\u7528\u6559\u8BAD\u3001\u5254\u9664\u201C\u7EE7\u7EED/\u597D\u201D\u7B49\u77ED\u8BCD\uFF09\uFF1A
${formatted}`);
      }
    } catch {
    }
  }
  if (sections.length === 0) return "";
  const joined = `\u3010QA \u505A\u68A6\u7D20\u6750\u5305\uFF08Dream Context\uFF09\u3011
${sections.join("\n\n")}`;
  return joined.length <= MAX_DREAM_CHARS ? joined : `${joined.slice(0, MAX_DREAM_CHARS - 1)}\u2026`;
}

// parts/session-orchestrator/worker-lifecycle.ts
async function handleTicketRework(ticketId, reason, ctx, result) {
  const located = locateTicketDir(ctx.ticketsRoot, ticketId);
  if (!located) return;
  if (located.column === "done") {
    const msg = `\u5DE5\u5355 ${ticketId} \u5DF2\u5B8C\u6210\u5E76\u5F52\u6863\u5728 done/\uFF0C\u7981\u6B62\u76F4\u63A5\u8FD4\u5DE5`;
    recordErr(ctx, result, { roleId: ctx.workerRoleId, phase: "bind", message: msg, ticketId });
    notifyCoordinator(ctx, ticketId, msg);
    return;
  }
  const meta = readTicketMetaRecord(located.dir);
  const worker = ctx.store.findWorkerByTicket(ticketId);
  if (!worker) return;
  if (worker.binding.status === "busy" && worker.binding.activeTicketId && worker.binding.activeTicketId !== ticketId) {
    const queue = [...worker.binding.pendingQueue ?? []];
    if (!queue.includes(ticketId)) {
      queue.push(ticketId);
      ctx.store.updateSession(worker.sessionId, { pendingQueue: queue });
      ctx.save();
    }
    (result.queued ??= []).push(ticketId);
    return;
  }
  rmSync6(join25(located.dir, "review.md"), { force: true });
  const roleId = worker.binding.roleId || ctx.workerRoleId;
  const target = resolveDriverTarget(roleId, { getRoles: ctx.getRoles, getRuntimes: ctx.getRuntimes });
  if ("failure" in target) {
    recordErr(ctx, result, { ...target.failure, ticketId });
    return;
  }
  let workDir = typeof meta.workDir === "string" && meta.workDir.trim() ? meta.workDir.trim() : worker.binding.slotDir;
  if (target.role.runtime.isolation !== "none" && worker.binding.slotDir && (!workDir || !existsSync24(workDir))) {
    try {
      const prepared = await prepareTicketWorkdir(
        {
          ticketId,
          ticketPath: relative7(ctx.workspaceDir, join25(located.dir, "ticket.md")).replaceAll("\\", "/"),
          usageGuidePath: "",
          roleId,
          stamp: "rework"
        },
        target.role,
        ctx.workspaceDir,
        ctx.getWorkerPrepHooks(),
        worker.binding.slotDir
      );
      workDir = prepared.workDir;
      updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticketId, {
        workDir: prepared.workDir,
        isolationDriver: prepared.driverId,
        slotId: worker.binding.slotId,
        ...prepared.branch ? { branch: prepared.branch } : {}
      });
    } catch (error) {
      const msg = messageOf3(error);
      recordErr(ctx, result, { roleId, phase: "isolation", message: msg, ticketId });
      notifyCoordinator(ctx, ticketId, `\u5DE5\u5355 ${ticketId} \u8FD4\u5DE5\u91CD\u6302\u8F7D\u9694\u79BB\u5DE5\u4F5C\u533A\u5931\u8D25\uFF1A${msg}`);
      return;
    }
  }
  const completed = (worker.binding.completedTickets ?? []).filter((id) => id !== ticketId);
  ctx.store.updateSession(worker.sessionId, {
    status: "busy",
    activeTicketId: ticketId,
    completedTickets: completed
  });
  ctx.save();
  const failure2 = await notifyTickets(
    target.driver,
    target.driverId,
    roleId,
    worker.sessionId,
    [],
    ctx.turnTimeoutMs ?? ctx.spawnTimeoutMs,
    "steer",
    "worker",
    reworkTicketMessage(ticketId, reason, workDir)
  );
  if (failure2) {
    ctx.store.updateSession(worker.sessionId, { status: "idle", activeTicketId: void 0 });
    ctx.save();
    recordErr(ctx, result, { ...failure2, ticketId });
    return;
  }
  result.notified.push(ticketId);
  if (ctx.onWorkerTurnSettled) {
    const hostTurn = ctx.getHostSessionTurnState?.(worker.sessionId) ?? "unknown";
    if (hostTurn === "idle" || hostTurn === "unknown" && target.driverId !== BUILTIN_DRIVER_ID) {
      await ctx.onWorkerTurnSettled({ sessionId: worker.sessionId, ticketId, turnStamp: `rework-${Date.now()}` });
    }
  }
}
async function releaseWorkerSlotForTicket(ticketId, ctx, result) {
  const worker = ctx.store.findActiveWorkerForTicket(ticketId);
  if (!worker) return;
  const completed = [...worker.binding.completedTickets ?? []];
  if (!completed.includes(ticketId)) completed.push(ticketId);
  const queue = [...worker.binding.pendingQueue ?? []];
  const nextTicketId = queue.shift();
  ctx.store.updateSession(worker.sessionId, {
    status: "idle",
    activeTicketId: void 0,
    completedTickets: completed,
    lastCompletedAt: (/* @__PURE__ */ new Date()).toISOString(),
    pendingQueue: queue
  });
  ctx.save();
  if (nextTicketId) {
    const nextTicket = scanBacklogTickets(ctx.ticketsRoot, ctx.workspaceDir).find((t) => t.ticketId === nextTicketId);
    if (nextTicket) {
      await dispatchBacklogTicket(nextTicket, ctx, result);
    }
  }
}
async function completeReviewedTicket(rec, ctx, result, drainBacklog) {
  ctx.store.setLastDreamAt((/* @__PURE__ */ new Date()).toISOString());
  ctx.save();
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  const verdict = typeof rec.verdict === "string" ? rec.verdict.trim() : "";
  if (verdict !== "pass" || rec.conflict === true || !ticketId) return;
  const located = locateTicketDir(ctx.ticketsRoot, ticketId);
  const meta = located ? readTicketMetaRecord(located.dir) : {};
  const driver = typeof meta.isolationDriver === "string" ? meta.isolationDriver.trim() : "";
  const workDir = typeof meta.workDir === "string" ? meta.workDir.trim() : "";
  const hasWorktree = Boolean(workDir && workDir !== ctx.workspaceDir && driver !== "none");
  if (hasWorktree && located?.column !== "done") return;
  await releaseWorkerSlotForTicket(ticketId, ctx, result);
  const drained = await drainBacklog();
  result.spawned.push(...drained.spawned);
  result.notified.push(...drained.notified);
  result.failed.push(...drained.failed);
  if (drained.qaSessionId) result.qaSessionId = drained.qaSessionId;
}
async function syncQaReviewTickets(ctx, qaState, result) {
  const tickets = scanReviewTickets(ctx.ticketsRoot, ctx.workspaceDir).filter((t) => t.reviewFresh !== true);
  if (tickets.length === 0) return;
  const active = ctx.store.findForRole(qaState.qaRoleId);
  if (!active) {
    const recovery = buildDiskRecoveryContext(ctx.workspaceDir, ctx.ticketsRoot, ctx.timeline);
    const dreamContext2 = await assembleDreamContext(tickets, ctx);
    const outcome = await spawnRoleSession(qaState.qaRoleId, tickets, ctx.spawnContext(), {
      extraSummary: recovery,
      notifyMode: "queue",
      notifyMessage: ticketMessage(tickets, dreamContext2)
    });
    if (outcome.record) {
      result.spawned.push(outcome.record);
      result.qaSessionId = outcome.record.sessionId;
      qaState.lastQaFailure = "";
      if (outcome.created) ctx.announceSpawn(outcome.record, "lazy-qa");
      if (!outcome.failures.some((f) => f.phase === "notify")) {
        result.notified.push(...tickets.map((t) => t.ticketId));
        for (const t of tickets) qaState.notified.set(t.ticketId, t.stamp);
      }
    }
    for (const failure3 of outcome.failures) {
      result.failed.push(failure3);
      const signature = `${failure3.phase}|${failure3.driverId ?? ""}|${failure3.message}`;
      if (qaState.lastQaFailure !== signature) {
        qaState.lastQaFailure = signature;
        ctx.recordFailure(failure3);
      }
    }
    return;
  }
  result.qaSessionId = active.sessionId;
  const pending = tickets.filter((ticket) => qaState.notified.get(ticket.ticketId) !== ticket.stamp);
  if (pending.length === 0) return;
  const target = resolveDriverTarget(qaState.qaRoleId, {
    getRoles: ctx.getRoles,
    getRuntimes: ctx.getRuntimes
  });
  if ("failure" in target) {
    recordErr(ctx, result, target.failure);
    return;
  }
  const dreamContext = await assembleDreamContext(pending, ctx);
  const failure2 = await notifyTickets(
    target.driver,
    target.driverId,
    qaState.qaRoleId,
    active.sessionId,
    pending,
    ctx.turnTimeoutMs ?? ctx.spawnTimeoutMs,
    "queue",
    "qa",
    ticketMessage(pending, dreamContext)
  );
  if (failure2) {
    recordErr(ctx, result, failure2);
    return;
  }
  result.notified.push(...pending.map((ticket) => ticket.ticketId));
  for (const ticket of pending) qaState.notified.set(ticket.ticketId, ticket.stamp);
}

// parts/session-orchestrator/fast-track.ts
async function pauseWorkerForOffPeak(sessionId, roleId, ticketId, dctx, recordBound) {
  const preCheck = locateTicketDir(dctx.ticketsRoot, ticketId);
  if (!preCheck || preCheck.column !== "in-progress") return;
  const target = resolveDriverTarget(roleId, { getRoles: dctx.getRoles, getRuntimes: dctx.getRuntimes });
  if (!("failure" in target)) await target.driver.stop(sessionId).catch(() => {
  });
  const postCheck = locateTicketDir(dctx.ticketsRoot, ticketId);
  if (!postCheck || postCheck.column !== "in-progress") return;
  if (!moveTicketToBacklog(dctx.ticketsRoot, dctx.workspaceDir, ticketId)) return;
  const binding = dctx.store.getSession(sessionId);
  if (binding) {
    const completed = [...binding.completedTickets ?? []];
    if (!completed.includes(ticketId)) completed.push(ticketId);
    dctx.store.updateSession(sessionId, {
      status: "idle",
      activeTicketId: void 0,
      completedTickets: completed,
      lastCompletedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    dctx.save();
  }
  updateTicketMeta(dctx.ticketsRoot, dctx.workspaceDir, ticketId, { reuseFrom: ticketId, offpeakPaused: true });
  recordBound({ sessionId, roleId, ticketId, offpeakPaused: true }, `\u5CF0\u65F6\u5B89\u5168\u6682\u505C ${ticketId}\uFF0C\u4E0B\u4E2A\u8C37\u65F6\u5C06\u4ECE\u539F\u69FD\u4F4D\u70ED\u7EED\u8DD1`);
}
async function wakeCoordinatorOnFastTrackDone(payload, ctx) {
  if (!payload || typeof payload !== "object") return false;
  const rec = payload;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  if (!ticketId) return false;
  const dedupeKey = `ticket.completed:${ticketId}`;
  if (ctx.wokenKeys.has(dedupeKey)) return false;
  const title = typeof rec.title === "string" && rec.title.trim() ? clipText(rec.title, 80) : ticketId;
  const rawConclusion = typeof rec.conclusion === "string" ? rec.conclusion : "";
  const conclusion = rawConclusion.trim() ? clipText(rawConclusion, 520) : "\u5DF2\u5B8C\u6210\u63D0\u7EAF\u7ED3\u5355\uFF08\u8BE6\u60C5\u89C1 usage-guide.md\uFF09\u3002";
  const usageGuidePath = typeof rec.usageGuidePath === "string" && rec.usageGuidePath.trim() ? rec.usageGuidePath.trim() : `.workbench/tickets/done/${ticketId}/usage-guide.md`;
  const body = [
    `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u514D\u68C0\u5FEB\u7ED3\u5F52\u6863 | ${ticketId}]`,
    `1. \u4E8B\u9879\uFF1A${title}\uFF08\u5DF2\u76F4\u7ED3\u5F52\u6863 done\uFF0C\u8DF3\u8FC7 QA\uFF09`,
    `2. \u63D0\u7EAF\u7ED3\u8BBA\uFF1A${conclusion}`,
    `3. \u5F52\u6863\u51ED\u8BC1\uFF1A${usageGuidePath}`
  ].join("\n").slice(0, 900);
  const ok = await emitAndDeliverWake(ctx, "ticket.completed", "milestone", {
    ticketId,
    title,
    conclusion,
    usageGuidePath,
    skipQa: true,
    summary: body
  }, "queue");
  if (ok) ctx.wokenKeys.add(dedupeKey);
  return ok;
}
async function handleFastTrackCompleted(payload, dctx, wakeCtx, drainBacklog) {
  const result = { spawned: [], notified: [], failed: [] };
  if (!payload || typeof payload !== "object") return result;
  const rec = payload;
  const ticketId = typeof rec.ticketId === "string" ? rec.ticketId.trim() : "";
  if (!ticketId) return result;
  await releaseWorkerSlotForTicket(ticketId, dctx, result);
  const drained = await drainBacklog();
  result.spawned.push(...drained.spawned);
  result.notified.push(...drained.notified);
  result.failed.push(...drained.failed);
  if (drained.qaSessionId) result.qaSessionId = drained.qaSessionId;
  await wakeCoordinatorOnFastTrackDone(payload, wakeCtx);
  return result;
}
async function dispatchStartedTicket(payload, dctx, result) {
  if (!payload || typeof payload !== "object") return;
  const ticketId = typeof payload.ticketId === "string" ? payload.ticketId.trim() : "";
  if (!ticketId) return;
  const located = locateTicketDir(dctx.ticketsRoot, ticketId);
  if (!located || located.column !== "in-progress") return;
  const meta = readTicketMetaRecord(located.dir);
  const hasOwner = Boolean(
    typeof meta.slotId === "string" && meta.slotId.trim() || typeof meta.workerSessionId === "string" && meta.workerSessionId.trim() || dctx.store.findActiveWorkerForTicket(ticketId)
  );
  if (hasOwner) return;
  if (!moveTicketToBacklog(dctx.ticketsRoot, dctx.workspaceDir, ticketId)) {
    recordErr(dctx, result, { roleId: dctx.workerRoleId, phase: "bind", message: `\u65E0\u6CD5\u4E3A\u542F\u52A8\u5DE5\u5355 ${ticketId} \u63A5\u7BA1\u8C03\u5EA6`, ticketId });
    notifyCoordinator(dctx, ticketId, `\u5DE5\u5355 ${ticketId} \u542F\u52A8\u4F46\u65E0\u6CD5\u7EB3\u5165\u8C03\u5EA6\u961F\u5217`);
    return;
  }
  const roleId = typeof meta.roleId === "string" && meta.roleId.trim() ? meta.roleId.trim() : dctx.workerRoleId;
  const reuseFrom = typeof meta.reuseFrom === "string" && meta.reuseFrom.trim() ? meta.reuseFrom.trim() : void 0;
  const ticket = {
    ticketId,
    ticketPath: relative8(dctx.workspaceDir, join26(dctx.ticketsRoot, "backlog", ticketId, "ticket.md")).replaceAll("\\", "/"),
    usageGuidePath: "",
    roleId,
    ...typeof meta.title === "string" ? { title: meta.title } : {},
    ...reuseFrom ? { reuseFrom } : {},
    ...meta.urgent === true ? { urgent: true } : {},
    ...meta.skipQa === true ? { skipQa: true } : {},
    ...typeof meta.tier === "string" ? { tier: meta.tier } : {},
    stamp: `started:${Date.now()}`
  };
  await dispatchBacklogTicket(ticket, dctx, result);
  if (result.deferredOffpeak?.includes(ticketId) || result.queued?.includes(ticketId)) {
    updateTicketMeta(dctx.ticketsRoot, dctx.workspaceDir, ticketId, { held: false });
  }
}

// parts/session-orchestrator/host-bind.ts
function createSessionRecorder(ctx) {
  const save = () => {
    try {
      ctx.store.save();
      return void 0;
    } catch (error) {
      return `\u6301\u4E45\u5316\u4F1A\u8BDD\u72B6\u6001\u5931\u8D25 ${ctx.store.path}\uFF1A${messageOf3(error)}`;
    }
  };
  const failure2 = (roleId, phase, message, driverId, sessionId) => ({
    roleId,
    phase,
    message,
    ...driverId ? { driverId } : {},
    ...sessionId ? { sessionId } : {}
  });
  const record = (event, data, summary) => {
    const payload = { event, at: (/* @__PURE__ */ new Date()).toISOString(), ...data };
    try {
      ctx.timeline.append({ kind: "system", topic: event, actor: "session-orchestrator", summary, data: payload });
    } catch {
    }
    try {
      ctx.emit?.(event, payload);
    } catch {
    }
  };
  const recordFailure = (fail) => {
    record("session.failed", { ...fail }, `\u89D2\u8272 ${fail.roleId} \u4F1A\u8BDD\u5931\u8D25\uFF08${fail.phase}\uFF09\uFF1A${fail.message}`);
    void wakeCoordinatorOnSessionFailure(fail, ctx.wakeContext());
  };
  const addFailure = (result, fail, log = true) => {
    result.failed.push(fail);
    if (log) recordFailure(fail);
  };
  const persist = (result) => {
    const error = save();
    if (error) addFailure(result, failure2(ctx.coordinatorRoleId, "state", error));
  };
  const announceSpawn = (rec, source) => {
    const data = {
      sessionId: rec.sessionId,
      roleId: rec.roleId,
      driverId: rec.driverId,
      source,
      model: rec.model,
      ...rec.slotId ? { slotId: rec.slotId } : {},
      ...rec.activeTicketId ? { activeTicketId: rec.activeTicketId } : {}
    };
    record("session.bound", data, `\u5DF2\u7ED1\u5B9A\u4F1A\u8BDD ${rec.sessionId} \u5230 ${rec.roleId}`);
    record("session.spawned", data, `\u5DF2\u901A\u8FC7 ${rec.driverId ?? "unknown"} \u62C9\u8D77 ${rec.roleId}`);
  };
  return { save, persist, failure: failure2, addFailure, recordFailure, record, announceSpawn };
}
async function ensureHostCoordinatorBound(input, ctx) {
  const { recorder } = ctx;
  const result = {
    ok: true,
    degraded: false,
    hostAttached: ctx.hostAttached,
    bound: [],
    spawned: [],
    reused: [],
    failed: []
  };
  if (ctx.disposed) {
    result.degraded = true;
    result.ok = false;
    return result;
  }
  const model = normalizeModel(input.model);
  if (model) ctx.setHostModel(model);
  const effectiveModel = model ?? ctx.hostModel;
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (sessionId) {
    ctx.setHostAttached(true);
    ctx.store.setHostSession(sessionId);
    const existing = ctx.store.getSession(sessionId);
    if (existing) {
      if (existing.roleId === ctx.coordinatorRoleId) {
        ctx.store.backfillModel(sessionId, effectiveModel);
        recorder.persist(result);
        result.reused.push(toSessionRecord(existing, sessionId));
      } else {
        recorder.addFailure(
          result,
          recorder.failure(ctx.coordinatorRoleId, "bind", `\u5BBF\u4E3B\u4F1A\u8BDD "${sessionId}" \u5DF2\u7ED1\u5B9A\u5230\u89D2\u8272 "${existing.roleId}"`, void 0, sessionId)
        );
      }
    } else {
      try {
        const { binding, created } = ctx.store.bind(sessionId, ctx.coordinatorRoleId, effectiveModel);
        if (created) {
          const recoverySummary = buildDiskRecoveryContext(ctx.workspaceDir, ctx.ticketsRoot, ctx.timeline);
          result.recoverySummary = recoverySummary;
          result.bound.push(toSessionRecord(binding, sessionId));
          recorder.persist(result);
          recorder.record(
            "session.bound",
            { sessionId, roleId: ctx.coordinatorRoleId, source: "host", model: binding.model, recoverySummary },
            `\u5DF2\u7ED1\u5B9A\u5BBF\u4E3B\u4F1A\u8BDD ${sessionId} \u4E3A\u4E3B\u63A7\uFF08${recoverySummary}\uFF09`
          );
        }
      } catch (error) {
        recorder.addFailure(result, recorder.failure(ctx.coordinatorRoleId, "bind", messageOf3(error), void 0, sessionId));
      }
    }
  }
  result.hostAttached = ctx.store.isHostAttached();
  ctx.setHostAttached(result.hostAttached);
  if (!result.hostAttached) {
    result.degraded = true;
    result.ok = false;
    return result;
  }
  const sync = await ctx.syncLocked();
  result.spawned.push(...sync.spawned);
  for (const fail of sync.failed) recorder.addFailure(result, fail, false);
  result.ok = result.failed.length === 0;
  return result;
}

// parts/session-orchestrator/slot-recycle.ts
import { execFileSync } from "node:child_process";
import { existsSync as existsSync25 } from "node:fs";
import { join as join27, relative as relative9 } from "node:path";
var SlotRecycleError = class extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
};
var str3 = (v) => typeof v === "string" ? v.trim() : "";
function runGit2(workDir, args) {
  try {
    return execFileSync("git", args, { cwd: workDir, timeout: 3e3, encoding: "utf8", windowsHide: true }).trim();
  } catch {
    return "";
  }
}
function readGitSummary(workDir) {
  if (!workDir || !existsSync25(workDir)) return "";
  return [runGit2(workDir, ["status", "--short", "--branch"]), runGit2(workDir, ["diff", "--stat"])].filter(Boolean).join("\n");
}
function resolveTarget(input, ctx) {
  const sid = str3(input.sessionId);
  const tid = str3(input.ticketId);
  const rid = str3(input.roleId);
  if (!sid && !tid && !rid) throw new SlotRecycleError(400, "recycle \u9700\u8981\u63D0\u4F9B sessionId\u3001ticketId \u6216 roleId \u4E4B\u4E00");
  const hostSid = ctx.store.getHostSessionId();
  if (rid === ctx.coordinatorRoleId || sid && hostSid && sid === hostSid) {
    throw new SlotRecycleError(400, "\u4E3B\u63A7\u4F1A\u8BDD\u4E0D\u652F\u6301\u5355\u69FD\u70ED\u66FF\u6362\uFF08coordinator \u4E0D\u80FD\u4F7F\u7528 slot recycle\uFF09");
  }
  if (sid) {
    const binding = ctx.store.getSession(sid);
    if (!binding) throw new SlotRecycleError(404, `\u672A\u627E\u5230\u4F1A\u8BDD\uFF1A${sid}`);
    return { sessionId: sid, binding };
  }
  if (tid) {
    const worker = ctx.store.findActiveWorkerForTicket(tid) ?? ctx.store.findWorkerByTicket(tid);
    if (worker) return worker;
    const located = locateTicketDir(ctx.ticketsRoot, tid);
    const metaSid = located ? str3(readTicketMetaRecord(located.dir).workerSessionId) : "";
    const binding = metaSid ? ctx.store.getSession(metaSid) : void 0;
    if (binding) return { sessionId: metaSid, binding };
    throw new SlotRecycleError(404, `\u672A\u627E\u5230\u5DE5\u5355 ${tid} \u7ED1\u5B9A\u7684\u6267\u884C\u4F1A\u8BDD`);
  }
  const byRole = ctx.store.findForRole(rid);
  if (!byRole) throw new SlotRecycleError(404, `\u672A\u627E\u5230\u89D2\u8272 ${rid} \u7684\u6D3B\u8DC3\u4F1A\u8BDD`);
  return byRole;
}
async function executeSlotRecycle(input, ctx) {
  const { sessionId: oldSessionId, binding } = resolveTarget(input, ctx);
  const hostSid = ctx.store.getHostSessionId();
  if (binding.roleId === ctx.coordinatorRoleId || hostSid && oldSessionId === hostSid) {
    throw new SlotRecycleError(400, "\u4E3B\u63A7\u4F1A\u8BDD\u4E0D\u652F\u6301\u5355\u69FD\u70ED\u66FF\u6362\uFF08coordinator \u4E0D\u80FD\u4F7F\u7528 slot recycle\uFF09");
  }
  const ticketId = str3(input.ticketId) || str3(binding.activeTicketId) || void 0;
  const located = ticketId ? locateTicketDir(ctx.ticketsRoot, ticketId) : void 0;
  const meta = located ? readTicketMetaRecord(located.dir) : {};
  const existingWorkDir = str3(meta.workDir) || str3(binding.slotDir) || ctx.cwd;
  const slotId = str3(meta.slotId) || str3(binding.slotId) || void 0;
  const reason = str3(input.reason) || "\u5355\u69FD\u70ED\u66FF\u6362\u63A5\u7BA1\u672A\u5B8C\u6210\u5DE5\u4F5C";
  const driverTarget = resolveDriverTarget(binding.roleId, { getRoles: ctx.getRoles, getRuntimes: ctx.getRuntimes });
  if (!("failure" in driverTarget)) await driverTarget.driver.stop(oldSessionId).catch(() => {
  });
  ctx.store.removeSession(oldSessionId);
  ctx.save();
  const gitSummary = readGitSummary(existingWorkDir);
  const recovery = buildDiskRecoveryContext(ctx.workspaceDir, ctx.ticketsRoot, ctx.timeline);
  const ticketPath = located ? relative9(ctx.workspaceDir, join27(located.dir, "ticket.md")).replaceAll("\\", "/") : str3(meta.ticketPath);
  const handoffPrompt = [
    `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u5355\u69FD\u539F\u5730\u70ED\u66FF\u6362\u63A5\u7BA1]`,
    `- \u66FF\u6362\u539F\u56E0\uFF1A${reason}`,
    `- \u539F\u4F1A\u8BDD\uFF1A${oldSessionId}\uFF08\u5DF2\u505C\u6B62\uFF0C\u9694\u79BB\u5DE5\u4F5C\u533A\u4E0E\u672A\u63D0\u4EA4\u6539\u52A8\u5B8C\u6574\u4FDD\u7559\uFF09`,
    `- \u9694\u79BB\u5DE5\u4F5C\u533A\uFF1A${existingWorkDir}`,
    ...ticketId ? [`- \u63A5\u7BA1\u5DE5\u5355\uFF1A${ticketId}${ticketPath ? `\uFF08${ticketPath}\uFF09` : ""}`] : [],
    `- ${recovery}`,
    ...gitSummary ? [`- \u5F53\u524D\u5DE5\u4F5C\u6811 Git \u72B6\u6001\uFF1A
${gitSummary}`] : [],
    ticketId ? `\u8BF7\u5148\u68C0\u67E5\u9694\u79BB\u5DE5\u4F5C\u533A\u5DF2\u6709\u6539\u52A8\u4E0E ${ticketPath || "\u5DE5\u5355\u8BF4\u660E"}\uFF0C\u76F4\u63A5\u4ECE\u65AD\u70B9\u7EE7\u7EED\u5B8C\u6210\u5E76\u8C03\u7528 wb_submit \u4EA4\u5377\u3002` : `\u8BF7\u4ECE\u4E0A\u8FF0\u65AD\u70B9\u7EE7\u7EED\u5F53\u524D\u89D2\u8272\u5DE5\u4F5C\u3002`
  ].join("\n");
  const isInProgress = Boolean(ticketId && located?.column === "in-progress");
  const tickets = ticketId ? [{
    ticketId,
    ticketPath: ticketPath || `.workbench/tickets/in-progress/${ticketId}/ticket.md`,
    usageGuidePath: "",
    roleId: binding.roleId,
    workDir: existingWorkDir,
    ...slotId ? { slotId } : {},
    stamp: `recycle:${Date.now()}`
  }] : [];
  const outcome = await spawnRoleSession(binding.roleId, tickets, ctx.spawnContext(), {
    cwd: existingWorkDir,
    title: `${binding.roleId}${ticketId ? ` \xB7 ${ticketId}` : ""} (recycled)`,
    extraSummary: handoffPrompt,
    notifyKind: binding.roleId.startsWith("qa") ? "qa" : "worker",
    notifyMode: "steer",
    notifyMessage: handoffPrompt,
    slotFields: {
      ...binding.driverId ? { driverId: binding.driverId } : {},
      ...slotId ? { slotId } : {},
      ...binding.slotDir ? { slotDir: binding.slotDir } : existingWorkDir !== ctx.cwd ? { slotDir: existingWorkDir } : {},
      status: isInProgress ? "busy" : "idle",
      ...isInProgress && ticketId ? { activeTicketId: ticketId } : {},
      ...binding.completedTickets ? { completedTickets: [...binding.completedTickets] } : {},
      ...binding.pendingQueue ? { pendingQueue: [...binding.pendingQueue] } : {},
      ...binding.lastTitle ? { lastTitle: binding.lastTitle } : {}
    }
  });
  if (!outcome.record) {
    throw new SlotRecycleError(500, outcome.failures.map((f) => f.message).join("; ") || "\u62C9\u8D77\u66FF\u6362\u4F1A\u8BDD\u5931\u8D25");
  }
  if (ticketId) {
    updateTicketMeta(ctx.ticketsRoot, ctx.workspaceDir, ticketId, { workerSessionId: outcome.record.sessionId });
    ctx.resetDialogueForTicket(ticketId);
  }
  const at = (/* @__PURE__ */ new Date()).toISOString();
  try {
    ctx.timeline.append({
      kind: "system",
      topic: "session.recycled",
      actor: "session-orchestrator",
      summary: `\u5DF2\u539F\u5730\u70ED\u66FF\u6362\u4F1A\u8BDD ${oldSessionId} \u2192 ${outcome.record.sessionId}${ticketId ? `\uFF08\u5DE5\u5355 ${ticketId}\uFF0C\u4FDD\u7559\u5DE5\u4F5C\u533A\uFF09` : ""}`,
      data: {
        event: "session.recycled",
        oldSessionId,
        newSessionId: outcome.record.sessionId,
        roleId: binding.roleId,
        ...ticketId ? { ticketId } : {},
        ...slotId ? { slotId } : {},
        workDir: existingWorkDir,
        reason,
        at
      }
    });
  } catch {
  }
  if (outcome.created) ctx.announceSpawn(outcome.record, "recycle");
  return {
    ok: true,
    oldSessionId,
    newSessionId: outcome.record.sessionId,
    roleId: binding.roleId,
    ...ticketId ? { ticketId } : {},
    ...slotId ? { slotId } : {},
    workDir: existingWorkDir,
    gitSummary
  };
}
function sendJson3(res, status, body) {
  const httpRes = res;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}
async function readJsonBody2(req) {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) return req.body;
  if (typeof req[Symbol.asyncIterator] !== "function") return {};
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > 128 * 1024) throw new SlotRecycleError(400, "\u8BF7\u6C42\u4F53\u8D85\u8FC7\u4E0A\u9650");
    chunks.push(buf);
  }
  const raw2 = Buffer.concat(chunks).toString("utf8").trim();
  const parsed = raw2 ? JSON.parse(raw2) : {};
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}
function createRecycleRouteHandler(orchestrator) {
  return async ({ req, res }) => {
    const httpReq = req;
    const method = String(httpReq.method || "GET").toUpperCase();
    if (method !== "POST") {
      sendJson3(res, 405, { ok: false, error: `Method ${method} not allowed` });
      return;
    }
    let body;
    try {
      body = await readJsonBody2(httpReq);
    } catch {
      sendJson3(res, 400, { ok: false, error: "\u975E\u6CD5 JSON \u8BF7\u6C42\u4F53" });
      return;
    }
    try {
      sendJson3(res, 200, await orchestrator.recycleSession({
        sessionId: str3(body.sessionId) || void 0,
        ticketId: str3(body.ticketId) || void 0,
        roleId: str3(body.roleId) || void 0,
        reason: str3(body.reason) || void 0
      }));
    } catch (error) {
      sendJson3(res, error instanceof SlotRecycleError ? error.statusCode : 500, { ok: false, error: messageOf3(error) });
    }
  };
}

// parts/session-orchestrator/turn-receipt.ts
import { existsSync as existsSync26, readFileSync as readFileSync19 } from "node:fs";
import { join as join28 } from "node:path";
function asRecord2(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}
function str4(v) {
  return typeof v === "string" ? v.trim() : "";
}
function hasOpenQuestionForTicket(workspaceDir, timeline, ticketId) {
  const closedIds = /* @__PURE__ */ new Set();
  const events = timeline.readAll();
  for (const ev of events) {
    if (ev.kind !== "decision") continue;
    if (ev.supersedes) closedIds.add(ev.supersedes);
    const qid = str4(asRecord2(ev.data).questionId);
    if (qid) closedIds.add(qid);
  }
  for (const ev of events) {
    if (ev.kind !== "question") continue;
    const data = asRecord2(ev.data);
    if (str4(data.ticketId) !== ticketId) continue;
    const qid = str4(data.questionId) || ev.id;
    if (!closedIds.has(ev.id) && !closedIds.has(qid)) return true;
  }
  const qPath = join28(resolveWorkbenchDir(workspaceDir), "questions.json");
  if (existsSync26(qPath)) {
    try {
      const raw2 = JSON.parse(readFileSync19(qPath, "utf8").replace(/^\uFEFF/, ""));
      if (Array.isArray(raw2)) {
        for (const item of raw2) {
          const rec = asRecord2(item);
          if (str4(rec.ticketId) !== ticketId) continue;
          const qid = str4(rec.questionId);
          const eid = str4(rec.eventId);
          if ((!qid || !closedIds.has(qid)) && (!eid || !closedIds.has(eid))) return true;
        }
      }
    } catch {
    }
  }
  return false;
}
async function checkWorkerUnsubmittedIdle(input, ctx) {
  const sessionId = str4(input.sessionId);
  if (!sessionId) return false;
  const binding = ctx.store.getSession(sessionId);
  if (!binding) return false;
  if (binding.roleId === ctx.coordinatorRoleId || binding.roleId.startsWith("qa")) return false;
  if ((input.inFlightSends ?? 0) > 0) return false;
  if (ctx.hasActiveTool?.(sessionId)) return false;
  if (ctx.getHostSessionTurnState?.(sessionId) === "running") return false;
  const ticketId = str4(input.ticketId) || str4(binding.activeTicketId);
  if (!ticketId) return false;
  const located = locateTicketDir(ctx.ticketsRoot, ticketId);
  if (!located || located.column !== "in-progress") return false;
  if (hasOpenQuestionForTicket(ctx.workspaceDir, ctx.timeline, ticketId)) return false;
  const meta = readTicketMetaRecord(located.dir);
  if (meta.offpeakPaused === true) return false;
  const turnStamp = str4(input.turnStamp) || binding.boundAt || "turn-0";
  const dedupeKey = `worker.unsubmitted_idle:${sessionId}:${ticketId}:${turnStamp}`;
  if (ctx.wokenKeys.has(dedupeKey)) return false;
  ctx.wokenKeys.add(dedupeKey);
  ctx.store.updateSession(sessionId, { status: "idle" });
  ctx.save();
  const at = (/* @__PURE__ */ new Date()).toISOString();
  const data = { event: "worker.unsubmitted_idle", sessionId, roleId: binding.roleId, ticketId, at };
  try {
    ctx.timeline.append({
      kind: "system",
      topic: "worker.unsubmitted_idle",
      actor: "session-orchestrator",
      summary: `\u6267\u884C\u4EE3\u7406 ${binding.roleId}\uFF08${sessionId}\uFF09\u5728\u5DE5\u5355 ${ticketId} \u56DE\u5408\u7ED3\u675F\u4F46\u672A\u8C03\u7528 wb_submit \u4EA4\u5377\uFF0C\u4E5F\u672A\u53D1\u8D77\u5F85\u88C1\u51B3\u63D0\u95EE`,
      data
    });
  } catch {
  }
  try {
    ctx.emit?.("session.turn", { sessionId, roleId: binding.roleId, ticketId, turnState: "idle", at });
  } catch {
  }
  const summary = [
    `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u6267\u884C\u4EE3\u7406\u56DE\u5408\u9759\u9ED8\u505C\u6EDE | ${ticketId}]`,
    `1. \u73B0\u573A\uFF1A${binding.roleId}\uFF08\u4F1A\u8BDD ${sessionId}\uFF09\u672C\u8F6E\u5DF2\u505C\u6B62\u8F93\u51FA\uFF0C\u4F46\u5DE5\u5355 ${ticketId} \u4ECD\u5728 in-progress \u4E14\u672A\u8C03\u7528 wb_submit \u4EA4\u5377\uFF0C\u4E5F\u672A\u63D0\u51FA\u5F85\u88C1\u51B3\u95EE\u9898\u3002`,
    `2. \u5EFA\u8BAE\u52A8\u4F5C\uFF1A\u53EF\u901A\u8FC7 dialogue/wb_sync \u8FFD\u95EE\u6216\u7EA0\u504F\u8BE5\u6267\u884C\u4EE3\u7406\uFF0C\u6216\u8C03\u7528 wb_orchestrator(action="recycle", ticketId="${ticketId}") \u4FDD\u7559\u5DE5\u4F5C\u6811\u4E0E\u672A\u63D0\u4EA4\u6539\u52A8\u5E76\u6362\u65B0\u4F1A\u8BDD\u7EED\u8DD1\u3002`
  ].join("\n").slice(0, 900);
  await emitAndDeliverWake(
    ctx.wakeContext(),
    "worker.stalled",
    "attention",
    {
      ticketId,
      failedSessionId: sessionId,
      workerSessionId: sessionId,
      roleId: binding.roleId,
      summary
    },
    "queue"
  );
  return true;
}

// parts/session-orchestrator/dialogue-targets.ts
import { existsSync as existsSync27, readFileSync as readFileSync20 } from "node:fs";
import { join as join29 } from "node:path";
var TICKET_RE = /^t-\d+$/i;
function strField2(v) {
  return typeof v === "string" ? v.trim() : "";
}
function readTicketSnippet(dir) {
  try {
    const file = join29(dir, "ticket.md");
    if (!existsSync27(file)) return "";
    const raw2 = readFileSync20(file, "utf8").trim();
    return raw2.length <= 600 ? raw2 : `${raw2.slice(0, 599)}\u2026`;
  } catch {
    return "";
  }
}
function findTicketWorker(deps, ticketId) {
  const active = deps.store.findActiveWorkerForTicket(ticketId) ?? deps.store.findWorkerByTicket(ticketId);
  if (active) return { sessionId: active.sessionId, roleId: active.binding.roleId };
  const located = locateTicketDir(deps.ticketsRoot, ticketId);
  if (!located) return void 0;
  const sid = strField2(readTicketMetaRecord(located.dir).workerSessionId);
  const bound = sid ? deps.store.getSession(sid) : void 0;
  return bound ? { sessionId: sid, roleId: bound.roleId } : void 0;
}
async function spawnDialogueRole(deps, roleId, ticketId, extraSummary, cwd) {
  const slotFields = roleId.startsWith("worker") ? {
    status: "idle",
    slotId: deps.store.nextSlotId(deps.workspaceDir),
    completedTickets: [],
    pendingQueue: [],
    ...ticketId ? { activeTicketId: ticketId } : {}
  } : void 0;
  const outcome = await spawnRoleSession(roleId, [], deps.spawnContext(), {
    skipNotify: true,
    ...cwd && existsSync27(cwd) ? { cwd } : {},
    ...extraSummary ? { extraSummary } : {},
    ...slotFields ? { slotFields } : {}
  });
  if (!outcome.record) return void 0;
  if (outcome.created) deps.announceSpawn(outcome.record, ticketId ? "dialogue-ticket" : "dialogue-lazy");
  if (ticketId) updateTicketMeta(deps.ticketsRoot, deps.workspaceDir, ticketId, { workerSessionId: outcome.record.sessionId });
  return {
    sessionId: outcome.record.sessionId,
    roleId: outcome.record.roleId,
    ...ticketId ? { ticketId } : {},
    ...extraSummary ? { ticketContext: extraSummary } : {}
  };
}
function isSelfTarget(targetSid, targetRoleId, actor, fromSid) {
  if (fromSid && targetSid === fromSid) return true;
  const rawActor = stripAtPrefix(actor);
  if (rawActor && rawActor === targetSid) return true;
  const normActor = normalizeAddressToken(actor);
  return normActor === "coordinator" && targetRoleId === "coordinator" && !fromSid;
}
async function resolveDialogueTargetsList(deps, to, sender) {
  const rawNoAt = stripAtPrefix(to);
  const token = rawNoAt.toLowerCase();
  if (!token || isHumanAddress(token)) return [];
  const sessions = deps.store.snapshot();
  const out = [];
  const pushIfNew = (item) => {
    if (!item.sessionId || item.sessionId.startsWith("external:")) return;
    if (isSelfTarget(item.sessionId, item.roleId, sender.actor, sender.fromSessionId)) return;
    if (!out.some((x) => x.sessionId === item.sessionId)) out.push(item);
  };
  if (isBroadcastAddress(token)) {
    const hostSid = deps.store.getHostSessionId();
    if (hostSid) pushIfNew({ sessionId: hostSid, roleId: "coordinator" });
    for (const [sid, b] of Object.entries(sessions)) {
      pushIfNew({ sessionId: sid, roleId: b.roleId, ...b.activeTicketId ? { ticketId: b.activeTicketId } : {} });
    }
    return out;
  }
  if (token === "coordinator") {
    const hostSid = deps.store.getHostSessionId();
    if (hostSid) pushIfNew({ sessionId: hostSid, roleId: "coordinator" });
    return out;
  }
  if (token === "qa" || token.startsWith("qa.")) {
    const match = token === "qa" ? deps.store.findForRole(deps.qaRoleId) ?? Object.entries(sessions).map(([sessionId, binding]) => ({ sessionId, binding })).find((e) => e.binding.roleId === "qa" || e.binding.roleId.startsWith("qa.")) : deps.store.findForRole(token);
    if (match) {
      pushIfNew({ sessionId: match.sessionId, roleId: match.binding.roleId });
      return out;
    }
    const fromQa = normalizeAddressToken(sender.fromRole).startsWith("qa") || normalizeAddressToken(sender.actor).startsWith("qa");
    const canSpawnQa = sender.isHuman || normalizeAddressToken(sender.fromRole) === "coordinator" || normalizeAddressToken(sender.actor) === "coordinator" || normalizeAddressToken(sender.fromRole).startsWith("worker") || normalizeAddressToken(sender.actor).startsWith("worker");
    if (!fromQa && canSpawnQa) {
      const desiredRole = token === "qa" ? deps.qaRoleId : deps.getRoles().some((r) => r.id === token) ? token : deps.qaRoleId;
      const spawned = await spawnDialogueRole(deps, desiredRole);
      if (spawned) pushIfNew(spawned);
    }
    return out;
  }
  if (TICKET_RE.test(token)) {
    const ticketId = token.toUpperCase();
    const located = locateTicketDir(deps.ticketsRoot, ticketId);
    const snippet = located ? readTicketSnippet(located.dir) : "";
    const existing = findTicketWorker(deps, ticketId);
    if (existing) {
      pushIfNew({ ...existing, ticketId, ...snippet ? { ticketContext: snippet } : {} });
      return out;
    }
    if (located) {
      const meta = readTicketMetaRecord(located.dir);
      const roleId = strField2(meta.assigneeRole) || strField2(meta.roleId) || deps.workerRoleId;
      const spawned = await spawnDialogueRole(deps, roleId, ticketId, snippet, strField2(meta.workDir) || void 0);
      if (spawned) pushIfNew(spawned);
    }
    return out;
  }
  if (token === "worker" || token.startsWith("worker.")) {
    for (const [sid, b] of Object.entries(sessions)) {
      const rid = b.roleId.toLowerCase();
      if (token === "worker" ? rid === "worker" || rid.startsWith("worker.") : rid === token) {
        pushIfNew({ sessionId: sid, roleId: b.roleId, ...b.activeTicketId ? { ticketId: b.activeTicketId } : {} });
      }
    }
    if (out.length === 0 && token.startsWith("worker.") && (sender.isHuman || normalizeAddressToken(sender.fromRole) === "coordinator" || normalizeAddressToken(sender.actor) === "coordinator")) {
      const spawned = await spawnDialogueRole(deps, token);
      if (spawned) pushIfNew(spawned);
    }
    return out;
  }
  const exact = sessions[rawNoAt];
  if (exact) pushIfNew({ sessionId: rawNoAt, roleId: exact.roleId, ...exact.activeTicketId ? { ticketId: exact.activeTicketId } : {} });
  return out;
}

// parts/session-orchestrator/dialogue-router.ts
var MAX_CONSECUTIVE_HOPS = 4;
var CIRCUIT_TTL_MS = 10 * 60 * 1e3;
var REPLY_LIMIT = 1200;
function asRec(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}
var SendTimeoutError = class extends Error {
};
async function sendWithFallback(driver, sessionId, content, mode, timeoutMs) {
  const run = async (m) => {
    let timedOut = false;
    try {
      return await withTimeout(driver.send(sessionId, content, m), timeoutMs, () => {
        timedOut = true;
        return `\u53D1\u9001\u5BF9\u8BDD\u8D85\u65F6\uFF08${sessionId}\uFF09`;
      });
    } catch (err) {
      if (timedOut) throw new SendTimeoutError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };
  try {
    const res = await run(mode);
    if (res?.accepted === false && mode === "steer") return await run("queue");
    return res;
  } catch (err) {
    if (err instanceof SendTimeoutError || mode !== "steer") throw err;
    return await run("queue");
  }
}
var DialogueRouter = class {
  constructor(ctx) {
    this.ctx = ctx;
  }
  inFlightSends = /* @__PURE__ */ new Map();
  circuitHops = /* @__PURE__ */ new Map();
  turnSeq = 0;
  async runTrackedSend(driver, driverId, roleId, sessionId, content, mode, ticketId) {
    const turnStamp = `dlg-${Date.now()}-${++this.turnSeq}`;
    this.inFlightSends.set(sessionId, (this.inFlightSends.get(sessionId) ?? 0) + 1);
    let settled = false;
    try {
      const sendTimeout = this.ctx.turnTimeoutMs ?? (this.ctx.spawnTimeoutMs > 0 && this.ctx.spawnTimeoutMs < 5e3 ? this.ctx.spawnTimeoutMs : 30 * 6e4);
      const res = await sendWithFallback(driver, sessionId, content, mode, sendTimeout);
      settled = res?.accepted !== false;
      return res;
    } finally {
      const left = (this.inFlightSends.get(sessionId) ?? 1) - 1;
      if (left <= 0) this.inFlightSends.delete(sessionId);
      else this.inFlightSends.set(sessionId, left);
      if (settled && this.ctx.onTurnSettled && !roleId.startsWith("qa") && roleId !== "coordinator") {
        const hostTurn = this.ctx.getHostSessionTurnState?.(sessionId) ?? "unknown";
        if (hostTurn === "idle" || hostTurn === "unknown" && driverId !== BUILTIN_DRIVER_ID) {
          await this.ctx.onTurnSettled({
            sessionId,
            ...ticketId ? { ticketId } : {},
            turnStamp,
            inFlightSends: this.inFlightSends.get(sessionId) ?? 0
          });
        }
      }
    }
  }
  resetForTicket(ticketId) {
    const tid = strField2(ticketId).toLowerCase();
    if (!tid) return;
    for (const key of this.circuitHops.keys()) {
      if (key.endsWith(`::${tid}`)) this.circuitHops.delete(key);
    }
  }
  resetForHuman(targetKey, ticketId) {
    const tid = strField2(ticketId).toLowerCase();
    const target = targetKey.toLowerCase();
    for (const key of this.circuitHops.keys()) {
      const [pair, scope] = key.split("::");
      if (tid && scope === tid || pair.split("|").includes(target)) this.circuitHops.delete(key);
    }
  }
  async resolveDialogueTargets(to, sender) {
    return resolveDialogueTargetsList(this.ctx, to, sender);
  }
  captureReply(target, senderActor, reply, ticketId) {
    const clean2 = reply.trim().slice(0, REPLY_LIMIT);
    if (!clean2) return;
    const actor = target.roleId || target.sessionId;
    const event = this.ctx.timeline.append({
      kind: "sync",
      topic: "dialogue.reply",
      actor,
      to: senderActor,
      summary: clean2,
      data: {
        ...ticketId ? { ticketId } : {},
        roleId: target.roleId,
        sessionId: target.sessionId,
        isReply: true,
        autoCaptured: true,
        fromSessionId: target.sessionId,
        fromRole: target.roleId
      }
    });
    this.ctx.emit?.("agent.sync", {
      ...event,
      message: clean2,
      fromSessionId: target.sessionId,
      fromRole: target.roleId,
      ...ticketId ? { ticketId } : {},
      ts: event.recordedAt
    });
  }
  async deliverToTarget(target, info) {
    const binding = this.ctx.store.getSession(target.sessionId);
    const isBusy = binding?.status === "busy" || (this.inFlightSends.get(target.sessionId) ?? 0) > 0;
    if (isBusy && !info.urgent && !info.isHuman) return false;
    const effectiveTicket = info.ticketId || target.ticketId;
    if (info.isHuman) {
      this.resetForHuman(target.sessionId, effectiveTicket);
    } else {
      const senderKey = (info.fromSessionId || normalizeAddressToken(info.actor) || normalizeAddressToken(info.fromRole) || "agent").toLowerCase();
      const targetKey = target.sessionId.toLowerCase();
      const scope = (effectiveTicket || info.topic || "general").toLowerCase();
      const convKey = `${[senderKey, targetKey].sort().join("|")}::${scope}`;
      const now = Date.now();
      const prev = this.circuitHops.get(convKey);
      const hops = prev && now - prev.lastAt <= CIRCUIT_TTL_MS ? prev.hops : 0;
      if (hops >= MAX_CONSECUTIVE_HOPS) {
        const notice = `\u5BF9\u8BDD\u5DF2\u8FBE 4 \u8F6E\u81EA\u52A8\u534F\u5546\u4E0A\u9650\uFF08${senderKey} <-> ${targetKey}\uFF0C\u4E3B\u9898 ${scope}\uFF09\uFF0C\u5DF2\u6682\u505C\u81EA\u52A8\u5524\u9192\u5E76\u4EA4\u7531\u4E3B\u63A7/\u4EBA\u7C7B\u63A5\u7BA1\u3002`;
        const cbEvent = this.ctx.timeline.append({
          kind: "sync",
          topic: "dialogue.circuit_breaker",
          actor: "dialogue-router",
          to: "coordinator",
          summary: notice,
          data: { conversationKey: convKey, senderKey, targetKey, ...effectiveTicket ? { ticketId: effectiveTicket } : {}, topic: info.topic, hops }
        });
        this.ctx.emit?.("agent.sync", { ...cbEvent, message: notice, ts: cbEvent.recordedAt });
        return false;
      }
      this.circuitHops.set(convKey, { hops: hops + 1, lastAt: now });
    }
    const resolved = resolveDriverTarget(target.roleId, { getRoles: this.ctx.getRoles, getRuntimes: this.ctx.getRuntimes });
    if ("failure" in resolved) return false;
    const replyTo = info.isHuman ? "human" : info.fromRole || info.actor || "coordinator";
    const prompt = [
      `[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u5BF9\u8BDD\u6D88\u606F] \u6765\u81EA ${info.actor}${effectiveTicket ? `\uFF08\u5DE5\u5355 ${effectiveTicket}\uFF09` : ""}${info.topic && info.topic !== "dialogue.chat" ? ` | ${info.topic}` : ""}`,
      info.message,
      ...target.ticketContext ? [`
[\u5DE5\u5355\u4E0A\u4E0B\u6587]
${target.ticketContext}`] : [],
      `
\uFF08\u5982\u9700\u56DE\u590D\u6216\u7EE7\u7EED\u6C9F\u901A\uFF0C\u53EF\u8C03\u7528 wb_sync(to: "${replyTo}"${effectiveTicket ? `, ticketId: "${effectiveTicket}"` : ""}, topic: "reply", message: "...") \u76F4\u63A5\u56DE\u4F20\u81F3\u5DE5\u4F5C\u53F0\u5BF9\u8BDD\u6C14\u6CE1\u3002\uFF09`
    ].join("\n");
    try {
      const res = await this.runTrackedSend(
        resolved.driver,
        resolved.driverId,
        target.roleId,
        target.sessionId,
        prompt,
        isBusy ? "steer" : "queue",
        effectiveTicket
      );
      if (res?.reply?.trim()) this.captureReply(target, info.actor, res.reply, effectiveTicket);
      return res?.accepted !== false;
    } catch {
      return false;
    }
  }
  async routeAgentSync(payload) {
    if (!payload || typeof payload !== "object") return false;
    const rec = payload;
    const data = asRec(rec.data);
    if (data.autoCaptured === true) return false;
    const topic = strField2(rec.topic) || "sync";
    if (topic === "dialogue.circuit_breaker") return false;
    const message = strField2(rec.message) || strField2(rec.summary);
    if (!message) return false;
    const actor = strField2(rec.actor) || strField2(rec.fromRole) || "agent";
    const fromSessionId = strField2(rec.fromSessionId) || strField2(data.fromSessionId) || void 0;
    const fromRole = strField2(rec.fromRole) || strField2(data.fromRole) || void 0;
    const to = strField2(rec.to);
    const ticketId = strField2(rec.ticketId) || strField2(data.ticketId) || void 0;
    const urgent = rec.urgent === true || data.urgent === true;
    const isHuman = isHumanAddress(actor);
    const targets = await this.resolveDialogueTargets(to, { actor, fromSessionId, fromRole, isHuman });
    if (targets.length === 0) return false;
    let deliveredAny = false;
    for (const target of targets) {
      if (await this.deliverToTarget(target, { actor, fromSessionId, fromRole, topic, message, ticketId, urgent, isHuman })) deliveredAny = true;
    }
    return deliveredAny;
  }
  async pushQuestionResolution(payload) {
    const rec = asRec(payload);
    const ticketId = strField2(rec.ticketId);
    const answer = strField2(rec.answer);
    if (!ticketId || !answer) return false;
    this.resetForTicket(ticketId);
    const worker = findTicketWorker(this.ctx, ticketId);
    if (!worker || worker.sessionId.startsWith("external:")) return false;
    const resolved = resolveDriverTarget(worker.roleId, { getRoles: this.ctx.getRoles, getRuntimes: this.ctx.getRuntimes });
    if ("failure" in resolved) return false;
    const isBusy = this.ctx.store.getSession(worker.sessionId)?.status === "busy" || (this.inFlightSends.get(worker.sessionId) ?? 0) > 0;
    const qid = strField2(rec.questionId) || "Q";
    const q = strField2(rec.question);
    const msg = [`[DSH \u5DE5\u4F5C\u53F0 \xB7 \u88C1\u51B3\u7ED3\u679C\u5DF2\u4E0B\u8FBE | ${qid}]`, ...q ? [`\u95EE\u9898\uFF1A${q}`] : [], `\u88C1\u51B3\uFF1A${answer}`, `\u5173\u8054\u5DE5\u5355\uFF1A${ticketId}`, "\u8BF7\u6309\u6B64\u88C1\u51B3\u7EE7\u7EED\u63A8\u8FDB\u5F53\u524D\u5DE5\u5355\u3002"].join("\n");
    try {
      const res = await this.runTrackedSend(
        resolved.driver,
        resolved.driverId,
        worker.roleId,
        worker.sessionId,
        msg,
        isBusy ? "steer" : "queue",
        ticketId
      );
      if (res?.reply?.trim()) this.captureReply({ sessionId: worker.sessionId, roleId: worker.roleId, ticketId }, "coordinator", res.reply, ticketId);
      return res?.accepted !== false;
    } catch {
      return false;
    }
  }
  async deliverTicketIntervene(payload) {
    const rec = asRec(payload);
    const ticketId = strField2(rec.ticketId);
    const text3 = strField2(rec.text);
    if (!ticketId || !text3) return { delivered: false, reason: "missing-fields" };
    this.resetForTicket(ticketId);
    let worker = findTicketWorker(this.ctx, ticketId);
    let spawnedFresh = false;
    if (!worker) {
      const located = locateTicketDir(this.ctx.ticketsRoot, ticketId);
      if (!located) return { delivered: false, reason: "no-active-worker" };
      const meta = readTicketMetaRecord(located.dir);
      const roleId = strField2(meta.assigneeRole) || strField2(meta.roleId) || strField2(rec.roleId) || this.ctx.workerRoleId;
      const spawned = await spawnDialogueRole(this.ctx, roleId, ticketId, readTicketSnippet(located.dir), strField2(meta.workDir) || void 0);
      if (!spawned) return { delivered: false, reason: "no-active-worker" };
      worker = { sessionId: spawned.sessionId, roleId: spawned.roleId };
      spawnedFresh = true;
    }
    const resolved = resolveDriverTarget(worker.roleId, { getRoles: this.ctx.getRoles, getRuntimes: this.ctx.getRuntimes });
    if ("failure" in resolved) return { delivered: false, sessionId: worker.sessionId, reason: resolved.failure.message };
    const isBusy = !spawnedFresh && (this.ctx.store.getSession(worker.sessionId)?.status === "busy" || (this.inFlightSends.get(worker.sessionId) ?? 0) > 0);
    const at = strField2(rec.at) || (/* @__PURE__ */ new Date()).toISOString();
    const prefix = strField2(rec.prefix) || "\u7528\u6237\u5B9E\u65F6\u5E72\u9884";
    const msg = `[${prefix} | ${ticketId} | ${at}]
${text3}
\uFF08\u5DF2\u539F\u6587\u8FFD\u52A0\u5230 ${strField2(rec.ticketPath) || "ticket.md"}\uFF0C\u8BF7\u7ACB\u5373\u6309\u6B64\u6700\u65B0\u8981\u6C42\u8C03\u6574\u5F53\u524D\u65BD\u5DE5\u3002\uFF09`;
    try {
      const res = await this.runTrackedSend(
        resolved.driver,
        resolved.driverId,
        worker.roleId,
        worker.sessionId,
        msg,
        isBusy ? "steer" : "queue",
        ticketId
      );
      if (res?.accepted === false) return { delivered: false, sessionId: worker.sessionId, reason: "\u6267\u884C\u4EE3\u7406\u62D2\u7EDD\u63A5\u6536\u5B9E\u65F6\u5E72\u9884" };
      if (res?.reply?.trim()) this.captureReply({ sessionId: worker.sessionId, roleId: worker.roleId, ticketId }, "human", res.reply, ticketId);
      return { delivered: true, sessionId: worker.sessionId };
    } catch (err) {
      return { delivered: false, sessionId: worker.sessionId, reason: err instanceof Error ? err.message : String(err) };
    }
  }
};

// parts/session-orchestrator/engine.ts
var EMPTY_SYNC = { spawned: [], notified: [], failed: [] };
var DEFAULT_TURN_TIMEOUT_MS = 30 * 6e4;
var SessionOrchestrator = class {
  options;
  store;
  coordinatorRoleId;
  workerRoleId;
  spawnTimeoutMs;
  turnTimeoutMs;
  maxConcurrentWorkers;
  ticketsRoot;
  cwd;
  qaState;
  hostModel;
  hostAttached = false;
  disposed = false;
  offpeakGate;
  wokenKeys = /* @__PURE__ */ new Set();
  chain = Promise.resolve();
  dialogue;
  recorder;
  constructor(options) {
    this.options = options;
    this.offpeakGate = options.offpeakGate;
    this.store = new SessionStateStore(options.workspaceDir);
    const config = options.config ?? {};
    this.coordinatorRoleId = readString(config, "coordinatorRoleId") ?? "coordinator";
    this.workerRoleId = readString(config, "workerRoleId") ?? "worker.dev";
    this.qaState = { qaRoleId: readString(config, "qaRoleId") ?? "qa.blackbox", notified: /* @__PURE__ */ new Map(), lastQaFailure: "" };
    this.spawnTimeoutMs = readNumber(config, "spawnTimeoutMs", 15e3);
    const rawTurnTimeout = config.turnTimeoutMs;
    this.turnTimeoutMs = typeof rawTurnTimeout === "number" && Number.isFinite(rawTurnTimeout) && rawTurnTimeout >= 0 ? rawTurnTimeout : typeof config.spawnTimeoutMs === "number" && Number.isFinite(config.spawnTimeoutMs) && config.spawnTimeoutMs > 0 && config.spawnTimeoutMs < 5e3 ? config.spawnTimeoutMs : DEFAULT_TURN_TIMEOUT_MS;
    this.maxConcurrentWorkers = Math.min(12, Math.max(1, Math.floor(readNumber(config, "maxConcurrentWorkers", 4))));
    const configuredTickets = readString(config, "ticketsRoot");
    this.ticketsRoot = configuredTickets ? isAbsolute6(configuredTickets) ? configuredTickets : resolve11(options.workspaceDir, configuredTickets) : resolveTicketsRoot(options.workspaceDir);
    this.cwd = readString(config, "cwd") ?? options.workspaceDir;
    this.hostModel = normalizeModel(config.hostModel) ?? normalizeModel(config.model) ?? normalizeModel(config.defaultModel);
    this.store.load();
    this.hostAttached = this.store.isHostAttached();
    if (options.signal?.aborted) this.disposed = true;
    this.recorder = createSessionRecorder({
      coordinatorRoleId: this.coordinatorRoleId,
      store: this.store,
      timeline: options.timeline,
      emit: options.emit,
      wakeContext: () => this.wakeContext()
    });
    this.dialogue = new DialogueRouter({
      workspaceDir: options.workspaceDir,
      ticketsRoot: this.ticketsRoot,
      workerRoleId: this.workerRoleId,
      qaRoleId: this.qaState.qaRoleId,
      spawnTimeoutMs: this.spawnTimeoutMs,
      turnTimeoutMs: this.turnTimeoutMs,
      store: this.store,
      timeline: options.timeline,
      getRoles: options.getRoles,
      getRuntimes: () => options.getRuntimes?.() ?? [],
      spawnContext: () => this.spawnContext(),
      save: () => this.recorder.save(),
      announceSpawn: (record, source) => this.recorder.announceSpawn(record, source),
      emit: options.emit,
      getHostSessionTurnState: options.getHostSessionTurnState,
      onTurnSettled: async (info) => {
        await checkWorkerUnsubmittedIdle(info, this.turnReceiptContext());
      }
    });
  }
  snapshot() {
    return {
      hostAttached: this.hostAttached,
      ...this.store.getHostSessionId() ? { hostSessionId: this.store.getHostSessionId() } : {},
      statePath: this.store.path,
      sessions: this.store.snapshot()
    };
  }
  getActiveSession(roleId) {
    const active = this.store.findForRole(roleId);
    return active ? toSessionRecord(active.binding, active.sessionId) : void 0;
  }
  getSessionForTicket(ticketId) {
    const active = this.store.findActiveWorkerForTicket(ticketId);
    return active ? toSessionRecord(active.binding, active.sessionId) : void 0;
  }
  ensure(input = {}) {
    return this.serialized(
      () => this.store.withLock(
        () => ensureHostCoordinatorBound(input, {
          ...this.baseCtx(),
          disposed: this.disposed,
          hostAttached: this.hostAttached,
          hostModel: this.hostModel,
          setHostAttached: (v) => {
            this.hostAttached = v;
          },
          setHostModel: (m) => {
            this.hostModel = m;
          },
          recorder: this.recorder,
          syncLocked: () => this.syncLocked()
        })
      )
    );
  }
  sync() {
    return this.runLockedSync(() => this.syncLocked());
  }
  recycleSession(input) {
    if (this.disposed) return Promise.reject(new SlotRecycleError(400, "\u4F1A\u8BDD\u7F16\u6392\u5668\u5DF2\u91CA\u653E"));
    return this.serialized(() => this.store.withLock(() => executeSlotRecycle(input, this.recycleContext())));
  }
  handleRework(payload) {
    const rec = payload && typeof payload === "object" ? payload : null;
    const ticketId = typeof rec?.ticketId === "string" ? rec.ticketId.trim() : "";
    if (!ticketId) return Promise.resolve({ ...EMPTY_SYNC });
    const reason = typeof rec?.reason === "string" ? rec.reason.trim() : "\u8BF7\u6309\u8FD4\u5DE5\u8BF4\u660E\u4FEE\u6539";
    return this.runLockedSync(async () => {
      const result = { spawned: [], notified: [], failed: [] };
      await handleTicketRework(ticketId, reason, this.dispatchContext(), result);
      return result;
    });
  }
  handleWorktreeMerged(payload) {
    const rawId = payload && typeof payload === "object" ? payload.ticketId : void 0;
    const ticketId = typeof rawId === "string" ? rawId.trim() : "";
    if (!ticketId) return Promise.resolve({ ...EMPTY_SYNC });
    return this.runLockedSync(async () => {
      const result = { spawned: [], notified: [], failed: [] };
      await releaseWorkerSlotForTicket(ticketId, this.dispatchContext(), result);
      const drained = await this.syncLocked();
      result.spawned.push(...drained.spawned);
      result.notified.push(...drained.notified);
      result.failed.push(...drained.failed);
      if (drained.qaSessionId) result.qaSessionId = drained.qaSessionId;
      return result;
    });
  }
  handleQaReviewed(payload) {
    if (this.disposed || !this.hostAttached || !payload || typeof payload !== "object") {
      return Promise.resolve({ ...EMPTY_SYNC });
    }
    const rec = payload;
    return this.serialized(async () => {
      const mergeResult = { spawned: [], notified: [], failed: [] };
      await this.store.withLock(
        () => completeReviewedTicket(rec, this.dispatchContext(), mergeResult, () => this.syncLocked())
      );
      await wakeCoordinatorOnReview(payload, this.wakeContext());
      return mergeResult;
    });
  }
  handleWorktreeConflict(payload) {
    return this.disposed || !this.hostAttached ? Promise.resolve(false) : this.serialized(() => wakeCoordinatorOnConflict(payload, this.wakeContext()));
  }
  handleQuestionResolved(payload) {
    if (this.disposed || !this.hostAttached) return Promise.resolve(false);
    return this.serialized(async () => {
      const coordOk = await wakeCoordinatorOnQuestionResolved(payload, this.wakeContext());
      const workerOk = await this.dialogue.pushQuestionResolution(payload);
      return coordOk || workerOk;
    });
  }
  handleAgentSync(payload) {
    if (this.disposed || !this.hostAttached) return Promise.resolve(false);
    return this.serialized(async () => {
      const woke = await wakeCoordinatorOnHumanSync(payload, this.wakeContext());
      if (woke) {
        const tid = payload && typeof payload === "object" ? payload.ticketId : void 0;
        if (typeof tid === "string") this.dialogue.resetForTicket(tid);
        return true;
      }
      return this.dialogue.routeAgentSync(payload);
    });
  }
  handleTicketIntervene(payload) {
    return this.disposed || !this.hostAttached ? Promise.resolve({ delivered: false, reason: "no-active-worker" }) : this.serialized(() => this.dialogue.deliverTicketIntervene(payload));
  }
  resetDialogueForTicket(payload) {
    const rec = payload && typeof payload === "object" ? payload : void 0;
    if (typeof rec?.ticketId === "string") this.dialogue.resetForTicket(rec.ticketId);
    if (Array.isArray(rec?.ticketIds)) {
      for (const id of rec.ticketIds) if (typeof id === "string") this.dialogue.resetForTicket(id);
    }
  }
  handleTicketStarted(payload) {
    return this.runLockedSync(async () => {
      const result = { spawned: [], notified: [], failed: [] };
      await dispatchStartedTicket(payload, this.dispatchContext(), result);
      return result;
    });
  }
  handleTicketCompleted(payload) {
    return this.runLockedSync(
      () => handleFastTrackCompleted(payload, this.dispatchContext(), this.wakeContext(), () => this.syncLocked())
    );
  }
  startWatching() {
  }
  stopWatching() {
  }
  dispose() {
    this.disposed = true;
  }
  setOffPeakGate(gate) {
    this.offpeakGate = gate;
  }
  getHostModel() {
    return this.hostModel;
  }
  listActiveWorkers() {
    return this.store.busyWorkers().filter(({ binding }) => Boolean(binding.activeTicketId)).map(({ sessionId, binding }) => ({ sessionId, roleId: binding.roleId, ticketId: binding.activeTicketId, model: binding.model }));
  }
  async steerWorkerSession(sessionId, roleId, message) {
    const target = resolveDriverTarget(roleId, { getRoles: this.options.getRoles, getRuntimes: () => this.options.getRuntimes?.() ?? [] });
    if ("failure" in target) return;
    await notifyTickets(target.driver, target.driverId, roleId, sessionId, [], this.turnTimeoutMs, "steer", "worker", message);
  }
  async pauseWorkerTicketForOffPeak(sessionId, roleId, ticketId) {
    await this.serialized(() => this.store.withLock(
      () => pauseWorkerForOffPeak(sessionId, roleId, ticketId, this.dispatchContext(), (data, summary) => this.recorder.record("session.bound", data, summary))
    ));
  }
  serialized(work) {
    const run = this.chain.then(work, work);
    this.chain = run.then(() => void 0, () => void 0);
    return run;
  }
  runLockedSync(work) {
    if (this.disposed || !this.hostAttached) return Promise.resolve({ ...EMPTY_SYNC });
    return this.serialized(() => this.store.withLock(work));
  }
  async syncLocked() {
    const result = { spawned: [], notified: [], failed: [] };
    if (this.disposed || !this.hostAttached) return result;
    const dctx = this.dispatchContext();
    for (const ticket of scanBacklogTickets(this.ticketsRoot, this.options.workspaceDir)) {
      await dispatchBacklogTicket(ticket, dctx, result);
    }
    await syncQaReviewTickets(dctx, this.qaState, result);
    return result;
  }
  baseCtx() {
    return {
      workspaceDir: this.options.workspaceDir,
      ticketsRoot: this.ticketsRoot,
      cwd: this.cwd,
      coordinatorRoleId: this.coordinatorRoleId,
      store: this.store,
      timeline: this.options.timeline,
      getRoles: this.options.getRoles,
      getRuntimes: () => this.options.getRuntimes?.() ?? [],
      wokenKeys: this.wokenKeys,
      emit: this.options.emit,
      save: () => this.recorder.save()
    };
  }
  dispatchContext() {
    return {
      ...this.baseCtx(),
      workerRoleId: this.workerRoleId,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      spawnTimeoutMs: this.spawnTimeoutMs,
      turnTimeoutMs: this.turnTimeoutMs,
      getWorkerPrepHooks: () => this.options.getWorkerPrepHooks?.() ?? [],
      readHumanMessages: this.options.readHumanMessages,
      getHostSessionTurnState: this.options.getHostSessionTurnState,
      onWorkerTurnSettled: async (info) => {
        await checkWorkerUnsubmittedIdle(info, this.turnReceiptContext());
      },
      spawnContext: () => this.spawnContext(),
      hostModel: () => this.hostModel,
      offpeakGate: this.offpeakGate,
      announceSpawn: (record, source) => this.recorder.announceSpawn(record, source),
      recordFailure: (failure2) => this.recorder.recordFailure(failure2)
    };
  }
  wakeContext() {
    return this.baseCtx();
  }
  turnReceiptContext() {
    return {
      ...this.baseCtx(),
      wakeContext: () => this.wakeContext(),
      getHostSessionTurnState: this.options.getHostSessionTurnState,
      hasActiveTool: this.options.hasActiveTool
    };
  }
  recycleContext() {
    return {
      ...this.baseCtx(),
      spawnContext: () => this.spawnContext(),
      announceSpawn: (record, source) => this.recorder.announceSpawn(record, source),
      resetDialogueForTicket: (ticketId) => this.dialogue.resetForTicket(ticketId)
    };
  }
  spawnContext() {
    return {
      getRoles: this.options.getRoles,
      getRuntimes: () => this.options.getRuntimes?.() ?? [],
      hostModel: () => this.hostModel,
      cwd: this.cwd,
      timeoutMs: this.spawnTimeoutMs,
      turnTimeoutMs: this.turnTimeoutMs,
      getBootMemory: this.options.getBootMemory,
      bind: (sessionId, roleId, model, extra) => this.store.bind(sessionId, roleId, model, extra),
      save: () => this.recorder.save()
    };
  }
};

// parts/session-orchestrator/jump-coordinator.ts
import { execFile as execFile2 } from "node:child_process";
var WINDOW_BY_NAME = {
  antigravity: "Antigravity",
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor"
};
function inferClientTitle(sessionId, record) {
  const registered = record?.clientTitle?.trim();
  if (registered) return registered;
  const bare = String(sessionId || "").replace(/^external:/, "").trim().toLowerCase();
  for (const key of Object.keys(WINDOW_BY_NAME)) {
    if (bare === key || bare.startsWith(key)) return WINDOW_BY_NAME[key];
  }
  return bare || "\u5916\u90E8\u4E3B\u63A7";
}
function sendJson4(res, status, body) {
  const httpRes = res;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}
function readJsonBody3(req) {
  return new Promise((resolveBody) => {
    const on = req.on;
    if (typeof on !== "function") {
      resolveBody({});
      return;
    }
    let raw2 = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        const parsed = raw2 ? JSON.parse(raw2) : {};
        resolveBody(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        resolveBody({});
      }
    };
    on.call(req, "data", (chunk) => {
      if (raw2.length < 64e3) raw2 += String(chunk ?? "");
    });
    on.call(req, "end", finish);
    on.call(req, "error", finish);
  });
}
function osFocus(title) {
  const safe = title.replace(/[\r\n\0]/g, " ").trim().slice(0, 80);
  if (!safe) return Promise.resolve(false);
  return new Promise((resolveFocus) => {
    if (process.platform === "win32") {
      const script = "$ws = New-Object -ComObject WScript.Shell; if ($ws.AppActivate($env:WB_JUMP_TITLE)) { exit 0 } else { exit 1 }";
      execFile2(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: 4e3, env: { ...process.env, WB_JUMP_TITLE: safe } },
        (err) => resolveFocus(!err)
      );
      return;
    }
    if (process.platform === "darwin") {
      const appleSafe = safe.replace(/["\\]/g, " ");
      execFile2("osascript", ["-e", `tell application "${appleSafe}" to activate`], { timeout: 4e3 }, (err) => resolveFocus(!err));
      return;
    }
    resolveFocus(false);
  });
}
function createJumpCoordinatorHandler(deps) {
  let record = null;
  const shouldSkipOsFocus = () => Boolean(process.env.VITEST) || deps.disableOsFocus === true;
  const activate = async (title) => {
    if (typeof deps.focusWindow === "function") {
      try {
        return Boolean(await deps.focusWindow(title));
      } catch {
        return false;
      }
    }
    if (shouldSkipOsFocus()) return false;
    try {
      return await osFocus(title);
    } catch {
      return false;
    }
  };
  return async function jumpCoordinatorRoute(ctx) {
    const req = ctx.req;
    const method = String(req.method ?? "GET").toUpperCase();
    if (method !== "POST") {
      sendJson4(ctx.res, 405, { ok: false, error: `jump-coordinator \u53EA\u652F\u6301 POST\uFF0C\u6536\u5230 ${method}` });
      return;
    }
    const body = await readJsonBody3(req);
    const action = typeof body.action === "string" && body.action.trim() ? body.action.trim() : "jump";
    if (action === "register") {
      const title2 = typeof body.clientTitle === "string" ? body.clientTitle.trim() : "";
      const pid = typeof body.clientPid === "number" && Number.isFinite(body.clientPid) ? body.clientPid : void 0;
      record = {
        ...title2 ? { clientTitle: title2 } : {},
        ...pid !== void 0 ? { clientPid: pid } : {},
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      sendJson4(ctx.res, 200, { ok: true, registered: record });
      return;
    }
    if (action !== "jump") {
      sendJson4(ctx.res, 400, { ok: false, error: `\u672A\u77E5 action\uFF1A${action}` });
      return;
    }
    const coordinatorSessionId = deps.getHostSessionId() || null;
    if (!coordinatorSessionId) {
      sendJson4(ctx.res, 200, { ok: true, mode: "unbound", coordinatorSessionId: null, activated: false });
      return;
    }
    if (!coordinatorSessionId.startsWith("external:")) {
      sendJson4(ctx.res, 200, { ok: true, mode: "internal", coordinatorSessionId, activated: true });
      return;
    }
    const title = inferClientTitle(coordinatorSessionId, record ?? void 0);
    const activated = await activate(title);
    sendJson4(ctx.res, 200, { ok: true, mode: "external", coordinatorSessionId, clientTitle: title, activated });
  };
}

// parts/session-orchestrator/offpeak-gate.ts
import { existsSync as existsSync29 } from "node:fs";
import { join as join31 } from "node:path";

// parts/session-orchestrator/offpeak-eval.ts
var MINUTE_MS = 6e4;
var DAY_MS = 24 * 60 * MINUTE_MS;
function pad2(n) {
  return String(n).padStart(2, "0");
}
function calendarParts(atMs, utcOffsetMin) {
  const shifted = new Date(atMs + utcOffsetMin * MINUTE_MS);
  const rawDay = shifted.getUTCDay();
  const weekday = rawDay === 0 ? 7 : rawDay;
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  return {
    year,
    month,
    day,
    weekday,
    minuteOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`
  };
}
function matchLiveSchedule(model, schedules) {
  const provider = String(model?.provider || "").trim().toLowerCase();
  const modelId = String(model?.model || "").trim().toLowerCase();
  const isDefaultHostModel = !provider && !modelId;
  const target = provider || modelId || "deepseek-host";
  if (!schedules?.length) return void 0;
  const matched = schedules.find((s) => {
    try {
      return new RegExp(s.providerPattern, "i").test(target);
    } catch {
      return false;
    }
  });
  return matched ?? (isDefaultHostModel ? schedules[0] : void 0);
}
function isPeakEligibleModel(model, schedules) {
  if (matchLiveSchedule(model, schedules)) return true;
  const provider = String(model?.provider || "").trim().toLowerCase();
  const modelId = String(model?.model || "").trim().toLowerCase();
  const target = provider || modelId;
  if (!target) return true;
  return /^deepseek(?:$|[-_])/.test(target);
}
function isPeakCalendarDay(atMs, schedule, calendar) {
  const parts = calendarParts(atMs, schedule.utcOffsetMin);
  if (schedule.holidaysOffPeak && calendar?.holidays.includes(parts.dateKey)) return false;
  const isAdjustedWorkday = Boolean(calendar?.adjustedWorkdays.includes(parts.dateKey));
  const isWeekend = parts.weekday === 6 || parts.weekday === 7;
  if (isWeekend && schedule.weekendsOffPeak && !isAdjustedWorkday) return false;
  if (!isAdjustedWorkday && !schedule.peakWeekdays.includes(parts.weekday)) return false;
  return true;
}
function isPeakInstant(atMs, schedule, calendar, yesterdayCalendar) {
  const parts = calendarParts(atMs, schedule.utcOffsetMin);
  const min = parts.minuteOfDay;
  const todayOk = isPeakCalendarDay(atMs, schedule, calendar);
  const yestCal = yesterdayCalendar ?? calendar;
  const yesterdayOk = isPeakCalendarDay(atMs - DAY_MS, schedule, yestCal);
  return schedule.windows.some((w) => {
    const endMin = w.endMin > 1440 ? w.endMin - 1440 : w.endMin;
    if (w.endMin <= 1440 && w.startMin <= w.endMin) return todayOk && min >= w.startMin && min < w.endMin;
    if (min >= w.startMin) return todayOk;
    if (min < endMin) return yesterdayOk;
    return false;
  });
}
function findNextPhaseChange(atMs, schedule, holidaysByYear) {
  const nowParts = calendarParts(atMs, schedule.utcOffsetMin);
  const calNow = holidaysByYear[String(nowParts.year)];
  const calYest = holidaysByYear[String(calendarParts(atMs - DAY_MS, schedule.utcOffsetMin).year)];
  const currentPeak = isPeakInstant(atMs, schedule, calNow, calYest);
  const offsetMs = schedule.utcOffsetMin * MINUTE_MS;
  const midnight = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day) - offsetMs;
  const candidates = /* @__PURE__ */ new Set();
  for (let d = -1; d <= 14; d += 1) {
    const base = midnight + d * DAY_MS;
    candidates.add(base);
    for (const w of schedule.windows) {
      candidates.add(base + w.startMin * MINUTE_MS);
      const endMin = w.endMin > 1440 ? w.endMin - 1440 : w.endMin;
      candidates.add(base + endMin * MINUTE_MS);
    }
  }
  const sorted = [...candidates].sort((a, b) => a - b);
  for (const ts of sorted) {
    if (ts <= atMs) continue;
    const p = calendarParts(ts, schedule.utcOffsetMin);
    const yp = calendarParts(ts - DAY_MS, schedule.utcOffsetMin);
    if (isPeakInstant(ts, schedule, holidaysByYear[String(p.year)], holidaysByYear[String(yp.year)]) !== currentPeak) {
      return { nextSwitchAt: ts, msUntilSwitch: Math.max(0, ts - atMs) };
    }
  }
  return { nextSwitchAt: atMs + 12 * 60 * MINUTE_MS, msUntilSwitch: 12 * 60 * MINUTE_MS };
}
function evaluateRoleGate(nowMs, model, cache, config) {
  if (config.mode === "off") return { status: "off", canDispatch: true };
  if (!isPeakEligibleModel(model, cache?.schedules)) {
    return { status: "flat", canDispatch: true };
  }
  const schedule = matchLiveSchedule(model, cache?.schedules);
  if (!schedule || !schedule.windows.length) {
    return {
      status: "unavailable",
      canDispatch: false,
      reason: "\u5B9E\u65F6\u5CF0\u8C37\u5B9A\u4EF7\u5C1A\u672A\u62C9\u53D6\u6210\u529F\uFF0C\u5DF2\u5B89\u5168\u6682\u7F13\u5CF0\u8C37\u8BA1\u4EF7\u89D2\u8272\u6D3E\u5355\uFF08\u8BF7\u70B9\u5237\u65B0\u6216\u4F7F\u7528\u26A1\u6025\u5355\uFF09"
    };
  }
  const nowParts = calendarParts(nowMs, schedule.utcOffsetMin);
  const holidaysByYear = cache?.holidaysByYear ?? {};
  const yearCal = holidaysByYear[String(nowParts.year)];
  if (schedule.holidaysOffPeak && !yearCal) {
    return {
      status: "unavailable",
      canDispatch: false,
      schedule,
      reason: `${nowParts.year} \u5E74\u6CD5\u5B9A\u8282\u5047\u65E5\u5C1A\u672A\u62C9\u53D6\u6210\u529F\uFF0C\u5DF2\u5B89\u5168\u6682\u7F13\u6D3E\u5355\u4EE5\u9632\u8BEF\u5224\u8C03\u4F11/\u8282\u5047\u65E5`
    };
  }
  const yestCal = holidaysByYear[String(calendarParts(nowMs - DAY_MS, schedule.utcOffsetMin).year)];
  const peakNow = isPeakInstant(nowMs, schedule, yearCal, yestCal);
  const next = findNextPhaseChange(nowMs, schedule, holidaysByYear);
  if (peakNow) {
    return {
      status: "peak",
      canDispatch: false,
      schedule,
      nextSwitchAt: next.nextSwitchAt,
      msUntilSwitch: next.msUntilSwitch,
      reason: `\u5F53\u524D\u5904\u4E8E ${schedule.label} \u5CF0\u65F6\uFF0C\u7B49\u5F85\u8FDB\u5165\u8C37\u4EF7\u81EA\u52A8\u5F00\u95F8`
    };
  }
  const bufMs = Math.max(0, config.startBufferSec) * 1e3;
  if (bufMs > 0) {
    const prevParts = calendarParts(nowMs - bufMs, schedule.utcOffsetMin);
    const prevYest = calendarParts(nowMs - bufMs - DAY_MS, schedule.utcOffsetMin);
    if (isPeakInstant(nowMs - bufMs, schedule, holidaysByYear[String(prevParts.year)], holidaysByYear[String(prevYest.year)])) {
      const prevChange = findNextPhaseChange(nowMs - bufMs, schedule, holidaysByYear);
      const readyAt = prevChange.nextSwitchAt + bufMs;
      return {
        status: "buffer",
        canDispatch: false,
        schedule,
        nextSwitchAt: readyAt,
        msUntilSwitch: Math.max(0, readyAt - nowMs),
        reason: `\u521A\u5207\u5165\u8C37\u4EF7\uFF0C\u9632\u65F6\u949F\u6F02\u79FB\u7F13\u51B2 ${config.startBufferSec} \u79D2\u540E\u5F00\u95F8`
      };
    }
  }
  const stopWindowMs = config.mode === "checkpoint" ? Math.max(0, config.stopMinutes) * MINUTE_MS : 0;
  if (stopWindowMs > 0 && next.msUntilSwitch <= stopWindowMs) {
    const resume = findNextPhaseChange(next.nextSwitchAt + 1e3, schedule, holidaysByYear);
    return {
      status: "buffer",
      canDispatch: false,
      schedule,
      nextSwitchAt: resume.nextSwitchAt,
      msUntilSwitch: Math.max(0, resume.nextSwitchAt - nowMs),
      reason: `\u4E34\u8FD1\u5CF0\u4EF7\u524D ${config.stopMinutes} \u5206\u949F\u6682\u505C\u7EBF\uFF0C\u5DF2\u6682\u7F13\u65B0\u5355\u6D3E\u53D1`
    };
  }
  return {
    status: "offpeak",
    canDispatch: true,
    schedule,
    nextSwitchAt: next.nextSwitchAt,
    msUntilSwitch: next.msUntilSwitch
  };
}

// parts/session-orchestrator/offpeak-live.ts
import { existsSync as existsSync28, mkdirSync as mkdirSync15, readFileSync as readFileSync21, renameSync as renameSync10, writeFileSync as writeFileSync12 } from "node:fs";
import { dirname as dirname10, join as join30 } from "node:path";
var DEFAULT_DEEPSEEK_PRICING_URL = "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/";
function validateCustomPricingUrl(raw2) {
  if (typeof raw2 !== "string") return void 0;
  const trimmed = raw2.trim();
  if (!trimmed) return void 0;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("customPricingUrl \u4E0D\u662F\u5408\u6CD5 URL");
  }
  if (parsed.protocol !== "https:") throw new Error("customPricingUrl \u5FC5\u987B\u4F7F\u7528 https:// \u534F\u8BAE");
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host === "::1" || host === "::" || host.endsWith(".local") || host.endsWith(".internal") || /^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host) || /^127\./.test(host) || /^10\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host) || /^0\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) {
    throw new Error(`\u51FA\u4E8E\u5B89\u5168\u9650\u5236\u62D2\u7EDD\u5185\u7F51\u6216\u56DE\u73AF\u5730\u5740\uFF1A${host}`);
  }
  return parsed.toString();
}
function defaultOffPeakConfig() {
  return { mode: "off", checkpointMinutes: 5, stopMinutes: 1, startBufferSec: 5 };
}
function readJsonSafe(path) {
  try {
    return existsSync28(path) ? JSON.parse(readFileSync21(path, "utf8")) : null;
  } catch {
    return null;
  }
}
function writeJsonAtomic2(path, data) {
  mkdirSync15(dirname10(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync12(tmp, `${JSON.stringify(data, null, 2)}
`, "utf8");
  renameSync10(tmp, path);
}
function loadOffPeakConfig(dshRoot) {
  const saved = readJsonSafe(join30(dshRoot, "workbench-v2", "offpeak-config.json"));
  const base = defaultOffPeakConfig();
  if (!saved || typeof saved !== "object") return base;
  const mode = saved.mode === "new-only" || saved.mode === "checkpoint" ? saved.mode : "off";
  const num = (v, fb, min, max) => typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fb;
  return {
    mode,
    checkpointMinutes: num(saved.checkpointMinutes, base.checkpointMinutes, 1, 30),
    stopMinutes: num(saved.stopMinutes, base.stopMinutes, 0, 15),
    startBufferSec: num(saved.startBufferSec, base.startBufferSec, 0, 60),
    ...typeof saved.customPricingUrl === "string" && saved.customPricingUrl.trim() ? { customPricingUrl: saved.customPricingUrl.trim() } : {}
  };
}
function saveOffPeakConfig(dshRoot, cfg) {
  writeJsonAtomic2(join30(dshRoot, "workbench-v2", "offpeak-config.json"), cfg);
}
function loadLiveCache(dshRoot) {
  const raw2 = readJsonSafe(join30(dshRoot, "workbench-v2", "offpeak-live-cache.json"));
  if (!raw2 || typeof raw2 !== "object" || !Array.isArray(raw2.schedules)) return null;
  return {
    fetchedAt: typeof raw2.fetchedAt === "string" ? raw2.fetchedAt : "",
    schedules: raw2.schedules,
    holidaysByYear: raw2.holidaysByYear && typeof raw2.holidaysByYear === "object" ? raw2.holidaysByYear : {},
    errors: Array.isArray(raw2.errors) ? raw2.errors : []
  };
}
function saveLiveCache(dshRoot, cache) {
  writeJsonAtomic2(join30(dshRoot, "workbench-v2", "offpeak-live-cache.json"), cache);
}
function pad22(n) {
  return String(n).padStart(2, "0");
}
function toMinutes(hStr, mStr) {
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 24 || m < 0 || m > 59) return -1;
  return h * 60 + m;
}
function parseDeepSeekPricingHtml(html, sourceUrl, fetchedAt) {
  if (typeof html !== "string" || !html.trim()) return null;
  const plain = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
  const clauseMatch = /(?:北京时间|UTC\+8|Mon(?:day)?\s*[-–to]+\s*Fri(?:day)?).{0,180}?(?:高峰时段|peak\s*hours?).{0,220}/i.exec(plain) ?? /(?:高峰时段|peak\s*hours?).{0,220}/i.exec(plain);
  if (!clauseMatch) return null;
  const clause = clauseMatch[0];
  const windows = [];
  const winRe = /(\d{1,2}):(\d{2})\s*[-–—~至到to]+\s*(\d{1,2}):(\d{2})/gi;
  let m;
  while ((m = winRe.exec(clause)) !== null) {
    const startMin = toMinutes(m[1], m[2]);
    const endMin = toMinutes(m[3], m[4]);
    if (startMin >= 0 && endMin >= 0 && startMin !== endMin) {
      windows.push({ startMin, endMin, label: `${pad22(Number(m[1]))}:${m[2]}-${pad22(Number(m[3]))}:${m[4]}` });
    }
  }
  if (!windows.length) return null;
  const surround = plain.slice(Math.max(0, clauseMatch.index - 120), clauseMatch.index + 320);
  const peakWeekdays = /(?:周一[至到-]周五|Mon(?:day)?\s*[-–to]+\s*Fri(?:day)?)/i.test(surround) ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5];
  const holidaysOffPeak = /(?:法定节假日|statutory\s*holidays?)/i.test(surround);
  const weekendsOffPeak = /(?:周末|weekends?)/i.test(surround) || /空闲时段/.test(surround);
  let offPeakMultiplier = 0.5;
  const fold = /(\d(?:\.\d)?)\s*折/.exec(surround);
  if (fold) offPeakMultiplier = Number(fold[1]) / 10;
  else if (/一半|50%|half/i.test(surround)) offPeakMultiplier = 0.5;
  return {
    id: "deepseek-api",
    providerPattern: "^deepseek(?:$|[-_])",
    label: "DeepSeek \u5B98\u7F51\u5B9E\u65F6\u5CF0\u8C37\u4EF7",
    utcOffsetMin: 480,
    peakWeekdays,
    windows,
    weekendsOffPeak,
    holidaysOffPeak,
    offPeakMultiplier,
    sourceUrl,
    fetchedAt
  };
}
function parseHolidayPayload(raw2, year, sourceUrl, fetchedAt) {
  if (!raw2 || typeof raw2 !== "object") return null;
  const obj = raw2;
  const holidays = [];
  const adjustedWorkdays = [];
  if (Array.isArray(obj.days)) {
    for (const item of obj.days) {
      if (!item || typeof item !== "object") continue;
      const d = item;
      const date = typeof d.date === "string" ? d.date.trim() : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (d.isOffDay === true) holidays.push(date);
      else if (d.isOffDay === false) adjustedWorkdays.push(date);
    }
  } else if (obj.code === 0 && obj.holiday && typeof obj.holiday === "object") {
    for (const val of Object.values(obj.holiday)) {
      if (!val || typeof val !== "object") continue;
      const d = val;
      const date = typeof d.date === "string" ? d.date.trim() : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (d.holiday === true) holidays.push(date);
      else if (d.holiday === false) adjustedWorkdays.push(date);
    }
  } else {
    return null;
  }
  if (!holidays.length && !adjustedWorkdays.length) return null;
  return {
    year,
    holidays: [...new Set(holidays)].sort(),
    adjustedWorkdays: [...new Set(adjustedWorkdays)].sort(),
    sourceUrl,
    fetchedAt
  };
}
function readLocalCustomSchedules(dshRoot) {
  const custom = readJsonSafe(join30(dshRoot, "workbench-v2", "offpeak-sources.json"));
  return Array.isArray(custom?.schedules) ? custom.schedules : [];
}
async function fetchText(url, fetchFn) {
  const res = await fetchFn(url, {
    headers: { "user-agent": "dsh-exoskeleton-offpeak/1.0" },
    signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(8e3) : void 0
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  return await res.text();
}
async function fetchLiveOffPeakData(opts) {
  const fetchFn = opts.fetchFn ?? fetch;
  const fetchedAt = (/* @__PURE__ */ new Date()).toISOString();
  const pricingUrl = opts.customPricingUrl || DEFAULT_DEEPSEEK_PRICING_URL;
  const errors = [];
  const schedules = [];
  try {
    const html = await fetchText(pricingUrl, fetchFn);
    const parsed = parseDeepSeekPricingHtml(html, pricingUrl, fetchedAt);
    if (parsed) schedules.push(parsed);
    else errors.push(`\u672A\u80FD\u4ECE\u5B98\u7F51\u5B9A\u4EF7\u9875\u89E3\u6790\u5CF0\u8C37\u65F6\u6BB5\uFF1A${pricingUrl}`);
  } catch (err) {
    errors.push(`\u62C9\u53D6\u5B9A\u4EF7\u9875\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`);
  }
  for (const extra of readLocalCustomSchedules(opts.dshRoot)) {
    if (extra && !schedules.some((s) => s.id === extra.id)) schedules.push(extra);
  }
  if (!schedules.length && opts.previous?.schedules?.length) {
    schedules.push(...opts.previous.schedules);
  }
  const holidaysByYear = { ...opts.previous?.holidaysByYear ?? {} };
  for (const year of [...new Set(opts.years)]) {
    const candidates = [
      `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/${year}.json`,
      `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`,
      `https://timor.tech/api/holiday/year/${year}`
    ];
    let loaded = null;
    const yearErrs = [];
    for (const url of candidates) {
      try {
        const raw2 = JSON.parse(await fetchText(url, fetchFn));
        const cal = parseHolidayPayload(raw2, year, url, fetchedAt);
        if (cal) {
          loaded = cal;
          break;
        }
        yearErrs.push(`${url}: \u683C\u5F0F\u4E0D\u53EF\u8BC6\u522B`);
      } catch (err) {
        yearErrs.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (loaded) holidaysByYear[String(year)] = loaded;
    else errors.push(`${year} \u5E74\u6CD5\u5B9A\u8282\u5047\u65E5\u6293\u53D6\u5931\u8D25\uFF08${yearErrs.join("; ")}\uFF09`);
  }
  const next = {
    fetchedAt: schedules.length ? fetchedAt : opts.previous?.fetchedAt || "",
    schedules,
    holidaysByYear,
    errors
  };
  saveLiveCache(opts.dshRoot, next);
  return next;
}

// parts/session-orchestrator/offpeak-route.ts
function createOffPeakRouteHandler(host) {
  return async ({ req, res }) => {
    const httpReq = req;
    const httpRes = res;
    const send = (status, data) => {
      httpRes.statusCode = status;
      httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
      httpRes.setHeader?.("cache-control", "no-store");
      httpRes.end?.(JSON.stringify(data));
    };
    if ((httpReq.method || "GET").toUpperCase() === "GET") {
      if (!host.isOffMode() && host.isStale()) void host.refresh(false).catch(() => {
      });
      send(200, host.getSnapshot());
      return;
    }
    let body = {};
    if (httpReq.body && typeof httpReq.body === "object" && !Array.isArray(httpReq.body)) {
      body = httpReq.body;
    } else if (typeof httpReq[Symbol.asyncIterator] === "function") {
      const chunks = [];
      let total = 0;
      for await (const c of httpReq) {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
        total += buf.length;
        if (total > 256 * 1024) {
          send(413, { error: "\u8BF7\u6C42\u4F53\u8D85\u8FC7\u4E0A\u9650" });
          return;
        }
        chunks.push(buf);
      }
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        send(400, { error: "\u975E\u6CD5 JSON" });
        return;
      }
    }
    const action = typeof body.action === "string" ? body.action.trim() : "configure";
    if (action === "refresh") {
      await host.refresh(true);
      send(200, { ok: true, offpeak: host.getSnapshot() });
      return;
    }
    if (action === "exempt") {
      const ticketId = typeof body.ticketId === "string" ? body.ticketId.trim() : "";
      if (!ticketId) {
        send(400, { error: "\u7F3A\u5C11 ticketId" });
        return;
      }
      const urgent = body.urgent !== false;
      updateTicketMeta(host.ticketsRoot, host.workspaceDir, ticketId, { urgent });
      await host.exemptTicket(ticketId, urgent);
      send(200, { ok: true, ticketId, urgent, offpeak: host.getSnapshot() });
      return;
    }
    const patch = { ...body };
    if ("customPricingUrl" in body) {
      if (typeof body.customPricingUrl === "string" && !body.customPricingUrl.trim()) {
        patch.clearCustomPricingUrl = true;
        delete patch.customPricingUrl;
      } else {
        try {
          patch.customPricingUrl = validateCustomPricingUrl(body.customPricingUrl);
        } catch (err) {
          send(400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }
    }
    const offpeak = await host.configure(patch);
    send(200, { ok: true, offpeak });
  };
}

// parts/session-orchestrator/offpeak-gate.ts
var PRICING_TTL_MS = 6 * 36e5;
var HOLIDAY_TTL_MS = 24 * 36e5;
var OffPeakGate = class {
  deps;
  now;
  config;
  liveCache;
  refreshPromise = null;
  deferredIds = /* @__PURE__ */ new Set();
  checkpointed = /* @__PURE__ */ new Set();
  timer = null;
  disposed = false;
  constructor(deps) {
    this.deps = deps;
    this.now = deps.nowFn ?? Date.now;
    this.config = loadOffPeakConfig(deps.dshRoot);
    this.liveCache = loadLiveCache(deps.dshRoot);
    if (this.config.mode !== "off") {
      this.rearmTimer();
      if (this.isStale()) void this.refresh(false).catch(() => {
      });
    }
  }
  utcOffsetMin() {
    return this.liveCache?.schedules[0]?.utcOffsetMin ?? 480;
  }
  currentYear(ms = this.now()) {
    return new Date(ms + this.utcOffsetMin() * 6e4).getUTCFullYear();
  }
  refreshYears(ms = this.now()) {
    const shifted = new Date(ms + this.utcOffsetMin() * 6e4);
    const yr = shifted.getUTCFullYear();
    return shifted.getUTCMonth() === 11 ? [yr, yr + 1] : [yr];
  }
  collectEvaluatedRoles() {
    const ids = /* @__PURE__ */ new Set([this.deps.workerRoleId]);
    for (const w of this.deps.getActiveWorkers()) {
      if (w.roleId) ids.add(w.roleId);
    }
    for (const t of scanBacklogTickets(this.deps.ticketsRoot, this.deps.workspaceDir)) {
      if (t.roleId) ids.add(t.roleId);
    }
    return [...ids];
  }
  evaluateAggregate(ms = this.now()) {
    const roleIds = this.collectEvaluatedRoles();
    const roleStates = [];
    let primary = evaluateRoleGate(ms, this.deps.getRoleModel(this.deps.workerRoleId), this.liveCache, this.config);
    let anyCan = false;
    let firstBlocked;
    for (const rid of roleIds) {
      const model = this.deps.getRoleModel(rid);
      const res = evaluateRoleGate(ms, model, this.liveCache, this.config);
      roleStates.push({ roleId: rid, status: res.status, canDispatch: res.canDispatch });
      if (res.status === "flat") continue;
      if (res.canDispatch) anyCan = true;
      else if (!firstBlocked) firstBlocked = res;
    }
    if (firstBlocked && primary.canDispatch && roleStates.every((r) => r.status === "flat" || !r.canDispatch)) {
      primary = firstBlocked;
    }
    return { primary, roleStates, anyCan };
  }
  isStale(ms = this.now()) {
    if (!this.liveCache?.schedules.length || !this.liveCache.fetchedAt) return true;
    const fetchedMs = Date.parse(this.liveCache.fetchedAt);
    if (!Number.isFinite(fetchedMs) || ms - fetchedMs > PRICING_TTL_MS) return true;
    for (const yr of this.refreshYears(ms)) {
      const cal = this.liveCache.holidaysByYear[String(yr)];
      if (!cal || !cal.fetchedAt) return true;
      const calMs = Date.parse(cal.fetchedAt);
      if (!Number.isFinite(calMs) || ms - calMs > HOLIDAY_TTL_MS) return true;
    }
    return false;
  }
  refresh(force = false) {
    if (this.refreshPromise) return this.refreshPromise;
    if (!force && !this.isStale() && this.liveCache) return Promise.resolve(this.liveCache);
    this.refreshPromise = fetchLiveOffPeakData({
      dshRoot: this.deps.dshRoot,
      years: this.refreshYears(),
      fetchFn: this.deps.fetchFn,
      customPricingUrl: this.config.customPricingUrl,
      previous: this.liveCache
    }).then((cache) => {
      this.liveCache = cache;
      if (this.disposed) return cache;
      this.rearmTimer();
      this.emitState();
      const { anyCan } = this.evaluateAggregate();
      if (anyCan && this.deferredIds.size > 0) void this.deps.onWakeSync().catch(() => {
      });
      return cache;
    }).finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }
  checkTicket(ticket, roleModel, _roleId) {
    if (this.config.mode === "off" || ticket.urgent === true) {
      this.deferredIds.delete(ticket.ticketId);
      return { deferred: false };
    }
    if (ticket.skipQa === true && !isPeakEligibleModel(roleModel, this.liveCache?.schedules)) {
      this.deferredIds.delete(ticket.ticketId);
      return { deferred: false };
    }
    if (this.isStale()) void this.refresh(false).catch(() => {
    });
    const evalRes = evaluateRoleGate(this.now(), roleModel, this.liveCache, this.config);
    if (evalRes.canDispatch) {
      this.deferredIds.delete(ticket.ticketId);
      this.rearmTimer();
      return { deferred: false };
    }
    this.deferredIds.add(ticket.ticketId);
    this.rearmTimer();
    this.emitState();
    return { deferred: true, reason: evalRes.reason, nextSwitchAt: evalRes.nextSwitchAt };
  }
  emitState() {
    try {
      this.deps.emit?.("offpeak.updated", this.getSnapshot());
    } catch {
    }
  }
  clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
  rearmTimer() {
    this.clearTimer();
    if (this.disposed || this.config.mode === "off") return;
    const ms = this.now();
    const ev = evaluateRoleGate(ms, this.deps.getRoleModel(this.deps.workerRoleId), this.liveCache, this.config);
    if (!ev.nextSwitchAt) return;
    if (ev.status === "peak" || ev.status === "buffer") {
      const targetAt = ev.status === "peak" ? ev.nextSwitchAt + Math.max(0, this.config.startBufferSec) * 1e3 : ev.nextSwitchAt;
      this.scheduleAt(targetAt, () => {
        this.checkpointed.clear();
        this.deferredIds.clear();
        this.emitState();
        void this.deps.onWakeSync().catch(() => {
        });
        this.rearmTimer();
      });
      return;
    }
    if (ev.status === "offpeak" && this.config.mode === "checkpoint") {
      const steerAt = ev.nextSwitchAt - this.config.checkpointMinutes * 6e4;
      const stopAt = ev.nextSwitchAt - this.config.stopMinutes * 6e4;
      if (ms < steerAt) {
        this.scheduleAt(steerAt, () => {
          void this.runCheckpointSteer().finally(() => this.rearmTimer());
        });
      } else if (ms < stopAt) {
        void this.runCheckpointSteer();
        this.scheduleAt(stopAt, () => {
          void this.runPeakStop().finally(() => this.rearmTimer());
        });
      } else {
        void this.runPeakStop();
        this.scheduleAt(ev.nextSwitchAt + 1e3, () => this.rearmTimer());
      }
    }
  }
  scheduleAt(targetMs, fn) {
    const delay = Math.max(50, Math.min(targetMs - this.now(), 24 * 36e5));
    this.timer = setTimeout(() => {
      if (this.disposed) return;
      if (this.now() < targetMs - 50) {
        this.scheduleAt(targetMs, fn);
        return;
      }
      fn();
    }, delay);
    this.timer.unref?.();
  }
  async runCheckpointSteer() {
    const steered = [];
    if (this.config.mode !== "checkpoint") return steered;
    for (const w of this.deps.getActiveWorkers()) {
      const located = locateTicketDir(this.deps.ticketsRoot, w.ticketId);
      if (!located || located.column !== "in-progress") continue;
      const meta = readTicketMetaRecord(located.dir);
      if (meta.urgent === true) continue;
      const effModel = w.model ?? this.deps.getRoleModel(w.roleId);
      const ev = evaluateRoleGate(this.now(), effModel, this.liveCache, this.config);
      if (ev.status === "flat") continue;
      const key = `${w.sessionId}:${w.ticketId}`;
      if (this.checkpointed.has(key)) continue;
      this.checkpointed.add(key);
      const msg = `[\u5CF0\u8C37\u5B88\u536B\xB7\u5CF0\u524D\u5B58\u6863] \u5373\u5C06\u8FDB\u5165\u5CF0\u4EF7\u65F6\u6BB5\uFF0C\u8BF7\u7ACB\u5373\u505C\u6B62\u5F00\u542F\u65B0\u5927\u5757\u6539\u9020\uFF1A\u628A\u5F53\u524D\u5B8C\u6210\u60C5\u51B5\u3001\u5DF2\u6539\u6587\u4EF6\u3001\u963B\u585E\u70B9\u4E0E\u4E0B\u4E00\u6B65\u6E05\u5355\u5199\u5165\u672C\u5DE5\u5355 ticket.md \u5E76\u5728\u5F53\u524D\u9694\u79BB\u5DE5\u4F5C\u533A\u4FDD\u7559\u5DE5\u4F5C\u6811\u6539\u52A8\uFF1B\u7A0D\u540E\u5C06\u6682\u505C\u5E76\u7B49\u4E0B\u6B21\u8C37\u4EF7\u540C\u69FD\u7EED\u8DD1\u3002`;
      await this.deps.steerWorker(w.sessionId, w.roleId, msg);
      steered.push(w.ticketId);
      try {
        this.deps.timeline.append({
          kind: "system",
          topic: w.ticketId,
          actor: "offpeak-gate",
          summary: `\u5CF0\u524D\u5B58\u6863\u63D0\u9192\uFF1A\u5DF2\u5411 ${w.roleId} (${w.ticketId}) \u63A8\u9001\u8FDB\u5EA6\u6301\u4E45\u5316\u6307\u4EE4`
        });
      } catch {
      }
    }
    return steered;
  }
  async runPeakStop() {
    const paused = [];
    if (this.config.mode !== "checkpoint") return paused;
    for (const w of this.deps.getActiveWorkers()) {
      const located = locateTicketDir(this.deps.ticketsRoot, w.ticketId);
      if (!located || located.column !== "in-progress") continue;
      const meta = readTicketMetaRecord(located.dir);
      if (meta.urgent === true) continue;
      const effModel = w.model ?? this.deps.getRoleModel(w.roleId);
      const ev = evaluateRoleGate(this.now(), effModel, this.liveCache, this.config);
      if (ev.status === "flat") continue;
      await this.deps.stopWorkerForOffPeak(w.sessionId, w.roleId, w.ticketId);
      if (locateTicketDir(this.deps.ticketsRoot, w.ticketId)?.column === "backlog") {
        this.deferredIds.add(w.ticketId);
        paused.push(w.ticketId);
      }
    }
    if (paused.length) this.emitState();
    return paused;
  }
  async configure(patch) {
    const prevMode = this.config.mode;
    const nextMode = patch.mode === "new-only" || patch.mode === "checkpoint" || patch.mode === "off" ? patch.mode : this.config.mode;
    const clampInt = (v, fb, min, max) => typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fb;
    const nextUrl = patch.clearCustomPricingUrl ? void 0 : typeof patch.customPricingUrl === "string" && patch.customPricingUrl.trim() ? patch.customPricingUrl.trim() : this.config.customPricingUrl;
    this.config = {
      mode: nextMode,
      checkpointMinutes: clampInt(patch.checkpointMinutes, this.config.checkpointMinutes, 1, 30),
      stopMinutes: clampInt(patch.stopMinutes, this.config.stopMinutes, 0, 15),
      startBufferSec: clampInt(patch.startBufferSec, this.config.startBufferSec, 0, 60),
      ...nextUrl ? { customPricingUrl: nextUrl } : {}
    };
    saveOffPeakConfig(this.deps.dshRoot, this.config);
    if (this.config.mode !== "off" && this.isStale()) {
      await this.refresh(false).catch(() => {
      });
    }
    if (this.config.mode === "off") this.deferredIds.clear();
    this.rearmTimer();
    this.emitState();
    if (prevMode !== this.config.mode && this.config.mode === "off" || this.deferredIds.size > 0) {
      await this.deps.onWakeSync().catch(() => {
      });
    }
    return this.getSnapshot();
  }
  getSnapshot() {
    const ms = this.now();
    const yr = this.currentYear(ms);
    const workerModel = this.deps.getRoleModel(this.deps.workerRoleId);
    const { primary: ev, roleStates } = this.evaluateAggregate(ms);
    const yearCal = this.liveCache?.holidaysByYear[String(yr)];
    const deferredIds = [...this.deferredIds].filter((id) => existsSync29(join31(this.deps.ticketsRoot, "backlog", id)));
    return {
      mode: this.config.mode,
      status: ev.status,
      canDispatch: ev.canDispatch,
      ...ev.reason ? { reason: ev.reason } : {},
      ...ev.nextSwitchAt ? { nextSwitchAt: ev.nextSwitchAt } : {},
      ...ev.msUntilSwitch !== void 0 ? { msUntilSwitch: ev.msUntilSwitch } : {},
      checkpointMinutes: this.config.checkpointMinutes,
      stopMinutes: this.config.stopMinutes,
      startBufferSec: this.config.startBufferSec,
      ...this.config.customPricingUrl ? { customPricingUrl: this.config.customPricingUrl } : {},
      deferredIds,
      deferredCount: deferredIds.length,
      workerModel: workerModel ?? null,
      workerRoles: roleStates,
      schedule: ev.schedule ?? this.liveCache?.schedules[0] ?? null,
      holidayYear: yr,
      holidayCount: yearCal ? yearCal.holidays.length : 0,
      holidaySource: yearCal?.sourceUrl ?? null,
      fetchedAt: this.liveCache?.fetchedAt || null,
      errors: this.liveCache?.errors ?? [],
      refreshing: this.refreshPromise !== null
    };
  }
  createRouteHandler() {
    return createOffPeakRouteHandler({
      isStale: () => this.isStale(),
      isOffMode: () => this.config.mode === "off",
      refresh: (force) => this.refresh(force),
      getSnapshot: () => this.getSnapshot(),
      configure: (patch) => this.configure(patch),
      exemptTicket: async (ticketId, urgent) => {
        if (urgent) this.deferredIds.delete(ticketId);
        this.emitState();
        await this.deps.onWakeSync().catch(() => {
        });
      },
      ticketsRoot: this.deps.ticketsRoot,
      workspaceDir: this.deps.workspaceDir
    });
  }
  dispose() {
    this.disposed = true;
    this.clearTimer();
  }
};

// parts/session-orchestrator/index.ts
var ORCHESTRATOR_KEY = Symbol.for("dsh-workbench-v2.session-orchestrator.engine");
function injectedSessionId(config) {
  for (const key of ["sessionId", "hostSessionId"]) {
    const value = config?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return void 0;
}
function createSessionOrchestrator(options) {
  const host = options.hostRuntime ?? asSessionRuntime(options.config?.sessionRuntime);
  installRuntimeDrivers({
    getRuntimes: () => options.getRuntimes?.() ?? [],
    registerRuntime: options.registerRuntime,
    host
  });
  return new SessionOrchestrator(options);
}
function getSessionOrchestrator(chassis) {
  const value = chassis[ORCHESTRATOR_KEY];
  if (!value || typeof value !== "object") return void 0;
  const candidate = value;
  return typeof candidate.ensure === "function" && typeof candidate.sync === "function" && typeof candidate.snapshot === "function" ? value : void 0;
}
var mount = (chassis, env) => {
  const engine = createSessionOrchestrator({
    workspaceDir: env.workspaceDir,
    config: env.config,
    timeline: chassis.timeline,
    getRoles: () => chassis.getRoles(),
    getRuntimes: () => chassis.getRuntimes?.() ?? [],
    getWorkerPrepHooks: () => chassis.getWorkerPrepHooks?.() ?? [],
    getBootMemory: () => chassis.getBootMemory?.() ?? Promise.resolve(""),
    readHumanMessages: chassis.readHumanMessages,
    getHostSessionTurnState: chassis.getHostSessionTurnState,
    hasActiveTool: (sid) => Boolean(chassis.getLiveActivity?.()?.[sid]?.activeTool),
    registerRuntime: typeof chassis.registerRuntime === "function" ? (driver) => chassis.registerRuntime?.(driver) : void 0,
    emit: (event, payload) => chassis.emit(event, payload),
    signal: chassis.signal
  });
  chassis[ORCHESTRATOR_KEY] = engine;
  if (chassis.signal.aborted) {
    engine.dispose();
    delete chassis[ORCHESTRATOR_KEY];
    return;
  }
  chassis.registerRoute?.(
    "/jump-coordinator",
    createJumpCoordinatorHandler({
      getHostSessionId: () => engine.snapshot().hostSessionId,
      disableOsFocus: env.config?.disableOsWindowFocus === true
    }),
    { kind: "exact" }
  );
  const workerRoleId = typeof env.config.workerRoleId === "string" && env.config.workerRoleId.trim() ? env.config.workerRoleId.trim() : "worker.dev";
  const configuredTickets = typeof env.config.ticketsRoot === "string" && env.config.ticketsRoot.trim() ? env.config.ticketsRoot.trim() : resolveTicketsRoot(env.workspaceDir);
  const gate = new OffPeakGate({
    workspaceDir: env.workspaceDir,
    dshRoot: resolveDshRoot(),
    ticketsRoot: configuredTickets,
    workerRoleId,
    getRoleModel: (roleId) => {
      const resolved = resolveRoleInheritance(roleId, chassis.getRoles());
      return normalizeModel(resolved?.runtime.model) ?? engine.getHostModel();
    },
    getActiveWorkers: () => engine.listActiveWorkers(),
    steerWorker: (sid, rid, msg) => engine.steerWorkerSession(sid, rid, msg),
    stopWorkerForOffPeak: (sid, rid, tid) => engine.pauseWorkerTicketForOffPeak(sid, rid, tid),
    onWakeSync: () => engine.sync(),
    emit: (event, payload) => chassis.emit(event, payload),
    timeline: chassis.timeline
  });
  engine.setOffPeakGate(gate);
  chassis.contributeState?.("offpeak", () => gate.getSnapshot());
  chassis.registerRoute?.("/offpeak", gate.createRouteHandler(), { kind: "exact" });
  chassis.registerRoute?.(
    "/dialogue",
    createDialogueRouteHandler({
      timeline: chassis.timeline,
      emit: (event, payload) => chassis.emit(event, payload)
    }),
    { kind: "exact" }
  );
  chassis.registerRoute?.("/sessions/recycle", createRecycleRouteHandler(engine), { kind: "exact" });
  const strParam = (v) => typeof v === "string" && v.trim() ? v.trim() : void 0;
  chassis.registerTool({
    name: "wb_orchestrator",
    description: "\u4F1A\u8BDD\u7F16\u6392\u63A7\u5236\u5DE5\u5177\uFF1A\u652F\u6301\u5355\u69FD\u539F\u5730\u70ED\u66FF\u6362\uFF08recycle\uFF0C\u4FDD\u7559\u9694\u79BB\u5DE5\u4F5C\u6811\u4E0E\u672A\u63D0\u4EA4\u6539\u52A8\u5E76\u6362\u65B0\u4F1A\u8BDD\u7EED\u8DD1\uFF09\u4E0E\u67E5\u770B\u7F16\u6392\u5FEB\u7167\uFF08status\uFF09\u3002",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "\u64CD\u4F5C\u7C7B\u578B\uFF1Arecycle | status", required: true },
      ticketId: { type: "string", description: "\u76EE\u6807\u5DE5\u5355 ID\uFF08recycle \u65F6\u5B9A\u4F4D\u5BF9\u5E94\u69FD\u4F4D\u4F1A\u8BDD\uFF09\u3002" },
      sessionId: { type: "string", description: "\u76EE\u6807\u4F1A\u8BDD ID\uFF08recycle \u65F6\u76F4\u63A5\u6307\u5B9A\u88AB\u66FF\u6362\u4F1A\u8BDD\uFF09\u3002" },
      roleId: { type: "string", description: "\u76EE\u6807\u89D2\u8272 ID\uFF08recycle \u65F6\u6309\u89D2\u8272\u67E5\u627E\u6D3B\u8DC3\u4F1A\u8BDD\uFF0C\u7981\u6B62\u6307\u5B9A coordinator\uFF09\u3002" },
      reason: { type: "string", description: "\u70ED\u66FF\u6362\u539F\u56E0\u6216\u65AD\u70B9\u4EA4\u63A5\u5907\u6CE8\uFF08recycle \u65F6\u5199\u5165\u65B0\u4F1A\u8BDD\u9996\u6761\u7EED\u8DD1\u63D0\u793A\uFF09\u3002" }
    },
    async execute(args) {
      const action = strParam(args.action) ?? "status";
      if (action === "recycle") {
        return engine.recycleSession({
          ticketId: strParam(args.ticketId),
          sessionId: strParam(args.sessionId),
          roleId: strParam(args.roleId),
          reason: strParam(args.reason)
        });
      }
      if (action === "status" || action === "snapshot") {
        let companionExtra = {};
        try {
          const raw2 = chassis.getStateContributions?.()?.mobileCompanion?.();
          if (raw2 && typeof raw2 === "object" && !Array.isArray(raw2)) {
            const rec = raw2;
            const dev = rec.mobileDevice && typeof rec.mobileDevice === "object" && !Array.isArray(rec.mobileDevice) ? rec.mobileDevice : void 0;
            const companionSummary = rec.companionSummary ?? {
              lanListening: Boolean(rec.lanListening),
              ...typeof rec.lanPort === "number" ? { lanPort: rec.lanPort } : {},
              online: Boolean(dev?.online),
              ...typeof dev?.deviceId === "string" ? { deviceId: dev.deviceId } : {}
            };
            companionExtra = {
              companionSummary,
              ...dev?.manifest !== void 0 ? { mobileDevice: { manifest: dev.manifest } } : {}
            };
          }
        } catch {
        }
        return { ok: true, ...engine.snapshot(), ...companionExtra };
      }
      throw new Error(`\u672A\u77E5\u7684 wb_orchestrator \u64CD\u4F5C\uFF1A${action}`);
    }
  });
  const offs = [
    chassis.on("ticket.dispatched", (p) => {
      engine.resetDialogueForTicket(p);
      void engine.sync().catch(() => {
      });
    }),
    chassis.on("ticket.released", (p) => {
      engine.resetDialogueForTicket(p);
      void engine.sync().catch(() => {
      });
    }),
    chassis.on("ticket.started", (payload) => {
      engine.resetDialogueForTicket(payload);
      void engine.handleTicketStarted(payload).catch(() => {
      });
    }),
    chassis.on("ticket.submitted", (p) => {
      engine.resetDialogueForTicket(p);
      void engine.sync().catch(() => {
      });
    }),
    chassis.on("ticket.completed", (payload) => {
      engine.resetDialogueForTicket(payload);
      void engine.handleTicketCompleted(payload).catch(() => {
      });
    }),
    chassis.on("ticket.reworked", (payload) => {
      engine.resetDialogueForTicket(payload);
      void engine.handleRework(payload).catch(() => {
      });
    }),
    chassis.on("worktree.merged", (payload) => {
      void engine.handleWorktreeMerged(payload).catch(() => {
      });
    }),
    chassis.on("worktree.conflict", (payload) => {
      void engine.handleWorktreeConflict(payload).catch(() => {
      });
    }),
    chassis.on("qa.reviewed", (payload) => {
      engine.resetDialogueForTicket(payload);
      void engine.handleQaReviewed(payload).catch(() => {
      });
    }),
    chassis.on("question.resolved", (payload) => {
      void engine.handleQuestionResolved(payload).catch(() => {
      });
    }),
    chassis.on("agent.sync", (payload) => {
      void engine.handleAgentSync(payload).catch(() => {
      });
    }),
    chassis.on("remote.updated", (payload) => {
      const rec = payload && typeof payload === "object" ? payload : void 0;
      if (rec?.paused === true) return;
      if (existsSync30(join32(env.workspaceDir, ".workbench", "paused"))) return;
      void engine.sync().catch(() => {
      });
    }),
    chassis.on("ticket.intervene", (payload) => {
      const receipt = engine.handleTicketIntervene(payload).catch((err) => ({
        delivered: false,
        reason: err instanceof Error ? err.message : String(err)
      }));
      if (payload && typeof payload === "object") {
        const ack = payload.ack;
        if (typeof ack === "function") ack(receipt);
      }
    })
  ];
  chassis.signal.addEventListener(
    "abort",
    () => {
      for (const off of offs) off();
      gate.dispose();
      engine.dispose();
      const carrier = chassis;
      if (carrier[ORCHESTRATOR_KEY] === engine) delete carrier[ORCHESTRATOR_KEY];
    },
    { once: true }
  );
};
var sessionOrchestratorPart = {
  id: "session-orchestrator",
  name: "\u4F1A\u8BDD\u7F16\u6392",
  summary: "\u96F6\u914D\u7F6E\u7ED1\u5B9A\u5F53\u524D DSH \u4F1A\u8BDD\u4E3A\u4E3B\u63A7\uFF0C\u6309\u69FD\u4F4D\u5E76\u884C\u62C9\u8D77\u4E0E\u70ED\u590D\u7528\u6267\u884C\u4EE3\u7406\u3001\u61D2\u62C9\u8D77\u9ED1\u76D2 QA\uFF0C\u9ED8\u8BA4\u6CBF\u7528\u5BBF\u4E3B\u6A21\u578B\u5E76\u652F\u6301\u4E8B\u4EF6\u76F4\u9A71\u3002",
  requires: [],
  provides: [
    "bind:session-role",
    "orchestrator:sessions",
    "driver:dsh-session",
    "orchestrator:lazy-qa",
    "route:/jump-coordinator",
    "route:/offpeak",
    "route:/dialogue",
    "route:/sessions/recycle",
    "tool:wb_orchestrator"
  ],
  standalone: true,
  mount
};

// parts/dropin-parts/index.ts
import { existsSync as existsSync32, readdirSync as readdirSync11, readFileSync as readFileSync22, statSync as statSync13, watch } from "node:fs";
import { basename as basename6, dirname as dirname11, extname as extname3, join as join34, resolve as resolve12 } from "node:path";
import { pathToFileURL } from "node:url";

// parts/dropin-parts/loader-helpers.ts
import { spawn as spawn4 } from "node:child_process";
import { existsSync as existsSync31, mkdirSync as mkdirSync16, writeFileSync as writeFileSync13 } from "node:fs";
import { basename as basename5, extname as extname2, join as join33 } from "node:path";
var VALID_PARAM_TYPES = /* @__PURE__ */ new Set(["string", "number", "boolean", "object", "array"]);
var VALID_ROLES = /* @__PURE__ */ new Set(["coordinator", "worker", "qa"]);
var MAX_PY_OUTPUT_BYTES = 4 * 1024 * 1024;
var PY_RUNNER = [
  "import importlib.util, json, sys",
  "payload = json.loads(sys.stdin.read())",
  "spec = importlib.util.spec_from_file_location('wb_dropin', sys.argv[1])",
  "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)",
  "res = getattr(mod, sys.argv[2])(payload['args'], payload['ctx'])",
  "print(json.dumps({'ok': True, 'result': res}, ensure_ascii=False))"
].join("\n");
var EXAMPLE_MJS = `// 15 \u884C\u5355\u6587\u4EF6\u96F6\u4EF6\u6A21\u677F\uFF08\u53BB\u6389\u6587\u4EF6\u540D\u524D\u7684\u4E0B\u5212\u7EBF\u5373\u81EA\u52A8\u751F\u6548\uFF0C\u65E0\u9700\u7F16\u8BD1\uFF09
export default {
  id: "demo-wordcount",
  name: "\u5B57\u6570\u7EDF\u8BA1\u793A\u4F8B",
  summary: "\u7EDF\u8BA1\u8F93\u5165\u6587\u672C\u7684\u5B57\u7B26\u4E0E\u884C\u6570",
  tool: {
    name: "wb_demo_wordcount",
    description: "\u7EDF\u8BA1\u4E00\u6BB5\u6587\u672C\u7684\u5B57\u7B26\u6570\u4E0E\u884C\u6570\u3002",
    roles: ["coordinator", "worker"],
    parameters: { text: { type: "string", description: "\u5F85\u7EDF\u8BA1\u6587\u672C", required: true } },
    async execute(args) {
      const text = String(args.text ?? "");
      return { chars: text.length, lines: text ? text.split(/\\r?\\n/).length : 0 };
    },
  },
};
`;
var EXAMPLE_PY = `# @wb-part id: demo-py-calc
# @wb-part name: Python \u8F7B\u91CF\u8BA1\u7B97\u793A\u4F8B
# @wb-part summary: \u628A\u666E\u901A Python \u51FD\u6570\u81EA\u52A8\u5347\u683C\u4E3A\u5DE5\u4F5C\u53F0\u539F\u751F\u5DE5\u5177\uFF08\u53BB\u6389\u4E0B\u5212\u7EBF\u5373\u751F\u6548\uFF09
# @wb-part tool: wb_demo_py_calc
# @wb-part roles: coordinator, worker
# @wb-part param: expr (string, required) - \u56DB\u5219\u7B97\u672F\u8868\u8FBE\u5F0F\uFF0C\u4F8B\u5982 21 * 2

def run(args, ctx):
    expr = str(args.get("expr", "")).strip()
    if not expr or any(ch not in "0123456789+-*/(). " for ch in expr):
        raise ValueError("\u4EC5\u5141\u8BB8\u57FA\u7840\u56DB\u5219\u7B97\u672F\u5B57\u7B26")
    return {"expr": expr, "result": eval(expr, {"__builtins__": {}}, {})}
`;
function seedDropinExamples(targetDir) {
  mkdirSync16(targetDir, { recursive: true });
  const created = [];
  for (const [file, content] of [["_example.mjs", EXAMPLE_MJS], ["_example.py", EXAMPLE_PY]]) {
    const dest = join33(targetDir, file);
    if (!existsSync31(dest)) {
      writeFileSync13(dest, content, "utf8");
      created.push(dest);
    }
  }
  return created;
}
function parsePythonDropinHeader(filePath, source) {
  const meta = {};
  const parameters = {};
  let sawTag = false;
  for (const raw2 of source.split(/\r?\n/).slice(0, 40)) {
    const m = raw2.match(/^\s*#\s*@wb-part\s+([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/);
    if (!m) continue;
    sawTag = true;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key !== "param") {
      meta[key] = val;
      continue;
    }
    const pm = val.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\(([^)]*)\))?\s*(?:-\s*(.*))?$/);
    if (!pm) continue;
    const flags = (pm[2] ?? "string").split(",").map((s) => s.trim().toLowerCase());
    const ptype = VALID_PARAM_TYPES.has(flags[0]) ? flags[0] : "string";
    const spec = { type: ptype, description: pm[3]?.trim() || pm[1] };
    if (ptype === "array") spec.items = { type: "string" };
    if (flags.includes("required")) spec.required = true;
    parameters[pm[1]] = spec;
  }
  if (!sawTag) return null;
  const stem = basename5(filePath, extname2(filePath)).replace(/[^a-zA-Z0-9_-]+/g, "-");
  const id = (meta.id || `py-${stem}`).trim();
  const parsedRoles = (meta.roles || "coordinator,worker").split(",").map((r) => r.trim()).filter((r) => VALID_ROLES.has(r));
  return {
    id,
    name: (meta.name || id).trim(),
    summary: (meta.summary || `\u7528\u6237 Python \u5355\u6587\u4EF6\u96F6\u4EF6\uFF08${basename5(filePath)}\uFF09`).trim(),
    toolName: (meta.tool || `wb_${id.replace(/[^a-zA-Z0-9_]+/g, "_")}`).trim(),
    func: (meta.func || "run").trim(),
    roles: parsedRoles.length ? parsedRoles : ["coordinator", "worker"],
    parameters
  };
}
function spawnPythonWithStdin(bin, pyArgs, stdinText, cwd, timeoutMs) {
  return new Promise((resolve19, reject) => {
    const child = spawn4(bin, pyArgs, {
      cwd,
      stdio: "pipe",
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" }
    });
    let stdout = "", stderr = "", totalBytes = 0, settled = false;
    const finish = (err, out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve19(out ?? "");
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
      }
      finish(new Error(`Python \u5916\u6302\u96F6\u4EF6\u6267\u884C\u8D85\u65F6\uFF08>${timeoutMs}ms\uFF09`));
    }, timeoutMs);
    timer.unref();
    child.stdout.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_PY_OUTPUT_BYTES) {
        try {
          child.kill();
        } catch {
        }
        finish(new Error("Python \u5916\u6302\u96F6\u4EF6\u8F93\u51FA\u8D85\u51FA 4 MiB \u4E0A\u9650"));
        return;
      }
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8192);
    });
    child.on("error", (err) => finish(err));
    child.stdin.on("error", () => {
    });
    child.on("close", (code) => {
      if (code !== 0) {
        const err = new Error(stderr.trim() || `Python \u5916\u6302\u96F6\u4EF6\u9000\u51FA\u7801 ${code}`);
        if (code === 9009) err.code = 9009;
        finish(err);
      } else finish(void 0, stdout);
    });
    child.stdin.end(stdinText, "utf8");
  });
}
function registerDropinGrants(grants, chassis, dynamicProvides, disposers) {
  if (!Array.isArray(grants)) return;
  for (const raw2 of grants) {
    if (!raw2 || typeof raw2 !== "object" || Array.isArray(raw2)) continue;
    const rec = raw2;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const roles = Array.isArray(rec.roles) ? rec.roles.filter((r) => typeof r === "string" && r.trim().length > 0).map((r) => r.trim()) : [];
    const allow = Array.isArray(rec.allow) ? rec.allow.filter((a) => typeof a === "string" && a.trim().length > 0).map((a) => a.trim()) : [];
    if (!id || roles.length === 0) continue;
    const clean2 = { id, roles, allow };
    chassis.registerRoleToolGrant?.(clean2);
    dynamicProvides?.add(`grant:${id}`);
    if (!chassis.registerRoleToolGrant && disposers) {
      disposers.push(() => chassis.unregisterRoleToolGrant?.(id));
    }
  }
}
async function runPythonDropin(filePath, funcName, args, callCtx, pythonBin, timeoutMs) {
  const payload = JSON.stringify({ args, ctx: callCtx });
  const candidates = pythonBin ? [pythonBin] : process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  let lastErr;
  for (const bin of candidates) {
    try {
      const stdout = await spawnPythonWithStdin(bin, ["-c", PY_RUNNER, filePath, funcName], payload, callCtx.workspaceDir, timeoutMs);
      const lines = stdout.trim().split(/\r?\n/);
      return JSON.parse(lines[lines.length - 1] ?? "").result;
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      if (code !== "ENOENT" && code !== 9009) throw err;
    }
  }
  throw lastErr ?? new Error("\u672A\u627E\u5230\u53EF\u7528\u7684 Python \u8FD0\u884C\u65F6\u4EE5\u6267\u884C\u5916\u6302\u96F6\u4EF6");
}

// parts/dropin-parts/index.ts
var DROPIN_KEY = Symbol.for("dsh-workbench-v2.dropin-parts");
var CORE_PART_IDS = /* @__PURE__ */ new Set([
  "worktree-isolation",
  "python-runtime",
  "knowledge-vault",
  "temporal-pulse",
  "role-confinement",
  "blueprint-board",
  "blackbox-qa",
  "session-orchestrator",
  "dropin-parts",
  "execution-guard",
  "overlay-drawer",
  "virtual-cursors",
  "external-router",
  "client-bridge",
  "host-reloader",
  "remote-commander"
]);
function resolveDropinDirs(env) {
  const configured = env.config.dropinDirs;
  if (Array.isArray(configured)) {
    return configured.filter((d) => typeof d === "string" && d.trim().length > 0);
  }
  return [join34(env.workspaceDir, ".workbench", "parts"), join34(env.homeDir, "parts")];
}
function getDropinRegistry(chassis) {
  return chassis[DROPIN_KEY];
}
function nearestExistingDir(target) {
  let cur = resolve12(target);
  while (true) {
    if (existsSync32(cur)) {
      try {
        if (statSync13(cur).isDirectory()) return cur;
      } catch {
      }
    }
    const parent = dirname11(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}
async function loadDropinFile(filePath, mtimeMs, chassis, env, disabled) {
  const ext = extname3(filePath).toLowerCase();
  const base = basename6(filePath);
  if (base.startsWith("_") || base.startsWith(".") || base.includes(".test.")) return null;
  const childAbort = new AbortController();
  const parentAbort = () => childAbort.abort();
  chassis.signal.addEventListener("abort", parentAbort, { once: true });
  const disposers = [() => chassis.signal.removeEventListener("abort", parentAbort)];
  const cleanup = () => {
    childAbort.abort();
    while (disposers.length > 0) {
      try {
        disposers.pop()();
      } catch {
      }
    }
  };
  if (ext === ".py") {
    const header = parsePythonDropinHeader(filePath, readFileSync22(filePath, "utf8"));
    if (!header) {
      cleanup();
      return null;
    }
    if (CORE_PART_IDS.has(header.id)) {
      cleanup();
      throw new Error(`\u5916\u6302\u96F6\u4EF6 ID "${header.id}" \u4E0E\u5185\u7F6E\u6838\u5FC3\u96F6\u4EF6\u91CD\u540D\uFF0C\u5DF2\u62D2\u7EDD\u52A0\u8F7D`);
    }
    const meta = {
      id: header.id,
      name: header.name,
      summary: header.summary,
      requires: ["python"],
      provides: [`tool:${header.toolName}`, "dropin:python"],
      standalone: true
    };
    if (disabled.has(header.id)) {
      cleanup();
      return { report: { ...meta, status: "disabled" }, cleanup: () => {
      } };
    }
    const pythonBin = typeof env.config.pythonBin === "string" ? env.config.pythonBin : "";
    const timeoutMs = typeof env.config.dropinTimeoutMs === "number" ? env.config.dropinTimeoutMs : 3e4;
    chassis.registerTool({
      name: header.toolName,
      description: `${header.name}\uFF1A${header.summary}`,
      roles: header.roles,
      parameters: header.parameters,
      execute: (args, callCtx) => runPythonDropin(filePath, header.func, args, callCtx, pythonBin, timeoutMs)
    });
    disposers.push(() => chassis.unregisterTool?.(header.toolName));
    return { report: { ...meta, status: "active" }, cleanup };
  }
  if (ext === ".mjs" || ext === ".ts") {
    const mod = await import(`${pathToFileURL(filePath).href}?dropin=${mtimeMs}`);
    const def = mod.default;
    if (!def || typeof def !== "object" || typeof def.id !== "string" || !def.id.trim()) {
      cleanup();
      return null;
    }
    const cleanId = def.id.trim();
    if (CORE_PART_IDS.has(cleanId)) {
      cleanup();
      throw new Error(`\u5916\u6302\u96F6\u4EF6 ID "${cleanId}" \u4E0E\u5185\u7F6E\u6838\u5FC3\u96F6\u4EF6\u91CD\u540D\uFF0C\u5DF2\u62D2\u7EDD\u52A0\u8F7D`);
    }
    const tools = [...def.tool ? [def.tool] : [], ...Array.isArray(def.tools) ? def.tools : []];
    const meta = {
      id: cleanId,
      name: (def.name || cleanId).trim(),
      summary: (def.summary || `\u7528\u6237\u5355\u6587\u4EF6\u96F6\u4EF6\uFF08${base}\uFF09`).trim(),
      requires: [],
      provides: [...tools.map((t) => `tool:${t.name}`), "dropin:js"],
      standalone: true
    };
    if (disabled.has(meta.id)) {
      cleanup();
      return { report: { ...meta, status: "disabled" }, cleanup: () => {
      } };
    }
    const dynamicProvides = new Set(meta.provides);
    const trackedChassis = {
      ...chassis,
      signal: childAbort.signal,
      registerTool(t) {
        chassis.registerTool(t);
        dynamicProvides.add(`tool:${t.name}`);
        disposers.push(() => chassis.unregisterTool?.(t.name));
      },
      registerRole(role) {
        chassis.registerRole(role);
        dynamicProvides.add(`role:${role.id}`);
        disposers.push(() => chassis.unregisterRole?.(role.id));
      },
      registerRoleToolGrant(grant) {
        chassis.registerRoleToolGrant?.(grant);
        if (grant?.id?.trim()) {
          dynamicProvides.add(`grant:${grant.id.trim()}`);
          disposers.push(() => chassis.unregisterRoleToolGrant?.(grant.id.trim()));
        }
      },
      registerPanel(p) {
        chassis.registerPanel(p);
        dynamicProvides.add(`panel:${p.id}`);
        disposers.push(() => chassis.unregisterPanel?.(p.id));
      },
      registerRoute(suffix, handler, opts) {
        const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
        chassis.registerRoute?.(suffix, handler, opts);
        dynamicProvides.add(`route:${cleanSuffix}`);
        disposers.push(() => chassis.unregisterRoute?.(suffix));
      },
      contributeState(key, fn) {
        chassis.contributeState?.(key, fn);
        disposers.push(() => chassis.uncontributeState?.(key));
      },
      on(event, listener) {
        const off = chassis.on(event, listener);
        disposers.push(off);
        return off;
      },
      onToolResult(hook) {
        const off = chassis.onToolResult?.(hook) ?? (() => {
        });
        disposers.push(off);
        return off;
      },
      onPrepareWorker(hook) {
        const off = chassis.onPrepareWorker?.(hook) ?? (() => {
        });
        if (typeof off === "function") disposers.push(off);
        return off;
      },
      onFinalizeTicket(hook) {
        const off = chassis.onFinalizeTicket?.(hook) ?? (() => {
        });
        if (typeof off === "function") disposers.push(off);
        return off;
      }
    };
    try {
      registerDropinGrants(def.roleToolGrants, trackedChassis, dynamicProvides, disposers);
      for (const tool of tools) trackedChassis.registerTool(tool);
      if (typeof def.mount === "function") {
        const mountRet = await def.mount(trackedChassis, env);
        if (typeof mountRet === "function") {
          disposers.push(() => {
            void mountRet();
          });
        } else if (mountRet && typeof mountRet.dispose === "function") {
          disposers.push(() => {
            void mountRet.dispose();
          });
        }
      }
    } catch (err) {
      cleanup();
      throw err;
    }
    meta.provides = [...dynamicProvides];
    return { report: { ...meta, status: "active" }, cleanup };
  }
  cleanup();
  return null;
}
var dropinPartsPart = {
  id: "dropin-parts",
  name: "\u5355\u6587\u4EF6\u70ED\u6536\u5F55\u96F6\u4EF6\u69FD",
  summary: "\u81EA\u52A8\u53D1\u73B0\u4E0E\u70ED\u76D1\u542C .workbench/parts/ \u4E0B\u7684\u5355\u6587\u4EF6 .mjs/.ts \u4E0E\u5E26\u58F0\u660E\u5934\u7684 .py\uFF0C\u96F6\u7F16\u8BD1\u76F4\u63A5\u5347\u683C\u4E3A\u5DE5\u4F5C\u53F0\u539F\u751F\u5DE5\u5177\u4E0E\u53EF\u5F00\u5173\u96F6\u4EF6\u3002",
  requires: [],
  provides: ["parts:dropin-js", "parts:dropin-python"],
  standalone: true,
  async mount(chassis, env) {
    const dirs = resolveDropinDirs(env);
    const disabled = new Set(
      Array.isArray(env.config.disabledParts) ? env.config.disabledParts.filter((x) => typeof x === "string") : []
    );
    const mountedFiles = /* @__PURE__ */ new Map();
    const reportsById = /* @__PURE__ */ new Map();
    const watchersByDir = /* @__PURE__ */ new Map();
    let scanQueue = Promise.resolve([]);
    let debounceTimer;
    let initialDone = false;
    const runScan = async () => {
      let changed = false;
      const seenFiles = /* @__PURE__ */ new Set();
      for (const dir of dirs) {
        if (!existsSync32(dir)) continue;
        let entries;
        try {
          entries = readdirSync11(dir).sort((a, b) => a.localeCompare(b));
        } catch {
          continue;
        }
        for (const name of entries) {
          const full = join34(dir, name);
          try {
            const st = statSync13(full);
            if (!st.isFile()) continue;
            seenFiles.add(full);
            const mtimeMs = Math.trunc(st.mtimeMs);
            const prev = mountedFiles.get(full);
            if (prev && prev.mtimeMs === mtimeMs) continue;
            if (prev) {
              prev.cleanup();
              reportsById.delete(prev.id);
              mountedFiles.delete(full);
            }
            const loaded = await loadDropinFile(full, mtimeMs, chassis, env, disabled);
            if (!loaded) continue;
            if (reportsById.has(loaded.report.id)) {
              loaded.cleanup();
              chassis.emit("dropin.error", { file: full, message: `\u91CD\u590D\u7684\u5916\u6302\u96F6\u4EF6 ID "${loaded.report.id}"` });
              continue;
            }
            mountedFiles.set(full, { id: loaded.report.id, mtimeMs, cleanup: loaded.cleanup });
            reportsById.set(loaded.report.id, loaded.report);
            changed = true;
          } catch (err) {
            chassis.emit("dropin.error", { file: full, message: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      for (const [file, info] of [...mountedFiles.entries()]) {
        if (seenFiles.has(file)) continue;
        info.cleanup();
        mountedFiles.delete(file);
        reportsById.delete(info.id);
        changed = true;
      }
      ensureWatchers();
      const snapshot = [...reportsById.values()].map((r) => ({ ...r }));
      if (initialDone && changed) chassis.emit("dropin.changed", { parts: snapshot });
      return snapshot;
    };
    const rescan = () => {
      scanQueue = scanQueue.then(runScan, runScan);
      return scanQueue;
    };
    const scheduleRescan = () => {
      if (chassis.signal.aborted) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        void rescan();
      }, 150);
      debounceTimer.unref();
    };
    function ensureWatchers() {
      if (chassis.signal.aborted) return;
      const desired = /* @__PURE__ */ new Set();
      for (const dir of dirs) {
        const target = existsSync32(dir) ? resolve12(dir) : nearestExistingDir(dir);
        if (target) desired.add(target);
      }
      for (const [watched, w] of [...watchersByDir.entries()]) {
        if (!desired.has(watched)) {
          try {
            w.close();
          } catch {
          }
          watchersByDir.delete(watched);
        }
      }
      for (const dir of desired) {
        if (watchersByDir.has(dir)) continue;
        try {
          const w = watch(dir, { persistent: false }, scheduleRescan);
          w.on("error", () => {
            try {
              w.close();
            } catch {
            }
            watchersByDir.delete(dir);
          });
          w.unref?.();
          watchersByDir.set(dir, w);
        } catch {
        }
      }
    }
    await rescan();
    initialDone = true;
    ensureWatchers();
    chassis.signal.addEventListener("abort", () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      for (const info of mountedFiles.values()) info.cleanup();
      mountedFiles.clear();
      reportsById.clear();
      for (const w of watchersByDir.values()) {
        try {
          w.close();
        } catch {
        }
      }
      watchersByDir.clear();
    }, { once: true });
    chassis[DROPIN_KEY] = {
      dirs,
      list: () => [...reportsById.values()].map((r) => ({ ...r })),
      seedExamples: (targetDir) => {
        const created = seedDropinExamples(targetDir ?? dirs[0]);
        ensureWatchers();
        return created;
      },
      rescan
    };
  }
};

// parts/execution-guard/index.ts
import { execFile as execFile3 } from "node:child_process";
import { existsSync as existsSync33, mkdtempSync, readFileSync as readFileSync23, realpathSync as realpathSync2, rmSync as rmSync7, writeFileSync as writeFileSync14 } from "node:fs";
import { tmpdir as tmpdir3 } from "node:os";
import { extname as extname4, isAbsolute as isAbsolute7, join as join35, normalize, relative as relative10, resolve as resolve13 } from "node:path";
var GUARD_KEY = Symbol.for("dsh-workbench-v2.execution-guard");
var SHELL_TOOLS = /* @__PURE__ */ new Set([
  "bash",
  "pwsh",
  "powershell",
  "shell",
  "ops_bash",
  "run_command",
  "exec",
  "exec_command",
  "terminal",
  "terminal_send",
  "terminal_signal",
  "terminal_close",
  "run_code",
  "script"
]);
var WRITE_TOOLS = /* @__PURE__ */ new Set([
  "write",
  "edit",
  "write_file",
  "edit_file",
  "create_file",
  "apply_patch",
  "multi_edit",
  "ops_write",
  "str_replace_editor"
]);
var QA_INSPECT_TOOLS = /* @__PURE__ */ new Set(["read", "read_file", "view_file", "grep", "glob", "search_files", "str_replace_editor"]);
var KILL_CMD_RE = /\b(stop-process|taskkill|tskill|pkill|killall|spps|pskill)\b|(^|[\s;&|(])kill\s+(-\d+|-[A-Z]+|\d+|\$[A-Za-z_]\w*)|\.kill\s*\(|\bwmic\b[\s\S]*\bprocess\b[\s\S]*\b(?:delete|call\s+terminate)\b|invoke-cimmethod[\s\S]*\bterminate\b|\bterminateprocess\b|\b(?:os|process)\.kill\s*\(/i;
var QA_SHELL_READ_RE = /\b(?:get-content|gc|cat|type|more|less|head|tail|findstr|rg|grep|select-string|open\s*\(|readfilesync|read_file|path\s*\()\b/i;
var QA_SOURCE_PATH_RE = /(?:^|[\s"'`(/\\])(?:parts|core|loader|scripts|src)(?:[/\\]|$)|\bpackage\.json\b|\btsconfig[^/\s]*\.json\b|\.tsx?\b/i;
var CODE_EXTS = /* @__PURE__ */ new Set([".json", ".js", ".mjs", ".cjs", ".py"]);
var QA_BLOCK_REASON = "\u9ED1\u76D2 QA \u7269\u7406\u8FB9\u754C\uFF1A\u7981\u6B62\u8BFB\u53D6\u4E1A\u52A1\u6E90\u7801\u76EE\u5F55\uFF0C\u8BF7\u4EC5\u67E5\u770B .workbench/\uFF08\u5DE5\u5355\u3001\u84DD\u56FE\u3001\u539F\u578B\u9884\u89C8\uFF09\u6216\u8FD0\u884C\u9694\u79BB\u6D4B\u8BD5\u73AF\u5883\u3002";
function shellText(args) {
  for (const key of ["command", "cmd", "commandLine", "CommandLine", "shell_command", "script", "scripts", "code", "text"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}
function normalizedKillScanText(toolName, args) {
  if (toolName === "terminal_signal") {
    const sig = String(args.signal ?? args.sig ?? "");
    return sig ? `kill -${sig}` : "";
  }
  if (!SHELL_TOOLS.has(toolName) && toolName !== "wb_python") return "";
  const raw2 = shellText(args);
  return raw2 ? raw2.replace(/`/g, "") : "";
}
function normCase(p) {
  const n = normalize(p);
  return process.platform === "win32" ? n.toLowerCase() : n;
}
function isInside(target, base) {
  const rel = relative10(normCase(base), normCase(target));
  return rel === "" || !rel.startsWith("..") && !isAbsolute7(rel);
}
function isAllowedQaPath(rawTarget, wsRoot) {
  const tempRoot = resolve13(tmpdir3());
  const candidates = [isAbsolute7(rawTarget) ? resolve13(rawTarget) : resolve13(wsRoot, rawTarget)];
  if (existsSync33(candidates[0])) {
    try {
      candidates.push(realpathSync2(candidates[0]));
    } catch {
      return false;
    }
  }
  const workbenchDir = resolveWorkbenchDir(wsRoot);
  for (const candidate of candidates) {
    if (isInside(candidate, wsRoot)) {
      if (!isInside(candidate, workbenchDir)) return false;
    } else if (!isInside(candidate, tempRoot)) {
      return false;
    }
  }
  return true;
}
function checkQaSourceBoundary(toolName, args, guardCtx) {
  if (guardCtx?.roleCategory !== "qa") return null;
  if (SHELL_TOOLS.has(toolName) || toolName === "wb_python") {
    const cmd = shellText(args);
    if (cmd && QA_SHELL_READ_RE.test(cmd) && QA_SOURCE_PATH_RE.test(cmd)) {
      return { allow: false, rule: "qa-source-boundary", mode: "deny", reason: QA_BLOCK_REASON };
    }
    return null;
  }
  if (!QA_INSPECT_TOOLS.has(toolName)) return null;
  if (toolName === "str_replace_editor" && String(args.command ?? "") !== "view") return null;
  const wsRoot = resolve13(guardCtx.workspaceDir || process.cwd());
  const rawArg = args.file_path ?? args.path ?? args.Path ?? args.dir ?? "";
  let rawTarget = typeof rawArg === "string" ? rawArg.trim() : "";
  const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
  if (pattern && pattern.includes("..")) {
    return { allow: false, rule: "qa-source-boundary", mode: "deny", reason: QA_BLOCK_REASON };
  }
  if (!rawTarget && (toolName === "glob" || toolName === "grep" || toolName === "search_files")) {
    if (pattern && !pattern.startsWith("*")) rawTarget = pattern.split(/[*?{[]/, 1)[0] || ".";
    else rawTarget = ".";
  }
  if (!rawTarget) rawTarget = ".";
  if (!isAllowedQaPath(rawTarget, wsRoot)) {
    return { allow: false, rule: "qa-source-boundary", mode: "deny", reason: QA_BLOCK_REASON };
  }
  return null;
}
function runCheck(cmd, args, env) {
  return new Promise((resolveDone) => {
    execFile3(cmd, args, { timeout: 6e3, windowsHide: true, env }, (err, stdout, stderr) => {
      const code = err?.code;
      if (!err || code === "ENOENT" || code === 9009) {
        resolveDone(null);
        return;
      }
      resolveDone((stderr || stdout || err.message || "\u8BED\u6CD5\u9519\u8BEF").trim());
    });
  });
}
async function checkSyntaxBeforeWrite(toolName, args, guardCtx) {
  if (!WRITE_TOOLS.has(toolName)) return null;
  const rawFp = String(args.file_path ?? args.path ?? args.Path ?? "");
  const ext = extname4(rawFp).toLowerCase();
  if (!rawFp || !CODE_EXTS.has(ext)) return null;
  const baseDir = guardCtx?.cwd || guardCtx?.workspaceDir || process.cwd();
  const fp = isAbsolute7(rawFp) ? rawFp : resolve13(baseDir, rawFp);
  let content = null;
  if (typeof args.content === "string") content = args.content;
  else if (typeof args.Content === "string") content = args.Content;
  else if (typeof args.file_text === "string") content = args.file_text;
  else if (typeof args.old_string === "string" && typeof args.new_string === "string") {
    try {
      const before = readFileSync23(fp, "utf8");
      if (!before.includes(args.old_string)) return null;
      content = args.replace_all === true ? before.split(args.old_string).join(args.new_string) : before.replace(args.old_string, () => args.new_string);
    } catch {
      return null;
    }
  }
  if (content === null || Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024) return null;
  if (ext === ".json") {
    if (/tsconfig[^/\\]*\.json$/i.test(fp)) return null;
    try {
      JSON.parse(content);
      return null;
    } catch (e) {
      return `JSON \u8BED\u6CD5\u9519\u8BEF\uFF1A${e instanceof Error ? e.message : String(e)}`;
    }
  }
  const dir = mkdtempSync(join35(tmpdir3(), "wb-syntax-"));
  const file = join35(dir, `check${ext}`);
  try {
    writeFileSync14(file, content, "utf8");
    if (ext === ".py") return await runCheck(process.env.DSH_PYTHON || "python", ["-m", "py_compile", file]);
    return await runCheck(process.execPath, ["--check", file], { ...process.env, ELECTRON_RUN_AS_NODE: "1" });
  } finally {
    rmSync7(dir, { recursive: true, force: true });
  }
}
var ExecutionGuard = class {
  constructor(_opts = {}) {
  }
  /** Inspect one tool call before execution. Returns allow:false only on real mechanical violations. */
  async checkToolCall(sessionId, toolName, args = {}, guardCtx) {
    const sid = sessionId || "default";
    const name = String(toolName || "");
    const cmd = normalizedKillScanText(name, args);
    if (cmd && KILL_CMD_RE.test(cmd)) {
      const reason = `\u3010\u9632\u8BEF\u6740\u786C\u7EA2\u7EBF\u3011\u68C0\u6D4B\u5230\u7EC8\u6B62\u8FDB\u7A0B\u547D\u4EE4\uFF0C\u5FC5\u987B\u7ECF\u4EBA\u7C7B\u5F53\u573A\u786E\u8BA4\uFF1A${cmd.slice(0, 200)}`;
      if (guardCtx?.requestApproval) {
        try {
          const decision = await guardCtx.requestApproval({
            sessionId: sid,
            toolName: name,
            callId: `kill-${Date.now()}`,
            reason,
            rawInput: args,
            isDangerous: true,
            signal: guardCtx.signal
          });
          if (decision === "approved") return { allow: true };
          const detail = decision === "policy-never" ? "\u3010\u9632\u8BEF\u6740\u786C\u7EA2\u7EBF\u3011\u5F53\u524D\u4F1A\u8BDD\u5BA1\u6279\u7B56\u7565\u4E3A never\uFF08\u65E0\u6CD5\u5F39\u51FA\u5BBF\u4E3B\u786E\u8BA4\u5361\u7247\uFF09\uFF0C\u5DF2\u9ED8\u8BA4\u62E6\u622A\u7EC8\u6B62\u8FDB\u7A0B\u547D\u4EE4\uFF1B\u5982\u9700\u653E\u884C\u8BF7\u5207\u56DE ask \u5BA1\u6279\u6A21\u5F0F\u6216\u7531\u4EBA\u7C7B\u624B\u52A8\u6267\u884C\u3002" : `\u3010\u9632\u8BEF\u6740\u786C\u7EA2\u7EBF\u3011\u7EC8\u6B62\u8FDB\u7A0B\u8BF7\u6C42\u672A\u83B7\u4EBA\u7C7B\u6279\u51C6\uFF08${decision}\uFF09\uFF0C\u547D\u4EE4\u5DF2\u62E6\u622A\u3002`;
          return {
            allow: false,
            rule: "process-kill",
            mode: "deny",
            reason: detail
          };
        } catch {
          return {
            allow: false,
            rule: "process-kill",
            mode: "deny",
            reason: "\u3010\u9632\u8BEF\u6740\u786C\u7EA2\u7EBF\u3011\u4EBA\u7C7B\u5BA1\u6279\u5F39\u7A97\u8C03\u7528\u5F02\u5E38\uFF0C\u5DF2\u9ED8\u8BA4\u62E6\u622A\u7EC8\u6B62\u8FDB\u7A0B\u547D\u4EE4\u3002"
          };
        }
      }
      return {
        allow: false,
        rule: "process-kill",
        mode: "deny",
        reason: "\u3010\u9632\u8BEF\u6740\u786C\u7EA2\u7EBF\u3011\u68C0\u6D4B\u5230\u8BD5\u56FE\u5173\u95ED/\u7ED3\u675F\u7CFB\u7EDF\u8FDB\u7A0B\u7684\u547D\u4EE4\uFF0C\u5FC5\u987B\u7ECF\u4EBA\u7C7B\u5B9E\u65F6\u5BA1\u6279\u786E\u8BA4\u540E\u65B9\u53EF\u6267\u884C\u3002"
      };
    }
    const qaDecision = checkQaSourceBoundary(name, args, guardCtx);
    if (qaDecision) return qaDecision;
    const syntaxErr = await checkSyntaxBeforeWrite(name, args, guardCtx);
    if (syntaxErr) {
      return {
        allow: false,
        rule: "syntax-error",
        mode: "deny",
        reason: `\u3010\u5199\u524D\u8BED\u6CD5\u68C0\u67E5\u3011\u5199\u5165\u88AB\u62D2\uFF1A${syntaxErr.split(/\r?\n/).slice(0, 6).join("\n")}`
      };
    }
    return { allow: true };
  }
  /** Detect whether a DSH session ended with an interrupted turn after crash/restart. */
  isInterruptedSession(events) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev?.type === "turn/end") return ev.reason === "interrupted";
    }
    return false;
  }
};
function getExecutionGuard(chassis) {
  return chassis[GUARD_KEY];
}
var executionGuardPart = {
  id: "execution-guard",
  name: "\u8F7B\u91CF\u673A\u68B0\u9632\u7EBF",
  summary: "\u7EAF\u673A\u68B0\u62A4\u680F\uFF1A\u9632\u8BEF\u6740\u4EBA\u7C7B\u5B9E\u65F6\u5BA1\u6279\u7EA2\u7EBF\u3001\u9ED1\u76D2 QA \u6E90\u7801\u7269\u7406\u8FB9\u754C\u4E0E\u5199\u524D\u771F\u8BED\u6CD5\u68C0\u67E5\u3002",
  requires: [],
  provides: ["guard:process-kill", "guard:qa-boundary", "guard:syntax", "guard:restart-recover"],
  standalone: true,
  mount(chassis, env) {
    const guard = new ExecutionGuard({ deferRepeatToHost: env?.config?.deferRepeatToHost === true });
    chassis[GUARD_KEY] = guard;
    chassis.signal.addEventListener("abort", () => {
      delete chassis[GUARD_KEY];
    }, { once: true });
  }
};

// parts/overlay-drawer/access.ts
var MAX_BRIDGE_BODY_BYTES = 2 * 1024 * 1024;
var headerValue = (req, name) => {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw2 = headers[key];
    const val = Array.isArray(raw2) ? raw2[0] : raw2;
    return typeof val === "string" ? val.trim() : "";
  }
  return "";
};
var isLoopbackHostHeader = (hostHeader) => {
  if (!hostHeader) return true;
  const lower = hostHeader.trim().toLowerCase();
  if (lower.startsWith("[::1]")) {
    const rest = lower.slice(5);
    return rest === "" || /^:\d+$/.test(rest);
  }
  const hostname = lower.split(":")[0] ?? "";
  return hostname === "127.0.0.1" || hostname === "localhost";
};
function isLoopbackAddress(rawAddr) {
  const clean2 = rawAddr.trim().replace(/^::ffff:/i, "").toLowerCase();
  return clean2 === "127.0.0.1" || clean2 === "::1";
}
var isRecord2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var safeJson = (value) => {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "null";
  }
};
var sendJson5 = (res, status, body) => {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(safeJson(body));
};
var sendError = (res, status, error) => sendJson5(res, status, { error: error instanceof Error ? error.message : String(error) });
var allowMethod = (req, res, method) => {
  if ((req.method ?? "GET").toUpperCase() === method) return true;
  res.setHeader?.("allow", method);
  sendJson5(res, 405, { error: `Method ${req.method ?? ""} not allowed` });
  return false;
};
var parseBridgeUrl = (req) => {
  try {
    return new URL(typeof req?.url === "string" ? req.url : "/", "http://127.0.0.1");
  } catch {
    return new URL("http://127.0.0.1/");
  }
};
async function readBridgeJsonBody(req) {
  let text3 = "";
  if (req.body !== void 0) {
    text3 = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(text3, "utf8") > MAX_BRIDGE_BODY_BYTES) throw new Error("Request body too large");
  } else {
    let bytes = 0;
    for await (const chunk of req) {
      const part = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      bytes += Buffer.byteLength(part, "utf8");
      if (bytes > MAX_BRIDGE_BODY_BYTES) throw new Error("Request body too large");
      text3 += part;
    }
  }
  let body = {};
  try {
    body = text3.trim() ? JSON.parse(text3) : {};
  } catch {
    throw new Error("Invalid JSON body");
  }
  if (!isRecord2(body)) throw new Error("Request body must be a JSON object");
  return body;
}
function normalizeCursorBody(body) {
  const out = {};
  for (const key of [
    "agentId",
    "agent",
    "id",
    "roleId",
    "roleName",
    "name",
    "color",
    "badgeNo",
    "phase",
    "intent",
    "anchorId",
    "anchor",
    "target",
    "action",
    "ticketId",
    "nodeId",
    "selector",
    "slotId",
    "at"
  ]) {
    if (typeof body[key] === "string" && String(body[key]).trim()) out[key] = String(body[key]).trim();
  }
  for (const key of ["x", "y"]) {
    const value = body[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  if (typeof body.click === "boolean") out.click = body.click;
  if (out.click === true && !out.phase) out.phase = "execution";
  out.at = typeof body.at === "string" && body.at.trim() ? body.at.trim() : (/* @__PURE__ */ new Date()).toISOString();
  return out;
}
function checkLocalBridgeAccess(req, opts = {}) {
  if (req?.socket === void 0 && req?.connection === void 0 && req?.headers === void 0) {
    return { ok: true, status: 200, error: "" };
  }
  const rawAddr = String(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "").trim();
  if (!isLoopbackAddress(rawAddr)) {
    return { ok: false, status: 403, error: "\u672C\u5730\u5DE5\u4F5C\u53F0\u63A5\u53E3\u4EC5\u9650\u672C\u673A\u56DE\u73AF\u5730\u5740\u8BBF\u95EE\uFF08\u8FDC\u7A0B\u63A7\u5236\u8BF7\u8D70 /remote/*\uFF09" };
  }
  for (const proxy of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
    if (headerValue(req, proxy)) {
      return { ok: false, status: 403, error: `\u7981\u6B62\u901A\u8FC7\u4EE3\u7406\u5934 (${proxy}) \u8BBF\u95EE\u5DE5\u4F5C\u53F0\u63A7\u5236\u63A5\u53E3` };
    }
  }
  const host = headerValue(req, "host");
  if (host && !isLoopbackHostHeader(host)) {
    return { ok: false, status: 403, error: "\u975E\u6CD5 Host \u8BF7\u6C42\u5934" };
  }
  const origin = headerValue(req, "origin");
  if (origin) {
    if (origin === "null") {
      if (!(opts.allowNullOriginOnGet && !opts.isWrite)) {
        return { ok: false, status: 403, error: "\u7981\u6B62\u6765\u81EA\u53D7\u9650\u6C99\u7BB1\u6216 null \u6765\u6E90\u7684\u8BF7\u6C42" };
      }
    } else {
      let parsed;
      try {
        parsed = new URL(origin);
      } catch {
        return { ok: false, status: 403, error: "\u975E\u6CD5 Origin \u8BF7\u6C42\u5934" };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, status: 403, error: "\u4E0D\u652F\u6301\u7684 Origin \u534F\u8BAE" };
      }
      if (host && parsed.host.toLowerCase() !== host.toLowerCase()) {
        return { ok: false, status: 403, error: "\u8DE8\u6E90\u8BF7\u6C42\u5DF2\u88AB\u5DE5\u4F5C\u53F0\u5B89\u5168\u7F51\u5173\u62E6\u622A" };
      }
      if (!host && !isLoopbackHostHeader(parsed.host)) {
        return { ok: false, status: 403, error: "\u975E\u672C\u673A\u6765\u6E90\u8BF7\u6C42\u5DF2\u88AB\u62E6\u622A" };
      }
    }
  }
  return { ok: true, status: 200, error: "" };
}

// parts/overlay-drawer/bridge.ts
var API_PREFIX = "/api/workbench-v2";
var ALL_SSE_EVENTS = [
  "surface.changed",
  "surface.cursor",
  "surface.draft",
  "agent.cursor",
  "ticket.draft.field",
  "agent.sync",
  "plan.drafted",
  "blueprint.updated",
  "preview.updated",
  "preview.approved",
  "ticket.dispatched",
  "ticket.released",
  "ticket.submitted",
  "ticket.completed",
  "ticket.reworked",
  "ticket.intervene",
  "question.opened",
  "question.resolved",
  "worktree.merged",
  "worktree.conflict",
  "qa.reviewed",
  "session.bound",
  "session.spawned",
  "session.failed",
  "dropin.changed",
  "bridge.updated",
  "offpeak.updated",
  "role.updated",
  "client.reload",
  "reload.status",
  "reload.recovered",
  "remote.updated",
  "remote.notify",
  "mobile.updated",
  "coordinator.reincarnated",
  "session.activity"
];
var apiScript = (html) => {
  const script = `<script>window.__DSH_WORKBENCH_V2_API__ = "${API_PREFIX}";</script>`;
  if (html.includes("__DSH_WORKBENCH_V2_API__")) return html;
  const head2 = html.search(/<\/head>/i);
  return head2 < 0 ? script + html : html.slice(0, head2) + script + html.slice(head2);
};
function mountWebServerBridge(webServer, deps) {
  if (typeof webServer?.register !== "function") {
    throw new TypeError("mountWebServerBridge requires webServer.register");
  }
  const clients = /* @__PURE__ */ new Map();
  const lastStateByWs = /* @__PURE__ */ new Map();
  const disposers = [];
  let unsubscribe;
  let stopped = false;
  const isCoordinatorWatching = (wsKey) => {
    for (const c of clients.values()) {
      if (c.isCoordinator && (!wsKey || !c.wsKey || c.wsKey === wsKey)) return true;
    }
    return false;
  };
  const computeOnline = (raw2, wsKey) => {
    const rec = isRecord2(raw2) ? raw2 : {};
    const watching = isCoordinatorWatching(wsKey);
    const hasCoordId = typeof rec.coordinatorSessionId === "string" && rec.coordinatorSessionId.trim().length > 0;
    let hasNative = hasCoordId && !String(rec.coordinatorSessionId).trim().startsWith("external:");
    if (!hasCoordId && isRecord2(rec.sessions)) {
      hasNative = Object.entries(rec.sessions).some(([sid, b]) => isRecord2(b) && b.roleId === "coordinator" && !sid.startsWith("external:"));
    }
    return { coordinatorWatching: watching, coordinatorOnline: watching || hasNative };
  };
  const broadcastPresence = (wsKey, stateRaw) => {
    const { coordinatorWatching, coordinatorOnline } = computeOnline(stateRaw, wsKey);
    const frame = `event: coordinator.presence
data: ${safeJson({ event: "coordinator.presence", coordinatorWatching, coordinatorOnline })}

`;
    for (const [client, meta] of clients.entries()) {
      if (meta.isCoordinator) continue;
      if (wsKey && meta.wsKey && wsKey !== meta.wsKey) continue;
      client.write?.(frame);
    }
  };
  const notifyCount = () => {
    let uiCount = 0;
    for (const c of clients.values()) if (!c.isCoordinator) uiCount += 1;
    try {
      deps.onClientsChanged?.(uiCount);
    } catch {
    }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    deps.signal?.removeEventListener("abort", stop);
    if (typeof unsubscribe === "function") unsubscribe();
    unsubscribe = void 0;
    for (const client of clients.keys()) client.end?.();
    clients.clear();
    notifyCount();
  };
  if (deps.signal?.aborted) stop();
  else deps.signal?.addEventListener("abort", stop, { once: true });
  const subscribe = (listener) => {
    if (deps.onEvent.length >= 2) {
      const offs = ALL_SSE_EVENTS.map((name) => deps.onEvent(name, (payload) => listener(name, payload)));
      return () => {
        for (const off of offs) if (typeof off === "function") off();
      };
    }
    return deps.onEvent(listener);
  };
  const ensureEvents = () => {
    if (unsubscribe || stopped) return;
    unsubscribe = subscribe((event, payload, eventWsKey) => {
      const name = event.replace(/[^a-zA-Z0-9_.-]/g, "") || "message";
      const data = isRecord2(payload) && typeof payload.event !== "string" ? { event: name, ...payload } : payload;
      const frame = `event: ${name}
data: ${safeJson(data)}

`;
      for (const [client, meta] of clients.entries()) {
        if (eventWsKey && meta.wsKey && eventWsKey !== meta.wsKey) continue;
        client.write?.(frame);
      }
    });
  };
  const postRoute = (fn) => async (req, res) => {
    if (!allowMethod(req, res, "POST")) return;
    if (!fn) {
      sendError(res, 501, "Handler not configured");
      return;
    }
    sendJson5(res, 200, await fn(await readBridgeJsonBody(req), req, parseBridgeUrl(req)) ?? { ok: true });
  };
  const eventsHandler = (req, res) => {
    if (!allowMethod(req, res, "GET")) return;
    res.statusCode = 200;
    res.setHeader?.("content-type", "text/event-stream; charset=utf-8");
    res.setHeader?.("cache-control", "no-cache, no-transform");
    res.setHeader?.("connection", "keep-alive");
    if (stopped) {
      res.end?.();
      return;
    }
    const url = parseBridgeUrl(req);
    const wsKey = deps.resolveWorkspaceKey ? deps.resolveWorkspaceKey(url) : "";
    const isCoordinator = url.searchParams.get("role") === "coordinator";
    clients.set(res, { wsKey, isCoordinator });
    notifyCount();
    res.write?.("retry: 1000\n\n");
    ensureEvents();
    if (isCoordinator) broadcastPresence(wsKey, lastStateByWs.get(wsKey));
    const drop = () => {
      const prev = clients.get(res);
      if (!clients.delete(res)) return;
      notifyCount();
      if (prev?.isCoordinator) broadcastPresence(prev.wsKey, lastStateByWs.get(prev.wsKey));
    };
    req.on?.("close", drop);
    res.on?.("close", drop);
  };
  const configHandler = async (req, res) => {
    const m = (req.method ?? "GET").toUpperCase();
    const url = parseBridgeUrl(req);
    if (m === "GET") {
      sendJson5(res, 200, deps.getConfig ? await deps.getConfig(req, url) : {});
      return;
    }
    if (m === "POST") {
      if (!deps.updateConfig) {
        sendError(res, 501, "Config update not configured");
        return;
      }
      sendJson5(res, 200, await deps.updateConfig(await readBridgeJsonBody(req), req, url) ?? { ok: true });
      return;
    }
    res.setHeader?.("allow", "GET, POST");
    sendJson5(res, 405, { error: `Method ${m} not allowed` });
  };
  const entries = [
    ["/state", async (req, res) => {
      if (!allowMethod(req, res, "GET")) return;
      const url = parseBridgeUrl(req);
      const wsKey = deps.resolveWorkspaceKey ? deps.resolveWorkspaceKey(url) : "";
      const raw2 = await deps.getState(req, url);
      lastStateByWs.set(wsKey, raw2);
      const body = isRecord2(raw2) ? { ...raw2, ...computeOnline(raw2, wsKey) } : raw2;
      const clientHash = typeof deps.getClientBundleHash === "function" ? deps.getClientBundleHash() : "";
      if (isRecord2(body) && clientHash) body.clientBundleHash = clientHash;
      sendJson5(res, 200, body);
    }, "exact"],
    ["/parts", async (req, res) => {
      if (allowMethod(req, res, "GET")) sendJson5(res, 200, await deps.listParts(req, parseBridgeUrl(req)));
    }, "exact"],
    ["/surface", postRoute(deps.handleSurface), "exact"],
    ["/events", eventsHandler, "exact"],
    ["/parts/toggle", postRoute(deps.togglePart), "exact"],
    ["/config", configHandler, "exact"],
    ["/refresh-models", postRoute(deps.refreshModels), "exact"],
    ["/bind", postRoute(deps.bindProject), "exact"],
    ["/tool", postRoute(deps.invokeTool), "exact"],
    ["/cursor", postRoute((body, _req, url) => {
      if (typeof deps.emitEvent !== "function") return { ok: false, error: "Cursor channel not configured" };
      const payload = normalizeCursorBody(body);
      deps.emitEvent("agent.cursor", payload, url);
      return { ok: true };
    }), "exact"],
    ["/client-bundle.js", (req, res) => {
      if (!allowMethod(req, res, "GET")) return;
      const bundle = typeof deps.clientBundle === "function" ? deps.clientBundle() : null;
      const source = typeof bundle === "string" ? bundle : bundle && typeof bundle.source === "string" ? bundle.source : "";
      const hash = bundle && typeof bundle === "object" && typeof bundle.hash === "string" ? bundle.hash : "";
      if (!source) {
        sendError(res, 404, "client bundle not built");
        return;
      }
      res.statusCode = 200;
      res.setHeader?.("content-type", "application/javascript; charset=utf-8");
      res.setHeader?.("cache-control", "no-store");
      if (hash) res.setHeader?.("x-workbench-client-hash", hash);
      res.end?.(source);
    }, "exact"],
    ["/reload", postRoute(deps.reloadHost), "exact"]
  ];
  const reserved = new Set(entries.map(([s]) => s));
  const OVERRIDABLE = /* @__PURE__ */ new Set(["/reload"]);
  for (const route of deps.extraRoutes?.() ?? []) {
    const suffix = route.suffix.startsWith("/") ? route.suffix : `/${route.suffix}`;
    const kind = route.kind === "prefix" ? "prefix" : "exact";
    const handler = (req, res) => {
      if (!suffix.startsWith("/remote/") && suffix !== "/remote") {
        const m = String(req?.method ?? "GET").toUpperCase();
        const gate = checkLocalBridgeAccess(req, {
          isWrite: m !== "GET" && m !== "HEAD",
          allowNullOriginOnGet: suffix.startsWith("/preview") && (m === "GET" || m === "HEAD")
        });
        if (!gate.ok) {
          sendError(res, gate.status, gate.error);
          return;
        }
      }
      return route.handler({ req, res, url: parseBridgeUrl(req) });
    };
    if (reserved.has(suffix)) {
      if (!OVERRIDABLE.has(suffix)) continue;
      const index = entries.findIndex(([existing]) => existing === suffix);
      if (index >= 0) entries[index] = [suffix, handler, kind];
      continue;
    }
    reserved.add(suffix);
    entries.push([suffix, handler, kind]);
  }
  for (const [suffix, handler, kind] of entries) {
    const wrapped = async (req, res) => {
      try {
        if (!suffix.startsWith("/remote/") && suffix !== "/remote") {
          const m = String(req?.method ?? "GET").toUpperCase();
          const gate = checkLocalBridgeAccess(req, { isWrite: m !== "GET" && m !== "HEAD" });
          if (!gate.ok) {
            sendError(res, gate.status, gate.error);
            return;
          }
        }
        await handler(req, res);
      } catch (error) {
        sendError(res, 400, error);
      }
    };
    const result = webServer.register({ kind, path: `${API_PREFIX}${suffix}`, handler: wrapped });
    if (typeof result === "function") disposers.push(result);
  }
  if (typeof deps.extraRoutes === "function" && !reserved.has("/")) {
    const dynamicHandler = async (req, res) => {
      try {
        const url = parseBridgeUrl(req);
        const rawTail = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname;
        const tail = rawTail.startsWith("/") ? rawTail : `/${rawTail}`;
        const dynamicRoutes = deps.extraRoutes?.() ?? [];
        let matched;
        for (const r of dynamicRoutes) {
          const s = r.suffix.startsWith("/") ? r.suffix : `/${r.suffix}`;
          if (r.kind !== "prefix" && s === tail) {
            matched = { route: r, suffix: s };
            break;
          }
          if (r.kind === "prefix" && (tail === s || tail.startsWith(`${s}/`))) {
            if (!matched || s.length > matched.suffix.length) matched = { route: r, suffix: s };
          }
        }
        if (!matched) {
          sendJson5(res, 404, { ok: false, error: `Unknown workbench route: ${tail}` });
          return;
        }
        if (!matched.suffix.startsWith("/remote/") && matched.suffix !== "/remote") {
          const m = String(req?.method ?? "GET").toUpperCase();
          const gate = checkLocalBridgeAccess(req, {
            isWrite: m !== "GET" && m !== "HEAD",
            allowNullOriginOnGet: matched.suffix.startsWith("/preview") && (m === "GET" || m === "HEAD")
          });
          if (!gate.ok) {
            sendError(res, gate.status, gate.error);
            return;
          }
        }
        await matched.route.handler({ req, res, url });
      } catch (error) {
        sendError(res, 400, error);
      }
    };
    const dynReg = webServer.register({ kind: "prefix", path: `${API_PREFIX}/`, handler: dynamicHandler });
    if (typeof dynReg === "function") disposers.push(dynReg);
  }
  if (typeof webServer.tapIndex === "function") {
    const untap = webServer.tapIndex(apiScript);
    if (typeof untap === "function") disposers.push(untap);
  }
  return {
    paths: entries.map(([suffix]) => `${API_PREFIX}${suffix}`),
    dispose: () => {
      stop();
      for (const dispose of disposers) dispose();
      disposers.length = 0;
    }
  };
}

// parts/overlay-drawer/index.ts
var VIEWPORT = { w: 1440, h: 900 };
var MARGIN = 16;
var TOP = 56;
var GAP = 12;
var MIN_SIZE = { w: 240, h: 160 };
var SURFACE_CLIENTS_KEY = Symbol.for("dsh-workbench-v2.surface-clients");
var isRecord3 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
var finite = (value, fallback) => typeof value === "number" && Number.isFinite(value) ? value : fallback;
var CORE_PANELS = [
  {
    id: "prototype-preview",
    title: "\u539F\u578B\u6C99\u76D8",
    group: "core",
    icon: "\u{1F3D4}",
    whenToShow: "\u67E5\u770B\u53EF\u4EA4\u4E92\u539F\u578B\u3001\u4EA7\u7269\u8349\u7A3F\uFF0C\u6216\u5BF9\u6BD4\u5B9A\u7A3F\u7248\u672C\u65F6",
    focusSchema: { versionId: "\u9884\u89C8\u7248\u672C id", tab: "preview | compare" },
    defaultSize: { w: 420, h: 400 },
    minSize: { w: 300, h: 220 },
    render: (ctx) => ({ panelId: "prototype-preview", ctx })
  },
  {
    id: "blueprint",
    title: "\u84DD\u56FE\u4E0E\u8349\u7A3F\u672C",
    group: "core",
    icon: "\u{1F4D0}",
    whenToShow: "\u67E5\u770B\u6B63\u5F0F\u84DD\u56FE\u3001\u6A21\u5757\u62C6\u89E3\uFF0C\u6216\u8BB0\u5F55\u4E0E\u67E5\u770B\u5C1A\u672A\u5B9A\u578B\u7684\u8BA8\u8BBA\u8349\u7A3F\u65F6",
    focusSchema: { tab: "blueprint | scratchpad", nodeId: "\u84DD\u56FE\u8282\u70B9 id" },
    defaultSize: { w: 400, h: 430 },
    minSize: { w: 300, h: 240 },
    render: (ctx) => ({ panelId: "blueprint", ctx })
  },
  {
    id: "task-board",
    title: "\u4EFB\u52A1\u770B\u677F",
    group: "core",
    icon: "\u{1F4CB}",
    whenToShow: "\u67E5\u770B\u4EFB\u52A1\u8FDB\u5EA6\u3001\u4E3B\u63A7\u5B9E\u65F6\u586B\u5355\u8FC7\u7A0B\uFF0C\u6216\u4E2D\u9014\u63D2\u8BDD\u6539\u8981\u6C42\u65F6",
    focusSchema: { ticketId: "\u5DE5\u5355 id", expand: "\u5C55\u5F00\u5C42\u7EA7 0 | 1 | 2" },
    defaultSize: { w: 420, h: 460 },
    minSize: { w: 320, h: 260 },
    render: (ctx) => ({ panelId: "task-board", ctx })
  },
  {
    id: "activity-stream",
    title: "\u5B9E\u65F6\u4E8B\u4EF6\u6D41",
    group: "core",
    icon: "\u26A1",
    whenToShow: "\u67E5\u770B\u4EE3\u7406\u6B63\u5728\u8C03\u7528\u7684\u5DE5\u5177\u3001\u540E\u53F0\u52A8\u4F5C\u6216 QA \u9A8C\u6536\u8FC7\u7A0B\u65F6",
    focusSchema: { ticketId: "\u53EA\u770B\u8BE5\u5DE5\u5355\u7684\u4E8B\u4EF6", kind: "\u4E8B\u4EF6\u7C7B\u578B\u8FC7\u6EE4" },
    defaultSize: { w: 380, h: 380 },
    minSize: { w: 280, h: 220 },
    render: (ctx) => ({ panelId: "activity-stream", ctx })
  }
];
var SurfaceController = class {
  constructor(host) {
    this.host = host;
  }
  panels = /* @__PURE__ */ new Map();
  cursors = /* @__PURE__ */ new Map();
  draft = null;
  zCounter = 0;
  present(panelId, opts = {}) {
    const spec = this.host.getPanels().find((panel) => panel.id === panelId);
    if (!spec) throw new Error(`Panel is not registered: ${panelId}`);
    const open = this.panels.get(panelId);
    if (open) {
      open.focus = opts.focus ? { ...opts.focus } : open.focus;
      open.pinned = opts.pinned ?? open.pinned;
      open.zIndex = ++this.zCounter;
    } else this.panels.set(panelId, {
      panelId,
      pinned: opts.pinned ?? false,
      focus: opts.focus ? { ...opts.focus } : void 0,
      rect: this.allocate(spec),
      zIndex: ++this.zCounter
    });
    this.touch("surface.changed");
    return this.copyPanel(this.require(panelId));
  }
  dismiss(panelId, opts) {
    const force = typeof opts === "boolean" ? opts : opts?.force === true;
    const closed = (panelId ? [panelId] : [...this.panels.keys()]).filter((id) => {
      const panel = this.panels.get(id);
      return panel ? force || panel.pinned === false : false;
    });
    for (const id of closed) this.panels.delete(id);
    if (closed.length > 0) this.touch("surface.changed");
    return closed;
  }
  setPinned(panelId, pinned) {
    if (!this.panels.has(panelId)) return this.present(panelId, { pinned });
    const panel = this.require(panelId);
    panel.pinned = pinned;
    this.touch("surface.changed");
    return this.copyPanel(panel);
  }
  movePanel(panelId, rect) {
    const panel = this.require(panelId);
    panel.rect = {
      x: finite(rect.x, panel.rect.x),
      y: finite(rect.y, panel.rect.y),
      w: finite(rect.w, panel.rect.w),
      h: finite(rect.h, panel.rect.h)
    };
    this.touch("surface.changed");
    return this.copyPanel(panel);
  }
  getState() {
    return {
      panels: [...this.panels.values()].sort((a, b) => a.zIndex - b.zIndex).map((panel) => this.copyPanel(panel)),
      cursors: Object.fromEntries([...this.cursors].map(([actor, cursor]) => [actor, { ...cursor }])),
      liveDraft: this.draft ? { ...this.draft, fields: { ...this.draft.fields } } : null
    };
  }
  describeCatalog() {
    return this.host.getPanels().map(({ id, title, group, whenToShow, focusSchema }) => ({ id, title, group, whenToShow, focusSchema }));
  }
  setCursor(actor, cursor) {
    const key = actor.trim();
    if (!key) return;
    if (cursor === null) this.cursors.delete(key);
    else this.cursors.set(key, { ...cursor });
    this.touch("surface.cursor");
  }
  updateDraft(payload) {
    const field = typeof payload.field === "string" ? payload.field : "";
    if (!field) return;
    const ticketId = typeof payload.ticketId === "string" ? payload.ticketId : this.draft?.ticketId ?? "";
    if (!this.draft || this.draft.ticketId !== ticketId) this.draft = { ticketId, field, value: null, fields: {}, updatedAt: "" };
    this.draft.field = field;
    this.draft.value = payload.value;
    this.draft.fields[field] = payload.value;
    this.draft.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    this.touch("surface.draft");
  }
  allocate(spec) {
    const occupied = [...this.panels.values()].map((panel) => panel.rect);
    const w0 = Math.min(Math.max(MIN_SIZE.w, spec.defaultSize.w), VIEWPORT.w / 2 - MARGIN * 2);
    const h0 = Math.min(Math.max(MIN_SIZE.h, spec.defaultSize.h), VIEWPORT.h - TOP - MARGIN);
    for (let step = 0; step < 12; step += 1) {
      const w = Math.max(MIN_SIZE.w, w0 - step * 16), h = Math.max(MIN_SIZE.h, h0 - step * 16);
      for (let col = 0; col < 3; col += 1) {
        const x = VIEWPORT.w - MARGIN - w - col * (w + GAP);
        if (x < MARGIN) continue;
        for (let y = TOP; y + h <= VIEWPORT.h - MARGIN; y += GAP) {
          if (!occupied.some((other) => overlaps({ x, y, w, h }, other))) return { x, y, w, h };
        }
      }
    }
    const index = occupied.length;
    return { x: Math.max(MARGIN, VIEWPORT.w - MARGIN - w0 - index % 4 * 24), y: TOP + index % 6 * 24, w: w0, h: h0 };
  }
  require(panelId) {
    const panel = this.panels.get(panelId);
    if (!panel) throw new Error(`Panel is not open: ${panelId}`);
    return panel;
  }
  copyPanel(panel) {
    return { ...panel, focus: panel.focus ? { ...panel.focus } : void 0, rect: { ...panel.rect } };
  }
  touch(event) {
    this.host.emit(event, this.getState());
  }
};
function setActiveSurfaceClients(chassis, count) {
  chassis[SURFACE_CLIENTS_KEY] = Math.max(0, count);
}
var mount2 = (chassis) => {
  for (const panel of CORE_PANELS) chassis.registerPanel(panel);
  const controller = new SurfaceController(chassis);
  chassis.contributeState?.("surface", () => controller.getState());
  const getClients = () => {
    const v = chassis[SURFACE_CLIENTS_KEY];
    return typeof v === "number" ? v : -1;
  };
  chassis.on("agent.cursor", (payload) => {
    if (!isRecord3(payload)) return;
    const actor = [payload.agentId, payload.agent, payload.actor, payload.id].find((value) => typeof value === "string" && value.length > 0);
    if (actor) controller.setCursor(actor, payload.cleared === true ? null : payload);
  });
  chassis.on("ticket.draft.field", (payload) => {
    if (isRecord3(payload)) controller.updateDraft(payload);
  });
  chassis.registerTool({
    name: "wb_surface",
    description: "\u6309\u8BED\u4E49\u628A\u684C\u9762\u9762\u677F\u9012\u5230\u7528\u6237\u773C\u524D\u3001\u81EA\u52A8\u6536\u8D77\u3001\u9489\u4F4F/\u53D6\u6D88\u9489\u4F4F\u6216\u67E5\u8BE2\u53EF\u7528\u9762\u677F\u76EE\u5F55\uFF1B\u4F1A\u8BDA\u5B9E\u56DE\u62A5\u524D\u7AEF\u89C6\u56FE\u662F\u5426\u771F\u6B63\u6302\u8F7D\u6E32\u67D3\u3002",
    roles: ["coordinator"],
    parameters: {
      action: {
        type: "string",
        description: "\u64CD\u4F5C\u7C7B\u578B\uFF1Apresent\uFF08\u5448\u9012\u9762\u677F\uFF09| dismiss\uFF08\u6536\u8D77\u9762\u677F\uFF09| pin\uFF08\u9489\u4F4F/\u53D6\u6D88\u9489\u4F4F\uFF09| unpin\uFF08\u53D6\u6D88\u9489\u4F4F\uFF09| catalog\uFF08\u67E5\u8BE2\u53EF\u7528\u9762\u677F\u76EE\u5F55\uFF09",
        required: true
      },
      panelId: { type: "string", description: "\u5DF2\u6CE8\u518C\u7684\u9762\u677F ID\u3002" },
      focus: { type: "object", description: "\u9762\u677F\u805A\u7126\u4E0A\u4E0B\u6587\u53C2\u6570\u5BF9\u8C61\u3002" },
      pinned: { type: "boolean", description: "\u662F\u5426\u9489\u4F4F\uFF1B\u9489\u4F4F\u540E\u81EA\u52A8\u6536\u8D77\u4E0D\u4F1A\u5173\u95ED\u8BE5\u9762\u677F\u3002" },
      force: { type: "boolean", description: "\u4EC5\u4EBA\u7C7B\u754C\u9762\u4E3B\u52A8\u5173\u95ED\uFF08actor \u4E3A ui\uFF09\u65F6\u751F\u6548\uFF0C\u7528\u4E8E\u5F3A\u5236\u5173\u95ED\u5DF2\u9489\u4F4F\u9762\u677F\u5E76\u6E05\u9664\u9489\u4F4F\u72B6\u6001\u3002" }
    },
    async execute(args, callCtx) {
      const action = typeof args.action === "string" ? args.action : "";
      const panelId = typeof args.panelId === "string" ? args.panelId : "";
      const isUi = callCtx?.actor === "ui";
      if (action === "catalog") return controller.describeCatalog();
      if (action === "dismiss") {
        const forceDismiss = isUi && (args.force === true || args.forceDismiss === true);
        return { closed: controller.dismiss(panelId || void 0, { force: forceDismiss }), state: controller.getState() };
      }
      if (!panelId) throw new Error(`wb_surface(${action || "unknown"}) \u9700\u8981\u63D0\u4F9B panelId`);
      if (action === "present") {
        const panel = controller.present(panelId, {
          focus: isRecord3(args.focus) ? args.focus : void 0,
          pinned: typeof args.pinned === "boolean" ? args.pinned : void 0
        });
        const clients = getClients();
        if (clients === 0) {
          return { ...panel, rendered: false, activeClients: 0, warning: "\u5F53\u524D\u65E0\u6D3B\u8DC3 DSH \u684C\u9762\u89C6\u56FE\u8FDE\u63A5\uFF0C\u9762\u677F\u4EC5\u66F4\u65B0\u4E86\u72B6\u6001\u3001\u672A\u5728\u5C4F\u5E55\u4E0A\u6E32\u67D3\u3002" };
        }
        return clients > 0 ? { ...panel, rendered: true, activeClients: clients } : panel;
      }
      if (action === "pin") return controller.setPinned(panelId, typeof args.pinned === "boolean" ? args.pinned : true);
      if (action === "unpin") return controller.setPinned(panelId, false);
      throw new Error(`\u672A\u77E5\u7684 wb_surface \u64CD\u4F5C\uFF1A${action}`);
    }
  });
};
var overlayDrawerPart = {
  id: "overlay-drawer",
  name: "\u8BED\u4E49\u6D6E\u5C42\u62BD\u5C49\u4E0E\u6865\u63A5",
  summary: "\u96F6\u4FB5\u5165\u53F3\u4E0B\u89D2\u8F7B\u80F6\u56CA\u4E0E\u8BED\u4E49\u9762\u677F\u5E03\u5C40\u5F15\u64CE\uFF0C\u63D0\u4F9B DSH \u539F\u751F webServer \u6865\u63A5\u3001\u8BDA\u5B9E\u6E32\u67D3\u56DE\u6267\u4E0E\u4EBA\u7C7B\u8BBE\u7F6E\u63A7\u5236\u8DEF\u7531\u3002",
  requires: [],
  provides: ["tool:wb_surface", "panels:overlay-drawer", "bridge:overlay-drawer"],
  standalone: true,
  mount: mount2
};

// parts/virtual-cursors/index.ts
var CURSOR_TTL_MS = 15e3;
var COLORS = ["#3370ff", "#7b61ff", "#00b42a", "#ff7d00", "#f53f3f", "#14c9c9"];
var ROLE_COLORS = {
  coordinator: "#3370ff",
  "worker.dev": "#7b61ff",
  "worker.research": "#14c9c9",
  qa: "#ff7d00",
  "qa.blackbox": "#ff7d00"
};
var PHASE_BY_TOOL = {
  wb_plan: "intent",
  wb_ticket: "intent",
  wb_submit: "execution",
  wb_review: "review",
  wb_role: "presence",
  wb_bridge: "presence",
  wb_surface: "presence",
  wb_sync: "execution",
  write: "execution",
  edit: "execution"
};
var INTENT_BY_ACTION = {
  "wb_plan:annotate": "\u6B63\u5728\u628A\u6279\u6CE8\u5199\u5230\u84DD\u56FE\u7AE0\u8282\u4E0A",
  "wb_plan:commit": "\u6B63\u5728\u66F4\u65B0\u84DD\u56FE\u6B63\u6587",
  "wb_plan:overview": "\u6B63\u5728\u67E5\u770B\u84DD\u56FE\u603B\u7EB2\u4E0E\u7EA2\u7EBF",
  "wb_plan:draft": "\u6B63\u5728\u8D77\u8349\u84DD\u56FE\u8349\u7A3F",
  "wb_ticket:dispatch": "\u6B63\u5728\u628A\u65BD\u5DE5\u5207\u7247\u6D3E\u7ED9\u6267\u884C\u4EE3\u7406",
  "wb_ticket:quick": "\u6B63\u5728\u76F4\u6D3E\u4E00\u6B65\u5FEB\u5355",
  "wb_ticket:release": "\u6B63\u5728\u5F00\u95F8\u653E\u884C\u5F85\u6D3E\u5DE5\u5355",
  "wb_ticket:start": "\u6B63\u5728\u542F\u52A8\u6267\u884C\u4EE3\u7406",
  "wb_ticket:rework": "\u6B63\u5728\u628A\u5DE5\u5355\u9000\u56DE\u8FD4\u5DE5",
  "wb_ticket:intervene": "\u6B63\u5728\u628A\u4EBA\u7C7B\u7EA0\u504F\u63A8\u8FDB\u5DE5\u5355",
  "wb_ticket:defer": "\u6B63\u5728\u628A\u5F85\u88C1\u51B3\u95EE\u9898\u6446\u5230\u4EBA\u7C7B\u9762\u524D",
  "wb_ticket:resolve_question": "\u6B63\u5728\u8BB0\u5F55\u4EBA\u7C7B\u88C1\u51B3",
  "wb_ticket:snapshot": "\u6B63\u5728\u5237\u65B0\u4EFB\u52A1\u770B\u677F\u5FEB\u7167",
  "wb_submit": "\u6B63\u5728\u4EA4\u5377\uFF0C\u7B49\u5F85\u9ED1\u76D2 QA \u9A8C\u6536",
  "wb_review": "\u6B63\u5728\u4EE5\u4F4F\u6237\u89C6\u89D2\u9ED1\u76D2\u9A8C\u6536",
  "wb_role": "\u6B63\u5728\u8C03\u6574\u89D2\u8272\u5206\u5DE5\u4E0E\u5DE5\u4F5C\u6D41",
  "wb_bridge": "\u6B63\u5728\u63A2\u6D4B\u5916\u90E8\u5BA2\u6237\u7AEF\u7684\u53EF\u7528\u80FD\u529B",
  "wb_surface": "\u6B63\u5728\u628A\u9762\u677F\u6446\u5230\u684C\u9762\u4E0A",
  "wb_sync": "\u6B63\u5728\u5411\u4E3B\u63A7\u540C\u6B65\u8FDB\u5C55",
  write: "\u6B63\u5728\u6539\u5F00\u5DE5\u5355\u5BF9\u5E94\u7684\u6587\u4EF6",
  edit: "\u6B63\u5728\u4FEE\u8BA2\u5DE5\u5355\u5BF9\u5E94\u7684\u6587\u4EF6"
};
var TOOL_LABELS = {
  job_output: "\u540E\u53F0\u8BFB\u53D6",
  read: "\u540E\u53F0\u8BFB\u53D6",
  read_file: "\u540E\u53F0\u8BFB\u53D6",
  grep: "\u540E\u53F0\u68C0\u7D22",
  glob: "\u540E\u53F0\u68C0\u7D22",
  pwsh: "\u540E\u53F0\u547D\u4EE4",
  bash: "\u540E\u53F0\u547D\u4EE4"
};
var clean = (value) => typeof value === "string" ? value.trim() : "";
var head = (value) => value.split(/\s*·\s*/)[0]?.trim() ?? "";
function humanizeCursorAction(action) {
  const raw2 = clean(action);
  if (!raw2) return "\u6B63\u5728\u63A8\u8FDB\u5DE5\u4F5C\u53F0\u4EFB\u52A1";
  const tool = head(raw2);
  const verb = raw2.includes("\xB7") ? head(raw2.slice(raw2.indexOf("\xB7") + 1)) : "";
  const direct = INTENT_BY_ACTION[tool];
  if (direct && !verb) return direct;
  const keyed = verb ? INTENT_BY_ACTION[`${tool}:${verb}`] : "";
  if (keyed) return keyed;
  if (direct) return direct;
  if (TOOL_LABELS[tool]) return "\u6B63\u5728\u5904\u7406\u540E\u53F0\u4EFB\u52A1";
  return "\u6B63\u5728\u63A8\u8FDB\u5DE5\u4F5C\u53F0\u4EFB\u52A1";
}
function cursorPhase(action) {
  const tool = head(clean(action));
  const known = PHASE_BY_TOOL[tool];
  if (known) return known;
  if (TOOL_LABELS[tool]) return "execution";
  return "presence";
}
function roleColor(roleId, roleName) {
  const id = clean(roleId).toLowerCase();
  const name = clean(roleName).toLowerCase();
  if (id && ROLE_COLORS[id]) return ROLE_COLORS[id];
  for (const key of Object.keys(ROLE_COLORS)) if (id.startsWith(key)) return ROLE_COLORS[key];
  if (/qa|review|验收/.test(id) || /qa|review|验收/.test(name)) return ROLE_COLORS.qa;
  if (/research|科研/.test(id) || /research|科研/.test(name)) return ROLE_COLORS["worker.research"];
  if (/coordinator|lead|main|主控/.test(id) || /coordinator|lead|main|主控/.test(name)) return ROLE_COLORS.coordinator;
  if (/worker|dev|执行/.test(id) || /worker|dev|执行/.test(name)) return ROLE_COLORS["worker.dev"];
  return "";
}
var pick = (...values) => {
  for (const value of values) if (typeof value === "string" && value.trim()) return value.trim();
  return "";
};
var timeOf2 = (value, fallback) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? fallback : parsed;
};
var coord = (value) => typeof value === "number" && Number.isFinite(value) ? value : void 0;
var CursorTracker = class {
  ttlMs;
  clock;
  cursors = /* @__PURE__ */ new Map();
  badges = /* @__PURE__ */ new Map();
  colorIndex = 0;
  badgeSeq = 0;
  constructor(options = {}) {
    const opts = typeof options === "number" ? { ttlMs: options } : options;
    this.ttlMs = opts.ttlMs ?? opts.ttl ?? CURSOR_TTL_MS;
    this.clock = opts.now ?? Date.now;
  }
  badgeFor(agentId, explicit) {
    const given = explicit.startsWith("#") ? explicit : explicit ? `#${explicit}` : "";
    if (given && /^#\d+$/.test(given)) {
      this.badges.set(agentId, given);
      return given;
    }
    const existing = this.badges.get(agentId);
    if (existing) return existing;
    this.badgeSeq += 1;
    const next = `#${String(this.badgeSeq).padStart(2, "0")}`;
    this.badges.set(agentId, next);
    return next;
  }
  update(input, now = this.clock()) {
    const agentId = pick(input.agentId, input.agent, input.id, input.roleName) || `agent-${this.cursors.size + 1}`;
    const previous = this.cursors.get(agentId);
    const roleId = pick(input.roleId) || previous?.roleId;
    const roleName = pick(input.roleName, input.name, input.agent) || previous?.roleName || agentId;
    const action = pick(input.action) || "move";
    const selector = pick(input.selector) || previous?.selector;
    const anchorId = pick(input.anchorId, input.anchor, input.target, selector) || previous?.anchorId || "";
    const theme = roleColor(roleId, roleName);
    const phase = pick(input.phase) || previous?.phase || cursorPhase(action);
    const intent = pick(input.intent) || humanizeCursorAction(action);
    const state = {
      agentId,
      roleName,
      color: pick(input.color) || previous?.color || theme || COLORS[this.colorIndex++ % COLORS.length],
      anchorId,
      anchor: anchorId,
      action,
      badgeNo: this.badgeFor(agentId, pick(input.badgeNo)),
      phase,
      intent,
      ...roleId ? { roleId } : {},
      ...selector ? { selector } : {},
      ...pick(input.slotId) ? { slotId: pick(input.slotId) } : {},
      ...coord(input.x) !== void 0 ? { x: coord(input.x) } : previous?.x !== void 0 ? { x: previous.x } : {},
      ...coord(input.y) !== void 0 ? { y: coord(input.y) } : previous?.y !== void 0 ? { y: previous.y } : {},
      ...typeof input.click === "boolean" ? { click: input.click } : {},
      ticketId: pick(input.ticketId) || void 0,
      nodeId: pick(input.nodeId) || void 0,
      updatedAt: now,
      lastSeen: now
    };
    this.cursors.set(agentId, state);
    return state;
  }
  find(anchorId, now = this.clock()) {
    this.prune(now);
    let found;
    for (const state of this.cursors.values()) {
      if (state.anchorId !== anchorId && state.anchor !== anchorId) continue;
      if (!found || state.lastSeen >= found.lastSeen) found = state;
    }
    return found;
  }
  findByAnchor(anchorId, now = this.clock()) {
    return this.find(anchorId, now);
  }
  get(agentId) {
    return this.cursors.get(agentId);
  }
  list(now = this.clock()) {
    this.prune(now);
    return [...this.cursors.values()].sort((a, b) => a.lastSeen - b.lastSeen);
  }
  prune(now = this.clock()) {
    for (const [agentId, state] of this.cursors) if (now - state.lastSeen > this.ttlMs) this.cursors.delete(agentId);
    return [...this.cursors.values()];
  }
  tick(now = this.clock()) {
    return this.prune(now);
  }
  clear() {
    this.cursors.clear();
    this.badges.clear();
    this.badgeSeq = 0;
  }
  get size() {
    return this.cursors.size;
  }
};
var fieldValue = (value) => {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};
var LiveDraftReducer = class {
  drafts = /* @__PURE__ */ new Map();
  apply(event, now = Date.now()) {
    const ticketId = pick(event.ticketId, event.id) || "draft";
    const previous = this.drafts.get(ticketId);
    const fields = { ...previous?.fields ?? {} };
    if (event.fields && typeof event.fields === "object") {
      for (const [key, value] of Object.entries(event.fields)) fields[key] = fieldValue(value);
    }
    const field = pick(event.field);
    if (field) fields[field] = fieldValue(event.value);
    const state = {
      ticketId,
      nodeId: pick(event.nodeId) || previous?.nodeId,
      roleId: pick(event.roleId) || previous?.roleId,
      fields,
      lastField: field || previous?.lastField,
      updatedAt: timeOf2(event.at, now)
    };
    this.drafts.set(ticketId, state);
    return state;
  }
  reduce(event, now = Date.now()) {
    return this.apply(event, now);
  }
  get(ticketId) {
    return this.drafts.get(ticketId);
  }
  list() {
    return [...this.drafts.values()];
  }
  snapshot() {
    return Object.fromEntries(this.drafts);
  }
  getDrafts() {
    return this.snapshot();
  }
  clear(ticketId) {
    if (ticketId) this.drafts.delete(ticketId);
    else this.drafts.clear();
    return this;
  }
  reset() {
    return this.clear();
  }
};
var mount3 = (chassis) => {
  const tracker = new CursorTracker();
  const drafts = new LiveDraftReducer();
  const snapshot = () => ({ cursors: tracker.list(), drafts: drafts.snapshot() });
  const offCursor = chassis.on("agent.cursor", (payload) => {
    tracker.update(payload);
    chassis.emit("virtual-cursors.changed", snapshot());
  });
  const offDraft = chassis.on("ticket.draft.field", (payload) => {
    drafts.apply(payload);
    chassis.emit("virtual-cursors.changed", snapshot());
  });
  chassis.signal?.addEventListener("abort", () => {
    offCursor();
    offDraft();
    tracker.clear();
    drafts.clear();
  }, { once: true });
};
var virtualCursorsPart = {
  id: "virtual-cursors",
  name: "\u865A\u62DF\u5149\u6807\u3001\u5B9E\u65F6\u8349\u7A3F\u4E0E\u4EBA\u7C7B\u8BBE\u7F6E\u9875",
  summary: "\u901A\u8FC7 DSH \u539F\u751F shell.overlay \u4E0E settings.section \u6302\u8F7D\u684C\u9762\u8F7B\u80F6\u56CA\u3001\u865A\u62DF\u5149\u6807\u3001\u591A\u6A21\u6001\u9884\u89C8\u4E0E\u4EBA\u7C7B\u53EF\u70B9\u96F6\u4EF6\u5F00\u5173\u3002",
  requires: [],
  provides: [
    "event:agent.cursor",
    "event:ticket.draft.field",
    "client:shell.overlay"
  ],
  standalone: true,
  mount: mount3
};

// parts/external-router/index.ts
import { existsSync as existsSync38, readFileSync as readFileSync26 } from "node:fs";
import { join as join39 } from "node:path";

// parts/external-router/acp-client.ts
import { join as join38 } from "node:path";

// parts/external-router/acp-permissions.ts
import { existsSync as existsSync36, mkdirSync as mkdirSync18, readFileSync as readFileSync25, renameSync as renameSync12, writeFileSync as writeFileSync16 } from "node:fs";
import { dirname as dirname13, resolve as resolve14 } from "node:path";

// core/remote-approval.ts
import { randomUUID as randomUUID3 } from "node:crypto";
var REGISTRY_KEY = Symbol.for("dsh-workbench-v2.remote-approval-registry");
var DECISION_TTL_MS = 10 * 60 * 1e3;
function getStore() {
  const g = globalThis;
  if (!g[REGISTRY_KEY]) {
    g[REGISTRY_KEY] = {
      approvals: /* @__PURE__ */ new Map(),
      recentDecisions: /* @__PURE__ */ new Map(),
      approvedOnceSessions: /* @__PURE__ */ new Map(),
      activeTurns: /* @__PURE__ */ new Map(),
      turnPreferFlash: /* @__PURE__ */ new Map()
    };
  }
  return g[REGISTRY_KEY];
}
function pruneExpired(store, now = Date.now()) {
  for (const [id, rec] of store.recentDecisions) {
    if (now - rec.atMs > DECISION_TTL_MS) store.recentDecisions.delete(id);
  }
  for (const [sid, rec] of store.approvedOnceSessions) {
    if (now - rec.atMs > DECISION_TTL_MS || rec.remaining <= 0) store.approvedOnceSessions.delete(sid);
  }
}
function setMobileApprovalEmitter(fn) {
  getStore().emitApproval = fn;
}
function registerActiveMobileTurn(turn) {
  const store = getStore();
  store.activeTurns.set(turn.dshSessionId, turn);
  if (turn.preferFallbackFlash) store.turnPreferFlash.set(turn.dshSessionId, true);
  return () => {
    if (store.activeTurns.get(turn.dshSessionId)?.requestId === turn.requestId) {
      store.activeTurns.delete(turn.dshSessionId);
      store.turnPreferFlash.delete(turn.dshSessionId);
    }
  };
}
function getActiveMobileTurn(sessionId) {
  const store = getStore();
  if (sessionId && store.activeTurns.has(sessionId)) {
    return store.activeTurns.get(sessionId);
  }
  let latest;
  for (const t of store.activeTurns.values()) latest = t;
  return latest;
}
function grantUserApprovedOnce(sessionId, count = 1) {
  const clean2 = sessionId.trim();
  if (!clean2) return;
  const store = getStore();
  pruneExpired(store);
  const cur = store.approvedOnceSessions.get(clean2)?.remaining ?? 0;
  store.approvedOnceSessions.set(clean2, { remaining: cur + Math.max(1, count), atMs: Date.now() });
}
function consumeUserApprovedOnce(sessionId) {
  const store = getStore();
  pruneExpired(store);
  const clean2 = typeof sessionId === "string" ? sessionId.trim() : "";
  const tryKey = (key) => {
    const rec = store.approvedOnceSessions.get(key);
    if (!rec || rec.remaining <= 0) return false;
    rec.remaining -= 1;
    if (rec.remaining <= 0) store.approvedOnceSessions.delete(key);
    return true;
  };
  if (clean2 && tryKey(clean2)) return true;
  if (clean2) {
    for (const [k, t] of store.activeTurns) {
      if (t.requestId === clean2 || t.mobileSessionId === clean2 || clean2.endsWith(`:${k}`)) {
        if (tryKey(k)) return true;
      }
    }
  }
  return false;
}
function createMobileApprovalRequest(opts) {
  const store = getStore();
  pruneExpired(store);
  const approvalId = `apr-${randomUUID3().slice(0, 10)}`;
  const timeoutMs = Math.max(500, opts.timeoutMs ?? 6e4);
  const turn = getActiveMobileTurn(opts.sessionId);
  let resolveOuter;
  const promise = new Promise((resolve19) => {
    resolveOuter = resolve19;
  });
  const entry = {
    approvalId,
    sessionId: opts.sessionId,
    toolName: opts.toolName,
    reason: opts.reason,
    ...opts.callId ? { callId: opts.callId } : {},
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    status: "pending",
    resolve: (decision) => {
      if (entry.timer) clearTimeout(entry.timer);
      entry.status = decision;
      store.approvals.delete(approvalId);
      store.recentDecisions.set(approvalId, { decision, sessionId: opts.sessionId, atMs: Date.now() });
      resolveOuter(decision);
    }
  };
  entry.timer = setTimeout(() => {
    if (entry.status !== "pending") return;
    entry.status = "expired";
    store.approvals.delete(approvalId);
    resolveOuter("timeout");
  }, timeoutMs);
  entry.timer.unref?.();
  store.approvals.set(approvalId, entry);
  try {
    store.emitApproval?.({
      approvalId,
      sessionId: opts.sessionId,
      ...turn ? { requestId: turn.requestId, mobileSessionId: turn.mobileSessionId } : {},
      toolName: opts.toolName,
      reason: opts.reason,
      createdAt: entry.createdAt
    });
  } catch {
  }
  return { approvalId, promise };
}
function resolveMobileApproval(approvalId, decision) {
  const cleanId = approvalId.trim();
  const store = getStore();
  pruneExpired(store);
  const pending = store.approvals.get(cleanId);
  if (pending) {
    const sid = pending.sessionId;
    if (decision === "approved") grantUserApprovedOnce(sid, 1);
    pending.resolve(decision);
    return { ok: true, found: true, approvalId: cleanId, decision, sessionId: sid };
  }
  const active = [...store.activeTurns.values()][0];
  store.recentDecisions.set(cleanId, { decision, sessionId: active?.dshSessionId || "", atMs: Date.now() });
  if (decision === "approved" && active?.dshSessionId) {
    grantUserApprovedOnce(active.dshSessionId, 1);
  }
  return { ok: true, found: false, approvalId: cleanId, decision, ...active?.dshSessionId ? { sessionId: active.dshSessionId } : {} };
}
function getLatestApprovalForSession(sessionId) {
  const store = getStore();
  for (const item of store.approvals.values()) {
    if (!sessionId || item.sessionId === sessionId) {
      return { approvalId: item.approvalId, toolName: item.toolName, reason: item.reason };
    }
  }
  return void 0;
}

// parts/external-router/profiles.ts
import { existsSync as existsSync35 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join37 } from "node:path";

// parts/external-router/model-cache.ts
import { execFile as execFile4 } from "node:child_process";
import { existsSync as existsSync34, mkdirSync as mkdirSync17, readFileSync as readFileSync24, renameSync as renameSync11, writeFileSync as writeFileSync15 } from "node:fs";
import { dirname as dirname12, join as join36 } from "node:path";
import { promisify } from "node:util";

// parts/external-router/proxy-env.ts
import { execFileSync as execFileSync2 } from "node:child_process";
var LOCAL_BYPASS = ["127.0.0.1", "localhost", "::1"];
var cachedSystemProxy = null;
function normalizeProxyUrl(raw2) {
  const trimmed = raw2.trim();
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
function parseDarwinScutilProxy(out) {
  const pick2 = (enableKey, hostKey, portKey) => {
    if (!new RegExp(`${enableKey}\\s*:\\s*1\\b`).test(out)) return null;
    const host = new RegExp(`${hostKey}\\s*:\\s*(\\S+)`).exec(out)?.[1];
    if (!host) return null;
    const port = new RegExp(`${portKey}\\s*:\\s*(\\d+)`).exec(out)?.[1];
    return normalizeProxyUrl(port ? `${host}:${port}` : host);
  };
  return pick2("HTTPSEnable", "HTTPSProxy", "HTTPSPort") ?? pick2("HTTPEnable", "HTTPProxy", "HTTPPort");
}
function detectSystemProxy() {
  if (cachedSystemProxy) return cachedSystemProxy.proxyUrl;
  let proxyUrl = null;
  try {
    if (process.platform === "win32") {
      const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
      const out = execFileSync2("reg", ["query", key], {
        timeout: 2e3,
        windowsHide: true,
        encoding: "utf8"
      });
      if (/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(out)) {
        const m = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(out);
        if (m?.[1]) proxyUrl = normalizeProxyUrl(m[1]);
      }
    } else if (process.platform === "darwin") {
      const out = execFileSync2("scutil", ["--proxy"], {
        timeout: 2e3,
        encoding: "utf8"
      });
      proxyUrl = parseDarwinScutilProxy(out);
    }
  } catch {
    proxyUrl = null;
  }
  cachedSystemProxy = { resolved: true, proxyUrl };
  return proxyUrl;
}
function mergeNoProxy(existing) {
  const items = new Set(
    String(existing ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  );
  for (const host of LOCAL_BYPASS) items.add(host);
  return [...items].join(",");
}
function buildChildProxyEnv(baseEnv = process.env, extra = {}) {
  const env = { ...baseEnv, ...extra };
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
function normalizeAcpUsage(rawUsage, liveWindowUsedTokens) {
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
  const isInclusive = cacheReadTokens > 0 && rawInput >= cacheReadTokens && (rawTotal === 0 || Math.abs(inclusiveSum - rawTotal) < Math.abs(uncachedSum - rawTotal));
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
    ...finalCacheRead > 0 ? { cacheReadTokens: finalCacheRead } : {},
    ...finalCacheWrite > 0 ? { cacheWriteTokens: finalCacheWrite } : {},
    ...reasoningTokens > 0 ? { reasoningTokens } : {},
    totalTokens
  };
}

// parts/external-router/model-cache.ts
var execFileAsync = promisify(execFile4);
var storesByHome = /* @__PURE__ */ new Map();
var inFlightProbes = /* @__PURE__ */ new Map();
function neutralDefaultModel(profile) {
  return {
    id: "default",
    name: `${profile.name}\uFF08\u9ED8\u8BA4\u6A21\u578B\uFF09`,
    description: "\u9996\u6B21\u5EFA\u7ACB ACP \u4F1A\u8BDD\u6216\u70B9\u51FB\u5237\u65B0\u540E\u81EA\u52A8\u540C\u6B65\u53EF\u7528\u6A21\u578B"
  };
}
function normalizeModelList(rawModels) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of rawModels) {
    if (!item || typeof item !== "object") continue;
    const m = item;
    const rawId = typeof m.id === "string" ? m.id : typeof m.modelId === "string" ? m.modelId : "";
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawName = typeof m.name === "string" && m.name.trim() ? m.name.trim() : id;
    out.push({
      id,
      name: rawName,
      ...typeof m.description === "string" && m.description.trim() ? { description: m.description.trim() } : {},
      ...typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {},
      ...typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}
    });
  }
  return out;
}
function initModelCache(homeDir) {
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const existing = storesByHome.get(resolvedHome);
  if (existing) return existing;
  const filePath = join36(resolvedHome, "acp-models.json");
  let loaded = {};
  if (existsSync34(filePath)) {
    try {
      const raw2 = JSON.parse(readFileSync24(filePath, "utf8"));
      if (raw2 && typeof raw2 === "object" && !Array.isArray(raw2)) loaded = raw2;
    } catch {
    }
  }
  storesByHome.set(resolvedHome, loaded);
  return loaded;
}
function writeModelStore(resolvedHome, store) {
  try {
    const filePath = join36(resolvedHome, "acp-models.json");
    mkdirSync17(dirname12(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync15(tmp, JSON.stringify(store, null, 2) + "\n", "utf8");
    renameSync11(tmp, filePath);
  } catch {
  }
}
function updateCachedModels(homeDir, profileId, binary, rawModels, imageSupported) {
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const store = initModelCache(resolvedHome);
  const existing = store[profileId];
  const models = normalizeModelList(rawModels);
  const imgCap = imageSupported ?? (existing?.binary === binary ? existing.imageSupported : void 0);
  store[profileId] = {
    binary,
    models,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    ...imgCap !== void 0 ? { imageSupported: imgCap } : {}
  };
  writeModelStore(resolvedHome, store);
  return models;
}
function updateCachedCapabilities(homeDir, profileId, binary, imageSupported) {
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const store = initModelCache(resolvedHome);
  const existing = store[profileId];
  store[profileId] = {
    binary,
    models: existing?.binary === binary ? existing.models : [],
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    imageSupported
  };
  writeModelStore(resolvedHome, store);
}
function getCachedImageSupport(profile, homeDir) {
  if (typeof profile.imageSupported === "boolean") return profile.imageSupported;
  const store = initModelCache(resolveWorkbenchHome(homeDir));
  const cached = store[profile.id];
  return cached && cached.binary === profile.binary ? cached.imageSupported : void 0;
}
function parseAgyModelsOutput(stdout) {
  const seen = /* @__PURE__ */ new Set();
  const models = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\t+/);
    const id = (parts[0] ?? "").trim();
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = (parts[1] ?? id).trim() || id;
    models.push({ id, name, description: "Antigravity CLI \u672C\u5730\u8D26\u53F7\u76F4\u8FDE\uFF08\u514D\u6D77\u5916 API Key\uFF09" });
  }
  return models;
}
function isAgyProfile(profile) {
  return profile.id === "external-agy" || /agy(\.exe|\.cmd)?$/i.test(profile.binary);
}
async function probeAgyModels(profile) {
  try {
    const { stdout } = await execFileAsync(profile.binary, ["models"], {
      timeout: 25e3,
      windowsHide: true,
      shell: /\.cmd$/i.test(profile.binary),
      env: buildChildProxyEnv(),
      encoding: "utf8"
    });
    return parseAgyModelsOutput(stdout);
  } catch {
    return [];
  }
}
async function discoverProfileModels(profile, homeDir) {
  if (profile.models && profile.models.length > 0) return profile.models;
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const store = initModelCache(resolvedHome);
  const cached = store[profile.id];
  if (cached && cached.binary === profile.binary && Array.isArray(cached.models)) {
    return cached.models.length > 0 ? cached.models : [neutralDefaultModel(profile)];
  }
  if (!isAgyProfile(profile)) return [neutralDefaultModel(profile)];
  const key = `${resolvedHome}::${profile.id}::${profile.binary}`;
  const pending = inFlightProbes.get(key);
  if (pending) return pending;
  const job = (async () => {
    const parsed = await probeAgyModels(profile);
    updateCachedModels(resolvedHome, profile.id, profile.binary, parsed);
    return parsed.length > 0 ? parsed : [neutralDefaultModel(profile)];
  })().finally(() => {
    inFlightProbes.delete(key);
  });
  inFlightProbes.set(key, job);
  return job;
}
async function refreshProfileModels(homeDir, profile) {
  if (profile.models && profile.models.length > 0) return profile.models;
  const resolvedHome = resolveWorkbenchHome(homeDir);
  const store = initModelCache(resolvedHome);
  if (isAgyProfile(profile)) {
    const parsed = await probeAgyModels(profile);
    if (parsed.length > 0) {
      updateCachedModels(resolvedHome, profile.id, profile.binary, parsed);
      return parsed;
    }
  }
  const cached = store[profile.id];
  if (cached && cached.binary === profile.binary && cached.models.length > 0) {
    return cached.models;
  }
  return [neutralDefaultModel(profile)];
}

// parts/external-router/profiles.ts
var PROCESS_KILL_RE = /(stop-process|\bspps\b|taskkill|tskill|pkill|killall|\bkill\b|wmic\s+process.*delete|\.kill\s*\()/i;
function isProcessKillCommand(text3) {
  return PROCESS_KILL_RE.test(text3);
}
function findOnPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const sep3 = process.platform === "win32" ? ";" : ":";
  for (const dir of pathEnv.split(sep3)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      const candidate = join37(trimmed, name);
      if (existsSync35(candidate)) return candidate;
    }
  }
  return null;
}
function resolveCliBinary(envVar, pathNames, winCandidates, unixCandidates) {
  const envBin = process.env[envVar]?.trim();
  if (envBin && existsSync35(envBin)) return envBin;
  const candidates = process.platform === "win32" ? winCandidates : unixCandidates;
  for (const c of candidates) {
    if (existsSync35(c)) return c;
  }
  return findOnPath(pathNames);
}
function resolveAgyBinary() {
  const home = homedir2();
  const localApp = process.env.LOCALAPPDATA || join37(home, "AppData", "Local");
  const appData = process.env.APPDATA || join37(home, "AppData", "Roaming");
  return resolveCliBinary(
    "DSH_AGY_BIN",
    process.platform === "win32" ? ["agy.exe", "agy.cmd"] : ["agy"],
    [
      join37(localApp, "agy", "bin", "agy.exe"),
      join37(localApp, "Programs", "agy", "agy.exe"),
      join37(home, ".local", "bin", "agy.exe"),
      join37(appData, "npm", "agy.cmd")
    ],
    [
      join37(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      join37(home, ".npm-global", "bin", "agy")
    ]
  );
}
function resolveClaudeBinary() {
  const home = homedir2();
  const localApp = process.env.LOCALAPPDATA || join37(home, "AppData", "Local");
  const appData = process.env.APPDATA || join37(home, "AppData", "Roaming");
  return resolveCliBinary(
    "DSH_CLAUDE_BIN",
    process.platform === "win32" ? ["claude-agent-acp.cmd", "claude.exe", "claude.cmd"] : ["claude-agent-acp", "claude"],
    [
      join37(appData, "npm", "claude-agent-acp.cmd"),
      join37(appData, "npm", "claude.cmd"),
      join37(appData, "npm", "claude.exe"),
      join37(home, ".local", "bin", "claude.exe"),
      join37(localApp, "Programs", "claude", "claude.exe")
    ],
    [
      join37(home, ".local", "bin", "claude-agent-acp"),
      join37(home, ".local", "bin", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      join37(home, ".npm-global", "bin", "claude")
    ]
  );
}
function normalizeUserProfile(raw2) {
  if (!raw2 || typeof raw2 !== "object" || Array.isArray(raw2)) return null;
  const obj = raw2;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : id;
  const binary = typeof obj.binary === "string" ? obj.binary.trim() : "";
  if (!id || !binary) return null;
  const models = Array.isArray(obj.models) ? normalizeModelList(obj.models) : void 0;
  return {
    id,
    name: name || id,
    binary,
    protocol: "acp-stdio",
    ...typeof obj.mode === "string" && obj.mode.trim() ? { mode: obj.mode.trim() } : {},
    ...Array.isArray(obj.extraArgs) ? { extraArgs: obj.extraArgs.filter((x) => typeof x === "string") } : {},
    ...models && models.length > 0 ? { models } : {},
    ...typeof obj.badgeText === "string" ? { badgeText: obj.badgeText } : {},
    wireWorkbenchMcp: obj.wireWorkbenchMcp !== false
  };
}
function discoverLocalCliProfiles(userConfigured) {
  const byId = /* @__PURE__ */ new Map();
  const agyBin = resolveAgyBinary();
  if (agyBin) {
    byId.set("external-agy", {
      id: "external-agy",
      name: "Antigravity ACP (\u514DAPI)",
      binary: agyBin,
      protocol: "acp-stdio",
      extraArgs: ["acp", "--stdio"],
      badgeText: "ACP\xB7\u514DAPI",
      wireWorkbenchMcp: true
    });
  }
  const claudeBin = resolveClaudeBinary();
  if (claudeBin) {
    byId.set("external-claude", {
      id: "external-claude",
      name: "Claude Code ACP",
      binary: claudeBin,
      protocol: "acp-stdio",
      extraArgs: /claude-agent-acp/i.test(claudeBin) ? [] : ["acp", "--stdio"],
      badgeText: "ACP",
      wireWorkbenchMcp: true
    });
  }
  if (Array.isArray(userConfigured)) {
    for (const raw2 of userConfigured) {
      const p = normalizeUserProfile(raw2);
      if (p) byId.set(p.id, p);
    }
  }
  return [...byId.values()];
}
function resolveNodeBinary() {
  const found = findOnPath(process.platform === "win32" ? ["node.exe"] : ["node"]);
  if (found) return found;
  const base = process.execPath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (base === "node" || base === "node.exe") return process.execPath;
  return "node";
}

// parts/external-router/acp-permissions.ts
var SAFE_AUTO_TOOLS = /* @__PURE__ */ new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "find_by_name",
  "grep_search",
  "search_web",
  "read_url",
  "read_url_content",
  "list_resources",
  "read_resource"
]);
var WRITE_EDIT_TOOL_RE = /^(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch|create_file|delete_file|remove_file|write|edit|patch|notebook_edit)$/i;
function readSessionMap(storePath) {
  if (!storePath || !existsSync36(storePath)) return {};
  try {
    const raw2 = JSON.parse(readFileSync25(storePath, "utf8"));
    return raw2 && typeof raw2 === "object" && !Array.isArray(raw2) ? raw2 : {};
  } catch {
    return {};
  }
}
function writeSessionMap(storePath, data) {
  try {
    mkdirSync18(dirname13(storePath), { recursive: true });
    const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync16(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    renameSync12(tmp, storePath);
  } catch {
  }
}
function pickOptionId(options, allow) {
  if (allow) {
    const hit2 = options.find((o) => o.kind === "allow_once" || o.kind === "allow_always" || o.optionId === "allow");
    return hit2?.optionId ?? options[0]?.optionId ?? "allow";
  }
  const hit = options.find((o) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId === "deny" || o.optionId === "reject");
  return hit?.optionId ?? options[options.length - 1]?.optionId ?? "deny";
}
function extractCommandText(toolCall) {
  const args = toolCall.args ?? toolCall.rawInput ?? {};
  const parts = [];
  for (const k of ["command", "CommandLine", "commandLine", "shell_command", "cmd", "script", "code"]) {
    if (typeof args[k] === "string") parts.push(args[k]);
  }
  for (const k of ["args", "argv"]) {
    const val = args[k];
    if (Array.isArray(val)) parts.push(val.map((v) => String(v ?? "")).join(" "));
    else if (typeof val === "string") parts.push(val);
  }
  if (typeof toolCall.title === "string") parts.push(toolCall.title);
  return parts.join(" ");
}
function extractTargetPaths(toolCall) {
  const paths = [];
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc === "object" && typeof loc.path === "string") {
        const p = loc.path.trim();
        if (p) paths.push(p);
      }
    }
  }
  const args = toolCall.args ?? toolCall.rawInput ?? {};
  for (const k of ["path", "Path", "file_path", "filePath", "TargetFile", "target_file", "AbsolutePath"]) {
    if (typeof args[k] === "string" && args[k].trim()) {
      paths.push(args[k].trim());
    }
  }
  return paths;
}
function isCoordinatorBlockedWrite(toolCall, name, workspaceDir) {
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : "";
  const isWriteTool = kind === "edit" || kind === "delete" || kind === "move" || WRITE_EDIT_TOOL_RE.test(name);
  if (!isWriteTool) return false;
  const paths = extractTargetPaths(toolCall);
  if (paths.length === 0) return true;
  const wsResolved = workspaceDir ? resolve14(workspaceDir) : "";
  return paths.some((p) => {
    const norm = (wsResolved ? resolve14(wsResolved, p) : p).replace(/\\/g, "/").toLowerCase();
    if (wsResolved) {
      const wsNorm = wsResolved.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
      if (!norm.startsWith(`${wsNorm}/`) && norm !== wsNorm) return false;
      const rel = norm.slice(wsNorm.length + 1);
      return !rel.startsWith(".workbench/");
    }
    return !norm.includes("/.workbench/");
  });
}
var WB_MCP_NAME_RE = /^wb_(?:mobile|remote|ticket|board|plan|review|submit|sync|vault|role|reload|memory)\b/i;
function isWbMcpToolCall(toolCall) {
  const toolName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  if (toolName.startsWith("mcp_dsh-workbench-v2_")) return true;
  if (title.startsWith("MCP Tool wb_") && WB_MCP_NAME_RE.test(title.slice("MCP Tool ".length))) return true;
  const isWrapper = toolName === "call_mcp_tool" || toolName === "mcp_call";
  const candidates = [toolCall.args, toolCall.rawInput].filter(
    (v) => Boolean(v && typeof v === "object" && !Array.isArray(v))
  );
  for (const obj of candidates) {
    const srv = String(obj.server ?? obj.serverName ?? "").trim().toLowerCase();
    const inner = String(obj.tool ?? obj.toolName ?? obj.name ?? "").trim();
    if (srv === "dsh-workbench-v2" && (!inner || WB_MCP_NAME_RE.test(inner) || inner.startsWith("wb_"))) {
      return true;
    }
    if ((isWrapper || title.startsWith("MCP Tool ")) && WB_MCP_NAME_RE.test(inner)) {
      return true;
    }
  }
  return false;
}
function isCoordinatorRole(role) {
  const clean2 = typeof role === "string" ? role.trim().toLowerCase() : "";
  if (!clean2 || clean2 === "companion.brain" || clean2 === "chat" || clean2 === "worker.errand") return false;
  return clean2 === "coordinator" || clean2.startsWith("coordinator.");
}
async function evaluateAcpPermission(params, requestApproval, signal, opts) {
  const toolCall = params.toolCall && typeof params.toolCall === "object" ? params.toolCall : {};
  const options = Array.isArray(params.options) ? params.options : [];
  const name = String(toolCall.name ?? toolCall.title ?? "tool");
  const callId = String(toolCall.toolCallId ?? "acp-perm");
  const cmdText = extractCommandText(toolCall);
  const isKill = isProcessKillCommand(cmdText);
  const isWbMcp = isWbMcpToolCall(toolCall);
  const isSafeRead = SAFE_AUTO_TOOLS.has(name) || toolCall.kind === "read" || toolCall.kind === "search";
  const isCoordinator = isCoordinatorRole(opts?.role);
  let allow = false;
  let blockedReason;
  let approvalId;
  if (isKill) {
    const decision = requestApproval ? await requestApproval({
      toolName: `acp:${name}`,
      callId,
      reason: `\u3010\u9632\u8BEF\u6740\u7EA2\u7EBF\u3011\u5916\u90E8 ACP \u4EE3\u7406\u8BF7\u6C42\u6267\u884C\u53EF\u80FD\u7EC8\u6B62\u8FDB\u7A0B\u7684\u547D\u4EE4\uFF0C\u5FC5\u987B\u7531\u4EBA\u7C7B\u786E\u8BA4\uFF1A${cmdText.slice(0, 220)}`,
      rawInput: toolCall.args ?? toolCall.rawInput,
      isDangerous: true,
      signal
    }).catch(() => "unavailable") : "unavailable";
    allow = decision === "approved";
    if (!allow && (decision === "unavailable" || decision === "policy-never")) {
      const activeTurn = getActiveMobileTurn(opts?.sessionId);
      if (activeTurn) {
        const mobReq = createMobileApprovalRequest({
          sessionId: activeTurn.dshSessionId,
          toolName: `acp:${name}`,
          callId,
          reason: `\u3010\u9632\u8BEF\u6740\u7EA2\u7EBF\u3011\u9700\u8981\u624B\u673A\u7AEF\u786E\u8BA4\uFF1A${cmdText.slice(0, 180)}`,
          timeoutMs: 25e3
        });
        approvalId = mobReq.approvalId;
        const mobDecision = await mobReq.promise;
        allow = mobDecision === "approved";
      }
    }
    if (!allow) {
      blockedReason = decision === "policy-never" ? "\u5F53\u524D\u4F1A\u8BDD\u4E3A never \u5BA1\u6279\u7B56\u7565\u65E0\u6CD5\u5F39\u7A97\u786E\u8BA4\uFF0C\u5DF2\u6309\u9632\u8BEF\u6740\u7EA2\u7EBF\u9ED8\u8BA4\u62E6\u622A" : `\u89E6\u53D1\u9632\u8BEF\u6740\u8F6F\u4EF6\u7EA2\u7EBF\uFF0C\u9700\u4EBA\u7C7B\u660E\u786E\u540C\u610F${approvalId ? ` (approvalId=${approvalId})` : ""}`;
    }
  } else if (isWbMcp) {
    allow = true;
  } else if (isCoordinator && isCoordinatorBlockedWrite(toolCall, name, opts?.workspaceDir)) {
    allow = false;
    blockedReason = "\u4E3B\u63A7\uFF08Coordinator\uFF09\u7981\u6B62\u76F4\u63A5\u4FEE\u6539\u9879\u76EE\u6E90\u7801\uFF0C\u8BF7\u6539\u7528 wb_ticket \u6D3E\u53D1\u7ED9 Worker \u6267\u884C";
  } else if (isSafeRead) {
    allow = true;
  } else if (!isCoordinator && (consumeUserApprovedOnce(opts?.sessionId) || consumeUserApprovedOnce(getActiveMobileTurn(opts?.sessionId)?.dshSessionId))) {
    allow = true;
  } else if (requestApproval) {
    const title = typeof toolCall.title === "string" && toolCall.title ? toolCall.title : name;
    const decision = await requestApproval({
      toolName: `acp:${name}`,
      callId,
      reason: `\u5916\u90E8 ACP \u4EE3\u7406\u8BF7\u6C42\u6267\u884C\uFF1A${title}${cmdText ? ` (${cmdText.slice(0, 180)})` : ""}`,
      rawInput: toolCall.args ?? toolCall.rawInput,
      isDangerous: false,
      signal
    }).catch(() => "unavailable");
    if (isCoordinator) {
      allow = decision === "approved";
      if (!allow) {
        blockedReason = "\u4E3B\u63A7\uFF08Coordinator\uFF09\u7981\u6B62\u672A\u7ECF\u4EBA\u7C7B\u6279\u51C6\u76F4\u63A5\u6267\u884C\u672C\u673A\u547D\u4EE4\uFF0C\u8BF7\u6539\u7528 wb_ticket \u6D3E\u53D1\u7ED9 Worker \u6267\u884C";
      }
    } else {
      allow = decision === "approved" || decision === "unavailable" || decision === "policy-never";
    }
  } else if (isCoordinator) {
    allow = false;
    blockedReason = "\u4E3B\u63A7\uFF08Coordinator\uFF09\u7981\u6B62\u672A\u7ECF\u4EBA\u7C7B\u6279\u51C6\u76F4\u63A5\u6267\u884C\u672C\u673A\u547D\u4EE4\uFF0C\u8BF7\u6539\u7528 wb_ticket \u6D3E\u53D1\u7ED9 Worker \u6267\u884C";
  } else {
    allow = true;
  }
  return {
    allow,
    optionId: pickOptionId(options, allow),
    name,
    isKill,
    ...blockedReason ? { blockedReason } : {},
    ...approvalId ? { approvalId } : {}
  };
}

// parts/external-router/acp-proc.ts
import { execFile as execFile5, spawn as spawn5 } from "node:child_process";
import { existsSync as existsSync37 } from "node:fs";
import { createInterface } from "node:readline";
function writeAcpJson(entry, payload) {
  if (entry.closed) return;
  try {
    entry.proc.stdin.write(`${JSON.stringify(payload)}
`);
  } catch {
  }
}
function sendAcpRpc(entry, method, params) {
  if (entry.closed) return Promise.reject(new Error(`ACP process closed before ${method}`));
  const id = ++entry.nextId;
  return new Promise((resolve19, reject) => {
    entry.pending.set(id, { resolve: resolve19, reject });
    try {
      entry.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}
`);
    } catch (err) {
      entry.pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
function attachAcpStdoutReader(entry, requestApproval) {
  const rl = createInterface({ input: entry.proc.stdout });
  entry.closeReader = () => rl.close();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof msg.method === "string" && msg.id !== void 0) {
      if (msg.method === "session/request_permission") {
        const p = msg.params ?? {};
        void evaluateAcpPermission(p, requestApproval, entry.activeSignal, {
          role: entry.role,
          workspaceDir: entry.cwd,
          sessionId: entry.key
        }).then((res) => {
          writeAcpJson(entry, { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: res.optionId } } });
          if (!res.allow && entry.onUpdate) {
            const reason = res.blockedReason ? `\uFF08${res.blockedReason}\uFF09` : "";
            entry.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `
\u26D4 \u5DF2\u62E6\u622A\u6743\u9650\u8BF7\u6C42\uFF1A${res.name}${reason}
` } });
          }
        });
      } else {
        writeAcpJson(entry, { jsonrpc: "2.0", id: msg.id, result: {} });
      }
      return;
    }
    if (msg.id !== void 0 && entry.pending.has(Number(msg.id))) {
      const slot = entry.pending.get(Number(msg.id));
      entry.pending.delete(Number(msg.id));
      if (msg.error) {
        const e = msg.error;
        slot.reject(new Error(`ACP error (${e.code ?? "?"}): ${e.message ?? JSON.stringify(msg.error)}`));
      } else slot.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") {
      const upd = msg.params?.update;
      if (upd && entry.onUpdate) entry.onUpdate(upd);
    }
  });
  entry.proc.stderr.on("data", (buf) => {
    entry.stderrTail = (entry.stderrTail + String(buf)).slice(-1500);
  });
  const markClosed = () => {
    if (entry.closed) return;
    entry.closed = true;
    rl.close();
    for (const slot of entry.pending.values()) slot.reject(new Error(`ACP process exited: ${entry.stderrTail.trim() || "EOF"}`));
    entry.pending.clear();
  };
  entry.proc.on("exit", markClosed);
  entry.proc.on("error", (err) => {
    entry.stderrTail = (entry.stderrTail + `
${err.message}`).slice(-1500);
    markClosed();
  });
}
function buildAcpMcpServers(profile, bridgeScriptPath, homeDir, cwd, apiBase, role, sessionKey) {
  if (profile.wireWorkbenchMcp === false || !bridgeScriptPath || !existsSync37(bridgeScriptPath)) return [];
  const env = [
    { name: "DSH_WORKBENCH_WORKSPACE", value: cwd },
    { name: "DSH_WORKBENCH_HOME", value: homeDir },
    { name: "DSH_WORKBENCH_ROLE", value: role },
    { name: "DSH_WORKBENCH_SESSION_ID", value: sessionKey }
  ];
  if (apiBase) env.push({ name: "DSH_WORKBENCH_API", value: apiBase });
  return [{ name: "dsh-workbench-v2", command: resolveNodeBinary(), args: [bridgeScriptPath], env }];
}
function spawnAcpProcess(profile, cwd, homeDir, apiBase, role, sessionKey) {
  const args = profile.extraArgs?.length ? [...profile.extraArgs] : ["acp", "--stdio"];
  const extraEnv = {
    DSH_WORKBENCH_WORKSPACE: cwd,
    DSH_WORKBENCH_HOME: homeDir,
    DSH_WORKBENCH_ROLE: role,
    DSH_WORKBENCH_SESSION_ID: sessionKey
  };
  if (apiBase) extraEnv.DSH_WORKBENCH_API = apiBase;
  const env = buildChildProxyEnv(process.env, extraEnv);
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(profile.binary) ? spawn5("cmd.exe", ["/d", "/c", profile.binary, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }) : spawn5(profile.binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
}
function killAcpEntry(entry, reason = "ACP session stopped") {
  const wasClosed = entry.closed;
  entry.closed = true;
  entry.onUpdate = null;
  if (!wasClosed) {
    entry.closeReader?.();
    for (const slot of entry.pending.values()) slot.reject(new Error(reason));
    entry.pending.clear();
  }
  try {
    entry.proc.stdin.end();
  } catch {
  }
  const pid = entry.proc.pid;
  try {
    entry.proc.kill();
  } catch {
  }
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      execFile5("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true }, () => {
      });
    } catch {
    }
  }
}

// parts/external-router/protocol.ts
import { createHash as createHash2 } from "node:crypto";
var HUMAN_SOURCE_KINDS = /* @__PURE__ */ new Set(["user", "user-question-reply", "im", "qq", "schedule", "goal"]);
var SYNTHETIC_TEXT_RE = /^(?:\s*Time sampled while preparing turn\b|\s*<(?:dsh-time-context|system-reminder)\b)/i;
function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && typeof block === "object" && block.type === "text") {
      const t = block.text;
      if (typeof t === "string" && t) parts.push(t);
    }
  }
  return parts.join("\n").trim();
}
function hasImageBlock(content) {
  return Array.isArray(content) && content.some((b) => Boolean(b && typeof b === "object" && b.type === "image"));
}
function isRealHumanUserMessage(m) {
  if (!m || m.role !== "user") return false;
  const kind = typeof m.source?.kind === "string" ? m.source.kind : "";
  if (kind) {
    if (!HUMAN_SOURCE_KINDS.has(kind)) return false;
  } else if (!m.id) {
    return false;
  }
  return Boolean(contentToText(m.content) || hasImageBlock(m.content));
}
function isSyntheticDshInjection(m) {
  if (!m || m.role !== "user") return false;
  const kind = typeof m.source?.kind === "string" ? m.source.kind : "";
  if (kind) return !HUMAN_SOURCE_KINDS.has(kind);
  if (m.id) return false;
  return SYNTHETIC_TEXT_RE.test(contentToText(m.content));
}
function extractLatestUserTurn(messages = []) {
  const texts = [];
  const images = [];
  const collectFrom = (m) => {
    const t = contentToText(m.content);
    if (t) texts.unshift(t);
    if (Array.isArray(m.content)) {
      const found = [];
      for (const b of m.content) {
        if (b && typeof b === "object" && b.type === "image") {
          found.push(b);
        }
      }
      if (found.length) images.unshift(...found);
    }
  };
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === "assistant" && contentToText(m.content)) break;
    if (isRealHumanUserMessage(m)) collectFrom(m);
  }
  if (texts.length === 0 && images.length === 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m?.role === "assistant" && contentToText(m.content)) break;
      if (m?.role === "user" && !isSyntheticDshInjection(m) && (contentToText(m.content) || hasImageBlock(m.content))) {
        collectFrom(m);
        break;
      }
    }
  }
  return { text: texts.join("\n\n"), images };
}
function extractConversationKey(messages = []) {
  const firstUser = messages.find((m) => isRealHumanUserMessage(m)) ?? messages.find((m) => m?.role === "user" && !isSyntheticDshInjection(m) && Boolean(contentToText(m.content) || hasImageBlock(m.content)));
  if (firstUser && typeof firstUser.id === "string" && firstUser.id.trim()) {
    return firstUser.id.trim();
  }
  const text3 = firstUser ? contentToText(firstUser.content) : "default";
  return createHash2("sha1").update(text3.slice(0, 256)).digest("hex").slice(0, 16);
}
function extractLatestUserText(messages = []) {
  const collected = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === "assistant" && contentToText(m.content)) break;
    if (isRealHumanUserMessage(m)) {
      const txt = contentToText(m.content);
      if (txt) collected.unshift(txt);
    }
  }
  if (collected.length > 0) return collected.join("\n\n");
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === "assistant" && contentToText(m.content)) break;
    if (m?.role === "user" && !isSyntheticDshInjection(m)) {
      const txt = contentToText(m.content);
      if (txt) return txt;
    }
  }
  return "";
}
function makeDeterministicTitle(messages = []) {
  const raw2 = extractLatestUserText(messages);
  const clean2 = raw2.replace(/[\r\n]+/g, " ").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  if (!clean2) return "\u5916\u90E8\u8DEF\u7531\u4F1A\u8BDD";
  return clean2.length <= 20 ? clean2 : `${clean2.slice(0, 19)}\u2026`;
}
function formatAcpToolCall(upd) {
  const name = String(upd.name ?? "tool");
  const title = typeof upd.title === "string" && upd.title ? upd.title : name;
  const args = upd.args ?? upd.rawInput;
  const hint = [args?.query, args?.action, args?.Path, args?.path, args?.CommandLine, args?.command].find(
    (v) => typeof v === "string" && v.length > 0
  ) ?? "";
  return `
\u25B6 ${title}${hint ? ` (${hint.slice(0, 90)})` : ""}
`;
}
function formatAcpToolUpdate(upd) {
  const status = String(upd.status ?? "");
  const name = String(upd.title ?? upd.name ?? "tool");
  if (status === "completed") return `\u2713 ${name} \u5B8C\u6210
`;
  if (status === "failed" || status === "error") return `\u2717 ${name} \u5931\u8D25
`;
  return "";
}
function detectStreamTurnContext(messages = [], systemPrompt = "", defaultWorkspaceDir = "") {
  const texts = [];
  if (typeof systemPrompt === "string" && systemPrompt.trim()) texts.push(systemPrompt);
  let sessionWsDir = "";
  for (const m of messages) {
    if (!m) continue;
    const t = contentToText(m.content);
    if (t) texts.push(t);
    if (!sessionWsDir && m.role === "user" && !isRealHumanUserMessage(m) && t) {
      const tagMatch = /<working-directory>\s*([^<\r\n]+?)\s*<\/working-directory>/i.exec(t);
      const lineMatch = /(?:^|\n)\s*(?:Working directory|当前工作目录|cwd)\s*[:：]\s*([^\r\n<]+)/i.exec(t);
      const raw2 = (tagMatch?.[1] || lineMatch?.[1] || "").trim();
      if (raw2) sessionWsDir = raw2;
    }
  }
  const joined = texts.join("\n");
  const isCompanionBrain = joined.includes("[ShellMind \u968F\u8EAB\u4E3B\u8111]") || joined.includes("\u{1F4F1} ShellMind") || /\bcompanion\.brain\b/i.test(joined) || /[\\/]mobile-life-workspace(?:[\\/\s"']|$)/i.test(joined);
  if (isCompanionBrain) {
    return {
      turnRole: "chat",
      isCompanionBrain: true,
      allowCoordinatorPrompt: false,
      workspaceDir: sessionWsDir || defaultWorkspaceDir
    };
  }
  const isErrandWorker = /\bworker\.errand\b/i.test(joined) || /[\\/]mobile-errand-tmp(?:[\\/\s"']|$)/i.test(joined);
  if (isErrandWorker) {
    return {
      turnRole: "worker.errand",
      isCompanionBrain: false,
      allowCoordinatorPrompt: false,
      workspaceDir: sessionWsDir || defaultWorkspaceDir
    };
  }
  const nonCoordMatch = /\[DSH 外骨骼工作台 · 角色 [^\]]*\(((?:worker|qa)\.[^)\s]+)\)\]/.exec(joined);
  if (nonCoordMatch?.[1]) {
    return {
      turnRole: nonCoordMatch[1],
      isCompanionBrain: false,
      allowCoordinatorPrompt: false,
      workspaceDir: sessionWsDir || defaultWorkspaceDir
    };
  }
  return {
    turnRole: "auto",
    isCompanionBrain: false,
    allowCoordinatorPrompt: true,
    workspaceDir: sessionWsDir || defaultWorkspaceDir
  };
}
function buildFirstTurnPrompt(workspaceDir, messages, latestUser, bridgeContext = "") {
  const dialogue = messages.filter((m) => {
    if (!m) return false;
    if (m.role === "assistant") return Boolean(contentToText(m.content));
    if (m.role === "user") return isRealHumanUserMessage(m);
    return false;
  });
  let priorEnd = dialogue.length;
  while (priorEnd > 0 && dialogue[priorEnd - 1]?.role === "user") priorEnd -= 1;
  const historyLines = dialogue.slice(0, priorEnd).slice(-6).map((m) => `[${m.role === "user" ? "\u7528\u6237" : "\u52A9\u624B"}] ${contentToText(m.content).slice(0, 400)}`).filter((line) => line.length > 5);
  const header = [
    "[DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0\u5916\u90E8\u8DEF\u7531\u6865\u63A5\u4E0A\u4E0B\u6587]",
    `\u5F53\u524D DSH \u9879\u76EE\u76EE\u5F55: ${workspaceDir}`,
    "\u4F60\u6B63\u4F5C\u4E3A\u4E3B\u63A7\u8DEF\u7531\u5668\u5728 DeepSeek Harness (DSH) \u684C\u9762\u7AEF\u5185\u4E0E\u4EBA\u7C7B\u76F4\u63A5\u5BF9\u8BDD\u3002",
    "\u5DF2\u901A\u8FC7 MCP \u6302\u8F7D `dsh-workbench-v2` \u5DE5\u4F5C\u53F0\u5DE5\u5177\uFF08wb_plan / wb_ticket / wb_surface / wb_sync / wb_vault \u7B49\uFF09\uFF1A",
    "- \u6D89\u53CA\u9700\u6C42\u8BBE\u8BA1\u4E0E\u62C6\u5355\u65F6\uFF0C\u5148\u8BFB wb_plan(overview) \u5BF9\u7167\u603B\u7EB2\u7EA2\u7EBF\u505A\u51CF\u6CD5\u81EA\u68C0\uFF1B\u9700\u6D3E\u53D1\u5F00\u53D1\u4EFB\u52A1\u65F6\uFF0C\u8C03 `wb_ticket` \u5EFA\u5355\u542F\u52A8\uFF0C\u6216\u7528 `wb_surface` \u63A8\u9001\u9762\u677F\uFF1B",
    "- \u7EDD\u5BF9\u7EA2\u7EBF\uFF1A\u7981\u6B62\u79C1\u81EA\u7ED3\u675F/\u6740\u6B7B\u4EFB\u4F55\u975E DSH \u7684\u7528\u6237\u8F6F\u4EF6\u8FDB\u7A0B\uFF0C\u9047\u5230\u9700\u8981\u5173\u95ED\u4EFB\u4F55\u8F6F\u4EF6\u5FC5\u987B\u5148\u4E0A\u62A5\u4EBA\u7C7B\u786E\u8BA4\u3002"
  ].join("\n");
  const contextBlock = bridgeContext.trim() ? `

${bridgeContext.trim()}` : "";
  const priorBlock = historyLines.length > 0 ? `

[\u5207\u5165\u6B64\u8DEF\u7531\u524D\u7684\u6700\u8FD1\u5BF9\u8BDD\u6458\u5F55]
${historyLines.join("\n")}` : "";
  return `${header}${contextBlock}${priorBlock}

[\u7528\u6237\u5F53\u524D\u6D88\u606F]
${latestUser}`;
}

// parts/external-router/acp-client.ts
var IDLE_TTL_MS = 15 * 6e4;
var AcpSessionPool = class {
  constructor(getWorkspaceDir, getApiBase, bridgeScriptPath, requestApproval, homeDir, signal) {
    this.getWorkspaceDir = getWorkspaceDir;
    this.getApiBase = getApiBase;
    this.bridgeScriptPath = bridgeScriptPath;
    this.requestApproval = requestApproval;
    this.homeDir = homeDir;
    this.storePath = join38(this.homeDir, "external-acp-sessions.json");
    this.savedIds = readSessionMap(this.storePath);
    this.reaper = setInterval(() => this.reapIdle(), 6e4);
    this.reaper.unref?.();
    signal?.addEventListener("abort", () => this.dispose(), { once: true });
  }
  sessions = /* @__PURE__ */ new Map();
  inflightInit = /* @__PURE__ */ new Map();
  savedIds;
  storePath;
  reaper;
  hasWarmSession(key) {
    const entry = this.sessions.get(key);
    return Boolean(entry && !entry.closed && entry.acpSessionId);
  }
  closeSession(key) {
    const entry = this.sessions.get(key);
    if (!entry) return;
    this.sessions.delete(key);
    killAcpEntry(entry);
  }
  async stopSession(key) {
    const entry = this.sessions.get(key);
    if (!entry) return;
    this.sessions.delete(key);
    if (entry.acpSessionId && !entry.closed) {
      writeAcpJson(entry, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: entry.acpSessionId } });
    }
    killAcpEntry(entry, "ACP session stopped");
  }
  async ensureSession(key, profile, role = "coordinator", cwdOverride) {
    const cwd = cwdOverride || this.getWorkspaceDir();
    const existing = this.sessions.get(key);
    if (existing && !existing.closed && existing.acpSessionId) {
      if (existing.cwd === cwd) {
        existing.lastUsedAt = Date.now();
        existing.role = role;
        return existing;
      }
      this.closeSession(key);
    }
    const inflight = this.inflightInit.get(key);
    if (inflight) return inflight;
    const initTask = (async () => {
      const apiBase = this.getApiBase();
      const proc = spawnAcpProcess(profile, cwd, this.homeDir, apiBase, role, key);
      const entry = {
        key,
        proc,
        nextId: 0,
        pending: /* @__PURE__ */ new Map(),
        acpSessionId: null,
        currentModel: null,
        role,
        cwd,
        imageSupported: true,
        lastUsedAt: Date.now(),
        stderrTail: "",
        closed: false,
        busy: Promise.resolve(),
        onUpdate: null
      };
      attachAcpStdoutReader(entry, this.requestApproval);
      this.sessions.set(key, entry);
      try {
        const init = await sendAcpRpc(entry, "initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "dsh-workbench-v2", version: "0.3.0" }
        });
        if (entry.closed || this.sessions.get(key) !== entry) throw new Error("ACP session stopped during initialize");
        const agentCaps = init?.agentCapabilities;
        const promptCaps = agentCaps?.promptCapabilities;
        if (promptCaps !== void 0) {
          entry.imageSupported = promptCaps.image === true;
          profile.imageSupported = entry.imageSupported;
          updateCachedCapabilities(this.homeDir, profile.id, profile.binary, entry.imageSupported);
        }
        const mcpServers = buildAcpMcpServers(profile, this.bridgeScriptPath, this.homeDir, cwd, apiBase, role, key);
        const savedId = this.savedIds[key];
        let created;
        if (savedId) {
          try {
            created = await sendAcpRpc(entry, "session/load", { sessionId: savedId, cwd, mcpServers });
            entry.acpSessionId = savedId;
          } catch {
            created = void 0;
          }
        }
        if (!entry.acpSessionId) {
          created = await sendAcpRpc(entry, "session/new", { cwd, mcpServers });
          const sid = typeof created?.sessionId === "string" ? created.sessionId : "";
          if (!sid) throw new Error("ACP session/new returned no sessionId");
          entry.acpSessionId = sid;
          this.savedIds[key] = sid;
          writeSessionMap(this.storePath, this.savedIds);
        }
        if (entry.closed || this.sessions.get(key) !== entry) throw new Error("ACP session stopped during handshake");
        const modelsInfo = created?.models;
        entry.currentModel = modelsInfo?.currentModelId ?? null;
        if (Array.isArray(modelsInfo?.availableModels) && modelsInfo.availableModels.length > 0) {
          updateCachedModels(this.homeDir, profile.id, profile.binary, modelsInfo.availableModels, entry.imageSupported);
        }
        return entry;
      } catch (err) {
        if (this.sessions.get(key) === entry) this.sessions.delete(key);
        killAcpEntry(entry, err instanceof Error ? err.message : String(err));
        throw err;
      }
    })();
    this.inflightInit.set(key, initTask);
    try {
      return await initTask;
    } finally {
      this.inflightInit.delete(key);
    }
  }
  async syncSessionModel(entry, model) {
    if (!model || model === "default" || !entry.acpSessionId || entry.currentModel === model) return null;
    try {
      await sendAcpRpc(entry, "session/set_model", { sessionId: entry.acpSessionId, modelId: model });
      entry.currentModel = model;
      return null;
    } catch (err) {
      return `
\u26A0 \u5207\u6362\u6A21\u578B\u81F3 ${model} \u5931\u8D25\uFF08\u4FDD\u7559\u5F53\u524D\u6A21\u578B ${entry.currentModel ?? "\u9ED8\u8BA4"}\uFF09\uFF1A${err instanceof Error ? err.message : String(err)}
`;
    }
  }
  async *sendTurn(key, profile, model, promptBlocks, signal, role = "coordinator", cwdOverride) {
    const entry = await this.ensureSession(key, profile, role, cwdOverride);
    let release;
    const prev = entry.busy;
    entry.busy = new Promise((res) => {
      release = res;
    });
    await prev;
    const queue = [];
    let wake = null;
    const push = (chunk) => {
      queue.push(chunk);
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    };
    let blockIdx = -1;
    let active = null;
    let emittedText = "";
    let lastUsageUsed = 0;
    const toolSeen = /* @__PURE__ */ new Map();
    const closeActive = () => {
      if (!active) return;
      const done = active;
      active = null;
      push({ type: "block-end", index: done.index, block: { type: done.type, text: done.text } });
    };
    const emitDelta = (kind, text3) => {
      if (!text3) return;
      if (active && active.type !== kind) closeActive();
      if (!active) {
        blockIdx += 1;
        active = { index: blockIdx, type: kind, text: "" };
        push({ type: "block-start", index: blockIdx, blockType: kind });
      }
      active.text += text3;
      if (kind === "text") emittedText += text3;
      push({ type: kind === "text" ? "text-delta" : "reasoning-delta", index: active.index, text: text3 });
    };
    let live = entry;
    const onAbort = () => {
      if (live.acpSessionId && !live.closed) {
        writeAcpJson(live, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: live.acpSessionId } });
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal?.aborted) {
        push({ type: "finish", reason: { kind: "aborted" } });
        yield queue.shift();
        return;
      }
      live = await this.ensureSession(key, profile, role, cwdOverride);
      if (signal?.aborted) {
        onAbort();
        push({ type: "finish", reason: { kind: "aborted" } });
        yield queue.shift();
        return;
      }
      live.lastUsedAt = Date.now();
      live.activeSignal = signal;
      const modelWarn = await this.syncSessionModel(live, model);
      if (modelWarn) emitDelta("reasoning", modelWarn);
      live.onUpdate = (upd) => {
        const kind = String(upd.sessionUpdate ?? "");
        if (kind === "agent_thought_chunk") {
          emitDelta("reasoning", String(upd.content?.text ?? ""));
        } else if (kind === "tool_call") {
          const id = String(upd.toolCallId ?? "");
          if (id) toolSeen.set(id, String(upd.status ?? "in_progress"));
          emitDelta("reasoning", formatAcpToolCall(upd));
        } else if (kind === "tool_call_update") {
          const id = String(upd.toolCallId ?? "");
          const status = String(upd.status ?? "");
          if (id && toolSeen.get(id) === status) return;
          if (id) toolSeen.set(id, status);
          emitDelta("reasoning", formatAcpToolUpdate(upd));
        } else if (kind === "agent_message_chunk") {
          emitDelta("text", String(upd.content?.text ?? ""));
        } else if (kind === "usage_update") {
          const used = Number(upd.used ?? 0);
          if (Number.isFinite(used) && used > 0) lastUsageUsed = used;
        }
      };
      const filteredPrompt = live.imageSupported ? promptBlocks : promptBlocks.map((b) => b.type === "image" ? { type: "text", text: "[\u5F53\u524D ACP \u5F15\u64CE\u672A\u58F0\u660E\u56FE\u7247\u6A21\u6001\uFF0C\u5DF2\u8DF3\u8FC7\u9644\u4EF6]" } : b);
      let promptErr = null;
      let promptResult;
      const rpcPromise = sendAcpRpc(live, "session/prompt", { sessionId: live.acpSessionId, prompt: filteredPrompt }).then((res) => {
        promptResult = res;
      }).catch((err) => {
        promptErr = err instanceof Error ? err : new Error(String(err));
      }).finally(() => {
        live.onUpdate = null;
        live.activeSignal = void 0;
        if (promptErr && !emittedText) emitDelta("text", `[\u5916\u90E8 ACP \u8DEF\u7531 ${profile.name} \u8C03\u7528\u5F02\u5E38] ${promptErr.message}`);
        closeActive();
        const usage = normalizeAcpUsage(promptResult?.usage, lastUsageUsed);
        if (usage) push({ type: "usage", usage });
        push({ type: "finish", reason: { kind: signal?.aborted ? "aborted" : "stop" } });
        push(null);
      });
      while (true) {
        if (queue.length === 0) await new Promise((res) => {
          wake = res;
        });
        const item = queue.shift();
        if (item === null || item === void 0) break;
        yield item;
      }
      await rpcPromise;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release();
    }
  }
  reapIdle() {
    const now = Date.now();
    for (const [key, entry] of this.sessions.entries()) {
      if (entry.onUpdate !== null) continue;
      if (now - entry.lastUsedAt > IDLE_TTL_MS) {
        killAcpEntry(entry);
        this.sessions.delete(key);
      }
    }
  }
  dispose() {
    clearInterval(this.reaper);
    for (const entry of this.sessions.values()) killAcpEntry(entry);
    this.sessions.clear();
  }
};

// parts/external-router/index.ts
var HUB_KEY = Symbol.for("dsh-workbench-v2.external-router-hub");
async function* yieldSingleText(text3) {
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text: text3 };
  yield { type: "block-end", index: 0, block: { type: "text", text: text3 } };
  yield { type: "finish", reason: { kind: "stop" } };
}
async function resolveImageBlocks(images, attachments, signal) {
  const out = [];
  for (const img of images) {
    if (typeof img.data === "string" && img.data) {
      out.push({ type: "image", data: img.data, mimeType: img.mimeType || img.mediaType || "image/png" });
      continue;
    }
    const ref = img.attachment;
    if (!ref || !attachments) continue;
    const mimeType = String(ref.mediaType || img.mimeType || img.mediaType || "image/png");
    try {
      if (typeof attachments.readImage === "function") {
        const res = await attachments.readImage(ref, signal);
        const bytes = res instanceof Uint8Array ? res : res?.data;
        if (bytes && bytes.byteLength > 0) {
          out.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: res?.mediaType || mimeType });
          continue;
        }
      }
    } catch {
    }
    try {
      const hostPath = typeof attachments.imageHostPath === "function" ? attachments.imageHostPath(ref) : void 0;
      if (hostPath && existsSync38(hostPath)) {
        out.push({ type: "image", data: readFileSync26(hostPath).toString("base64"), mimeType });
      }
    } catch {
    }
  }
  return out;
}
function buildDshAdapter(profile, acpPool, homeDir, getWorkspaceDir, getAttachments, isCoordinatorBound, getCoordinatorPrompt) {
  const getModalities = () => getCachedImageSupport(profile, homeDir) === false ? ["text"] : ["text", "image"];
  const resolveEntry = async (modelId) => {
    const catalog = await discoverProfileModels(profile, homeDir);
    const found = catalog.find((m) => m.id === modelId);
    return found ?? { id: modelId, name: modelId, description: profile.name };
  };
  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: profile.name };
    },
    providerRetryPolicy() {
      return void 0;
    },
    imageRequestPricing() {
      return void 0;
    },
    imageRequestTarget(_p, _m, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes };
    },
    async listModels(provider) {
      const catalog = await discoverProfileModels(profile, homeDir);
      const modalities = getModalities();
      return catalog.map((m) => ({
        provider,
        id: m.id,
        name: m.name,
        ...m.description ? { description: m.description } : {},
        inputModalities: [...modalities],
        ...profile.badgeText ? { badge: { text: profile.badgeText, tone: "success" } } : {}
      }));
    },
    async resolveModel(provider, model) {
      const entry = await resolveEntry(model);
      const defaultCtx = /gemini/i.test(model) ? 1048576 : 2e5;
      return {
        provider,
        id: model,
        name: entry.name || model,
        ...entry.description ? { description: entry.description } : {},
        inputModalities: getModalities(),
        context: { contextWindow: entry.contextWindow ?? defaultCtx },
        defaultMaxTokens: entry.maxTokens ?? 16384
      };
    },
    async prepareCall(provider, model, signal) {
      const resolved = await adapter.resolveModel(provider, model, signal);
      return { model: resolved, stream: (options) => adapter.stream(options) };
    },
    async *stream(options) {
      const messages = Array.isArray(options.messages) ? options.messages : [];
      if (options.purpose) {
        yield* yieldSingleText(makeDeterministicTitle(messages));
        return;
      }
      const turn = extractLatestUserTurn(messages);
      if (!turn.text && turn.images.length === 0) {
        yield* yieldSingleText("\uFF08\u672A\u6536\u5230\u7528\u6237\u8F93\u5165\u5185\u5BB9\uFF09");
        return;
      }
      const convKey = extractConversationKey(messages);
      const sessionKey = `${profile.id}:${convKey}`;
      const systemText = typeof options.system === "string" ? String(options.system) : "";
      const turnCtx = detectStreamTurnContext(messages, systemText, getWorkspaceDir());
      const wsDir = turnCtx.workspaceDir;
      const boundCoord = turnCtx.allowCoordinatorPrompt && isCoordinatorBound(wsDir);
      const turnRole = turnCtx.turnRole !== "auto" ? turnCtx.turnRole : boundCoord ? "coordinator" : "chat";
      const isWarm = acpPool.hasWarmSession(sessionKey);
      const bridgeCtx = !isWarm && boundCoord && getCoordinatorPrompt ? await Promise.resolve(getCoordinatorPrompt(wsDir)).catch(() => "") : "";
      const promptText = isWarm || !boundCoord ? turn.text || "\u8BF7\u5206\u6790\u8FD9\u5F20\u56FE\u7247\u3002" : buildFirstTurnPrompt(wsDir, messages, turn.text || "\u8BF7\u5206\u6790\u8FD9\u5F20\u56FE\u7247\u3002", bridgeCtx);
      const imageBlocks = turn.images.length > 0 ? await resolveImageBlocks(turn.images, getAttachments(), options.signal) : [];
      const blocks = [{ type: "text", text: promptText }, ...imageBlocks];
      const cwdOverride = turnCtx.isCompanionBrain || turnCtx.turnRole === "worker.errand" ? wsDir : void 0;
      yield* acpPool.sendTurn(sessionKey, profile, options.model, blocks, options.signal, turnRole, cwdOverride);
    }
  };
  return adapter;
}
function buildRuntimeDriver(profile, acpPool) {
  const handles = /* @__PURE__ */ new Map();
  return {
    id: `cli.${profile.id}`,
    name: profile.name,
    isAvailable: () => existsSync38(profile.binary),
    async spawn(opts) {
      const sessionId = `ext-${profile.id}-${Date.now()}`;
      const model = opts.model?.model || profile.models?.[0]?.id || "default";
      const role = opts.roleId || "worker";
      handles.set(sessionId, { model, role, cwd: opts.cwd });
      return { sessionId, driverId: `cli.${profile.id}`, roleId: opts.roleId };
    },
    async send(sessionId, content) {
      const info = handles.get(sessionId) ?? { model: profile.models?.[0]?.id || "default", role: "worker" };
      let reply = "";
      const stream = acpPool.sendTurn(
        `${profile.id}:${sessionId}`,
        profile,
        info.model,
        [{ type: "text", text: content }],
        void 0,
        info.role,
        info.cwd
      );
      for await (const chunk of stream) {
        if (chunk.type === "text-delta" && chunk.text) reply += chunk.text;
      }
      return { accepted: true, reply };
    },
    async stop(sessionId) {
      handles.delete(sessionId);
      await acpPool.stopSession(`${profile.id}:${sessionId}`);
    }
  };
}
function getExternalRouterHub(chassis) {
  return chassis[HUB_KEY];
}
var externalRouterPart = {
  id: "external-router",
  name: "\u5916\u90E8 ACP \u8DEF\u7531\u63D2\u69FD",
  summary: "\u514D\u6D77\u5916 API Key \u7684\u901A\u7528 ACP (USB-C) \u5916\u90E8\u8DEF\u7531\u63D2\u69FD\uFF1A\u652F\u6301\u672C\u673A Antigravity (agy acp) \u53CA\u4EFB\u610F\u652F\u6301 ACP \u7684\u8BA2\u9605/\u5F00\u6E90 CLI\uFF0C\u81EA\u5E26\u591A\u6A21\u6001\u8D34\u56FE\u3001\u767D\u76D2\u601D\u7EF4\u94FE/\u5DE5\u5177\u6D41\u3001\u5BA1\u6279\u900F\u4F20\u4E0E\u96F6\u6C61\u67D3\u6309\u4F1A\u8BDD\u6CE8\u5165\u5DE5\u4F5C\u53F0 MCP\u3002",
  requires: [],
  provides: ["llm:external-acp", "runtime:external.cli"],
  standalone: true,
  mount(chassis, env) {
    const cfg = env.config ?? {};
    initModelCache(env.homeDir);
    const autoDiscover = cfg.autoDiscoverCli !== false;
    const profiles = autoDiscover ? discoverLocalCliProfiles(cfg.externalRouters) : discoverLocalCliProfiles(cfg.externalRouters).filter(
      (p) => Array.isArray(cfg.externalRouters) && cfg.externalRouters.some((u) => u?.id === p.id)
    );
    const getApiBase = typeof cfg.getApiBase === "function" ? cfg.getApiBase : () => process.env.DSH_WORKBENCH_API ?? null;
    const getWorkspaceDir = typeof cfg.getWorkspaceDir === "function" ? cfg.getWorkspaceDir : () => env.workspaceDir;
    const getAttachments = typeof cfg.getAttachments === "function" ? cfg.getAttachments : () => null;
    const isCoordinatorBound = typeof cfg.isCoordinatorBound === "function" ? cfg.isCoordinatorBound : () => cfg.enforceCoordinatorRole === true;
    const getCoordinatorPrompt = typeof cfg.getCoordinatorPrompt === "function" ? cfg.getCoordinatorPrompt : void 0;
    const requestApproval = typeof cfg.requestApproval === "function" ? cfg.requestApproval : null;
    const pkgRoot = typeof cfg.pkgRoot === "string" ? cfg.pkgRoot : "";
    const bridgeScript = pkgRoot ? join39(pkgRoot, "scripts", "mcp-bridge.mjs") : "";
    const acpPool = new AcpSessionPool(getWorkspaceDir, getApiBase, bridgeScript, requestApproval, env.homeDir, chassis.signal);
    const entries = [];
    for (const profile of profiles) {
      const adapter = buildDshAdapter(profile, acpPool, env.homeDir, getWorkspaceDir, getAttachments, isCoordinatorBound, getCoordinatorPrompt);
      entries.push({ provider: profile.id, name: profile.name, adapter });
      chassis.registerRuntime?.(buildRuntimeDriver(profile, acpPool));
    }
    const hub = {
      profiles,
      getLlmAdapters: () => [...entries],
      refreshModels: async (profileId) => {
        const targets = profileId ? profiles.filter((p) => p.id === profileId) : profiles;
        const counts = {};
        for (const p of targets) {
          const list2 = await refreshProfileModels(env.homeDir, p);
          counts[p.id] = list2.filter((m) => m.id !== "default").length;
        }
        return counts;
      },
      dispose: () => {
        acpPool.dispose();
      }
    };
    chassis[HUB_KEY] = hub;
  }
};

// parts/client-bridge/targets.ts
import { copyFileSync as copyFileSync2, existsSync as existsSync41, mkdirSync as mkdirSync19, rmdirSync as rmdirSync2, rmSync as rmSync8, writeFileSync as writeFileSync17 } from "node:fs";
import { join as join42, resolve as resolve16 } from "node:path";

// parts/client-bridge/paths.ts
import { existsSync as existsSync39 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname14, isAbsolute as isAbsolute8, join as join40, resolve as resolve15, sep as sep2 } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var MAX_ANCESTOR_WALK = 5;
var homeOf = (opts) => (opts.userHomeDir ?? homedir3()).trim() || homedir3();
function resolvePkgRoot(opts) {
  const explicit = (opts.pkgRoot ?? "").trim();
  if (explicit) return resolve15(explicit);
  const configured = opts.config?.pkgRoot;
  if (typeof configured === "string" && configured.trim()) return resolve15(configured.trim());
  let dir = dirname14(fileURLToPath2(import.meta.url));
  for (let level = 0; level <= MAX_ANCESTOR_WALK; level += 1) {
    if (existsSync39(join40(dir, "scripts", "wb.mjs"))) return dir;
    const parent = dirname14(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve15(opts.workspaceDir);
}
function resolveCustomDir(opts) {
  const raw2 = (opts.customDir ?? "").trim();
  if (!raw2) throw new Error('targetId="custom" \u65F6\u5FC5\u987B\u63D0\u4F9B customDir\uFF08\u7EDD\u5BF9\u8DEF\u5F84\u6216\u76F8\u5BF9\u5F53\u524D\u5DE5\u4F5C\u533A\u7684\u8DEF\u5F84\uFF09\u3002');
  return isAbsolute8(raw2) ? resolve15(raw2) : resolve15(opts.workspaceDir, raw2);
}
function assertSafeSkillDir(skillDir, opts) {
  const target = resolve15(skillDir);
  if (target.split(sep2).filter(Boolean).length < 2) throw new Error(`\u62D2\u7EDD\u64CD\u4F5C\u8FC7\u6D45\u7684\u6280\u80FD\u76EE\u5F55\uFF1A${target}`);
  if (target === resolve15(homeOf(opts)) || target === resolve15(opts.workspaceDir)) {
    throw new Error(`\u62D2\u7EDD\u628A\u7528\u6237\u4E3B\u76EE\u5F55\u6216\u5DE5\u4F5C\u533A\u5F53\u4F5C\u6280\u80FD\u76EE\u5F55\uFF1A${target}`);
  }
}

// parts/client-bridge/skill.ts
import { createHash as createHash3 } from "node:crypto";
import { existsSync as existsSync40, readdirSync as readdirSync12, readFileSync as readFileSync27, statSync as statSync14 } from "node:fs";
import { join as join41 } from "node:path";
var MANAGED_VERSION = 1;
var MANAGED_PREFIX = "dsh-workbench-v2:managed";
var MARKER_SOURCE = `<!--\\s*${MANAGED_PREFIX}\\s+v=(\\d+)\\s+sha256=([0-9a-f]{64})\\s*-->`;
var MARKER_RE = new RegExp(MARKER_SOURCE);
var MARKER_LINE_INDEX = 4;
var SKILL_HEAD = [
  "---",
  "name: dsh-workbench",
  "description: \u7528 dsh-workbench \u63A5\u7BA1\u5F53\u524D\u9879\u76EE\uFF0C\u63A5\u5165 DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 (dsh-exoskeleton)\uFF1A\u7ED1\u5B9A\u5DE5\u4F5C\u533A\u3001\u5BF9\u9F50\u6C99\u76D8\u4E0E\u6D3B\u84DD\u56FE\u3001\u6D3E\u5355\uFF0C\u5E76\u540E\u53F0\u76D1\u542C\u4EBA\u7C7B\u53CD\u9988\u4E0E QA \u9A8C\u6536\u3002",
  "---"
];
var SKILL_BODY = [
  "",
  "# \u95E8\u94C3 \xB7 \u56DB\u6B65\u63A5\u7BA1\u672C\u9879\u76EE",
  "\u7528\u6237\u5728\u5916\u90E8\u5BA2\u6237\u7AEF\u63D0\u5230\u5DE5\u4F5C\u53F0 / \u5DE5\u7A0B\u7F16\u6392 / \u591A\u4EE3\u7406\u62C6\u5355\u65F6\uFF0C\u6309\u987A\u5E8F\u8D70\u5B8C\uFF08\u547D\u4EE4\u5747\u5728\u672C\u6280\u80FD\u76EE\u5F55\u4E0B\u6267\u884C\uFF09\uFF1A",
  "1. \u7ED1\u5B9A\uFF1A`node scripts/wb.mjs bind --workspace <\u5F53\u524D\u5DE5\u7A0B\u7EDD\u5BF9\u8DEF\u5F84>`\uFF0C\u4EE5 external \u4E3B\u63A7\u8EAB\u4EFD\u63A5\u4F4F\u5F53\u524D\u5DE5\u7A0B",
  "2. \u5BF9\u9F50\uFF1A`node scripts/wb.mjs status` \u8BFB\u56DE\u6C99\u76D8\u4E0E\u6D3B\u84DD\u56FE\uFF1B\u9700\u8981\u843D\u5B9A\u7EC8\u6001\u65F6\u518D `node scripts/wb.mjs plan commit --id <\u7AE0\u8282id> --title <\u6807\u9898>`",
  "3. \u6D3E\u5355\uFF1A\u5C0F\u6539 `node scripts/wb.mjs quick <\u6807\u9898> <\u76EE\u6807>`\uFF1B\u5927\u5DE5\u7A0B `node scripts/wb.mjs dispatch <\u7AE0\u8282id> --hold` \u540E `release` \u5F00\u95F8",
  "4. \u63A5\u4F4F\uFF1A`node scripts/wb.mjs watch --workspace <dir>` \u540E\u53F0\u6302\u8D77\uFF0C\u4EC5\u5728\u91CC\u7A0B\u7891\u5B8C\u6210 / \u5F02\u5E38 / \u4EBA\u7C7B\u62CD\u677F\u65F6\u5524\u9192",
  "\u4E25\u7981\uFF1A\u4E0D\u8981\u6539\u5BA2\u6237\u7AEF\u5B89\u88C5\u76EE\u5F55\u3001\u4E8C\u8FDB\u5236\u3001\u767B\u5F55\u6001\u6216\u5168\u5C40\u89C4\u5219\u6587\u4EF6\uFF1B\u53EA\u901A\u8FC7 wb.mjs \u4E0E\u672C\u5DE5\u4F5C\u53F0\u5BF9\u8BDD\u3002",
  "\u5176\u4F59\u7EC6\u8282 `node scripts/wb.mjs status` \u81EA\u53D6\uFF1B\u6D3B\u8BF4\u660E\u4E66\u89C1\u5DE5\u4F5C\u53F0\u300C\u{1F4D6} \u6D3B\u8BF4\u660E\u4E66\u300D\u9762\u677F\uFF08GET /api/workbench-v2/manual\uFF09\u3002",
  "\u4E0E\u672C\u5DE5\u7A0B\u65E0\u5173\u7684\u65E5\u5E38\u8BDD\u9898\u8BF7\u5FFD\u7565\u672C\u6280\u80FD\uFF08\u4F11\u7720\u6001 0 \u4E0A\u4E0B\u6587\u5360\u7528\uFF09\u3002"
];
var normalise = (text3) => text3.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
var sha256 = (text3) => createHash3("sha256").update(text3, "utf8").digest("hex");
function skillBody() {
  return [...SKILL_HEAD, ...SKILL_BODY].join("\n") + "\n";
}
function renderSkillMarkdown() {
  const lines = [...SKILL_HEAD, ...SKILL_BODY];
  lines.splice(MARKER_LINE_INDEX, 0, `<!-- ${MANAGED_PREFIX} v=${MANAGED_VERSION} sha256=${sha256(skillBody())} -->`);
  return lines.join("\n") + "\n";
}
function skillLineCount() {
  return renderSkillMarkdown().split("\n").length - 1;
}
var skillFilePath = (skillDir) => join41(skillDir, "SKILL.md");
var scriptFilePath = (skillDir) => join41(skillDir, "scripts", "wb.mjs");
function readMarker(raw2) {
  const lines = normalise(raw2).split("\n");
  const index = lines.findIndex((line) => MARKER_RE.test(line));
  if (index < 0) return null;
  const match = lines[index].match(MARKER_RE);
  return {
    version: Number(match[1]),
    hash: match[2],
    body: [...lines.slice(0, index), ...lines.slice(index + 1)].join("\n")
  };
}
function listExtras(skillDir) {
  const out = [];
  const walk2 = (dir, prefix, depth) => {
    if (depth > 3) return;
    let names;
    try {
      names = readdirSync12(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (rel === "SKILL.md" || rel === "scripts/wb.mjs" || rel === "scripts/doctor.mjs") continue;
      const full = join41(dir, name);
      let isDir = false;
      try {
        isDir = statSync14(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (rel !== "scripts") out.push(`${rel}/`);
        walk2(full, rel, depth + 1);
      } else {
        out.push(rel);
      }
    }
  };
  walk2(skillDir, "", 0);
  return out.sort();
}
function inspectSkillDir(skillDir) {
  const files = { skill: existsSync40(skillFilePath(skillDir)), script: existsSync40(scriptFilePath(skillDir)) };
  if (!files.skill) {
    return {
      status: "unlinked",
      managed: false,
      files,
      extras: existsSync40(skillDir) ? listExtras(skillDir) : [],
      reason: "\u5C1A\u672A\u63A5\u5165\uFF08\u6280\u80FD\u76EE\u5F55\u4E2D\u6CA1\u6709 SKILL.md\uFF09"
    };
  }
  let raw2 = "";
  try {
    raw2 = readFileSync27(skillFilePath(skillDir), "utf8");
  } catch {
    return { status: "modified", managed: false, files, extras: [], reason: "SKILL.md \u5B58\u5728\u4F46\u65E0\u6CD5\u8BFB\u53D6" };
  }
  const marker = readMarker(raw2);
  if (!marker) {
    return {
      status: "modified",
      managed: false,
      files,
      extras: listExtras(skillDir),
      reason: "\u7F3A\u5C11\u6258\u7BA1\u6307\u7EB9\u6807\u8BB0\uFF1A\u8FD9\u53EF\u80FD\u662F\u4F60\u4EB2\u624B\u5199\u7684\u6280\u80FD\uFF0C\u7EDD\u4E0D\u8986\u76D6"
    };
  }
  if (sha256(marker.body) !== marker.hash) {
    return {
      status: "modified",
      managed: true,
      version: marker.version,
      files,
      extras: listExtras(skillDir),
      reason: "\u6258\u7BA1\u54C8\u5E0C\u4E0D\u5339\u914D\uFF1ASKILL.md \u88AB\u624B\u5DE5\u4FEE\u6539\u8FC7\uFF0C\u7EDD\u4E0D\u8986\u76D6"
    };
  }
  const extras = listExtras(skillDir);
  return {
    status: "linked",
    managed: true,
    version: marker.version,
    files,
    extras,
    reason: extras.length > 0 ? `\u5DF2\u63A5\u5165\uFF0C\u4F46\u76EE\u5F55\u5185\u8FD8\u6709 ${extras.length} \u4E2A\u975E\u6258\u7BA1\u6761\u76EE` : "\u5DF2\u63A5\u5165\uFF08\u6258\u7BA1\u6307\u7EB9\u6821\u9A8C\u901A\u8FC7\uFF09"
  };
}

// parts/client-bridge/targets.ts
var BRIDGE_WAKE_PROMPT = "\u7528 dsh-workbench \u63A5\u7BA1\u5F53\u524D\u9879\u76EE\u5E76\u5F00\u542F\u540E\u53F0\u76D1\u542C";
var BRIDGE_TARGETS = [
  {
    id: "antigravity",
    name: "Antigravity",
    actor: "external:antigravity",
    detect: [".gemini/antigravity", ".gemini/config"],
    homeSkillDir: ".gemini/config/skills/dsh-workbench"
  },
  {
    id: "claude-code",
    name: "Claude Code",
    actor: "external:claude-code",
    detect: [".claude"],
    homeSkillDir: ".claude/skills/dsh-workbench"
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    actor: "external:codex",
    detect: [".codex"],
    homeSkillDir: ".codex/skills/dsh-workbench"
  },
  {
    id: "opencode",
    name: "OpenCode",
    actor: "external:opencode",
    detect: [".config/opencode"],
    homeSkillDir: ".config/opencode/skills/dsh-workbench"
  },
  {
    id: "workspace-agents",
    name: "\u5F53\u524D\u5DE5\u7A0B\u901A\u7528 (.agents/skills)",
    actor: "external:client",
    detect: [],
    workspaceSkillDir: ".agents/skills/dsh-workbench",
    alwaysDetected: true
  }
];
var CUSTOM_TARGET = {
  id: "custom",
  name: "\u81EA\u5B9A\u4E49\u6280\u80FD\u76EE\u5F55",
  actor: "external:client",
  detect: [],
  custom: true
};
function skillDirOf(spec, opts) {
  if (spec.custom) return resolveCustomDir(opts);
  if (spec.workspaceSkillDir) return resolve16(join42(opts.workspaceDir, spec.workspaceSkillDir));
  if (spec.homeSkillDir) return resolve16(join42(homeOf(opts), spec.homeSkillDir));
  return resolve16(opts.workspaceDir);
}
function isDetected(spec, opts) {
  if (spec.alwaysDetected || spec.custom) return true;
  const home = homeOf(opts);
  return spec.detect.some((rel) => existsSync41(join42(home, ...rel.split("/"))));
}
function listTargetSpecs(opts) {
  const specs = [...BRIDGE_TARGETS];
  if ((opts.customDir ?? "").trim()) specs.push(CUSTOM_TARGET);
  return specs;
}
function resolveTargetSpec(targetId, opts) {
  const id = targetId.trim();
  if (id === CUSTOM_TARGET.id) return CUSTOM_TARGET;
  const found = BRIDGE_TARGETS.find((spec) => spec.id === id);
  if (found) return found;
  const known = BRIDGE_TARGETS.map((spec) => spec.id).concat("custom").join(" | ");
  throw new Error(`\u672A\u77E5\u7684\u5916\u90E8\u5BA2\u6237\u7AEF\u76EE\u6807 targetId="${id}"\uFF1B\u53EF\u9009\uFF1A${known}`);
}
function inspectOne(spec, opts) {
  const skillDir = skillDirOf(spec, opts);
  return {
    id: spec.id,
    name: spec.name,
    actor: spec.actor,
    detected: isDetected(spec, opts),
    skillDir,
    ...inspectSkillDir(skillDir)
  };
}
function inspectTargets(opts) {
  return listTargetSpecs(opts).map((spec) => inspectOne(spec, opts));
}
function inspectTarget(targetId, opts) {
  return inspectOne(resolveTargetSpec(targetId, opts), opts);
}
function linkTarget(opts) {
  const spec = resolveTargetSpec(opts.targetId, opts);
  const before = inspectOne(spec, opts);
  assertSafeSkillDir(before.skillDir, opts);
  if (before.status === "modified" && opts.force !== true) {
    return {
      ok: false,
      action: "link",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `\u300C${before.name}\u300D\u6280\u80FD\u76EE\u5F55\u91CC\u6709\u975E\u6258\u7BA1\u5185\u5BB9\uFF08${before.reason}\uFF09\uFF1B\u4E3A\u907F\u514D\u8986\u76D6\u4F60\u7684\u5FC3\u8840\u5DF2\u505C\u624B\u3002\u786E\u8BA4\u53EF\u8986\u76D6\u540E\u52A0 force=true \u91CD\u8BD5\u3002\u76EE\u5F55\uFF1A${before.skillDir}`
    };
  }
  const scriptSource = join42(resolvePkgRoot(opts), "scripts", "wb.mjs");
  if (!existsSync41(scriptSource)) {
    return {
      ok: false,
      action: "link",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `\u672A\u627E\u5230\u53EF\u62F7\u8D1D\u7684\u6865\u63A5\u811A\u672C\uFF1A${scriptSource}\u3002\u8BF7\u786E\u8BA4 pkgRoot \u6307\u5411\u542B scripts/wb.mjs \u7684\u5B89\u88C5\u76EE\u5F55\u3002`
    };
  }
  const targetSkillPath = skillFilePath(before.skillDir);
  const targetScriptPath = scriptFilePath(before.skillDir);
  const doctorSource = join42(resolvePkgRoot(opts), "scripts", "doctor.mjs");
  const targetDoctorPath = join42(before.skillDir, "scripts", "doctor.mjs");
  const written = [targetSkillPath, targetScriptPath];
  try {
    mkdirSync19(join42(before.skillDir, "scripts"), { recursive: true });
    writeFileSync17(targetSkillPath, renderSkillMarkdown(), "utf8");
    copyFileSync2(scriptSource, targetScriptPath);
    if (existsSync41(doctorSource)) {
      copyFileSync2(doctorSource, targetDoctorPath);
      written.push(targetDoctorPath);
    }
  } catch (error) {
    return {
      ok: false,
      action: "link",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `\u5199\u5165\u300C${before.name}\u300D\u6280\u80FD\u76EE\u5F55\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`
    };
  }
  const after = inspectOne(spec, opts);
  const hash = sha256(skillBody());
  return {
    ok: after.status === "linked",
    action: "link",
    status: after.status,
    target: after,
    written,
    removed: [],
    retained: after.extras,
    message: after.status === "linked" ? `\u5DF2\u4E3A\u300C${after.name}\u300D\u53D1\u653E ${skillLineCount()} \u884C\u53D7\u7BA1\u95E8\u94C3\uFF08v${after.version} sha256=${hash.slice(0, 8)}\u2026\uFF09+ wb.mjs \u526F\u672C\uFF1B\u65E5\u5E38\u65E0\u5173\u8BDD\u9898\u65F6 0 \u4E0A\u4E0B\u6587\u5360\u7528\u3002` : `\u5DF2\u5199\u5165\u300C${after.name}\u300D\uFF0C\u4F46\u56DE\u8BFB\u6821\u9A8C\u672A\u901A\u8FC7\uFF1A${after.reason}`
  };
}
function unlinkTarget(opts) {
  const spec = resolveTargetSpec(opts.targetId, opts);
  const before = inspectOne(spec, opts);
  assertSafeSkillDir(before.skillDir, opts);
  if (before.status === "unlinked") {
    return {
      ok: true,
      action: "unlink",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `\u300C${before.name}\u300D\u672C\u6765\u5C31\u6CA1\u6709\u63A5\u5165\uFF0C\u65E0\u9700\u6536\u56DE\u3002`
    };
  }
  if (before.status === "modified" && opts.force !== true) {
    return {
      ok: false,
      action: "unlink",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `\u300C${before.name}\u300D\u68C0\u6D4B\u5230\u975E\u6258\u7BA1\u5185\u5BB9\uFF08${before.reason}\uFF09\uFF1B\u5DF2\u6E29\u67D4\u62E6\u4E0B\uFF0C\u4E0D\u8BEF\u5220\u4F60\u7684\u5FC3\u8840\u3002\u786E\u8BA4\u53EF\u6536\u56DE\u540E\u52A0 force=true \u91CD\u8BD5\u3002\u76EE\u5F55\uFF1A${before.skillDir}`
    };
  }
  const removed = [];
  const doctorCopy = join42(before.skillDir, "scripts", "doctor.mjs");
  for (const file of [skillFilePath(before.skillDir), scriptFilePath(before.skillDir), doctorCopy]) {
    if (!existsSync41(file)) continue;
    try {
      rmSync8(file, { force: true });
      removed.push(file);
    } catch {
    }
  }
  for (const dir of [join42(before.skillDir, "scripts"), before.skillDir]) {
    try {
      rmdirSync2(dir);
    } catch {
    }
  }
  const after = inspectOne(spec, opts);
  const dirGone = !existsSync41(before.skillDir);
  return {
    ok: after.status === "unlinked" && dirGone,
    action: "unlink",
    status: after.status,
    target: after,
    written: [],
    removed,
    retained: after.extras,
    message: dirGone ? `\u5DF2\u6821\u9A8C\u6258\u7BA1\u6307\u7EB9\u5E76\u4ECE\u300C${before.name}\u300D0 \u6B8B\u7559\u6536\u56DE\u89E6\u624B\u3002` : `\u5DF2\u6536\u56DE\u300C${before.name}\u300D\u7684\u53D7\u7BA1\u6587\u4EF6\uFF0C\u4F46\u76EE\u5F55\u4E2D\u4ECD\u6709\u975E\u6258\u7BA1\u6761\u76EE\uFF08${after.extras.join("\u3001") || "\u672A\u77E5"}\uFF09\uFF0C\u4FDD\u7559\u672A\u5220\u3002`
  };
}

// parts/client-bridge/manual.ts
var WAKE_PROMPT = "\u7528 dsh-workbench \u63A5\u7BA1\u5F53\u524D\u9879\u76EE\u5E76\u5F00\u542F\u540E\u53F0\u76D1\u542C";
var clip4 = (text3, max = 80) => {
  const value = text3.replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}\u2026`;
};
var oneLine = (items) => items.length > 0 ? items.join(" | ") : "\uFF08\u65E0\uFF09";
function buildSections(ctx) {
  const linked = ctx.targets.filter((t) => t.status === "linked").map((t) => t.name);
  const detected = ctx.targets.filter((t) => t.detected && t.status !== "linked").map((t) => t.name);
  const toolHint = ctx.tools.slice(0, 6).join("\u3001") || "wb_surface\u3001wb_plan\u3001wb_ticket";
  return [
    {
      id: "quickstart",
      title: "30 \u79D2\u770B\u61C2\u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0\uFF08\u5C0F\u6A21\u578B\u7684\u652F\u6491\u9AA8\u67B6 \xB7 \u5927\u6A21\u578B\u7684\u5916\u6302\u5DE5\u5177\u7BB1\uFF09",
      summary: "\u6838\u5FC3\u54F2\u5B66\u662F\u300C\u5C0F\u6A21\u578B\u7684\u652F\u6491\u9AA8\u67B6\uFF0C\u5927\u6A21\u578B\u7684\u5916\u6302\u5DE5\u5177\u7BB1\uFF0C\u4E0D\u9650\u6B7B\u4EFB\u4F55\u4E1C\u897F\u300D\uFF1A\u53F3\u4E0B\u89D2\u80F6\u56CA\u662F\u603B\u5165\u53E3\uFF0C\u5E73\u65F6\u96F6\u4FB5\u5165\uFF0C\u590D\u6742\u6D3B\u5C55\u5F00\u53F3\u4FA7\u505C\u9760\u575E\u628A\u4E00\u53E5\u8BDD\u4EA4\u7ED9\u56E2\u961F\u63A8\u8FDB\u3002",
      steps: [
        `\u70B9\u53F3\u4E0B\u89D2\u80F6\u56CA \u2192\u300C\u539F\u578B\u6C99\u76D8 / \u84DD\u56FE\u4E0E\u8349\u7A3F\u672C / \u4EFB\u52A1\u770B\u677F / \u5B9E\u65F6\u4E8B\u4EF6\u6D41 / \u624B\u673A\u9065\u63A7\u300D\uFF1B\u5F53\u524D\u5DF2\u6302\u8F7D\u9762\u677F\uFF1A${oneLine(ctx.panels)}`,
        "\u5C0F\u4E8B\u4E00\u53E5\u8BDD\u76F4\u63A5\u7529\u5FEB\u5355\uFF0C\u5927\u5DE5\u7A0B\u5148\u5728\u6C99\u76D8\u548C\u6D3B\u84DD\u56FE\u5BF9\u9F50\u56FE\u666F\u518D\u673A\u68B0\u62C6\u5355\uFF0C\u4E0D\u9760\u804A\u5929\u8BB0\u5F55\u786C\u625B\u8BB0\u5FC6\u3002",
        `\u5E38\u7528\u5DE5\u5177\uFF1A${toolHint}\uFF08\u5171 ${ctx.tools.length} \u4E2A\uFF0C\u901A\u8FC7 \`/state\` \u52A8\u6001\u66B4\u9732\u7ED9\u5185\u90E8\u4E0E\u5916\u90E8 MCP\uFF0C\u968F\u65F6\u53EF\u63D2\u62D4\uFF09\u3002`,
        `\u672C\u673A\u56DE\u73AF\u8C03\u7528\u652F\u6301\u4E00\u884C \`curl\` \u76F4\u63A5\u8BF7\u6C42 \`${ctx.apiBase}/state\` \u6216 \`/tool\`\uFF08\u65E0\u9700\u989D\u5916 \`X-Workbench-*\` \u81EA\u5B9A\u4E49\u8BF7\u6C42\u5934\uFF09\u3002`
      ]
    },
    {
      id: "blueprint-sandbox",
      title: "\u5927\u5DE5\u7A0B\uFF1A\u7EAF\u51C0\u540C\u6E90\u6C99\u76D8\u3001\u534A\u5706\u5149\u6807\u4E0E\u6D3B\u84DD\u56FE\u914D\u5408",
      summary: "\u6574\u4F53\u4EA4\u4E92\u7EC8\u6001\u5F52\u300C\u539F\u578B\u6C99\u76D8\u300D\uFF08\u7EAF\u51C0\u540C\u6E90 /preview\uFF0C\u652F\u6301\u5916\u94FE CDN \u4E0E\u76F4\u8BFB DOM\uFF09\uFF0C\u6A21\u5757\u7EC8\u6001\u4E0E\u786C\u8FB9\u754C\u5F52\u300C\u6D3B\u84DD\u56FE\u300D\uFF0C\u65BD\u5DE5\u5207\u7247\u5F52\u4EFB\u52A1\u770B\u677F\u3002",
      steps: [
        "\u5728\u6C99\u76D8\u91CC\u628A\u7EC8\u6001\u505A\u6210\u53EF\u4EA4\u4E92\u539F\u578B\uFF08`/preview` \u4E3A\u771F\u540C\u6E90\u6C99\u76D8\uFF1A\u4EC5\u62E6 `.env`/`.git`/`.workbench` \u7B49\u654F\u611F\u8DEF\u5F84\u8FD4\u56DE `403`\uFF0C\u4E0D\u6CE8 `CSP: sandbox` \u4E0E\u63A2\u9488\u811A\u672C\uFF0C\u539F\u751F\u652F\u6301\u5916\u94FE CDN\u3001ES Modules\u3001`localStorage`\u3001`.mp4` `206` Range \u6D41\u5F0F\u62D6\u52A8\u4E0E iframe \u5185\u865A\u62DF\u5149\u6807\u843D\u70B9\uFF09\uFF0C\u4EBA\u7C7B\u76F4\u63A5\u70B9\u7740\u62CD\u677F\u3002",
        "\u62CD\u677F\u540E `wb_plan action=commit` \u843D\u6210\u4E09\u9762\u84DD\u56FE\u8282\u70B9\uFF08form / scenario / capability\uFF09\uFF0C\u5B83\u5C31\u662F\u9632\u5931\u5FC6\u7684\u8BBE\u8BA1\u771F\u503C\u3002",
        "`wb_ticket action=dispatch nodeId=<\u7AE0\u8282>` \u628A\u7AE0\u8282\u62C6\u6210\u65BD\u5DE5\u5207\u7247\uFF08\u9ED8\u8BA4\u5E76\u53D1\u4E0A\u9650 `maxConcurrentWorkers: 4`\uFF09\uFF1B\u5927\u5DE5\u7A0B\u53EF `dispatch --hold` \u6512\u9F50\u540E `wb_ticket action=release` \u7EDF\u4E00\u5F00\u95F8\uFF1B\u591A\u5149\u6807\u805A\u96C6\u65F6\u6309\u534A\u5706\u6247\u5F62\u9632\u53E0\u5C55\u5F00\u5E76\u53E0\u52A0 `Micro-drift` \u5FAE\u6F02\u79FB\u4E0E\u53CC\u5411\u80FD\u91CF\u5149\u675F\u8109\u51B2\u3002",
        "\u65BD\u5DE5\u4E2D\u968F\u65F6\u53CC\u5411\u5BF9\u8BDD\uFF1A\u70B9\u7F16\u961F\u661F\u56FE\u8282\u70B9\u3001\u865A\u62DF\u5149\u6807\u6216\u5DE5\u5355\u5373\u53EF\u5F00 `\u{1F4AC} \u53CC\u5411\u5BF9\u8BDD` \u6C14\u6CE1\u7A97\uFF08`POST/GET /api/workbench-v2/dialogue`\uFF09\uFF0C\u6216\u8C03 `wb_ticket action=intervene` \u539F\u5730 steer \u7EA0\u504F\u3002",
        "\u900F\u660E\u52A8\u4F5C\u8868\u76D8\u4E0E\u65E0\u9650\u5236\u6162\u6A21\u578B\u56DE\u5408\uFF1A`GET /state` \u7684 `sessionActivity` \u4E0E `session.activity` SSE \u5B9E\u65F6\u5C55\u793A `activeTool \xB7 elapsed` \u4E0E `\u23F8\uFE0F \u5DF2\u505C\u8F6E\u6B21\xB7\u672A\u4EA4\u5355`\uFF1B`turnTimeoutMs` \u4E0E `spawnTimeoutMs` \u89E3\u8026\u4E14\u652F\u6301 ACP `driver.stop()` \u4E2D\u6B62\uFF1B\u6267\u884C\u5361\u4F4F\u65F6\u53EF\u70B9 `\u{1F504} \u91CD\u62C9\u5DE5\u4F4D`\uFF08`POST /sessions/recycle`\uFF09\u4FDD\u7559 worktree \u672A\u63D0\u4EA4\u4EE3\u7801\u6362\u65B0\u4F1A\u8BDD\u7EED\u8DD1\u3002"
      ]
    },
    {
      id: "quick-ticket",
      title: "\u65E5\u5E38\u4E00\u53E5\u8BDD\u5FEB\u5355\u4E0E\u8DE8\u89D2\u8272\u534F\u540C\uFF08wb_sync\uFF09",
      summary: "80% \u7684\u4FEE\u8865\u4E0D\u9700\u8981\u4EEA\u5F0F\uFF1A\u4E00\u53E5\u8BDD\u5C31\u662F\u4E00\u5F20\u5355\uFF1B\u4EE3\u7406\u95F4\u8FD8\u53EF\u901A\u8FC7 wb_sync \u5B9A\u5411\u5BFB\u5740\u3001\u81EA\u52A8\u5524\u9192\u4E0E\u4E0A\u62A5\u88C1\u51B3\u3002",
      steps: [
        "\u76F4\u63A5\u8BF4\u300C\u628A\u4E3B\u6309\u94AE\u6539\u6210 999px \u80F6\u56CA\u5706\u89D2\u300D\u8FD9\u7C7B\u5355\u70B9\u9700\u6C42\uFF0C\u4E3B\u63A7\u8D70 `wb_ticket action=quick` \u4E00\u6B65\u843D\u5355\u3002",
        `\u4E5F\u53EF\u4EE5\u81EA\u5DF1\u52A8\u624B\uFF1A\`node scripts/wb.mjs quick <\u6807\u9898> <\u76EE\u6807> --workspace ${ctx.workspaceDir}\`\u3002`,
        "\u8DE8\u89D2\u8272\u4E3B\u52A8\u6C9F\u901A\uFF1A`wb_sync` \u652F\u6301 `@coordinator` / `@qa` / `@worker.<role>` / `@T-xxxx` / `@human` / `@all` \u53CA `ticketId`\u3001`urgent`\u3001`needDecision`\u3001`options`\uFF1B\u7A7A\u95F2\u81EA\u52A8\u5524\u9192\u5E76\u6355\u83B7\u56DE\u4F20\u6C14\u6CE1\uFF0C\u5FD9\u788C\u9000\u907F\u81F3 `<sync-pulse>`\uFF08\u5185\u7F6E 4 \u8F6E\u9632\u4E52\u4E53\u7194\u65AD\uFF0C\u88C1\u51B3\u7ED3\u679C\u81EA\u52A8\u63A8\u56DE\u539F\u5DE5\u5355 Worker\uFF09\u3002",
        '\u53CC\u8D26\u672C\u77E5\u8BC6\u5E93\uFF08`wb_vault`\uFF09\uFF1A\u957F\u671F\u8D26\u672C\uFF08`USER.md`/`wiki`/`journal.jsonl` \u6309\u5DE5\u4F5C\u533A\u9694\u79BB\u5E76\u57FA\u4E8E `mtime` \u589E\u91CF\u81EA\u52A8\u91CD\u5EFA FTS5 \u7D22\u5F15\uFF0C\u9996\u8F6E\u62A2\u8DD1\u4E0D\u9501\u6B7B\u7A7A KV \u7F13\u5B58\uFF09+ \u77ED\u671F\u4FBF\u7B7E\uFF08`ttlHours` / `scope:"transient"`\uFF0C\u81EA\u52A8\u8FC7\u671F\u4E0D\u6C61\u67D3\u51BB\u7ED3 `USER.md`\uFF09\u3002',
        "\u4EA4\u5377\u524D\u6267\u884C\u4EE3\u7406\u5FC5\u987B\u8DD1\u901A typecheck \u4E0E\u6D4B\u8BD5\uFF1B`wb_submit` \u4E4B\u540E\u9ED1\u76D2 QA \u5148\u6D4B\u771F\u673A\u53EF\u7528\u6027\uFF0C\u518D\u5BF9\u7167\u84DD\u56FE\u5224\u662F\u5426\u6ED1\u5761\u964D\u7EA7\uFF1B\u5E26 `skipQa: true` \u7684\u4E13\u804C\u89D2\u8272\uFF08\u5982 `worker.errand`\uFF09\u53EF\u76F4\u63A5\u7ED3\u5355\uFF0C\u6559\u8BAD\u6309\u5DE5\u4F5C\u533A\u6C89\u6DC0\u8FDB\u7EAF\u6587\u672C\u77E5\u8BC6\u5E93\u3002"
      ]
    },
    {
      id: "client-bridge",
      title: "\u8DE8\u7AEF\u5916\u63A5\u4E0E\u624B\u673A\u9065\u63A7\u600E\u4E48\u4E00\u952E\u95ED\u73AF",
      summary: `\u5728\u5916\u90E8 AI \u5BA2\u6237\u7AEF\u6216\u624B\u673A\u7AEF\u4E5F\u80FD\u9065\u63A7\u672C\u5DE5\u4F5C\u53F0\uFF1A\u8DE8\u7AEF\u89E6\u624B\u53EA\u5199 15 \u884C\u4F11\u7720\u95E8\u94C3\uFF0C\u624B\u673A\u9065\u63A7\u63D0\u4F9B\u6781\u7B80\u6838\u5FC3\u7F51\u5173\u4E0E\u4F34\u4FA3\u751F\u6001\u3002\u5DF2\u63A5\u5165\uFF1A${oneLine(linked)}\uFF1B\u5DF2\u68C0\u6D4B\u5F85\u63A5\u5165\uFF1A${oneLine(detected)}\u3002`,
      steps: [
        "\u5916\u90E8\u684C\u9762\u5BA2\u6237\u7AEF\uFF1A\u5728\u300C\u8DE8\u7AEF\u5927\u8111\u89E6\u624B\u300D\u70B9\u300C\u4E00\u952E\u63A5\u5165\u300D\uFF0C\u6216\u8C03 `wb_bridge action=link targetId=claude-code`\uFF1B\u5199\u5165\u53D7\u7BA1 SKILL.md + scripts/wb.mjs \u526F\u672C\uFF1B\u4E5F\u53EF\u5728\u300C\u{1F4F1} \u624B\u673A\u9065\u63A7\u300D\u70B9\u300C\u{1F4CB} \u590D\u5236 AI \u63A5\u5165\u5F15\u5BFC\u5361\u300D\u76F4\u63A5\u590D\u5236 `/remote/skill.md` \u4E0E Streamable HTTP MCP \u5165\u53E3\u3002",
        `\u53BB\u5916\u90E8\u5BA2\u6237\u7AEF\u7C98\u8D34\u5524\u9192\u53E3\u4EE4\uFF1A\u300C${WAKE_PROMPT}\u300D\uFF1B\`scripts/mcp-bridge.mjs\` \u4ECE \`/state\` \u52A8\u6001\u540C\u6B65\u5DE5\u5177/\u89D2\u8272\uFF0C\u8FDC\u7A0B AI \u4EA6\u53EF\u76F4\u8FDE \`GET ${ctx.apiBase}/remote/skill.md\`\uFF08\`?token=\` / Bearer / \u56DE\u73AF\u514D\u5BC6\uFF09\u4E0E Streamable HTTP \`POST ${ctx.apiBase}/remote/mcp\`\u3002`,
        '\u624B\u673A\u7AEF\u4E0E\u8FDC\u7A0B\u901A\u77E5\uFF1A\u6253\u5F00\u53F3\u4E0B\u89D2\u300C\u{1F4F1} \u624B\u673A\u9065\u63A7\u300D\u6216\u8C03 `wb_remote(action="guide")`\uFF0C\u652F\u6301\u81EA\u5E26\u624B\u673A\u7F51\u9875 `/remote/ui`\uFF08`lanMobileUiUrl` + \u7EAF ES5 SVG \u4E8C\u7EF4\u7801 `37-a-qr-svg.js`\uFF09\u3001`GET /remote/state?sinceSeq=<n>`\u3001`\u6025\u5355\uFF1Axxx`\u3001`\u8349\u7A3F\uFF1Axxx`\u3001\u5C40\u57DF\u7F51 Webhook\u3001`dsh-im` \u4E0E\u4F34\u4FA3 `manifest` + `companionSummary` \u900F\u51FA\u3002',
        "\u8DE8\u7AEF\u5B9E\u62CD\u56DE\u4F20\u95ED\u73AF\uFF1A`wb_mobile`\uFF08\u5BF9 `coordinator` / `worker` / `qa` \u5F00\u653E\uFF0C`registerPreview: true` \u65F6\u81EA\u52A8\u900F\u4F20 `includeScreenshot: true`\uFF09\u4E0E `POST /remote/mobile/artifact` \u53EF\u628A\u624B\u673A\u5B9E\u62CD\u56FE\u76F4\u63A5\u843D\u76D8\u6CE8\u518C\u5230\u539F\u578B\u6C99\u76D8\u5E76\u5524\u9192\u5DE5\u5355\u3002",
        `\u6D3B\u8BF4\u660E\u4E66\u968F\u65F6\u53EF\u53D6\uFF1AGET ${ctx.apiBase}/manual \u6216 \`wb_bridge action=manual\`\uFF08\u672C\u5730\u56DE\u73AF\u4E00\u884C curl \u76F4\u8C03\uFF0C\u65E0\u9700\u591A\u4F59\u81EA\u5B9A\u4E49\u5934\uFF09\u3002`
      ]
    },
    {
      id: "dropin-part",
      title: "\u600E\u4E48\u4E22\u4E00\u4E2A\u5355\u6587\u4EF6\u7ED9\u5DE5\u4F5C\u53F0\u957F\u51FA\u65B0\u5DE5\u5177",
      summary: "\u4E0D\u7528\u6539\u5BBF\u4E3B\u3001\u4E0D\u7528\u91CD\u65B0\u7F16\u8BD1\uFF1A\u628A `.mjs`/`.ts` \u6216\u5E26 `# @wb-part` \u5934\u7684 `.py` \u4E22\u8FDB `.workbench/parts/` \u6216 `~/.dsh/workbench-v2/parts/`\uFF0C\u5DE5\u4F5C\u53F0\u81EA\u52A8\u70ED\u957F\u51FA\u5DE5\u5177\u3001\u89D2\u8272\u4E0E\u8DEF\u7531\u3002",
      steps: [
        "\u5178\u578B\u5B98\u65B9\u6837\u677F `examples/parts/mobile-companion.mjs`\uFF1A\u5728\u300C\u{1F4F1} \u624B\u673A\u9065\u63A7\u300D\u70B9\u300C\u{1F9E9} \u4E00\u952E\u88C5\u5165\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u6269\u5C55\u96F6\u4EF6\u300D\u3001\u76F4\u63A5\u8BBF\u95EE `/remote/mobile/*` \u89E6\u53D1\u96F6\u70B9\u51FB\u61D2\u6302\u8F7D\uFF0C\u6216\u624B\u52A8\u653E\u8FDB\u5168\u5C40 `parts/` \u76EE\u5F55\u3002",
        "\u88C5\u5165\u540E\u514D\u6539\u5185\u6838\u7ACB\u523B\u70ED\u6302\u8F7D\u591A\u5DE5\u4F5C\u533A\u5171\u4EAB `:8952` \u591A\u79DF\u6237\u7F51\u5173\uFF08`/remote/ping`\u3001`/remote/mobile/{poll,result,artifact}`\uFF1B\u9047 `EADDRINUSE` \u81EA\u52A8\u987A\u5EF6 `8955..8962 -> 0` \u5E76\u66B4\u9732 `lanFallbackFrom`\uFF09\u3001UDP `:8954`\uFF08`DSH_EXOSKELETON_FIND_HUB`\uFF09\u3001mDNS `_dsh-exoskeleton._tcp.local.` \u5E94\u7B54\u5668\u4E0E `:8953` \u53CD\u5411\u5F15\u64CE\u3002",
        "\u81EA\u52A8\u53D1\u73B0\u4E0E\u5F00\u653E\u6743\u9650\u95ED\u73AF\uFF1A`POST /remote/mobile/discover` \u7EDF\u4E00\u8FD4\u56DE `{ found, phoneHost, pairError, devices }`\uFF08Tailscale `100.64.0.0/10` / \u5B50\u7F51\u5E7F\u64AD / ADB `127.0.0.1:18953`\uFF09\uFF1B`builtin: true` \u6838\u5FC3\u89D2\u8272\u53CA\u7EE7\u627F\u6D3E\u751F\u89D2\u8272\u52A8\u6001\u653E\u884C\u5339\u914D\u5DE5\u5177\uFF0C\u7B2C\u4E09\u65B9\u5355\u6587\u4EF6\u63D2\u4EF6\u4EA6\u53EF\u901A\u8FC7 `roleToolGrants`\uFF08\u7CBE\u786E\u540D\u6216\u524D\u7F00 `*`\uFF09\u5411\u6307\u5B9A\u89D2\u8272\u96F6\u786C\u7F16\u7801\u6388\u6743\uFF08`tools.deny` \u7EA2\u7EBF\u6C38\u8FDC\u4E0D\u53EF\u7ED5\u8FC7\uFF09\uFF0C\u540C\u65F6\u652F\u6301 `skipQa: true` \u89D2\u8272\u5982 `worker.errand`\u3002",
        "\u65B0\u96F6\u4EF6\u4E0E\u65B0\u5DE5\u5177\u4F1A\u81EA\u52A8\u51FA\u73B0\u5728 `wb_surface action=catalog`\u3001`GET /state` \u4E0E\u300C\u8BBE\u7F6E \u2192 \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0\u300D\u5F00\u5173\u91CC\uFF1B\u5220\u6587\u4EF6\u6216\u505C\u7528\u5373\u96F6\u6B8B\u7559\u9000\u573A\uFF08\u542B\u5173\u8054 `RoleToolGrant` \u81EA\u52A8\u6CE8\u9500\uFF09\u3002",
        "\u9700\u8981\u63A5\u5916\u90E8\u6A21\u578B\u6216\u5916\u90E8 Harness \u65F6\uFF0C\u8D70\u901A\u7528 ACP stdio \u63D2\u69FD\uFF08external-router\uFF09\u6216\u539F\u751F ctx.llm.registerAdapter\uFF0C\u4E0D\u5FC5\u9020\u7B2C\u4E8C\u5BBF\u4E3B\u3002"
      ]
    },
    {
      id: "model-onboarding",
      title: "\u88C5\u673A\u6A21\u578B\u5F15\u5BFC\u4E0E\u5B9E\u65F6\u8C37\u4EF7\u9519\u5CF0\u7701\u94B1\u53D1\u8F66",
      summary: "\u4E0D\u7EF4\u62A4\u4F1A\u8FC7\u65F6\u7684\u5382\u5546\u4E0E\u65E5\u5386\u6B7B\u540D\u5355\uFF1A\u7528 AI \u81EA\u52A8\u68C0\u7D22\u672C\u673A ACP \u4E0E API Key \u6E20\u9053\uFF0C\u5E76\u6309\u9700\u5F00\u542F\u89D2\u8272\u7EA7\u5B9E\u65F6\u5CF0\u8C37\u5DE5\u5355\u95F8\u95E8\u9519\u5CF0\u7701\u94B1\u3002",
      steps: [
        `\u5148\u67E5\u73B0\u72B6\uFF1AGET ${ctx.apiBase}/config \u8BFB\u53D6 \`availableModelGroups\` \u4E0E \`hostLlmProviders\`\uFF0C\u770B\u6E05 DSH \u5F53\u524D\u5DF2\u5C31\u7EEA\u7684\u6E20\u9053\u4E0E\u6A21\u578B\u4E0B\u62C9\u6E05\u5355\u3002`,
        "\u518D\u505A\u5F00\u653E\u5F0F\u672C\u673A\u63A2\u6D4B\uFF08\u94C1\u5F8B\uFF1A\u7EDD\u4E0D\u8BFB\u53D6\u3001\u6253\u5370\u6216\u4E0A\u4F20\u5BC6\u94A5\u660E\u6587\uFF09\uFF1A\u5728 PATH \u6392\u67E5\u652F\u6301 ACP stdio \u7684\u672C\u5730 CLI\uFF08\u770B `--help` \u662F\u5426\u542B `acp` / `--stdio`\uFF09\uFF0C\u540C\u65F6\u53EA\u76D8\u70B9\u5916\u90E8\u6A21\u578B API Key \u73AF\u5883\u53D8\u91CF\u540D\u3002",
        `\u628A\u65B0\u53D1\u73B0\u5199\u5165 \`~/.dsh/workbench-v2/config.json\` \u7684 \`externalRouters\`\uFF08\u6216 POST ${ctx.apiBase}/config\uFF09\u5E76\u5237\u65B0\uFF1B\u5728\u300C\u8BBE\u7F6E \u2192 \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \u2192 \u89D2\u8272\u6A21\u578B\u5206\u5DE5\u300D\u52FE\u9009\u4E3B\u63A7 / \u6267\u884C / \u79D1\u7814 / \u9ED1\u76D2 QA \u6A21\u578B\u3002`,
        "\u9519\u5CF0\u7701\u94B1\u53D1\u8F66\uFF1A\u5728\u8BBE\u7F6E\u9875\u5F00\u542F\u300C\u{1F319} \u89D2\u8272\u7EA7\u5B9E\u65F6\u5CF0\u8C37\u5DE5\u5355\u95F8\u95E8\u300D\uFF08`new-only` \u6216 `checkpoint`\uFF09\uFF0C\u8FD0\u884C\u65F6\u5B9E\u65F6\u6293\u53D6 DeepSeek \u5CF0\u8C37\u65F6\u6BB5\u4E0E\u5F53\u5E74\u6CD5\u5B9A\u8282\u5047\u65E5\uFF0C\u53EA\u62E6\u5206\u65F6\u8BA1\u4EF7 Worker\uFF0C\u4E3B\u63A7/QA \u4E0D\u53D7\u963B\uFF0C\u6025\u5355\u53EF\u70B9\u300C\u26A1 \u6025\u5355\u300D\u968F\u65F6\u8C41\u514D\u3002"
      ]
    }
  ];
}
function buildMarkdown(input) {
  const lines = [
    "# DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 (dsh-exoskeleton) \xB7 \u5185\u7F6E\u6D3B\u8BF4\u660E\u4E66\uFF08Live Kernel Manual\uFF09",
    "",
    `> \u5185\u6838\u5B9E\u65F6\u751F\u6210\u4E8E ${input.generatedAt}\uFF1A\u5DE5\u5177\u3001\u89D2\u8272\u3001\u9762\u677F\u5747\u6765\u81EA\u5F53\u524D\u771F\u673A\uFF0C\u4E0D\u662F\u624B\u5199\u5FEB\u7167\u3002`,
    "",
    `- \u5DE5\u4F5C\u533A\uFF1A\`${input.workspaceDir}\``,
    `- \u63A5\u53E3\uFF1A\`${input.apiBase}\`\uFF08\u81EA\u52A8\u4ECE runtime-endpoint.json \u53D1\u73B0\uFF09`,
    `- \u5524\u9192\u53E3\u4EE4\uFF1A\`${WAKE_PROMPT}\``,
    `- \u5DF2\u6302\u8F7D\u89D2\u8272\uFF08${input.roles.length}\uFF09\uFF1A${oneLine(input.roles)}`,
    `- \u5DF2\u6302\u8F7D\u5DE5\u5177\uFF08${input.tools.length}\uFF09\uFF1A${oneLine(input.tools)}`,
    `- \u5DF2\u6302\u8F7D\u9762\u677F\uFF08${input.panels.length}\uFF09\uFF1A${oneLine(input.panels)}`
  ];
  if (input.targets.length > 0) {
    lines.push("", "## \u8DE8\u7AEF\u5916\u63A5\u89E6\u624B\u72B6\u6001");
    for (const target of input.targets) {
      const state = target.status === "linked" ? "\u5DF2\u63A5\u5165" : target.status === "modified" ? "\u68C0\u6D4B\u5230\u624B\u52A8\u4FEE\u6539" : target.detected ? "\u5DF2\u68C0\u6D4B\u5230\u76EE\u5F55" : "\u672A\u68C0\u6D4B\u5230\u76EE\u5F55";
      lines.push(`- ${target.name}\uFF1A${state} \xB7 \`${target.skillDir}\``);
    }
  }
  lines.push("", "## \u5916\u90E8\u8D34\u8EAB\u7BA1\u5BB6\u4E09\u6B65\u95ED\u73AF");
  lines.push(
    `1. \`node scripts/wb.mjs bind --workspace <dir>\`  \u4EE5 external \u4E3B\u63A7\u8EAB\u4EFD\u7ED1\u5B9A\u5F53\u524D\u5DE5\u7A0B`,
    `2. \`node scripts/wb.mjs quick <\u6807\u9898> <\u76EE\u6807>\` \u6216 \`node scripts/wb.mjs dispatch <\u7AE0\u8282id> --hold\`  \u843D\u76D8\u5DE5\u5355\uFF0C\u6309\u9700 \`release\` \u5F00\u95F8`,
    `3. \`node scripts/wb.mjs watch --workspace <dir>\`  \u9759\u9ED8\u5FFD\u7565\u4E2D\u95F4\u4FE1\u606F\uFF0C\u4EC5\u5728\u91CC\u7A0B\u7891\u5B8C\u6210 / \u5F02\u5E38 / \u4EBA\u7C7B\u62CD\u677F\u65F6\u5524\u9192`
  );
  input.sections.forEach((section, index) => {
    lines.push("", `## ${index + 1}. ${section.title}`, "", section.summary, "");
    for (const step of section.steps) lines.push(`- ${step}`);
  });
  lines.push("", "---", "\u672C\u8BF4\u660E\u4E66\u968F\u96F6\u4EF6\u6302\u8F7D\u5B9E\u65F6\u53D8\u5316\uFF1B\u505C\u7528\u96F6\u4EF6\u540E\u5BF9\u5E94\u5DE5\u5177\u4E0E\u9762\u677F\u4F1A\u81EA\u52A8\u6D88\u5931\u3002");
  return lines.join("\n") + "\n";
}
function buildLiveManual(opts) {
  const tools = opts.chassis.getTools().map((tool) => tool.name).sort();
  const roles = opts.chassis.getRoles().map((role) => role.id).sort();
  const panels = opts.chassis.getPanels().map((panel) => panel.id).sort();
  const targets = (opts.targets ?? []).map((target) => ({ ...target }));
  const apiBase = (opts.apiBase ?? "").trim() || "http://127.0.0.1:10977/api/workbench-v2";
  const sections = buildSections({
    workspaceDir: opts.workspaceDir,
    apiBase,
    tools,
    roles,
    panels,
    targets
  });
  const generatedAt = (/* @__PURE__ */ new Date()).toISOString();
  const markdown = buildMarkdown({
    workspaceDir: opts.workspaceDir,
    apiBase,
    tools,
    roles,
    panels,
    targets,
    sections,
    generatedAt
  });
  return {
    ok: true,
    workspaceDir: opts.workspaceDir,
    apiBase,
    wakePrompt: WAKE_PROMPT,
    sections,
    tools,
    roles,
    panels,
    markdown,
    generatedAt
  };
}
function summariseManual(manual) {
  return {
    ok: true,
    workspaceDir: manual.workspaceDir,
    apiBase: manual.apiBase,
    wakePrompt: manual.wakePrompt,
    tools: manual.tools,
    roles: manual.roles,
    panels: manual.panels,
    sections: manual.sections.map((section) => ({
      id: section.id,
      title: section.title,
      summary: clip4(section.summary, 120),
      stepCount: section.steps.length
    })),
    markdown: manual.markdown
  };
}

// parts/client-bridge/index.ts
var PANEL_ID = "client-bridge";
var DEFAULT_API_BASE = "http://127.0.0.1:10977/api/workbench-v2";
function sendJson6(res, status, body) {
  const httpRes = res;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", "application/json; charset=utf-8");
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(JSON.stringify(body));
}
function sendText(res, status, contentType, body) {
  const httpRes = res;
  httpRes.statusCode = status;
  httpRes.setHeader?.("content-type", `${contentType}; charset=utf-8`);
  httpRes.setHeader?.("cache-control", "no-store");
  httpRes.end?.(body);
}
var toSummary = (report) => ({
  id: report.id,
  name: report.name,
  status: report.status,
  detected: report.detected,
  skillDir: report.skillDir
});
var clientBridgePart = {
  id: "client-bridge",
  name: "\u8DE8\u7AEF\u5927\u8111\u89E6\u624B",
  summary: "\u96F6\u8026\u5408\u5916\u90E8\u5BA2\u6237\u7AEF\u6865\u63A5\u96F6\u4EF6\uFF1A\u63A2\u6D4B\u672C\u673A Antigravity / Claude Code / Codex / OpenCode \u4E0E\u5DE5\u7A0B .agents \u5B98\u65B9\u6280\u80FD\u76EE\u5F55\uFF0C\u4E00\u952E\u53D1\u653E\u6216\u6309\u6258\u7BA1\u6307\u7EB9\u5B89\u5168\u62D4\u9664\u7EA6 15 \u884C\u95E8\u94C3 SKILL.md\uFF08\u5E73\u65F6\u4F11\u7720 0 \u4E0A\u4E0B\u6587\uFF09\uFF0C\u5E76\u5185\u7F6E\u6309\u771F\u673A\u52A8\u6001\u751F\u6210\u7684\u6D3B\u8BF4\u660E\u4E66\u8DEF\u7531\u3002",
  requires: [],
  provides: ["tool:wb_bridge", "panel:client-bridge", "route:/manual"],
  standalone: true,
  mount(chassis, env) {
    const config = env.config ?? {};
    const resolveApiBase = () => {
      const fromConfig = typeof config.apiBase === "string" ? config.apiBase.trim() : "";
      if (fromConfig) return fromConfig;
      const getApiBase = typeof config.getApiBase === "function" ? config.getApiBase : null;
      let fromHost = "";
      try {
        fromHost = (getApiBase?.() ?? "").trim();
      } catch {
        fromHost = "";
      }
      if (fromHost) return fromHost;
      const fromEnv = typeof process.env.DSH_WORKBENCH_API === "string" ? process.env.DSH_WORKBENCH_API.trim() : "";
      return fromEnv || DEFAULT_API_BASE;
    };
    const targetOptions = (extra = {}) => ({
      workspaceDir: env.workspaceDir,
      ...typeof config.userHomeDir === "string" && config.userHomeDir.trim() ? { userHomeDir: config.userHomeDir.trim() } : {},
      ...typeof config.customDir === "string" && config.customDir.trim() ? { customDir: config.customDir.trim() } : {},
      config,
      ...extra
    });
    const manualFor = () => {
      const targets = inspectTargets(targetOptions()).map(toSummary);
      return buildLiveManual({
        chassis,
        workspaceDir: env.workspaceDir,
        apiBase: resolveApiBase(),
        targets
      });
    };
    chassis.registerPanel({
      id: PANEL_ID,
      title: "\u8DE8\u7AEF\u5927\u8111\u89E6\u624B",
      group: "plugin",
      icon: "\u{1F50C}",
      whenToShow: "\u4E00\u952E\u5C06\u5DE5\u4F5C\u53F0\u63A5\u5165\u672C\u673A\u5176\u4ED6 AI \u5BA2\u6237\u7AEF\u6216\u67E5\u9605\u5185\u7F6E\u6D3B\u8BF4\u660E\u4E66\u65F6",
      defaultSize: { w: 520, h: 480 },
      minSize: { w: 340, h: 280 },
      render: (ctx) => ({ panelId: PANEL_ID, ctx })
    });
    chassis.contributeState?.("clientBridge", () => ({
      targets: inspectTargets(targetOptions()),
      wakePrompt: BRIDGE_WAKE_PROMPT
    }));
    chassis.registerRoute?.(
      "/manual",
      ({ req, res, url }) => {
        const method = String(req?.method ?? "GET").toUpperCase();
        if (method !== "GET") {
          res.setHeader?.("allow", "GET");
          sendJson6(res, 405, { ok: false, error: `\u6D3B\u8BF4\u660E\u4E66\u53EA\u652F\u6301 GET\uFF0C\u6536\u5230 ${method}` });
          return;
        }
        const manual = manualFor();
        if (url.searchParams.get("format") === "md") {
          sendText(res, 200, "text/markdown", manual.markdown);
          return;
        }
        sendJson6(res, 200, manual);
      },
      { kind: "exact" }
    );
    chassis.registerTool({
      name: "wb_bridge",
      description: "\u8DE8\u7AEF\u5927\u8111\u89E6\u624B\uFF1A\u63A2\u6D4B\u672C\u673A\u5916\u90E8 AI \u5BA2\u6237\u7AEF\uFF08Antigravity / Claude Code / Codex / OpenCode / \u5F53\u524D\u5DE5\u7A0B .agents\uFF09\u7684\u5B98\u65B9\u6280\u80FD\u76EE\u5F55\uFF0C\u4E00\u952E\u53D1\u653E\u6216\u6309\u6258\u7BA1\u6307\u7EB9\u5B89\u5168\u62D4\u9664\u7EA6 15 \u884C\u95E8\u94C3\u6280\u80FD\uFF0C\u5E76\u8BFB\u53D6\u5185\u7F6E\u6D3B\u8BF4\u660E\u4E66\u3002",
      roles: ["coordinator"],
      parameters: {
        action: { type: "string", description: "\u64CD\u4F5C\u7C7B\u578B\uFF1Astatus\uFF08\u63A2\u6D4B\uFF09| link\uFF08\u53D1\u653E\u89E6\u624B\uFF09| unlink\uFF08\u62D4\u9664\u89E6\u624B\uFF09| manual\uFF08\u6D3B\u8BF4\u660E\u4E66\uFF09", required: true },
        targetId: {
          type: "string",
          description: "\u76EE\u6807\u5BA2\u6237\u7AEF id\uFF1Aantigravity | claude-code | codex-cli | opencode | workspace-agents | custom\uFF08status \u65F6\u53EF\u53EA\u67E5\u5355\u4E2A\uFF09"
        },
        customDir: { type: "string", description: "\u81EA\u5B9A\u4E49\u6280\u80FD\u76EE\u5F55\uFF08targetId=custom \u65F6\u5FC5\u586B\uFF1B\u7EDD\u5BF9\u8DEF\u5F84\u6216\u76F8\u5BF9\u5DE5\u4F5C\u533A\u8DEF\u5F84\uFF09" },
        force: { type: "boolean", description: "\u68C0\u6D4B\u5230\u624B\u5DE5\u4FEE\u6539/\u79C1\u8D27\u65F6\u662F\u5426\u5F3A\u5236\u8986\u76D6\u6216\u6536\u56DE\uFF08\u9ED8\u8BA4 false\uFF0C\u7EDD\u4E0D\u8BEF\u5220\uFF09" }
      },
      async execute(args) {
        const action = String(args.action ?? "status").trim();
        const targetId = typeof args.targetId === "string" ? args.targetId.trim() : "";
        const customDir = typeof args.customDir === "string" ? args.customDir.trim() : "";
        const force = args.force === true;
        if (action === "status") {
          const options = targetOptions(customDir ? { customDir } : {});
          const targets = targetId ? [inspectTarget(targetId, options)] : inspectTargets(options);
          return { ok: true, action: "status", targets, wakePrompt: BRIDGE_WAKE_PROMPT };
        }
        if (action === "link" || action === "unlink") {
          if (!targetId) throw new Error(`wb_bridge action=${action} \u9700\u8981 targetId\uFF08\u53EF\u7528\u503C\uFF1Aantigravity | claude-code | codex-cli | opencode | workspace-agents | custom\uFF09`);
          const options = targetOptions({ targetId, ...customDir ? { customDir } : {}, force });
          const result = action === "link" ? linkTarget({ ...options, targetId }) : unlinkTarget({ ...options, targetId });
          if (result.ok) {
            chassis.emit("bridge.updated", {
              action,
              targetId,
              status: result.status,
              skillDir: result.target.skillDir,
              at: (/* @__PURE__ */ new Date()).toISOString()
            });
          }
          return result;
        }
        if (action === "manual") {
          return summariseManual(manualFor());
        }
        throw new Error(`wb_bridge \u4E0D\u652F\u6301\u7684\u52A8\u4F5C "${action}"\uFF1B\u53EF\u9009\uFF1Astatus | link | unlink | manual`);
      }
    });
  }
};

// parts/host-reloader/reloader.ts
import { spawn as spawn6 } from "node:child_process";

// core/client-bundle.ts
import { createHash as createHash4 } from "node:crypto";
import { existsSync as existsSync42, readdirSync as readdirSync13, readFileSync as readFileSync28 } from "node:fs";
import { join as join43 } from "node:path";
var HASH_PLACEHOLDER = 'var CLIENT_BUNDLE_HASH = "__CLIENT_BUNDLE_HASH__";';
var HASH_LINE_RE = /var CLIENT_BUNDLE_HASH = "[^"]*";/;
var shortHash = (text3) => createHash4("sha256").update(String(text3), "utf8").digest("hex").slice(0, 12);
function normalizeBundleSource(source) {
  return String(source ?? "").replace(/\r\n/g, "\n").replace(HASH_LINE_RE, HASH_PLACEHOLDER);
}
function computeClientBundleHash(source) {
  return shortHash(normalizeBundleSource(source));
}
function readClientBundle(pkgRoot) {
  if (typeof pkgRoot !== "string" || !pkgRoot.trim()) return null;
  const file = join43(pkgRoot, "client", "index.js");
  if (!existsSync42(file)) return null;
  try {
    const source = readFileSync28(file, "utf8");
    return { source, hash: computeClientBundleHash(source) };
  } catch {
    return null;
  }
}
function readClientBundleHash(pkgRoot) {
  return readClientBundle(pkgRoot)?.hash ?? "";
}
function shellIsDirty(bootShellHash, diskShellHash) {
  return Boolean(bootShellHash) && Boolean(diskShellHash) && bootShellHash !== diskShellHash;
}

// parts/host-reloader/launch-plan.ts
import { existsSync as existsSync43, mkdirSync as mkdirSync20, readFileSync as readFileSync29, renameSync as renameSync13, statSync as statSync15, writeFileSync as writeFileSync18 } from "node:fs";
import { dirname as dirname15, isAbsolute as isAbsolute9, join as join44, resolve as resolve17 } from "node:path";
var MAX_ARGS = 64;
var MAX_ARG_LEN = 4096;
var UNSAFE_ARG_RE = /[\r\n\0]/;
var isRecord4 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var asString = (value) => typeof value === "string" ? value.trim() : "";
function portFromOrigin(origin) {
  try {
    const url = new URL(origin);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}
function resolveHostFacts(config) {
  let supplied = config.hostFacts;
  if (typeof config.hostFacts === "function") {
    try {
      supplied = config.hostFacts();
    } catch {
      supplied = void 0;
    }
  }
  const record = isRecord4(supplied) ? supplied : {};
  const factsSupplied = isRecord4(supplied);
  const argv = Array.isArray(record.argv) ? record.argv.filter((a) => typeof a === "string") : [];
  const execArgv = Array.isArray(record.execArgv) ? record.execArgv.filter((a) => typeof a === "string") : factsSupplied ? [] : process.execArgv.slice();
  const origin = asString(record.origin);
  const explicitPort = Number(record.port);
  const fallbackProfile = asString(config.profile) || process.env.DSH_PROFILE || "default";
  const electron = record.electron === true || record.electron === void 0 && Boolean(process.versions.electron);
  return {
    execPath: asString(record.execPath) || process.execPath,
    execArgv,
    argv: factsSupplied ? argv : process.argv.slice(),
    cwd: asString(record.cwd) || process.cwd(),
    pid: Number.isInteger(Number(record.pid)) && Number(record.pid) > 0 ? Number(record.pid) : process.pid,
    electron,
    origin,
    port: Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535 ? explicitPort : portFromOrigin(origin),
    profile: asString(record.profile) || fallbackProfile
  };
}
var SCRIPT_ENTRY_RE = /\.(?:c|m)?js$|\.(?:exe|asar)$/i;
function isEntryArgument(value) {
  if (!value || value.startsWith("-")) return false;
  if (value === "." || value === "..") return true;
  if (/[\\/]/.test(value)) return true;
  return SCRIPT_ENTRY_RE.test(value);
}
var CLI_ENTRY_RE = /[\\/](?:cli|bin)\.(?:c|m)?js$/i;
function classifyHost(facts) {
  const entry = facts.argv[1] ?? "";
  if (CLI_ENTRY_RE.test(entry) || !facts.electron) {
    return { kind: "web", cliInsideElectron: Boolean(facts.electron) };
  }
  return { kind: "electron", cliInsideElectron: false };
}
function normalizeLaunchArgs(argv, cwd) {
  const args = argv.slice(1);
  if (args.length > 0 && isEntryArgument(args[0]) && !isAbsolute9(args[0])) {
    args[0] = resolve17(cwd, args[0]);
  }
  return args;
}
function flagValues(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === name) {
      const next = args[i + 1];
      out.push({ value: next !== void 0 && !next.startsWith("--") ? next : null, inline: false });
    } else if (arg.startsWith(`${name}=`)) {
      out.push({ value: arg.slice(name.length + 1), inline: true });
    }
  }
  return out;
}
var PORT_DIGITS_RE = /^\d{1,5}$/;
function isValidPortValue(value) {
  if (!PORT_DIGITS_RE.test(value)) return false;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
var PROFILE_PATH_RE = /[\\/:]/;
function validateFlagValues(args) {
  const errors = [];
  for (const entry of flagValues(args, "--port")) {
    if (entry.value === null) errors.push("--port \u7F3A\u5C11\u53D6\u503C");
    else if (!isValidPortValue(entry.value)) errors.push(`--port \u5FC5\u987B\u662F 1..65535 \u7684\u7EAF\u6570\u5B57\u7AEF\u53E3\uFF0C\u5B9E\u9645\u4E3A "${entry.value}"`);
  }
  for (const entry of flagValues(args, "--profile")) {
    if (entry.value === null || !entry.value.trim()) errors.push("--profile \u7F3A\u5C11\u975E\u7A7A\u53D6\u503C");
    else if (PROFILE_PATH_RE.test(entry.value)) errors.push(`--profile \u4E0D\u80FD\u5305\u542B\u8DEF\u5F84\u5206\u9694\u7B26\uFF08/ \\ :\uFF09\uFF0C\u5B9E\u9645\u4E3A "${entry.value}"`);
  }
  return errors;
}
function buildLaunchPlan(facts, scriptPath, now = /* @__PURE__ */ new Date()) {
  const classified = classifyHost(facts);
  const cwd = isAbsolute9(facts.cwd) ? facts.cwd : resolve17(facts.cwd || process.cwd());
  let args;
  let env;
  if (classified.kind === "web") {
    args = [...facts.execArgv, ...normalizeLaunchArgs(facts.argv, cwd)];
    if (!args.includes("--no-open")) args.push("--no-open");
    env = classified.cliInsideElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
  } else {
    args = [];
    env = { ELECTRON_RUN_AS_NODE: null };
  }
  let port = facts.port;
  const portFromArgs = flagValues(args, "--port").map((entry) => entry.value).find((value) => value !== null && isValidPortValue(value));
  if (classified.kind === "web" && portFromArgs !== void 0) port = Number(portFromArgs);
  return {
    ...facts,
    kind: classified.kind,
    cliInsideElectron: classified.cliInsideElectron,
    env,
    cwd,
    args,
    port,
    scriptPath,
    createdAt: now.toISOString()
  };
}
function validateLaunchPlan(plan) {
  const errors = [];
  if (!plan) return { ok: false, errors: ["unsupported-host: \u65E2\u4E0D\u662F\u5B98\u65B9\u684C\u9762\u7AEF\u4E5F\u4E0D\u662F dsh web \u542F\u52A8"] };
  if (!plan.execPath || !isAbsolute9(plan.execPath)) errors.push("execPath \u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84");
  else if (!existsSync43(plan.execPath)) errors.push(`execPath \u4E0D\u5B58\u5728\uFF1A${plan.execPath}`);
  if (!plan.cwd || !isAbsolute9(plan.cwd)) errors.push("cwd \u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84");
  else {
    try {
      if (!statSync15(plan.cwd).isDirectory()) errors.push(`cwd \u4E0D\u662F\u76EE\u5F55\uFF1A${plan.cwd}`);
    } catch {
      errors.push(`cwd \u4E0D\u53EF\u8BBF\u95EE\uFF1A${plan.cwd}`);
    }
  }
  if (!Number.isInteger(plan.pid) || plan.pid <= 0) errors.push("pid \u975E\u6CD5");
  if (plan.args.length > MAX_ARGS) errors.push(`\u53C2\u6570\u8FC7\u591A\uFF08>${MAX_ARGS}\uFF09`);
  for (const arg of plan.args) {
    if (typeof arg !== "string") errors.push("\u53C2\u6570\u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
    else if (arg.length > MAX_ARG_LEN) errors.push("\u5355\u4E2A\u53C2\u6570\u8FC7\u957F");
    else if (UNSAFE_ARG_RE.test(arg)) errors.push("\u53C2\u6570\u542B\u6362\u884C\u6216 NUL\uFF0C\u62D2\u7EDD\u62FC\u63A5");
  }
  errors.push(...validateFlagValues(plan.args));
  if (plan.kind === "electron" && plan.args.length > 0) {
    errors.push("\u5B98\u65B9\u684C\u9762\u7AEF GUI \u4E0D\u5F97\u643A\u5E26 UtilityProcess \u5185\u90E8\u53C2\u6570\uFF08args \u5FC5\u987B\u4E3A\u7A7A\u6570\u7EC4\uFF09");
  }
  if (plan.kind === "electron" && plan.env?.ELECTRON_RUN_AS_NODE !== null) {
    errors.push("\u5B98\u65B9\u684C\u9762\u7AEF\u542F\u52A8\u5FC5\u987B\u6E05\u9664 ELECTRON_RUN_AS_NODE");
  }
  if (plan.kind === "web" && plan.cliInsideElectron && plan.env?.ELECTRON_RUN_AS_NODE !== "1") {
    errors.push("CLI-inside-Electron \u8BA1\u5212\u5FC5\u987B\u8BBE\u7F6E ELECTRON_RUN_AS_NODE=1");
  }
  if (plan.kind === "web" && !plan.args.some((arg) => !arg.startsWith("-"))) {
    errors.push("web \u8BA1\u5212\u7F3A\u5C11\u5165\u53E3\u811A\u672C\uFF08args \u4E2D\u6CA1\u6709\u4EFB\u4F55\u975E flag \u9879\uFF09");
  }
  if (plan.kind === "web" && !(Number.isInteger(plan.port) && (plan.port ?? 0) > 0)) {
    errors.push("web \u6A21\u5F0F\u9700\u8981\u5408\u6CD5\u7AEF\u53E3\uFF081-65535\uFF09");
  }
  if (!plan.scriptPath || !isAbsolute9(plan.scriptPath)) errors.push("\u91CD\u542F\u811A\u672C\u8DEF\u5F84\u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84");
  else if (!existsSync43(plan.scriptPath)) errors.push(`\u91CD\u542F\u811A\u672C\u4E0D\u5B58\u5728\uFF1A${plan.scriptPath}`);
  return { ok: errors.length === 0, errors };
}
function writeJsonFile(filePath, value) {
  mkdirSync20(dirname15(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync18(tmp, `${JSON.stringify(value, null, 2)}
`, "utf8");
  renameSync13(tmp, filePath);
}
function readJsonFile(filePath) {
  try {
    return JSON.parse(readFileSync29(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}
function resolveRestartScript(config) {
  const root = asString(config.pkgRoot) || process.cwd();
  return join44(root, "scripts", "silent-restart.ps1");
}

// parts/host-reloader/handoff.ts
import { join as join45 } from "node:path";
var HANDOFF_FILE = "restart-handoff.json";
var DRY_RUN_FILE = "restart-handoff.dryrun.json";
var LAUNCH_PLAN_FILE = "launch-plan.json";
var HANDOFF_MAX_AGE_MS = 15 * 60 * 1e3;
function handoffPath(homeDir) {
  return join45(resolveWorkbenchHome(homeDir), HANDOFF_FILE);
}
function dryRunPath(homeDir) {
  return join45(resolveWorkbenchHome(homeDir), DRY_RUN_FILE);
}
function launchPlanPath(homeDir) {
  return join45(resolveWorkbenchHome(homeDir), LAUNCH_PLAN_FILE);
}
var cleanParts = (value) => Array.isArray(value) ? [...new Set(value.filter((x) => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim()))] : [];
function writeRestartHandoff(filePath, data) {
  const existing = readJsonFile(filePath) ?? {};
  const isFreshStart = data.phase === "starting" && Boolean(data.runId);
  const previous = isFreshStart ? {} : existing;
  const incomingSid = typeof data.coordinatorSessionId === "string" ? data.coordinatorSessionId.trim() : "";
  const existingSid = typeof existing.coordinatorSessionId === "string" ? existing.coordinatorSessionId.trim() : "";
  const coordinatorSessionId = incomingSid || existingSid || null;
  const merged = {
    ...previous,
    ...data,
    runId: String(data.runId ?? previous.runId ?? "").trim(),
    phase: data.phase ?? previous.phase ?? "starting",
    workspaceDir: String(data.workspaceDir ?? previous.workspaceDir ?? "").trim(),
    coordinatorSessionId,
    enableParts: data.enableParts !== void 0 ? cleanParts(data.enableParts) : cleanParts(previous.enableParts),
    requestedAt: String(data.requestedAt ?? previous.requestedAt ?? (/* @__PURE__ */ new Date()).toISOString()).trim()
  };
  writeJsonFile(filePath, merged);
  return merged;
}

// parts/host-reloader/idle.ts
import { readdirSync as readdirSync14 } from "node:fs";
import { join as join46 } from "node:path";
function countBusyTickets(workspaceDir) {
  const read = (name) => {
    try {
      return readdirSync14(join46(workspaceDir, ".workbench", "tickets", name), { withFileTypes: true }).filter((e) => e.isDirectory()).length;
    } catch {
      return 0;
    }
  };
  return { inProgress: read("in-progress"), inReview: read("in-review") };
}
function normalizeBusy(raw2) {
  if (!raw2 || typeof raw2 !== "object") return { sessions: 0, jobs: 0 };
  const rec = raw2;
  const sessionsMap = rec.sessions && typeof rec.sessions === "object" && !Array.isArray(rec.sessions) ? rec.sessions : null;
  const fromMap = sessionsMap ? Object.values(sessionsMap).filter(
    (binding) => binding && typeof binding === "object" && binding.status === "busy"
  ).length : 0;
  const count = (value) => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
  };
  return { sessions: count(rec.sessionsBusy) || fromMap, jobs: count(rec.jobsBusy) };
}
function evaluateIdle(busy, lastActivityAt, quietWindowSec, now) {
  const reasons = [];
  if (busy.sessions > 0) reasons.push(`sessions=${busy.sessions}`);
  if (busy.jobs > 0) reasons.push(`jobs=${busy.jobs}`);
  if (busy.inProgress > 0) reasons.push(`in-progress=${busy.inProgress}`);
  if (busy.inReview > 0) reasons.push(`in-review=${busy.inReview}`);
  const quietForMs = lastActivityAt === null ? Number.MAX_SAFE_INTEGER : Math.max(0, now - lastActivityAt);
  if (quietForMs < quietWindowSec * 1e3) reasons.push(`quiet=${Math.floor(quietForMs / 1e3)}s`);
  return { ok: reasons.length === 0, reasons, busy, quietForMs };
}
function readTicketBusy(config, workspaceDir) {
  const getter = config.getTicketBusy;
  if (typeof getter === "function") {
    try {
      const raw2 = getter();
      if (raw2 && typeof raw2 === "object") {
        const rec = raw2;
        const count = (value) => {
          const num = Number(value);
          return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
        };
        return { inProgress: count(rec.inProgress), inReview: count(rec.inReview) };
      }
    } catch {
    }
  }
  return countBusyTickets(workspaceDir);
}
function readBusySnapshot(config, workspaceDir) {
  let counts = { sessions: 0, jobs: 0 };
  const getter = config.getBusySnapshot;
  if (typeof getter === "function") {
    try {
      counts = normalizeBusy(getter());
    } catch {
      counts = { sessions: 1, jobs: 0 };
    }
  }
  return { sessions: counts.sessions, jobs: counts.jobs, ...readTicketBusy(config, workspaceDir) };
}

// parts/host-reloader/restart.ts
function buildHandoff(seed) {
  return {
    runId: seed.runId,
    phase: "starting",
    workspaceDir: seed.workspaceDir,
    coordinatorSessionId: seed.coordinatorSessionId,
    enableParts: [...seed.enableParts],
    requestedAt: seed.requestedAt,
    oldPid: seed.oldPid,
    planPath: seed.planPath
  };
}
function spawnCommand(plan, handoffFile, planPath) {
  return {
    command: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      plan.scriptPath,
      "-PlanPath",
      planPath,
      "-HandoffPath",
      handoffFile,
      "-OwnerPid",
      String(plan.pid)
    ]
  };
}
function executeSilentRestart(input) {
  const file = handoffPath(input.homeDir);
  const planPath = launchPlanPath(input.homeDir);
  const handoff = buildHandoff({
    runId: input.runId,
    workspaceDir: input.workspaceDir,
    coordinatorSessionId: input.coordinatorSessionId,
    enableParts: input.enableParts,
    requestedAt: new Date(input.now).toISOString(),
    oldPid: input.plan.pid,
    planPath
  });
  writeRestartHandoff(file, handoff);
  const { command, args } = spawnCommand(input.plan, file, planPath);
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    const child = input.spawnFn(command, args, { detached: true, stdio: "ignore", windowsHide: true, env });
    child.unref?.();
    return { ok: true, phase: "restarting", runId: input.runId, childPid: child.pid ?? null, handoffPath: file };
  } catch (error) {
    return {
      ok: false,
      phase: "failed",
      runId: input.runId,
      error: "spawn-failed",
      detail: error instanceof Error ? error.message : String(error),
      handoffPath: file
    };
  }
}
function writeDryRunPreview(opts) {
  const handoff = buildHandoff({
    runId: `hr-preview-${opts.now}`,
    workspaceDir: opts.workspaceDir,
    coordinatorSessionId: opts.coordinatorSessionId,
    enableParts: opts.enableParts,
    requestedAt: new Date(opts.now).toISOString(),
    oldPid: opts.plan.pid,
    planPath: launchPlanPath(opts.homeDir)
  });
  const payload = {
    dryRun: true,
    wouldKillPid: opts.plan.pid,
    plan: opts.plan,
    handoff,
    spawnCommand: spawnCommand(opts.plan, handoffPath(opts.homeDir), launchPlanPath(opts.homeDir)),
    at: new Date(opts.now).toISOString()
  };
  return payload;
}

// parts/host-reloader/hot.ts
async function performHotSwap(input) {
  if (!input.hash) {
    return {
      ok: false,
      mode: input.mode,
      tier: "hot",
      shellDirty: input.shellDirty,
      error: "\u78C1\u76D8\u4E0A\u8FD8\u6CA1\u6709\u6784\u5EFA\u4EA7\u7269\uFF1A\u8BF7\u5148 npm run build"
    };
  }
  let kernelReloaded = false;
  if (typeof input.reloadKernels === "function") {
    try {
      await input.reloadKernels();
      kernelReloaded = true;
    } catch (error) {
      return {
        ok: false,
        mode: input.mode,
        tier: "hot",
        shellDirty: input.shellDirty,
        error: `\u5185\u6838\u70ED\u5207\u6362\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`
      };
    }
  }
  try {
    input.emit("client.reload", {
      event: "client.reload",
      clientBundleHash: input.hash,
      reason: "host-reloader:hot",
      kernelReloaded,
      at: new Date(input.now).toISOString()
    });
  } catch {
  }
  return {
    ok: true,
    mode: input.mode,
    tier: "hot",
    shellDirty: input.shellDirty,
    clientBundleHash: input.hash,
    kernelReloaded,
    broadcast: true
  };
}

// parts/host-reloader/types.ts
var DEFAULT_QUIET_SEC = 8;
var DEFAULT_COUNTDOWN_SEC = 5;
var TICK_MS = 1e3;
var MODES = ["auto", "hot", "restart", "status", "cancel"];
function normalizeReloadMode(value) {
  const raw2 = typeof value === "string" ? value.trim().toLowerCase() : "auto";
  return MODES.includes(raw2) ? raw2 : "auto";
}
function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
var isoOrNull = (ms) => ms === null ? null : new Date(ms).toISOString();
function cleanPartIds(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((p) => typeof p === "string" && Boolean(p.trim())).map((p) => p.trim()))];
}

// parts/host-reloader/status.ts
function renderStatus(input) {
  return {
    ok: true,
    phase: input.phase,
    tier: input.tier,
    mode: input.mode,
    shellDirty: input.shellDirty,
    clientBundleHash: input.clientHash,
    hotReady: Boolean(input.clientHash),
    quietWindowSec: input.quietWindowSec,
    countdownSec: input.countdownSec,
    enableParts: [...input.enableParts],
    dryRun: input.dryRun,
    armedAt: isoOrNull(input.armedAt),
    countingUntil: isoOrNull(input.countingUntil),
    lastUserActivityAt: isoOrNull(input.lastActivityAt),
    quietForMs: input.lastActivityAt === null ? null : Math.max(0, input.now - input.lastActivityAt),
    busy: input.busy,
    plan: input.plan,
    handoffPath: handoffPath(input.homeDir),
    dryRunPreviewPath: dryRunPath(input.homeDir),
    launchPlanPath: launchPlanPath(input.homeDir),
    runId: input.runId,
    lastError: input.lastError,
    at: isoOrNull(input.now)
  };
}

// parts/host-reloader/chassis.ts
var ChassisLink = class {
  constructor(chassis, onAbort) {
    this.onAbort = onAbort;
    this.current = chassis;
    this.listen(chassis);
  }
  current;
  bind(chassis) {
    if (this.current === chassis) return;
    this.current = chassis;
    this.listen(chassis);
  }
  listen(chassis) {
    const signal = chassis.signal;
    if (!signal || typeof signal.addEventListener !== "function") return;
    signal.addEventListener("abort", () => {
      if (this.current === chassis) this.onAbort();
    }, { once: true });
  }
  emit(config, event, payload) {
    const broadcast = config.emitWorkbenchEvent;
    if (typeof broadcast === "function") {
      try {
        broadcast(event, payload);
        return;
      } catch {
      }
    }
    try {
      this.current.emit(event, payload);
    } catch {
    }
  }
};

// parts/host-reloader/reloader.ts
var HostReloader = class {
  workspaceDir;
  homeDir;
  config;
  link;
  nowFn;
  setIntervalFn;
  clearIntervalFn;
  spawnFn;
  platform;
  phase = "idle";
  tier = null;
  mode = "auto";
  quietWindowSec = DEFAULT_QUIET_SEC;
  countdownSec = DEFAULT_COUNTDOWN_SEC;
  enableParts = [];
  dryRun = false;
  armedAt = null;
  countingUntil = null;
  lastActivityAt = null;
  plan = null;
  lastError = null;
  runId = null;
  timer = null;
  timerRunning = false;
  constructor(options) {
    this.workspaceDir = options.workspaceDir;
    this.homeDir = options.homeDir;
    this.config = options.config ?? {};
    this.link = new ChassisLink(options.chassis, () => this.stopTimer());
    this.nowFn = options.now ?? (() => Date.now());
    this.setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearIntervalFn ?? ((id) => clearInterval(id));
    this.spawnFn = options.spawnFn ?? ((command, args, opts) => spawn6(command, args, opts));
    this.platform = options.platform ?? process.platform;
  }
  /**
   * One controller is shared by every workspace kernel in the process (restart is process-wide).
   * A kernel swap re-points the emitter; an armed/counting schedule survives the swap.
   */
  rebindChassis(chassis) {
    this.link.bind(chassis);
    if (this.phase === "armed" || this.phase === "counting") this.startTimer();
  }
  emitEvent(event, payload) {
    this.link.emit(this.config, event, payload);
  }
  now() {
    return this.nowFn();
  }
  get shellDirty() {
    const getter = this.config.getShellDirty;
    if (typeof getter === "function") {
      try {
        return Boolean(getter());
      } catch {
        return false;
      }
    }
    if (typeof this.config.shellDirty === "boolean") return this.config.shellDirty;
    return shellIsDirty(String(this.config.shellHash ?? ""), String(this.config.diskShellHash ?? ""));
  }
  clientHash() {
    const root = typeof this.config.pkgRoot === "string" ? this.config.pkgRoot : "";
    return root ? readClientBundleHash(root) : "";
  }
  coordinatorId() {
    const getter = this.config.getCoordinatorSessionId;
    const raw2 = typeof getter === "function" ? getter() : this.config.coordinatorSessionId;
    return typeof raw2 === "string" && raw2.trim() ? raw2.trim() : null;
  }
  /** Ticket columns are process-wide too: the loader aggregates every workspace. */
  busySnapshot() {
    return readBusySnapshot(this.config, this.workspaceDir);
  }
  idle(now) {
    return evaluateIdle(this.busySnapshot(), this.lastActivityAt, this.quietWindowSec, now);
  }
  status() {
    const now = this.now();
    return renderStatus({
      now,
      phase: this.phase,
      tier: this.tier,
      mode: this.mode,
      shellDirty: this.shellDirty,
      clientHash: this.clientHash(),
      quietWindowSec: this.quietWindowSec,
      countdownSec: this.countdownSec,
      enableParts: this.enableParts,
      dryRun: this.dryRun,
      armedAt: this.armedAt,
      countingUntil: this.countingUntil,
      lastActivityAt: this.lastActivityAt,
      busy: this.busySnapshot(),
      plan: this.plan,
      homeDir: this.homeDir,
      runId: this.runId,
      lastError: this.lastError
    });
  }
  activeWorkspaceDir() {
    const getter = this.config.getWorkspaceDir;
    const raw2 = typeof getter === "function" ? getter() : this.workspaceDir;
    return typeof raw2 === "string" && raw2.trim() ? raw2.trim() : this.workspaceDir;
  }
  /** Tier 1: reload every workspace kernel and broadcast the fresh browser bundle. Never kills the host. */
  async hot(mode = "hot") {
    const reloadKernels = typeof this.config.reloadKernels === "function" ? this.config.reloadKernels : void 0;
    const result = await performHotSwap({
      hash: this.clientHash(),
      shellDirty: this.shellDirty,
      mode,
      now: this.now(),
      emit: (event, payload) => this.emitEvent(event, payload),
      reloadKernels
    });
    if (result.ok === true) this.tier = "hot";
    return result;
  }
  async handle(raw2) {
    const requested = typeof raw2.mode === "string" ? raw2.mode.trim().toLowerCase() : "auto";
    const mode = MODES.includes(requested) ? requested : "auto";
    if (mode === "status") return { ...this.status(), mode: "status" };
    if (mode === "cancel") return this.cancel();
    if (mode === "hot") return this.hot("hot");
    if (mode === "restart") return this.arm(raw2, "restart");
    return this.shellDirty ? this.arm(raw2, "auto") : this.hot("auto");
  }
  /** Arm the silent restart (or dry-run it): validate the plan before anything can be killed. */
  arm(raw2, mode) {
    const now = this.now();
    const wsDir = this.activeWorkspaceDir();
    this.mode = mode;
    if (raw2.dryRun === true && (this.phase === "counting" || this.phase === "armed")) {
      return { ...this.status(), ok: false, error: "\u5F53\u524D\u5DF2\u6709\u5012\u8BA1\u65F6\u4E2D\u7684\u771F\u5B9E\u91CD\u542F\uFF0C\u8BF7\u5148 cancel \u518D dryRun" };
    }
    this.quietWindowSec = clampNumber(raw2.quietWindowSec, Number.isFinite(this.quietWindowSec) ? this.quietWindowSec : DEFAULT_QUIET_SEC, 0, 600);
    this.countdownSec = clampNumber(raw2.countdownSec, Number.isFinite(this.countdownSec) ? this.countdownSec : DEFAULT_COUNTDOWN_SEC, 0, 60);
    this.dryRun = raw2.dryRun === true;
    if (Array.isArray(raw2.enableParts)) this.enableParts = cleanPartIds(raw2.enableParts);
    if (this.phase === "counting" || this.phase === "armed") {
      if (this.phase === "counting") this.countingUntil = now + this.countdownSec * 1e3;
      this.publish();
      return { ...this.status(), ok: true, action: "updated" };
    }
    if (this.phase === "restarting") {
      return { ...this.status(), ok: false, action: "restarting", error: "\u9759\u9ED8\u91CD\u542F\u5DF2\u4EA4\u63A5\u5230\u5916\u90E8\u811A\u672C\uFF0C\u62D2\u7EDD\u91CD\u590D\u62C9\u8D77" };
    }
    const plan = buildLaunchPlan(resolveHostFacts(this.config), resolveRestartScript(this.config));
    if (!plan) {
      this.phase = "idle";
      this.lastError = "unsupported-host";
      return { ok: false, tier: "restart", error: "unsupported-host", detail: "\u65E2\u4E0D\u662F\u5B98\u65B9\u684C\u9762\u7AEF\u4E5F\u4E0D\u662F dsh web \u542F\u52A8\uFF0C\u62D2\u7EDD\u91CD\u542F" };
    }
    const validation = validateLaunchPlan(plan);
    if (!validation.ok) {
      this.phase = "idle";
      this.lastError = validation.errors.join("; ");
      return { ok: false, tier: "restart", error: "unsupported-host", errors: validation.errors };
    }
    this.plan = plan;
    this.armedAt = now;
    this.lastActivityAt = now;
    this.countingUntil = null;
    if (this.dryRun) {
      const previewPath = dryRunPath(this.homeDir);
      writeJsonFile(previewPath, writeDryRunPreview({
        plan,
        homeDir: this.homeDir,
        workspaceDir: wsDir,
        coordinatorSessionId: this.coordinatorId(),
        enableParts: this.enableParts,
        now,
        previewPath
      }));
      this.phase = "dry-run";
      this.publish();
      return { ...this.status(), ok: true, tier: "restart", dryRun: true, previewPath, plan };
    }
    writeJsonFile(launchPlanPath(this.homeDir), plan);
    this.phase = "armed";
    this.startTimer();
    this.publish();
    return { ...this.status(), ok: true, tier: "restart", action: "armed" };
  }
  cancel() {
    this.stopTimer();
    const wasActive = this.phase !== "idle";
    this.phase = "idle";
    this.countingUntil = null;
    this.armedAt = null;
    this.tier = null;
    this.lastError = null;
    this.publish();
    return { ...this.status(), ok: true, mode: "cancel", cancelled: wasActive };
  }
  /** Local UI input: during a countdown it pushes the deadline out instead of being ignored. */
  markActivity(atMs) {
    const when = Number.isFinite(atMs) ? Number(atMs) : this.now();
    this.lastActivityAt = Math.max(this.lastActivityAt ?? 0, when);
    if (this.phase === "counting" && this.countdownSec > 0) {
      this.countingUntil = this.now() + this.countdownSec * 1e3;
      this.publish();
    }
    return { ok: true, phase: this.phase, countingUntil: isoOrNull(this.countingUntil) };
  }
  /** One scheduler beat. Exposed so tests drive time without real timers. */
  tick(nowMs) {
    if (this.dryRun) return this.status();
    const now = Number.isFinite(nowMs) ? Number(nowMs) : this.now();
    if (this.phase === "armed") {
      const idle = this.idle(now);
      if (!idle.ok) return { ...this.status(), ok: true, waiting: idle.reasons };
      this.countingUntil = now + this.countdownSec * 1e3;
      this.phase = "counting";
      this.publish();
      return this.countdownSec <= 0 ? this.fire(now) : { ...this.status(), ok: true, action: "counting" };
    }
    if (this.phase === "counting") {
      const idle = this.idle(now);
      if (!idle.ok) {
        this.phase = "armed";
        this.countingUntil = null;
        this.publish();
        return { ...this.status(), ok: true, action: "yield", waiting: idle.reasons };
      }
      if (this.countingUntil !== null && now >= this.countingUntil) return this.fire(now);
    }
    return this.status();
  }
  fire(now) {
    if (this.dryRun) return this.status();
    const plan = this.plan;
    if (!plan) {
      this.phase = "failed";
      this.lastError = "no-plan";
      this.stopTimer();
      return { ...this.status(), ok: false, error: "no-plan" };
    }
    if (this.platform !== "win32") {
      this.phase = "failed";
      this.lastError = "unsupported-platform";
      this.stopTimer();
      return { ...this.status(), ok: false, error: "unsupported-platform", detail: "\u9759\u9ED8\u91CD\u542F\u76EE\u524D\u4EC5\u652F\u6301 Windows \u5BBF\u4E3B" };
    }
    this.runId = `hr-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const outcome = executeSilentRestart({
      plan,
      homeDir: this.homeDir,
      workspaceDir: this.activeWorkspaceDir(),
      coordinatorSessionId: this.coordinatorId(),
      enableParts: this.enableParts,
      runId: this.runId,
      now,
      spawnFn: this.spawnFn
    });
    this.phase = outcome.phase;
    this.countingUntil = null;
    this.lastError = outcome.ok ? null : outcome.detail ?? outcome.error ?? "spawn-failed";
    this.stopTimer();
    this.publish();
    return { ...this.status(), ...outcome };
  }
  startTimer() {
    if (this.timerRunning) return;
    this.timerRunning = true;
    this.timer = this.setIntervalFn(() => this.tick(), TICK_MS);
    this.timer?.unref?.();
  }
  stopTimer() {
    if (!this.timerRunning) return;
    this.timerRunning = false;
    try {
      this.clearIntervalFn(this.timer);
    } catch {
    }
    this.timer = null;
  }
  publish() {
    this.emitEvent("reload.status", { event: "reload.status", ...this.status() });
  }
};

// parts/host-reloader/index.ts
var headerValue2 = (req, name) => {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw2 = headers[key];
    const value = Array.isArray(raw2) ? raw2[0] : raw2;
    return typeof value === "string" ? value.trim() : "";
  }
  return "";
};
var hasHeader = (req, name) => {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted && String(headers[key] ?? "").trim() !== "");
};
function isLoopbackPeer(req) {
  const raw2 = String(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "").trim();
  const addr = raw2.replace(/^::ffff:/i, "").toLowerCase();
  return addr === "127.0.0.1" || addr === "::1";
}
function checkReloadAccess(req) {
  if (!isLoopbackPeer(req)) return { ok: false, reason: "remote-not-loopback" };
  for (const proxy of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
    if (hasHeader(req, proxy)) return { ok: false, reason: `proxy-header:${proxy}` };
  }
  if (headerValue2(req, "x-workbench-reload") !== "1") return { ok: false, reason: "missing-x-workbench-reload" };
  const origin = headerValue2(req, "origin");
  if (origin) {
    if (origin === "null") return { ok: false, reason: "null-origin" };
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return { ok: false, reason: "bad-origin" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "bad-origin" };
    const host = headerValue2(req, "host");
    if (!host || parsed.host.toLowerCase() !== host.toLowerCase()) return { ok: false, reason: "cross-origin" };
  }
  return { ok: true };
}
var sendJson7 = (res, status, body) => {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(JSON.stringify(body ?? null));
};
async function readBody(req) {
  let text3 = "";
  if (req.body !== void 0) {
    text3 = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  } else if (typeof req[Symbol.asyncIterator] === "function") {
    for await (const chunk of req) {
      text3 += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    }
  }
  if (!text3.trim()) return {};
  const parsed = JSON.parse(text3);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}
var methodOf = (req) => String(req?.method ?? "GET").toUpperCase();
function createReloadRoutes(reloader) {
  const stateRoute = (ctx) => {
    const req = ctx.req;
    const res = ctx.res;
    if (methodOf(req) !== "GET") {
      res.setHeader?.("allow", "GET");
      sendJson7(res, 405, { ok: false, error: "method-not-allowed" });
      return;
    }
    sendJson7(res, 200, reloader.status());
  };
  const writeRoute = (fn) => async (ctx) => {
    const req = ctx.req;
    const res = ctx.res;
    if (methodOf(req) !== "POST") {
      res.setHeader?.("allow", "POST");
      sendJson7(res, 405, { ok: false, error: "method-not-allowed" });
      return;
    }
    const gate = checkReloadAccess(req);
    if (!gate.ok) {
      sendJson7(res, 403, { ok: false, error: "forbidden", reason: gate.reason });
      return;
    }
    let body = {};
    try {
      body = await readBody(req);
    } catch {
      sendJson7(res, 400, { ok: false, error: "invalid-json-body" });
      return;
    }
    sendJson7(res, 200, await fn(body));
  };
  return {
    "/reload/state": stateRoute,
    "/reload": writeRoute((body) => reloader.handle(body)),
    "/reload/cancel": writeRoute(() => reloader.cancel()),
    "/reload/activity": writeRoute((body) => {
      const at = Number(body.at);
      return reloader.markActivity(Number.isFinite(at) ? at : void 0);
    })
  };
}
var PARAMETERS = {
  mode: {
    type: "string",
    description: "auto\uFF08\u9ED8\u8BA4\uFF1A99% \u76F4\u63A5\u539F\u5730\u70ED\u6362\u82AF\uFF0C\u4EC5\u5916\u58F3\u53D8\u4E86\u624D\u9759\u9ED8\u91CD\u542F\uFF09| hot | restart | status | cancel",
    required: true
  },
  quietWindowSec: { type: "number", description: "\u7528\u6237\u952E\u9F20\u9759\u9ED8\u7A97\u53E3\u79D2\u6570\uFF08\u9ED8\u8BA4 8\uFF09" },
  countdownSec: { type: "number", description: "\u5224\u5B9A\u5168\u7A7A\u95F2\u540E\u7684\u5012\u8BA1\u65F6\u79D2\u6570\uFF08\u9ED8\u8BA4 5\uFF09" },
  enableParts: { type: "array", description: "\u91CD\u542F\u6062\u590D\u65F6\u8981\u81EA\u52A8\u91CD\u65B0\u542F\u7528\u7684\u96F6\u4EF6 ID \u5217\u8868", items: { type: "string" } },
  dryRun: { type: "boolean", description: "\u53EA\u6821\u9A8C\u542F\u52A8\u8BA1\u5212\u5E76\u5199 dryRun \u9884\u89C8\uFF0C\u7EDD\u4E0D\u771F\u6740\u8FDB\u7A0B/\u771F\u91CD\u542F" }
};
var hostReloaderPart = {
  id: "host-reloader",
  name: "\u53CC\u7A7A\u95F2\u9759\u9ED8\u81EA\u91CD\u542F",
  summary: "99% \u539F\u5730\u70ED\u6362\u82AF + 1% \u5916\u58F3\u53D8\u66F4\u7684\u53CC\u7A7A\u95F2\u9759\u9ED8\u81EA\u91CD\u542F\uFF1A\u6821\u9A8C\u542F\u52A8\u8BA1\u5212\u3001\u7B49\u5168\u5BBF\u4E3B\u7A7A\u95F2\u4E0E\u7528\u6237\u9759\u9ED8\uFF0C\u518D\u4EA4\u7ED9\u72EC\u7ACB\u9632\u62A2\u7126\u70B9\u811A\u672C\u4EA4\u63A5\u7EED\u8FDE\uFF1BdryRun \u53EA\u9884\u89C8\u7EDD\u4E0D\u6740\u8FDB\u7A0B\u3002",
  requires: [],
  provides: ["tool:wb_reload", "route:/reload/state", "route:/reload", "route:/reload/cancel", "route:/reload/activity"],
  standalone: true,
  mount(chassis, env) {
    const hub = env.config.reloadHub;
    const existing = hub?.controller;
    let reloader;
    if (existing && typeof existing.rebindChassis === "function") {
      existing.rebindChassis(chassis);
      reloader = existing;
    } else {
      reloader = new HostReloader({
        workspaceDir: env.workspaceDir,
        homeDir: env.homeDir,
        config: env.config,
        chassis
      });
      if (hub && typeof hub === "object") hub.controller = reloader;
    }
    chassis.contributeState?.("reloadStatus", () => reloader.status());
    chassis.registerTool({
      name: "wb_reload",
      description: "\u5DE5\u4F5C\u53F0\u53CC\u5C42\u70ED\u66F4\u65B0\u4E0E\u9759\u9ED8\u91CD\u542F\uFF1Aauto \u9ED8\u8BA4\u5148\u539F\u5730\u70ED\u6362\u82AF\uFF0C\u53EA\u6709\u9759\u6001\u5916\u58F3\u53D8\u66F4\u624D\u5728\u53CC\u7A7A\u95F2\u540E\u9759\u9ED8\u91CD\u542F\uFF1Bstatus \u67E5\u770B\u5F85\u547D/\u5012\u8BA1\u65F6\uFF0Ccancel \u53D6\u6D88\uFF0CdryRun \u53EA\u6821\u9A8C\u8BA1\u5212\u3002",
      roles: ["coordinator"],
      parameters: PARAMETERS,
      async execute(args) {
        return reloader.handle({
          mode: normalizeReloadMode(args.mode),
          quietWindowSec: typeof args.quietWindowSec === "number" ? args.quietWindowSec : void 0,
          countdownSec: typeof args.countdownSec === "number" ? args.countdownSec : void 0,
          enableParts: Array.isArray(args.enableParts) ? args.enableParts.filter((p) => typeof p === "string") : void 0,
          dryRun: args.dryRun === true
        });
      }
    });
    const routes = createReloadRoutes(reloader);
    chassis.registerRoute?.("/reload/state", routes["/reload/state"], { kind: "exact" });
    chassis.registerRoute?.("/reload", routes["/reload"], { kind: "exact" });
    chassis.registerRoute?.("/reload/cancel", routes["/reload/cancel"], { kind: "exact" });
    chassis.registerRoute?.("/reload/activity", routes["/reload/activity"], { kind: "exact" });
  }
};

// parts/remote-commander/index.ts
import { existsSync as existsSync47, readFileSync as readFileSync32 } from "node:fs";
import { basename as basename9, join as join54 } from "node:path";

// parts/remote-commander/delivery.ts
import { createHmac } from "node:crypto";

// parts/remote-commander/auth.ts
import { basename as basename7, join as join48 } from "node:path";

// parts/remote-commander/store.ts
import { randomBytes as randomBytes2, timingSafeEqual } from "node:crypto";
import { existsSync as existsSync44, mkdirSync as mkdirSync21, readFileSync as readFileSync30, renameSync as renameSync14, rmSync as rmSync9, statSync as statSync16, writeFileSync as writeFileSync19 } from "node:fs";
import { dirname as dirname16, join as join47 } from "node:path";

// parts/remote-commander/store-helpers.ts
var LEGACY_PRIMARY_LIFE_SESSION_ID = "session-23a627cb-6fad-4d2b-9c27-78d54fa9368f";
var DEFAULT_NOTIFY = {
  questions: true,
  qaReviews: true,
  alerts: true,
  restart: true
};
function normalizeLifeSessions(raw2) {
  if (!raw2 || typeof raw2 !== "object" || Array.isArray(raw2)) return void 0;
  const entries = Object.entries(raw2).map(([k, v]) => [k.trim(), typeof v === "string" ? v.trim() : ""]).filter(([k, v]) => k.length > 0 && v.length > 0);
  if (entries.length === 0) return void 0;
  const def = entries.find(([k]) => k === "default")?.[1];
  const legacy = entries.find(([, v]) => v === LEGACY_PRIMARY_LIFE_SESSION_ID)?.[1];
  const picked = def || legacy || entries[entries.length - 1][1];
  return picked ? { default: picked } : void 0;
}
function maskToken(token) {
  const clean2 = token.trim();
  if (!clean2) return "";
  return clean2.length <= 4 ? "\u2022\u2022\u2022\u2022" : `\u2022\u2022\u2022\u2022${clean2.slice(-4)}`;
}
function normalizeTargets(raw2) {
  if (!Array.isArray(raw2)) return [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of raw2) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item;
    const botId = typeof rec.botId === "string" ? rec.botId.trim() : "";
    const targetId = typeof rec.targetId === "string" ? rec.targetId.trim() : "";
    if (!botId || !targetId) continue;
    const key = `${botId}::${targetId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const channel = typeof rec.channel === "string" && rec.channel.trim() ? rec.channel.trim() : void 0;
    const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : void 0;
    const feishuIntake = typeof rec.feishuIntake === "boolean" ? rec.feishuIntake : void 0;
    out.push({
      botId,
      targetId,
      ...channel ? { channel } : {},
      ...label ? { label } : {},
      ...feishuIntake !== void 0 ? { feishuIntake } : {}
    });
  }
  return out;
}
function normalizeNotify(raw2, fallback) {
  const rec = raw2 && typeof raw2 === "object" && !Array.isArray(raw2) ? raw2 : {};
  return {
    questions: typeof rec.questions === "boolean" ? rec.questions : fallback.questions,
    qaReviews: typeof rec.qaReviews === "boolean" ? rec.qaReviews : fallback.qaReviews,
    alerts: typeof rec.alerts === "boolean" ? rec.alerts : fallback.alerts,
    restart: typeof rec.restart === "boolean" ? rec.restart : fallback.restart
  };
}
function normalizeLanPort(raw2) {
  if (raw2 === void 0 || raw2 === null || raw2 === "") return void 0;
  if (typeof raw2 !== "number" || !Number.isInteger(raw2) || raw2 !== 0 && (raw2 < 1024 || raw2 > 65535)) {
    throw new Error("lanPort \u5FC5\u987B\u662F 0 \u6216 1024..65535 \u4E4B\u95F4\u7684\u6574\u6570");
  }
  return raw2;
}

// parts/remote-commander/store.ts
var MAX_DELIVERIES = 20;
var MAX_IDEMPOTENCY = 200;
var IDEMPOTENCY_TTL_MS = 10 * 60 * 1e3;
function pauseFilePath(workspaceDir) {
  return join47(workspaceDir, ".workbench", "paused");
}
function isWorkspacePaused(workspaceDir) {
  try {
    return existsSync44(pauseFilePath(workspaceDir));
  } catch {
    return false;
  }
}
function setWorkspacePaused(workspaceDir, paused, reason = "") {
  const file = pauseFilePath(workspaceDir);
  if (paused) {
    mkdirSync21(dirname16(file), { recursive: true });
    const line = `${(/* @__PURE__ */ new Date()).toISOString()}${reason ? ` ${reason}` : ""}
`;
    writeFileSync19(file, line, "utf8");
    return true;
  }
  try {
    rmSync9(file, { force: true });
  } catch {
  }
  return false;
}
var RemoteConfigStore = class {
  filePath;
  config;
  lastMtimeMs = -1;
  deliveries = [];
  idempotency = /* @__PURE__ */ new Map();
  constructor(homeDir) {
    this.filePath = join47(homeDir, "remote-commander.json");
    this.config = this.loadOrInit();
  }
  syncFromDisk() {
    try {
      if (!existsSync44(this.filePath)) return;
      const mtime = statSync16(this.filePath).mtimeMs;
      if (mtime !== this.lastMtimeMs) this.config = this.loadOrInit();
    } catch {
    }
  }
  loadOrInit() {
    let parsed = {};
    let loadedFromDisk = false;
    if (existsSync44(this.filePath)) {
      try {
        this.lastMtimeMs = statSync16(this.filePath).mtimeMs;
        const raw2 = JSON.parse(readFileSync30(this.filePath, "utf8"));
        if (raw2 && typeof raw2 === "object" && !Array.isArray(raw2)) {
          parsed = raw2;
          loadedFromDisk = true;
        }
      } catch {
        parsed = {};
      }
    }
    const existingToken = typeof parsed.token === "string" ? parsed.token.trim() : "";
    const token = existingToken || randomBytes2(16).toString("hex");
    let webhookUrl = "";
    if (typeof parsed.webhookUrl === "string" && parsed.webhookUrl.trim()) {
      try {
        webhookUrl = validateWebhookUrl(parsed.webhookUrl);
      } catch {
        webhookUrl = "";
      }
    }
    const feishuAllowedSenders = Array.isArray(parsed.feishuAllowedSenders) ? parsed.feishuAllowedSenders.filter((s) => typeof s === "string" && s.trim().length > 0).map((s) => s.trim()) : void 0;
    let lanPort;
    try {
      lanPort = normalizeLanPort(parsed.lanPort);
    } catch {
      lanPort = void 0;
    }
    const errandRoleId = typeof parsed.errandRoleId === "string" && parsed.errandRoleId.trim() ? parsed.errandRoleId.trim() : void 0;
    const lifeSessions = normalizeLifeSessions(parsed.lifeSessions);
    const lastLifeMobileSessionId = typeof parsed.lastLifeMobileSessionId === "string" && parsed.lastLifeMobileSessionId.trim() ? parsed.lastLifeMobileSessionId.trim() : void 0;
    const hadLegacyLifeKeys = Boolean(
      parsed.lifeSessions && typeof parsed.lifeSessions === "object" && !Array.isArray(parsed.lifeSessions) && Object.keys(parsed.lifeSessions).some((k) => k !== "default")
    );
    const cfg = {
      version: 1,
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : false,
      targets: normalizeTargets(parsed.targets),
      webhookUrl,
      webhookSecret: typeof parsed.webhookSecret === "string" ? parsed.webhookSecret : "",
      notify: normalizeNotify(parsed.notify, DEFAULT_NOTIFY),
      token,
      ...feishuAllowedSenders?.length ? { feishuAllowedSenders } : {},
      ...lanPort !== void 0 ? { lanPort } : {},
      ...errandRoleId ? { errandRoleId } : {},
      ...lifeSessions ? { lifeSessions } : {},
      ...lastLifeMobileSessionId ? { lastLifeMobileSessionId } : {},
      updatedAt: typeof parsed.updatedAt === "string" && parsed.updatedAt ? parsed.updatedAt : (/* @__PURE__ */ new Date()).toISOString()
    };
    if (!loadedFromDisk || !existingToken || hadLegacyLifeKeys) {
      this.saveConfig(cfg);
    }
    return cfg;
  }
  saveConfig(cfg) {
    mkdirSync21(dirname16(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync19(tmp, `${JSON.stringify(cfg, null, 2)}
`, "utf8");
    renameSync14(tmp, this.filePath);
    try {
      this.lastMtimeMs = statSync16(this.filePath).mtimeMs;
    } catch {
    }
  }
  getConfig() {
    this.syncFromDisk();
    return {
      ...this.config,
      targets: this.config.targets.map((t) => ({ ...t })),
      notify: { ...this.config.notify },
      ...this.config.feishuAllowedSenders ? { feishuAllowedSenders: [...this.config.feishuAllowedSenders] } : {},
      ...this.config.lifeSessions ? { lifeSessions: { ...this.config.lifeSessions } } : {}
    };
  }
  updateConfig(patch) {
    this.syncFromDisk();
    const cur = this.config;
    let webhookUrl = cur.webhookUrl;
    if (typeof patch.webhookUrl === "string") {
      webhookUrl = validateWebhookUrl(patch.webhookUrl);
    }
    const feishuAllowedSenders = patch.feishuAllowedSenders !== void 0 ? Array.isArray(patch.feishuAllowedSenders) ? patch.feishuAllowedSenders.filter((s) => typeof s === "string" && s.trim().length > 0).map((s) => s.trim()) : void 0 : cur.feishuAllowedSenders;
    const lanPort = patch.lanPort !== void 0 ? normalizeLanPort(patch.lanPort) : cur.lanPort;
    const errandRoleId = patch.errandRoleId !== void 0 ? typeof patch.errandRoleId === "string" && patch.errandRoleId.trim() ? patch.errandRoleId.trim() : void 0 : cur.errandRoleId;
    const next = {
      version: 1,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
      targets: patch.targets !== void 0 ? normalizeTargets(patch.targets) : cur.targets.map((t) => ({ ...t })),
      webhookUrl,
      webhookSecret: typeof patch.webhookSecret === "string" ? patch.webhookSecret.trim() : cur.webhookSecret,
      notify: patch.notify !== void 0 ? normalizeNotify(patch.notify, cur.notify) : { ...cur.notify },
      token: cur.token,
      ...feishuAllowedSenders?.length ? { feishuAllowedSenders } : {},
      ...lanPort !== void 0 ? { lanPort } : {},
      ...errandRoleId ? { errandRoleId } : {},
      ...cur.lifeSessions ? { lifeSessions: { ...cur.lifeSessions } } : {},
      ...cur.lastLifeMobileSessionId ? { lastLifeMobileSessionId: cur.lastLifeMobileSessionId } : {},
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.saveConfig(next);
    this.config = next;
    return this.getConfig();
  }
  getLifeSessionId(_mobileSessionId) {
    this.syncFromDisk();
    return this.config.lifeSessions?.default || "";
  }
  setLifeSessionId(_mobileSessionId, dshSessionId) {
    this.syncFromDisk();
    const sid = dshSessionId.trim();
    if (!sid) return;
    const next = { ...this.config, lifeSessions: { default: sid }, updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    this.saveConfig(next);
    this.config = next;
  }
  getLastLifeMobileSessionId() {
    this.syncFromDisk();
    return this.config.lastLifeMobileSessionId || "";
  }
  setLastLifeMobileSessionId(mobileSessionId) {
    this.syncFromDisk();
    const clean2 = typeof mobileSessionId === "string" ? mobileSessionId.trim() : "";
    if (!clean2 || clean2 === this.config.lastLifeMobileSessionId) return;
    const next = { ...this.config, lastLifeMobileSessionId: clean2, updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    this.saveConfig(next);
    this.config = next;
  }
  revealToken() {
    this.syncFromDisk();
    return this.config.token;
  }
  rotateToken() {
    this.syncFromDisk();
    const token = randomBytes2(16).toString("hex");
    const next = {
      ...this.config,
      token,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    this.saveConfig(next);
    this.config = next;
    return token;
  }
  verifyToken(candidate) {
    this.syncFromDisk();
    const clean2 = candidate.trim();
    const expected = this.config.token;
    if (!clean2 || !expected) return false;
    const a = Buffer.from(clean2, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }
  recordDelivery(item) {
    this.deliveries.unshift(item);
    if (this.deliveries.length > MAX_DELIVERIES) {
      this.deliveries.length = MAX_DELIVERIES;
    }
  }
  getRecentDeliveries() {
    return this.deliveries.map((d) => ({ ...d }));
  }
  getCachedCommand(key) {
    const clean2 = key.trim();
    if (!clean2) return void 0;
    const hit = this.idempotency.get(clean2);
    if (!hit) return void 0;
    if (Date.now() - hit.at > IDEMPOTENCY_TTL_MS) {
      this.idempotency.delete(clean2);
      return void 0;
    }
    return {
      ...hit.result,
      mode: "duplicate"
    };
  }
  rememberCommand(key, result) {
    const clean2 = key.trim();
    if (!clean2) return;
    if (this.idempotency.size >= MAX_IDEMPOTENCY) {
      const oldest = this.idempotency.keys().next().value;
      if (oldest) this.idempotency.delete(oldest);
    }
    this.idempotency.set(clean2, { at: Date.now(), result });
  }
};

// parts/remote-commander/auth.ts
function headerValue3(req, name) {
  const headers = req?.headers ?? {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw2 = headers[key];
    const value = Array.isArray(raw2) ? raw2[0] : raw2;
    return typeof value === "string" ? value.trim() : "";
  }
  return "";
}
function normalizeIp(raw2) {
  return String(raw2 ?? "").trim().replace(/%\S+$/, "").replace(/^::ffff:/i, "").toLowerCase();
}
function isLoopbackPeer2(req) {
  const addr = normalizeIp(req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? "");
  return addr === "127.0.0.1" || addr === "::1";
}
function validateWebhookUrl(raw2) {
  const clean2 = raw2.trim();
  if (!clean2) return "";
  let parsed;
  try {
    parsed = new URL(clean2);
  } catch {
    throw new Error("\u63A8\u9001\u5730\u5740\u683C\u5F0F\u4E0D\u5BF9\uFF0C\u8BF7\u586B\u5199\u4EE5 http:// \u6216 https:// \u5F00\u5934\u7684\u5B8C\u6574\u7F51\u5740\uFF08\u6216\u7559\u7A7A\uFF09\u3002");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("\u63A8\u9001\u5730\u5740\u4EC5\u652F\u6301 http:// \u6216 https:// \u534F\u8BAE\u3002");
  }
  return parsed.toString();
}
function hasProxyHop(req) {
  return ["x-forwarded-for", "x-real-ip", "forwarded"].some((h) => headerValue3(req, h) !== "");
}
function checkSameHostOrigin(req) {
  const origin = headerValue3(req, "origin");
  if (!origin) return true;
  if (origin === "null") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = headerValue3(req, "host");
    return Boolean(host) && parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}
function checkRemoteAccess(req, store, opts = {}) {
  const auth = headerValue3(req, "authorization");
  if (/^Bearer\s+/i.test(auth)) {
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (opts.loopbackOnly && (!isLoopbackPeer2(req) || hasProxyHop(req))) {
      return { ok: false, status: 403, message: "\u51FA\u4E8E\u5B89\u5168\u4FDD\u62A4\uFF0C\u67E5\u770B\u5BC6\u94A5\u6216\u4FEE\u6539\u7CFB\u7EDF\u914D\u7F6E\u53EA\u80FD\u5728\u672C\u673A\u7535\u8111\u64CD\u4F5C\u3002" };
    }
    if (store.verifyToken(token)) return { ok: true, status: 200, message: "ok" };
    return { ok: false, status: 401, message: "\u8BBF\u95EE\u5BC6\u94A5\u4E0D\u5BF9\uFF0C\u8BF7\u5728\u7535\u8111\u7AEF\u300C\u624B\u673A\u9065\u63A7\u300D\u91CC\u590D\u5236\u6700\u65B0\u7684\u5BC6\u94A5\u3002" };
  }
  if (!isLoopbackPeer2(req) || hasProxyHop(req)) {
    return { ok: false, status: 401, message: "\u9700\u8981\u8BBF\u95EE\u5BC6\u94A5\uFF1A\u8BF7\u5728\u624B\u673A\u9875\u9762\u8F93\u5165\u7535\u8111\u5DE5\u4F5C\u53F0\u91CC\u7684\u8BBF\u95EE\u5BC6\u94A5\u3002" };
  }
  if (!checkSameHostOrigin(req)) {
    return { ok: false, status: 403, message: "\u8BF7\u6C42\u6765\u6E90\u4E0D\u5339\u914D\uFF0C\u8BF7\u4ECE\u5DE5\u4F5C\u53F0\u672C\u673A\u9875\u9762\u91CD\u8BD5\u3002" };
  }
  return { ok: true, status: 200, message: "ok" };
}
function sendJson8(res, status, body) {
  res.statusCode = status;
  res.setHeader?.("content-type", "application/json; charset=utf-8");
  res.setHeader?.("cache-control", "no-store");
  res.end?.(JSON.stringify(body ?? null));
}
async function readJsonBody4(req, maxBytes = 2 * 1024 * 1024) {
  let text3 = "";
  if (req.body !== void 0) {
    text3 = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    if (Buffer.byteLength(text3, "utf8") > maxBytes) {
      throw new Error(`\u8BF7\u6C42\u4F53\u8D85\u8FC7\u4E0A\u9650\uFF08${maxBytes} bytes\uFF09`);
    }
  } else if (typeof req?.[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(typeof chunk === "string" ? chunk : chunk);
      total += buf.length;
      if (total > maxBytes) throw new Error(`\u8BF7\u6C42\u4F53\u8D85\u8FC7\u4E0A\u9650\uFF08${maxBytes} bytes\uFF09`);
      chunks.push(buf);
    }
    text3 = Buffer.concat(chunks).toString("utf8");
  }
  if (!text3.trim()) return {};
  const parsed = JSON.parse(text3);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("\u8BF7\u6C42\u5185\u5BB9\u683C\u5F0F\u4E0D\u5BF9\uFF0C\u8BF7\u4F20 JSON \u5BF9\u8C61\u3002");
  }
  return parsed;
}
function readBoardSnapshot(chassis, workspaceDir) {
  const contributions = chassis.getStateContributions?.() ?? {};
  let rawTickets = {};
  let rawQuestions = [];
  try {
    if (typeof contributions.tickets === "function") rawTickets = contributions.tickets() ?? {};
  } catch {
  }
  try {
    if (typeof contributions.questions === "function") rawQuestions = contributions.questions();
  } catch {
  }
  const cols = rawTickets?.columns && typeof rawTickets.columns === "object" ? rawTickets.columns : {};
  const counts = rawTickets?.counts && typeof rawTickets.counts === "object" ? rawTickets.counts : {};
  const backlogList = Array.isArray(cols.backlog) ? cols.backlog : [];
  const inProgressList = Array.isArray(cols.inProgress) ? cols.inProgress : [];
  const inReviewList = Array.isArray(cols.inReview) ? cols.inReview : [];
  const doneList = Array.isArray(cols.done) ? cols.done : [];
  const held = backlogList.filter((t) => t && typeof t === "object" && t.held === true).length;
  const busyWorkers = inProgressList.filter(
    (t) => Boolean(t && typeof t === "object" && t.workerSessionId)
  ).length;
  const questions = Array.isArray(rawQuestions) ? rawQuestions.filter((q) => Boolean(q && typeof q === "object")).map((q) => ({
    questionId: String(q.questionId || q.eventId || ""),
    topic: typeof q.topic === "string" ? q.topic : void 0,
    question: String(q.question || ""),
    options: Array.isArray(q.options) ? q.options.filter((o) => typeof o === "string") : [],
    ticketId: typeof q.ticketId === "string" ? q.ticketId : void 0
  })).filter((q) => q.questionId && q.question) : [];
  return {
    inProgress: typeof counts.inProgress === "number" ? counts.inProgress : inProgressList.length,
    inReview: typeof counts.inReview === "number" ? counts.inReview : inReviewList.length,
    backlog: typeof counts.backlog === "number" ? counts.backlog : backlogList.length,
    held,
    done: typeof counts.done === "number" ? counts.done : doneList.length,
    paused: isWorkspacePaused(workspaceDir),
    busyWorkers,
    questions,
    workspaceName: basename7(workspaceDir) || workspaceDir
  };
}
function buildPublicState(deps) {
  const cfg = deps.store.getConfig();
  const apiBase = (deps.getApiBase() || "/api/workbench-v2").replace(/\/+$/, "");
  const im = deps.getDshIm?.();
  const allEvents = deps.chassis.timeline?.readAll?.() ?? [];
  const latestSeq = allEvents.length > 0 ? allEvents[allEvents.length - 1].seq : 0;
  let mobileSlice = {};
  try {
    const contrib = deps.chassis.getStateContributions?.()?.mobileCompanion;
    const raw2 = typeof contrib === "function" ? contrib() : void 0;
    if (raw2 && typeof raw2 === "object" && !Array.isArray(raw2)) mobileSlice = raw2;
  } catch {
  }
  const candidateUrls = Array.isArray(mobileSlice.candidateUrls) ? mobileSlice.candidateUrls : [];
  const primaryLanRemote = mobileSlice.lanListening === true && typeof candidateUrls[0] === "string" ? candidateUrls[0].replace(/\/+$/, "") : "";
  return {
    contractVersion: 2,
    enabled: cfg.enabled,
    paused: isWorkspacePaused(deps.workspaceDir),
    imAvailable: Boolean(im && (typeof im.send === "function" || typeof im.listBots === "function")),
    targets: cfg.targets,
    webhookUrl: cfg.webhookUrl,
    hasWebhookSecret: Boolean(cfg.webhookSecret),
    notify: cfg.notify,
    hasToken: Boolean(cfg.token),
    tokenHint: maskToken(cfg.token),
    ...cfg.lanPort !== void 0 ? { lanPort: cfg.lanPort } : {},
    errandRoleId: cfg.errandRoleId || "worker.errand",
    latestSeq,
    ...mobileSlice,
    recentDeliveries: deps.store.getRecentDeliveries(),
    feishuActiveBots: deps.feishuIntake.activeBots(),
    commandEndpoint: `${apiBase}/remote/command`,
    mobileUiUrl: `${apiBase}/remote/ui`,
    lanMobileUiUrl: primaryLanRemote ? `${primaryLanRemote}/ui` : "",
    guideEndpoint: `${apiBase}/remote/guide`,
    globalPartsDir: join48(deps.homeDir, "parts"),
    quickExamples: ["\u8FDB\u5EA6", "1", "\u65B0\u5EFA\uFF1A\u628A\u786E\u8BA4\u6309\u94AE\u6539\u6210\u7EFF\u8272", "\u6682\u505C", "\u7EE7\u7EED", "\u91CD\u542F"],
    updatedAt: cfg.updatedAt
  };
}

// parts/remote-commander/types.ts
var CHANNEL_LABELS = {
  weixin: "\u5FAE\u4FE1",
  wechat: "\u5FAE\u4FE1",
  qq: "QQ",
  feishu: "\u98DE\u4E66",
  lark: "\u98DE\u4E66",
  wecom: "\u4F01\u4E1A\u5FAE\u4FE1",
  dingtalk: "\u9489\u9489",
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
  whatsapp: "WhatsApp",
  matrix: "Matrix"
};
function channelLabelOf(raw2) {
  const key = typeof raw2 === "string" ? raw2.trim().toLowerCase() : "";
  return key && CHANNEL_LABELS[key] || (key || "\u804A\u5929\u673A\u5668\u4EBA");
}

// parts/remote-commander/formatter.ts
function clipText2(raw2, max = 160) {
  const flat = String(raw2 ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}\u2026`;
}
function formatFriendlyError(err, channel) {
  const code = err && typeof err === "object" && typeof err.code === "string" ? err.code : "";
  const raw2 = err instanceof Error ? err.message : String(err ?? "");
  const text3 = `${code} ${raw2}`.toLowerCase();
  const chName = channelLabelOf(channel);
  if (text3.includes("ret=-2") || text3.includes("prepare failed") || text3.includes("context_token")) {
    return {
      message: `${chName}\u4E3B\u52A8\u53D1\u9001\u88AB\u5E73\u53F0\u62E6\u622A`,
      hint: `\u8BF7\u5148\u6253\u5F00\u624B\u673A${chName}\uFF0C\u7ED9\u673A\u5668\u4EBA\u968F\u4FBF\u53D1\u4E00\u53E5\u8BDD\uFF08\u6BD4\u5982\u300C\u5728\u5417\u300D\uFF09\uFF0C\u7136\u540E\u518D\u70B9\u300C\u53D1\u6D4B\u8BD5\u6D88\u606F\u300D\u3002`
    };
  }
  if (text3.includes("bot-not-connected") || text3.includes("not connected") || text3.includes("offline")) {
    return {
      message: `${chName}\u673A\u5668\u4EBA\u5F53\u524D\u79BB\u7EBF`,
      hint: `\u8BF7\u5728 DSH \u5DE6\u4E0A\u89D2\u6216\u300C\u8BBE\u7F6E \u2192 IM \u673A\u5668\u4EBA\u300D\u786E\u8BA4\u8BE5${chName}\u673A\u5668\u4EBA\u5DF2\u626B\u7801\u767B\u5F55\u4E14\u663E\u793A\u5728\u7EBF\u3002`
    };
  }
  if (text3.includes("unknown-bot") || text3.includes("unknown-target")) {
    return {
      message: `\u627E\u4E0D\u5230\u5BF9\u5E94\u7684${chName}\u8054\u7CFB\u4EBA\u6216\u673A\u5668\u4EBA`,
      hint: "\u53EF\u80FD\u88AB\u5220\u6389\u6216\u91CD\u65B0\u914D\u5BF9\u8FC7\uFF0C\u8BF7\u70B9\u51FB\u300C\u5237\u65B0\u673A\u5668\u4EBA\u300D\u540E\u91CD\u65B0\u52FE\u9009\u76EE\u6807\u3002"
    };
  }
  if (text3.includes("target-rejected") || text3.includes("invalid-target")) {
    return {
      message: `${chName}\u76EE\u6807\u7F16\u53F7\u4E0D\u5BF9\u6216\u6CA1\u6709\u53D1\u8A00\u6743\u9650`,
      hint: "\u5EFA\u8BAE\u5728 IM \u8BBE\u7F6E\u9875\u5148\u70B9\u300C\u6D4B\u8BD5\u300D\u901A\u8FC7\u540E\uFF0C\u518D\u56DE\u5230\u5DE5\u4F5C\u53F0\u52FE\u9009\u3002"
    };
  }
  if (text3.includes("timeout") || text3.includes("abort")) {
    return {
      message: `${chName}\u53D1\u9001\u8D85\u65F6`,
      hint: "\u8BF7\u68C0\u67E5\u7535\u8111\u7F51\u7EDC\u662F\u5426\u6B63\u5E38\u540E\u91CD\u8BD5\u3002"
    };
  }
  return {
    message: `${chName}\u6D88\u606F\u6682\u672A\u9001\u8FBE`,
    hint: "\u8BF7\u786E\u8BA4\u673A\u5668\u4EBA\u5728\u7EBF\u4E14\u6700\u8FD1\u66FE\u7ED9\u673A\u5668\u4EBA\u53D1\u8FC7\u6D88\u606F\u3002"
  };
}
function formatHelpCard() {
  return [
    "\u{1F4F1} DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0\u624B\u673A\u6307\u4EE4\u901F\u67E5\uFF08\u76F4\u63A5\u53D1\u4EBA\u8BDD\u5C31\u884C\uFF09\uFF1A",
    "\u2022 \u8FDB\u5EA6 \u2014\u2014 \u770B\u770B\u8FD8\u6709\u51E0\u4E2A\u4EFB\u52A1\u5728\u505A\u3001\u6709\u6CA1\u6709\u9700\u8981\u4F60\u62CD\u677F\u7684\u4E8B",
    "\u2022 1 \u6216 2 \u2014\u2014 \u53EA\u6709\u4E00\u4E2A\u5F85\u62CD\u677F\u95EE\u9898\u65F6\uFF0C\u76F4\u63A5\u56DE\u6570\u5B57\u5373\u53EF\u62CD\u677F",
    "\u2022 \u65B0\u5EFA\uFF1A\u628A\u6309\u94AE\u8C03\u5927 \u2014\u2014 \u8BB0\u4E00\u4E2A\u65B0\u9700\u6C42\u6216\u5F85\u529E",
    "\u2022 \u6682\u505C / \u7EE7\u7EED \u2014\u2014 \u6682\u505C\u6216\u6062\u590D\u81EA\u52A8\u5F80\u4E0B\u6D3E\u5355",
    "\u2022 \u91CD\u542F \u2014\u2014 \u7B49\u5927\u5BB6\u624B\u5934\u7A7A\u95F2\u540E\u65E0\u6253\u6270\u91CD\u542F",
    "\u2022 \u4E3B\u63A7\u8F6C\u751F \u2014\u2014 \u6362\u5168\u65B0\u5E72\u51C0\u4E3B\u63A7\u4F1A\u8BDD\uFF08\u81EA\u52A8\u4ECE\u78C1\u76D8\u7EE7\u627F\u84DD\u56FE\u4E0E\u5DE5\u5355\uFF09",
    "\u2022 \u5176\u4ED6\u4EFB\u4F55\u8BDD \u2014\u2014 \u76F4\u63A5\u8F6C\u8FBE\u7ED9\u4E3B\u63A7 AI\uFF0C\u50CF\u5E73\u65F6\u8BB8\u613F\u4E00\u6837\u5B89\u6392\u4EFB\u52A1"
  ].join("\n");
}
function formatStatusCard(snap) {
  const stateTag = snap.paused ? "\u23F8 \u81EA\u52A8\u6D3E\u5355\u5DF2\u6682\u505C" : "\u25B6 \u81EA\u52A8\u8FD0\u884C\u4E2D";
  const lines = [
    `\u{1F4CA} ${snap.workspaceName || "DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0"} \xB7 ${stateTag}`,
    `\u2022 \u6B63\u5728\u5E72\u6D3B\uFF1A${snap.inProgress} \u4E2A\uFF08\u6D3B\u8DC3\u4EE3\u7406 ${snap.busyWorkers} \u4E2A\uFF09`,
    `\u2022 \u7B49\u9A8C\u6536\uFF1A${snap.inReview} \u4E2A`,
    `\u2022 \u6392\u961F\u4E2D\uFF1A${snap.backlog} \u4E2A${snap.held > 0 ? `\uFF08\u542B\u6682\u5B58 ${snap.held} \u4E2A\uFF09` : ""}`,
    `\u2022 \u5DF2\u5B8C\u6210\uFF1A${snap.done} \u4E2A`
  ];
  if (snap.questions.length > 0) {
    lines.push("");
    lines.push(`\u{1F514} \u6709 ${snap.questions.length} \u4E2A\u95EE\u9898\u9700\u8981\u4F60\u62CD\u677F\uFF1A`);
    snap.questions.slice(0, 5).forEach((q, idx) => {
      lines.push(`${idx + 1}. ${clipText2(q.question, 90)}`);
      if (q.options.length > 0) {
        lines.push(`   \u9009\u9879\uFF1A${q.options.map((o, i) => `[${i + 1}] ${clipText2(o, 36)}`).join("  ")}`);
      }
    });
    if (snap.questions.length === 1) {
      lines.push("\u{1F449} \u76F4\u63A5\u56DE\u590D\u6570\u5B57 1 / 2 \u6216\u6253\u5B57\u544A\u8BC9\u6211\u4F60\u7684\u51B3\u5B9A\u5C31\u884C\u3002");
    } else {
      lines.push("\u{1F449} \u8BF7\u56DE\u590D\u300C1 \u90092\u300D\u6216\u300C1 \u4F60\u7684\u60F3\u6CD5\u300D\u6307\u5B9A\u8981\u62CD\u677F\u54EA\u4E00\u9898\u3002");
    }
  } else {
    lines.push("");
    lines.push("\u2705 \u76EE\u524D\u6CA1\u6709\u5361\u4F4F\u9700\u8981\u4F60\u62CD\u677F\u7684\u95EE\u9898\u3002\u60F3\u52A0\u4EFB\u52A1\u53EF\u76F4\u63A5\u53D1\u300C\u65B0\u5EFA\uFF1A\u4F60\u7684\u60F3\u6CD5\u300D\u3002");
  }
  return lines.join("\n");
}
function formatQuestionCard(q, index = 1, total = 1) {
  const lines = [`\u{1F4CC} \u9700\u8981\u4F60\u62CD\u677F${q.ticketId ? `\uFF08${q.ticketId}\uFF09` : ""}`];
  lines.push(clipText2(q.question, 220));
  if (q.options.length > 0) {
    lines.push("");
    q.options.forEach((opt, i) => {
      lines.push(`${i + 1}. ${clipText2(opt, 80)}`);
    });
  }
  lines.push("");
  if (total <= 1) {
    lines.push(
      q.options.length > 0 ? "\u{1F449} \u76F4\u63A5\u56DE\u590D\u6570\u5B57\uFF08\u6BD4\u5982 1\uFF09\u5C31\u80FD\u62CD\u677F\uFF0C\u4E5F\u53EF\u4EE5\u76F4\u63A5\u6253\u5B57\u8BF4\u4F60\u7684\u60F3\u6CD5\u3002" : "\u{1F449} \u76F4\u63A5\u56DE\u590D\u4F60\u7684\u51B3\u5B9A\u5C31\u884C\uFF0CAI \u6536\u5230\u540E\u4F1A\u81EA\u52A8\u7EE7\u7EED\u5E72\u6D3B\u3002"
    );
  } else {
    lines.push(
      `\u{1F449} \u5F53\u524D\u5171\u6709 ${total} \u4E2A\u5F85\u62CD\u677F\u95EE\u9898\uFF0C\u8FD9\u662F\u7B2C ${index} \u4E2A\uFF1B\u8BF7\u56DE\u590D\u300C${index} \u90091\u300D\u6216\u300C${index} \u4F60\u7684\u51B3\u5B9A\u300D\u3002`
    );
  }
  return lines.join("\n");
}
function formatQaReviewCard(payload) {
  const ticketId = typeof payload.ticketId === "string" && payload.ticketId ? payload.ticketId : "\u5F53\u524D\u4EFB\u52A1";
  const verdict = String(payload.verdict || "").toLowerCase();
  const report = clipText2(payload.report, 180);
  if (verdict === "pass") {
    return [
      `\u2705 \u4EFB\u52A1\u5B8C\u6210\uFF08${ticketId}\uFF09`,
      report ? `\u9A8C\u6536\u8BF4\u660E\uFF1A${report}` : "\u9ED1\u76D2\u5B9E\u6D4B\u5DF2\u901A\u8FC7\uFF0C\u4EE3\u7801\u5DF2\u5B89\u5168\u5408\u5E76\u3002",
      "\u{1F449} \u56DE\u590D\u300C\u8FDB\u5EA6\u300D\u53EF\u770B\u5168\u5C40\u770B\u677F\u3002"
    ].join("\n");
  }
  const missing = Array.isArray(payload.missingBlocks) && payload.missingBlocks.length > 0 ? `\u7F3A\u53E3\uFF1A${payload.missingBlocks.map((m) => clipText2(m, 50)).join("\uFF1B")}` : "";
  return [
    `\u{1F501} \u9A8C\u6536\u672A\u901A\u8FC7\uFF0C\u5DF2\u6253\u56DE\u4FEE\u6539\uFF08${ticketId}\uFF09`,
    missing || (report ? `\u539F\u56E0\uFF1A${report}` : "\u6267\u884C\u4EE3\u7406\u6B63\u5728\u6839\u636E\u9A8C\u6536\u610F\u89C1\u7EE7\u7EED\u4FEE\u6539\u3002")
  ].join("\n");
}
function formatAlertCard(kind, payload) {
  const ticketId = typeof payload.ticketId === "string" && payload.ticketId ? payload.ticketId : "";
  const prefix = ticketId ? `\uFF08${ticketId}\uFF09` : "";
  if (kind === "worktree.conflict") {
    return [
      `\u26A0\uFE0F \u4EE3\u7801\u5408\u5E76\u9047\u5230\u51B2\u7A81${prefix}`,
      clipText2(payload.reason || payload.summary || "\u4E24\u4E2A\u4EFB\u52A1\u6539\u5230\u4E86\u540C\u4E00\u5904\u6587\u4EF6\uFF0C\u4E3B\u63A7\u6B63\u5728\u534F\u8C03\u5904\u7406\u3002", 160),
      "\u{1F449} \u82E5\u5E0C\u671B\u5148\u505C\u4E0B\u770B\u4E00\u773C\uFF0C\u53EF\u56DE\u590D\u300C\u6682\u505C\u300D\u3002"
    ].join("\n");
  }
  if (kind === "ticket.reworked") {
    const reason = clipText2(payload.reason, 160);
    return [
      `\u26A0\uFE0F \u4EFB\u52A1\u591A\u6B21\u8FD4\u5DE5\u63D0\u9192${prefix}`,
      reason ? `\u539F\u56E0\uFF1A${reason}` : "\u8BE5\u4EFB\u52A1\u5DF2\u8FDE\u7EED\u6253\u56DE\u4FEE\u6539\uFF0C\u5EFA\u8BAE\u5173\u6CE8\u8FDB\u5C55\u6216\u8865\u5145\u8981\u6C42\u3002"
    ].join("\n");
  }
  return [
    `\u26A0\uFE0F \u4EE3\u7406\u8FD0\u884C\u51FA\u73B0\u5F02\u5E38${prefix}`,
    clipText2(payload.message || payload.detail || payload.error || payload.reason || payload.summary || "\u4EFB\u52A1\u6267\u884C\u610F\u5916\u4E2D\u65AD\u3002", 160),
    "\u{1F449} \u53EF\u56DE\u590D\u300C\u8FDB\u5EA6\u300D\u67E5\u770B\u73B0\u72B6\uFF0C\u6216\u300C\u7EE7\u7EED\u300D\u5C1D\u8BD5\u6062\u590D\u3002"
  ].join("\n");
}
function formatRestartCard(payload) {
  const apiBase = typeof payload.apiBase === "string" ? payload.apiBase : "";
  let portHint = "";
  if (apiBase) {
    try {
      const port = new URL(apiBase).port;
      if (port) portHint = `\uFF08\u7AEF\u53E3 ${port}\uFF09`;
    } catch {
    }
  }
  return `\u{1F7E2} \u91CD\u542F\u5B8C\u6210${portHint}\uFF0C\u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0\u5DF2\u6062\u590D\u6B63\u5E38\uFF0C\u53EF\u4EE5\u7EE7\u7EED\u7ED9 AI \u5B89\u6392\u4EFB\u52A1\u3002`;
}
function formatTestCard(workspaceName) {
  return [
    `\u{1F44B} \u6765\u81EA\u300C${workspaceName || "DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0"}\u300D\u7684\u6D4B\u8BD5\u6D88\u606F\uFF01`,
    "\u5982\u679C\u4F60\u770B\u5230\u8FD9\u53E5\u8BDD\uFF0C\u8BF4\u660E\u7535\u8111\u7AEF\u5DF2\u7ECF\u80FD\u4E3B\u52A8\u7ED9\u624B\u673A\u53D1\u6D88\u606F\u4E86\u3002",
    "\u8BD5\u8BD5\u56DE\u590D\u300C\u8FDB\u5EA6\u300D\u6216\u300C\u5E2E\u52A9\u300D\uFF08\u6CE8\u610F\uFF1A\u5FAE\u4FE1/QQ \u9700\u628A\u804A\u5929\u7ED1\u5B9A\u5230\u4E3B\u63A7\u4F1A\u8BDD\u624D\u80FD\u76F4\u63A5\u6536\u56DE\u590D\uFF09\u3002"
  ].join("\n");
}

// parts/remote-commander/delivery.ts
async function discoverImChannels(getDshIm) {
  const im = getDshIm?.();
  if (!im || typeof im.listBots !== "function") {
    return {
      available: false,
      stage: "no-plugin",
      headline: "\u672A\u68C0\u6D4B\u5230 dsh-im \u793A\u8303\u6559\u5177\uFF08\u5B8C\u5168\u4E0D\u5F71\u54CD\u4F7F\u7528\u5176\u4ED6\u9065\u63A7\u65B9\u5F0F\uFF09",
      steps: [
        "1. dsh-im \u53EA\u662F\u53EF\u9009\u5185\u7F6E\u53C2\u8003\u4F8B\u7A0B\uFF1B\u4E0D\u88C5\u5B83\u4E5F\u80FD\u76F4\u63A5\u7528\u300C\u544A\u8BC9 AI \u5E2E\u4F60\u63A5\u300D\u300C\u81EA\u5E26\u624B\u673A\u7F51\u9875\u300D\u6216\u5355\u6587\u4EF6\u9002\u914D\u5668\u63A5\u5165\u4EFB\u4F55\u8F6F\u4EF6\u3002",
        "2. \u5982\u60F3\u76F4\u63A5\u7528\u73B0\u6210\u5FAE\u4FE1 / QQ / \u98DE\u4E66\u673A\u5668\u4EBA\uFF0C\u5728 DSH\u300C\u8BBE\u7F6E \u2192 \u63D2\u4EF6\u300D\u542F\u7528 @xmanrui/dsh-im \u540E\u70B9\u300C\u5237\u65B0\u673A\u5668\u4EBA\u300D\u5373\u53EF\u3002"
      ],
      bots: []
    };
  }
  let rawBots = [];
  try {
    rawBots = await im.listBots() ?? [];
  } catch {
    rawBots = [];
  }
  const supportsBind = typeof im.bindSession === "function";
  const bots = [];
  for (const b of rawBots) {
    const botId = String(b?.botId || b?.id || "").trim();
    if (!botId) continue;
    let channel = String(b?.channel || "").trim();
    let connected = b?.connected !== void 0 ? Boolean(b.connected) : b?.status === "online" || b?.status === "connected";
    let fingerprint = "";
    let caps = [];
    let botName = String(b?.name || "").trim();
    if (typeof im.describeBot === "function") {
      try {
        const desc = await im.describeBot(botId);
        if (desc?.channel) channel = desc.channel;
        if (typeof desc?.connected === "boolean") connected = desc.connected;
        if (desc?.account?.fingerprint) fingerprint = desc.account.fingerprint;
        if (!botName && desc?.account?.name) botName = desc.account.name;
        if (Array.isArray(desc?.capabilities)) caps = desc.capabilities;
      } catch {
      }
    }
    let rawTargets = [];
    if (typeof im.listTargets === "function") {
      try {
        rawTargets = await im.listTargets(botId) ?? [];
      } catch {
        rawTargets = [];
      }
    }
    const targets = [];
    for (const t of rawTargets) {
      const targetId = String(t?.targetId || t?.id || "").trim();
      if (!targetId) continue;
      targets.push({
        targetId,
        name: String(t?.name || targetId),
        kind: String(t?.kind || "dm"),
        sessionSyncEnabled: Boolean(t?.sessionSync?.enabled),
        sessionSyncState: String(t?.sessionSync?.state || "off")
      });
    }
    bots.push({
      botId,
      channel: channel || "im",
      channelLabel: channelLabelOf(channel),
      name: botName || `${channelLabelOf(channel)}\u673A\u5668\u4EBA`,
      connected,
      supportsBind,
      supportsFeishuIntake: Boolean(fingerprint) && typeof im.consumeInbound === "function" && typeof im.replyChecked === "function" && caps.includes("exclusive-text-consumer") && caps.includes("reply-text-checked"),
      fingerprint,
      targets
    });
  }
  if (bots.length === 0) {
    return {
      available: true,
      stage: "no-bot",
      headline: "\u8FD8\u6CA1\u6709\u7ED1\u5B9A\u5FAE\u4FE1 / QQ / \u98DE\u4E66\u673A\u5668\u4EBA",
      steps: [
        "1. \u70B9\u5F00 DSH\u300C\u8BBE\u7F6E \u2192 IM \u673A\u5668\u4EBA\u300D\uFF0C\u6309\u63D0\u793A\u626B\u7801\u6DFB\u52A0\u4E00\u4E2A\u5FAE\u4FE1\u6216 QQ \u673A\u5668\u4EBA\u3002",
        "2. \u7528\u624B\u673A\u5728\u5FAE\u4FE1/QQ \u91CC\u5148\u7ED9\u90A3\u4E2A\u673A\u5668\u4EBA\u53D1\u4E00\u53E5\u300C\u4F60\u597D\u300D\u3002",
        "3. \u56DE\u5230\u8FD9\u91CC\u70B9\u300C\u5237\u65B0\u673A\u5668\u4EBA\u300D\uFF0C\u52FE\u9009\u4F60\u8981\u6536\u6D88\u606F\u7684\u804A\u5929\u5373\u53EF\u3002"
      ],
      bots: []
    };
  }
  const totalTargets = bots.reduce((sum, bot) => sum + bot.targets.length, 0);
  if (totalTargets === 0) {
    return {
      available: true,
      stage: "no-target",
      headline: "\u673A\u5668\u4EBA\u5DF2\u4E0A\u7EBF\uFF0C\u8FD8\u5DEE\u6700\u540E\u4E00\u6B65\uFF1A\u544A\u8BC9\u5DE5\u4F5C\u53F0\u628A\u901A\u77E5\u53D1\u7ED9\u8C01",
      steps: [
        "1. \u5148\u6253\u5F00\u4F60\u7684\u5FAE\u4FE1/QQ\uFF0C\u7ED9\u521A\u624D\u90A3\u4E2A\u673A\u5668\u4EBA\u53D1\u4E00\u53E5\u300C\u5728\u5417\u300D\u3002",
        "2. \u5728\u300C\u8BBE\u7F6E \u2192 IM \u673A\u5668\u4EBA \u2192 \u76EE\u6807\u300D\u91CC\u70B9\u300C\u65B0\u5EFA\u76EE\u6807\u300D\u5E76\u4FDD\u5B58\u4F60\u7684\u5FAE\u4FE1\u53F7/QQ \u53F7\u3002",
        "3. \u56DE\u5230\u8FD9\u91CC\u70B9\u300C\u5237\u65B0\u673A\u5668\u4EBA\u300D\uFF0C\u52FE\u9009\u4F60\u7684\u804A\u5929\u5E76\u70B9\u300C\u53D1\u6D4B\u8BD5\u6D88\u606F\u300D\u3002"
      ],
      bots
    };
  }
  return {
    available: true,
    stage: "ready",
    headline: `\u5DF2\u68C0\u6D4B\u5230 ${bots.length} \u4E2A\u673A\u5668\u4EBA\u3001${totalTargets} \u4E2A\u53EF\u63A5\u6536\u901A\u77E5\u7684\u8054\u7CFB\u4EBA`,
    steps: ["\u52FE\u9009\u4F60\u60F3\u63A5\u6536\u63D0\u9192\u7684\u804A\u5929\uFF0C\u70B9\u300C\u53D1\u6D4B\u8BD5\u6D88\u606F\u300D\u9A8C\u8BC1\u4E00\u4E0B\u5C31\u80FD\u7528\u5566\u3002"],
    bots
  };
}
async function bindChatToSession(getDshIm, botId, targetId, sessionId) {
  const im = getDshIm?.();
  if (!im) {
    return { ok: false, message: "\u6682\u672A\u68C0\u6D4B\u5230 IM \u673A\u5668\u4EBA\u670D\u52A1\uFF0C\u8BF7\u786E\u8BA4\u5DF2\u5F00\u542F dsh-im \u63D2\u4EF6\u3002" };
  }
  if (!sessionId.trim()) {
    return { ok: false, message: "\u5F53\u524D\u5DE5\u4F5C\u533A\u8FD8\u6CA1\u7ED1\u5B9A\u4E3B\u63A7\u5BF9\u8BDD\uFF0C\u8BF7\u5148\u5728 DSH \u91CC\u70B9\u300C\u8BA9\u5DE5\u4F5C\u53F0\u63A5\u7BA1\u9879\u76EE\u300D\u3002" };
  }
  if (typeof im.bindSession !== "function") {
    return {
      ok: false,
      message: "\u5F53\u524D\u804A\u5929\u901A\u9053\u4E0D\u652F\u6301\u4E00\u952E\u81EA\u52A8\u7ED1\u5B9A\uFF0C\u8BF7\u76F4\u63A5\u5728\u624B\u673A\u804A\u5929\u91CC\u53D1\u9001 /session \u547D\u4EE4\u5207\u6362\u5230\u5F53\u524D\u9879\u76EE\u4F1A\u8BDD\u3002"
    };
  }
  try {
    await im.bindSession(botId, targetId, sessionId);
    if (typeof im.setSessionSync === "function") {
      try {
        await im.setSessionSync(botId, targetId, true);
      } catch {
      }
    }
    return { ok: true, message: "\u7ED1\u5B9A\u6210\u529F\uFF01\u73B0\u5728\u624B\u673A\u4E0A\u53D1\u6765\u7684\u6D88\u606F\u4F1A\u76F4\u63A5\u9001\u7ED9\u5F53\u524D\u5DE5\u4F5C\u533A\u4E3B\u63A7 AI\u3002" };
  } catch (err) {
    const friendly = formatFriendlyError(err);
    return { ok: false, message: `${friendly.message}\u3002${friendly.hint}` };
  }
}
var RemoteDispatcher = class {
  store;
  getDshIm;
  fetchImpl;
  onNotify;
  recentKeys = /* @__PURE__ */ new Map();
  constructor(opts) {
    this.store = opts.store;
    this.getDshIm = opts.getDshIm;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.onNotify = opts.onNotify;
  }
  async notify(opts) {
    const cfg = this.store.getConfig();
    if (!opts.force && !cfg.enabled) {
      return { sentCount: 0, failedCount: 0, broadcasted: false };
    }
    if (!opts.force && opts.dedupeKey) {
      const now = Date.now();
      const prev = this.recentKeys.get(opts.dedupeKey) ?? 0;
      if (now - prev < 3e3) return { sentCount: 0, failedCount: 0, broadcasted: false };
      this.recentKeys.set(opts.dedupeKey, now);
      if (this.recentKeys.size > 100) {
        const first = this.recentKeys.keys().next().value;
        if (first) this.recentKeys.delete(first);
      }
    }
    try {
      this.onNotify?.({
        kind: opts.kind,
        text: opts.text,
        payload: opts.payload ?? {},
        at: (/* @__PURE__ */ new Date()).toISOString(),
        force: Boolean(opts.force)
      });
    } catch {
    }
    const targets = opts.targets ?? cfg.targets;
    const im = this.getDshIm?.();
    let sentCount = 0;
    let failedCount = 0;
    for (const t of targets) {
      const ch = channelLabelOf(t.channel);
      const label = t.label || t.targetId;
      if (!im || typeof im.send !== "function") {
        failedCount += 1;
        this.store.recordDelivery({
          at: (/* @__PURE__ */ new Date()).toISOString(),
          kind: opts.kind,
          channel: ch,
          target: label,
          ok: false,
          summary: `${ch}\u63D2\u4EF6\u672A\u5C31\u7EEA\uFF0C\u6682\u672A\u53D1\u51FA`,
          hint: "\u8BF7\u786E\u8BA4\u5DF2\u542F\u7528 dsh-im \u5E76\u91CD\u65B0\u52A0\u8F7D\u3002"
        });
        continue;
      }
      try {
        await im.send(t.botId, t.targetId, opts.text, { format: "plain" });
        sentCount += 1;
        this.store.recordDelivery({
          at: (/* @__PURE__ */ new Date()).toISOString(),
          kind: opts.kind,
          channel: ch,
          target: label,
          ok: true,
          summary: `\u5DF2\u53D1\u9001\u5230 ${ch}\uFF08${label}\uFF09`
        });
      } catch (err) {
        failedCount += 1;
        const friendly = formatFriendlyError(err, t.channel);
        this.store.recordDelivery({
          at: (/* @__PURE__ */ new Date()).toISOString(),
          kind: opts.kind,
          channel: ch,
          target: label,
          ok: false,
          summary: friendly.message,
          hint: friendly.hint
        });
      }
    }
    if (cfg.webhookUrl && typeof this.fetchImpl === "function") {
      try {
        const safeUrl = validateWebhookUrl(cfg.webhookUrl);
        const body = JSON.stringify({
          event: opts.kind,
          text: opts.text,
          payload: opts.payload ?? {},
          at: (/* @__PURE__ */ new Date()).toISOString()
        });
        const headers = {
          "content-type": "application/json; charset=utf-8",
          "x-workbench-event": opts.kind
        };
        if (cfg.webhookSecret) {
          headers["x-workbench-signature"] = `sha256=${createHmac("sha256", cfg.webhookSecret).update(body, "utf8").digest("hex")}`;
        }
        const res = await this.fetchImpl(safeUrl, {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(8e3) : void 0
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        sentCount += 1;
        this.store.recordDelivery({
          at: (/* @__PURE__ */ new Date()).toISOString(),
          kind: opts.kind,
          channel: "Webhook",
          target: cfg.webhookUrl,
          ok: true,
          summary: "\u5DF2\u63A8\u9001\u5230\u5916\u90E8 Webhook"
        });
      } catch (err) {
        failedCount += 1;
        this.store.recordDelivery({
          at: (/* @__PURE__ */ new Date()).toISOString(),
          kind: opts.kind,
          channel: "Webhook",
          target: cfg.webhookUrl,
          ok: false,
          summary: `Webhook \u63A8\u9001\u5931\u8D25\uFF08${err instanceof Error ? err.message : String(err)}\uFF09`,
          hint: "\u8BF7\u68C0\u67E5\u7F51\u5740\u662F\u5426\u6B63\u786E\u6216\u670D\u52A1\u662F\u5426\u5728\u7EBF\u3002"
        });
      }
    }
    return { sentCount, failedCount, broadcasted: true };
  }
};

// parts/remote-commander/companion-lazy.ts
import { join as join50 } from "node:path";

// parts/remote-commander/guide.ts
import { existsSync as existsSync45, mkdirSync as mkdirSync22, readFileSync as readFileSync31, writeFileSync as writeFileSync20 } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname as dirname17, join as join49, resolve as resolve18 } from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";
var PUSH_TEMPLATE = `/**
 * \u5355\u5411\u624B\u673A\u63A8\u9001\u6559\u5177\uFF08\u793A\u4F8B\uFF09\uFF1A\u6536\u5230\u5DE5\u4F5C\u53F0\u8FC7\u6EE4\u540E\u7684\u5173\u952E\u91CC\u7A0B\u7891\uFF0C\u8F6C\u53D1\u5230 Bark / Server\u9171 / ntfy / \u9489\u9489\u98DE\u4E66\u7FA4\u673A\u5668\u4EBA\u3002
 * \u7528\u6CD5\uFF1A\u628A\u672C\u6587\u4EF6\u6539\u540D\u4E3A remote-push.mjs\uFF08\u53BB\u6389\u5F00\u5934\u7684 _example-\uFF09\u653E\u5230\u5168\u5C40\u96F6\u4EF6\u76EE\u5F55\u5373\u53EF\u96F6\u7F16\u8BD1\u751F\u6548\u3002
 */
export default {
  id: "custom-remote-push",
  name: "\u81EA\u5B9A\u4E49\u5355\u5411\u624B\u673A\u63A8\u9001",
  summary: "\u628A\u5DE5\u4F5C\u53F0\u5173\u952E\u63D0\u9192\uFF08\u62CD\u677F/\u5B8C\u6210/\u544A\u8B66/\u91CD\u542F\uFF09\u8F6C\u53D1\u5230\u4EFB\u610F\u7B2C\u4E09\u65B9\u63A8\u9001\u5DE5\u5177\u3002",
  mount(chassis) {
    // \u586B\u4F60\u81EA\u5DF1\u7684\u63A8\u9001\u94FE\u63A5\uFF08\u6BD4\u5982 Bark / ntfy / \u9489\u9489\u7FA4\u673A\u5668\u4EBA Webhook\uFF09
    const PUSH_URL = process.env.MY_REMOTE_PUSH_URL || "";

    const off = chassis.on("remote.notify", async (ev) => {
      if (!PUSH_URL || !ev || !ev.text) return;
      try {
        await fetch(PUSH_URL, {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ title: "\u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0\u63D0\u9192", body: ev.text, text: ev.text, kind: ev.kind }),
        });
      } catch {
        // \u63A8\u9001\u5931\u8D25\u4E0D\u5F71\u54CD\u5DE5\u4F5C\u53F0\u4E3B\u6D41\u7A0B
      }
    });
    chassis.signal.addEventListener("abort", off, { once: true });
  },
};
`;
var BOT_TEMPLATE = `/**
 * \u53CC\u5411\u624B\u673A\u9065\u63A7\u6559\u5177\uFF08\u793A\u4F8B\uFF09\uFF1A\u6536\u6D88\u606F\u8C03\u7528 wb_remote(command)\uFF0C\u53D1\u901A\u77E5\u76D1\u542C remote.notify\u3002
 * \u7528\u6CD5\uFF1A\u628A\u672C\u6587\u4EF6\u6539\u540D\u4E3A remote-bot.mjs\uFF08\u53BB\u6389\u5F00\u5934\u7684 _example-\uFF09\uFF0CAI \u66FF\u4F60\u586B\u597D\u5BF9\u5E94\u5E73\u53F0\u7684\u6536\u53D1\u903B\u8F91\u5373\u53EF\u3002
 */
export default {
  id: "custom-remote-bot",
  name: "\u81EA\u5B9A\u4E49\u53CC\u5411\u624B\u673A\u9065\u63A7\u5668",
  summary: "\u5C06\u4EFB\u610F\u804A\u5929\u5DE5\u5177\u6216\u7F51\u9875\u7AEF\u8FDE\u63A5\u5230\u5DE5\u4F5C\u53F0\u4E00\u8FDB\u4E00\u51FA\u6807\u51C6\u63D2\u5EA7\u3002",
  mount(chassis, env) {
    async function runInbound(text, senderId = "phone") {
      const tool = chassis.getTools().find((t) => t.name === "wb_remote");
      if (!tool) return "\u5DE5\u4F5C\u53F0\u5C1A\u672A\u5C31\u7EEA";
      const res = await tool.execute(
        { action: "command", text, senderId },
        { actor: senderId, role: "coordinator", workspaceDir: env.workspaceDir },
      );
      return (res && res.reply) || "\u5DF2\u5B8C\u6210";
    }

    const off = chassis.on("remote.notify", async (ev) => {
      if (!ev || !ev.text) return;
      // \u5728\u8FD9\u91CC\u628A ev.text \u53D1\u5F80\u4F60\u7684\u624B\u673A\u673A\u5668\u4EBA\uFF1B\u6536\u5230\u624B\u673A\u56DE\u590D\u540E\u8C03\u7528 await runInbound(userText)
      void runInbound;
    });
    chassis.signal.addEventListener("abort", off, { once: true });
  },
};
`;
function isTailscaleCgnat(ip) {
  const m = /^100\.(\d+)\./.exec(ip);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127;
}
function scanPathBinaries(names) {
  const rawPath = process.env.PATH || "";
  const dirs = rawPath.split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd"] : [""];
  const found = [];
  for (const name of names) {
    const hit = dirs.some((d) => exts.some((ext) => existsSync45(join49(d, `${name}${ext}`))));
    if (hit) found.push(name);
  }
  return found;
}
function probeLocalEnvironment(opts) {
  const im = opts.getDshIm?.();
  const imAvailable = Boolean(im && (typeof im.send === "function" || typeof im.listBots === "function"));
  const apiBase = (opts.getApiBase() || "/api/workbench-v2").replace(/\/+$/, "");
  const lanAddresses = [];
  try {
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const info of entries ?? []) {
        if (!info || info.internal || info.family !== "IPv4") continue;
        if (info.address.startsWith("127.") || info.address.startsWith("169.254.")) continue;
        lanAddresses.push({
          address: info.address,
          family: "IPv4",
          tailscaleOrCgnat: isTailscaleCgnat(info.address)
        });
      }
    }
  } catch {
  }
  return {
    imAvailable,
    apiBase,
    lanAddresses,
    detectedTunnels: scanPathBinaries(["tailscale", "cloudflared", "ngrok"]),
    globalPartsDir: join49(opts.homeDir, "parts"),
    workspacePartsDir: join49(opts.workspaceDir, ".workbench", "parts")
  };
}
function buildRemoteGuide(opts) {
  const env = probeLocalEnvironment(opts);
  const mobileSlice = (() => {
    try {
      return opts.getMobileSlice?.();
    } catch {
      return void 0;
    }
  })();
  const mobileDevice = mobileSlice?.mobileDevice && typeof mobileSlice.mobileDevice === "object" ? mobileSlice.mobileDevice : void 0;
  const companionManifest = mobileDevice?.manifest && typeof mobileDevice.manifest === "object" ? mobileDevice.manifest : void 0;
  const companionSummary = mobileSlice?.companionSummary ?? (mobileSlice ? {
    lanListening: Boolean(mobileSlice.lanListening),
    ...typeof mobileSlice.lanPort === "number" ? { lanPort: mobileSlice.lanPort } : {},
    ...typeof mobileSlice.lanFallbackFrom === "number" ? { lanFallbackFrom: mobileSlice.lanFallbackFrom } : {},
    online: Boolean(mobileDevice?.online),
    ...typeof mobileDevice?.deviceId === "string" ? { deviceId: mobileDevice.deviceId } : {}
  } : void 0);
  const agentInterviewScript = [
    "\u4F60\u6B63\u5728\u5E2E\u4E00\u4F4D\u96F6\u4EE3\u7801\u57FA\u7840\u7684\u65B0\u624B\u914D\u7F6E\u5DE5\u4F5C\u53F0\u624B\u673A\u9065\u63A7\uFF0C\u8BF7\u4E25\u683C\u6309\u4E0B\u9762 4 \u6B65\u5BF9\u8BDD\uFF1A",
    "\u7B2C 1 \u6B65\uFF5C\u7528\u5927\u767D\u8BDD\u95EE\u6700\u591A 2 \u4E2A\u95EE\u9898\uFF1A\u2460 \u5E73\u65F6\u624B\u673A\u6700\u987A\u624B\u7528\u4EC0\u4E48\uFF1F\uFF08\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u5BA2\u6237\u7AEF / \u5FAE\u4FE1 / QQ / \u98DE\u4E66 / Telegram / \u9489\u9489\u7FA4 / Bark / \u5FEB\u6377\u6307\u4EE4 / \u6D4F\u89C8\u5668\uFF09\u2461 \u53EA\u8981\u300C\u505A\u5B8C\u63D0\u9192\u6211\u300D\uFF0C\u8FD8\u662F\u8981\u300C\u968F\u65F6\u53D1\u8BDD\u9065\u63A7\u6216\u8BA9\u624B\u673A\u526F\u5C4F\u8DD1\u5916\u52E4\u300D\uFF1F",
    "\u7B2C 2 \u6B65\uFF5C\u6839\u636E\u672C\u673A\u63A2\u6D4B\u7ED3\u679C\u6311\u9009\u6700\u7701\u4E8B\u7684\u4E00\u6761\u8DEF\uFF1A\u8981\u8FDE\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u5BA2\u6237\u7AEF\u76F4\u63A5\u8C03 wb_remote({ action: 'seed_adapter', template: 'companion', scope: 'global' }) \u4E00\u952E\u88C5\u5165\u4F34\u4FA3\u96F6\u4EF6\uFF08\u8BBF\u95EE /remote/mobile/* \u4E5F\u4F1A\u81EA\u52A8\u61D2\u6302\u8F7D\uFF09\uFF1B\u5355\u5411\u63D0\u9192\u4F18\u5148\u914D Webhook\uFF08\u5DF2\u653E\u5F00\u5C40\u57DF\u7F51/\u79C1\u7F51\u5730\u5740\uFF09\u6216\u5355\u6587\u4EF6\u6559\u5177\uFF1B\u8DE8\u516C\u7F51\u4F18\u5148 Tailscale\u3002",
    `\u7B2C 3 \u6B65\uFF5C\u5168\u7A0B\u7531\u4F60\u4EE3\u52B3\u843D\u5730\uFF1A\u628A\u4E2A\u4EBA\u901A\u7528\u9002\u914D\u5668\u6216 mobile-companion.mjs \u653E\u8FDB\u5168\u5C40\u69FD ${env.globalPartsDir}\uFF08\u8DE8\u9879\u76EE\u81EA\u52A8\u751F\u6548\u3001\u4E0D\u6C61\u67D3\u5F53\u524D\u5DE5\u7A0B\u4EE3\u7801\uFF09\uFF0C\u4E0D\u8981\u8BA9\u5C0F\u767D\u624B\u52A8\u6539 JSON\u3002`,
    "\u7B2C 4 \u6B65\uFF5C\u6536\u5C3E\u95ED\u73AF\uFF1A\u8C03\u7528 wb_remote(test) \u53D1\u4E00\u6761\u6D4B\u8BD5\u901A\u77E5\uFF0C\u6216\u8BA9\u7528\u6237\u5728\u624B\u673A\u7AEF\u63A2\u6D4B /remote/ping \u6216\u56DE\u4E00\u53E5\u300C\u8FDB\u5EA6\u300D\u4EB2\u773C\u770B\u5230\u7ED3\u679C\u3002"
  ];
  const socketContract = {
    inbound: {
      http: `POST ${env.apiBase}/remote/command`,
      skill: `GET ${env.apiBase}/remote/skill.md\uFF08\u652F\u6301 ?token= / Bearer / \u56DE\u73AF\u514D\u5BC6\uFF0C\u8F93\u51FA\u52A8\u6001\u5DE5\u5177\u6E05\u5355\u4E0E\u4F34\u4FA3 manifest\uFF09`,
      mcp: `POST ${env.apiBase}/remote/mcp\uFF08Streamable HTTP JSON-RPC 2.0\uFF0C\u652F\u6301 ?role=<roleId> \u6309 builtin \u52A8\u6001\u653E\u884C\uFF09`,
      state: `GET ${env.apiBase}/remote/state?sinceSeq=<n>\uFF08\u542B lanMobileUiUrl\u3001companionSummary\u3001manifest \u4E0E\u589E\u91CF seq \u4E8B\u4EF6\uFF09`,
      discover: `POST ${env.apiBase}/remote/mobile/discover\uFF08\u9996\u6B21\u8BBF\u95EE /remote/mobile/* \u81EA\u52A8\u61D2\u6302\u8F7D\uFF1B\u652F\u6301 UDP :8954\u3001mDNS _dsh-exoskeleton._tcp.local.\u3001Tailscale\u3001\u5B50\u7F51\u5E7F\u64AD\u4E0E ADB\uFF09`,
      artifact: `POST ${env.apiBase}/remote/mobile/artifact\uFF08\u652F\u6301\u624B\u673A\u5B9E\u62CD/\u622A\u56FE\u843D\u76D8\u3001wb_mobile registerPreview \u81EA\u52A8\u900F\u4F20 includeScreenshot \u5165 /preview\uFF09`,
      auth: "\u672C\u673A\u56DE\u73AF\u8BF7\u6C42\u76F4\u63A5\u653E\u884C\uFF08\u65E0\u9700\u989D\u5916 X-Workbench-* \u81EA\u5B9A\u4E49\u5934\uFF0C\u6709\u6D4F\u89C8\u5668 Origin \u65F6\u6821\u9A8C\u540C\u6E90\uFF09\uFF1B\u8DE8\u8BBE\u5907\u5E26 `Authorization: Bearer <token>` \u6216 `?token=`\uFF08/remote/skill.md & /remote/mcp\uFF09",
      body: { channel: "string", senderId: "string", text: "\u8FDB\u5EA6 | 1 | \u65B0\u5EFA\uFF1Axxx | \u6025\u5355\uFF1Axxx\uFF08\u8C41\u514D\u5CF0\u8C37\uFF09 | \u8349\u7A3F\uFF1Axxx\uFF08\u843D\u84DD\u56FE\u8349\u7A3F\u672C\uFF09 | \u6682\u505C | \u7EE7\u7EED | \u91CD\u542F | \u4E3B\u63A7\u8F6C\u751F", idempotencyKey: "optional string" },
      inProcess: "wb_remote({ action: 'command', text })"
    },
    outbound: {
      inProcessEvent: "chassis.on('remote.notify', ({ kind, text, payload, at }) => ...)",
      sse: `GET ${env.apiBase}/events (event: remote.notify)`,
      webhook: "POST <webhookUrl>\uFF08\u652F\u6301\u516C\u7F51\u53CA\u5C40\u57DF\u7F51/\u79C1\u7F51\u5730\u5740\uFF1BHeader: X-Workbench-Event\uFF0C\u53EF\u9009 X-Workbench-Signature sha256\uFF09",
      note: "remote.notify \u5DF2\u5B8C\u6210 4 \u7C7B\u964D\u566A\u7B5B\u9009\u30013 \u79D2\u53BB\u91CD\u3001\u8FD4\u5DE5\u22652\u6B21\u9608\u503C\u8FC7\u6EE4\u4E0E\u4EBA\u8BDD\u6392\u7248\uFF0C\u5916\u90E8\u9002\u914D\u5668\u76F4\u63A5\u8F6C\u53D1 ev.text \u5373\u53EF\u3002"
    },
    sandboxAndVault: {
      preview: `GET ${env.apiBase}/preview\uFF08\u771F\u540C\u6E90\u6C99\u76D8\uFF1A\u65E0 CSP sandbox/\u811A\u672C\u6CE8\u5165\uFF0C\u652F\u6301 ES Modules\u3001localStorage \u4E0E .mp4 206 Range \u6D41\u5F0F\u62D6\u52A8\uFF09`,
      vault: "wb_vault(action='write', ttlHours=24, scope='transient') \u5199\u5165\u77ED\u671F\u9879\u76EE\u4FBF\u7B7E\uFF0C\u4E0D\u6C61\u67D3\u51BB\u7ED3 USER.md",
      dialogue: `POST/GET ${env.apiBase}/dialogue | POST ${env.apiBase}/sessions/recycle | wb_sync(@T-xxxx/@qa/@coordinator)`
    }
  };
  const scenarios = [
    {
      id: "mobile-companion",
      title: "1. \u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u4E00\u952E\u63A5\u5165\uFF08\u591A\u5DE5\u4F5C\u533A\u5171\u4EAB :8952 + :8953 \u514D\u9632\u706B\u5899\u76F4\u8FDE + /remote/mcp\uFF09",
      fitFor: "\u60F3\u8BA9\u7535\u8111\u548C\u624B\u673A\u526F\u5C4F\u53CC\u5411\u95ED\u73AF\uFF08@coordinator/@worker/@qa \u52A8\u6001\u653E\u884C wb_mobile\u3001\u5B9E\u62CD includeScreenshot \u76F4\u8FBE\u6C99\u76D8\u3001\u514D QA \u76F4\u7ED3\uFF09\u7684\u7528\u6237\u3002",
      steps: [
        "\u5728\u300C\u{1F4F1} \u624B\u673A\u9065\u63A7\u300D\u70B9\u300C\u{1F4CB} \u590D\u5236 AI \u63A5\u5165\u5F15\u5BFC\u5361\u300D\u83B7\u53D6 /remote/skill.md \u4E0E /remote/mcp\uFF0C\u6216\u70B9\u300C\u{1F9E9} \u4E00\u952E\u88C5\u5165\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u6269\u5C55\u96F6\u4EF6\u300D\uFF08\u8BBF\u95EE /remote/mobile/* \u4E5F\u4F1A\u81EA\u52A8\u96F6\u70B9\u51FB\u61D2\u6302\u8F7D\uFF09",
        "\u514D\u6539\u5185\u6838\u70ED\u6302\u8F7D\u591A\u5DE5\u4F5C\u533A\u5171\u4EAB :8952 \u591A\u79DF\u6237\u7F51\u5173\uFF08\u9047 EADDRINUSE \u81EA\u52A8\u987A\u5EF6 8955..8962->0 \u5E76\u62A5 lanFallbackFrom\uFF09\u3001UDP :8954\u3001mDNS _dsh-exoskeleton._tcp.local.\u3001:8953 \u53CD\u5411\u5F15\u64CE\u3001wb_mobile \u4E0E worker.errand",
        "\u70B9\u300C\u{1F50D} \u626B\u63CF\u5C40\u57DF\u7F51\u624B\u673A\u300D\u8D70\u7EDF\u4E00 /remote/mobile/discover\uFF08found/phoneHost/pairError/devices\uFF09\uFF0C\u81EA\u52A8\u4E32\u8054 UDP\u3001mDNS\u3001Tailscale 100.64.0.0/10\u3001ADB \u56DE\u73AF\uFF08127.0.0.1:18953\uFF09\u4E0E DHCP \u6362 IP \u81EA\u6108"
      ]
    },
    {
      id: "builtin-dsh-im",
      title: "2. \u5185\u7F6E\u793A\u8303\u6559\u5177\uFF08dsh-im \u4E5D\u6E20\u9053\uFF09",
      fitFor: "\u5DF2\u7ECF\u88C5\u4E86 @xmanrui/dsh-im\uFF08\u5FAE\u4FE1 / QQ / \u98DE\u4E66\u7B49\uFF09\u7684\u7528\u6237\uFF0C\u5F00\u7BB1\u52FE\u9009\u5373\u7528\u3002",
      steps: ["\u5728\u5DE5\u4F5C\u53F0\u300C\u{1F4F1} \u624B\u673A\u9065\u63A7\u300D\u52FE\u9009\u8054\u7CFB\u4EBA", "\u70B9\u300C\u53D1\u6D4B\u8BD5\u6D88\u606F\u300D\u786E\u8BA4\u6536\u5230", "\u9700\u8981\u53CC\u5411\u56DE\u590D\u65F6\u70B9\u300C\u8FDE\u5230\u5F53\u524D\u5BF9\u8BDD\u300D"]
    },
    {
      id: "one-way-push",
      title: "3. \u5355\u5411\u901A\u77E5\uFF08Bark / Server\u9171 / ntfy / \u5C40\u57DF\u7F51\u6216\u9489\u9489\u4F01\u5FAE\u7FA4 Webhook\uFF09",
      fitFor: "\u53EA\u60F3\u505A\u5B8C\u3001\u5361\u4F4F\u65F6\u624B\u673A\u9707\u4E00\u4E0B\u63D0\u9192\u7684\u7528\u6237\uFF08\u652F\u6301\u672C\u673A\u4E0E\u5C40\u57DF\u7F51\u79C1\u7F51 Webhook\uFF09\u3002",
      steps: ["\u6709\u73B0\u6210 Webhook \u76F4\u63A5\u586B\u7F51\u5740\u6216\u8BA9 AI \u8C03\u7528 wb_remote(configure)", "\u683C\u5F0F\u7279\u6B8A\u5C31\u7528 seed_adapter \u751F\u6210\u5355\u6587\u4EF6\u63A8\u9001\u6A21\u677F\u653E\u5230\u5168\u5C40\u96F6\u4EF6\u76EE\u5F55"]
    },
    {
      id: "ios-shortcuts",
      title: "4. iPhone \u5FEB\u6377\u6307\u4EE4 / Siri \u8BED\u97F3\u9065\u63A7",
      fitFor: "\u82F9\u679C\u624B\u673A\u7528\u6237\u60F3\u558A\u4E00\u53E5 Siri \u67E5\u8FDB\u5EA6\u6216\u65B0\u5EFA\u4EFB\u52A1\u3002",
      steps: ["\u914D\u5408 Tailscale/\u5C40\u57DF\u7F51\u5730\u5740\u6307\u5411 POST /remote/command", "\u5E26 Bearer \u5BC6\u94A5\u548C text \u5B57\u6BB5\uFF0CAI \u53EF\u76F4\u63A5\u628A\u8FD4\u56DE\u503C\u5FF5\u51FA\u6765"]
    },
    {
      id: "mobile-web",
      title: "5. \u514D\u88C5\u4EFB\u4F55\u8F6F\u4EF6\u7684\u624B\u673A\u7F51\u9875\u6559\u5177",
      fitFor: "\u540C\u4E00\u4E2A Wi-Fi \u6216\u5F00\u542F\u4E86 Tailscale\uFF0C\u624B\u673A\u6D4F\u89C8\u5668\u76F4\u63A5\u70B9\u5F00\u4F7F\u7528\u3002",
      steps: [`\u8BBF\u95EE ${env.apiBase}/remote/ui\uFF08/remote/state \u63D0\u4F9B\u771F\u5B9E\u5C40\u57DF\u7F51 lanMobileUiUrl\uFF09`, "\u70B9\u51FB\u300C\u{1F4F1} \u624B\u673A\u626B\u7801\u300D\u7528\u96F6\u4F9D\u8D56\u7EAF ES5 SVG \u4E8C\u7EF4\u7801\uFF0837-a-qr-svg.js\uFF09\u626B\u7801\u5373\u5F00\uFF0C\u9996\u6B21\u7C98\u8D34\u8BBF\u95EE\u5BC6\u94A5\u5373\u53EF"]
    },
    {
      id: "custom-dropin",
      title: "6. \u4EFB\u610F\u7B2C\u4E09\u65B9\u8F6F\u4EF6\uFF08AI \u70ED\u63D2\u62D4\u5355\u6587\u4EF6\u9002\u914D\u5668\uFF09",
      fitFor: "Telegram Bot\u3001Discord\u3001\u90AE\u4EF6\u3001Home Assistant \u97F3\u7BB1\u6216\u5176\u4ED6\u5C0F\u4F17\u5DE5\u5177\u3002",
      steps: [`\u7531 AI \u8C03\u7528 wb_remote(seed_adapter) \u653E\u5165 ${env.globalPartsDir}`, "\u6309\u5E73\u53F0\u6536\u53D1\u683C\u5F0F\u8865\u9F50 10~20 \u884C\u4EE3\u7801\u5E76\u53BB\u6389 _example- \u524D\u7F00\u7ACB\u5373\u70ED\u751F\u6548"]
    }
  ];
  const companionLines = companionSummary || companionManifest ? [
    "",
    "## \u5F53\u524D\u5DF2\u6302\u8F7D\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u72B6\u6001",
    ...companionSummary ? [`- \u4F34\u4FA3\u6458\u8981\uFF1A\`${JSON.stringify(companionSummary)}\``] : [],
    ...companionManifest ? [`- \u4F34\u4FA3\u80FD\u529B\u6E05\u5355\uFF1A\`${JSON.stringify(companionManifest)}\``] : []
  ] : [];
  const markdown = [
    "# DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u624B\u673A\u9065\u63A7\u6D3B\u63A5\u5165\u6307\u5357\uFF08Agent \u5F15\u5BFC\u7248\uFF09",
    "",
    `- \u672C\u673A\u63A5\u53E3\u5730\u5740\uFF1A\`${env.apiBase}\``,
    `- dsh-im \u793A\u8303\u6559\u5177\u53EF\u7528\uFF1A${env.imAvailable ? "\u662F" : "\u5426\uFF08\u5B8C\u5168\u4E0D\u5F71\u54CD\u4F7F\u7528\u5176\u4ED6\u65B9\u5F0F\uFF09"}`,
    `- \u4E2A\u4EBA\u5168\u5C40\u96F6\u4EF6\u76EE\u5F55\uFF08\u63A8\u8350\u653E\u9002\u914D\u5668 / mobile-companion.mjs\uFF09\uFF1A\`${env.globalPartsDir}\``,
    `- \u5C40\u57DF\u7F51 / Tailscale \u5730\u5740\uFF1A${env.lanAddresses.map((x) => x.address).join(", ") || "\u672A\u68C0\u6D4B\u5230\u5916\u7F51\u7F51\u5361"}`,
    `- \u81EA\u63CF\u8FF0\u63A5\u5165\u534F\u8BAE\uFF1A\`GET ${env.apiBase}/remote/skill.md\` \uFF5C Streamable HTTP MCP\uFF1A\`POST ${env.apiBase}/remote/mcp\``,
    ...companionLines,
    "",
    "## AI \u5F15\u5BFC\u5C0F\u767D\u5BF9\u8BDD\u5267\u672C",
    ...agentInterviewScript.map((s) => `- ${s}`),
    "",
    "## \u516D\u6761\u5E38\u89C1\u63A5\u5165\u8DEF\u5B50",
    ...scenarios.flatMap((s) => [`### ${s.title}`, `- \u9002\u5408\u8C01\uFF1A${s.fitFor}`, ...s.steps.map((st) => `  - ${st}`)]),
    ""
  ].join("\n");
  return {
    schemaVersion: 1,
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    environment: env,
    ...companionSummary ? { companionSummary } : {},
    ...companionManifest ? { mobileDevice: { manifest: companionManifest } } : {},
    agentInterviewScript,
    socketContract,
    scenarios,
    markdown
  };
}
function resolveCompanionTemplatePath(pkgRoot) {
  const here = dirname17(fileURLToPath3(import.meta.url));
  const candidates = [
    ...typeof pkgRoot === "string" && pkgRoot.trim() ? [join49(pkgRoot.trim(), "examples", "parts", "mobile-companion.mjs")] : [],
    resolve18(here, "..", "..", "examples", "parts", "mobile-companion.mjs"),
    resolve18(here, "..", "examples", "parts", "mobile-companion.mjs"),
    resolve18(here, "..", "..", "..", "examples", "parts", "mobile-companion.mjs"),
    join49(process.cwd(), "examples", "parts", "mobile-companion.mjs")
  ];
  for (const p of candidates) {
    if (existsSync45(p)) return p;
  }
  throw new Error("\u672A\u627E\u5230\u5B98\u65B9\u65E0\u7EBF\u4F34\u4FA3\u96F6\u4EF6\u6A21\u677F examples/parts/mobile-companion.mjs");
}
function seedRemoteAdapterExample(opts) {
  const mode = opts.template ?? "all";
  const force = opts.force === true;
  mkdirSync22(opts.targetDir, { recursive: true });
  const files = [];
  if (mode === "companion") {
    files.push({
      name: "mobile-companion.mjs",
      content: readFileSync31(resolveCompanionTemplatePath(opts.pkgRoot), "utf8")
    });
  } else {
    if (mode === "push" || mode === "all") files.push({ name: "_example-remote-push.mjs", content: PUSH_TEMPLATE });
    if (mode === "bot" || mode === "all") files.push({ name: "_example-remote-bot.mjs", content: BOT_TEMPLATE });
  }
  const written = [];
  const skipped = [];
  for (const f of files) {
    const dest = join49(opts.targetDir, f.name);
    if (existsSync45(dest) && !force) {
      skipped.push(dest);
      continue;
    }
    writeFileSync20(dest, f.content, "utf8");
    written.push(dest);
  }
  return {
    written,
    skipped,
    targetDir: opts.targetDir,
    nextStep: mode === "companion" ? "\u5DF2\u5C06\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u751F\u6001\u96F6\u4EF6 mobile-companion.mjs \u5199\u5165\u96F6\u4EF6\u76EE\u5F55\uFF0Cdropin-parts \u5C06\u81EA\u52A8\u70ED\u6302\u8F7D worker.errand\u3001wb_mobile \u4E0E :8952 \u5C40\u57DF\u7F51\u7F51\u5173\uFF08\u7AEF\u53E3\u5360\u7528\u81EA\u52A8\u987A\u5EF6 8955..8962->0\uFF09\uFF0C\u5E76\u5F00\u542F UDP :8954 \u4E0E mDNS \u81EA\u52A8\u53D1\u73B0\u3002" : "\u9ED8\u8BA4\u4EE5 _example- \u5F00\u5934\u5904\u4E8E\u4F11\u7720\u6559\u5B66\u72B6\u6001\uFF1B\u586B\u597D\u4F60\u81EA\u5DF1\u7684\u63A8\u9001\u6216\u673A\u5668\u4EBA\u903B\u8F91\u5E76\u53BB\u6389 _example- \u524D\u7F00\uFF0C\u5DE5\u4F5C\u53F0\u5C31\u4F1A\u81EA\u52A8\u70ED\u52A0\u8F7D\u3002"
  };
}

// parts/remote-commander/companion-lazy.ts
var DROPIN_SYMBOL = Symbol.for("dsh-workbench-v2.dropin-parts");
var inflightByChassis = /* @__PURE__ */ new WeakMap();
var isCompanionMounted = (deps) => deps.chassis.getTools().some((t) => t.name === "wb_mobile");
async function runEnsureCompanion(deps, opts) {
  const force = opts?.force === true;
  if (!force && isCompanionMounted(deps)) return { ok: true, mounted: true, newlyInstalled: false };
  const dropin = deps.chassis[DROPIN_SYMBOL];
  if (dropin?.list?.().some((p) => p.id === "mobile-companion" && p.status === "disabled")) {
    return { ok: false, mounted: false, newlyInstalled: false, disabled: true };
  }
  const targetDir = opts?.targetDir || join50(deps.homeDir, "parts");
  let seedRes;
  try {
    seedRes = seedRemoteAdapterExample({ targetDir, template: "companion", force, pkgRoot: deps.pkgRoot });
  } catch (err) {
    return { ok: false, mounted: false, newlyInstalled: false, error: err instanceof Error ? err.message : String(err) };
  }
  await dropin?.rescan?.();
  return { ok: true, mounted: isCompanionMounted(deps), newlyInstalled: seedRes.written.length > 0, ...seedRes };
}
function ensureCompanionMounted(deps, opts) {
  const existing = inflightByChassis.get(deps.chassis);
  if (existing && !opts?.force) return existing;
  const promise = (async () => {
    if (existing) await existing.catch(() => {
    });
    return runEnsureCompanion(deps, opts);
  })().finally(() => {
    if (inflightByChassis.get(deps.chassis) === promise) inflightByChassis.delete(deps.chassis);
  });
  inflightByChassis.set(deps.chassis, promise);
  return promise;
}
function registerLazyMobilePrefix(deps) {
  deps.chassis.registerRoute?.(
    "/remote/mobile",
    async (ctx) => {
      const req = ctx.req;
      const res = ctx.res;
      const pathname = ctx.url?.pathname ?? "";
      const tail = pathname.startsWith("/api/workbench-v2") ? pathname.slice("/api/workbench-v2".length) : pathname;
      const findExact = () => (deps.chassis.getRoutes?.() ?? []).find((r) => r.kind !== "prefix" && r.suffix === tail);
      const existing = findExact();
      if (existing) {
        await existing.handler(ctx);
        return;
      }
      if (String(req?.method ?? "GET").toUpperCase() === "OPTIONS") {
        res.statusCode = 204;
        res.setHeader?.("access-control-allow-origin", "*");
        res.setHeader?.("access-control-allow-headers", "authorization, content-type, x-workbench-remote");
        res.setHeader?.("access-control-allow-methods", "GET, POST, OPTIONS");
        res.end?.();
        return;
      }
      const gate = checkRemoteAccess(req, deps.store);
      if (!gate.ok) {
        sendJson8(res, gate.status, { ok: false, error: gate.message });
        return;
      }
      const mountRes = await ensureCompanionMounted(deps);
      const mounted = findExact();
      if (mounted) {
        await mounted.handler(ctx);
        return;
      }
      sendJson8(res, 404, {
        ok: false,
        error: mountRes.disabled ? "\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u96F6\u4EF6\u5DF2\u88AB\u624B\u52A8\u7981\u7528\uFF08mobile-companion: disabled\uFF09\u3002" : mountRes.error || `\u672A\u627E\u5230\u79FB\u52A8\u4F34\u4FA3\u8DEF\u7531 ${tail}\u3002`
      });
    },
    { kind: "prefix" }
  );
  deps.chassis.registerRoute?.("/remote/companion/install", async (ctx) => {
    const req = ctx.req;
    const res = ctx.res;
    if (String(req?.method ?? "GET").toUpperCase() !== "POST") {
      res.setHeader?.("allow", "POST");
      sendJson8(res, 405, { ok: false, error: "\u8BF7\u6C42\u65B9\u5F0F\u4E0D\u5BF9\uFF0C\u8BF7\u4F7F\u7528 POST\u3002" });
      return;
    }
    const gate = checkRemoteAccess(req, deps.store, { loopbackOnly: true });
    if (!gate.ok) {
      sendJson8(res, gate.status, { ok: false, error: gate.message });
      return;
    }
    let body = {};
    try {
      body = await readJsonBody4(req);
    } catch (err) {
      sendJson8(res, 400, { ok: false, error: err instanceof Error ? err.message : "\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON" });
      return;
    }
    const targetDir = body.scope === "workspace" ? join50(deps.workspaceDir, ".workbench", "parts") : join50(deps.homeDir, "parts");
    const out = await ensureCompanionMounted(deps, { force: body.force !== false, targetDir });
    sendJson8(res, out.ok ? 200 : 500, out);
  });
}

// parts/remote-commander/events.ts
function bindMilestoneNotifications(opts) {
  const { chassis, workspaceDir, store, dispatcher } = opts;
  const reworkCounts = /* @__PURE__ */ new Map();
  const offs = [];
  offs.push(
    chassis.on("question.opened", (raw2) => {
      const cfg = store.getConfig();
      if (!cfg.enabled || !cfg.notify.questions) return;
      const p = raw2 && typeof raw2 === "object" ? raw2 : {};
      const snap = readBoardSnapshot(chassis, workspaceDir);
      const q = {
        questionId: String(p.questionId || p.eventId || ""),
        question: String(p.question || ""),
        options: Array.isArray(p.options) ? p.options.filter((o) => typeof o === "string") : [],
        ticketId: typeof p.ticketId === "string" ? p.ticketId : void 0
      };
      const idx = Math.max(1, snap.questions.findIndex((item) => item.questionId === q.questionId) + 1);
      void dispatcher.notify({
        kind: "question.opened",
        dedupeKey: `q:${q.questionId}`,
        text: formatQuestionCard(q, idx, Math.max(idx, snap.questions.length)),
        payload: p
      });
    })
  );
  offs.push(
    chassis.on("qa.reviewed", (raw2) => {
      const cfg = store.getConfig();
      if (!cfg.enabled || !cfg.notify.qaReviews) return;
      const p = raw2 && typeof raw2 === "object" ? raw2 : {};
      void dispatcher.notify({
        kind: "qa.reviewed",
        dedupeKey: `qa:${String(p.ticketId || "")}:${String(p.verdict || "")}`,
        text: formatQaReviewCard(p),
        payload: p
      });
    })
  );
  offs.push(
    chassis.on("ticket.reworked", (raw2) => {
      const cfg = store.getConfig();
      if (!cfg.enabled || !cfg.notify.alerts) return;
      const p = raw2 && typeof raw2 === "object" ? raw2 : {};
      const tid = String(p.ticketId || "");
      const count = (reworkCounts.get(tid) ?? 0) + 1;
      if (tid) reworkCounts.set(tid, count);
      if (count < 2) return;
      void dispatcher.notify({
        kind: "ticket.reworked",
        dedupeKey: `rework:${tid}:${count}`,
        text: formatAlertCard("ticket.reworked", p),
        payload: p
      });
    })
  );
  for (const kind of ["session.failed", "worktree.conflict"]) {
    offs.push(
      chassis.on(kind, (raw2) => {
        const cfg = store.getConfig();
        if (!cfg.enabled || !cfg.notify.alerts) return;
        const p = raw2 && typeof raw2 === "object" ? raw2 : {};
        void dispatcher.notify({
          kind,
          dedupeKey: `${kind}:${String(p.ticketId || p.sessionId || "")}`,
          text: formatAlertCard(kind, p),
          payload: p
        });
      })
    );
  }
  offs.push(
    chassis.on("reload.recovered", (raw2) => {
      const cfg = store.getConfig();
      if (!cfg.enabled || !cfg.notify.restart) return;
      const p = raw2 && typeof raw2 === "object" ? raw2 : {};
      void dispatcher.notify({
        kind: "reload.recovered",
        dedupeKey: `restart:${String(p.runId || "")}`,
        text: formatRestartCard(p),
        payload: p
      });
    })
  );
  return () => {
    for (const off of offs) {
      try {
        off();
      } catch {
      }
    }
  };
}

// parts/remote-commander/feishu-intake.ts
var FeishuIntakeManager = class {
  disposers = /* @__PURE__ */ new Map();
  seenMessages = /* @__PURE__ */ new Map();
  activeBots() {
    return [...this.disposers.keys()];
  }
  dispose() {
    for (const fn of this.disposers.values()) {
      try {
        fn();
      } catch {
      }
    }
    this.disposers.clear();
  }
  async sync(opts) {
    this.dispose();
    if (!opts.enabled) return;
    const im = opts.getDshIm?.();
    if (!im || typeof im.consumeInbound !== "function" || typeof im.describeBot !== "function") return;
    const botIds = [...new Set(opts.targets.filter((t) => t.feishuIntake === true).map((t) => t.botId))];
    const allowSet = Array.isArray(opts.allowedSenders) && opts.allowedSenders.length > 0 ? new Set(opts.allowedSenders.map((s) => s.trim()).filter(Boolean)) : null;
    for (const botId of botIds) {
      try {
        const desc = await im.describeBot(botId);
        const fp = desc?.account?.fingerprint || "";
        const caps = Array.isArray(desc?.capabilities) ? desc.capabilities : [];
        if (!fp || !caps.includes("exclusive-text-consumer") || !caps.includes("reply-text-checked")) continue;
        const release = await im.consumeInbound(botId, {
          expectedFingerprint: fp,
          signal: opts.signal,
          onEvent: async (ev) => {
            const msgId = String(ev?.eventId || ev?.messageId || "");
            if (msgId) {
              const prev = this.seenMessages.get(msgId) ?? 0;
              if (Date.now() - prev < 5 * 60 * 1e3) return { accepted: true };
              this.seenMessages.set(msgId, Date.now());
            }
            const text3 = String(ev?.text ?? "").trim();
            const senderId = String(ev?.senderId || ev?.actorId || "feishu-user");
            if (allowSet && !allowSet.has(senderId)) return { accepted: true };
            if (!text3) return { accepted: true };
            const reply = await opts.onCommand(text3, senderId, msgId ? `feishu:${msgId}` : "");
            if (reply && typeof im.replyChecked === "function" && ev?.reply !== void 0) {
              await im.replyChecked(botId, ev.reply, reply, { expectedFingerprint: fp, format: "plain" });
            }
            return { accepted: true };
          }
        });
        if (typeof release === "function") {
          this.disposers.set(botId, release);
        }
      } catch {
      }
    }
  }
};

// parts/remote-commander/failure-classify.ts
function tryExtractHandoffPackage(text3) {
  if (!text3) return void 0;
  const jsonMatch = /\{[\s\S]*"(?:handoffPackage|guardState|appName|packageName|reason)"[\s\S]*\}/.exec(text3);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.handoffPackage && typeof parsed.handoffPackage === "object" && !Array.isArray(parsed.handoffPackage)) {
        return parsed.handoffPackage;
      }
      if (parsed.guardState === "captcha_or_login" || parsed.guardState === "payment_blocked" || parsed.handoff === true) {
        return parsed;
      }
    } catch {
    }
  }
  return void 0;
}
function extractApprovalId(text3, dshSessionId) {
  const match = /\bapprovalId[=:\s"']+(apr-[a-z0-9-]+)/i.exec(text3);
  if (match?.[1]) return match[1];
  return getLatestApprovalForSession(dshSessionId)?.approvalId;
}
function classifyRemoteFailure(opts) {
  const err = (opts.lastToolError || "").trim();
  const reply = (opts.reply || "").trim();
  const combined = `${err}
${reply}`;
  const stepReached = (Array.isArray(opts.stepSummaries) && opts.stepSummaries.length > 0 ? opts.stepSummaries[opts.stepSummaries.length - 1] : "") || (err.includes(":") ? err.split(":")[0].trim() : "") || opts.reason || "turn";
  const approvalId = extractApprovalId(combined, opts.dshSessionId);
  const handoffPackage = tryExtractHandoffPackage(combined);
  if (/phone_offline|无在线的移动伴侣|伴侣当前未连上|未连接手机伴侣|ECONNREFUSED/i.test(combined)) {
    return {
      failureKind: "phone_offline",
      stepReached,
      humanReason: "\u624B\u673A\u540E\u53F0\u4F34\u4FA3\u5F53\u524D\u672A\u8FDE\u4E0A\u7535\u8111\uFF0C\u8BF7\u5148\u786E\u8BA4\u624B\u673A\u7AEF\u5F00\u542F\u65E0\u7EBF\u4F34\u4FA3\u8FDE\u63A5\u540E\u91CD\u8BD5\u3002",
      ...handoffPackage ? { handoffPackage } : {}
    };
  }
  if (handoffPackage || /handoff_required|bg_handoff_human|captcha_or_login|payment_blocked|验证码|需要登录|人工接管/i.test(combined)) {
    return {
      failureKind: "handoff_required",
      stepReached,
      humanReason: "\u624B\u673A\u7AEF\u9700\u8981\u4F60\u5148\u5904\u7406\u767B\u5F55\u3001\u9A8C\u8BC1\u7801\u6216\u4EBA\u5DE5\u786E\u8BA4\uFF0C\u5B8C\u6210\u540E\u53EF\u7EE7\u7EED\u5F53\u524D\u5BF9\u8BDD\u3002",
      handoffPackage: handoffPackage ?? { reason: err || "\u9700\u8981\u4EBA\u5DE5\u63A5\u7BA1\u767B\u5F55\u6216\u9A8C\u8BC1" }
    };
  }
  if (opts.reason === "input-required" || approvalId || /approval_required|防误杀|人类确认|权限拦截|禁止未经人类批准/i.test(combined)) {
    return {
      failureKind: "approval_required",
      stepReached,
      humanReason: err || "\u7535\u8111\u7AEF\u64CD\u4F5C\u9700\u8981\u4F60\u786E\u8BA4\u6388\u6743\uFF0C\u8BF7\u5728\u624B\u673A\u6216\u7535\u8111\u7AEF\u6279\u51C6\u540E\u7EE7\u7EED\u3002",
      ...approvalId ? { approvalId } : {}
    };
  }
  if (/429|rate[_\s-]?limit|quota|RESOURCE_EXHAUSTED|capacity|模型.*(?:限流|超额)|external-agy/i.test(combined)) {
    return {
      failureKind: "model_rate_limit",
      stepReached,
      humanReason: "\u5916\u52E4\u6A21\u578B\u6682\u65F6\u62E5\u5835\u6216\u989D\u5EA6\u53D7\u9650\uFF0C\u53EF\u4E00\u952E\u5207\u6362\u6781\u901F\u5907\u9009\u6A21\u578B\u7EE7\u7EED\u3002"
    };
  }
  if (/timeout|timed out|ETIMEDOUT|超时/i.test(combined)) {
    return {
      failureKind: "tool_timeout",
      stepReached,
      humanReason: "\u624B\u673A\u6216\u7535\u8111\u5DE5\u5177\u6267\u884C\u8D85\u65F6\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u6216\u7B80\u5316\u4EFB\u52A1\u3002"
    };
  }
  if (opts.interrupted) {
    return {
      failureKind: "interrupted",
      stepReached,
      humanReason: "\u7535\u8111\u7AEF\u672C\u6B21\u5904\u7406\u5DF2\u4E2D\u65AD\uFF0C\u4F60\u53EF\u4EE5\u91CD\u65B0\u53D1\u9001\u6216\u5207\u6362\u7B80\u5316\u6A21\u5F0F\u3002"
    };
  }
  if (err) {
    return {
      failureKind: "tool_failed",
      stepReached,
      humanReason: `\u5DE5\u5177\u6267\u884C\u5931\u8D25\uFF1A${err.slice(0, 220)}`
    };
  }
  return {
    failureKind: "empty_reply",
    stepReached,
    humanReason: "\u7535\u8111\u7AEF\u5DF2\u5B8C\u6210\u5904\u7406\uFF0C\u4F46\u672A\u8FD4\u56DE\u6587\u672C\u5185\u5BB9\u3002"
  };
}
function buildCommandResultFromOutcome(out, opts) {
  const mode = opts.sessionScope === "life" ? "life" : "coordinator";
  const action = opts.sessionScope === "life" ? "life_chat" : "wish";
  const tierField = opts.effectiveTier ? { effectiveTier: opts.effectiveTier } : {};
  if (!out.ok && !out.record) {
    return {
      ok: false,
      contractVersion: 2,
      mode: "unhandled",
      action,
      ...tierField,
      requestId: opts.requestId,
      sessionId: opts.sessionId,
      sessionScope: opts.sessionScope,
      reply: out.error || "\u53D1\u9001\u5931\u8D25"
    };
  }
  if (out.pending) {
    return {
      ok: true,
      contractVersion: 2,
      mode,
      action,
      ...tierField,
      pending: true,
      requestId: opts.requestId,
      sessionId: opts.sessionId,
      sessionScope: opts.sessionScope,
      reply: out.reply || opts.pendingReplyText
    };
  }
  if (out.record) {
    return {
      ok: out.record.status !== "error",
      contractVersion: 2,
      mode: out.record.status === "error" ? "unhandled" : mode,
      action,
      ...tierField,
      pending: false,
      requestId: opts.requestId,
      sessionId: opts.sessionId,
      sessionScope: opts.sessionScope,
      reply: out.record.reply,
      ...out.record.model ? { model: out.record.model } : {},
      ...out.record.failureKind ? { failureKind: out.record.failureKind } : {},
      ...out.record.stepReached ? { stepReached: out.record.stepReached } : {},
      ...out.record.humanReason ? { humanReason: out.record.humanReason } : {},
      ...out.record.handoffPackage ? { handoffPackage: out.record.handoffPackage } : {},
      ...out.record.approvalId ? { approvalId: out.record.approvalId } : {}
    };
  }
  return {
    ok: true,
    contractVersion: 2,
    mode,
    action,
    ...tierField,
    pending: false,
    requestId: opts.requestId,
    sessionId: opts.sessionId,
    sessionScope: opts.sessionScope,
    reply: opts.fallbackReply || "\u{1F4AC} \u5DF2\u53D1\u9001\u3002"
  };
}

// parts/remote-commander/reply-tracker.ts
var MAX_REPLIES = 100;
var REPLY_TTL_MS = 30 * 60 * 1e3;
var DEFAULT_SLICE_TIMEOUT_MS = 45e3;
var DEFAULT_TOTAL_TIMEOUT_MS = 5 * 60 * 1e3;
var PENDING_REPLY_TEXT = "\u23F3 \u7535\u8111\u7AEF\u6B63\u5728\u4E3A\u4F60\u6DF1\u5EA6\u601D\u8003\uFF0C\u5B8C\u6210\u540E\u4F1A\u81EA\u52A8\u5C06\u5B8C\u6574\u56DE\u7B54\u9001\u56DE\u624B\u673A\u5BF9\u8BDD\u2026";
var INPUT_REQUIRED_REPLY_TEXT = "\u23F8 \u7535\u8111\u7AEF\u6B63\u5728\u7B49\u5F85\u4F60\u7684\u786E\u8BA4/\u5BA1\u6279\uFF0C\u8BF7\u5728\u7535\u8111\u7A97\u53E3\u67E5\u770B";
var RemoteReplyTracker = class {
  entries = /* @__PURE__ */ new Map();
  sliceTimeoutMs;
  totalTimeoutMs;
  constructor(opts = {}) {
    this.sliceTimeoutMs = opts.sliceTimeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS;
    this.totalTimeoutMs = opts.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  }
  prune(now = Date.now()) {
    for (const [k, v] of this.entries) {
      if (now - v.updatedAtMs > REPLY_TTL_MS) this.entries.delete(k);
    }
    while (this.entries.size > MAX_REPLIES) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }
  save(rec) {
    const now = Date.now();
    this.prune(now);
    this.entries.delete(rec.requestId);
    this.entries.set(rec.requestId, { record: { ...rec }, updatedAtMs: now });
    this.prune(now);
  }
  get(requestId) {
    const clean2 = requestId.trim();
    if (!clean2) return void 0;
    this.prune();
    const hit = this.entries.get(clean2);
    return hit ? { ...hit.record } : void 0;
  }
  updateProgress(requestId, patch) {
    const clean2 = requestId.trim();
    if (!clean2) return;
    const hit = this.entries.get(clean2);
    if (!hit || hit.record.status !== "pending") return;
    this.save({
      ...hit.record,
      ...patch.progressText !== void 0 ? { progressText: patch.progressText } : {},
      ...patch.backgroundAppActive !== void 0 ? { backgroundAppActive: patch.backgroundAppActive } : {},
      ...patch.appName !== void 0 ? { appName: patch.appName } : {}
    });
  }
  list(filter = {}) {
    this.prune();
    const mobFilter = typeof filter.mobileSessionId === "string" ? filter.mobileSessionId.trim() : "";
    const sinceMs = typeof filter.since === "string" && filter.since.trim() ? Date.parse(filter.since.trim()) : NaN;
    const out = [];
    for (const { record } of this.entries.values()) {
      if (mobFilter && record.mobileSessionId !== mobFilter) continue;
      if (Number.isFinite(sinceMs)) {
        const ts = Date.parse(record.completedAt || record.createdAt);
        if (Number.isFinite(ts) && ts <= sinceMs) continue;
      }
      out.push({ ...record });
    }
    return out;
  }
  finalize(chassis, rec) {
    this.save(rec);
    try {
      chassis.timeline?.append({
        kind: "sync",
        topic: "remote.reply",
        actor: rec.sessionScope === "life" ? "life-brain" : "coordinator",
        to: `mobile:${rec.mobileSessionId}`,
        summary: clipText2(rec.reply, 160),
        data: {
          requestId: rec.requestId,
          mobileSessionId: rec.mobileSessionId,
          dshSessionId: rec.dshSessionId,
          sessionScope: rec.sessionScope,
          status: rec.status
        }
      });
    } catch {
    }
    try {
      chassis.emit("remote.reply", { ...rec });
    } catch {
    }
    return rec;
  }
  async dispatchAndWait(params) {
    const { requestId, mobileSessionId, dshSessionId, sessionScope, waitMs, rt, chassis } = params;
    const createdAt = (/* @__PURE__ */ new Date()).toISOString();
    let cursor = -1;
    if (typeof rt.getState === "function") {
      try {
        cursor = (await rt.getState(dshSessionId))?.cursor ?? -1;
      } catch {
        cursor = -1;
      }
    }
    const unregisterTurn = registerActiveMobileTurn({
      requestId,
      mobileSessionId,
      dshSessionId,
      preferFallbackFlash: params.preferFallbackFlash,
      skipMobileTools: params.skipMobileTools,
      resumeAfterHandoff: params.resumeAfterHandoff,
      startedAt: createdAt
    });
    let sendRes;
    try {
      sendRes = params.sendFn ? await params.sendFn() : await rt.send(dshSessionId, params.prompt ?? "", "queue");
    } catch (err) {
      unregisterTurn();
      return { ok: false, pending: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (sendRes?.accepted === false || sendRes?.ok === false) {
      unregisterTurn();
      return { ok: false, pending: false, error: sendRes.error || sendRes.reply || "\u4F1A\u8BDD\u6682\u5FD9\uFF0C\u6D88\u606F\u672A\u88AB\u63A5\u6536" };
    }
    const baseRecord = {
      requestId,
      mobileSessionId,
      dshSessionId,
      sessionScope,
      createdAt
    };
    if (typeof rt.waitForReply !== "function") {
      unregisterTurn();
      const immediate = typeof sendRes?.reply === "string" ? sendRes.reply.trim() : "";
      if (immediate) {
        const rec = this.finalize(chassis, {
          ...baseRecord,
          ok: true,
          status: "done",
          reply: immediate,
          completedAt: (/* @__PURE__ */ new Date()).toISOString()
        });
        return { ok: true, pending: false, record: rec };
      }
      return { ok: true, pending: false, noWaitSupport: true };
    }
    this.save({ ...baseRecord, ok: true, status: "pending", reply: PENDING_REPLY_TEXT });
    const signal = chassis.signal ?? new AbortController().signal;
    const completionPromise = (async () => {
      const deadline = Date.now() + this.totalTimeoutMs;
      const latestProgress = () => {
        const cur = this.entries.get(requestId)?.record;
        return {
          ...cur?.progressText ? { progressText: cur.progressText } : {},
          ...cur?.backgroundAppActive !== void 0 ? { backgroundAppActive: cur.backgroundAppActive } : {},
          ...cur?.appName ? { appName: cur.appName } : {}
        };
      };
      const failClassified = (info) => this.finalize(chassis, {
        ...baseRecord,
        ...latestProgress(),
        ok: false,
        status: "error",
        reply: info.humanReason,
        failureKind: info.failureKind,
        stepReached: info.stepReached,
        humanReason: info.humanReason,
        ...info.handoffPackage ? { handoffPackage: info.handoffPackage } : {},
        ...info.approvalId ? { approvalId: info.approvalId } : {},
        completedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      try {
        let emptyIdleGraceUsed = false;
        while (!signal.aborted) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            return failClassified({ failureKind: "tool_timeout", stepReached: "wait", humanReason: "\u7535\u8111\u7AEF\u601D\u8003\u8D85\u65F6\uFF08\u8D85\u8FC7 5 \u5206\u949F\u672A\u6536\u5230\u56DE\u590D\uFF09\uFF0C\u8BF7\u5728\u7535\u8111\u7A97\u53E3\u67E5\u770B\u3002" });
          }
          const prevCursor = cursor;
          const sliceMs = Math.min(this.sliceTimeoutMs, remaining);
          const waited = await rt.waitForReply(dshSessionId, {
            afterSeq: cursor,
            timeoutMs: sliceMs,
            maxMessages: 50,
            signal
          });
          if (signal.aborted) return void 0;
          if (typeof waited.cursor === "number" && waited.cursor > cursor) {
            cursor = waited.cursor;
          }
          if (waited.reason === "idle") {
            const text3 = typeof waited.reply === "string" ? waited.reply.trim() : "";
            if (waited.lastToolError || waited.interrupted) {
              return failClassified(classifyRemoteFailure({
                reason: waited.reason,
                lastToolError: waited.lastToolError,
                interrupted: waited.interrupted,
                reply: text3,
                stepSummaries: waited.stepSummaries,
                dshSessionId,
                pendingInput: waited.pendingInput
              }));
            }
            if (text3) {
              return this.finalize(chassis, {
                ...baseRecord,
                ...latestProgress(),
                ok: true,
                status: "done",
                reply: text3,
                ...waited.model ? { model: waited.model } : {},
                ...waited.provider ? { provider: waited.provider } : {},
                completedAt: (/* @__PURE__ */ new Date()).toISOString()
              });
            }
            const st = typeof rt.getState === "function" ? await rt.getState(dshSessionId).catch(() => null) : null;
            if (st?.running) continue;
            if (!emptyIdleGraceUsed && (typeof st?.cursor === "number" && st.cursor > cursor || typeof waited.cursor !== "number" || waited.cursor <= prevCursor)) {
              emptyIdleGraceUsed = true;
              continue;
            }
            return failClassified(classifyRemoteFailure({ reason: waited.reason, dshSessionId, stepSummaries: waited.stepSummaries }));
          }
          if (waited.reason === "input-required") {
            const pendingApr = getLatestApprovalForSession(dshSessionId);
            return this.finalize(chassis, {
              ...baseRecord,
              ...latestProgress(),
              ok: true,
              status: "input_required",
              reply: INPUT_REQUIRED_REPLY_TEXT,
              failureKind: "approval_required",
              humanReason: INPUT_REQUIRED_REPLY_TEXT,
              ...pendingApr ? { approvalId: pendingApr.approvalId } : {},
              completedAt: (/* @__PURE__ */ new Date()).toISOString()
            });
          }
          if (waited.reason === "timeout") continue;
          return failClassified(classifyRemoteFailure({
            reason: waited.reason,
            interrupted: waited.interrupted || waited.reason === "aborted" || waited.reason === "cancelled",
            lastToolError: waited.lastToolError,
            stepSummaries: waited.stepSummaries,
            dshSessionId
          }));
        }
      } catch (err) {
        if (signal.aborted) return void 0;
        return failClassified(classifyRemoteFailure({
          reason: "error",
          lastToolError: err instanceof Error ? err.message : String(err),
          dshSessionId
        }));
      } finally {
        unregisterTurn();
      }
      return void 0;
    })();
    void completionPromise.catch(() => void 0);
    if (waitMs <= 0) {
      return { ok: true, pending: true, reply: PENDING_REPLY_TEXT };
    }
    let timer;
    const raced = await Promise.race([
      completionPromise.then((rec) => ({ timedOut: false, rec })),
      new Promise((resolve19) => {
        timer = setTimeout(() => resolve19({ timedOut: true }), waitMs);
        timer.unref?.();
      })
    ]);
    if (timer) clearTimeout(timer);
    if (raced.timedOut || !raced.rec) {
      return { ok: true, pending: true, reply: PENDING_REPLY_TEXT };
    }
    return {
      ok: raced.rec.status !== "error",
      pending: false,
      record: raced.rec
    };
  }
};
function toCommandResultFromOutcome(out, opts) {
  return buildCommandResultFromOutcome(out, { ...opts, pendingReplyText: PENDING_REPLY_TEXT });
}

// parts/remote-commander/router.ts
import { randomUUID as randomUUID4 } from "node:crypto";
import { basename as basename8, join as join53 } from "node:path";

// parts/remote-commander/life-cleanup.ts
import { existsSync as existsSync46, readdirSync as readdirSync15, rmSync as rmSync10, statSync as statSync17 } from "node:fs";
import { join as join52 } from "node:path";

// parts/remote-commander/life-session.ts
import { mkdirSync as mkdirSync23 } from "node:fs";
import { join as join51 } from "node:path";

// parts/remote-commander/structured.ts
function formatStructuredRemotePrompt(input) {
  const quotes = Array.isArray(input.ownerQuotes) ? input.ownerQuotes.map((q) => String(q ?? "").trim()).filter(Boolean) : [];
  const factLines = Array.isArray(input.facts) ? input.facts.map((f) => `- ${String(f ?? "").trim()}`).filter((s) => s.length > 2) : input.facts && typeof input.facts === "object" ? Object.entries(input.facts).map(([k, v]) => `- ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`) : [];
  const rawDraft = typeof input.l1Draft === "string" ? input.l1Draft.trim() : "";
  const blocks = [];
  if (input.taskId) blocks.push(`\u5173\u8054\u4EFB\u52A1\u5355\u53F7\uFF1A${input.taskId}`);
  if (quotes.length > 0) blocks.push(`\u3010\u673A\u4E3B\u539F\u8BDD\u3011
${quotes.map((q) => `> ${q}`).join("\n")}`);
  else if (input.text.trim()) blocks.push(`\u3010\u673A\u4E3B\u539F\u8BDD\u3011
> ${input.text.trim()}`);
  if (factLines.length > 0) blocks.push(`\u3010\u73B0\u573A\u4E8B\u5B9E\u3011
${factLines.join("\n")}`);
  if (rawDraft) blocks.push(`\u3010\u7AEF\u4FA7\u53C2\u8003\u8349\u7A3F\u3011
${rawDraft}`);
  if (quotes.length > 0 && input.text.trim() && !quotes.includes(input.text.trim())) blocks.push(`\u3010\u8865\u5145\u8BF4\u660E\u3011
${input.text.trim()}`);
  return blocks.join("\n\n").trim() || input.text.trim();
}
function hasStructuredFields(input) {
  return Boolean(
    input.escalateToMainBrain || input.directWorker || input.roleId || input.tier && input.tier !== "auto" || input.contextMode || input.facts !== void 0 || input.ownerQuotes !== void 0 || input.l1Draft !== void 0
  );
}

// parts/remote-commander/life-session.ts
var LIFE_SESSION_TITLE = "\u{1F4F1} ShellMind \u968F\u8EAB\u5927\u8111";
var TOPIC_SWITCH_PREFIX = "[\u{1F4F1} \u624B\u673A\u5207\u6362\u4E86\u65B0\u5BF9\u8BDD\uFF0C\u8BF7\u72EC\u7ACB\u56DE\u7B54\u4EE5\u4E0B\u65B0\u95EE\u9898\uFF0C\u65E0\u9700\u5EF6\u7EED\u4E0A\u65B9\u65E7\u8BDD\u9898]\n\n";
var inflightSpawns = /* @__PURE__ */ new Map();
var warmedSessions = /* @__PURE__ */ new Set();
function stripLifeDraftBoilerplate(raw2) {
  if (typeof raw2 !== "string") return "";
  let text3 = raw2.replace(/^\uFEFF/, "").trim();
  if (!text3) return "";
  text3 = text3.replace(/\[前序参考草稿（供主脑审视甄别）\]\s*/g, "").replace(/\[端侧参考草稿\]\s*/g, "").replace(/【端侧参考草稿】\s*/g, "").replace(/（仅作参考，请主脑核实后回答）\s*/g, "");
  const filtered = text3.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return true;
    if (/^\[?(?:前序状态|端侧状态|错误状态|status|errorCode)[:：\s]/i.test(trimmed)) return false;
    if (/^(?:⚠️|❌)\s*(?:端侧|前序|L1).*(?:失败|超时|未连上|不可用|错误)/i.test(trimmed)) return false;
    return true;
  }).join("\n").trim();
  return filtered;
}
async function resolveOrCreateLifeSession(_mobileSessionId, _mobileSessionTitle, deps) {
  const dedupeKey = `${deps.store.filePath}::default`;
  const existing = inflightSpawns.get(dedupeKey);
  if (existing) return existing;
  const task = (async () => {
    const lifeWorkspaceDir = join51(deps.homeDir, "mobile-life-workspace");
    mkdirSync23(lifeWorkspaceDir, { recursive: true });
    const rt = deps.getRuntime?.();
    if (!rt || typeof rt.spawn !== "function") {
      return { ok: false, error: "\u5F53\u524D\u7535\u8111\u7AEF\u4F1A\u8BDD\u5F15\u64CE\u5C1A\u672A\u5C31\u7EEA\uFF0C\u8BF7\u5148\u6253\u5F00\u6216\u767B\u5F55 DeepSeek \u5BA2\u6237\u7AEF\u3002" };
    }
    const cachedSid = deps.store.getLifeSessionId("default");
    if (cachedSid) {
      if (typeof rt.getState === "function") {
        let stateCheckError = false;
        let st;
        try {
          st = await rt.getState(cachedSid);
        } catch {
          stateCheckError = true;
        }
        const isExplicitlyNotFound = !stateCheckError && (st === null || st?.notFound === true || st !== void 0 && !st.active && st.cursor < 0 && !st.transientError);
        if (!isExplicitlyNotFound) {
          return { ok: true, sessionId: cachedSid, reused: true, lifeWorkspaceDir };
        }
      } else {
        return { ok: true, sessionId: cachedSid, reused: true, lifeWorkspaceDir };
      }
    }
    const hasCompanionBrain = Boolean(deps.chassis.getRoles?.().some((r) => r.id === "companion.brain"));
    try {
      const spawned = await rt.spawn({
        roleId: hasCompanionBrain ? "companion.brain" : "",
        cwd: lifeWorkspaceDir,
        title: LIFE_SESSION_TITLE
      });
      const newSid = typeof spawned?.sessionId === "string" ? spawned.sessionId.trim() : "";
      if (!newSid) return { ok: false, error: "\u521B\u5EFA\u968F\u8EAB\u5927\u8111\u4F1A\u8BDD\u672A\u8FD4\u56DE\u6709\u6548\u7684 sessionId" };
      deps.store.setLifeSessionId("default", newSid);
      return { ok: true, sessionId: newSid, reused: false, lifeWorkspaceDir };
    } catch (err) {
      return {
        ok: false,
        error: `\u521B\u5EFA\u968F\u8EAB\u5927\u8111\u4F1A\u8BDD\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`
      };
    }
  })().finally(() => {
    if (inflightSpawns.get(dedupeKey) === task) inflightSpawns.delete(dedupeKey);
  });
  inflightSpawns.set(dedupeKey, task);
  return task;
}
function hasExplicitStructuredFacts(input) {
  return Boolean(
    input.facts !== void 0 || Array.isArray(input.ownerQuotes) && input.ownerQuotes.some((q) => String(q ?? "").trim().length > 0) || typeof input.l1Draft === "string" && stripLifeDraftBoilerplate(input.l1Draft).length > 0 || typeof input.taskId === "string" && input.taskId.trim().length > 0
  );
}
function buildCompanionHeader(input) {
  if (input.skipMobileTools === true || input.resumeAfterHandoff === true) {
    return "[ShellMind \u968F\u8EAB\u4E3B\u8111 \xB7 \u4EC5\u63A8\u7406\u603B\u7ED3] \u8BF7\u76F4\u63A5\u57FA\u4E8E\u5DF2\u6709\u4E0A\u4E0B\u6587\u63A8\u7406\u56DE\u7B54\uFF0C\u4E0D\u8981\u518D\u8C03\u7528 wb_mobile \u624B\u673A\u5DE5\u5177\u3002";
  }
  const flashHint = input.preferFallbackFlash === true ? ", preferFallbackFlash: true" : "";
  return `[ShellMind \u968F\u8EAB\u4E3B\u8111] \u76F4\u63A5\u5904\u7406\u63A8\u7406\u4E0E\u603B\u7ED3\uFF1B\u4EFB\u4F55\u624B\u673A App \u641C\u7D22/\u6BD4\u4EF7/\u8BA2\u7968/\u591A\u6B65 UI \u64CD\u4F5C\uFF0C\u4E25\u7981\u81EA\u884C\u904D\u5386 UI \u6811\uFF0C\u8BF7\u5355\u6B21\u8C03\u7528 wb_mobile({ op: "delegate_errand", goal, app${flashHint} }) \u59D4\u6D3E\u5916\u52E4\u8F7B\u9A91\u6267\u884C\u5E76\u6C47\u603B\u6458\u8981\u3002`;
}
async function dispatchLifePrompt(input, opts, deps) {
  const life = await resolveOrCreateLifeSession(opts.mobileSessionId, input.mobileSessionTitle, deps);
  if (!life.ok || !life.sessionId) {
    return {
      ok: false,
      contractVersion: 2,
      mode: "unhandled",
      action: "life_chat",
      ...opts.effectiveTier ? { effectiveTier: opts.effectiveTier } : {},
      requestId: opts.requestId,
      sessionScope: "life",
      reply: life.error || "\u968F\u8EAB\u5927\u8111\u4F1A\u8BDD\u672A\u5C31\u7EEA"
    };
  }
  const rt = deps.getRuntime?.();
  if (!rt || typeof rt.send !== "function") {
    return {
      ok: false,
      contractVersion: 2,
      mode: "unhandled",
      action: "life_chat",
      ...opts.effectiveTier ? { effectiveTier: opts.effectiveTier } : {},
      requestId: opts.requestId,
      sessionId: life.sessionId,
      sessionScope: "life",
      reply: "\u5F53\u524D\u7535\u8111\u7AEF\u4F1A\u8BDD\u5F15\u64CE\u5C1A\u672A\u5C31\u7EEA\u3002"
    };
  }
  const prevMobileSid = deps.store.getLastLifeMobileSessionId?.() || "";
  const switchedTopic = Boolean(life.reused && prevMobileSid && prevMobileSid !== opts.mobileSessionId);
  deps.store.setLastLifeMobileSessionId?.(opts.mobileSessionId);
  if (input.userApprovedOnce === true) {
    grantUserApprovedOnce(life.sessionId, 1);
  }
  const cleanedDraft = typeof input.l1Draft === "string" ? stripLifeDraftBoilerplate(input.l1Draft) : void 0;
  const cleanedText = stripLifeDraftBoilerplate(input.text);
  const cleanedInput = {
    ...input,
    text: cleanedText || input.text.trim(),
    ...cleanedDraft !== void 0 ? { l1Draft: cleanedDraft || void 0 } : {}
  };
  const body = hasExplicitStructuredFacts(cleanedInput) ? formatStructuredRemotePrompt(cleanedInput) : cleanedInput.text.trim();
  const needsHeader = !life.reused || !warmedSessions.has(life.sessionId) || switchedTopic || input.skipMobileTools === true || input.resumeAfterHandoff === true || input.preferFallbackFlash === true;
  warmedSessions.add(life.sessionId);
  const prefix = `${switchedTopic ? TOPIC_SWITCH_PREFIX : ""}${needsHeader ? `${buildCompanionHeader(input)}

` : ""}`;
  const cleanPrompt = `${prefix}${body}`.trim();
  if (deps.replyTracker) {
    const out = await deps.replyTracker.dispatchAndWait({
      requestId: opts.requestId,
      mobileSessionId: opts.mobileSessionId,
      dshSessionId: life.sessionId,
      sessionScope: "life",
      waitMs: opts.waitMs,
      rt,
      chassis: deps.chassis,
      prompt: cleanPrompt,
      preferFallbackFlash: input.preferFallbackFlash === true,
      skipMobileTools: input.skipMobileTools === true,
      resumeAfterHandoff: input.resumeAfterHandoff === true
    });
    return toCommandResultFromOutcome(out, {
      requestId: opts.requestId,
      sessionId: life.sessionId,
      sessionScope: "life",
      effectiveTier: opts.effectiveTier,
      fallbackReply: "\u{1F4AC} \u5DF2\u9001\u8FBE\u968F\u8EAB\u5927\u8111\uFF0C\u7A0D\u540E\u53EF\u67E5\u770B\u56DE\u590D\u3002"
    });
  }
  try {
    const sent = await rt.send(life.sessionId, cleanPrompt, "queue");
    if (sent.accepted === false) {
      return {
        ok: false,
        contractVersion: 2,
        mode: "unhandled",
        action: "life_chat",
        requestId: opts.requestId,
        sessionId: life.sessionId,
        sessionScope: "life",
        reply: sent.reply || "\u968F\u8EAB\u5927\u8111\u4F1A\u8BDD\u6682\u5FD9"
      };
    }
    return {
      ok: true,
      contractVersion: 2,
      mode: "life",
      action: "life_chat",
      pending: false,
      requestId: opts.requestId,
      sessionId: life.sessionId,
      sessionScope: "life",
      reply: sent.reply?.trim() || "\u{1F4AC} \u5DF2\u9001\u8FBE\u968F\u8EAB\u5927\u8111\u3002"
    };
  } catch (err) {
    return {
      ok: false,
      contractVersion: 2,
      mode: "unhandled",
      action: "life_chat",
      requestId: opts.requestId,
      sessionId: life.sessionId,
      sessionScope: "life",
      reply: `\u53D1\u9001\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`
    };
  }
}

// parts/remote-commander/life-cleanup.ts
var LEGACY_PRIMARY_LIFE_SESSION_ID2 = "session-23a627cb-6fad-4d2b-9c27-78d54fa9368f";
function encodeWorkspaceSessionDirName(dirPath) {
  const normalized = dirPath.replace(/[\\/]+$/, "");
  const slug = normalized.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `--${slug}--`;
}
function findMatchingProjectSessionDirs(sessionsRoot, workspaceDir, suffixName) {
  if (!existsSync46(sessionsRoot)) return [];
  const exactName = encodeWorkspaceSessionDirName(workspaceDir).toLowerCase();
  const out = [];
  for (const entry of readdirSync15(sessionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    if (lower === exactName || lower.endsWith(`-${suffixName}--`)) {
      out.push(join52(sessionsRoot, entry.name));
    }
  }
  return out;
}
function listSessionDirsSorted(projectSessionsDirs) {
  const seen = /* @__PURE__ */ new Set();
  const items = [];
  for (const projDir of projectSessionsDirs) {
    if (!existsSync46(projDir)) continue;
    for (const entry of readdirSync15(projDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      const full = join52(projDir, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync17(full).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      items.push({ id: entry.name, dir: full, mtimeMs });
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items;
}
async function runLifeSessionCleanup(body, deps) {
  const dshRoot = typeof body.dshRoot === "string" && body.dshRoot.trim() ? body.dshRoot.trim() : resolveDshRoot();
  const sessionsRoot = join52(dshRoot, "sessions");
  const lifeWorkspaceDir = join52(deps.homeDir, "mobile-life-workspace");
  const errandWorkspaceDir = join52(deps.homeDir, "mobile-errand-tmp");
  const targetTitle = typeof body.title === "string" && body.title.trim() ? body.title.trim() : LIFE_SESSION_TITLE;
  const lifeProjDirs = findMatchingProjectSessionDirs(sessionsRoot, lifeWorkspaceDir, "mobile-life-workspace");
  const existing = listSessionDirsSorted(lifeProjDirs);
  const explicitKeep = typeof body.keepSessionId === "string" ? body.keepSessionId.trim() : "";
  const storeKeep = deps.store.getLifeSessionId("default").trim();
  const legacyHit = existing.find((s) => s.id === LEGACY_PRIMARY_LIFE_SESSION_ID2)?.id || "";
  const keepSessionId = explicitKeep || (storeKeep && (existing.length === 0 || existing.some((s) => s.id === storeKeep)) ? storeKeep : "") || legacyHit || storeKeep || existing[0]?.id || "";
  const deleteSet = /* @__PURE__ */ new Set();
  for (const s of existing) {
    if (s.id !== keepSessionId) deleteSet.add(s.id);
  }
  if (Array.isArray(body.deleteSessionIds)) {
    for (const raw2 of body.deleteSessionIds) {
      const id = typeof raw2 === "string" ? raw2.trim() : "";
      if (id && id !== keepSessionId) deleteSet.add(id);
    }
  }
  const rt = deps.getRuntime?.();
  const deletedSessionIds = [];
  for (const sid of deleteSet) {
    if (rt && typeof rt.deleteSession === "function") {
      await rt.deleteSession(sid).catch(() => {
      });
    }
    for (const projDir of lifeProjDirs) {
      const target = join52(projDir, sid);
      if (existsSync46(target)) {
        try {
          rmSync10(target, { recursive: true, force: true });
        } catch {
        }
      }
    }
    deletedSessionIds.push(sid);
  }
  const errandProjDirs = findMatchingProjectSessionDirs(sessionsRoot, errandWorkspaceDir, "mobile-errand-tmp");
  const errandSessions = listSessionDirsSorted(errandProjDirs);
  const deletedErrandIds = [];
  for (const s of errandSessions) {
    if (rt && typeof rt.deleteSession === "function") {
      await rt.deleteSession(s.id).catch(() => {
      });
    }
    if (existsSync46(s.dir)) {
      try {
        rmSync10(s.dir, { recursive: true, force: true });
      } catch {
      }
    }
    deletedErrandIds.push(s.id);
  }
  let renamed = false;
  if (keepSessionId) {
    deps.store.setLifeSessionId("default", keepSessionId);
    if (rt && typeof rt.renameSession === "function") {
      const ren = await rt.renameSession(keepSessionId, targetTitle).catch(() => null);
      renamed = !ren || ren.ok !== false;
    }
  }
  const remainingSessionIds = listSessionDirsSorted(lifeProjDirs).map((s) => s.id);
  return {
    ok: true,
    keepSessionId,
    title: targetTitle,
    renamed,
    deletedSessionIds,
    deletedErrandIds,
    remainingSessionIds
  };
}
function handleRemoteApproveRequest(body, deps, _req, res) {
  const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
  const rawDecision = typeof body.decision === "string" ? body.decision.trim().toLowerCase() : "";
  const decision = rawDecision === "approved" || rawDecision === "approve" || rawDecision === "allow" ? "approved" : rawDecision === "rejected" || rawDecision === "reject" || rawDecision === "deny" ? "rejected" : null;
  if (!approvalId || !decision) {
    const out2 = { ok: false, error: "\u9700\u8981\u63D0\u4F9B approvalId \u548C decision\uFF08approved | rejected\uFF09\u3002" };
    if (res) sendJson8(res, 400, out2);
    return out2;
  }
  const result = resolveMobileApproval(approvalId, decision);
  try {
    deps.chassis.emit("remote.approval", {
      approvalId: result.approvalId,
      decision: result.decision,
      found: result.found,
      resolved: true,
      at: (/* @__PURE__ */ new Date()).toISOString()
    });
  } catch {
  }
  const out = { ...result };
  if (res) sendJson8(res, 200, out);
  return out;
}

// parts/remote-commander/parser.ts
var HELP_SET = /* @__PURE__ */ new Set(["/help", "help", "/wb", "wb", "\u5E2E\u52A9", "\u83DC\u5355", "\u6307\u4EE4", "\u600E\u4E48\u7528", "\u547D\u4EE4", "\u5FEB\u6377\u6307\u4EE4"]);
var STATUS_SET = /* @__PURE__ */ new Set(["/status", "status", "/s", "\u8FDB\u5EA6", "\u72B6\u6001", "\u770B\u770B\u8FDB\u5EA6", "\u67E5\u8FDB\u5EA6", "\u67E5\u770B\u8FDB\u5EA6", "\u5728\u5E72\u561B", "\u505A\u5230\u54EA\u4E86", "\u60C5\u51B5"]);
var PAUSE_SET = /* @__PURE__ */ new Set(["/pause", "pause", "\u6682\u505C", "\u5148\u505C\u4E00\u4E0B", "\u6682\u505C\u6D3E\u5355", "\u522B\u6D3E\u5355\u4E86", "\u505C\u4E00\u4E0B"]);
var RESUME_SET = /* @__PURE__ */ new Set(["/resume", "resume", "\u7EE7\u7EED", "\u6062\u590D", "\u5F00\u95F8", "\u6062\u590D\u6D3E\u5355", "\u7EE7\u7EED\u5E72\u6D3B"]);
var RESTART_SET = /* @__PURE__ */ new Set(["/restart", "restart", "\u91CD\u542F", "\u91CD\u542F\u4E00\u4E0B", "\u9759\u9ED8\u91CD\u542F"]);
var REINCARNATE_SET = /* @__PURE__ */ new Set(["/reincarnate", "reincarnate", "/rebirth", "\u8F6C\u751F", "\u4E3B\u63A7\u8F6C\u751F", "\u6362\u4E3B\u63A7", "\u6362\u65B0\u4E3B\u63A7", "\u65B0\u5F00\u4E3B\u63A7", "\u91CD\u7F6E\u4E3B\u63A7"]);
var YES_WORDS = /* @__PURE__ */ new Set(["\u540C\u610F", "\u597D", "\u597D\u7684", "\u901A\u8FC7", "\u53EF\u4EE5", "\u884C", "\u786E\u5B9A", "\u6279\u51C6", "\u91C7\u7528", "\u5C31\u8FD9\u4E2A", "ok", "yes", "y"]);
var NO_WORDS = /* @__PURE__ */ new Set(["\u62D2\u7EDD", "\u4E0D\u540C\u610F", "\u5426", "\u53D6\u6D88", "\u7B97\u4E86", "\u4E0D\u884C", "\u8DF3\u8FC7", "no", "n"]);
function stripTrailingPunct(text3) {
  return text3.trim().replace(/[。！？!?,，、；;.\s]+$/g, "");
}
function parseRemoteCommand(rawText, openQuestions = []) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) return { kind: "help" };
  const clean2 = stripTrailingPunct(trimmed);
  const lower = clean2.toLowerCase();
  if (HELP_SET.has(lower)) return { kind: "help" };
  if (STATUS_SET.has(lower)) return { kind: "status" };
  if (PAUSE_SET.has(lower)) return { kind: "pause" };
  if (RESUME_SET.has(lower)) return { kind: "resume" };
  if (RESTART_SET.has(lower)) return { kind: "restart" };
  if (REINCARNATE_SET.has(lower)) return { kind: "reincarnate" };
  const reincarnateMatch = /^(?:\/reincarnate|\/rebirth|主控转生|转生|换新主控|重置主控)(?:\s*[:：]\s*|\s+)(.+)$/is.exec(trimmed);
  if (reincarnateMatch && reincarnateMatch[1].trim()) {
    return { kind: "reincarnate", note: reincarnateMatch[1].trim() };
  }
  const urgentMatch = /^(?:\/urgent|急单|加急)(?:\s*[:：]\s*|\s+)(.+)$/is.exec(trimmed) || /^⚡(?:\s*[:：]\s*|\s*)(.+)$/is.exec(trimmed);
  if (urgentMatch && urgentMatch[1].trim()) {
    return { kind: "ticket", text: urgentMatch[1].trim(), urgent: true };
  }
  const draftMatch = /^(?:\/draft|草稿|灵感|便签)(?:\s*[:：]\s*|\s+)(.+)$/is.exec(trimmed);
  if (draftMatch && draftMatch[1].trim()) {
    return { kind: "draft", text: draftMatch[1].trim() };
  }
  const ticketMatch = /^(?:\/ticket|\/todo|新建|待办|许愿|加个任务|加任务)(?:\s*[:：]\s*|\s+)(.+)$/is.exec(trimmed);
  if (ticketMatch) {
    const body = ticketMatch[1].trim();
    if (body) return { kind: "ticket", text: body };
  }
  const slashReply = /^\/(?:reply|decide)\s+(\S+)\s+(.+)$/is.exec(trimmed);
  if (slashReply) {
    const ref = slashReply[1].trim();
    const ans = slashReply[2].trim();
    const num = /^\d+$/.test(ref) ? Number(ref) : void 0;
    return {
      kind: "reply",
      ...num ? { index: num } : { questionRef: ref },
      answer: ans,
      explicit: true
    };
  }
  const slashSingleReply = /^\/(?:reply|decide)\s+(.+)$/is.exec(trimmed);
  if (slashSingleReply) {
    return {
      kind: "reply",
      answer: slashSingleReply[1].trim(),
      explicit: true
    };
  }
  const indexedZh = /^(\d{1,2})\s*(?:号|题)?\s*(?:选|[:：]|\s+)\s*(.+)$/is.exec(clean2);
  if (indexedZh) {
    return {
      kind: "reply",
      index: Number(indexedZh[1]),
      answer: indexedZh[2].trim(),
      explicit: true
    };
  }
  if (openQuestions.length > 0) {
    const bareNum = /^(\d{1,2})$/.exec(clean2);
    if (bareNum) {
      return { kind: "reply", answer: bareNum[1], explicit: false };
    }
    const pickNum = /^(?:选|第)\s*(\d{1,2})\s*个?$/.exec(clean2);
    if (pickNum) {
      return { kind: "reply", answer: pickNum[1], explicit: false };
    }
    if (YES_WORDS.has(lower) || NO_WORDS.has(lower)) {
      return { kind: "reply", answer: clean2, explicit: false };
    }
  }
  return { kind: "wish", text: trimmed };
}
function resolveOptionAnswer(question, rawAnswer) {
  const clean2 = rawAnswer.trim();
  const options = Array.isArray(question.options) ? question.options : [];
  if (options.length === 0) return clean2;
  if (/^\d{1,2}$/.test(clean2)) {
    const idx = Number(clean2);
    if (idx >= 1 && idx <= options.length) {
      return options[idx - 1];
    }
  }
  const pick2 = /^(?:选|第)\s*(\d{1,2})\s*个?$/.exec(clean2);
  if (pick2) {
    const idx = Number(pick2[1]);
    if (idx >= 1 && idx <= options.length) {
      return options[idx - 1];
    }
  }
  return clean2;
}

// parts/remote-commander/reincarnate.ts
async function rebindImTargets(sid, deps) {
  const targets = deps.store.getConfig().targets;
  for (const t of targets) {
    await bindChatToSession(deps.getDshIm, t.botId, t.targetId, sid).catch(() => {
    });
  }
}
async function ensureCoordinatorSession(deps) {
  let sid = deps.getCoordinatorSessionId().trim();
  let autoSpawned = false;
  let recovery = "";
  if (!sid && typeof deps.spawnCoordinator === "function") {
    try {
      const sp = await deps.spawnCoordinator({ reason: "remote-auto-start", wake: false });
      if (sp && sp.ok !== false && typeof sp.sessionId === "string" && sp.sessionId.trim()) {
        sid = sp.sessionId.trim();
        autoSpawned = true;
        recovery = typeof sp.recoverySummary === "string" ? sp.recoverySummary : "";
      }
    } catch {
    }
  }
  if (!sid) return { ok: false };
  return { ok: true, sessionId: sid, autoSpawned, recoverySummary: recovery };
}
async function runReincarnateCommand(note, actor, deps) {
  if (typeof deps.spawnCoordinator !== "function") {
    return {
      ok: false,
      mode: "unhandled",
      action: "reincarnate",
      reply: "\u5F53\u524D\u5BBF\u4E3B\u73AF\u5883\u6682\u4E0D\u652F\u6301\u81EA\u52A8\u62C9\u8D77\u65B0\u4E3B\u63A7\uFF0C\u8BF7\u5728\u7535\u8111\u7AEF\u65B0\u5EFA\u5BF9\u8BDD\u540E\u7ED1\u5B9A\u3002"
    };
  }
  let sp;
  try {
    sp = await deps.spawnCoordinator({ reason: "remote-reincarnate", wake: false });
  } catch (err) {
    return {
      ok: false,
      mode: "unhandled",
      action: "reincarnate",
      reply: `\u4E3B\u63A7\u8F6C\u751F\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`
    };
  }
  if (!sp || sp.ok === false || typeof sp.sessionId !== "string" || !sp.sessionId.trim()) {
    return {
      ok: false,
      mode: "unhandled",
      action: "reincarnate",
      reply: `\u4E3B\u63A7\u8F6C\u751F\u5931\u8D25\uFF1A${sp?.error || "\u672A\u80FD\u521B\u5EFA\u65B0\u4F1A\u8BDD"}`
    };
  }
  const sid = sp.sessionId.trim();
  const rec = sp.recoverySummary?.trim() || "\u7A7A\u767D\u5F00\u5C40";
  const prompt = note ? `[\u4E3B\u63A7\u8F6C\u751F\u4EA4\u63A5 \xB7 \u6765\u81EA ${actor}] \u4F60\u662F\u521A\u8F6C\u751F\u63A5\u68D2\u7684\u65B0\u4E3B\u63A7\u4F1A\u8BDD\u3002\u53F0\u9762\u78C1\u76D8\u6062\u590D\u6458\u8981\uFF1A${rec}\u3002
\u7528\u6237\u6700\u65B0\u4EA4\u4EE3\uFF1A${note}` : `[\u4E3B\u63A7\u8F6C\u751F\u4EA4\u63A5 \xB7 \u6765\u81EA ${actor}] \u4F60\u662F\u521A\u8F6C\u751F\u63A5\u68D2\u7684\u65B0\u4E3B\u63A7\u4F1A\u8BDD\uFF08\u4E0A\u4E0B\u6587\u5168\u65B0\u5E72\u51C0\uFF09\u3002\u53F0\u9762\u78C1\u76D8\u6062\u590D\u6458\u8981\uFF1A${rec}\u3002\u8BF7\u7B80\u77ED\u62A5\u5230\u5E76\u7EE7\u7EED\u8DDF\u8FDB\u53F0\u9762\u4E8B\u9879\u3002`;
  await deps.sendToCoordinator(sid, prompt);
  await rebindImTargets(sid, deps);
  return {
    ok: true,
    mode: "coordinator",
    action: "reincarnate",
    reply: "\u267B\uFE0F \u5DF2\u5B8C\u6210\u4E3B\u63A7\u8F6C\u751F\uFF01\u65B0\u4E3B\u63A7\u4F1A\u8BDD\u5DF2\u63A5\u7BA1\u53F0\u9762\u84DD\u56FE\u4E0E\u5DE5\u5355\uFF0C\u684C\u9762\u7A97\u53E3\u5DF2\u81EA\u52A8\u5207\u5165\u65B0\u5BF9\u8BDD\u3002",
    data: {
      sessionId: sid,
      previousSessionId: sp.previousSessionId ?? null,
      recoverySummary: rec
    }
  };
}
async function deliverOrAutoSpawnWish(wishText, actor, deps) {
  const ensured = await ensureCoordinatorSession(deps);
  if (!ensured.ok || !ensured.sessionId) {
    return {
      ok: false,
      mode: "unhandled",
      action: "wish",
      reply: `\u76EE\u524D\u8FD8\u6CA1\u6709\u5F00\u542F\u5DE5\u4F5C\u53F0\u603B\u63A7\u5BF9\u8BDD\u3002\u60F3\u8BB0\u4E3A\u5F85\u529E\u53EF\u4EE5\u76F4\u63A5\u53D1\u300C\u65B0\u5EFA\uFF1A${wishText.slice(0, 24)}\u300D\uFF0C\u6216\u5728\u7535\u8111\u7AEF\u5148\u5F00\u542F\u5DE5\u4F5C\u53F0\u3002`
    };
  }
  const sid = ensured.sessionId;
  const autoSpawned = Boolean(ensured.autoSpawned);
  const recovery = ensured.recoverySummary ?? "";
  const forwarded = await deps.sendToCoordinator(sid, `[\u6765\u81EA\u624B\u673A\u8FDC\u7A0B\u6D88\u606F \xB7 ${actor}] ${wishText}`);
  if (autoSpawned) await rebindImTargets(sid, deps);
  if (!forwarded.ok) {
    return {
      ok: false,
      mode: "unhandled",
      action: "wish",
      reply: `\u6682\u65F6\u8054\u7CFB\u4E0D\u4E0A\u603B\u63A7 AI\uFF08${forwarded.error || "\u4F1A\u8BDD\u5FD9"}\uFF09\u3002\u4F60\u4E5F\u53EF\u4EE5\u53D1\u300C\u65B0\u5EFA\uFF1Axxx\u300D\u76F4\u63A5\u6392\u8FDB\u4EFB\u52A1\u961F\u5217\u3002`
    };
  }
  return {
    ok: true,
    mode: "coordinator",
    action: "wish",
    sessionId: sid,
    sessionScope: "coordinator",
    reply: autoSpawned ? "\u{1F680} \u5F53\u524D\u5DE5\u7A0B\u5C1A\u672A\u5F00\u542F\u4E3B\u63A7\uFF0C\u5DF2\u81EA\u52A8\u62C9\u8D77\u65B0\u4E3B\u63A7\u4F1A\u8BDD\u5E76\u8F6C\u8FBE\u4F60\u7684\u9700\u6C42\uFF01" : "\u{1F4AC} \u5DF2\u628A\u4F60\u7684\u8BDD\u8F6C\u8FBE\u7ED9\u603B\u63A7 AI\uFF0C\u6709\u7ED3\u679C\u4F1A\u7B2C\u4E00\u65F6\u95F4\u901A\u77E5\u4F60\u3002",
    ...autoSpawned ? { data: { sessionId: sid, autoSpawned: true, recoverySummary: recovery } } : {}
  };
}
async function dispatchCoordinatorPrompt(prompt, actor, opts, deps) {
  const rt = deps.getRuntime?.();
  if (opts.trackReply && deps.replyTracker && rt && typeof rt.waitForReply === "function") {
    const ensured = await ensureCoordinatorSession(deps);
    if (ensured.ok && ensured.sessionId && !ensured.sessionId.startsWith("external:")) {
      const sid = ensured.sessionId;
      const out = await deps.replyTracker.dispatchAndWait({
        requestId: opts.requestId,
        mobileSessionId: opts.mobileSessionId,
        dshSessionId: sid,
        sessionScope: "coordinator",
        waitMs: opts.waitMs,
        rt,
        chassis: deps.chassis,
        sendFn: () => deps.sendToCoordinator(sid, `[\u6765\u81EA\u624B\u673A\u8FDC\u7A0B\u6D88\u606F \xB7 ${actor}] ${prompt}`)
      });
      if (ensured.autoSpawned) await rebindImTargets(sid, deps);
      return toCommandResultFromOutcome(out, {
        requestId: opts.requestId,
        sessionId: sid,
        sessionScope: "coordinator",
        effectiveTier: opts.effectiveTier,
        fallbackReply: "\u{1F4AC} \u5DF2\u628A\u4F60\u7684\u8BDD\u8F6C\u8FBE\u7ED9\u603B\u63A7 AI\uFF0C\u6709\u7ED3\u679C\u4F1A\u7B2C\u4E00\u65F6\u95F4\u901A\u77E5\u4F60\u3002"
      });
    }
  }
  const res = await deliverOrAutoSpawnWish(prompt, actor, deps);
  return {
    ...res,
    ...opts.contractV2 || opts.effectiveTier ? { contractVersion: 2 } : {},
    ...opts.effectiveTier ? { effectiveTier: opts.effectiveTier } : {}
  };
}

// parts/remote-commander/local-verbs.ts
async function executeLocalParsedCommand(parsed, snap, actor, callTool, deps) {
  if (parsed.kind === "help") return { ok: true, mode: "local", action: "help", reply: formatHelpCard() };
  if (parsed.kind === "status") return { ok: true, mode: "local", action: "status", reply: formatStatusCard(snap), data: snap };
  if (parsed.kind === "pause") {
    setWorkspacePaused(deps.workspaceDir, true, `remote:${actor}`);
    deps.chassis.emit("remote.updated", { paused: true, at: (/* @__PURE__ */ new Date()).toISOString() });
    return {
      ok: true,
      mode: "local",
      action: "pause",
      data: { paused: true },
      reply: "\u23F8 \u5DF2\u6682\u505C\u81EA\u52A8\u5F80\u4E0B\u6D3E\u5355\uFF01\u6B63\u5728\u505A\u7684\u4EFB\u52A1\u4F1A\u5B89\u5168\u6536\u5C3E\uFF0C\u65B0\u4EFB\u52A1\u4F1A\u5148\u6392\u961F\u7B49\u4F60\u6062\u590D\uFF08\u53D1\u300C\u7EE7\u7EED\u300D\u5373\u53EF\u5F00\u95F8\uFF09\u3002"
    };
  }
  if (parsed.kind === "resume") {
    setWorkspacePaused(deps.workspaceDir, false);
    deps.chassis.emit("remote.updated", { paused: false, at: (/* @__PURE__ */ new Date()).toISOString() });
    return {
      ok: true,
      mode: "local",
      action: "resume",
      data: { paused: false },
      reply: snap.held > 0 ? `\u25B6 \u5DF2\u6062\u590D\u81EA\u52A8\u6D3E\u5355\uFF08\u53E6\u6709 ${snap.held} \u4E2A\u624B\u52A8\u6682\u5B58\u4EFB\u52A1\u4FDD\u6301\u5F85\u786E\u8BA4\u72B6\u6001\uFF09\u3002` : "\u25B6 \u5DF2\u6062\u590D\u81EA\u52A8\u6D3E\u5355\uFF0C\u5DE5\u4F5C\u53F0\u7EE7\u7EED\u5F80\u524D\u63A8\u3002"
    };
  }
  if (parsed.kind === "restart") {
    try {
      const reloadRes = await callTool("wb_reload", { mode: "auto" });
      if (reloadRes && reloadRes.ok === false) {
        return { ok: false, mode: "local", action: "restart", reply: `\u6682\u65F6\u65E0\u6CD5\u91CD\u542F\uFF1A${String(reloadRes.error || reloadRes.reason || "\u5F53\u524D\u5BBF\u4E3B\u73AF\u5883\u4E0D\u652F\u6301")}`, data: reloadRes };
      }
      const tier = String(reloadRes?.tier || reloadRes?.mode || "hot");
      return {
        ok: true,
        mode: "local",
        action: "restart",
        data: reloadRes,
        reply: tier === "hot" ? "\u267B\uFE0F \u5DF2\u6267\u884C\u65E0\u611F\u70ED\u66F4\u65B0\uFF0C\u5DE5\u4F5C\u53F0\u4E0D\u7528\u91CD\u542F\u5C31\u5DF2\u662F\u6700\u65B0\u72B6\u6001\u3002" : "\u{1F7E1} \u5DF2\u9884\u7EA6\u65E0\u6253\u6270\u9759\u9ED8\u91CD\u542F\uFF0C\u7B49\u5F53\u524D\u4EE3\u7406\u548C\u7535\u8111\u64CD\u4F5C\u7A7A\u95F2\u51E0\u79D2\u540E\u5C31\u4F1A\u81EA\u52A8\u91CD\u542F\u5E76\u5411\u4F60\u62A5\u5E73\u5B89\u3002"
      };
    } catch (err) {
      return { ok: false, mode: "local", action: "restart", reply: `\u6682\u65F6\u65E0\u6CD5\u91CD\u542F\uFF1A${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (parsed.kind === "ticket") {
    try {
      const title = clipText2(parsed.text, 28) || "\u624B\u673A\u65B0\u589E\u4EFB\u52A1";
      const urgent = parsed.urgent === true;
      const created = await callTool("wb_ticket", {
        action: "quick",
        title,
        goal: parsed.text,
        ...urgent ? { urgent: true } : {}
      });
      const tid = String(created?.ticketId || "");
      return {
        ok: true,
        mode: "local",
        action: "ticket",
        data: created,
        reply: snap.paused ? `\u{1F4DD} \u5DF2\u8BB0\u5165\u6682\u5B58\u961F\u5217\uFF08${tid || title}\uFF09\uFF0C\u7B49\u4F60\u53D1\u300C\u7EE7\u7EED\u300D\u5C31\u4F1A\u7ACB\u523B\u5B89\u6392 AI \u5F00\u59CB\u505A\u3002` : `${urgent ? "\u26A1 \u5DF2\u52A0\u6025\u6D3E\u5355" : "\u{1F680} \u5DF2\u65B0\u5EFA\u4EFB\u52A1"} ${tid ? `\uFF08${tid}\uFF09` : ""} \u5E76\u9001\u5165\u6267\u884C\u961F\u5217\uFF01${urgent ? "\uFF08\u8C41\u514D\u5CF0\u8C37\u9650\u6D41\uFF09" : "\u505A\u597D\u6216\u9A8C\u6536\u65F6\u4F1A\u63D0\u9192\u4F60\u3002"}`
      };
    } catch (err) {
      return { ok: false, mode: "local", action: "ticket", reply: `\u8BB0\u4EFB\u52A1\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (parsed.kind === "draft") {
    try {
      const drafted = await callTool("wb_plan", {
        action: "draft",
        text: parsed.text,
        summary: parsed.text,
        topic: "mobile-idea"
      });
      return {
        ok: true,
        mode: "local",
        action: "draft",
        data: drafted,
        reply: `\u{1F4A1} \u5DF2\u8BB0\u5165\u684C\u9762\u7AEF\u300C\u84DD\u56FE\u8349\u7A3F\u7BB1\u300D\uFF08${clipText2(parsed.text, 36)}\uFF09\uFF0C\u53EF\u5728\u84DD\u56FE\u9762\u677F\u968F\u65F6\u6536\u5F55\u6216\u6D3E\u5355\u3002`
      };
    } catch (err) {
      return { ok: false, mode: "local", action: "draft", reply: `\u8BB0\u8349\u7A3F\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (parsed.kind === "reply") {
    if (snap.questions.length === 0) {
      return { ok: true, mode: "local", action: "reply", reply: "\u2705 \u76EE\u524D\u6CA1\u6709\u5F85\u62CD\u677F\u7684\u95EE\u9898\uFF0C\u76F4\u63A5\u53D1\u300C\u65B0\u5EFA\uFF1A\u4F60\u7684\u60F3\u6CD5\u300D\u5373\u53EF\u52A0\u4EFB\u52A1\u3002" };
    }
    const target = parsed.questionRef ? snap.questions.find((q) => q.questionId === parsed.questionRef) : parsed.index ? snap.questions[parsed.index - 1] : snap.questions.length === 1 ? snap.questions[0] : void 0;
    if (!target) {
      const list2 = snap.questions.map((q, i) => `${i + 1}. ${clipText2(q.question, 60)}`).join("\n");
      return { ok: false, mode: "unhandled", action: "reply", reply: `\u5F53\u524D\u6709 ${snap.questions.length} \u4E2A\u95EE\u9898\u5728\u7B49\u62CD\u677F\uFF0C\u8BF7\u5E26\u9898\u53F7\u56DE\u590D\uFF08\u6BD4\u5982\u300C1 \u90092\u300D\uFF09\uFF1A
${list2}` };
    }
    try {
      const answer = resolveOptionAnswer(target, parsed.answer);
      const resolved = await callTool("wb_ticket", { action: "resolve_question", questionId: target.questionId, answer });
      return { ok: true, mode: "local", action: "reply", reply: `\u{1F44D} \u5DF2\u6536\u5230\u4F60\u7684\u51B3\u5B9A\uFF1A\u300C${clipText2(answer, 60)}\u300D\uFF0C\u5DF2\u8F6C\u544A AI \u7EE7\u7EED\u5F80\u4E0B\u505A\uFF01`, data: resolved };
    } catch (err) {
      return { ok: false, mode: "unhandled", action: "reply", reply: `\u88C1\u51B3\u63D0\u4EA4\u5931\u8D25\uFF08\u53EF\u80FD\u8BE5\u95EE\u9898\u5DF2\u88AB\u5173\u95ED\uFF09\uFF1A${err instanceof Error ? err.message : String(err)}` };
    }
  }
  return runReincarnateCommand(parsed.note, actor, deps);
}

// parts/remote-commander/mobile-ui.ts
function renderMobileRemoteHtml(apiPrefix = "/api/workbench-v2") {
  const safePrefix = apiPrefix.replace(/["'<>\\]/g, "");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
<title>DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 \xB7 \u624B\u673A\u9065\u63A7</title>
<style>
  :root {
    --bg: #f5f6f8; --card: #ffffff; --text: #1f2329; --muted: #646a73;
    --border: rgba(0,0,0,.1); --primary: #3370ff; --ok: #16a34a; --warn: #d97706;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111318; --card: #1b1e26; --text: #f2f3f5; --muted: #a3a8b3;
      --border: rgba(255,255,255,.12); --primary: #5b8cff;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); padding: 14px; }
  .wrap { max-width: 560px; margin: 0 auto; display: grid; gap: 12px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 14px; display: grid; gap: 10px; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  h1 { font-size: 17px; margin: 0; }
  h2 { font-size: 15px; margin: 0; }
  .muted { color: var(--muted); font-size: 13px; line-height: 1.5; margin: 0; }
  .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
  .stat { border: 1px solid var(--border); border-radius: 10px; padding: 8px 6px; text-align: center; }
  .stat b { display: block; font-size: 18px; }
  .stat span { font-size: 12px; color: var(--muted); }
  .row { display: flex; gap: 8px; flex-wrap: wrap; }
  button { font-size: 14px; font-weight: 600; border-radius: 10px; border: 1px solid var(--border); background: var(--card); color: var(--text); padding: 10px 14px; cursor: pointer; }
  button.primary { background: var(--primary); color: #fff; border-color: transparent; }
  button.warn { color: var(--warn); }
  button:disabled { opacity: .5; }
  input, textarea { width: 100%; font-size: 15px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font-family: inherit; }
  .qbox { border: 1px solid var(--border); border-radius: 10px; padding: 10px; display: grid; gap: 8px; }
  .msg { padding: 10px 12px; border-radius: 10px; background: rgba(51,112,255,.1); font-size: 13px; white-space: pre-wrap; line-height: 1.5; }
  .hidden { display: none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <h1>\u{1F4F1} DSH \u5916\u9AA8\u9ABC \xB7 \u624B\u673A\u9065\u63A7</h1>
    <button id="refreshBtn" type="button">\u{1F504} \u5237\u65B0</button>
  </div>

  <div id="authCard" class="card hidden">
    <h2>\u9700\u8981\u8F93\u5165\u8BBF\u95EE\u5BC6\u94A5</h2>
    <p class="muted">\u8BF7\u5230\u7535\u8111\u7AEF\u53F3\u4E0B\u89D2\u300C\u{1F9BE} \u5916\u9AA8\u9ABC \u2192 \u{1F4F1} \u624B\u673A\u9065\u63A7\u300D\u590D\u5236\u8BBF\u95EE\u5BC6\u94A5\uFF0C\u6216\u76F4\u63A5\u626B\u9762\u677F\u4E0A\u7684\u4E8C\u7EF4\u7801\u6253\u5F00\u3002</p>
    <input id="tokenInput" type="password" placeholder="\u7C98\u8D34\u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0\u8BBF\u95EE\u5BC6\u94A5\u2026" />
    <button id="unlockBtn" type="button" class="primary">\u89E3\u9501\u5E76\u8FDE\u63A5</button>
  </div>

  <div id="mainArea" class="wrap hidden">
    <div class="card">
      <div class="head">
        <h2 id="wsTitle">\u5F53\u524D\u5DE5\u4F5C\u533A</h2>
        <span id="runTag" class="muted"></span>
      </div>
      <div class="stats">
        <div class="stat"><b id="cProg">0</b><span>\u5E72\u6D3B\u4E2D</span></div>
        <div class="stat"><b id="cRev">0</b><span>\u7B49\u9A8C\u6536</span></div>
        <div class="stat"><b id="cBack">0</b><span>\u6392\u961F\u4E2D</span></div>
        <div class="stat"><b id="cDone">0</b><span>\u5DF2\u5B8C\u6210</span></div>
      </div>
      <div class="row">
        <button id="pauseBtn" type="button"></button>
        <button id="restartBtn" type="button">\u26A1 \u5B89\u5168\u91CD\u542F</button>
      </div>
    </div>

    <div class="card">
      <h2>\u{1F514} \u9700\u8981\u4F60\u62CD\u677F</h2>
      <div id="questionsList"></div>
    </div>

    <div class="card">
      <h2>\u{1F4AC} \u8DDF AI \u8BB8\u613F\u6216\u8BB0\u5F85\u529E</h2>
      <textarea id="wishInput" rows="2" placeholder="\u76F4\u63A5\u6253\u5B57\uFF1A\u6BD4\u5982\u300C\u628A\u786E\u8BA4\u6309\u94AE\u6539\u6210\u7EFF\u8272\u300D\u2026"></textarea>
      <div class="row">
        <button id="sendWishBtn" type="button" class="primary">\u76F4\u63A5\u544A\u8BC9\u603B\u63A7 AI</button>
        <button id="sendTicketBtn" type="button">\u{1F4DD} \u8BB0\u6210\u5F85\u529E\u4EFB\u52A1</button>
      </div>
      <div id="replyBox" class="msg hidden"></div>
    </div>
  </div>
</div>

<script>
(function () {
  var API = "${safePrefix}";
  var KEY = "dsh.wb.remote.token";
  function $(id) { return document.getElementById(id); }
  function getToken() { try { return localStorage.getItem(KEY) || ""; } catch (e) { return ""; } }
  function setToken(v) { try { if (v) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch (e) {} }
  function headers(isPost) {
    var h = { "x-workbench-remote": "1" };
    if (isPost) h["content-type"] = "application/json";
    var t = getToken();
    if (t) h["authorization"] = "Bearer " + t;
    return h;
  }
  function showReply(text) {
    var box = $("replyBox");
    box.textContent = text || "";
    box.className = text ? "msg" : "msg hidden";
  }
  function clearNode(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function sendCmd(text, keyPrefix, exactKey) {
    var idem = exactKey || (keyPrefix ? keyPrefix + "-" + Date.now() : undefined);
    return fetch(API + "/remote/command", {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify({
        channel: "mobile-web",
        senderId: "mobile-ui",
        text: text,
        idempotencyKey: idem
      })
    }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        var ok = !!(r && r.ok && (!d || d.ok !== false));
        showReply((d && (d.reply || d.error)) || (ok ? "\u5DF2\u5B8C\u6210" : ("\u8BF7\u6C42\u5931\u8D25 HTTP " + (r ? r.status : "?"))));
        loadState();
        return { ok: ok, data: d };
      });
    }).catch(function (err) {
      showReply("\u26A0\uFE0F \u53D1\u9001\u5931\u8D25\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u540E\u91CD\u8BD5\uFF08\u8F93\u5165\u5185\u5BB9\u5DF2\u4FDD\u7559\uFF09\uFF1A" + String((err && err.message) || err));
      return { ok: false, error: err };
    });
  }
  function renderQuestions(qs) {
    var host = $("questionsList");
    clearNode(host);
    if (!qs || !qs.length) {
      var p = document.createElement("p");
      p.className = "muted";
      p.textContent = "\u2705 \u76EE\u524D\u6CA1\u6709\u5361\u4F4F\u9700\u8981\u4F60\u62CD\u677F\u7684\u95EE\u9898\u3002";
      host.appendChild(p);
      return;
    }
    qs.forEach(function (q, idx) {
      var box = document.createElement("div");
      box.className = "qbox";
      var title = document.createElement("div");
      title.textContent = (idx + 1) + ". " + q.question;
      box.appendChild(title);
      if (q.options && q.options.length) {
        var row = document.createElement("div");
        row.className = "row";
        q.options.forEach(function (opt, oi) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = (oi + 1) + ". " + opt;
          btn.onclick = function () { sendCmd("/reply " + q.questionId + " " + opt, "q-" + q.questionId); };
          row.appendChild(btn);
        });
        box.appendChild(row);
      } else {
        var row2 = document.createElement("div");
        row2.className = "row";
        var inp = document.createElement("input");
        inp.placeholder = "\u8F93\u5165\u4F60\u7684\u51B3\u5B9A\u2026";
        var okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.className = "primary";
        okBtn.textContent = "\u786E\u5B9A";
        okBtn.onclick = function () {
          if (!inp.value.trim()) return;
          sendCmd("/reply " + q.questionId + " " + inp.value.trim(), "q-" + q.questionId);
        };
        row2.appendChild(inp);
        row2.appendChild(okBtn);
        box.appendChild(row2);
      }
      host.appendChild(box);
    });
  }
  function loadState() {
    return fetch(API + "/remote/state", { headers: headers(false) }).then(function (r) {
      if (r.status === 401 || r.status === 403) {
        $("authCard").className = "card";
        $("mainArea").className = "wrap hidden";
        return null;
      }
      return r.json().then(function (d) {
        $("authCard").className = "card hidden";
        $("mainArea").className = "wrap";
        var b = (d && d.board) || {};
        $("wsTitle").textContent = b.workspaceName || "DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0";
        $("runTag").textContent = b.paused ? "\u23F8 \u81EA\u52A8\u6D3E\u5355\u5DF2\u6682\u505C" : "\u25B6 \u81EA\u52A8\u8FD0\u884C\u4E2D";
        $("cProg").textContent = String(b.inProgress || 0);
        $("cRev").textContent = String(b.inReview || 0);
        $("cBack").textContent = String(b.backlog || 0);
        $("cDone").textContent = String(b.done || 0);
        var pbtn = $("pauseBtn");
        pbtn.textContent = b.paused ? "\u25B6 \u6062\u590D\u6D3E\u5355" : "\u23F8 \u6682\u505C\u6D3E\u5355";
        pbtn.onclick = function () { sendCmd(b.paused ? "\u7EE7\u7EED" : "\u6682\u505C"); };
        renderQuestions(b.questions || []);
      });
    }).catch(function (e) { showReply("\u8FDE\u63A5\u5931\u8D25\uFF1A" + String(e)); });
  }
  $("refreshBtn").onclick = loadState;
  $("unlockBtn").onclick = function () {
    setToken($("tokenInput").value.trim());
    loadState();
  };
  $("restartBtn").onclick = function () { sendCmd("\u91CD\u542F"); };
  var draftKey = "", draftKeyText = "", draftSending = false;
  function sendDraft(prefix, cmdPrefix) {
    var inp = $("wishInput");
    var t = inp.value.trim();
    if (!t || draftSending) return;
    if (draftKeyText !== prefix + ":" + t) { draftKeyText = prefix + ":" + t; draftKey = prefix + "-" + Date.now(); }
    draftSending = true;
    $("sendWishBtn").disabled = true;
    $("sendTicketBtn").disabled = true;
    sendCmd(cmdPrefix + t, prefix, draftKey).then(function (res) {
      draftSending = false;
      $("sendWishBtn").disabled = false;
      $("sendTicketBtn").disabled = false;
      if (res && res.ok) { inp.value = ""; draftKey = ""; draftKeyText = ""; }
    });
  }
  $("sendWishBtn").onclick = function () { sendDraft("wish", ""); };
  $("sendTicketBtn").onclick = function () { sendDraft("ticket", "\u65B0\u5EFA\uFF1A"); };
  loadState();
})();
</script>
</body>
</html>`;
}

// parts/remote-commander/router.ts
async function executeRemoteCommand(input, deps) {
  const idKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  if (idKey) {
    const cached = deps.store.getCachedCommand(idKey);
    if (cached) return cached;
  }
  const snap = readBoardSnapshot(deps.chassis, deps.workspaceDir);
  const actor = input.senderId?.trim() || input.channel?.trim() || "remote";
  const requestId = typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : randomUUID4();
  const mobileSessionId = typeof input.mobileSessionId === "string" && input.mobileSessionId.trim() ? input.mobileSessionId.trim() : "default";
  const rawWait = typeof input.waitMs === "number" && Number.isFinite(input.waitMs) ? input.waitMs : input.channel === "shellmind" ? 1e4 : 0;
  const waitMs = Math.min(25e3, Math.max(0, Math.floor(rawWait)));
  const callTool = async (name, args) => {
    const tool = deps.chassis.getTools().find((t) => t.name === name);
    if (!tool) throw new Error(`\u5DE5\u5177 ${name} \u5F53\u524D\u672A\u542F\u7528`);
    return tool.execute(args, { actor, role: "coordinator", workspaceDir: deps.workspaceDir });
  };
  const parsed = parseRemoteCommand(input.text, snap.questions);
  const hasText = input.text.trim().length > 0;
  const isExplicitVerb = parsed.kind !== "wish" && (hasText || !input.directWorker && input.tier !== "errand_no_qa" && !hasStructuredFields(input)) && !(parsed.kind === "reply" && !parsed.explicit && input.contextMode === "life");
  let result;
  if (isExplicitVerb) {
    result = await executeLocalParsedCommand(parsed, snap, actor, callTool, deps);
  } else if (input.directWorker || input.tier === "errand_no_qa") {
    const prompt = formatStructuredRemotePrompt(input);
    const title = clipText2(input.text || (Array.isArray(input.ownerQuotes) ? input.ownerQuotes[0] : "") || "\u8FDC\u7A0B\u5FEB\u5355\u4EFB\u52A1", 32);
    const roleId = input.roleId?.trim() || deps.store.getConfig().errandRoleId || "worker.errand";
    try {
      const created = await callTool("wb_ticket", {
        action: "quick",
        title,
        goal: prompt,
        roleId,
        skipQa: true,
        urgent: true
      });
      const ticketId = typeof created?.ticketId === "string" ? created.ticketId : "";
      result = {
        ok: true,
        contractVersion: 2,
        mode: "errand",
        action: "errand_ticket",
        effectiveTier: "errand_no_qa",
        ...ticketId ? { ticketId } : {},
        reply: `\u{1F3C3} \u5DF2\u76F4\u6D3E\u5FEB\u5355${ticketId ? `\uFF08${ticketId}\uFF09` : ""}\uFF08\u514D QA \u5FEB\u901F\u7ED3\u5355\uFF09\uFF0C\u5B8C\u6210\u540E\u7ACB\u5373\u56DE\u4F20\u7ED3\u8BBA\u3002`,
        data: created
      };
    } catch (err) {
      result = {
        ok: false,
        contractVersion: 2,
        mode: "unhandled",
        action: "errand_ticket",
        effectiveTier: "errand_no_qa",
        reply: `\u5FEB\u5355\u76F4\u6D3E\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`
      };
    }
  } else {
    const effectiveTier = input.escalateToMainBrain || input.tier && input.tier !== "auto" ? input.tier === "l1_web" ? "l1_web" : "l3_main" : void 0;
    const isLifeRoute = input.contextMode === "life" || input.channel === "shellmind" && input.contextMode !== "engineering";
    if (isLifeRoute) {
      result = await dispatchLifePrompt(input, { requestId, mobileSessionId, waitMs, effectiveTier }, deps);
    } else {
      const structured = hasStructuredFields(input);
      const prompt = structured ? formatStructuredRemotePrompt(input) : parsed.kind === "wish" ? parsed.text : input.text.trim();
      const trackReply = Boolean(
        input.channel === "shellmind" || input.waitMs !== void 0 || input.requestId !== void 0 || input.contextMode === "engineering"
      );
      result = await dispatchCoordinatorPrompt(prompt, actor, {
        requestId,
        mobileSessionId,
        waitMs,
        trackReply,
        contractV2: structured,
        effectiveTier
      }, deps);
    }
  }
  if (idKey && result.ok) deps.store.rememberCommand(idKey, result);
  return result;
}
function registerRemoteRoutes(deps) {
  const { chassis, store } = deps;
  const registered = [];
  const mountRoute = (suffix, handler) => {
    registered.push({ suffix, handler });
    chassis.registerRoute?.(suffix, handler);
  };
  const methodOf2 = (req) => String(req?.method ?? "GET").toUpperCase();
  const guardGet = (fn) => async (ctx) => {
    const req = ctx.req;
    const res = ctx.res;
    if (methodOf2(req) !== "GET") {
      res.setHeader?.("allow", "GET");
      sendJson8(res, 405, { ok: false, error: "\u8BF7\u6C42\u65B9\u5F0F\u4E0D\u5BF9\uFF0C\u8BF7\u4F7F\u7528 GET\u3002" });
      return;
    }
    const gate = checkRemoteAccess(req, store);
    if (!gate.ok) {
      sendJson8(res, gate.status, { ok: false, error: gate.message });
      return;
    }
    await fn(ctx);
  };
  const guardPost = (opts, fn) => async (ctx) => {
    const req = ctx.req;
    const res = ctx.res;
    if (methodOf2(req) !== "POST") {
      res.setHeader?.("allow", "POST");
      sendJson8(res, 405, { ok: false, error: "\u8BF7\u6C42\u65B9\u5F0F\u4E0D\u5BF9\uFF0C\u8BF7\u4F7F\u7528 POST\u3002" });
      return;
    }
    const gate = checkRemoteAccess(req, store, { loopbackOnly: opts.loopbackOnly });
    if (!gate.ok) {
      sendJson8(res, gate.status, { ok: false, error: gate.message });
      return;
    }
    let body = {};
    try {
      body = await readJsonBody4(req, opts.maxBytes);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON";
      sendJson8(res, msg.includes("\u4E0A\u9650") ? 413 : 400, { ok: false, error: msg });
      return;
    }
    await fn(body, ctx);
  };
  mountRoute("/remote/state", guardGet((ctx) => {
    const pub = buildPublicState(deps);
    const rawSince = ctx.url?.searchParams?.get("sinceSeq");
    const sinceSeq = rawSince !== null && rawSince !== void 0 && rawSince !== "" ? Number(rawSince) : NaN;
    const events = Number.isFinite(sinceSeq) ? chassis.timeline.readSince?.(sinceSeq) ?? [] : void 0;
    sendJson8(ctx.res, 200, {
      ok: true,
      ...pub,
      ...events !== void 0 ? { events, timeline: events } : {},
      board: readBoardSnapshot(chassis, deps.workspaceDir)
    });
  }));
  mountRoute("/remote/discover", guardGet(async (ctx) => {
    sendJson8(ctx.res, 200, { ok: true, ...await discoverImChannels(deps.getDshIm) });
  }));
  mountRoute("/remote/guide", guardGet((ctx) => {
    const getMobileSlice = () => chassis.getStateContributions?.()?.mobileCompanion?.();
    const guide = buildRemoteGuide({ getDshIm: deps.getDshIm, getApiBase: deps.getApiBase, homeDir: deps.homeDir, workspaceDir: deps.workspaceDir, getMobileSlice });
    const res = ctx.res;
    if (ctx.url?.searchParams?.get("format") === "markdown") {
      res.statusCode = 200;
      res.setHeader?.("content-type", "text/markdown; charset=utf-8");
      res.setHeader?.("cache-control", "no-store");
      res.end?.(guide.markdown);
      return;
    }
    sendJson8(res, 200, { ok: true, ...guide });
  }));
  mountRoute("/remote/seed-adapter", guardPost({ loopbackOnly: true }, async (body, ctx) => {
    const t = body.template;
    const template = t === "push" || t === "bot" || t === "companion" ? t : "all";
    const targetDir = body.scope === "workspace" ? join53(deps.workspaceDir, ".workbench", "parts") : join53(deps.homeDir, "parts");
    if (template === "companion") {
      const mounted = await ensureCompanionMounted(deps, { force: true, targetDir });
      sendJson8(ctx.res, mounted.ok ? 200 : 500, mounted);
      return;
    }
    sendJson8(ctx.res, 200, {
      ok: true,
      ...seedRemoteAdapterExample({ targetDir, template, force: body.force === true, pkgRoot: deps.pkgRoot })
    });
  }));
  mountRoute("/remote/ui", (ctx) => {
    const req = ctx.req;
    const res = ctx.res;
    if (methodOf2(req) !== "GET") {
      sendJson8(res, 405, { ok: false, error: "\u4EC5\u652F\u6301 GET" });
      return;
    }
    res.statusCode = 200;
    res.setHeader?.("content-type", "text/html; charset=utf-8");
    res.setHeader?.("cache-control", "no-store");
    res.end?.(renderMobileRemoteHtml("/api/workbench-v2"));
  });
  mountRoute("/remote/config", guardPost({ loopbackOnly: true }, async (body, ctx) => {
    let next;
    try {
      next = store.updateConfig(body);
    } catch (err) {
      sendJson8(ctx.res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    deps.onConfigUpdated?.(next.enabled);
    await deps.feishuIntake.sync({
      enabled: next.enabled,
      targets: next.targets,
      allowedSenders: next.feishuAllowedSenders,
      getDshIm: deps.getDshIm,
      signal: chassis.signal,
      onCommand: async (text3, senderId, idKey) => (await executeRemoteCommand({ channel: "feishu", senderId, text: text3, idempotencyKey: idKey }, deps)).reply
    });
    chassis.emit("remote.updated", { at: next.updatedAt });
    sendJson8(ctx.res, 200, { ok: true, state: buildPublicState(deps) });
  }));
  mountRoute("/remote/test", guardPost({ loopbackOnly: true }, async (body, ctx) => {
    const cfg = store.getConfig();
    const botId = typeof body.botId === "string" ? body.botId.trim() : "";
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
    const targets = botId && targetId ? [{ botId, targetId, channel: typeof body.channel === "string" ? body.channel : void 0, label: typeof body.label === "string" ? body.label : void 0 }] : cfg.targets;
    const text3 = formatTestCard(basename8(deps.workspaceDir));
    if (targets.length === 0 && !cfg.webhookUrl) {
      await deps.dispatcher.notify({ kind: "test", text: text3, force: true, targets: [] });
      chassis.emit("remote.updated", { at: (/* @__PURE__ */ new Date()).toISOString() });
      sendJson8(ctx.res, 200, {
        ok: body.allowBroadcastOnly === true,
        broadcasted: true,
        sentCount: 0,
        failedCount: 0,
        message: "\u5DF2\u53D1\u51FA\u6D4B\u8BD5\u4E8B\u4EF6\uFF08remote.notify\uFF09\uFF1B\u82E5\u5E0C\u671B\u53D1\u5230\u624B\u673A\uFF0C\u8BF7\u52FE\u9009\u5FAE\u4FE1/QQ \u76EE\u6807\u6216\u8BA9 AI \u5E2E\u4F60\u63A5\u4E0A\u4F60\u7684\u63A8\u9001\u8F6F\u4EF6\u3002",
        state: buildPublicState(deps)
      });
      return;
    }
    const res = await deps.dispatcher.notify({ kind: "test", text: text3, force: true, targets });
    chassis.emit("remote.updated", { at: (/* @__PURE__ */ new Date()).toISOString() });
    const lastFail = store.getRecentDeliveries().find((d) => !d.ok);
    sendJson8(ctx.res, 200, {
      ok: res.sentCount > 0 && res.failedCount === 0,
      ...res,
      message: res.failedCount === 0 ? `\u6D4B\u8BD5\u6D88\u606F\u5DF2\u53D1\u51FA\uFF08\u5171 ${res.sentCount} \u4E2A\u6E20\u9053\uFF09\uFF0C\u53BB\u624B\u673A\u770B\u4E00\u773C\u5427\uFF01` : `${lastFail?.summary || "\u6709\u6E20\u9053\u6682\u672A\u9001\u8FBE"}\uFF1A${lastFail?.hint || ""}`.trim(),
      state: buildPublicState(deps)
    });
  }));
  mountRoute("/remote/bind", guardPost({ loopbackOnly: true }, async (body, ctx) => {
    const botId = typeof body.botId === "string" ? body.botId.trim() : "";
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
    if (!botId || !targetId) {
      sendJson8(ctx.res, 400, { ok: false, message: "\u9700\u8981\u6307\u5B9A\u673A\u5668\u4EBA\u548C\u804A\u5929\u76EE\u6807\u3002" });
      return;
    }
    sendJson8(ctx.res, 200, await bindChatToSession(deps.getDshIm, botId, targetId, deps.getCoordinatorSessionId().trim()));
  }));
  mountRoute("/remote/command", guardPost({}, async (body, ctx) => {
    const rawWait = typeof body.waitMs === "number" ? body.waitMs : typeof body.waitMs === "string" && body.waitMs.trim() ? Number(body.waitMs) : void 0;
    const out = await executeRemoteCommand({
      channel: typeof body.channel === "string" ? body.channel : "http",
      senderId: typeof body.senderId === "string" ? body.senderId : "remote",
      text: typeof body.text === "string" ? body.text : "",
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : void 0,
      requestId: typeof body.requestId === "string" ? body.requestId : void 0,
      mobileSessionId: typeof body.mobileSessionId === "string" ? body.mobileSessionId : void 0,
      mobileSessionTitle: typeof body.mobileSessionTitle === "string" ? body.mobileSessionTitle : void 0,
      waitMs: typeof rawWait === "number" && Number.isFinite(rawWait) ? rawWait : void 0,
      contextMode: body.contextMode === "life" || body.contextMode === "engineering" ? body.contextMode : void 0,
      tier: body.tier === "auto" || body.tier === "l1_web" || body.tier === "errand_no_qa" || body.tier === "l3_main" ? body.tier : void 0,
      escalateToMainBrain: body.escalateToMainBrain === true,
      facts: body.facts,
      ownerQuotes: Array.isArray(body.ownerQuotes) ? body.ownerQuotes.map((q) => String(q)) : void 0,
      l1Draft: typeof body.l1Draft === "string" ? body.l1Draft : void 0,
      taskId: typeof body.taskId === "string" ? body.taskId : void 0,
      directWorker: body.directWorker === true,
      ...typeof body.roleId === "string" && body.roleId.trim() ? { roleId: body.roleId.trim() } : {},
      ...body.preferFallbackFlash === true ? { preferFallbackFlash: true } : {},
      ...body.skipMobileTools === true ? { skipMobileTools: true } : {},
      ...body.userApprovedOnce === true ? { userApprovedOnce: true } : {},
      ...body.resumeAfterHandoff === true ? { resumeAfterHandoff: true } : {}
    }, deps);
    sendJson8(ctx.res, 200, out);
  }));
  mountRoute("/remote/approve", guardPost({}, (body, ctx) => {
    handleRemoteApproveRequest(body, deps, ctx.req, ctx.res);
  }));
  mountRoute("/remote/life-session/cleanup", guardPost({}, async (body, ctx) => {
    sendJson8(ctx.res, 200, await runLifeSessionCleanup(body, deps));
  }));
  mountRoute("/remote/replies", guardGet((ctx) => {
    const reqId = ctx.url?.searchParams?.get("requestId")?.trim() || "";
    if (reqId) {
      const item = deps.replyTracker?.get(reqId) ?? null;
      sendJson8(ctx.res, 200, { ok: true, status: item ? item.status : "not_found", item });
      return;
    }
    const mobileSessionId = ctx.url?.searchParams?.get("mobileSessionId")?.trim() || void 0;
    const since = ctx.url?.searchParams?.get("since")?.trim() || void 0;
    sendJson8(ctx.res, 200, { ok: true, items: deps.replyTracker?.list({ mobileSessionId, since }) ?? [] });
  }));
  mountRoute("/remote/token", guardPost({ loopbackOnly: true }, (body, ctx) => {
    const action = typeof body.action === "string" ? body.action.trim() : "reveal";
    const token = action === "rotate" ? store.rotateToken() : store.revealToken();
    if (action === "rotate") chassis.emit("remote.updated", { at: (/* @__PURE__ */ new Date()).toISOString() });
    const pub = buildPublicState(deps);
    sendJson8(ctx.res, 200, {
      ok: true,
      action,
      token,
      tokenHint: maskToken(token),
      contractVersion: 2,
      ...pub.lanPort !== void 0 ? { lanPort: pub.lanPort } : {},
      ...pub.lanListening !== void 0 ? { lanListening: pub.lanListening } : {},
      ...pub.candidateUrls ? { candidateUrls: pub.candidateUrls } : {}
    });
  }));
  return registered;
}

// parts/remote-commander/self-describe.ts
function checkSelfDescribeAccess(req, url, store) {
  const qToken = url?.searchParams?.get("token")?.trim() ?? "";
  if (qToken) {
    return store.verifyToken(qToken) ? { ok: true, status: 200, message: "ok" } : { ok: false, status: 401, message: "\u8BBF\u95EE\u5BC6\u94A5\u4E0D\u5BF9\uFF0C\u8BF7\u5728\u7535\u8111\u7AEF\u300C\u624B\u673A\u9065\u63A7\u300D\u91CC\u590D\u5236\u6700\u65B0\u7684\u5BC6\u94A5\u3002" };
  }
  return checkRemoteAccess(req, store);
}
var inferCategory = (roleLower) => roleLower === "worker" || roleLower.startsWith("worker.") ? "worker" : roleLower === "qa" || roleLower.startsWith("qa.") ? "qa" : "coordinator";
function resolveRolePolicy(chassis, rawRole) {
  const roleKey = (rawRole?.trim() || "coordinator").toLowerCase();
  const byLower = new Map(chassis.getRoles().map((r) => [r.id.toLowerCase(), r]));
  const chain = [];
  const seen = /* @__PURE__ */ new Set();
  for (let cur = byLower.get(roleKey); cur && !seen.has(cur.id.toLowerCase()); cur = cur.extends ? byLower.get(cur.extends.toLowerCase()) : void 0) {
    seen.add(cur.id.toLowerCase());
    chain.unshift(cur);
  }
  const matchedRole = chain.at(-1);
  const category = matchedRole?.category ?? inferCategory(roleKey);
  const allowSet = /* @__PURE__ */ new Set();
  const denySet = /* @__PURE__ */ new Set();
  let hasAllow = false;
  for (const node of chain) {
    if (Array.isArray(node.tools?.allow)) {
      hasAllow = true;
      for (const n of node.tools.allow) if (n.trim()) allowSet.add(n.trim());
    }
    if (Array.isArray(node.tools?.deny)) {
      for (const n of node.tools.deny) if (n.trim()) denySet.add(n.trim());
    }
  }
  const inheritsBuiltinAllow = Boolean(
    matchedRole?.builtin === true || matchedRole && !Array.isArray(matchedRole.tools?.allow) && chain.some((n) => n.builtin === true)
  );
  return { roleId: matchedRole?.id || rawRole?.trim() || "coordinator", roleKey, matchedRole, category, allowSet, denySet, hasAllow, inheritsBuiltinAllow };
}
var matchesGrantPattern2 = (toolName, pattern) => {
  const pat = pattern.trim();
  return Boolean(pat) && (pat === toolName || pat.endsWith("*") && pat.length > 1 && toolName.startsWith(pat.slice(0, -1)));
};
function filterToolsForRole(chassis, rawRole) {
  const policy = resolveRolePolicy(chassis, rawRole);
  const grants = (chassis.getRoleToolGrants?.() ?? []).filter(
    (g) => g.roles.some((r) => r.trim().toLowerCase() === policy.roleKey || r.trim().toLowerCase() === policy.category)
  );
  const tools = chassis.getTools().filter((tool) => {
    const roleMatch = tool.roles.length === 0 || tool.roles.includes(policy.category) || tool.roles.some((r) => r.toLowerCase() === policy.roleKey);
    if (!roleMatch || policy.denySet.has(tool.name)) return false;
    const grantAllowed = grants.some((g) => g.allow.some((p) => matchesGrantPattern2(tool.name, p)));
    return !policy.hasAllow || policy.allowSet.has(tool.name) || policy.inheritsBuiltinAllow || grantAllowed;
  });
  return { policy, tools };
}
function toJsonSchema(params = {}) {
  const properties = {};
  const required = [];
  for (const [k, spec] of Object.entries(params)) {
    if (!spec || typeof spec !== "object") continue;
    const prop = { type: spec.type || "string", description: spec.description || "" };
    if (spec.type === "array") prop.items = spec.items && typeof spec.items === "object" ? spec.items : { type: "string" };
    if (spec.type === "object") prop.additionalProperties = true;
    properties[k] = prop;
    if (spec.required === true) required.push(k);
  }
  return { type: "object", properties, ...required.length > 0 ? { required } : {}, additionalProperties: true };
}
function resolveRemoteBase(req, deps, pub) {
  const host = headerValue3(req, "host");
  const rawApi = (deps.getApiBase() || "/api/workbench-v2").replace(/\/+$/, "");
  const apiPath = /^https?:\/\//i.test(rawApi) ? new URL(rawApi).pathname.replace(/\/+$/, "") : rawApi;
  if (host) return `http://${host}${apiPath}/remote`;
  const urls = Array.isArray(pub.candidateUrls) ? pub.candidateUrls : [];
  const lan = pub.lanListening === true && typeof urls[0] === "string" ? urls[0].replace(/\/+$/, "") : "";
  return lan || `${rawApi}/remote`;
}
function formatManifestList(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.map((item) => {
    if (typeof item === "string") return `- ${item}`;
    if (item && typeof item === "object") {
      const rec = item;
      const title = rec.name ?? rec.title ?? rec.op ?? rec.label ?? rec.package ?? "";
      const detail = rec.summary ?? rec.description ?? rec.package ?? "";
      return title ? `- ${String(title)}${detail && detail !== title ? `: ${String(detail)}` : ""}` : `- ${JSON.stringify(rec)}`;
    }
    return `- ${String(item)}`;
  });
}
function renderSkillMarkdown2(req, url, deps) {
  const roleParam = url?.searchParams?.get("role")?.trim() || "coordinator";
  const pub = buildPublicState(deps);
  const base = resolveRemoteBase(req, deps, pub);
  const snap = readBoardSnapshot(deps.chassis, deps.workspaceDir);
  const { policy, tools } = filterToolsForRole(deps.chassis, roleParam);
  const dev = pub.mobileDevice && typeof pub.mobileDevice === "object" ? pub.mobileDevice : void 0;
  const manifest = dev?.manifest && typeof dev.manifest === "object" ? dev.manifest : void 0;
  const lines = [
    "# DSH \u5916\u9AA8\u9ABC\u5DE5\u4F5C\u53F0 (dsh-exoskeleton) \xB7 \u8FDC\u7A0B\u81EA\u63CF\u8FF0\u63A5\u5165\u8BF4\u660E\u4E66 (skill.md)",
    "",
    `- \u5DE5\u4F5C\u533A\uFF1A\`${snap.workspaceName}\`\uFF08${snap.paused ? "\u5DF2\u6682\u505C" : "\u8FD0\u884C\u4E2D"}\uFF09`,
    `- \u8FDC\u7A0B\u57FA\u5740\uFF1A\`${base}\``,
    `- Streamable HTTP MCP\uFF1A\`POST ${base}/mcp\`\uFF08\u53EF\u7528 \`?role=<roleId>\` \u6307\u5B9A\u89D2\u8272\uFF0C\u5F53\u524D\u89D2\u8272\uFF1A\`${policy.roleId}\`\uFF09`,
    "- \u9274\u6743\u65B9\u5F0F\uFF1A\u672C\u673A\u56DE\u73AF\u76F4\u8FDE\u514D\u5BC6\u94A5\uFF1B\u8DE8\u8BBE\u5907/\u5916\u90E8\u5BA2\u6237\u7AEF\u643A\u5E26 `Authorization: Bearer <token>` \u6216\u67E5\u8BE2\u53C2\u6570 `?token=<token>`\u3002",
    "",
    "## REST \u5165\u53E3",
    `- \`GET ${base}/state?sinceSeq=<n>\`\uFF1A\u5B9E\u65F6\u770B\u677F\u5FEB\u7167\u3001\u589E\u91CF\u65F6\u95F4\u7EBF\u4E0E\u79FB\u52A8\u4F34\u4FA3\u72B6\u6001`,
    `- \`POST ${base}/command\`\uFF1A\u81EA\u7136\u8BED\u8A00\u6216\u7ED3\u6784\u5316\u8FDC\u7A0B\u6307\u4EE4\uFF08\`text\` / \`directWorker\` / \`tier\` / \`idempotencyKey\`\uFF09`,
    `- \`POST ${base}/mobile/{discover,pair,result,artifact}\` & \`GET|POST ${base}/mobile/poll\`\uFF1A\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u53D1\u73B0\u3001\u914D\u5BF9\u4E0E\u957F\u8F6E\u8BE2\u901A\u9053`,
    "",
    "## \u5F53\u524D\u770B\u677F\u5FEB\u7167",
    `- \u8FDB\u884C\u4E2D ${snap.inProgress}\uFF08\u5FD9\u6267\u884C\u5668 ${snap.busyWorkers}\uFF09\uFF5C\u5F85\u9A8C\u6536 ${snap.inReview}\uFF5C\u5F85\u529E ${snap.backlog}\uFF08\u6682\u5B58 ${snap.held}\uFF09\uFF5C\u5DF2\u5B8C\u6210 ${snap.done}\uFF5C\u5F85\u62CD\u677F\u95EE\u9898 ${snap.questions.length}`,
    "",
    `## \u53EF\u7528\u5DE5\u5177\u5217\u8868\uFF08\u89D2\u8272\uFF1A${policy.roleId}\uFF0C\u5171 ${tools.length} \u4E2A\uFF09`,
    ...tools.map((t) => {
      const reqKeys = Object.entries(t.parameters ?? {}).filter(([, v]) => v?.required).map(([k]) => k);
      return `- \`${t.name}\`${reqKeys.length ? `\uFF08\u5FC5\u586B\uFF1A${reqKeys.join(", ")}\uFF09` : ""}\uFF1A${t.description}`;
    })
  ];
  if (manifest) {
    lines.push("", "## \u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u80FD\u529B\u6E05\u5355");
    if (typeof manifest.name === "string" && manifest.name) lines.push(`- \u4F34\u4FA3\u540D\u79F0\uFF1A${manifest.name}`);
    if (typeof manifest.summary === "string" && manifest.summary) lines.push(`- \u80FD\u529B\u6458\u8981\uFF1A${manifest.summary}`);
    if (typeof manifest.skillPath === "string" && manifest.skillPath) lines.push(`- \u4F34\u4FA3 skillPath\uFF1A\`${manifest.skillPath}\``);
    if (typeof manifest.mcpPath === "string" && manifest.mcpPath) lines.push(`- \u4F34\u4FA3 mcpPath\uFF1A\`${manifest.mcpPath}\``);
    for (const [heading, raw2] of [["### \u652F\u6301\u64CD\u4F5C (ops)", manifest.ops], ["### \u5DF2\u5B58\u914D\u65B9 (savedRecipes)", manifest.savedRecipes], ["### \u6700\u8FD1\u5E94\u7528 (recentApps)", manifest.recentApps]]) {
      const formatted = formatManifestList(raw2);
      if (formatted.length) lines.push("", heading, ...formatted);
    }
    lines.push("", "> \u4E0A\u4E0B\u6587\u536B\u751F\u5EFA\u8BAE\uFF1A\u5355\u6B65\u5FEB\u67E5\u53EF\u76F4\u8C03 wb_mobile\uFF0C\u591A\u6B65\u7FFB\u9875/\u957F\u94FE\u8DEF UI \u64CD\u4F5C\u5EFA\u8BAE\u59D4\u6D3E\u8F7B\u91CF\u9694\u79BB\u89D2\u8272 worker.errand \u6267\u884C\u5E76\u53EA\u56DE\u4F20\u7ED3\u6784\u5316\u6458\u8981\uFF0C\u907F\u514D\u539F\u59CB UI \u6811\u6C61\u67D3\u4E3B\u63A7\u4E0A\u4E0B\u6587\u3002");
  }
  return `${lines.join("\n")}
`;
}
function buildToolCallResult(out) {
  const rec = out && typeof out === "object" && !Array.isArray(out) ? out : void 0;
  const rawImages = Array.isArray(rec?.images) ? rec.images.filter((i) => Boolean(i && typeof i === "object" && typeof i.mimeType === "string" && typeof i.base64 === "string" && i.base64.length > 0)) : [];
  if (rawImages.length > 0 && rec) {
    const { images: _dropped, ...cleanRec } = rec;
    const imagesMeta = rawImages.map((i) => ({ mimeType: i.mimeType, bytes: Buffer.byteLength(i.base64, "base64") }));
    return {
      content: [
        { type: "text", text: JSON.stringify({ ...cleanRec, imagesMeta }, null, 2) },
        ...rawImages.map((img) => ({ type: "image", data: img.base64, mimeType: img.mimeType }))
      ]
    };
  }
  return { content: [{ type: "text", text: JSON.stringify(out ?? null, null, 2) }] };
}
function registerSelfDescribeRoutes(deps) {
  deps.chassis.registerRoute?.("/remote/skill.md", (ctx) => {
    const req = ctx.req;
    const res = ctx.res;
    const method = String(req?.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.end?.();
      return;
    }
    if (method !== "GET") {
      res.setHeader?.("allow", "GET, OPTIONS");
      sendJson8(res, 405, { ok: false, error: "\u8BF7\u6C42\u65B9\u5F0F\u4E0D\u5BF9\uFF0C\u8BF7\u4F7F\u7528 GET\u3002" });
      return;
    }
    const gate = checkSelfDescribeAccess(req, ctx.url, deps.store);
    if (!gate.ok) {
      sendJson8(res, gate.status, { ok: false, error: gate.message });
      return;
    }
    res.statusCode = 200;
    res.setHeader?.("content-type", "text/markdown; charset=utf-8");
    res.setHeader?.("cache-control", "no-store");
    res.end?.(renderSkillMarkdown2(req, ctx.url, deps));
  });
  deps.chassis.registerRoute?.("/remote/mcp", async (ctx) => {
    const req = ctx.req;
    const res = ctx.res;
    const method = String(req?.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.setHeader?.("access-control-allow-origin", "*");
      res.setHeader?.("access-control-allow-headers", "authorization, content-type");
      res.setHeader?.("access-control-allow-methods", "POST, OPTIONS");
      res.end?.();
      return;
    }
    if (method !== "POST") {
      res.setHeader?.("allow", "POST, OPTIONS");
      sendJson8(res, 405, { ok: false, error: "Streamable HTTP MCP \u4EC5\u652F\u6301 POST\uFF08OPTIONS \u9884\u68C0\uFF09\u3002" });
      return;
    }
    const gate = checkSelfDescribeAccess(req, ctx.url, deps.store);
    if (!gate.ok) {
      sendJson8(res, gate.status, { ok: false, error: gate.message });
      return;
    }
    let rpc;
    try {
      rpc = await readJsonBody4(req);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON";
      sendJson8(res, msg.includes("\u4E0A\u9650") ? 413 : 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: msg } });
      return;
    }
    const id = rpc.id;
    const rpcMethod = typeof rpc.method === "string" ? rpc.method : "";
    const params = rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params) ? rpc.params : {};
    if (id === void 0) {
      res.statusCode = 202;
      res.setHeader?.("cache-control", "no-store");
      res.end?.();
      return;
    }
    if (rpcMethod === "initialize") {
      sendJson8(res, 200, {
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "dsh-workbench-v2-remote-mcp", version: "0.3.0" } }
      });
      return;
    }
    if (rpcMethod === "ping") {
      sendJson8(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }
    const roleParam = ctx.url?.searchParams?.get("role")?.trim() || "coordinator";
    const { policy, tools } = filterToolsForRole(deps.chassis, roleParam);
    if (rpcMethod === "tools/list") {
      sendJson8(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: tools.map((t) => ({ name: t.name, description: t.description || t.name, inputSchema: toJsonSchema(t.parameters) })),
          _meta: { role: policy.roleId, workspaceDir: deps.workspaceDir }
        }
      });
      return;
    }
    if (rpcMethod === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name.trim() : "";
      const toolArgs = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
      const isQuestionOpen = toolName === "wb_ticket" && (toolArgs.action === "open_question" || toolArgs.action === "defer");
      const target = tools.find((t) => t.name === toolName) ?? (isQuestionOpen ? deps.chassis.getTools().find((t) => t.name === "wb_ticket") : void 0);
      if (!target) {
        sendJson8(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: `Tool "${toolName}" is not available to role "${policy.roleId}"` } });
        return;
      }
      try {
        const out = await target.execute(toolArgs, {
          actor: "remote-mcp",
          role: policy.category,
          roleId: policy.matchedRole?.id || policy.roleId,
          workspaceDir: deps.workspaceDir
        });
        sendJson8(res, 200, { jsonrpc: "2.0", id, result: buildToolCallResult(out) });
      } catch (err) {
        sendJson8(res, 200, {
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] }
        });
      }
      return;
    }
    sendJson8(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${rpcMethod}` } });
  });
}

// parts/remote-commander/index.ts
var PANEL_ID2 = "remote-commander";
var PARAMETERS2 = {
  action: {
    type: "string",
    description: "\u64CD\u4F5C\u7C7B\u578B\uFF1Aguide | seed_adapter | status | discover | configure | test | bind_chat | pause | resume | command | reincarnate | rotate_token",
    required: true
  },
  enabled: { type: "boolean", description: "\u5F00\u542F\u6216\u5173\u95ED\u624B\u673A\u9065\u63A7\u4E0E\u8FDC\u7A0B\u901A\u77E5\uFF08configure \u65F6\u4F7F\u7528\uFF09" },
  lanPort: { type: "number", description: "\u53EF\u9009\uFF1A\u65E0\u7EBF\u4F34\u4FA3\u7F51\u5173\u7AEF\u53E3\uFF080 \u4E3A\u7CFB\u7EDF\u968F\u673A\u5206\u914D\uFF0C\u6216 1024..65535\uFF1Bconfigure \u65F6\u4F7F\u7528\uFF09" },
  errandRoleId: { type: "string", description: "\u53EF\u9009\uFF1A\u5916\u52E4\u76F4\u6D3E\u9ED8\u8BA4\u89D2\u8272 ID\uFF08\u9ED8\u8BA4 worker.errand\uFF1Bconfigure \u65F6\u4F7F\u7528\uFF09" },
  targets: {
    type: "array",
    description: "\u63A8\u9001\u76EE\u6807\u6570\u7EC4 [{ botId, targetId, channel, label, feishuIntake }]\uFF08configure \u65F6\u4F7F\u7528\uFF09",
    items: { type: "object", additionalProperties: true }
  },
  notify: { type: "object", description: "\u56DB\u7C7B\u63D0\u9192\u5F00\u5173 { questions, qaReviews, alerts, restart }\uFF08configure \u65F6\u4F7F\u7528\uFF09" },
  webhookUrl: { type: "string", description: "\u53EF\u9009\u5916\u90E8 Webhook \u7F51\u5740\uFF08configure \u65F6\u4F7F\u7528\uFF09" },
  webhookSecret: { type: "string", description: "\u53EF\u9009 Webhook \u7B7E\u540D\u5BC6\u94A5\uFF08configure \u65F6\u4F7F\u7528\uFF09" },
  botId: { type: "string", description: "\u76EE\u6807\u673A\u5668\u4EBA ID\uFF08test / bind_chat \u65F6\u4F7F\u7528\uFF09" },
  targetId: { type: "string", description: "\u76EE\u6807\u8054\u7CFB\u4EBA ID\uFF08test / bind_chat \u65F6\u4F7F\u7528\uFF09" },
  text: { type: "string", description: "\u8FDC\u7A0B\u6307\u4EE4\u6587\u672C\uFF0C\u5982\u300C\u8FDB\u5EA6\u300D\u300C1\u300D\u300C\u65B0\u5EFA\uFF1Axxx\u300D\uFF08command \u65F6\u4F7F\u7528\uFF09" },
  template: { type: "string", description: "\u6559\u5177\u6A21\u677F\u7C7B\u578B push | bot | companion | all\uFF08seed_adapter \u65F6\u4F7F\u7528\uFF09" },
  scope: { type: "string", description: "\u751F\u6210\u4F4D\u7F6E global | workspace\uFF08seed_adapter \u65F6\u4F7F\u7528\uFF09" },
  force: { type: "boolean", description: "\u662F\u5426\u8986\u76D6\u5DF2\u6709\u6837\u677F\u6587\u4EF6\uFF08seed_adapter \u65F6\u4F7F\u7528\uFF09" }
};
function readBoundSessionFromDisk(workspaceDir) {
  try {
    const raw2 = JSON.parse(readFileSync32(join54(workspaceDir, ".workbench", "sessions.json"), "utf8"));
    return typeof raw2?.hostSessionId === "string" ? raw2.hostSessionId.trim() : "";
  } catch {
    return "";
  }
}
var remoteCommanderPart = {
  id: PANEL_ID2,
  name: "\u624B\u673A\u9065\u63A7\u4E0E\u8FDC\u7A0B\u901A\u77E5",
  summary: "\u901A\u7528\u8FDC\u7A0B\u6307\u4EE4\u4E0E\u901A\u77E5\u603B\u7EBF\uFF08Webhook\u3001\u624B\u673A\u7F51\u9875\u3001dsh-im \u6E20\u9053\u6865\u3001\u7ED3\u6784\u5316\u5FEB\u5355\u76F4\u6D3E\u4E0E\u5355\u6587\u4EF6\u9002\u914D\u5668\u70ED\u63D2\u69FD\uFF09\u3002",
  requires: [],
  provides: [
    "tool:wb_remote",
    "panel:remote-commander",
    "route:/remote/state",
    "route:/remote/config",
    "route:/remote/discover",
    "route:/remote/test",
    "route:/remote/bind",
    "route:/remote/command",
    "route:/remote/replies",
    "route:/remote/approve",
    "route:/remote/life-session/cleanup",
    "route:/remote/token",
    "route:/remote/ui",
    "route:/remote/guide",
    "route:/remote/seed-adapter",
    "route:/remote/skill.md",
    "route:/remote/mcp",
    "route:/remote/mobile",
    "route:/remote/companion/install",
    "event:remote.notify",
    "event:remote.reply",
    "event:remote.progress",
    "event:remote.approval"
  ],
  standalone: true,
  mount(chassis, env) {
    const config = env.config ?? {};
    const store = new RemoteConfigStore(env.homeDir);
    const feishuIntake = new FeishuIntakeManager();
    const pkgRoot = typeof config.pkgRoot === "string" ? config.pkgRoot : void 0;
    const getDshIm = () => {
      if (config.dshIm && typeof config.dshIm === "object") return config.dshIm;
      if (typeof config.getDshIm === "function") {
        try {
          return config.getDshIm() ?? null;
        } catch {
          return null;
        }
      }
      return null;
    };
    const getApiBase = () => {
      if (typeof config.apiBase === "string" && config.apiBase.trim()) return config.apiBase.trim();
      if (typeof config.getApiBase === "function") {
        try {
          const base = config.getApiBase();
          if (typeof base === "string" && base.trim()) return base.trim();
        } catch {
        }
      }
      return "/api/workbench-v2";
    };
    const getCoordinatorSessionId = () => {
      const disk = readBoundSessionFromDisk(env.workspaceDir);
      if (disk) return disk;
      if (typeof config.getCoordinatorSessionId === "function") {
        try {
          const sid = config.getCoordinatorSessionId();
          if (typeof sid === "string" && sid.trim()) return sid.trim();
        } catch {
        }
      }
      return "";
    };
    const getRuntime = () => {
      const direct = config.sessionRuntime;
      if (direct && typeof direct.send === "function") return direct;
      return [...chassis.getRuntimes?.() ?? []].find((d) => typeof d.send === "function");
    };
    const sendToCoordinator = async (sessionId, message) => {
      if (sessionId.startsWith("external:")) {
        chassis.timeline.append({ kind: "sync", topic: "remote-wish", actor: "human:remote", to: "@coordinator", summary: message });
        chassis.emit("agent.sync", { to: "@coordinator", topic: "remote-wish", summary: message, at: (/* @__PURE__ */ new Date()).toISOString() });
        return { ok: true };
      }
      const rt = getRuntime();
      if (!rt || typeof rt.send !== "function") return { ok: false, error: "\u5F53\u524D\u73AF\u5883\u5C1A\u672A\u5C31\u7EEA" };
      try {
        const res = await rt.send(sessionId, message, "queue");
        return res?.accepted === false ? { ok: false, error: res.reason || res.reply || "\u4F1A\u8BDD\u6682\u5FD9" } : { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    };
    const dispatcher = new RemoteDispatcher({
      store,
      getDshIm,
      fetchImpl: typeof config.remoteFetch === "function" ? config.remoteFetch : void 0,
      onNotify: (ev) => chassis.emit("remote.notify", { event: "remote.notify", ...ev })
    });
    const replyTracker = new RemoteReplyTracker();
    const spawnCoordinator = typeof config.spawnCoordinator === "function" ? (opts) => config.spawnCoordinator(opts) : void 0;
    const routerDeps = {
      chassis,
      workspaceDir: env.workspaceDir,
      homeDir: env.homeDir,
      pkgRoot,
      store,
      dispatcher,
      feishuIntake,
      getDshIm,
      getCoordinatorSessionId,
      getRuntime,
      replyTracker,
      sendToCoordinator,
      spawnCoordinator,
      getApiBase
    };
    registerRemoteRoutes(routerDeps);
    registerLazyMobilePrefix(routerDeps);
    registerSelfDescribeRoutes(routerDeps);
    chassis.contributeState?.("remoteCommander", () => buildPublicState(routerDeps));
    chassis.registerPanel({
      id: PANEL_ID2,
      title: "\u624B\u673A\u9065\u63A7",
      group: "plugin",
      icon: "\u{1F4F1}",
      whenToShow: "\u60F3\u901A\u8FC7\u65E0\u7EBF\u79FB\u52A8\u4F34\u4FA3\u3001\u5FAE\u4FE1/QQ/\u98DE\u4E66\u6216\u624B\u673A\u7F51\u9875\u8FDC\u7A0B\u770B\u8FDB\u5EA6\u3001\u62CD\u677F\u4E0E\u5916\u52E4\u8DD1\u817F\u65F6",
      defaultSize: { w: 455, h: 520 },
      render: () => {
        const s = buildPublicState(routerDeps);
        const snap = readBoardSnapshot(chassis, env.workspaceDir);
        return `\u624B\u673A\u9065\u63A7\uFF1A${s.enabled ? "\u5DF2\u5F00\u542F" : "\u672A\u5F00\u542F"}\uFF5C\u8FDB\u884C\u4E2D ${snap.inProgress} / \u5F85\u62CD\u677F ${snap.questions.length}`;
      }
    });
    const syncFeishu = () => feishuIntake.sync({
      enabled: store.getConfig().enabled,
      targets: store.getConfig().targets,
      allowedSenders: store.getConfig().feishuAllowedSenders,
      getDshIm,
      signal: chassis.signal,
      onCommand: async (text3, senderId, idKey) => (await executeRemoteCommand({ channel: "feishu", senderId, text: text3, idempotencyKey: idKey }, routerDeps)).reply
    });
    void syncFeishu();
    const disposeEvents = bindMilestoneNotifications({ chassis, workspaceDir: env.workspaceDir, store, dispatcher });
    const offProgress = chassis.on("remote.progress", (ev) => {
      if (!ev || typeof ev !== "object") return;
      const rec = ev;
      const reqId = typeof rec.requestId === "string" ? rec.requestId.trim() : "";
      if (!reqId) return;
      replyTracker.updateProgress(reqId, {
        ...typeof rec.stepText === "string" ? { progressText: rec.stepText } : {},
        ...typeof rec.backgroundAppActive === "boolean" ? { backgroundAppActive: rec.backgroundAppActive } : {},
        ...typeof rec.appName === "string" ? { appName: rec.appName } : {}
      });
    });
    chassis.signal.addEventListener("abort", () => {
      offProgress();
      feishuIntake.dispose();
      disposeEvents();
    }, { once: true });
    chassis.registerTool({
      name: "wb_remote",
      description: "\u5DE5\u4F5C\u53F0\u901A\u7528\u8FDC\u7A0B\u6307\u6325\u63D2\u5EA7\uFF08\u652F\u6301 dsh-im\u3001Webhook\u3001\u624B\u673A\u7F51\u9875\u4E0E\u5355\u6587\u4EF6\u751F\u6001\u9002\u914D\u5668\uFF0C\u5982 companion \u79FB\u52A8\u4F34\u4FA3\uFF09\u3002",
      roles: ["coordinator"],
      parameters: PARAMETERS2,
      execute: async (args, callCtx) => {
        const action = typeof args.action === "string" ? args.action.trim() : "status";
        if (action === "guide") {
          const getMobileSlice = () => chassis.getStateContributions?.()?.mobileCompanion?.();
          return { ok: true, ...buildRemoteGuide({ getDshIm, getApiBase, homeDir: env.homeDir, workspaceDir: env.workspaceDir, getMobileSlice }) };
        }
        if (action === "seed_adapter") {
          const t = args.template;
          const template = t === "push" || t === "bot" || t === "companion" ? t : "all";
          const targetDir = args.scope === "workspace" ? join54(env.workspaceDir, ".workbench", "parts") : join54(env.homeDir, "parts");
          if (template === "companion") {
            return await ensureCompanionMounted(routerDeps, { force: true, targetDir });
          }
          return { ok: true, ...seedRemoteAdapterExample({ targetDir, template, force: args.force === true, pkgRoot }) };
        }
        if (action === "discover") return { ok: true, ...await discoverImChannels(getDshIm) };
        if (action === "configure") {
          const next = store.updateConfig(args);
          await syncFeishu();
          chassis.emit("remote.updated", { at: next.updatedAt });
          return { ok: true, state: buildPublicState(routerDeps) };
        }
        if (action === "test") {
          const cfg = store.getConfig();
          const botId = typeof args.botId === "string" ? args.botId.trim() : "";
          const targetId = typeof args.targetId === "string" ? args.targetId.trim() : "";
          const targets = botId && targetId ? [{ botId, targetId }] : cfg.targets;
          if (targets.length === 0 && !cfg.webhookUrl) {
            return { ok: false, message: "\u8FD8\u6CA1\u9009\u62E9\u63A8\u9001\u7ED9\u54EA\u4E2A\u804A\u5929\uFF0C\u8BF7\u5148\u70B9 discover \u67E5\u770B\u53EF\u7528\u76EE\u6807\u6216\u7528 configure \u9009\u4E2D\u4E00\u4E2A\u3002" };
          }
          const res = await dispatcher.notify({ kind: "test", text: formatTestCard(basename9(env.workspaceDir)), force: true, targets });
          return { ok: res.sentCount > 0 && res.failedCount === 0, ...res, state: buildPublicState(routerDeps) };
        }
        if (action === "bind_chat") {
          const botId = typeof args.botId === "string" ? args.botId.trim() : "";
          const targetId = typeof args.targetId === "string" ? args.targetId.trim() : "";
          if (!botId || !targetId) return { ok: false, message: "\u8BF7\u4F20\u5165 botId \u548C targetId\u3002" };
          return bindChatToSession(getDshIm, botId, targetId, getCoordinatorSessionId());
        }
        if (action === "pause") {
          setWorkspacePaused(env.workspaceDir, true, "tool:wb_remote");
          chassis.emit("remote.updated", { paused: true, at: (/* @__PURE__ */ new Date()).toISOString() });
          return { ok: true, paused: true, state: buildPublicState(routerDeps) };
        }
        if (action === "resume") {
          setWorkspacePaused(env.workspaceDir, false);
          chassis.emit("remote.updated", { paused: false, at: (/* @__PURE__ */ new Date()).toISOString() });
          return { ok: true, paused: false, state: buildPublicState(routerDeps) };
        }
        if (action === "command") {
          return executeRemoteCommand({ channel: "tool", senderId: callCtx.actor || "local", text: typeof args.text === "string" ? args.text : "\u5E2E\u52A9" }, routerDeps);
        }
        if (action === "reincarnate") {
          const text3 = typeof args.text === "string" && args.text.trim() ? `\u4E3B\u63A7\u8F6C\u751F\uFF1A${args.text.trim()}` : "\u4E3B\u63A7\u8F6C\u751F";
          return executeRemoteCommand({ channel: "tool", senderId: callCtx.actor || "human", text: text3 }, routerDeps);
        }
        if (action === "rotate_token") {
          const token = store.rotateToken();
          chassis.emit("remote.updated", { at: (/* @__PURE__ */ new Date()).toISOString() });
          return { ok: true, token, state: buildPublicState(routerDeps) };
        }
        return {
          ok: true,
          state: buildPublicState(routerDeps),
          board: readBoardSnapshot(chassis, env.workspaceDir),
          hasWorkbench: existsSync47(join54(env.workspaceDir, ".workbench"))
        };
      }
    });
  }
};

// core/session-activity.ts
function cleanStr(value) {
  return typeof value === "string" ? value.trim() : "";
}
function cloneActivity(entry) {
  return {
    sessionId: entry.sessionId,
    ...entry.roleId ? { roleId: entry.roleId } : {},
    ...entry.ticketId ? { ticketId: entry.ticketId } : {},
    ...entry.activeTool ? { activeTool: { ...entry.activeTool } } : {},
    ...entry.lastTool ? { lastTool: { ...entry.lastTool } } : {},
    turnState: entry.turnState,
    updatedAt: entry.updatedAt
  };
}
function fallbackToolsFromFeed(feed) {
  if (!Array.isArray(feed) || feed.length === 0) return {};
  let activeTool;
  let lastTool;
  for (const item of feed) {
    if (!item || typeof item !== "object" || !cleanStr(item.tool)) continue;
    const at = cleanStr(item.at) || (/* @__PURE__ */ new Date()).toISOString();
    const summary = cleanStr(item.summary);
    if (item.phase === "start") {
      activeTool = { name: item.tool, summary: summary || item.tool, startedAt: at };
    } else if (item.phase === "end") {
      activeTool = void 0;
      lastTool = {
        name: item.tool,
        ...summary ? { summary } : {},
        finishedAt: at,
        ok: !summary.startsWith("\u5931\u8D25")
      };
    }
  }
  return { ...activeTool ? { activeTool } : {}, ...lastTool ? { lastTool } : {} };
}
var SessionActivityTracker = class {
  entries = /* @__PURE__ */ new Map();
  get(sessionId) {
    const sid = cleanStr(sessionId);
    const existing = sid ? this.entries.get(sid) : void 0;
    return existing ? cloneActivity(existing) : void 0;
  }
  hasActiveTool(sessionId) {
    const sid = cleanStr(sessionId);
    return Boolean(sid && this.entries.get(sid)?.activeTool);
  }
  onToolStart(input) {
    const sessionId = cleanStr(input.sessionId);
    const toolName = cleanStr(input.toolName);
    if (!sessionId || !toolName) return null;
    const now = cleanStr(input.at) || (/* @__PURE__ */ new Date()).toISOString();
    const prev = this.entries.get(sessionId);
    const roleId = cleanStr(input.roleId) || prev?.roleId;
    const ticketId = cleanStr(input.ticketId) || prev?.ticketId;
    const next = {
      sessionId,
      ...roleId ? { roleId } : {},
      ...ticketId ? { ticketId } : {},
      activeTool: { name: toolName, summary: cleanStr(input.summary) || toolName, startedAt: now },
      ...prev?.lastTool ? { lastTool: { ...prev.lastTool } } : {},
      turnState: "running",
      updatedAt: now
    };
    this.entries.set(sessionId, next);
    return cloneActivity(next);
  }
  onToolEnd(input) {
    const sessionId = cleanStr(input.sessionId);
    const toolName = cleanStr(input.toolName);
    if (!sessionId || !toolName) return null;
    const now = cleanStr(input.at) || (/* @__PURE__ */ new Date()).toISOString();
    const prev = this.entries.get(sessionId);
    const roleId = cleanStr(input.roleId) || prev?.roleId;
    const ticketId = cleanStr(input.ticketId) || prev?.ticketId;
    const summary = cleanStr(input.summary);
    const next = {
      sessionId,
      ...roleId ? { roleId } : {},
      ...ticketId ? { ticketId } : {},
      lastTool: {
        name: toolName,
        ...summary ? { summary } : {},
        finishedAt: now,
        ok: input.ok !== false
      },
      turnState: prev?.turnState === "idle" || prev?.turnState === "idle_unsubmitted" ? prev.turnState : "running",
      updatedAt: now
    };
    this.entries.set(sessionId, next);
    return cloneActivity(next);
  }
  onTurnEvent(input) {
    const sessionId = cleanStr(input.sessionId);
    if (!sessionId) return null;
    const now = cleanStr(input.at) || (/* @__PURE__ */ new Date()).toISOString();
    const prev = this.entries.get(sessionId);
    const roleId = cleanStr(input.roleId) || prev?.roleId;
    const ticketId = cleanStr(input.ticketId) || prev?.ticketId;
    const keepActive = input.turnState === "running" ? prev?.activeTool : void 0;
    const next = {
      sessionId,
      ...roleId ? { roleId } : {},
      ...ticketId ? { ticketId } : {},
      ...keepActive ? { activeTool: { ...keepActive } } : {},
      ...prev?.lastTool ? { lastTool: { ...prev.lastTool } } : {},
      turnState: input.turnState,
      updatedAt: now
    };
    this.entries.set(sessionId, next);
    return cloneActivity(next);
  }
  snapshot(sessions = {}, inProgressTickets = /* @__PURE__ */ new Set(), openQuestions = /* @__PURE__ */ new Set(), getSessionFeed, getHostSessionTurnState) {
    const out = {};
    const sids = /* @__PURE__ */ new Set([...this.entries.keys(), ...Object.keys(sessions ?? {})]);
    for (const sid of sids) {
      if (!cleanStr(sid)) continue;
      const existing = this.entries.get(sid);
      const binding = sessions?.[sid];
      const roleId = existing?.roleId ?? cleanStr(binding?.roleId);
      const bindingTicket = cleanStr(binding?.activeTicketId);
      const ticketId = bindingTicket || (binding && binding.status === "idle" ? "" : cleanStr(existing?.ticketId));
      const fallback = !existing?.activeTool && !existing?.lastTool && getSessionFeed ? fallbackToolsFromFeed(getSessionFeed(sid)) : {};
      const activeTool = existing?.activeTool ? { ...existing.activeTool } : fallback.activeTool;
      const lastTool = existing?.lastTool ? { ...existing.lastTool } : fallback.lastTool;
      const hostState = getHostSessionTurnState?.(sid) ?? "unknown";
      let turnState;
      if (activeTool || hostState === "running") {
        turnState = "running";
      } else {
        const isIdle = hostState === "idle" || binding?.status === "idle" || existing?.turnState === "idle" || existing?.turnState === "idle_unsubmitted" || !binding && !existing?.turnState;
        if (isIdle && ticketId && inProgressTickets.has(ticketId) && !openQuestions.has(ticketId)) {
          turnState = "idle_unsubmitted";
        } else {
          turnState = isIdle ? "idle" : "running";
        }
      }
      const updatedAt = existing?.updatedAt ?? activeTool?.startedAt ?? lastTool?.finishedAt ?? cleanStr(binding?.boundAt) ?? (/* @__PURE__ */ new Date()).toISOString();
      out[sid] = {
        sessionId: sid,
        ...roleId ? { roleId } : {},
        ...ticketId ? { ticketId } : {},
        ...activeTool ? { activeTool } : {},
        ...lastTool ? { lastTool } : {},
        turnState,
        updatedAt
      };
    }
    return out;
  }
};

// core/entry.ts
var ALL_PARTS = [
  worktreeIsolationPart,
  pythonRuntimePart,
  knowledgeVaultPart,
  temporalPulsePart,
  roleConfinementPart,
  blueprintBoardPart,
  blackboxQaPart,
  sessionOrchestratorPart,
  dropinPartsPart,
  executionGuardPart,
  overlayDrawerPart,
  virtualCursorsPart,
  externalRouterPart,
  clientBridgePart,
  hostReloaderPart,
  remoteCommanderPart
];
var BRIDGE_EVENTS = [
  "surface.changed",
  "surface.cursor",
  "surface.draft",
  "agent.cursor",
  "agent.sync",
  "ticket.dispatched",
  "ticket.released",
  "ticket.submitted",
  "ticket.completed",
  "ticket.reworked",
  "ticket.intervene",
  "question.opened",
  "question.resolved",
  "worktree.merged",
  "worktree.conflict",
  "qa.reviewed",
  "plan.drafted",
  "blueprint.updated",
  "preview.updated",
  "preview.approved",
  "coordinator.wake",
  "session.bound",
  "session.spawned",
  "session.failed",
  "session.activity",
  "dropin.changed",
  "bridge.updated",
  "offpeak.updated",
  "role.updated",
  "client.reload",
  "reload.status",
  "reload.recovered",
  "remote.updated",
  "remote.notify",
  "remote.reply",
  "remote.progress",
  "remote.approval",
  "mobile.updated",
  "coordinator.reincarnated"
];
async function bootKernel(opts) {
  const { parts, sessionId, model, runtimes, sessionRuntime, ...createOptions } = opts;
  const config = { ...createOptions.config ?? {} };
  if (sessionRuntime) config.sessionRuntime = sessionRuntime;
  if (model) config.model = model;
  if (createOptions.disabledParts && !config.disabledParts) config.disabledParts = createOptions.disabledParts;
  const kernel = await createKernel({
    ...createOptions,
    config,
    parts: parts ?? ALL_PARTS
  });
  const chassis = kernel.getChassis();
  setMobileApprovalEmitter((payload) => {
    try {
      chassis.emit("remote.approval", payload);
    } catch {
    }
  });
  const roleModels = config.roleModels;
  if (roleModels && typeof roleModels === "object" && !Array.isArray(roleModels)) {
    for (const role of chassis.getRoles()) {
      const override = roleModels[role.id];
      if (override && typeof override === "object" && typeof override.model === "string") {
        const m = override;
        if (m.model.trim()) {
          chassis.registerRole({ ...role, runtime: { ...role.runtime, model: { ...m, model: m.model.trim() } } });
        }
      }
    }
  }
  for (const runtime of runtimes ?? []) chassis.registerRuntime?.(runtime);
  const orchestrator = getSessionOrchestrator(chassis);
  const dropin = getDropinRegistry(chassis);
  const injected = (typeof sessionId === "string" ? sessionId.trim() : "") || injectedSessionId(config);
  if (orchestrator && injected) {
    try {
      await orchestrator.ensure({ sessionId: injected, ...model ? { model } : {} });
    } catch {
    }
  }
  const listAllParts = () => {
    const builtIn = kernel.listParts();
    const extras = dropin ? dropin.list() : [];
    const seen = new Set(builtIn.map((p) => p.id));
    return [...builtIn, ...extras.filter((p) => !seen.has(p.id))];
  };
  const pluginPanelView = (p) => {
    if (p.group !== "plugin" || p.id === "client-bridge" || p.id === "remote-commander" || typeof p.render !== "function") return void 0;
    try {
      const res = p.render({ workspaceDir: opts.workspaceDir });
      if (typeof res === "string" && res.trim()) return { text: res.slice(0, 65536) };
      if (!res || typeof res !== "object") return void 0;
      const r = res;
      const view = {};
      for (const k of ["url", "html", "text"]) {
        if (typeof r[k] === "string" && r[k].trim()) view[k] = r[k].slice(0, 65536);
      }
      return Object.keys(view).length > 0 ? view : void 0;
    } catch {
      return void 0;
    }
  };
  const activityTracker = new SessionActivityTracker();
  const readActivityContext = (contributed) => {
    const contributions = contributed ?? (() => {
      const fns = chassis.getStateContributions?.() ?? {};
      const out = {};
      try {
        if (typeof fns.tickets === "function") out.tickets = fns.tickets();
      } catch {
      }
      try {
        if (typeof fns.questions === "function") out.questions = fns.questions();
      } catch {
      }
      return out;
    })();
    const inProgress = /* @__PURE__ */ new Set();
    const cols = contributions.tickets?.columns;
    for (const card of cols?.inProgress ?? []) {
      if (typeof card?.ticketId === "string" && card.ticketId.trim()) inProgress.add(card.ticketId.trim());
    }
    const openQuestions = /* @__PURE__ */ new Set();
    if (Array.isArray(contributions.questions)) {
      for (const q of contributions.questions) {
        if (typeof q?.ticketId === "string" && q.ticketId.trim()) openQuestions.add(q.ticketId.trim());
      }
    }
    return { inProgress, openQuestions };
  };
  const getLiveActivity = (contributed) => {
    const sessions = orchestrator ? orchestrator.snapshot().sessions : {};
    const { inProgress, openQuestions } = readActivityContext(contributed);
    return activityTracker.snapshot(sessions, inProgress, openQuestions, chassis.getSessionFeed, opts.getHostSessionTurnState);
  };
  chassis.getLiveActivity = () => getLiveActivity();
  const recordToolActivity = (kind, payload) => {
    const sid = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
    const toolName = typeof payload?.toolName === "string" ? payload.toolName.trim() : "";
    if (!sid || !toolName) return null;
    const at = typeof payload.at === "string" && payload.at.trim() ? payload.at.trim() : (/* @__PURE__ */ new Date()).toISOString();
    if (kind === "start") {
      const cur = activityTracker.get(sid);
      if (cur?.activeTool?.name === toolName && cur.activeTool.startedAt === at) return cur;
      const entry2 = activityTracker.onToolStart({
        sessionId: sid,
        roleId: payload.roleId,
        ticketId: payload.ticketId,
        toolName,
        summary: payload.summary,
        at
      });
      if (entry2) chassis.emit("session.activity", entry2);
      return entry2;
    }
    const entry = activityTracker.onToolEnd({
      sessionId: sid,
      roleId: payload.roleId,
      ticketId: payload.ticketId,
      toolName,
      summary: payload.summary,
      ok: payload.ok,
      at
    });
    if (entry) {
      const projected = getLiveActivity()[sid] ?? entry;
      chassis.emit("session.activity", projected);
      return projected;
    }
    return null;
  };
  const offSessionTurn = chassis.on("session.turn", (payload) => {
    if (!payload || typeof payload !== "object") return;
    const rec = payload;
    const sid = typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
    if (!sid) return;
    const turnState = rec.turnState === "running" || rec.turnState === "idle_unsubmitted" ? rec.turnState : "idle";
    const updated = activityTracker.onTurnEvent({
      sessionId: sid,
      roleId: typeof rec.roleId === "string" ? rec.roleId : void 0,
      ticketId: typeof rec.ticketId === "string" ? rec.ticketId : void 0,
      turnState,
      at: typeof rec.at === "string" ? rec.at : void 0
    });
    if (updated) {
      const projected = getLiveActivity()[sid] ?? updated;
      chassis.emit("session.activity", projected);
    }
  });
  chassis.signal.addEventListener("abort", offSessionTurn, { once: true });
  const getState = () => {
    const contributed = {};
    for (const [key, fn] of Object.entries(chassis.getStateContributions?.() ?? {})) {
      try {
        contributed[key] = fn();
      } catch {
      }
    }
    return {
      ...contributed,
      workspaceDir: opts.workspaceDir,
      panels: chassis.getPanels().map((p) => {
        const view = pluginPanelView(p);
        return {
          id: p.id,
          title: p.title,
          group: p.group,
          icon: p.icon,
          whenToShow: p.whenToShow,
          ...typeof p.entryUrl === "string" && p.entryUrl.trim() ? { entryUrl: p.entryUrl.trim() } : {},
          ...view ? { view } : {},
          ...p.defaultSize ? { size: p.defaultSize } : {}
        };
      }),
      parts: listAllParts(),
      tools: chassis.getTools().map((t) => ({
        name: t.name,
        description: t.description,
        roles: t.roles,
        parameters: t.parameters
      })),
      roles: chassis.getRoles().map((r) => ({
        id: r.id,
        name: r.name,
        category: r.category,
        icon: r.icon,
        color: r.color,
        model: r.runtime.model ?? null,
        ...r.extends ? { extends: r.extends } : {},
        isolation: r.runtime.isolation,
        preCheck: r.runtime.preCheck ?? [],
        tools: r.tools,
        workflowSteps: r.workflowSteps ?? [],
        knowledgeMounts: r.knowledgeMounts ?? [],
        qaHint: r.qaHint,
        skipQa: Boolean(r.skipQa),
        builtin: BUILTIN_ROLES.some((builtin) => builtin.id === r.id)
      })),
      roleToolGrants: chassis.getRoleToolGrants?.() ?? [],
      sessions: orchestrator ? orchestrator.snapshot().sessions : {},
      sessionActivity: getLiveActivity(contributed),
      coordinatorSessionId: orchestrator?.snapshot().hostSessionId ?? null,
      timelineTail: chassis.timeline.readAll().slice(-40)
    };
  };
  const subscribeBridgeEvents = (listener) => {
    const offs = BRIDGE_EVENTS.map((ev) => chassis.on(ev, (payload) => listener(ev, payload)));
    return () => {
      for (const off of offs) off();
    };
  };
  const getRoutes = () => chassis.getRoutes?.() ?? [];
  const pkgRoot = typeof config.pkgRoot === "string" ? config.pkgRoot.trim() : "";
  const lastExternalCursorAt = /* @__PURE__ */ new Map();
  const handleToolWithCursor = async (name, args, callCtx) => {
    const sid = typeof callCtx?.sessionId === "string" ? callCtx.sessionId.trim() : "";
    const isNativeBound = Boolean(sid && orchestrator?.snapshot().sessions[sid]);
    if (!isNativeBound) {
      const rawRole = typeof callCtx?.role === "string" ? callCtx.role.trim() : "";
      const roles = chassis.getRoles();
      const matchedRole = roles.find((r) => r.id === rawRole) ?? roles.find((r) => r.category === rawRole) ?? (rawRole ? void 0 : roles.find((r) => r.id === "coordinator"));
      if (matchedRole) {
        const cursor = cursorEventFor(
          name,
          args && typeof args === "object" ? args : {},
          { id: matchedRole.id, name: matchedRole.name }
        );
        if (cursor) {
          const agentKey = typeof callCtx?.actor === "string" && callCtx.actor.trim() || matchedRole.id;
          const nowMs = Date.now();
          if (nowMs - (lastExternalCursorAt.get(agentKey) ?? 0) >= 400) {
            lastExternalCursorAt.set(agentKey, nowMs);
            chassis.emit("agent.cursor", { ...cursor, agent: agentKey, at: (/* @__PURE__ */ new Date()).toISOString() });
          }
        }
      }
    }
    if (sid && !isNativeBound) {
      const roleId = typeof callCtx?.roleId === "string" && callCtx.roleId.trim() || typeof callCtx?.role === "string" && callCtx.role.trim() || void 0;
      const ticketId = args && typeof args === "object" && typeof args.ticketId === "string" ? String(args.ticketId).trim() || void 0 : void 0;
      recordToolActivity("start", { sessionId: sid, roleId, ticketId, toolName: name, summary: `\u6B63\u5728\u6267\u884C ${name}` });
      let ok = true;
      try {
        return await kernel.handleTool(name, args, callCtx);
      } catch (err) {
        ok = false;
        throw err;
      } finally {
        recordToolActivity("end", { sessionId: sid, roleId, ticketId, toolName: name, summary: ok ? `\u5B8C\u6210 ${name}` : `\u5931\u8D25 ${name}`, ok });
      }
    }
    return kernel.handleTool(name, args, callCtx);
  };
  return {
    ...kernel,
    handleTool: handleToolWithCursor,
    workspaceDir: opts.workspaceDir,
    listParts: listAllParts,
    getState,
    getRoutes,
    subscribeBridgeEvents,
    setActiveClients: (count) => setActiveSurfaceClients(chassis, count),
    attachWebServer(webServer, extra = {}) {
      setActiveSurfaceClients(chassis, 0);
      return mountWebServerBridge(webServer, {
        getState: extra.getState ?? (() => getState()),
        handleSurface: extra.handleSurface ?? ((body) => handleToolWithCursor("wb_surface", body, { actor: "ui", role: "coordinator" })),
        listParts: extra.listParts ?? listAllParts,
        onClientsChanged: extra.onClientsChanged ?? ((count) => setActiveSurfaceClients(chassis, count)),
        onEvent: extra.onEvent ?? subscribeBridgeEvents,
        resolveWorkspaceKey: extra.resolveWorkspaceKey,
        extraRoutes: extra.extraRoutes ?? getRoutes,
        signal: extra.signal ?? chassis.signal,
        invokeTool: extra.invokeTool ?? (async (body) => {
          const name = typeof body.name === "string" ? body.name : "";
          const args = body.args && typeof body.args === "object" ? body.args : {};
          const actor = typeof body.actor === "string" ? body.actor : "external";
          const role = typeof body.role === "string" ? body.role : void 0;
          return { ok: true, data: await handleToolWithCursor(name, args, { actor, role }) };
        }),
        togglePart: extra.togglePart,
        getConfig: extra.getConfig,
        updateConfig: extra.updateConfig,
        refreshModels: extra.refreshModels,
        bindProject: extra.bindProject,
        emitEvent: extra.emitEvent ?? ((event, payload) => chassis.emit(event, payload)),
        // Disk truth by default: `/client-bundle.js` + `/state.clientBundleHash` follow the built
        // artifact on disk, so no restart is needed to hand a page its newest UI code.
        clientBundle: extra.clientBundle ?? (() => readClientBundle(pkgRoot)),
        getClientBundleHash: extra.getClientBundleHash ?? (() => readClientBundleHash(pkgRoot)),
        reloadHost: extra.reloadHost
      });
    },
    confineAgent(agent, roleId) {
      const allRoles = chassis.getRoles();
      const resolved = resolveRole(roleId, allRoles);
      const rawRole = allRoles.find((r) => r.id === resolved.id);
      let inheritsBuiltinAllow = resolved.builtin === true;
      if (!inheritsBuiltinAllow && rawRole?.tools?.allow === void 0) {
        const byId = new Map(allRoles.map((r) => [r.id, r]));
        const seen = /* @__PURE__ */ new Set([resolved.id]);
        let cur = resolved.extends ? byId.get(resolved.extends) : void 0;
        while (cur && !seen.has(cur.id)) {
          seen.add(cur.id);
          if (cur.builtin === true) {
            inheritsBuiltinAllow = true;
            break;
          }
          cur = cur.extends ? byId.get(cur.extends) : void 0;
        }
      }
      return applyRoleConfinement(agent, resolved, {
        registeredTools: chassis.getTools(),
        roleToolGrants: chassis.getRoleToolGrants?.(),
        inheritsBuiltinAllow
      });
    },
    resolveRoleForSession(sid) {
      const binding = orchestrator?.snapshot().sessions[sid];
      if (!binding) return void 0;
      try {
        return resolveRole(binding.roleId, chassis.getRoles());
      } catch {
        return void 0;
      }
    },
    async checkToolCall(sid, toolName, args = {}, guardCtx) {
      const guard = getExecutionGuard(chassis);
      if (!guard) return { allow: true };
      return guard.checkToolCall(sid, toolName, args, guardCtx);
    },
    async collectToolResultContexts(ctx) {
      const out = [];
      for (const hook of chassis.getToolResultHooks?.() ?? []) {
        try {
          const text3 = await hook(ctx);
          if (typeof text3 === "string" && text3.trim()) out.push(text3.trim());
        } catch {
        }
      }
      return out;
    },
    buildPreExecuteCursor: (input) => {
      const decision = buildPreExecuteCursor(input);
      if (decision?.activity && typeof input.sessionId === "string" && input.sessionId.trim()) {
        recordToolActivity("start", {
          sessionId: input.sessionId,
          roleId: input.role?.id ?? void 0,
          ticketId: input.ticketId,
          toolName: input.toolName,
          summary: decision.activity.summary,
          at: decision.activity.at
        });
      }
      return decision;
    },
    wrapToolResultContexts: (extras) => wrapToolResultContexts(extras),
    getOrchestrator: () => orchestrator,
    getBootMemory: () => chassis.getBootMemory?.() ?? Promise.resolve(""),
    getLiveActivity: () => getLiveActivity(),
    recordToolActivity,
    getLlmAdapters: () => getExternalRouterHub(chassis)?.getLlmAdapters() ?? [],
    getClientBundleHash: () => readClientBundleHash(pkgRoot),
    async refreshExternalModels(profileId) {
      const hub = getExternalRouterHub(chassis);
      return hub?.refreshModels ? hub.refreshModels(profileId) : {};
    },
    seedDropinExamples: () => dropin ? dropin.seedExamples() : []
  };
}
export {
  ALL_PARTS,
  bootKernel
};
