import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentRuntimeDriver,
  AgentSessionHandle,
  RoleProvider,
  TimelineEvent,
  TimelineEventInput,
  TimelineReaderWriter,
  WorkbenchChassis,
  WorkbenchToolDef,
} from "../../core/contracts.ts";
import {
  BUILTIN_DRIVER_ID,
  SessionOrchestrator,
  createSessionOrchestrator,
  getSessionOrchestrator,
  sessionOrchestratorPart,
  type SessionOrchestratorOptions,
} from "./index.ts";

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "session-orchestrator-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRole(id: string, overrides: Partial<RoleProvider> = {}): RoleProvider {
  return {
    id,
    category: "worker",
    name: id,
    icon: "🧩",
    color: "#123456",
    promptInjection: `Prompt for ${id}`,
    tools: {},
    runtime: { isolation: "none" },
    rules: [`rule-${id}`],
    qaHint: `QA hint for ${id}`,
    ...overrides,
  };
}

function baseRoles(): RoleProvider[] {
  return [
    makeRole("coordinator", { category: "coordinator", name: "Coordinator" }),
    makeRole("worker.dev", { name: "Dev Worker" }),
    makeRole("qa.blackbox", { category: "qa", name: "Blackbox QA" }),
  ];
}

function memoryTimeline(): { timeline: TimelineReaderWriter; events: TimelineEvent[] } {
  let seq = 0;
  const events: TimelineEvent[] = [];
  const timeline: TimelineReaderWriter = {
    append(input: TimelineEventInput) {
      const event: TimelineEvent = {
        ...input,
        id: `event-${++seq}`,
        seq,
        recordedAt: new Date().toISOString(),
        validFrom: input.validFrom ?? new Date().toISOString(),
      };
      events.push(event);
      return event;
    },
    readAll: () => [...events],
    readSince: (afterSeq: number) => events.filter((event) => event.seq > afterSeq),
  };
  return { timeline, events };
}

class FakeDriver implements AgentRuntimeDriver {
  readonly id: string;
  readonly name: string;
  available = true;
  spawnError: Error | undefined;
  hang = false;
  readonly spawnCalls: Array<Parameters<AgentRuntimeDriver["spawn"]>[0]> = [];
  readonly sent: Array<{ sessionId: string; content: string; mode?: string }> = [];
  readonly stopped: string[] = [];
  private counter = 0;

  constructor(id: string, private readonly prefix = "sess") {
    this.id = id;
    this.name = `Fake ${id}`;
  }

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async spawn(opts: Parameters<AgentRuntimeDriver["spawn"]>[0]): Promise<AgentSessionHandle> {
    this.spawnCalls.push(opts);
    if (this.spawnError) throw this.spawnError;
    if (this.hang) return new Promise<AgentSessionHandle>(() => {});
    this.counter += 1;
    return { sessionId: `${this.prefix}-${this.counter}`, driverId: this.id, roleId: opts.roleId };
  }

  async send(sessionId: string, content: string, mode: "queue" | "steer" = "queue") {
    this.sent.push({ sessionId, content, mode });
    return { accepted: true };
  }

  async stop(sessionId: string): Promise<void> {
    this.stopped.push(sessionId);
  }
}

interface Harness {
  engine: SessionOrchestrator;
  runtimes: AgentRuntimeDriver[];
  emitted: Array<{ event: string; payload: unknown }>;
  timeline: TimelineReaderWriter;
  events: TimelineEvent[];
  register: (driver: AgentRuntimeDriver) => void;
}

function harness(
  workspaceDir: string,
  roles: RoleProvider[],
  config: Record<string, unknown> = {},
): Harness {
  const runtimes: AgentRuntimeDriver[] = [];
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const { timeline, events } = memoryTimeline();
  const register = (driver: AgentRuntimeDriver): void => {
    const index = runtimes.findIndex((entry) => entry.id === driver.id);
    if (index >= 0) runtimes[index] = driver;
    else runtimes.push(driver);
  };
  const options: SessionOrchestratorOptions = {
    workspaceDir,
    config: { watchIntervalMs: 0, spawnTimeoutMs: 200, ...config },
    timeline,
    getRoles: () => roles,
    getRuntimes: () => runtimes,
    registerRuntime: register,
    emit: (event, payload) => emitted.push({ event, payload }),
  };
  const engine = createSessionOrchestrator(options);
  return { engine, runtimes, emitted, timeline, events, register };
}

