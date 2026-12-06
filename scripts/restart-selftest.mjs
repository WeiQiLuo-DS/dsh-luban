#!/usr/bin/env node
/**
 * Isolated REAL restart self-test for scripts/silent-restart.ps1.
 *
 * It starts a disposable Node "host" (serves /api/workbench-v2/config), builds a web-mode launch
 * plan, then lets the real ps1 kill the tree and relaunch it. Nothing touches a running DSH.
 *
 * Usage: node scripts/restart-selftest.mjs
 * Exit 0 + {"ok":true,...} on success; non-zero with a reason otherwise.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const restartScript = join(root, "scripts", "silent-restart.ps1");
const dir = mkdtempSync(join(tmpdir(), "wb-restart-selftest-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fakeHost = join(dir, "fake-host.mjs");
writeFileSync(fakeHost, `import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
const port = Number(process.argv[3]);
const childCwd = process.argv[4];
const keeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", cwd: childCwd });
const flicker = setInterval(() => {
  try {
    const tmp = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60)"], { stdio: "ignore", cwd: childCwd });
    tmp.unref();
  } catch { /* ignore */ }
}, 80);
flicker.unref();
const server = createServer((req, res) => {
  if (req.url === "/api/workbench-v2/config") {
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end('{"ok":true}');
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(port, "127.0.0.1", () => {
  writeFileSync(join(dir, "fake-host.json"), JSON.stringify({ pid: process.pid, childPid: keeper.pid ?? null, port, updatedAt: new Date().toISOString() }));
});
setInterval(() => {}, 1000);
`, "utf8");

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

const readJson = (file) => {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
};
const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const cleanup = (pids) => {
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) {
      spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    }
  }
};

let oldPid = null;
let newPid = null;
let child = null;
try {
  const port = await freePort();
  child = spawn(process.execPath, [fakeHost, dir, String(port), root], { stdio: "ignore", cwd: root });
  for (let i = 0; i < 100; i += 1) {
    const status = readJson(join(dir, "fake-host.json"));
    if (status && status.pid === child.pid) { oldPid = status.pid; break; }
    await sleep(100);
  }
  if (!oldPid) throw new Error("fake host did not start");

  const planPath = join(dir, "launch-plan.json");
  const handoffPath = join(dir, "restart-handoff.json");
  const plan = {
    kind: "web",
    execPath: process.execPath,
    execArgv: [],
    argv: [process.execPath, fakeHost, dir, String(port), root],
    args: [fakeHost, dir, String(port), root],
    cwd: root,
    pid: oldPid,
    electron: false,
    origin: `http://127.0.0.1:${port}`,
    port,
    profile: "selftest",
    cliInsideElectron: false,
    env: {},
    scriptPath: restartScript,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  writeFileSync(handoffPath, `${JSON.stringify({
    runId: "restart-selftest",
    phase: "starting",
    workspaceDir: dir,
    coordinatorSessionId: null,
    enableParts: [],
    requestedAt: new Date().toISOString(),
    oldPid,
  }, null, 2)}\n`, "utf8");

  const run = spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", restartScript,
    "-PlanPath", planPath,
    "-HandoffPath", handoffPath,
    "-OwnerPid", String(oldPid),
  ], { encoding: "utf8", windowsHide: true, timeout: 120_000 });

  if (run.status !== 0) {
    throw new Error(`ps1 exited ${run.status}: ${(run.stdout || "") + (run.stderr || "")}`);
  }

  let handoff = null;
  for (let i = 0; i < 100; i += 1) {
    handoff = readJson(handoffPath);
    if (handoff && handoff.phase === "ready") break;
    await sleep(100);
  }
  if (!handoff || handoff.phase !== "ready") throw new Error("handoff never reached ready");
  newPid = handoff.newPid ?? null;
  if (!Number.isInteger(newPid) || newPid === oldPid) throw new Error("handoff has no fresh pid");
  if (pidAlive(oldPid)) throw new Error("old host survived the restart");
  if (!pidAlive(newPid)) throw new Error("new host is not alive");

  const response = await fetch(`http://127.0.0.1:${port}/api/workbench-v2/config`);
  if (response.status !== 200) throw new Error(`new host /config => ${response.status}`);

  console.log(JSON.stringify({ ok: true, oldPid, newPid, port, phase: handoff.phase }));
  cleanup([newPid, oldPid]);
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows temp cleanup best-effort */ }
  process.exit(0);
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), oldPid, newPid }));
  cleanup([newPid, oldPid, child?.pid]);
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
  process.exit(1);
}
