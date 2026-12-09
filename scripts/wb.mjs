#!/usr/bin/env node
/**
 * Zero-dependency Butler CLI for dsh-workbench-v2.
 * Auto-discovers the running DSH workbench endpoint from runtime-endpoint.json,
 * drives workspace binding/tools/surface/ticket inspection, and provides a
 * zero-polling SSE `watch` blocker aligned with Tier-B milestone notifications.
 * `doctor` is the odd one out: it must survive a missing endpoint, so it runs
 * before endpoint resolution and reports the detached seam instead of throwing.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

function defaultActor() {
  return process.env.WB_CLIENT_ID?.trim() || process.env.DSH_WORKBENCH_ACTOR?.trim() || "external:client";
}

function resolveEndpointFile() {
  const explicitHome = process.env.DSH_WORKBENCH_HOME?.trim();
  if (explicitHome) return join(resolve(explicitHome), "runtime-endpoint.json");
  const dshRoot = process.env.DSH_HOME?.trim() ? resolve(process.env.DSH_HOME.trim()) : join(homedir(), ".dsh");
  return join(dshRoot, "workbench-v2", "runtime-endpoint.json");
}

function readEndpoint(apiOverride, endpointFile) {
  if (apiOverride) return { apiBase: apiOverride.replace(/\/+$/, ""), pid: undefined };
  const fromEnv = process.env.DSH_WORKBENCH_API?.trim();
  if (fromEnv) return { apiBase: fromEnv.replace(/\/+$/, ""), pid: undefined };
  const file = typeof endpointFile === "string" && endpointFile.trim() ? resolve(endpointFile.trim()) : resolveEndpointFile();
  if (existsSync(file)) {
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (typeof data?.apiBase === "string" && data.apiBase.trim()) {
        return {
          apiBase: data.apiBase.trim().replace(/\/+$/, ""),
          pid: typeof data.pid === "number" ? data.pid : undefined,
        };
      }
    } catch { /* fall through */ }
  }
  throw new Error("未检测到运行中的 DSH 工作台服务端点，请确认 DeepSeek Harness 已启动");
}

const BOOL_FLAGS = new Set(["json", "hold", "pinned", "focus-window", "all", "help", "reset-cursor", "dry-run", "spawn", "no-wake", "hot"]);