function createTicket(workspaceDir: string, ticketId: string, withGuide = true): void {
  const dir = join(workspaceDir, "tickets", "in-review", ticketId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `# ${ticketId}\n`, "utf8");
  if (withGuide) writeFileSync(join(dir, "usage-guide.md"), `guide for ${ticketId}\n`, "utf8");
}

function statePath(workspaceDir: string): string {
  return join(workspaceDir, ".workbench", "sessions.json");
}

describe("sessionOrchestratorPart", () => {
  function chassisStub(roles: RoleProvider[], runtimes: AgentRuntimeDriver[] = []) {
    const controller = new AbortController();
    const tools: WorkbenchToolDef[] = [];
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const { timeline } = memoryTimeline();
    const registerRuntime = (driver: AgentRuntimeDriver): void => {
      const index = runtimes.findIndex((entry) => entry.id === driver.id);
      if (index >= 0) runtimes[index] = driver;
      else runtimes.push(driver);
    };
    const chassis: WorkbenchChassis = {
      signal: controller.signal,
      timeline,
      registerPanel: () => {},
      registerRole: (role) => roles.push(role),
      registerRuntime,
      registerIsolation: () => {},
      registerKnowledge: () => {},
      registerTool: (tool) => tools.push(tool),
      emit: (event, payload) => emitted.push({ event, payload }),
      on: () => () => {},
      getPanels: () => [],
      getRoles: () => roles,
      getRuntimes: () => runtimes,
      getIsolations: () => [],
      getKnowledgeSources: () => [],
      getTools: () => tools,
    };
    return { chassis, controller, tools, emitted, runtimes, registerRuntime };
  }

  it("declares the standalone contract without registering a main-agent tool", async () => {
    expect(sessionOrchestratorPart.id).toBe("session-orchestrator");
    expect(sessionOrchestratorPart.requires).toEqual([]);
    expect(sessionOrchestratorPart.standalone).toBe(true);
    expect(sessionOrchestratorPart.provides).toEqual(
      expect.arrayContaining(["bind:session-role", "orchestrator:sessions", "driver:dsh-session"]),
    );

    const roles = baseRoles();
    const stub = chassisStub(roles);
    await sessionOrchestratorPart.mount(stub.chassis, {
      workspaceDir: tempRoot(),
      homeDir: tempRoot(),
      config: { watchIntervalMs: 0 },
    });

    expect(stub.tools).toEqual([]);
    expect(stub.runtimes.map((driver) => driver.id)).toContain(BUILTIN_DRIVER_ID);
    expect(getSessionOrchestrator(stub.chassis)).toBeInstanceOf(SessionOrchestrator);
    const engine = getSessionOrchestrator(stub.chassis)!;
    const result = await engine.ensure({ sessionId: "host-1" });
    const failure = result.failed.find((entry) => entry.roleId === "worker.dev");
    expect(failure?.message).toMatch(/not attached|unavailable/);

    stub.controller.abort();
    expect(getSessionOrchestrator(stub.chassis)).toBeUndefined();
  });

  it("keeps a host-provided driver with the same id instead of replacing it", async () => {
    const roles = baseRoles();
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    const stub = chassisStub(roles, [fake]);
    await sessionOrchestratorPart.mount(stub.chassis, {
      workspaceDir: tempRoot(),
      homeDir: tempRoot(),
      config: { watchIntervalMs: 0 },
    });

    expect(stub.runtimes).toEqual([fake]);
    const engine = getSessionOrchestrator(stub.chassis)!;
    const result = await engine.ensure({ sessionId: "host-1" });
    expect(result.ok).toBe(true);
    expect(fake.spawnCalls.map((call) => call.roleId)).toEqual(["worker.dev"]);
  });
});

