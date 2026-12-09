import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntimeDriver,
  AgentSessionHandle,
  RoleProvider,
  TimelineEvent,
} from "../../core/contracts.ts";
import { ALL_PARTS, bootKernel } from "../../core/entry.ts";
import { BUILTIN_DRIVER_ID, getSessionOrchestrator } from "./index.ts";

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "wb-dialogue-"));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

class DialogueFakeDriver implements AgentRuntimeDriver {
  readonly id = BUILTIN_DRIVER_ID;
  readonly name = "Dialogue Fake Driver";
  readonly spawnCalls: Array<Parameters<AgentRuntimeDriver["spawn"]>[0]> = [];
  readonly sent: Array<{ sessionId: string; content: string; mode?: string }> = [];
  replyBySession = new Map<string, string>();
  private counter = 0;

  isAvailable() { return true; }

  async spawn(opts: Parameters<AgentRuntimeDriver["spawn"]>[0]): Promise<AgentSessionHandle> {
    this.spawnCalls.push(opts);
    this.counter += 1;
    return { sessionId: `sess-${this.counter}`, driverId: this.id, roleId: opts.roleId };
  }

  async send(sessionId: string, content: string, mode: "queue" | "steer" = "queue") {
    this.sent.push({ sessionId, content, mode });
    const reply = this.replyBySession.get(sessionId);
    return reply ? { accepted: true, reply } : { accepted: true };
  }

  async stop() {}
}

function makeRoles(): RoleProvider[] {
  return [
    {
      id: "coordinator", category: "coordinator", name: "主控", icon: "🧭", color: "#3b66f5",
      promptInjection: "Coordinator", tools: {}, runtime: { isolation: "none" }, rules: ["r1"], qaHint: "q",
    },
    {
      id: "worker.dev", category: "worker", name: "开发", icon: "💻", color: "#7c3aed",
      promptInjection: "Dev", tools: {}, runtime: { isolation: "none" }, rules: ["r1"], qaHint: "q",
    },
    {
      id: "qa.blackbox", category: "qa", name: "黑盒QA", icon: "🔍", color: "#d97706",
      promptInjection: "QA", tools: {}, runtime: { isolation: "none" }, rules: ["r1"], qaHint: "q",
    },
  ];
}

async function bootDialogueKernel(dir: string, driver: AgentRuntimeDriver) {
  const kernel = await bootKernel({
    workspaceDir: dir,
    homeDir: tempRoot(),
    sessionId: "host-1",
    runtimes: [driver],
    parts: ALL_PARTS.filter((p) =>
      p.id === "temporal-pulse" || p.id === "blueprint-board" || p.id === "session-orchestrator",
    ),
  });
  for (const r of makeRoles()) kernel.getChassis().registerRole(r);
  cleanups.push(() => kernel.dispose());
  return kernel;
}

async function invokeDialogueRoute(
  kernel: Awaited<ReturnType<typeof bootDialogueKernel>>,
  method: "GET" | "POST",
  rawUrl: string,
  body?: Record<string, unknown>,
) {
  const route = kernel.getRoutes().find((r) => r.suffix === "/dialogue");
  expect(route).toBeDefined();
  const chunks: string[] = [];
  const res = {
    statusCode: 0,
    setHeader: () => {},
    end: (b?: Buffer | string) => { if (b) chunks.push(String(b)); },
  };
  await route!.handler({
    req: { method, url: rawUrl, ...(body !== undefined ? { body } : {}) },
    res,
    url: new URL(`http://127.0.0.1${rawUrl}`),
  });
  return { status: res.statusCode, json: JSON.parse(chunks.join("")) as Record<string, unknown> };
}

