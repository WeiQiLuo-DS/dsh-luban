import dgram from "node:dgram";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PartDefinition } from "../../core/contracts.ts";
import { createKernel } from "../../core/kernel.ts";
import { blueprintBoardPart } from "../../parts/blueprint-board/index.ts";
import { remoteCommanderPart } from "../../parts/remote-commander/index.ts";
import { createDialogueRouteHandler } from "../../parts/session-orchestrator/dialogue-route.ts";
import mobileCompanionRaw from "./mobile-companion.mjs";

const mobileCompanionPart: PartDefinition = {
  id: mobileCompanionRaw.id,
  name: mobileCompanionRaw.name,
  summary: mobileCompanionRaw.summary,
  requires: [],
  provides: [],
  standalone: true,
  async mount(chassis, env) {
    await mobileCompanionRaw.mount(chassis, env);
  },
};

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTemp(prefix = "wb-mobile-companion-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

interface MockPhoneServer {
  host: string;
  port: number;
  pairedCalls: Array<Record<string, unknown>>;
  execCalls: Array<Record<string, unknown>>;
  inboxItems: Array<Record<string, unknown>>;
  setOutbox: (items: Array<{ reqId: string; payload: Record<string, unknown> }>) => void;
  setExecHandler: (fn: (body: Record<string, unknown>) => Record<string, unknown>) => void;
  setPairingCode: (code: string) => void;
  close: () => Promise<void>;
}

async function startMockPhoneCompanion(
  expectedToken: string,
  opts: { pairingCode?: string; paired?: boolean; manifest?: Record<string, unknown> } = {},
): Promise<MockPhoneServer> {
  let requiredPairingCode = opts.pairingCode ?? "";
  let isPaired = opts.paired ?? false;
  let outboxQueue: Array<{ reqId: string; payload: Record<string, unknown> }> = [];
  const pairedCalls: Array<Record<string, unknown>> = [];
  const execCalls: Array<Record<string, unknown>> = [];
  const inboxItems: Array<Record<string, unknown>> = [];
  let execHandler = (body: Record<string, unknown>): Record<string, unknown> => ({
    ok: true,
    actionId: body.actionId,
    guardState: "normal",
    echoOp: body.op,
  });

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const auth = String(req.headers.authorization || "");

    const send = (status: number, data: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && url.pathname === "/companion/ping") {
      send(200, {
        ok: true,
        service: "shellmind-mobile",
        contractVersion: 2,
        deviceId: "mock-phone-01",
        deviceName: "ShellMind Test Phone",
        capabilities: ["bg_open", "bg_snapshot", "bg_act_batch"],
        virtualDisplayReady: true,
        paired: isPaired,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/companion/manifest") {
      if (!opts.manifest) {
        send(404, { ok: false, error: "Not found" });
        return;
      }
      send(200, { ok: true, manifest: opts.manifest });
      return;
    }

    if (req.method === "POST" && url.pathname === "/companion/pair") {
      pairedCalls.push(body);
      if (requiredPairingCode && String(body.pairingCode || "") !== requiredPairingCode) {
        send(403, { ok: false, error: "配对码错误" });
        return;
      }
      isPaired = true;
      send(200, { ok: true, paired: true });
      return;
    }

    if (auth !== `Bearer ${expectedToken}`) {
      send(401, { ok: false, error: "Unauthorized" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/companion/exec") {
      execCalls.push(body);
      send(200, execHandler(body));
      return;
    }

    if (req.method === "GET" && url.pathname === "/companion/outbox") {
      const batch = outboxQueue.splice(0, outboxQueue.length);
      send(200, { ok: true, requests: batch });
      return;
    }

    if (req.method === "POST" && url.pathname === "/companion/inbox") {
      inboxItems.push(body);
      send(200, { ok: true });
      return;
    }

    send(404, { ok: false, error: "Not found" });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  };
  cleanups.push(close);

  return {
    host: `127.0.0.1:${addr.port}`,
    port: addr.port,
    pairedCalls,
    execCalls,
    inboxItems,
    setOutbox(items) { outboxQueue = [...items]; },
    setExecHandler(fn) { execHandler = fn; },
    setPairingCode(code) { requiredPairingCode = code; },
    close,
  };
}

async function reserveFreePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    for (let i = 0; i < 4; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
  }
});

describe("mobile-companion · zero-firewall outbound (:8953) & reverse relay", () => {
  it("pairs via POST /remote/mobile/pair, persists companionHost, and updates online + outbound state", async () => {
    const ws = makeTemp();
    const homeDir = makeTemp();
    const token = "tok_test_pair_123456";
    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0 }),
      "utf8",
    );

    const phone = await startMockPhoneCompanion(token, { pairingCode: "8848" });
    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: { lanPort: 0, disableLanDiscovery: true, disableOutboundLoop: true },
    });
    cleanups.push(() => kernel.dispose());

    const contrib = kernel.getChassis().getStateContributions?.().mobileCompanion;
    const lanPort = (contrib?.() as { lanPort: number }).lanPort;
    expect(lanPort).toBeGreaterThan(0);

    // Wrong pairing code returns 403 JSON error with Chinese explanation
    const badRes = await fetch(`http://127.0.0.1:${lanPort}/api/workbench-v2/remote/mobile/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ phoneHost: phone.host, pairingCode: "0000" }),
    });
    expect(badRes.status).toBe(403);
    const badJson = (await badRes.json()) as { ok: boolean; error: string };
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toContain("配对码");

    // Correct pairing code succeeds and persists companionHost
    const pairRes = await fetch(`http://127.0.0.1:${lanPort}/api/workbench-v2/remote/mobile/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ phoneHost: phone.host, pairingCode: "8848" }),
    });
    expect(pairRes.status).toBe(200);
    const pairJson = (await pairRes.json()) as {
      ok: boolean;
      device: { online: boolean; deviceId: string; transport: string; paired: boolean };
      outbound: { active: boolean; companionUrl: string; paired: boolean; virtualDisplayReady: boolean };
    };
    expect(pairJson.ok).toBe(true);
    expect(pairJson.device.online).toBe(true);
    expect(pairJson.device.deviceId).toBe("mock-phone-01");
    expect(pairJson.device.transport).toBe("outbound-8953");
    expect(pairJson.outbound).toMatchObject({
      active: true,
      companionUrl: `http://${phone.host}`,
      paired: true,
      virtualDisplayReady: true,
    });

    const persisted = JSON.parse(readFileSync(join(homeDir, "remote-commander.json"), "utf8")) as Record<string, unknown>;
    expect(persisted.companionHost).toBe(phone.host);
    expect(persisted.token).toBe(token);
    expect(existsSync(join(homeDir, "remote-commander.json"))).toBe(true);

    const state = contrib?.() as { mobileDevice: { online: boolean }; outbound: { active: boolean } };
    expect(state.mobileDevice.online).toBe(true);
    expect(state.outbound.active).toBe(true);

    // Stage 1 discover finds known persisted companionHost automatically
    phone.setPairingCode("");
    const discRes = await fetch(`http://127.0.0.1:${lanPort}/api/workbench-v2/remote/mobile/discover`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as { ok: boolean; found: string; stage: string };
    expect(discJson).toMatchObject({ ok: true, found: phone.host, stage: "known" });
  });

  it("executes wb_mobile directly via POST /companion/exec and converts screenshotJpegB64 to images", async () => {
    const ws = makeTemp();
    const homeDir = makeTemp();
    const token = "tok_test_exec_123456";
    const phone = await startMockPhoneCompanion(token, { paired: true });
    phone.setExecHandler((body) => ({
      ok: true,
      actionId: body.actionId,
      guardState: "payment_blocked",
      note: "direct-8953-ok",
      screenshotJpegB64: "R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=",
    }));

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0, companionHost: phone.host }),
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: { lanPort: 0, disableLanDiscovery: true, disableOutboundLoop: true },
    });
    cleanups.push(() => kernel.dispose());

    const out = (await kernel.handleTool(
      "wb_mobile",
      {
        op: "bg_snapshot",
        packageName: "com.example.shop",
        ticketId: "T-007",
        timeoutMs: 3000,
      },
      { role: "worker", actor: "worker.errand" },
    )) as Record<string, unknown>;

    expect(phone.execCalls).toHaveLength(1);
    expect(phone.execCalls[0]).toMatchObject({
      ticketId: "T-007",
      op: "bg_snapshot",
      params: { packageName: "com.example.shop" },
    });
    expect(out).toMatchObject({
      ok: true,
      op: "bg_snapshot",
      guardState: "payment_blocked",
      transport: "outbound-8953",
      note: "direct-8953-ok",
      images: [{ mimeType: "image/jpeg", base64: "R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=" }],
    });

    // When :8953 goes offline and no :8952 poller is active, wb_mobile throws descriptive error
    await phone.close();
    await expect(
      kernel.handleTool("wb_mobile", { op: "bg_snapshot", timeoutMs: 1000 }, { role: "coordinator" }),
    ).rejects.toThrow(/直连执行 bg_snapshot 失败/);
  });

  it("relays phone outbox remote commands and @coordinator /dialogue messages back to phone inbox", async () => {
    const ws = makeTemp();
    const homeDir = makeTemp();
    const token = "tok_test_relay_123456";
    const phone = await startMockPhoneCompanion(token, { paired: true });

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0, companionHost: phone.host }),
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [remoteCommanderPart, mobileCompanionPart],
      config: { lanPort: 0, disableLanDiscovery: true },
    });
    cleanups.push(() => kernel.dispose());

    const chassis = kernel.getChassis();
    const syncEvents: Array<Record<string, unknown>> = [];
    chassis.on("agent.sync", (ev) => syncEvents.push(ev as Record<string, unknown>));
    chassis.registerRoute?.(
      "/dialogue",
      createDialogueRouteHandler({ timeline: chassis.timeline, emit: chassis.emit }),
    );

    phone.setOutbox([
      {
        reqId: "req-cmd-1",
        payload: { text: "进度", senderId: "owner-phone" },
      },
      {
        reqId: "req-dlg-1",
        payload: { target: "@coordinator", message: "请先跑单测再打包", actor: "human:phone" },
      },
      {
        reqId: "req-route-1",
        payload: { path: "/remote/state", method: "GET" },
      },
      {
        reqId: "req-cmd-1", // duplicate reqId must be deduplicated
        payload: { text: "帮助", senderId: "owner-phone" },
      },
    ]);

    await waitFor(() => phone.inboxItems.length >= 3, 5000);

    expect(phone.inboxItems).toHaveLength(3);
    const cmdReply = phone.inboxItems.find((i) => i.reqId === "req-cmd-1")!;
    expect(cmdReply).toMatchObject({
      reqId: "req-cmd-1",
      ok: true,
      status: 200,
    });
    expect(typeof cmdReply.reply).toBe("string");
    expect((cmdReply.reply as string).length).toBeGreaterThan(0);

    const dlgReply = phone.inboxItems.find((i) => i.reqId === "req-dlg-1")!;
    expect(dlgReply).toMatchObject({
      reqId: "req-dlg-1",
      ok: true,
      status: 200,
      tier: "dialogue",
      data: { ok: true, target: "@coordinator", queued: true },
    });
    expect(syncEvents.some((e) => e.to === "@coordinator" && e.message === "请先跑单测再打包")).toBe(true);

    const routeReply = phone.inboxItems.find((i) => i.reqId === "req-route-1")!;
    expect(routeReply).toMatchObject({
      reqId: "req-route-1",
      ok: true,
      status: 200,
      tier: "route",
    });

    const contrib = chassis.getStateContributions?.().mobileCompanion?.() as {
      outbound: { active: boolean; relayedCount: number };
    };
    expect(contrib.outbound.active).toBe(true);
    expect(contrib.outbound.relayedCount).toBe(3);
  });

  it("falls back to :8952 poll/result queue when :8953 fails and a :8952 poller is active", async () => {
    const ws = makeTemp();
    const homeDir = makeTemp();
    const token = "tok_test_fallback_123";
    const phone = await startMockPhoneCompanion(token, { paired: true });

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0, companionHost: phone.host }),
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: { lanPort: 0, disableLanDiscovery: true, disableOutboundLoop: true },
    });
    cleanups.push(() => kernel.dispose());

    const contrib = kernel.getChassis().getStateContributions?.().mobileCompanion;
    const lanPort = (contrib?.() as { lanPort: number }).lanPort;

    // Close :8953 phone server, then register an active :8952 long-poll waiter
    await phone.close();
    const pollPromise = fetch(`http://127.0.0.1:${lanPort}/api/workbench-v2/remote/mobile/poll`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ deviceId: "fallback-8952", waitMs: 3000 }),
    });
    await new Promise((r) => setTimeout(r, 30));

    const toolPromise = kernel.handleTool(
      "wb_mobile",
      { op: "bg_open", packageName: "com.example.fallback", timeoutMs: 3000 },
      { role: "worker" },
    );

    const pollRes = await pollPromise;
    expect(pollRes.status).toBe(200);
    const pollJson = (await pollRes.json()) as { action?: { actionId: string; op: string } };
    expect(pollJson.action?.op).toBe("bg_open");

    const resPost = await fetch(`http://127.0.0.1:${lanPort}/api/workbench-v2/remote/mobile/result`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ actionId: pollJson.action!.actionId, ok: true, note: "8952-fallback" }),
    });
    expect(resPost.status).toBe(200);
    expect(await toolPromise).toMatchObject({ ok: true, op: "bg_open", note: "8952-fallback" });
  });

  it("hands off LOCK_KEY cleanly across sequential kernel mounts on the same port without EADDRINUSE", async () => {
    const ws = makeTemp();
    const homeDir = makeTemp();
    const token = "tok_test_hot_reload";
    const port = await reserveFreePort();
    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: port }),
      "utf8",
    );

    const k1 = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: { lanPort: port, disableLanDiscovery: true, disableOutboundLoop: true },
    });
    cleanups.push(() => k1.dispose());

    const s1 = k1.getChassis().getStateContributions?.().mobileCompanion?.() as {
      lanListening: boolean;
      lanPort: number;
      lanError?: string;
    };
    expect(s1.lanListening).toBe(true);
    expect(s1.lanPort).toBe(port);
    expect(s1.lanError).toBeUndefined();

    // Mount second instance on the exact same port BEFORE k1.dispose() — LOCK_KEY must yield cleanly
    const k2 = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: { lanPort: port, disableLanDiscovery: true, disableOutboundLoop: true },
    });
    cleanups.push(() => k2.dispose());

    const s2 = k2.getChassis().getStateContributions?.().mobileCompanion?.() as {
      lanListening: boolean;
      lanPort: number;
      lanError?: string;
    };
    expect(s2.lanListening).toBe(true);
    expect(s2.lanPort).toBe(port);
    expect(s2.lanError).toBeUndefined();

    const pingRes = await fetch(`http://127.0.0.1:${port}/api/workbench-v2/remote/ping`);
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toMatchObject({ ok: true, lanPort: port, lanListening: true });

    await k1.dispose();
    // k1 disposal must NOT tear down k2's active server
    const pingAfterK1Dispose = await fetch(`http://127.0.0.1:${port}/api/workbench-v2/remote/ping`);
    expect(pingAfterK1Dispose.status).toBe(200);
  });

  it("serves dual-workspace multi-tenant Hub without EADDRINUSE and routes by ?workspaceDir= or hostAttached", async () => {
    const ws1 = makeTemp("wb-hub-ws1-");
    const ws2 = makeTemp("wb-hub-ws2-");
    const homeDir = makeTemp("wb-hub-home-");
    const token = "tok_test_multi_ws_123";
    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0 }),
      "utf8",
    );
    mkdirSync(join(ws2, ".workbench"), { recursive: true });
    writeFileSync(join(ws2, ".workbench", "sessions.json"), JSON.stringify({ hostSessionId: "coord-ws2", hostAttached: true }), "utf8");

    const [k1, k2] = await Promise.all([
      createKernel({
        workspaceDir: ws1,
        homeDir,
        parts: [remoteCommanderPart, mobileCompanionPart],
        config: { lanPort: 0, disableLanDiscovery: true, disableOutboundLoop: true },
      }),
      createKernel({
        workspaceDir: ws2,
        homeDir,
        parts: [remoteCommanderPart, mobileCompanionPart],
        config: { lanPort: 0, disableLanDiscovery: true, disableOutboundLoop: true },
      }),
    ]);
    cleanups.push(() => k2.dispose());
    cleanups.push(() => k1.dispose());

    const s1 = k1.getChassis().getStateContributions?.().mobileCompanion?.() as { lanListening: boolean; lanPort: number; lanError?: string; workspaceCount: number };
    const s2 = k2.getChassis().getStateContributions?.().mobileCompanion?.() as { lanListening: boolean; lanPort: number; lanError?: string; workspaceCount: number };
    expect(s1.lanListening).toBe(true);
    expect(s2.lanListening).toBe(true);
    expect(s1.lanError).toBeUndefined();
    expect(s2.lanError).toBeUndefined();
    expect(s1.lanPort).toBe(s2.lanPort);
    expect(s2.workspaceCount).toBe(2);

    const pingRes = await fetch(`http://127.0.0.1:${s1.lanPort}/api/workbench-v2/remote/ping`);
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toMatchObject({ ok: true, lanListening: true, workspaceCount: 2 });

    // Default routing selects hostAttached workspace (ws2)
    k1.getChassis().timeline.append({ kind: "system", topic: "t1", actor: "a", summary: "ws1-only" });
    const defaultStateRes = await fetch(`http://127.0.0.1:${s1.lanPort}/api/workbench-v2/remote/state?sinceSeq=0`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const defaultJson = (await defaultStateRes.json()) as { events: Array<{ summary: string }> };
    expect(defaultJson.events.some((e) => e.summary === "ws1-only")).toBe(false);

    // Explicit ?workspaceDir= routes directly to ws1
    const ws1StateRes = await fetch(
      `http://127.0.0.1:${s1.lanPort}/api/workbench-v2/remote/state?sinceSeq=0&workspaceDir=${encodeURIComponent(ws1)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const ws1Json = (await ws1StateRes.json()) as { events: Array<{ summary: string }> };
    expect(ws1Json.events.some((e) => e.summary === "ws1-only")).toBe(true);

    // Disposing ws1 keeps ws2's hub server alive; disposing ws2 tears it down
    await k1.dispose();
    const pingAfterWs1 = await fetch(`http://127.0.0.1:${s1.lanPort}/api/workbench-v2/remote/ping`);
    expect(pingAfterWs1.status).toBe(200);
    expect(await pingAfterWs1.json()).toMatchObject({ ok: true, lanListening: true, workspaceCount: 1 });
  });

  it("allows qa role to call wb_mobile with registerPreview + outbound beams, and handles POST /remote/mobile/artifact", async () => {
    const ws = makeTemp("wb-mob-qa-");
    const homeDir = makeTemp("wb-mob-qa-home-");
    const token = "tok_test_qa_artifact_123";
    const phone = await startMockPhoneCompanion(token, { paired: true });
    const sampleB64 = "R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=";
    phone.setExecHandler((body) => ({
      ok: true,
      actionId: body.actionId,
      guardState: "normal",
      note: "qa-live-shot",
      screenshotJpegB64: sampleB64,
    }));

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0, companionHost: phone.host }),
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [blueprintBoardPart, mobileCompanionPart],
      config: { lanPort: 0, disableLanDiscovery: true, disableOutboundLoop: true },
    });
    cleanups.push(() => kernel.dispose());

    const chassis = kernel.getChassis();
    const mobileEvents: Array<Record<string, unknown>> = [];
    const previewEvents: Array<Record<string, unknown>> = [];
    const syncEvents: Array<Record<string, unknown>> = [];
    chassis.on("mobile.updated", (p) => mobileEvents.push(p as Record<string, unknown>));
    chassis.on("preview.updated", (p) => previewEvents.push(p as Record<string, unknown>));
    chassis.on("agent.sync", (p) => syncEvents.push(p as Record<string, unknown>));

    const out = (await kernel.handleTool(
      "wb_mobile",
      {
        op: "bg_snapshot",
        ticketId: "T-0099",
        registerPreview: true,
        previewLabel: "真机 QA 截图",
        timeoutMs: 3000,
      },
      { role: "qa", actor: "qa.blackbox" },
    )) as {
      ok: boolean;
      preview?: { versionId: string; entryFile: string; imageFile: string; previewRegistered: boolean };
    };

    expect(out.ok).toBe(true);
    expect(out.preview?.previewRegistered).toBe(true);
    expect(existsSync(join(ws, out.preview!.imageFile))).toBe(true);
    expect(existsSync(join(ws, out.preview!.entryFile))).toBe(true);
    expect(mobileEvents.some((e) => e.direction === "outbound" && e.actorRole === "qa" && e.op === "bg_snapshot" && e.ticketId === "T-0099")).toBe(true);
    expect(previewEvents.some((e) => e.versionId === out.preview!.versionId)).toBe(true);

    // POST /remote/mobile/artifact saves JPEG + HTML, registers preview, and wakes @T-0100
    const s = chassis.getStateContributions?.().mobileCompanion?.() as { lanPort: number };
    const artRes = await fetch(`http://127.0.0.1:${s.lanPort}/api/workbench-v2/remote/mobile/artifact`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        imageJpegB64: `data:image/jpeg;base64,${sampleB64}`,
        label: "扫码实拍",
        ticketId: "T-0100",
        note: "已完成真机扫码",
      }),
    });
    expect(artRes.status).toBe(200);
    const artJson = (await artRes.json()) as {
      ok: boolean;
      versionId: string;
      entryFile: string;
      imageFile: string;
      previewRegistered: boolean;
    };
    expect(artJson.ok).toBe(true);
    expect(artJson.previewRegistered).toBe(true);
    expect(existsSync(join(ws, artJson.imageFile))).toBe(true);
    expect(existsSync(join(ws, artJson.entryFile))).toBe(true);
    expect(syncEvents.some((e) => e.to === "@T-0100" && e.ticketId === "T-0100" && e.topic === "mobile.artifact")).toBe(true);
    expect(chassis.timeline.readAll().some((ev) => ev.kind === "sync" && ev.to === "@T-0100" && ev.topic === "mobile.artifact")).toBe(true);
  });

  it("auto-falls back on EADDRINUSE with lanFallbackFrom and reports lanPort: 0 honestly when strictLanPort is true", async () => {
    const ws = makeTemp("wb-mob-fallback-");
    const homeDir = makeTemp("wb-mob-fallback-home-");
    const token = "tok_test_eaddrinuse_123";

    const blocker = http.createServer((_req, res) => { res.statusCode = 200; res.end("busy"); });
    await new Promise<void>((resolve) => blocker.listen(0, "0.0.0.0", () => resolve()));
    const busyPort = (blocker.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => {
      blocker.closeAllConnections?.();
      blocker.close(() => resolve());
    }));

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: busyPort }),
      "utf8",
    );

    const k1 = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: { lanPort: busyPort, disableLanDiscovery: true, disableOutboundLoop: true, disableUdpResponder: true },
    });
    cleanups.push(() => k1.dispose());

    const s1 = k1.getChassis().getStateContributions?.().mobileCompanion?.() as {
      lanListening: boolean;
      lanPort: number;
      requestedLanPort: number;
      lanFallbackFrom?: number;
      candidateUrls: string[];
    };
    expect(s1.lanListening).toBe(true);
    expect(s1.lanPort).toBeGreaterThan(0);
    expect(s1.lanPort).not.toBe(busyPort);
    expect(s1.requestedLanPort).toBe(busyPort);
    expect(s1.lanFallbackFrom).toBe(busyPort);
    for (const url of s1.candidateUrls) {
      expect(url).toContain(`:${s1.lanPort}/api/workbench-v2/remote`);
      expect(url).not.toContain(`:${busyPort}/`);
    }

    const pingRes = await fetch(`http://127.0.0.1:${s1.lanPort}/api/workbench-v2/remote/ping`);
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toMatchObject({ ok: true, lanPort: s1.lanPort, lanListening: true });

    await k1.dispose();

    const k2 = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: {
        lanPort: busyPort,
        strictLanPort: true,
        disableLanDiscovery: true,
        disableOutboundLoop: true,
        disableUdpResponder: true,
      },
    });
    cleanups.push(() => k2.dispose());

    const s2 = k2.getChassis().getStateContributions?.().mobileCompanion?.() as {
      lanListening: boolean;
      lanPort: number;
      requestedLanPort: number;
      lanFallbackFrom?: number;
      lanError?: string;
      candidateUrls: string[];
    };
    expect(s2.lanListening).toBe(false);
    expect(s2.lanPort).toBe(0);
    expect(s2.requestedLanPort).toBe(busyPort);
    expect(s2.lanFallbackFrom).toBeUndefined();
    expect(s2.lanError).toContain("已被占用");
    expect(s2.candidateUrls).toEqual([]);
  });

  it("responds to UDP DSH_EXOSKELETON_FIND_HUB and discover_hub with dynamic lanPort and urls", async () => {
    const ws = makeTemp("wb-mob-udp-");
    const homeDir = makeTemp("wb-mob-udp-home-");
    const token = "tok_test_udp_responder";

    const probeSock = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => probeSock.bind(0, "127.0.0.1", () => resolve()));
    const udpPort = probeSock.address().port;
    await new Promise<void>((resolve) => probeSock.close(() => resolve()));

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0 }),
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: { lanPort: 0, discoverUdpPort: udpPort, disableLanDiscovery: true, disableOutboundLoop: true },
    });
    cleanups.push(() => kernel.dispose());

    const state = kernel.getChassis().getStateContributions?.().mobileCompanion?.() as {
      lanListening: boolean;
      lanPort: number;
      candidateUrls: string[];
    };
    expect(state.lanListening).toBe(true);
    expect(state.lanPort).toBeGreaterThan(0);

    const client = dgram.createSocket("udp4");
    cleanups.push(() => new Promise<void>((resolve) => {
      try { client.close(() => resolve()); } catch { resolve(); }
    }));
    await new Promise<void>((resolve) => client.bind(0, "127.0.0.1", () => resolve()));

    const queryUdp = (payload: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        client.off("message", onMsg);
        reject(new Error(`UDP responder timed out for ${payload}`));
      }, 2000);
      const onMsg = (msg: Buffer) => {
        clearTimeout(timer);
        client.off("message", onMsg);
        resolve(JSON.parse(msg.toString("utf8")) as Record<string, unknown>);
      };
      client.on("message", onMsg);
      client.send(Buffer.from(payload, "utf8"), udpPort, "127.0.0.1");
    });

    const r1 = await queryUdp("DSH_EXOSKELETON_FIND_HUB");
    expect(r1).toMatchObject({
      ok: true,
      service: "dsh-exoskeleton",
      role: "desktop-hub",
      contractVersion: 2,
      lanPort: state.lanPort,
      urls: state.candidateUrls,
    });

    const r2 = await queryUdp(JSON.stringify({ op: "discover_hub" }));
    expect(r2).toMatchObject({
      ok: true,
      service: "dsh-exoskeleton",
      role: "desktop-hub",
      contractVersion: 2,
      lanPort: state.lanPort,
      urls: state.candidateUrls,
    });
  });

  it("returns phoneHost, enriched devices, and pairError on POST /remote/mobile/discover when phone rejects empty pairingCode", async () => {
    const ws = makeTemp("wb-mob-disc-");
    const homeDir = makeTemp("wb-mob-disc-home-");
    const token = "tok_test_discover_err";
    const phone = await startMockPhoneCompanion(token, { pairingCode: "9527" });

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0, companionHost: phone.host }),
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: { lanPort: 0, disableLanDiscovery: true, disableOutboundLoop: true, disableUdpResponder: true },
    });
    cleanups.push(() => kernel.dispose());

    const state = kernel.getChassis().getStateContributions?.().mobileCompanion?.() as { lanPort: number };
    const discRes = await fetch(`http://127.0.0.1:${state.lanPort}/api/workbench-v2/remote/mobile/discover`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as {
      ok: boolean;
      found: string;
      phoneHost: string;
      stage: string;
      pairError?: string;
      message: string;
      devices: Array<{ host: string; name: string }>;
      candidates: string[];
    };
    expect(discJson).toMatchObject({
      ok: true,
      found: phone.host,
      phoneHost: phone.host,
      stage: "known",
      candidates: [phone.host],
      devices: [{ host: phone.host, name: "ShellMind Test Phone" }],
    });
    expect(discJson.pairError).toContain("配对码");
    expect(discJson.message).toContain(phone.host);
    expect(discJson.message).toContain("配对码");
  });

  it("ingests /companion/manifest into device.manifest & companionSummary, and passes includeScreenshot: true when registerPreview: true", async () => {
    const ws = makeTemp("wb-mob-manifest-");
    const homeDir = makeTemp("wb-mob-manifest-home-");
    const token = "tok_test_manifest_123";
    const sampleB64 = "R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=";
    const phone = await startMockPhoneCompanion(token, {
      paired: true,
      manifest: {
        name: "Pocket Droid Companion",
        contractVersion: 2,
        port: 8953,
        mcpPath: "/companion/mcp",
        skillPath: "/companion/skill.md",
        summary: "Android virtual-display automation",
        savedRecipes: ["price_compare", { id: "r2", name: "cart_check" }],
        recentApps: ["com.example.shop"],
        ops: ["bg_open", "bg_search", "bg_snapshot"],
      },
    });
    phone.setExecHandler((body) => ({
      ok: true,
      actionId: body.actionId,
      guardState: "normal",
      screenshotJpegB64: sampleB64,
    }));

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0 }),
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [blueprintBoardPart, mobileCompanionPart],
      config: { lanPort: 0, disableLanDiscovery: true, disableOutboundLoop: true, disableUdpResponder: true },
    });
    cleanups.push(() => kernel.dispose());

    const contrib = kernel.getChassis().getStateContributions?.().mobileCompanion;
    const lanPort = (contrib?.() as { lanPort: number }).lanPort;

    const pairRes = await fetch(`http://127.0.0.1:${lanPort}/api/workbench-v2/remote/mobile/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ phoneHost: phone.host }),
    });
    expect(pairRes.status).toBe(200);
    const pairJson = (await pairRes.json()) as {
      device: { manifest?: { name: string; mcpPath: string; skillPath: string; savedRecipes: unknown[]; recentApps: unknown[]; ops: string[] } };
    };
    expect(pairJson.device.manifest).toMatchObject({
      name: "Pocket Droid Companion",
      mcpPath: "/companion/mcp",
      skillPath: "/companion/skill.md",
      summary: "Android virtual-display automation",
      savedRecipes: ["price_compare", { id: "r2", name: "cart_check" }],
      recentApps: ["com.example.shop"],
      ops: ["bg_open", "bg_search", "bg_snapshot"],
    });

    const stateAfterPair = contrib?.() as { companionSummary: string; mobileDevice: { manifest?: { name: string } } };
    expect(stateAfterPair.mobileDevice.manifest?.name).toBe("Pocket Droid Companion");
    expect(stateAfterPair.companionSummary).toContain("Pocket Droid Companion");
    expect(stateAfterPair.companionSummary).toContain("在线");
    expect(stateAfterPair.companionSummary).toContain("Android virtual-display automation");
    expect(stateAfterPair.companionSummary).toContain("price_compare");
    expect(stateAfterPair.companionSummary).toContain("com.example.shop");
    expect(stateAfterPair.companionSummary).toContain("bg_search");
    expect(stateAfterPair.companionSummary).toContain("worker.errand");

    await kernel.handleTool(
      "wb_mobile",
      {
        op: "bg_snapshot",
        registerPreview: true,
        previewLabel: "自动截图透传",
        timeoutMs: 3000,
      },
      { role: "qa", actor: "qa.blackbox" },
    );
    expect(phone.execCalls).toHaveLength(1);
    expect(phone.execCalls[0]).toMatchObject({
      op: "bg_snapshot",
      includeScreenshot: true,
      params: { includeScreenshot: true },
    });
  });

  it("responds to RFC 6762/6763 mDNS _dsh-exoskeleton._tcp.local. queries with SRV port and TXT records", async () => {
    const ws = makeTemp("wb-mob-mdns-");
    const homeDir = makeTemp("wb-mob-mdns-home-");
    const token = "tok_test_mdns_123";

    const probeSock = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => probeSock.bind(0, "127.0.0.1", () => resolve()));
    const mdnsPort = probeSock.address().port;
    await new Promise<void>((resolve) => probeSock.close(() => resolve()));

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0 }),
      "utf8",
    );

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: {
        lanPort: 0,
        mdnsPort,
        enableMdnsInTest: true,
        disableLanDiscovery: true,
        disableOutboundLoop: true,
        disableUdpResponder: true,
      },
    });
    cleanups.push(() => kernel.dispose());

    const state = kernel.getChassis().getStateContributions?.().mobileCompanion?.() as { lanListening: boolean; lanPort: number };
    expect(state.lanListening).toBe(true);
    expect(state.lanPort).toBeGreaterThan(0);

    const encodeQName = (fqdn: string) => {
      const chunks: Buffer[] = [];
      for (const label of fqdn.replace(/\.+$/, "").split(".")) {
        const b = Buffer.from(label, "utf8");
        chunks.push(Buffer.from([b.length]), b);
      }
      chunks.push(Buffer.from([0]));
      return Buffer.concat(chunks);
    };

    const readName = (buf: Buffer, start: number): { name: string; next: number } => {
      const labels: string[] = [];
      let off = start;
      let end = -1;
      let jumps = 0;
      while (off < buf.length) {
        const len = buf[off];
        if (len === 0) {
          if (end === -1) end = off + 1;
          return { name: labels.join(".") + ".", next: end };
        }
        if ((len & 0xc0) === 0xc0) {
          if (end === -1) end = off + 2;
          jumps += 1;
          expect(jumps).toBeLessThanOrEqual(16);
          off = ((len & 0x3f) << 8) | buf[off + 1];
          continue;
        }
        off += 1;
        labels.push(buf.subarray(off, off + len).toString("utf8"));
        off += len;
      }
      throw new Error("unterminated DNS name");
    };

    const client = dgram.createSocket("udp4");
    cleanups.push(() => new Promise<void>((resolve) => {
      try { client.close(() => resolve()); } catch { resolve(); }
    }));
    await new Promise<void>((resolve) => client.bind(0, "127.0.0.1", () => resolve()));

    // Build PTR query for _dsh-exoskeleton._tcp.local.
    const hdr = Buffer.alloc(12);
    hdr.writeUInt16BE(0x1234, 0);
    hdr.writeUInt16BE(0x0000, 2); // QR=0 standard query
    hdr.writeUInt16BE(1, 4); // qdcount=1
    const qTail = Buffer.alloc(4);
    qTail.writeUInt16BE(12, 0); // PTR
    qTail.writeUInt16BE(1, 2); // IN
    const queryPkt = Buffer.concat([hdr, encodeQName("_dsh-exoskeleton._tcp.local."), qTail]);

    const respPkt = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        client.off("message", onMsg);
        reject(new Error("mDNS query timed out"));
      }, 2000);
      const onMsg = (msg: Buffer) => {
        clearTimeout(timer);
        client.off("message", onMsg);
        resolve(msg);
      };
      client.on("message", onMsg);
      client.send(queryPkt, mdnsPort, "127.0.0.1");
    });

    expect(respPkt.readUInt16BE(0)).toBe(0x1234);
    expect(respPkt.readUInt16BE(2) & 0x8400).toBe(0x8400); // QR=1, AA=1
    const ancount = respPkt.readUInt16BE(6);
    const arcount = respPkt.readUInt16BE(10);
    expect(ancount).toBeGreaterThanOrEqual(1);
    expect(arcount).toBeGreaterThanOrEqual(2);

    let offset = 12;
    const qdcount = respPkt.readUInt16BE(4);
    for (let i = 0; i < qdcount; i += 1) {
      offset = readName(respPkt, offset).next + 4;
    }

    const records: Array<{ name: string; type: number; rdata: Buffer }> = [];
    for (let i = 0; i < ancount + arcount; i += 1) {
      const nm = readName(respPkt, offset);
      offset = nm.next;
      const type = respPkt.readUInt16BE(offset);
      const rdlen = respPkt.readUInt16BE(offset + 8);
      offset += 10;
      records.push({ name: nm.name, type, rdata: respPkt.subarray(offset, offset + rdlen) });
      offset += rdlen;
    }

    const ptrRec = records.find((r) => r.type === 12 && r.name === "_dsh-exoskeleton._tcp.local.");
    expect(ptrRec).toBeDefined();
    const srvRec = records.find((r) => r.type === 33);
    expect(srvRec).toBeDefined();
    expect(srvRec!.rdata.readUInt16BE(4)).toBe(state.lanPort);

    const txtRec = records.find((r) => r.type === 16);
    expect(txtRec).toBeDefined();
    const txtStrings: string[] = [];
    let tOff = 0;
    while (tOff < txtRec!.rdata.length) {
      const l = txtRec!.rdata[tOff];
      tOff += 1;
      txtStrings.push(txtRec!.rdata.subarray(tOff, tOff + l).toString("utf8"));
      tOff += l;
    }
    expect(txtStrings).toEqual([
      "v=2",
      "service=dsh-exoskeleton",
      "path=/api/workbench-v2/remote",
      "mcp=/api/workbench-v2/remote/mcp",
      "skill=/api/workbench-v2/remote/skill.md",
    ]);
  });

  it("pushes remote.reply events to /companion/reply with retry, exposes /remote/replies on :8952, and accepts audioWavB64 artifacts", async () => {
    const workspaceDir = makeTemp("wb-mc-reply-ws-");
    const homeDir = makeTemp("wb-mc-reply-home-");
    const cfgStore = new (await import("../../parts/remote-commander/store.ts")).RemoteConfigStore(homeDir);
    const token = cfgStore.revealToken();

    const replyPosts: Array<{ auth: string; body: Record<string, unknown> }> = [];
    let failFirstReply = true;
    const phoneServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const send = (status: number, data: unknown) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify(data));
      };
      if (req.method === "GET" && url.pathname === "/companion/ping") {
        send(200, { ok: true, service: "shellmind-mobile", contractVersion: 2, paired: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/companion/pair") {
        send(200, { ok: true, paired: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/companion/reply") {
        if (failFirstReply) {
          failFirstReply = false;
          send(503, { ok: false, error: "busy" });
          return;
        }
        replyPosts.push({ auth: String(req.headers.authorization || ""), body });
        send(200, { ok: true });
        return;
      }
      send(404, { ok: false });
    });
    await new Promise<void>((resolve) => phoneServer.listen(0, "127.0.0.1", () => resolve()));
    const phonePort = (phoneServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => phoneServer.close(() => resolve())));

    const kernel = await createKernel({
      workspaceDir,
      homeDir,
      parts: [blueprintBoardPart, remoteCommanderPart, mobileCompanionPart],
      config: {
        enabled: true,
        lanPort: 0,
        companionHost: `127.0.0.1:${phonePort}`,
        disableLanDiscovery: true,
        disableOutboundLoop: true,
        disableUdpResponder: true,
      },
    });
    cleanups.push(() => kernel.dispose());

    const chassis = kernel.getChassis();
    const routes = chassis.getRoutes?.() ?? [];
    const pairRoute = routes.find((r) => r.suffix === "/remote/mobile/pair")!;
    const pairRes = { statusCode: 200, headers: {} as Record<string, string>, body: "", setHeader(k: string, v: string) { this.headers[k] = v; }, end(b?: string) { this.body = b || ""; } };
    await pairRoute.handler({
      req: { method: "POST", headers: { host: "127.0.0.1", authorization: `Bearer ${token}` }, socket: { remoteAddress: "127.0.0.1" }, body: { phoneHost: `127.0.0.1:${phonePort}` } },
      res: pairRes,
      url: new URL("http://127.0.0.1/api/workbench-v2/remote/mobile/pair"),
    });
    expect(pairRes.statusCode).toBe(200);

    // 1. Emit remote.reply -> proactive push to /companion/reply retries once after 1.5s on 503
    const replyPayload = {
      ok: true,
      status: "done",
      requestId: "req-push-1",
      mobileSessionId: "mob-1",
      dshSessionId: "life-1",
      sessionScope: "life",
      reply: "推送成功！",
      model: "deepseek-chat",
      completedAt: new Date().toISOString(),
    };
    chassis.emit("remote.reply", replyPayload);
    await waitFor(() => replyPosts.length === 1, 4500);
    expect(replyPosts[0].auth).toBe(`Bearer ${token}`);
    expect(replyPosts[0].body).toMatchObject({ requestId: "req-push-1", reply: "推送成功！" });

    // 2. GET /remote/replies exposed over :8952 LAN gateway
    const state = kernel.getChassis().getStateContributions?.()?.mobileCompanion?.() as { lanPort: number };
    expect(state.lanPort).toBeGreaterThan(0);
    const lanRes = await fetch(`http://127.0.0.1:${state.lanPort}/api/workbench-v2/remote/replies?requestId=req-push-1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(lanRes.status).toBe(200);
    expect(await lanRes.json()).toMatchObject({ ok: true, status: "not_found", item: null });

    // 3. POST /remote/mobile/artifact accepts audioWavB64 cleanly
    const wavB64 = Buffer.from("RIFFdemoWAVEfmt ", "utf8").toString("base64");
    const artRes = await fetch(`http://127.0.0.1:${state.lanPort}/api/workbench-v2/remote/mobile/artifact`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ audioWavB64: wavB64, mimeType: "audio/wav", label: "手机语音片段", note: "测试录音" }),
    });
    expect(artRes.status).toBe(200);
    const artJson = (await artRes.json()) as { ok: boolean; audioFile?: string; entryFile?: string; mimeType?: string };
    expect(artJson.ok).toBe(true);
    expect(artJson.audioFile).toMatch(/^\.workbench\/preview\/mob-.*\.wav$/);
    expect(artJson.mimeType).toBe("audio/wav");
    expect(existsSync(join(workspaceDir, artJson.audioFile!))).toBe(true);
    expect(readFileSync(join(workspaceDir, artJson.entryFile!), "utf8")).toContain("<audio controls");
  });

  it("registers companion.brain & worker.errand Hydrogen default, handles delegate_errand with Flash fallback, deletes ephemeral session, and pushes remote.progress", async () => {
    const ws = makeTemp("wb-mob-errand-ws-");
    const homeDir = makeTemp("wb-mob-errand-home-");
    const token = "tok_test_errand_1";
    const progressPosts: Array<Record<string, unknown>> = [];

    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const url = req.url || "/";
        if (url === "/companion/ping") {
          res.end(JSON.stringify({ ok: true, service: "mobile-companion", contractVersion: 2, paired: true }));
          return;
        }
        if (url === "/companion/pair") {
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (url === "/companion/progress") {
          progressPosts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (url === "/companion/exec") {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          res.end(JSON.stringify({ ok: true, actionId: body.actionId, guardState: "normal", text: "ok" }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const phonePort = (srv.address() as { port: number }).port;

    writeFileSync(
      join(homeDir, "remote-commander.json"),
      JSON.stringify({ version: 1, enabled: true, token, lanPort: 0 }),
      "utf8",
    );

    const spawned: Array<{ roleId: string; cwd: string; model?: { provider?: string; model: string } }> = [];
    const deleted: string[] = [];
    const progressEvents: Array<Record<string, unknown>> = [];

    const kernel = await createKernel({
      workspaceDir: ws,
      homeDir,
      parts: [mobileCompanionPart],
      config: {
        lanPort: 0,
        disableLanDiscovery: true,
        disableOutboundLoop: true,
        disableUdpResponder: true,
        sessionRuntime: {
          id: "dsh.session",
          name: "Mock DSH",
          isAvailable: () => true,
          spawn: async (opts: { roleId: string; cwd: string; model?: { provider?: string; model: string } }) => {
            const sid = `errand-${spawned.length + 1}`;
            spawned.push(opts);
            return { sessionId: sid, driverId: "dsh.session", roleId: opts.roleId };
          },
          send: async () => ({ accepted: true }),
          getState: async () => ({ cursor: 1, active: true, running: false }),
          waitForReply: async (sid: string) => {
            if (sid === "errand-1") {
              return {
                reason: "idle",
                cursor: 3,
                reply: "[外部 ACP 路由 Antigravity 调用异常] 429 RESOURCE_EXHAUSTED",
                pendingInput: null,
              };
            }
            // During errand-2, simulate worker calling wb_mobile bg_open
            await kernel.handleTool("wb_mobile", { op: "bg_open", app: "小红书" }, { role: "worker", roleId: "worker.errand", sessionId: sid });
            return {
              reason: "idle",
              cursor: 4,
              reply: "已对比 3 家报价：最低 ¥128（含早）。",
              model: "deepseek-flash",
              provider: "deepseek-account",
              pendingInput: null,
            };
          },
          deleteSession: async (sid: string) => {
            deleted.push(sid);
            return { ok: true, removedDirs: 1 };
          },
          stop: async () => {},
        },
      },
    });
    cleanups.push(() => kernel.dispose());

    const chassis = kernel.getChassis();
    chassis.on("remote.progress", (ev) => progressEvents.push(ev as Record<string, unknown>));

    // Verify companion.brain & worker.errand roles
    const brainRole = chassis.getRoles().find((r) => r.id === "companion.brain");
    expect(brainRole).toMatchObject({ id: "companion.brain", category: "chat", name: "随身主脑", icon: "📱", color: "#a855f7", skipQa: true });
    const errandRole = chassis.getRoles().find((r) => r.id === "worker.errand");
    expect(errandRole?.runtime.model).toEqual({ provider: "external-agy", model: "gemini-4-hydrogen-high" });

    // 1. Offline phone returns phone_offline cleanly
    const offRes = (await kernel.handleTool(
      "wb_mobile",
      { op: "delegate_errand", goal: "查周末民宿价格", app: "小红书" },
      { role: "chat", roleId: "companion.brain" },
    )) as { ok: boolean; failureKind?: string };
    expect(offRes).toMatchObject({ ok: false, failureKind: "phone_offline" });

    // 2. Pair phone -> delegate_errand spawns Hydrogen first, falls back to deepseek-flash on 429, auto-closes app, deletes ephemeral sessions, pushes progress
    const routes = chassis.getRoutes?.() ?? [];
    const pairRoute = routes.find((r) => r.suffix === "/remote/mobile/pair")!;
    const pairRec = { statusCode: 200, headers: {} as Record<string, string>, body: "", setHeader(k: string, v: string) { this.headers[k] = v; }, end(b?: string) { this.body = b || ""; } };
    await pairRoute.handler({
      req: { method: "POST", headers: { host: "127.0.0.1", authorization: `Bearer ${token}` }, socket: { remoteAddress: "127.0.0.1" }, body: { phoneHost: `127.0.0.1:${phonePort}` } },
      res: pairRec,
      url: new URL("http://127.0.0.1/api/workbench-v2/remote/mobile/pair"),
    });
    expect(pairRec.statusCode).toBe(200);

    const okRes = (await kernel.handleTool(
      "wb_mobile",
      { op: "delegate_errand", goal: "查周末民宿价格", app: "小红书" },
      { role: "chat", roleId: "companion.brain" },
    )) as { ok: boolean; summary?: string; modelUsed?: string };
    expect(okRes).toMatchObject({ ok: true, modelUsed: "deepseek-flash" });
    expect(okRes.summary).toContain("¥128");
    expect(spawned[0].model).toEqual({ provider: "external-agy", model: "gemini-4-hydrogen-high" });
    expect(spawned[1].model).toEqual({ provider: "deepseek-account", model: "deepseek-flash" });
    expect(deleted).toEqual(["errand-1", "errand-2"]);
    expect(progressEvents.some((e) => e.op === "bg_open" && e.backgroundAppActive === true && e.appName === "小红书")).toBe(true);
    expect(progressEvents.some((e) => e.op === "bg_close" && e.backgroundAppActive === false)).toBe(true);
    await waitFor(() => progressPosts.length >= 2, 2000);
    expect(progressPosts.some((p) => p.appName === "小红书" && p.backgroundAppActive === true)).toBe(true);
  });
});