describe("host binding and idempotency", () => {
  it("binds the host session and spawns the worker exactly once", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    const result = await ctx.engine.ensure({ sessionId: "host-1" });

    expect(result.ok).toBe(true);
    expect(result.hostAttached).toBe(true);
    expect(result.failed).toEqual([]);
    expect(fake.spawnCalls).toHaveLength(1);
    expect(fake.spawnCalls[0].roleId).toBe("worker.dev");
    expect(fake.spawnCalls[0].model).toBeUndefined();
    expect(ctx.engine.getActiveSession("qa.blackbox")).toBeUndefined();

    const state = JSON.parse(readFileSync(statePath(workspaceDir), "utf8"));
    expect(state.sessions["host-1"]).toMatchObject({ roleId: "coordinator", model: null });
    expect(state.sessions["sess-1"]).toMatchObject({ roleId: "worker.dev", model: null });
    expect(readdirSync(join(workspaceDir, ".workbench"))).toEqual(["sessions.json"]);
    expect(ctx.events.map((event) => event.topic)).toEqual(
      expect.arrayContaining(["session.bound", "session.spawned"]),
    );
    expect(ctx.emitted.map((entry) => entry.event)).toEqual(
      expect.arrayContaining(["session.bound", "session.spawned"]),
    );
  });

  it("is idempotent for the same session and concurrent ensure calls", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    const [first, second] = await Promise.all([
      ctx.engine.ensure({ sessionId: "host-1" }),
      ctx.engine.ensure({ sessionId: "host-1" }),
    ]);
    await ctx.engine.ensure({ sessionId: "host-1" });

    expect(fake.spawnCalls).toHaveLength(1);
    expect(first.spawned.map((record) => record.roleId)).toContain("worker.dev");
    expect(second.spawned).toEqual([]);
    expect(second.reused.some((record) => record.roleId === "worker.dev")).toBe(true);
    const state = JSON.parse(readFileSync(statePath(workspaceDir), "utf8"));
    expect(
      Object.values(state.sessions as Record<string, { roleId: string }>).filter(
        (entry) => entry.roleId === "worker.dev",
      ),
    ).toHaveLength(1);
  });

  it("restores from disk after a restart without spawning again", async () => {
    const workspaceDir = tempRoot();
    const first = harness(workspaceDir, baseRoles());
    const firstDriver = new FakeDriver(BUILTIN_DRIVER_ID);
    first.register(firstDriver);
    await first.engine.ensure({ sessionId: "host-1" });
    first.engine.dispose();

    const restarted = harness(workspaceDir, baseRoles());
    const secondDriver = new FakeDriver(BUILTIN_DRIVER_ID, "other");
    restarted.register(secondDriver);
    const result = await restarted.engine.ensure({ sessionId: "host-1" });

    expect(secondDriver.spawnCalls).toHaveLength(0);
    expect(restarted.engine.getActiveSession("worker.dev")?.sessionId).toBe("sess-1");
    expect(result.reused.some((record) => record.roleId === "coordinator")).toBe(true);
    expect(result.reused.some((record) => record.roleId === "worker.dev")).toBe(true);
  });

  it("degrades to restore-only when the host never injects a session id", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    const result = await ctx.engine.ensure();

    expect(result.degraded).toBe(true);
    expect(result.hostAttached).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.failed).toEqual([]);
    expect(fake.spawnCalls).toHaveLength(0);
    expect(ctx.engine.snapshot().sessions).toEqual({});
  });

  it("recovers from a corrupt state file and overwrites it with valid state", async () => {
    const workspaceDir = tempRoot();
    mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
    writeFileSync(statePath(workspaceDir), "{ definitely not json", "utf8");
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    const result = await ctx.engine.ensure({ sessionId: "host-1" });

    expect(result.ok).toBe(true);
    expect(fake.spawnCalls).toHaveLength(1);
    const state = JSON.parse(readFileSync(statePath(workspaceDir), "utf8"));
    expect(state.sessions["host-1"].roleId).toBe("coordinator");
  });
});