function writeTicket(dir: string, col: "backlog" | "in-progress" | "in-review", ticketId: string, roleId = "worker.dev") {
  const tDir = join(dir, ".workbench", "tickets", col, ticketId);
  mkdirSync(tDir, { recursive: true });
  writeFileSync(join(tDir, "ticket.md"), `# Ticket ${ticketId}\nImplement ${ticketId}.\n`, "utf8");
  writeFileSync(
    join(tDir, "meta.json"),
    JSON.stringify({ ticketId, nodeId: "", title: ticketId, roleId, assigneeRole: roleId, actor: "coordinator", createdAt: new Date().toISOString(), ticketPath: `.workbench/tickets/${col}/${ticketId}/ticket.md` }),
    "utf8",
  );
}

describe("bidirectional dialogue router", () => {
  it("1) auto-wakes idle Coordinator and lazy-spawns/reuses QA on agent wb_sync", async () => {
    const dir = tempRoot();
    const driver = new DialogueFakeDriver();
    const kernel = await bootDialogueKernel(dir, driver);
    const orch = getSessionOrchestrator(kernel.getChassis())!;

    await kernel.handleTool(
      "wb_sync",
      { to: "@coordinator", topic: "blocker", message: "Need API spec" },
      { actor: "worker-1", sessionId: "slot-1", role: "worker", roleId: "worker.dev" },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(driver.sent.some((m) => m.sessionId === "host-1" && m.mode === "queue" && m.content.includes("Need API spec"))).toBe(true);

    // Agent -> @qa lazy-spawns qa.blackbox and reuses it on the second message
    await orch.handleAgentSync({
      actor: "worker-1", fromSessionId: "slot-1", fromRole: "worker.dev",
      to: "@qa", topic: "ready", message: "Please smoke test login",
    });
    await orch.handleAgentSync({
      actor: "coordinator", fromSessionId: "host-1", fromRole: "coordinator",
      to: "@qa.blackbox", topic: "focus", message: "Check error banner too",
    });
    const qaSpawns = driver.spawnCalls.filter((c) => c.roleId === "qa.blackbox");
    expect(qaSpawns).toHaveLength(1);
    const qaMsgs = driver.sent.filter((m) => m.sessionId === "sess-1");
    expect(qaMsgs).toHaveLength(2);
    expect(qaMsgs[0].content).toContain("Please smoke test login");
    expect(qaMsgs[1].content).toContain("Check error banner too");
  });

  it("2) routes Worker A -> @T-0002 (auto-spawning if missing), captures reply once, and respects busy !urgent", async () => {
    const dir = tempRoot();
    const driver = new DialogueFakeDriver();
    driver.replyBySession.set("sess-1", "Got it, port 4010 exposed.");
    writeTicket(dir, "in-progress", "T-0002", "worker.dev");
    const kernel = await bootDialogueKernel(dir, driver);
    const orch = getSessionOrchestrator(kernel.getChassis())!;

    // Worker A -> @T-0002 (not yet spawned -> auto-spawns using ticket assigneeRole + injects ticket context)
    await orch.handleAgentSync({
      actor: "worker-A", fromSessionId: "slot-A", fromRole: "worker.dev",
      to: "@T-0002", topic: "port", ticketId: "T-0002", message: "Which port do you expose?",
    });

    expect(driver.spawnCalls).toHaveLength(1);
    expect(driver.spawnCalls[0].systemPrompt).toContain("Implement T-0002.");
    const sentToT2 = driver.sent.filter((m) => m.sessionId === "sess-1");
    expect(sentToT2).toHaveLength(1);
    expect(sentToT2[0].content).toContain("Which port do you expose?");

    // Reply captured into timeline.jsonl with autoCaptured: true, without re-waking slot-A
    const replies = kernel.getChassis().timeline.readAll().filter((e) => e.topic === "dialogue.reply");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      kind: "sync",
      actor: "worker.dev",
      to: "worker-A",
      summary: "Got it, port 4010 exposed.",
      data: { ticketId: "T-0002", sessionId: "sess-1", isReply: true, autoCaptured: true },
    });
    expect(driver.sent.filter((m) => m.sessionId === "slot-A")).toHaveLength(0);

    // Busy worker with !urgent defers to <sync-pulse>; urgent: true steers immediately
    writeTicket(dir, "backlog", "T-0003", "worker.dev");
    await orch.sync(); // spawns T-0003 as busy sess-2
    const beforeBusy = driver.sent.filter((m) => m.sessionId === "sess-2").length;
    await orch.handleAgentSync({
      actor: "worker-A", fromSessionId: "slot-A", fromRole: "worker.dev",
      to: "@T-0003", topic: "fyi", ticketId: "T-0003", message: "Non-urgent note", urgent: false,
    });
    expect(driver.sent.filter((m) => m.sessionId === "sess-2").length).toBe(beforeBusy);

    await orch.handleAgentSync({
      actor: "worker-A", fromSessionId: "slot-A", fromRole: "worker.dev",
      to: "@T-0003", topic: "hotfix", ticketId: "T-0003", message: "Urgent schema change!", urgent: true,
    });
    const t3Msgs = driver.sent.filter((m) => m.sessionId === "sess-2");
    expect(t3Msgs.length).toBe(beforeBusy + 1);
    expect(t3Msgs.at(-1)?.mode).toBe("steer");
  });

  it("3) enforces 4-hop anti-ping-pong circuit breaker and resets when human speaks", async () => {
    const dir = tempRoot();
    const driver = new DialogueFakeDriver();
    writeTicket(dir, "in-progress", "T-0010", "worker.dev");
    const kernel = await bootDialogueKernel(dir, driver);
    const orch = getSessionOrchestrator(kernel.getChassis())!;

    // Spawn worker for T-0010 first
    await orch.handleAgentSync({
      actor: "coordinator", fromSessionId: "host-1", fromRole: "coordinator",
      to: "@T-0010", topic: "pingpong", ticketId: "T-0010", message: "hop 1",
    });
    await orch.handleAgentSync({
      actor: "worker.dev", fromSessionId: "sess-1", fromRole: "worker.dev",
      to: "@coordinator", topic: "pingpong", ticketId: "T-0010", message: "hop 2",
    });
    await orch.handleAgentSync({
      actor: "coordinator", fromSessionId: "host-1", fromRole: "coordinator",
      to: "@T-0010", topic: "pingpong", ticketId: "T-0010", message: "hop 3",
    });
    await orch.handleAgentSync({
      actor: "worker.dev", fromSessionId: "sess-1", fromRole: "worker.dev",
      to: "@coordinator", topic: "pingpong", ticketId: "T-0010", message: "hop 4",
    });

    const sendsBefore5th = driver.sent.length;
    expect(sendsBefore5th).toBe(4);

    // 5th consecutive agent->agent wake must be blocked + circuit breaker notice written
    const ok5 = await orch.handleAgentSync({
      actor: "coordinator", fromSessionId: "host-1", fromRole: "coordinator",
      to: "@T-0010", topic: "pingpong", ticketId: "T-0010", message: "hop 5 blocked",
    });
    expect(ok5).toBe(false);
    expect(driver.sent.length).toBe(sendsBefore5th);
    const cbEvents = kernel.getChassis().timeline.readAll().filter((e) => e.topic === "dialogue.circuit_breaker");
    expect(cbEvents).toHaveLength(1);
    expect(cbEvents[0].summary).toContain("4 轮");

    // Human message resets counter and delivers unconditionally
    const okHuman = await orch.handleAgentSync({
      actor: "human", to: "@T-0010", topic: "dialogue.chat", ticketId: "T-0010", message: "Human says proceed",
    });
    expect(okHuman).toBe(true);
    expect(driver.sent.length).toBe(sendsBefore5th + 1);

    // Agent->agent works again after human reset
    const okAfter = await orch.handleAgentSync({
      actor: "coordinator", fromSessionId: "host-1", fromRole: "coordinator",
      to: "@T-0010", topic: "pingpong", ticketId: "T-0010", message: "fresh hop 1",
    });
    expect(okAfter).toBe(true);
    expect(driver.sent.length).toBe(sendsBefore5th + 2);
  });

  it("4) wb_sync(needDecision) opens question, resolve_question pushes back to ticket worker + coordinator, and ticket.intervene wakes idle/unspawned worker", async () => {
    const dir = tempRoot();
    const driver = new DialogueFakeDriver();
    writeTicket(dir, "in-progress", "T-0020", "worker.dev");
    const kernel = await bootDialogueKernel(dir, driver);

    // Bind T-0020 worker via ticket.intervene on unspawned ticket -> auto-spawns & delivers
    const acks: Array<Promise<{ delivered: boolean; sessionId?: string }>> = [];
    kernel.getChassis().emit("ticket.intervene", {
      ticketId: "T-0020", text: "Support UTF-8 filenames", ticketPath: ".workbench/tickets/in-progress/T-0020/ticket.md",
      ack: (p: Promise<{ delivered: boolean; sessionId?: string }>) => acks.push(p),
    });
    expect(await acks[0]).toEqual({ delivered: true, sessionId: "sess-1" });
    expect(driver.sent.at(-1)?.content).toContain("Support UTF-8 filenames");

    // Worker raises a decision question via wb_sync(needDecision: true)
    await kernel.handleTool(
      "wb_sync",
      {
        to: "@coordinator", topic: "encoding", message: "Use NFC or NFD normalization?",
        ticketId: "T-0020", needDecision: true, options: ["NFC", "NFD"],
      },
      { actor: "worker.dev", sessionId: "sess-1", role: "worker", roleId: "worker.dev" },
    );
    const questions = JSON.parse(readFileSync(join(dir, ".workbench", "questions.json"), "utf8")) as Array<{ questionId: string }>;
    expect(questions).toHaveLength(1);

    // Resolve question -> pushes to Coordinator (host-1) AND Worker bound to T-0020 (sess-1)
    const beforeCount = driver.sent.length;
    await kernel.handleTool(
      "wb_ticket",
      { action: "resolve_question", questionId: questions[0].questionId, answer: "Always normalize to NFC" },
      { actor: "human" },
    );
    await new Promise((r) => setTimeout(r, 20));
    const afterMsgs = driver.sent.slice(beforeCount);
    expect(afterMsgs.some((m) => m.sessionId === "host-1" && m.content.includes("Always normalize to NFC"))).toBe(true);
    expect(afterMsgs.some((m) => m.sessionId === "sess-1" && m.content.includes("Always normalize to NFC"))).toBe(true);
  });

  it("5) POST /api/workbench-v2/dialogue wakes target role/ticket, records reply, and GET /dialogue returns filtered items", async () => {
    const dir = tempRoot();
    const driver = new DialogueFakeDriver();
    driver.replyBySession.set("sess-1", "QA verified login flow.");
    const kernel = await bootDialogueKernel(dir, driver);

    const bad = await invokeDialogueRoute(kernel, "POST", "/api/workbench-v2/dialogue", { target: "@qa", message: "   " });
    expect(bad.status).toBe(400);

    const postRes = await invokeDialogueRoute(kernel, "POST", "/api/workbench-v2/dialogue", {
      target: "qa",
      message: "Check dark mode contrast",
      ticketId: "T-0099",
      urgent: true,
    });
    expect(postRes.status).toBe(200);
    expect(postRes.json).toMatchObject({ ok: true, target: "@qa", ticketId: "T-0099", queued: true });

    await new Promise((r) => setTimeout(r, 25));
    expect(driver.sent.some((m) => m.sessionId === "sess-1" && m.content.includes("Check dark mode contrast"))).toBe(true);

    const getRes = await invokeDialogueRoute(kernel, "GET", "/api/workbench-v2/dialogue?ticketId=T-0099&limit=20");
    expect(getRes.status).toBe(200);
    const items = getRes.json.items as TimelineEvent[];
    expect(items.some((e) => e.topic === "dialogue.chat" && e.summary === "Check dark mode contrast")).toBe(true);
    expect(items.some((e) => e.topic === "dialogue.reply" && e.summary === "QA verified login flow.")).toBe(true);
  });

  it("6) triggers deterministic worker.unsubmitted_idle via DialogueRouter when host turn state settles to idle", async () => {
    const dir = tempRoot();
    const driver = new DialogueFakeDriver();
    writeTicket(dir, "in-progress", "T-0030", "worker.dev");
    let turnState: "running" | "idle" | "unknown" = "running";
    const kernel = await bootKernel({
      workspaceDir: dir,
      homeDir: tempRoot(),
      sessionId: "host-1",
      runtimes: [driver],
      getHostSessionTurnState: () => turnState,
      parts: ALL_PARTS.filter((p) =>
        p.id === "temporal-pulse" || p.id === "blueprint-board" || p.id === "session-orchestrator",
      ),
    });
    for (const r of makeRoles()) kernel.getChassis().registerRole(r);
    cleanups.push(() => kernel.dispose());

    const orch = getSessionOrchestrator(kernel.getChassis())!;
    // While host turnState === "running", no worker.stalled wake is emitted
    await orch.handleAgentSync({
      actor: "coordinator", fromSessionId: "host-1", fromRole: "coordinator",
      to: "@T-0030", topic: "check", ticketId: "T-0030", message: "status?",
    });
    expect(driver.sent.some((m) => m.sessionId === "host-1")).toBe(false);

    // When host turnState === "idle", worker.unsubmitted_idle + coordinator wake fire once
    turnState = "idle";
    await orch.handleAgentSync({
      actor: "coordinator", fromSessionId: "host-1", fromRole: "coordinator",
      to: "@T-0030", topic: "check", ticketId: "T-0030", message: "still there?",
    });
    expect(driver.sent.some((m) => m.sessionId === "host-1" && m.content.includes("T-0030"))).toBe(true);
    expect(kernel.getChassis().timeline.readAll().some((e) => e.topic === "worker.unsubmitted_idle")).toBe(true);
  });

  it("7) never re-sends as queue when steer times out (prevents duplicate double-turns)", async () => {
    const dir = tempRoot();
    const sentModes: string[] = [];
    const slowSteerDriver: AgentRuntimeDriver = {
      id: BUILTIN_DRIVER_ID,
      name: "Slow Steer Driver",
      isAvailable: () => true,
      spawn: async (opts) => ({ sessionId: "sess-slow-1", driverId: BUILTIN_DRIVER_ID, roleId: opts.roleId }),
      send: async (_sid, _content, mode = "queue") => {
        sentModes.push(mode);
        await new Promise((r) => setTimeout(r, 120));
        return { accepted: true };
      },
      stop: async () => {},
    };
    writeTicket(dir, "in-progress", "T-0040", "worker.dev");
    const kernel = await bootKernel({
      workspaceDir: dir,
      homeDir: tempRoot(),
      sessionId: "host-1",
      config: { spawnTimeoutMs: 40, turnTimeoutMs: 40 },
      runtimes: [slowSteerDriver],
      parts: ALL_PARTS.filter((p) => p.id === "temporal-pulse" || p.id === "blueprint-board" || p.id === "session-orchestrator"),
    });
    for (const r of makeRoles()) kernel.getChassis().registerRole(r);
    cleanups.push(() => kernel.dispose());

    const orch = getSessionOrchestrator(kernel.getChassis())!;
    // Bind T-0040 first, mark busy, then deliver urgent steer that times out at 40ms
    const res = await orch.handleTicketIntervene({ ticketId: "T-0040", text: "first" });
    expect(res.delivered).toBe(false);
    // Simulate busy session for steer path
    const urgentOk = await orch.handleAgentSync({
      actor: "human", to: "@T-0040", topic: "dialogue.chat", ticketId: "T-0040", message: "urgent steer", urgent: true,
    });
    expect(urgentOk).toBe(false);
    // Must never fall back to a duplicate "queue" send after a timeout
    expect(sentModes.every((m) => m === "queue" || m === "steer")).toBe(true);
    expect(sentModes).toHaveLength(2);
  });
});