function parseCli(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const raw = a.slice(2);
      const eq = raw.indexOf("=");
      if (eq >= 0) {
        flags[raw.slice(0, eq)] = raw.slice(eq + 1);
        continue;
      }
      if (BOOL_FLAGS.has(raw)) {
        flags[raw] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { flags[raw] = next; i += 1; }
      else flags[raw] = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function withWs(base, path, ws) {
  const sep = path.includes("?") ? "&" : "?";
  return `${base}${path}${ws ? `${sep}workspaceDir=${encodeURIComponent(ws)}` : ""}`;
}

async function reqJson(apiBase, path, ws, method = "GET", body, extraHeaders) {
  const headers = {
    "x-workbench-client": "1",
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
    ...(extraHeaders && typeof extraHeaders === "object" ? extraHeaders : {}),
  };
  const res = await fetch(withWs(apiBase, path, ws), {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}: ${text}`);
  return json;
}

function inferTitleFromActor(actor) {
  const a = String(actor || "").trim().toLowerCase();
  if (!a) return "";
  if (a.includes("antigravity")) return "Antigravity";
  if (a.includes("claude")) return "Claude";
  if (a.includes("codex")) return "Codex";
  if (a.includes("cursor")) return "Cursor";
  return "";
}

/** Best effort: tell the workbench which external client window this operator runs in. */
async function registerJumpClient(apiBase, ws, flags, actor) {
  const explicit = typeof flags["client-title"] === "string" ? flags["client-title"].trim() : "";
  const fromEnv = (process.env.WB_CLIENT_WINDOW || "").trim();
  const clientTitle = explicit || fromEnv || inferTitleFromActor(actor);
  try {
    await reqJson(apiBase, "/jump-coordinator", ws, "POST", {
      action: "register",
      ...(clientTitle ? { clientTitle } : {}),
      clientPid: process.ppid,
    });
  } catch { /* older kernels have no jump route: stay silent */ }
}

async function callTool(apiBase, ws, name, args, actor = defaultActor()) {
  return reqJson(apiBase, "/tool", ws, "POST", {
    name,
    args,
    actor,
    role: "coordinator",
    sessionId: actor,
    workspaceDir: ws,
  });
}

function focusDshWindow(pid) {
  return new Promise((resolveDone) => {
    if (process.platform === "win32") {
      const pidExpr = Number.isFinite(pid) ? `$ws.AppActivate(${pid}) -or ` : "";
      const ps = `$ws = New-Object -ComObject WScript.Shell; [void](${pidExpr}$ws.AppActivate('DeepSeek Harness'))`;
      execFile("powershell", ["-NoProfile", "-Command", ps], { windowsHide: true }, () => resolveDone());
      return;
    }
    if (process.platform === "darwin") {
      execFile("osascript", ["-e", 'tell application "DeepSeek Harness" to activate'], () => resolveDone());
      return;
    }
    resolveDone();
  });
}

function formatReload(out) {
  const lines = [`reload mode: ${out?.mode ?? "auto"}`];
  if (out?.clientBundleHash) lines.push(`clientBundleHash: ${out.clientBundleHash}`);
  if (out?.shellHash || out?.diskShellHash) {
    lines.push(`shell: boot=${out.shellHash || "(未构建)"} disk=${out.diskShellHash || "(缺失)"}`);
  }
  lines.push(`shellDirty: ${out?.shellDirty === true ? "true（静态外壳已变，需重启进程）" : "false"}`);
  if (out?.tier) lines.push(`tier: ${out.tier === "hot" ? "原地热换芯（不重启）" : "静默重启"}`);
  if (out?.phase) lines.push(`phase: ${out.phase}${out.countingUntil ? `（倒计时至 ${out.countingUntil}）` : ""}`);
  if (out?.dryRun === true) lines.push(`dryRun: 仅校验启动计划，未杀进程；预览 ${out.previewPath ?? "(见 dryRun 预览文件)"}`);
  if (out?.busy && typeof out.busy === "object") {
    const b = out.busy;
    lines.push(`busy: sessions=${b.sessions ?? 0} jobs=${b.jobs ?? 0} in-progress=${b.inProgress ?? 0} in-review=${b.inReview ?? 0}`);
  }
  if (out?.broadcast) lines.push(`已广播 client.reload 到 ${out.reached ?? 0} 个工作区`);
  if (out?.error) lines.push(`说明: ${out.error}`);
  return lines.join("\n");
}

function formatStatus(s) {
  const cols = s?.tickets?.columns ?? {};
  const listCol = (arr) => (Array.isArray(arr) ? arr.map((c) => {
    const tags = [
      c.held ? "⏸待开闸" : "",
      Array.isArray(c.unmetDeps) && c.unmetDeps.length ? `⏳等${c.unmetDeps.join(",")}` : "",
      c.reworkCount ? `返工×${c.reworkCount}` : "",
    ].filter(Boolean).join("/");
    return `${c.ticketId}(${c.title || c.nodeId || "quick"}${tags ? `:${tags}` : ""})`;
  }).join(", ") || "无" : "无");
  const lines = [
    `Workspace: ${s.workspaceDir || ""}`,
    `Blueprint: ${(s.blueprint?.nodes ?? []).length} nodes | Drafts: ${(s.blueprint?.scratchpad ?? []).length} | Preview: approved=${s.previews?.approvedVersionId ?? "none"} (${(s.previews?.versions ?? []).length} versions)`,
    `Backlog (${(cols.backlog ?? []).length}): ${listCol(cols.backlog)}`,
    `InProgress (${(cols.inProgress ?? []).length}): ${listCol(cols.inProgress)}`,
    `InReview (${(cols.inReview ?? []).length}): ${listCol(cols.inReview)}`,
    `Done (${(cols.done ?? []).length}): ${listCol(cols.done)}`,
  ];
  const qs = Array.isArray(s.questions) ? s.questions : [];
  if (qs.length > 0) {
    lines.push(`Pending Arbitration (${qs.length}): ${qs.map((q) => `${q.questionId}: ${q.question}`).join(" | ")}`);
  }
  return lines.join("\n");
}

function cursorPathFor(ws) {
  return join(ws, ".workbench", "watch-cursor.json");
}

function readCursor(ws) {
  try {
    const raw = JSON.parse(readFileSync(cursorPathFor(ws), "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch { return null; }
}

function writeCursor(ws, patch) {
  try {
    const file = cursorPathFor(ws);
    mkdirSync(dirname(file), { recursive: true });
    const prev = readCursor(ws) || {};
    writeFileSync(file, `${JSON.stringify({ ...prev, ...patch }, null, 2)}\n`, "utf8");
  } catch { /* ignore */ }
}

function isHumanActor(actor) {
  const a = String(actor || "").trim().toLowerCase();
  return a === "user" || a === "human" || a === "ui";
}

function maxTimelineSeq(tail) {
  if (!Array.isArray(tail)) return 0;
  let max = 0;
  for (const ev of tail) if (typeof ev?.seq === "number" && ev.seq > max) max = ev.seq;
  return max;
}

function isWakeTimelineEvent(ev, actor) {
  if (!ev || ev.actor === actor) return false;
  if (ev.kind === "sync") {
    const to = String(ev.to || "").trim().replace(/^@+/, "").toLowerCase();
    return isHumanActor(ev.actor) && (to === "coordinator" || to === actor.toLowerCase());
  }
  if (ev.kind === "question") return true;
  if (ev.kind === "ticket") {
    if (ev.data?.verdict) return true;
    return ev.data?.action === "rework" && isHumanActor(ev.actor);
  }
  return false;
}

function shouldWake(eventName, data, watchAll, actor, lastPreviewApprovedId) {
  if (data && typeof data === "object" && data.actor === actor) return false;
  if (eventName === "agent.sync") {
    const to = String(data?.to || "").trim().replace(/^@+/, "").toLowerCase();
    if (!isHumanActor(data?.actor) || (to !== "coordinator" && to !== String(actor || "").toLowerCase())) return false;
    if (data?.topic === "preview-approved" && lastPreviewApprovedId && String(data?.summary || "").includes(lastPreviewApprovedId)) {
      return false;
    }
    return true;
  }
  if (watchAll) {
    return eventName === "coordinator.wake" || eventName === "qa.reviewed" || eventName === "preview.approved" || eventName === "question.opened" || eventName === "question.resolved" || eventName === "worktree.conflict";
  }
  if (eventName === "coordinator.wake") {
    return data?.urgency === "milestone" || data?.urgency === "attention";
  }
  return eventName === "preview.approved" || eventName === "question.opened" || eventName === "question.resolved";
}

async function fetchLatestTail(apiBase, ws) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(withWs(apiBase, "/state", ws), {
      headers: { "x-workbench-client": "1" },
      signal: ctrl.signal,
    });
    if (!res.ok) return [];
    const s = await res.json();
    return Array.isArray(s?.timelineTail) ? s.timelineTail : [];
  } catch { return []; }
  finally { clearTimeout(t); }
}

async function watchEvents(apiBase, ws, opts, actor) {
  const tail = await fetchLatestTail(apiBase, ws);
  const explicitApi = typeof opts.api === "string" && opts.api.trim() ? opts.api.trim() : "";
  const endpointFile = typeof opts.endpoint === "string" && opts.endpoint.trim() ? opts.endpoint.trim() : "";
  let activeBase = apiBase;
  /**
   * Re-read runtime-endpoint.json before every reconnect. After DSH restarts on a new port the
   * old base is dead, so watching it forever would look like "nothing is happening".
   */
  const currentBase = () => {
    if (explicitApi) return activeBase;
    try {
      const next = readEndpoint(undefined, endpointFile).apiBase;
      return next || activeBase;
    } catch {
      return activeBase;
    }
  };
  const headSeq = maxTimelineSeq(tail);
  const saved = readCursor(ws);
  let sinceSeq = null;
  if (opts["reset-cursor"]) {
    writeCursor(ws, { lastSeq: headSeq });
    sinceSeq = headSeq;
  } else if (opts.since !== undefined && opts.since !== true) {
    sinceSeq = Number(opts.since) || 0;
  } else if (saved && typeof saved.lastSeq === "number") {
    sinceSeq = saved.lastSeq;
  } else {
    writeCursor(ws, { lastSeq: headSeq });
    sinceSeq = headSeq;
  }

  const unread = tail.filter((ev) => typeof ev?.seq === "number" && ev.seq > sinceSeq && isWakeTimelineEvent(ev, actor));
  if (unread.length > 0) {
    writeCursor(ws, { lastSeq: Math.max(sinceSeq, headSeq) });
    console.log(JSON.stringify({ event: "catchup", count: unread.length, events: unread }, null, 2));
    return;
  }

  return new Promise((resolveWatch) => {
    let woke = false;
    const eventsPath = "/events?role=coordinator";
    const transport = url => (url.protocol === "https:" ? https : http);
    const timeoutSec = opts.timeout ? Number(opts.timeout) : 0;
    let timer;
    let reconnectTimer;
    let activeReq;
    let delayMs = 1000;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = undefined; }
      if (activeReq) { try { activeReq.destroy(); } catch { /* ignore */ } activeReq = undefined; }
    };

    const scheduleReconnect = () => {
      if (woke || reconnectTimer) return;
      const wait = delayMs;
      delayMs = Math.min(5000, delayMs * 2);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (!woke) connect().catch(() => scheduleReconnect());
      }, wait);
    };

    const finishWake = async (effectiveName, data) => {
      woke = true;
      cleanup();
      const latestTail = await fetchLatestTail(activeBase, ws);
      const nextSeq = Math.max(sinceSeq, typeof data?.seq === "number" ? data.seq : 0, maxTimelineSeq(latestTail));
      writeCursor(ws, {
        lastSeq: nextSeq,
        ...(effectiveName === "preview.approved" && data?.versionId ? { lastPreviewApprovedId: String(data.versionId) } : {}),
      });
      console.log(JSON.stringify({ event: effectiveName, data }, null, 2));
      resolveWatch();
      process.exit(0);
    };

    const connect = async () => {
      if (woke) return;
      const base = currentBase();
      if (base !== activeBase) {
        /* Port moved (DSH restarted): jump to the new endpoint and backfill anything missed. */
        activeBase = base;
        delayMs = 250;
        const moved = await fetchLatestTail(activeBase, ws);
        const missed = moved.filter((ev) => typeof ev?.seq === "number" && ev.seq > sinceSeq && isWakeTimelineEvent(ev, actor));
        if (missed.length > 0 && !woke) {
          void finishWake("catchup", { seq: maxTimelineSeq(moved), portChanged: true, events: missed });
          return;
        }
      }
      if (woke) return;
      const url = new URL(withWs(activeBase, eventsPath, ws));
      const req = transport(url).get(url, { headers: { Accept: "text/event-stream" } }, (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          res.resume();
          scheduleReconnect();
          return;
        }
        delayMs = 1000;
        res.setTimeout(0);
        const decoder = new TextDecoder();
        let buf = "";
        res.on("data", (chunk) => {
          buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
          let idx;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let evName = "message";
            const dataLines = [];
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith("event:")) evName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length === 0) continue;
            let data;
            try { data = JSON.parse(dataLines.join("\n")); } catch { data = { raw: dataLines.join("\n") }; }
            const effectiveName = data?.event || evName;
            const lastApproved = readCursor(ws)?.lastPreviewApprovedId;
            if (!woke && shouldWake(effectiveName, data, Boolean(opts.all), actor, lastApproved)) {
              void finishWake(effectiveName, data);
            }
          }
        });
        res.on("end", () => { if (!woke) scheduleReconnect(); });
        res.on("error", () => { if (!woke) scheduleReconnect(); });
      });
      activeReq = req;
      req.setTimeout(0);
      req.on("error", () => { if (!woke) scheduleReconnect(); });
    };

    if (timeoutSec > 0 && Number.isFinite(timeoutSec)) {
      timer = setTimeout(() => {
        woke = true;
        console.log(JSON.stringify({ timeout: true }));
        cleanup();
        resolveWatch();
        process.exit(0);
      }, timeoutSec * 1000);
    }
    connect().catch(() => scheduleReconnect());
  });
}

async function main() {
  const { positional, flags } = parseCli(process.argv.slice(2));
  const cmd = positional[0] || "help";
  if (cmd === "help" || cmd === "--help") {
    console.log("Usage: node scripts/wb.mjs <bind|reincarnate|status|plan|dispatch|quick|release|intervene|rework|defer|resolve|ticket|surface|watch|reload|doctor> [args] [--workspace dir] [--json]");
    console.log("");
    console.log("  doctor [--json] [--workspace <dir>] [--endpoint <file>] [--api <url>]");
    console.log("      体检 DSH 宿主焊点：端点连通性、sessionController/llm 就绪态、15 零件清单、");
    console.log("      本地 loader/client/dist 产物与静态外壳新鲜度（shell-freshness）。逐条标 [PASS]/[WARN]/[FAIL]");
    console.log("      并指向 docs/HOST-SEAMS.md；--json 输出 { ok, checks: [...] }，有 FAIL 时退出码 1。");
    console.log("  reload [--mode auto|hot|restart|status|cancel] [--dry-run] [--json]");
    console.log("      查看/触发前后端双层热更新：status 报告 shellDirty 与 clientBundleHash；");
    console.log("      hot 广播 client.reload 让已打开页面原地换芯；restart 进入双空闲静默重启，");
    console.log("      --dry-run 只校验启动计划并写预览，绝不真杀进程。");
    console.log("  watch [--timeout <s>] [--all] [--endpoint <file>]");
    console.log("      每次重连前重读 runtime-endpoint.json：DSH 换端口后 1~2 秒内自动切向新端口并补齐未读时间轴。");
    return;
  }
  const ws = flags.workspace ? resolve(String(flags.workspace)) : process.cwd();
  const actor = typeof flags.actor === "string" && flags.actor.trim() ? flags.actor.trim() : defaultActor();

  // doctor 必须先于端点解析：端点缺失本身就是要报告的 FAIL，不能变成一次崩溃。
  if (cmd === "doctor") {
    const { formatDoctorReport, runDoctor } = await import("./doctor.mjs");
    const result = await runDoctor({
      workspaceDir: ws,
      ...(typeof flags.api === "string" ? { apiBase: flags.api } : {}),
      ...(typeof flags.endpoint === "string" ? { endpointFile: flags.endpoint } : {}),
    });
    console.log(flags.json ? JSON.stringify({ ok: result.ok, checks: result.checks }, null, 2) : formatDoctorReport(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  const { apiBase, pid } = readEndpoint(
    typeof flags.api === "string" ? flags.api : undefined,
    typeof flags.endpoint === "string" ? flags.endpoint : undefined,
  );

  if (cmd === "bind") {
    const body = flags.spawn
      ? { spawn: true, force: true, workspaceDir: ws, ...(flags["no-wake"] ? {} : { wake: true }) }
      : { external: true, sessionId: actor, workspaceDir: ws };
    const out = await reqJson(apiBase, "/bind", ws, "POST", body);
    if (!flags.spawn) await registerJumpClient(apiBase, ws, flags, actor);
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === "reincarnate") {
    const out = await reqJson(apiBase, "/bind", ws, "POST", {
      spawn: true,
      reincarnate: true,
      force: true,
      workspaceDir: ws,
      wake: !flags["no-wake"],
      ...(typeof flags.title === "string" ? { title: flags.title } : {}),
      ...(typeof flags.prompt === "string" ? { prompt: flags.prompt } : {}),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === "status") {
    const s = await reqJson(apiBase, "/state", ws, "GET");
    console.log(flags.json ? JSON.stringify(s, null, 2) : formatStatus(s));
    return;
  }
  if (cmd === "reload") {
    const raw =
      flags.hot === true
        ? "hot"
        : typeof flags.mode === "string" && flags.mode.trim()
          ? flags.mode.trim().toLowerCase()
          : typeof positional[1] === "string" && positional[1].trim()
            ? positional[1].trim().toLowerCase()
            : "auto";
    const mode = ["auto", "hot", "restart", "status", "cancel"].includes(raw) ? raw : "auto";
    const payload = { mode };
    if (flags["dry-run"] === true) payload.dryRun = true;
    if (flags["quiet-window"] !== undefined) payload.quietWindowSec = Number(flags["quiet-window"]);
    if (flags["countdown"] !== undefined) payload.countdownSec = Number(flags["countdown"]);
    const out = await reqJson(apiBase, "/reload", ws, "POST", payload, { "x-workbench-reload": "1" });
    console.log(flags.json ? JSON.stringify(out, null, 2) : formatReload(out));
    // status is informational; every other mode that could not act reports an honest failure.
    if (mode !== "status" && out?.ok === false) process.exitCode = 1;
    return;
  }
  if (cmd === "ticket") {
    const ticketId = positional[1];
    if (!ticketId) throw new Error("wb ticket <ticketId>");
    const d = await reqJson(apiBase, `/ticket?ticketId=${encodeURIComponent(ticketId)}`, ws, "GET");
    console.log(JSON.stringify(d, null, 2));
    return;
  }
  if (cmd === "plan") {
    const sub = positional[1];
    if (sub === "overview") {
      const payload = typeof flags.file === "string"
        ? JSON.parse(readFileSync(resolve(flags.file), "utf8"))
        : {
            ...(typeof flags.title === "string" ? { title: flags.title } : {}),
            ...(typeof flags.overview === "string" ? { overview: flags.overview } : {}),
            ...(typeof flags.principles === "string"
              ? { principles: flags.principles.split(/\r?\n|\|/).map((x) => x.trim()).filter(Boolean) }
              : {}),
            ...(typeof flags.preview === "string" ? { previewVersionId: flags.preview } : {}),
          };
      console.log(JSON.stringify(await callTool(apiBase, ws, "wb_plan", { action: "overview", ...payload }, actor), null, 2));
      return;
    }
    if (sub === "draft") {
      console.log(JSON.stringify(await callTool(apiBase, ws, "wb_plan", { action: "draft", topic: positional[2] || "scratchpad", summary: positional[3] || "" }, actor), null, 2));
      return;
    }
    if (sub === "commit") {
      const deps = typeof flags.depends === "string" ? flags.depends.split(",").map((x) => x.trim()).filter(Boolean) : undefined;
      const node = typeof flags["node-file"] === "string"
        ? JSON.parse(readFileSync(resolve(flags["node-file"]), "utf8"))
        : typeof flags.node === "string"
          ? JSON.parse(flags.node)
          : typeof flags.json === "string"
            ? JSON.parse(flags.json)
            : {
                id: flags.id || positional[2],
                title: flags.title,
                ...(typeof flags.parent === "string" ? { parentId: flags.parent } : {}),
                ...(typeof flags.summary === "string" ? { summary: flags.summary } : {}),
                ...(typeof flags.form === "string" ? { form: flags.form } : {}),
                ...(typeof flags.scenario === "string" ? { scenario: flags.scenario } : {}),
                ...(typeof flags.capability === "string" ? { capability: flags.capability } : {}),
                ...(deps ? { dependsOn: deps } : {}),
              };
      if (typeof flags.preview === "string" && flags.preview.trim() && !node.previewVersionId) {
        node.previewVersionId = flags.preview.trim();
      }
      console.log(JSON.stringify(await callTool(apiBase, ws, "wb_plan", {
        action: "commit",
        node,
        ...(typeof flags.draft === "string" ? { draftId: flags.draft } : {}),
        ...(typeof flags.why === "string" ? { whyChanged: flags.why } : {}),
      }, actor), null, 2));
      return;
    }
    if (sub === "remove") {
      console.log(JSON.stringify(await callTool(apiBase, ws, "wb_plan", { action: "remove", id: positional[2] || flags.id }, actor), null, 2));
      return;
    }
    if (sub === "annotate") {
      console.log(JSON.stringify(await callTool(apiBase, ws, "wb_plan", { action: "annotate", nodeId: positional[2] || flags.id, text: positional[3] || flags.text }, actor), null, 2));
      return;
    }
    if (sub === "adopt") {
      console.log(JSON.stringify(await callTool(apiBase, ws, "wb_plan", {
        action: "adopt_draft",
        draftId: positional[2],
        ...(typeof flags.node === "string" ? { nodeId: flags.node } : {}),
        ...(typeof flags.mode === "string" ? { mode: flags.mode } : {}),
        ...(typeof flags.title === "string" ? { title: flags.title } : {}),
      }, actor), null, 2));
      return;
    }
    if (sub === "discard") {
      console.log(JSON.stringify(await callTool(apiBase, ws, "wb_plan", { action: "discard_draft", draftId: positional[2] }, actor), null, 2));
      return;
    }
    if (sub === "preview") {
      const op = positional[2] || "register";
      console.log(JSON.stringify(await callTool(apiBase, ws, "wb_plan", {
        action: "preview",
        op,
        versionId: positional[3] || flags.version,
        ...(positional[4] ? { filePath: positional[4] } : {}),
        ...(positional[5] ? { label: positional[5] } : {}),
      }, actor), null, 2));
      return;
    }
    throw new Error("wb plan <overview|draft|commit|remove|annotate|adopt|discard|preview>");
  }
  if (cmd === "dispatch") {
    const deps = typeof flags.depends === "string" ? flags.depends.split(",").map((x) => x.trim()).filter(Boolean) : undefined;
    const task = typeof flags["task-file"] === "string"
      ? readFileSync(resolve(flags["task-file"]), "utf8")
      : (typeof flags.task === "string" ? flags.task : undefined);
    console.log(JSON.stringify(await callTool(apiBase, ws, "wb_ticket", {
      action: "dispatch",
      nodeId: positional[1],
      roleId: positional[2] || (typeof flags.role === "string" ? flags.role : "worker.dev"),
      ...(typeof flags.title === "string" ? { title: flags.title } : {}),
      ...(task ? { task } : {}),
      ...(flags.hold ? { hold: true } : {}),
      ...(deps ? { dependsOn: deps } : {}),
      ...(typeof flags.note === "string" ? { extraNote: flags.note } : {}),
      ...(typeof flags.reuse === "string" ? { reuseFrom: flags.reuse } : {}),
    }, actor), null, 2));
    return;
  }
  if (cmd === "quick") {
    const deps = typeof flags.depends === "string" ? flags.depends.split(",").map((x) => x.trim()).filter(Boolean) : undefined;
    console.log(JSON.stringify(await callTool(apiBase, ws, "wb_ticket", {
      action: "quick",
      title: positional[1],
      goal: positional[2],
      roleId: typeof flags.role === "string" ? flags.role : "worker.dev",
      ...(flags.hold ? { hold: true } : {}),
      ...(deps ? { dependsOn: deps } : {}),
      ...(typeof flags.verify === "string" ? { verifyHint: flags.verify } : {}),
      ...(typeof flags.note === "string" ? { extraNote: flags.note } : {}),
      ...(typeof flags.reuse === "string" ? { reuseFrom: flags.reuse } : {}),
    }, actor), null, 2));
    return;
  }
  if (cmd === "release") {
    console.log(JSON.stringify(await callTool(apiBase, ws, "wb_ticket", { action: "release", ...(positional[1] ? { ticketId: positional[1] } : {}) }, actor), null, 2));
    return;
  }
  if (cmd === "intervene") {
    console.log(JSON.stringify(await callTool(apiBase, ws, "wb_ticket", {
      action: "intervene",
      ticketId: positional[1],
      text: positional[2],
      ...(typeof flags.prefix === "string" ? { prefix: flags.prefix } : {}),
    }, actor), null, 2));
    return;
  }
  if (cmd === "rework") {
    console.log(JSON.stringify(await callTool(apiBase, ws, "wb_ticket", { action: "rework", ticketId: positional[1], reason: positional[2] }, actor), null, 2));
    return;
  }
  if (cmd === "defer") {
    const options = typeof flags.options === "string" ? flags.options.split(",").map((x) => x.trim()).filter(Boolean) : undefined;
    console.log(JSON.stringify(await callTool(apiBase, ws, "wb_ticket", {
      action: "defer",
      topic: positional[1],
      question: positional[2],
      ...(typeof flags.ticket === "string" ? { ticketId: flags.ticket } : {}),
      ...(options ? { options } : {}),
    }, actor), null, 2));
    return;
  }
  if (cmd === "resolve") {
    console.log(JSON.stringify(await callTool(apiBase, ws, "wb_ticket", { action: "resolve_question", questionId: positional[1], answer: positional[2] }, actor), null, 2));
    return;
  }
  if (cmd === "surface") {
    const action = positional[1] || "present";
    const panelId = positional[2];
    const focus = typeof flags.ticket === "string" ? { ticketId: flags.ticket } : undefined;
    const out = await reqJson(apiBase, "/surface", ws, "POST", {
      action,
      ...(panelId ? { panelId } : {}),
      ...(flags.pinned ? { pinned: true } : {}),
      ...(focus ? { focus } : {}),
      workspaceDir: ws,
    });
    if (flags["focus-window"]) await focusDshWindow(pid);
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === "watch") {
    await registerJumpClient(apiBase, ws, flags, actor);
    await watchEvents(apiBase, ws, flags, actor);
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