describe("model inheritance", () => {
  it("inherits the host model when the role does not override it", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    const hostModel = { provider: "host-provider", model: "host-model", reasoningEffort: "high" };

    await ctx.engine.ensure({ sessionId: "host-1", model: hostModel });

    expect(fake.spawnCalls[0].model).toEqual(hostModel);
    const state = JSON.parse(readFileSync(statePath(workspaceDir), "utf8"));
    expect(state.sessions["sess-1"].model).toEqual(hostModel);
    expect(ctx.engine.snapshot().sessions["host-1"].model).toEqual(hostModel);
  });

  it("lets an explicit role model win over the host model", async () => {
    const workspaceDir = tempRoot();
    const roles = baseRoles();
    roles[1] = makeRole("worker.dev", {
      runtime: { isolation: "none", model: { provider: "role-provider", model: "role-model" } },
    });
    const ctx = harness(workspaceDir, roles);
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    await ctx.engine.ensure({ sessionId: "host-1", model: { model: "host-model" } });

    expect(fake.spawnCalls[0].model).toEqual({ provider: "role-provider", model: "role-model" });
    const state = JSON.parse(readFileSync(statePath(workspaceDir), "utf8"));
    expect(state.sessions["sess-1"].model).toEqual({ provider: "role-provider", model: "role-model" });
  });

  it("keeps a parent role's model and driver through the extends chain", async () => {
    const workspaceDir = tempRoot();
    const base = makeRole("worker.base", {
      runtime: {
        isolation: "none",
        model: { provider: "parent-provider", model: "parent-model" },
        driver: "fake.acp",
      },
    });
    const child = makeRole("worker.special", { extends: "worker.base", name: "Special Worker" });
    const roles = [makeRole("coordinator", { category: "coordinator" }), child, makeRole("qa.blackbox", { category: "qa" })];
    const ctx = harness(workspaceDir, [base, ...roles], { workerRoleId: "worker.special" });
    const external = new FakeDriver("fake.acp");
    ctx.register(external);

    await ctx.engine.ensure({ sessionId: "host-1", model: { model: "host-model" } });

    expect(external.spawnCalls).toHaveLength(1);
    expect(external.spawnCalls[0].roleId).toBe("worker.special");
    expect(external.spawnCalls[0].model).toEqual({ provider: "parent-provider", model: "parent-model" });
  });

  it("never fabricates a model when neither host nor role provides one", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    await ctx.engine.ensure({ sessionId: "host-1" });

    expect(fake.spawnCalls[0].model).toBeUndefined();
    const state = JSON.parse(readFileSync(statePath(workspaceDir), "utf8"));
    expect(state.sessions["sess-1"].model).toBeNull();
    expect(state.sessions["host-1"].model).toBeNull();
  });
});

describe("runtime driver extension and failure isolation", () => {
  it("selects an externally registered driver purely by role.runtime.driver", async () => {
    const workspaceDir = tempRoot();
    const roles = baseRoles();
    roles[1] = makeRole("worker.dev", { runtime: { isolation: "none", driver: "fake.acp" } });
    const ctx = harness(workspaceDir, roles);
    const external = new FakeDriver("fake.acp", "acp");
    ctx.register(external);
    const fallback = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fallback);

    const result = await ctx.engine.ensure({ sessionId: "host-1" });

    expect(result.ok).toBe(true);
    expect(external.spawnCalls.map((call) => call.roleId)).toEqual(["worker.dev"]);
    expect(fallback.spawnCalls).toHaveLength(0);
  });

  it("reports isAvailable=false as a readable failure without throwing", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    fake.available = false;
    ctx.register(fake);

    const result = await ctx.engine.ensure({ sessionId: "host-1" });

    expect(result.ok).toBe(false);
    const failure = result.failed.find((entry) => entry.roleId === "worker.dev");
    expect(failure?.phase).toBe("available");
    expect(failure?.message).toContain(BUILTIN_DRIVER_ID);
    expect(failure?.message).toContain("worker.dev");
    expect(fake.spawnCalls).toHaveLength(0);
    expect(ctx.events.some((event) => event.topic === "session.failed")).toBe(true);
    expect(ctx.engine.getActiveSession("worker.dev")).toBeUndefined();
  });

  it("converts a throwing spawn into a session.failed event and continues", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    fake.spawnError = new Error("agent process refused to start");
    ctx.register(fake);

    const result = await ctx.engine.ensure({ sessionId: "host-1" });

    expect(result.ok).toBe(false);
    expect(result.failed[0].phase).toBe("spawn");
    expect(result.failed[0].message).toContain("agent process refused to start");
    expect(result.bound.some((record) => record.roleId === "coordinator")).toBe(true);
    const failureEvent = ctx.events.find((event) => event.topic === "session.failed");
    expect(failureEvent?.data).toMatchObject({ event: "session.failed", roleId: "worker.dev", phase: "spawn" });
  });

  it("times out a hanging spawn instead of blocking the workbench", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles(), { spawnTimeoutMs: 40 });
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    fake.hang = true;
    ctx.register(fake);
    const started = Date.now();

    const result = await ctx.engine.ensure({ sessionId: "host-1" });

    expect(Date.now() - started).toBeLessThan(1_500);
    expect(result.ok).toBe(false);
    expect(result.failed[0].phase).toBe("spawn");
    expect(result.failed[0].message).toMatch(/timed out after 40ms/);
  });

  it("reports a missing driver without breaking the other roles", async () => {
    const workspaceDir = tempRoot();
    const roles = baseRoles();
    roles[1] = makeRole("worker.dev", { runtime: { isolation: "none", driver: "missing.driver" } });
    const ctx = harness(workspaceDir, roles);

    const result = await ctx.engine.ensure({ sessionId: "host-1" });

    expect(result.ok).toBe(false);
    expect(result.failed[0]).toMatchObject({ roleId: "worker.dev", phase: "driver", driverId: "missing.driver" });
    expect(result.reused.some((record) => record.roleId === "coordinator")).toBe(false);
    expect(result.bound.some((record) => record.roleId === "coordinator")).toBe(true);
  });
});

