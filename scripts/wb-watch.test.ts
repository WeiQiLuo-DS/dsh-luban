import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Real-subprocess test for `wb.mjs watch` cross-port self-healing.
 *
 * A DSH restart moves the endpoint and kills the old port. The watcher must notice, re-read
 * runtime-endpoint.json, reconnect to the new port, and still wake on the next milestone event
 * instead of guarding a dead socket forever.
 */

const SCRIPT = resolve(process.cwd(), "scripts", "wb.mjs");
const temps: string[] = [];
const servers: WatchHost[] = [];

type WatchHost = {
  port: number;
  connections: number;
  fire: (payload: Record<string, unknown>) => void;
  reloadCalls: Array<Record<string, unknown>>;
  close: () => Promise<void>;
};

const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-watch-"));
  temps.push(dir);
  return dir;
};

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

/** Minimal workbench host: /state tail + /events SSE + /reload, with a switch to fire one milestone. */
const startHost = async (opts: { reload?: (body: Record<string, unknown>) => unknown } = {}): Promise<WatchHost> => {
  let sse: ServerResponse | null = null;
  let closed = false;
  const sockets = new Set<Socket>();
  const host = {
    port: 0,
    connections: 0,
    reloadCalls: [] as Array<Record<string, unknown>>,
    fire: (payload: Record<string, unknown>) => {
      if (sse && !sse.writableEnded) sse.write(`event: ${String(payload.event)}\ndata: ${JSON.stringify(payload)}\n\n`);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      sse = null;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/events")) {
      host.connections += 1;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("retry: 1000\n\n");
      sse = res;
      return;
    }
    if (url.pathname.endsWith("/reload")) {
      let raw = "";
      req.on("data", (chunk) => { raw += String(chunk); });
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
        host.reloadCalls.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(opts.reload ? opts.reload(body) : { ok: false, error: "no reload handler" }));
      });
      return;
    }
    if (url.pathname.endsWith("/state")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ timelineTail: [], workspaceDir: url.searchParams.get("workspaceDir") ?? "" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  host.port = (server.address() as AddressInfo).port;
  servers.push(host);
  return host;
};

const waitFor = async (predicate: () => boolean, timeoutMs: number) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return Date.now() - start;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
};

const spawnWatch = (args: string[]) => {
  const child = spawn(process.execPath, [SCRIPT, "watch", ...args], {
    env: { ...process.env, DSH_WORKBENCH_API: "" },
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  return { child, exited, out: () => stdout, err: () => stderr };
};

describe("wb.mjs watch cross-port self-healing (T-0011)", () => {
  it("re-reads the endpoint file and follows DSH to a new port, then still wakes on a milestone", async () => {
    const home = makeTemp();
    const ws = makeTemp();
    mkdirSync(join(ws, ".workbench"), { recursive: true });
    const endpointFile = join(home, "runtime-endpoint.json");

    const first = await startHost();
    const second = await startHost();
    writeFileSync(
      endpointFile,
      JSON.stringify({ apiBase: `http://127.0.0.1:${first.port}/api/workbench-v2`, pid: 111 }),
      "utf8",
    );

    const { child, exited, out, err } = spawnWatch(["--endpoint", endpointFile, "--workspace", ws]);
    try {
      await waitFor(() => first.connections >= 1, 8000);

      // DSH restarts elsewhere: the endpoint file moves and the old port dies.
      writeFileSync(
        endpointFile,
        JSON.stringify({ apiBase: `http://127.0.0.1:${second.port}/api/workbench-v2`, pid: 222 }),
        "utf8",
      );
      const switchStart = Date.now();
      await first.close();

      await waitFor(() => second.connections >= 1, 8000);
      const reconnectMs = Date.now() - switchStart;
      // Base backoff is 1s; the watcher must not sit on the dead port any longer than that.
      expect(reconnectMs).toBeGreaterThanOrEqual(800);
      expect(reconnectMs).toBeLessThan(8000);

      second.fire({
        event: "preview.approved",
        at: new Date().toISOString(),
        versionId: "sandbox-v3",
        seq: 7,
      });
      expect(await exited).toBe(0);
      expect(out()).toContain('"event": "preview.approved"');
      expect(out()).toContain("sandbox-v3");
      expect(err()).not.toContain("未检测到");
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }, 30_000);

  it("stays on an explicit --api even when the endpoint file points somewhere else", async () => {
    const home = makeTemp();
    const ws = makeTemp();
    const endpointFile = join(home, "runtime-endpoint.json");
    const pinned = await startHost();
    const decoy = await startHost();
    writeFileSync(endpointFile, JSON.stringify({ apiBase: `http://127.0.0.1:${decoy.port}/api/workbench-v2` }), "utf8");

    const { child, exited, out } = spawnWatch([
      "--api",
      `http://127.0.0.1:${pinned.port}/api/workbench-v2`,
      "--workspace",
      ws,
    ]);
    try {
      await waitFor(() => pinned.connections >= 1, 8000);
      pinned.fire({ event: "preview.approved", versionId: "v-explicit", seq: 3 });
      expect(await exited).toBe(0);
      expect(out()).toContain("v-explicit");
      // The explicit endpoint wins: the decoy file never receives a watch connection.
      expect(decoy.connections).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }, 30_000);

  it("reload CLI reports status, triggers a hot broadcast, and exits 1 when a restart is needed", async () => {
    const home = makeTemp();
    const ws = makeTemp();
    const endpointFile = join(home, "runtime-endpoint.json");
    const host = await startHost({
      reload: (body) => (body.mode === "restart"
        ? { ok: false, mode: "restart", shellDirty: true, needsHostReloader: true, error: "由 host-reloader 执行" }
        : { ok: true, mode: body.mode, clientBundleHash: "abc123abc123", shellDirty: false, broadcast: true, reached: 1 }),
    });
    writeFileSync(endpointFile, JSON.stringify({ apiBase: `http://127.0.0.1:${host.port}/api/workbench-v2` }), "utf8");

    const run = (mode: string) => new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn(
        process.execPath,
        [SCRIPT, "reload", "--mode", mode, "--endpoint", endpointFile, "--workspace", ws, "--json"],
        { env: { ...process.env, DSH_WORKBENCH_API: "" }, windowsHide: true },
      );
      let out = "";
      child.stdout.on("data", (chunk) => { out += String(chunk); });
      child.on("exit", (code) => done({ code, out }));
    });

    const status = await run("status");
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ ok: true, mode: "status", shellDirty: false });

    const hot = await run("hot");
    expect(hot.code).toBe(0);
    expect(JSON.parse(hot.out)).toMatchObject({ ok: true, mode: "hot", broadcast: true, reached: 1 });

    const restart = await run("restart");
    // An honest refusal is a non-zero exit, not a green "restarted" lie.
    expect(restart.code).toBe(1);
    expect(JSON.parse(restart.out)).toMatchObject({ ok: false, needsHostReloader: true });
    expect(host.reloadCalls.map((call) => call.mode)).toEqual(["status", "hot", "restart"]);
  }, 30_000);
});