describe("lazy black-box QA", () => {
  it("spawns zero QA sessions before the first ticket enters in-review", async () => {
    const ctx = harness(tempRoot(), baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    await ctx.engine.ensure({ sessionId: "host-1" });
    await ctx.engine.sync();

    expect(fake.spawnCalls.filter((call) => call.roleId === "qa.blackbox")).toHaveLength(0);
    expect(ctx.engine.getActiveSession("qa.blackbox")).toBeUndefined();
  });

  it("lazily spawns one QA session on the first review ticket and reuses it", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createTicket(workspaceDir, "T-0001");
    const first = await ctx.engine.sync();
    const qaCalls = fake.spawnCalls.filter((call) => call.roleId === "qa.blackbox");
    expect(first.spawned.map((record) => record.roleId)).toEqual(["qa.blackbox"]);
    expect(qaCalls).toHaveLength(1);
    expect(qaCalls[0].systemPrompt).toContain("T-0001");
    expect(qaCalls[0].systemPrompt).toContain("usage-guide.md");
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].content).toContain("T-0001");
    const qaSession = ctx.engine.getActiveSession("qa.blackbox")?.sessionId;
    expect(qaSession).toBe("sess-2");

    createTicket(workspaceDir, "T-0002");
    const second = await ctx.engine.sync();
    expect(second.spawned).toEqual([]);
    expect(fake.spawnCalls.filter((call) => call.roleId === "qa.blackbox")).toHaveLength(1);
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1].sessionId).toBe(qaSession);
    expect(fake.sent[1].content).toContain("T-0002");

    const sentBefore = fake.sent.length;
    await ctx.engine.sync();
    expect(fake.sent).toHaveLength(sentBefore);
  });

  it("re-notifies the reused QA session when a ticket is amended or reworked", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });
    createTicket(workspaceDir, "T-0001");
    await ctx.engine.sync();
    expect(fake.sent).toHaveLength(1);
    const qaSessionId = ctx.engine.getActiveSession("qa.blackbox")?.sessionId;

    const ticketFile = join(workspaceDir, "tickets", "in-review", "T-0001", "ticket.md");
    writeFileSync(ticketFile, "# T-0001\n\n[user amendment] tested again\n", "utf8");
    utimesSync(ticketFile, new Date(), new Date(Date.now() + 5_000));
    const result = await ctx.engine.sync();

    expect(result.notified).toEqual(["T-0001"]);
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1].sessionId).toBe(qaSessionId);
    expect(fake.sent[1].content).toContain("T-0001");
  });

  it("spawns QA in the same ensure when a ticket is already in review", async () => {
    const workspaceDir = tempRoot();
    createTicket(workspaceDir, "T-0001");
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    const result = await ctx.engine.ensure({ sessionId: "host-1" });

    expect(result.spawned.map((record) => record.roleId)).toEqual(
      expect.arrayContaining(["worker.dev", "qa.blackbox"]),
    );
    expect(fake.spawnCalls.map((call) => call.roleId)).toEqual(["worker.dev", "qa.blackbox"]);
    expect(fake.spawnCalls[1].systemPrompt).toContain("T-0001");
  });

  it("watches the ticket board and lazily spawns QA without an explicit ensure", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });
    createTicket(workspaceDir, "T-0001");

    ctx.engine.startWatching(10);
    try {
      await new Promise<void>((resolve, reject) => {
        const poll = setInterval(() => {
          if (fake.spawnCalls.some((call) => call.roleId === "qa.blackbox")) {
            clearInterval(poll);
            resolve();
          }
        }, 10);
        setTimeout(() => {
          clearInterval(poll);
          reject(new Error("watcher did not lazily spawn QA"));
        }, 2_000).unref();
      });
      expect(ctx.engine.getActiveSession("qa.blackbox")).toBeDefined();
    } finally {
      ctx.engine.dispose();
    }
  });

  it("records QA failure, keeps the ticket flow running, and retries later", async () => {
    const workspaceDir = tempRoot();
    const roles = baseRoles();
    roles[2] = makeRole("qa.blackbox", { category: "qa", runtime: { isolation: "none", driver: "qa.driver" } });
    const ctx = harness(workspaceDir, roles);
    const worker = new FakeDriver(BUILTIN_DRIVER_ID);
    const qa = new FakeDriver("qa.driver", "qa");
    qa.available = false;
    ctx.register(worker);
    ctx.register(qa);
    createTicket(workspaceDir, "T-0001");

    const result = await ctx.engine.ensure({ sessionId: "host-1" });
    const qaFailure = result.failed.find((entry) => entry.roleId === "qa.blackbox");
    expect(result.ok).toBe(false);
    expect(qaFailure?.phase).toBe("available");
    expect(qa.spawnCalls).toHaveLength(0);
    expect(worker.spawnCalls.map((call) => call.roleId)).toEqual(["worker.dev"]);
    expect(ctx.events.filter((event) => event.topic === "session.failed")).toHaveLength(1);

    qa.available = true;
    const retry = await ctx.engine.sync();
    expect(retry.spawned.map((record) => record.roleId)).toEqual(["qa.blackbox"]);
    expect(qa.spawnCalls).toHaveLength(1);
    expect(ctx.engine.getActiveSession("qa.blackbox")).toBeDefined();
  });
});

describe("state isolation", () => {
  it("never writes to project files other than .workbench/sessions.json", async () => {
    const workspaceDir = tempRoot();
    const cordis = join(workspaceDir, "cordis.patch.yml");
    const blueprint = join(workspaceDir, "blueprint.json");
    writeFileSync(cordis, "user-preset: untouched\n", "utf8");
    writeFileSync(blueprint, "{\"nodes\":[]}\n", "utf8");
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);

    await ctx.engine.ensure({ sessionId: "host-1" });
    createTicket(workspaceDir, "T-0001");
    await ctx.engine.sync();

    expect(readFileSync(cordis, "utf8")).toBe("user-preset: untouched\n");
    expect(readFileSync(blueprint, "utf8")).toBe("{\"nodes\":[]}\n");
    expect(readdirSync(join(workspaceDir, ".workbench"))).toEqual(["sessions.json"]);
    const state = JSON.parse(readFileSync(statePath(workspaceDir), "utf8"));
    expect(Object.keys(state.sessions).sort()).toEqual(["host-1", "sess-1", "sess-2"]);
  });
});

describe("audit regressions (R1-R4 & steer delivery)", () => {
  it("uses steer mode by default and retries QA notification after send failure (R2)", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    let failOnce = true;
    const origSend = fake.send.bind(fake);
    fake.send = async (sessionId, content, mode) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient transport glitch");
      }
      return origSend(sessionId, content, mode);
    };
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });
    createTicket(workspaceDir, "T-0001");

    const first = await ctx.engine.sync();
    expect(first.failed.some((f) => f.phase === "notify")).toBe(true);
    expect(first.notified).toEqual([]);

    const second = await ctx.engine.sync();
    expect(second.failed).toEqual([]);
    expect(second.notified).toEqual(["T-0001"]);
    expect(fake.sent[0]?.mode).toBe("steer");
  });

  it("backfills coordinator model snapshot on hot ensure({ model }) (R3)", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });
    expect(ctx.engine.snapshot().sessions["host-1"]?.model).toBeNull();

    await ctx.engine.ensure({ sessionId: "host-1", model: { provider: "deepseek", model: "deepseek-flash" } });
    expect(ctx.engine.snapshot().sessions["host-1"]?.model).toEqual({ provider: "deepseek", model: "deepseek-flash" });
  });

  it("returns readable failure instead of raw TypeError for incomplete custom roles (R4)", async () => {
    const workspaceDir = tempRoot();
    const badRoles = [
      ...baseRoles().filter((r) => r.id !== "worker.dev"),
      { id: "worker.dev", category: "worker", name: "Broken" } as unknown as RoleProvider,
    ];
    const ctx = harness(workspaceDir, badRoles);
    ctx.register(new FakeDriver(BUILTIN_DRIVER_ID));
    const res = await ctx.engine.ensure({ sessionId: "host-1" });
    expect(res.ok).toBe(false);
    expect(res.failed.some((f) => f.phase === "role" && f.message.includes('missing "tools"'))).toBe(true);
  });
});
