import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
  WorkerPrepHook,
} from "../../core/contracts.ts";
import {
  BUILTIN_DRIVER_ID,
  SessionOrchestrator,
  SessionStateStore,
  checkWorkerUnsubmittedIdle,
  createSessionOrchestrator,
  getSessionOrchestrator,
  sessionOrchestratorPart,
  wakeCoordinatorOnSessionFailure,
  type SessionOrchestratorOptions,
} from "./index.ts";
import { createJumpCoordinatorHandler, inferClientTitle } from "./jump-coordinator.ts";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["config", "user.name", "wb-test"], { cwd: dir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@workbench.local"], { cwd: dir, stdio: "ignore", windowsHide: true });
  writeFileSync(join(dir, "README.md"), "# repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore", windowsHide: true });
}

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

  async isAvailable(): Promise<boolean> { return this.available; }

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

  async stop(sessionId: string): Promise<void> { this.stopped.push(sessionId); }
}

function harness(
  workspaceDir: string,
  roles: RoleProvider[],
  config: Record<string, unknown> = {},
  workerPrepHooks: WorkerPrepHook[] = [],
  extraOptions: Partial<SessionOrchestratorOptions> = {},
) {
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
    config: { spawnTimeoutMs: 200, ...config },
    timeline,
    getRoles: () => roles,
    getRuntimes: () => runtimes,
    registerRuntime: register,
    getWorkerPrepHooks: () => workerPrepHooks,
    emit: (event, payload) => emitted.push({ event, payload }),
    ...extraOptions,
  };
  const engine = createSessionOrchestrator(options);
  return { engine, runtimes, emitted, timeline, events, register };
}

function createBacklogTicket(workspaceDir: string, ticketId: string, extraMeta: Record<string, unknown> = {}): void {
  const dir = join(workspaceDir, ".workbench", "tickets", "backlog", ticketId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `# ${ticketId}\n`, "utf8");
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({
      ticketId,
      nodeId: "n1",
      title: `Title ${ticketId}`,
      roleId: "worker.dev",
      actor: "coordinator",
      createdAt: new Date().toISOString(),
      ticketPath: `.workbench/tickets/backlog/${ticketId}/ticket.md`,
      ...extraMeta,
    }),
    "utf8",
  );
}

function createReviewTicket(workspaceDir: string, ticketId: string, withGuide = true): void {
  const dir = join(workspaceDir, ".workbench", "tickets", "in-review", ticketId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `# ${ticketId}\n`, "utf8");
  if (withGuide) writeFileSync(join(dir, "usage-guide.md"), `guide for ${ticketId}\n`, "utf8");
}

function statePath(workspaceDir: string): string {
  return join(workspaceDir, ".workbench", "sessions.json");
}

function createChassisStub(roles: RoleProvider[], runtimes: AgentRuntimeDriver[] = [], prepHooks: WorkerPrepHook[] = []) {
  const controller = new AbortController();
  const tools: WorkbenchToolDef[] = [];
  const routes = new Map<string, (ctx: { req: unknown; res: unknown; url: URL }) => Promise<void> | void>();
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const listeners = new Map<string, Set<(p: unknown) => void>>();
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
    registerRoute: (suffix, handler) => { routes.set(suffix, handler); },
    getWorkerPrepHooks: () => prepHooks,
    emit: (event, payload) => {
      emitted.push({ event, payload });
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    on: (event, fn) => {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(fn);
      return () => set?.delete(fn);
    },
    getPanels: () => [],
    getRoles: () => roles,
    getRuntimes: () => runtimes,
    getIsolations: () => [],
    getKnowledgeSources: () => [],
    getTools: () => tools,
  };
  return { chassis, controller, tools, routes, emitted, runtimes };
}

describe("sessionOrchestratorPart", () => {
  it("declares the standalone contract and mounts event-driven handlers without pre-spawning workers", async () => {
    expect(sessionOrchestratorPart.id).toBe("session-orchestrator");
    expect(sessionOrchestratorPart.requires).toEqual([]);
    expect(sessionOrchestratorPart.standalone).toBe(true);

    const roles = baseRoles();
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    const stub = createChassisStub(roles, [fake]);
    await sessionOrchestratorPart.mount(stub.chassis, {
      workspaceDir: tempRoot(),
      homeDir: tempRoot(),
      config: {},
    });

    expect(stub.tools.map((t) => t.name)).toEqual(["wb_orchestrator"]);
    expect(stub.routes.has("/sessions/recycle")).toBe(true);
    const engine = getSessionOrchestrator(stub.chassis)!;
    expect(engine).toBeInstanceOf(SessionOrchestrator);
    const result = await engine.ensure({ sessionId: "host-1" });
    expect(result.ok).toBe(true);
    expect(result.hostAttached).toBe(true);
    expect(fake.spawnCalls).toHaveLength(0);

    stub.controller.abort();
    expect(getSessionOrchestrator(stub.chassis)).toBeUndefined();
  });
});

describe("host binding, persistence, and lock safety", () => {
  it("binds coordinator with disk-truth recovery summary and restores hostAttached across hot reloads", async () => {
    const workspaceDir = tempRoot();
    mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
    writeFileSync(join(workspaceDir, ".workbench", "blueprint.json"), JSON.stringify({ nodes: [{ id: "n1", title: "N1" }] }));
    createReviewTicket(workspaceDir, "T-0001");

    const first = harness(workspaceDir, baseRoles());
    const d1 = new FakeDriver(BUILTIN_DRIVER_ID);
    first.register(d1);
    first.timeline.append({ kind: "draft", topic: "ux", actor: "coordinator", summary: "Open draft" });

    const res1 = await first.engine.ensure({ sessionId: "host-1", model: { provider: "p", model: "m" } });
    expect(res1.ok).toBe(true);
    expect(res1.hostAttached).toBe(true);
    expect(res1.recoverySummary).toContain("已定稿蓝图节点 1 个");
    expect(res1.recoverySummary).toContain("未关闭草稿 1 条");
    expect(res1.recoverySummary).toContain("待验=1");
    expect(d1.spawnCalls.map((c) => c.roleId)).toEqual(["qa.blackbox"]); // no global worker pre-spawned

    const disk = JSON.parse(readFileSync(statePath(workspaceDir), "utf8"));
    expect(disk.hostAttached).toBe(true);
    expect(disk.hostSessionId).toBe("host-1");
    first.engine.dispose();

    // Hot reload without passing sessionId again: hostAttached is restored from disk!
    const restarted = harness(workspaceDir, baseRoles());
    const d2 = new FakeDriver(BUILTIN_DRIVER_ID, "other");
    restarted.register(d2);
    expect(restarted.engine.snapshot().hostAttached).toBe(true);
    const res2 = await restarted.engine.ensure();
    expect(res2.ok).toBe(true);
    expect(res2.hostAttached).toBe(true);
    expect(d2.spawnCalls).toHaveLength(0);
  });

  it("returns ok:false and degraded:true when host never bound a session id", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    ctx.register(new FakeDriver(BUILTIN_DRIVER_ID));
    const result = await ctx.engine.ensure();
    expect(result.degraded).toBe(true);
    expect(result.hostAttached).toBe(false);
    expect(result.ok).toBe(false);
  });

  it("throws a clear error on lock timeout instead of breaking the lock", async () => {
    const workspaceDir = tempRoot();
    const store = new SessionStateStore(workspaceDir);
    mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
    writeFileSync(`${store.path}.lock`, "99999 locked\n", "utf8");
    await expect(store.withLock(async () => "never", 60)).rejects.toThrow(/锁超时/);
  });

  it("recovers from corrupt sessions.json cleanly", async () => {
    const workspaceDir = tempRoot();
    mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
    writeFileSync(statePath(workspaceDir), "{ corrupt", "utf8");
    const ctx = harness(workspaceDir, baseRoles());
    ctx.register(new FakeDriver(BUILTIN_DRIVER_ID));
    const res = await ctx.engine.ensure({ sessionId: "host-1" });
    expect(res.ok).toBe(true);
    expect(JSON.parse(readFileSync(statePath(workspaceDir), "utf8")).hostSessionId).toBe("host-1");
  });
});

describe("slot-pinned parallel workers, maxConcurrentWorkers, and reuseFrom", () => {
  it("dispatches parallel workers up to maxConcurrentWorkers, queues excess in backlog, and drains on merge", async () => {
    const workspaceDir = tempRoot();
    const roles = [
      makeRole("coordinator", { category: "coordinator" }),
      makeRole("worker.dev", { runtime: { isolation: "git-worktree" } }),
      makeRole("qa.blackbox", { category: "qa" }),
    ];
    const prepCalls: Array<{ ticketId: string; slotDir?: string }> = [];
    const prepHook: WorkerPrepHook = async ({ ticketId, slotDir }) => {
      prepCalls.push({ ticketId, slotDir });
      mkdirSync(slotDir!, { recursive: true });
      return { workDir: slotDir!, driverId: "git-worktree", branch: `worktree/${ticketId}` };
    };
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    const stub = createChassisStub(roles, [fake], [prepHook]);
    await sessionOrchestratorPart.mount(stub.chassis, {
      workspaceDir,
      homeDir: tempRoot(),
      config: { maxConcurrentWorkers: 2, spawnTimeoutMs: 200 },
    });
    const engine = getSessionOrchestrator(stub.chassis)!;
    await engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    createBacklogTicket(workspaceDir, "T-0002");
    createBacklogTicket(workspaceDir, "T-0003");
    const firstSync = await engine.sync();

    expect(firstSync.spawned).toHaveLength(2);
    expect(fake.spawnCalls.map((c) => c.cwd)).toEqual([
      join(workspaceDir, ".worktrees", "slot-1"),
      join(workspaceDir, ".worktrees", "slot-2"),
    ]);
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0001"))).toBe(true);
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0002"))).toBe(true);
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "backlog", "T-0003"))).toBe(true);

    const meta1 = JSON.parse(readFileSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0001", "meta.json"), "utf8"));
    expect(meta1).toMatchObject({
      slotId: "slot-1",
      branch: "worktree/T-0001",
      isolationDriver: "git-worktree",
      workerSessionId: "sess-1",
    });

    // Free slot-1 via worktree.merged -> T-0003 auto-dispatches into slot-3!
    mkdirSync(join(workspaceDir, ".workbench", "tickets", "done"), { recursive: true });
    renameSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0001"), join(workspaceDir, ".workbench", "tickets", "done", "T-0001"));
    const mergedRes = await engine.handleWorktreeMerged({ ticketId: "T-0001" });
    expect(mergedRes.spawned).toHaveLength(1);
    expect(mergedRes.spawned[0].slotId).toBe("slot-3");
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0003"))).toBe(true);
    expect(engine.snapshot().sessions["sess-1"]).toMatchObject({
      status: "idle",
      completedTickets: ["T-0001"],
    });
  });

  it("reuses idle worker slotDir on reuseFrom and queues on pendingQueue when target worker is busy", async () => {
    const workspaceDir = tempRoot();
    const roles = [
      makeRole("coordinator", { category: "coordinator" }),
      makeRole("worker.dev", { runtime: { isolation: "git-worktree" } }),
      makeRole("qa.blackbox", { category: "qa" }),
    ];
    const prepCalls: Array<{ ticketId: string; slotDir?: string }> = [];
    const prepHook: WorkerPrepHook = async ({ ticketId, slotDir }) => {
      prepCalls.push({ ticketId, slotDir });
      mkdirSync(slotDir!, { recursive: true });
      return { workDir: slotDir!, driverId: "git-worktree", branch: `worktree/${ticketId}` };
    };
    const ctx = harness(workspaceDir, roles, { maxConcurrentWorkers: 2 }, [prepHook]);
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    await ctx.engine.sync();
    expect(fake.spawnCalls).toHaveLength(1);
    const slot1Dir = join(workspaceDir, ".worktrees", "slot-1");

    // While sess-1 is busy on T-0001, T-0002 with reuseFrom: "T-0001" queues into sess-1.pendingQueue
    createBacklogTicket(workspaceDir, "T-0002", { reuseFrom: "T-0001" });
    const queuedSync = await ctx.engine.sync();
    expect(queuedSync.queued).toContain("T-0002");
    expect(fake.spawnCalls).toHaveLength(1);
    expect(ctx.engine.snapshot().sessions["sess-1"].pendingQueue).toEqual(["T-0002"]);

    // T-0001 finishes -> sess-1 remounts T-0002 onto the exact same slot-1 without spawning a new session!
    await ctx.engine.handleWorktreeMerged({ ticketId: "T-0001" });
    expect(fake.spawnCalls).toHaveLength(1);
    expect(prepCalls.at(-1)).toEqual({ ticketId: "T-0002", slotDir: slot1Dir });
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0002"))).toBe(true);
    expect(ctx.engine.snapshot().sessions["sess-1"]).toMatchObject({
      status: "busy",
      activeTicketId: "T-0002",
      completedTickets: ["T-0001"],
      pendingQueue: [],
    });

    // Finish T-0002, then dispatch T-0003 with reuseFrom: "last" while idle
    await ctx.engine.handleWorktreeMerged({ ticketId: "T-0002" });
    createBacklogTicket(workspaceDir, "T-0003", { reuseFrom: "last" });
    await ctx.engine.sync();
    expect(fake.spawnCalls).toHaveLength(1);
    expect(prepCalls.at(-1)).toEqual({ ticketId: "T-0003", slotDir: slot1Dir });
  });

  it("never falls back silently when git-worktree preparation fails", async () => {
    const workspaceDir = tempRoot();
    const roles = [
      makeRole("coordinator", { category: "coordinator" }),
      makeRole("worker.dev", { runtime: { isolation: "git-worktree" } }),
      makeRole("qa.blackbox", { category: "qa" }),
    ];
    const failingHook: WorkerPrepHook = async () => {
      throw new Error("工作区不是有效的 Git 仓库，拒绝降级");
    };
    const ctx = harness(workspaceDir, roles, {}, [failingHook]);
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    const res = await ctx.engine.sync();
    expect(res.failed.some((f) => f.phase === "isolation" && f.message.includes("拒绝降级"))).toBe(true);
    expect(fake.spawnCalls).toHaveLength(0);
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "backlog", "T-0001"))).toBe(true);
  });
});

describe("lazy QA, rework, and ticket-targeted intervention", () => {
  it("lazily spawns QA on in-review ticket with clean Chinese prompt (no %TEMP%) and re-notifies on change", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createReviewTicket(workspaceDir, "T-0001");
    const first = await ctx.engine.sync();
    expect(first.spawned.map((r) => r.roleId)).toEqual(["qa.blackbox"]);
    expect(fake.spawnCalls[0].systemPrompt).toContain("T-0001");
    expect(fake.spawnCalls[0].systemPrompt).toContain("usage-guide.md");
    expect(fake.spawnCalls[0].systemPrompt).not.toContain("%TEMP%");
    expect(fake.sent[0].content).toContain(".workbench/blueprint.json");

    const ticketFile = join(workspaceDir, ".workbench", "tickets", "in-review", "T-0001", "ticket.md");
    writeFileSync(ticketFile, "# T-0001\nupdated\n", "utf8");
    utimesSync(ticketFile, new Date(), new Date(Date.now() + 5_000));
    const second = await ctx.engine.sync();
    expect(second.notified).toEqual(["T-0001"]);
    expect(fake.sent[0].mode).toBe("queue");
  });

  it("queues QA re-dispatches and skips tickets whose review.md is at least as new as usage-guide.md", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createReviewTicket(workspaceDir, "T-0008");
    const ticketDir = join(workspaceDir, ".workbench", "tickets", "in-review", "T-0008");
    writeFileSync(join(ticketDir, "review.md"), "verdict: pass\n", "utf8");
    const older = new Date("2026-01-01T00:00:00Z");
    const newer = new Date("2026-01-02T00:00:00Z");
    utimesSync(join(ticketDir, "usage-guide.md"), older, older);
    utimesSync(join(ticketDir, "review.md"), newer, newer);

    // review.md is newer than usage-guide.md -> already carries the latest verdict, skip.
    const skipped = await ctx.engine.sync();
    expect(skipped.spawned).toHaveLength(0);
    expect(fake.spawnCalls).toHaveLength(0);

    // Rework re-submits (usage-guide.md rewritten) -> guide becomes newer, must review again.
    const latest = new Date("2026-01-03T00:00:00Z");
    writeFileSync(join(ticketDir, "usage-guide.md"), "guide v2\n", "utf8");
    utimesSync(join(ticketDir, "usage-guide.md"), latest, latest);
    const again = await ctx.engine.sync();
    expect(again.spawned.map((record) => record.roleId)).toEqual(["qa.blackbox"]);
    expect(fake.sent.at(-1)?.mode).toBe("queue");

    // A second arrival while QA is reviewing must be queued, never a steer that interrupts it.
    createReviewTicket(workspaceDir, "T-0009");
    const follow = await ctx.engine.sync();
    expect(follow.notified).toEqual(["T-0009"]);
    expect(fake.sent.at(-1)?.mode).toBe("queue");
  });

  it("routes ticket.intervene only to the active worker for that ticket and returns honest ack", async () => {
    const workspaceDir = tempRoot();
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    const stub = createChassisStub(baseRoles(), [fake]);
    await sessionOrchestratorPart.mount(stub.chassis, {
      workspaceDir,
      homeDir: tempRoot(),
      config: { maxConcurrentWorkers: 2, spawnTimeoutMs: 200 },
    });
    const engine = getSessionOrchestrator(stub.chassis)!;
    await engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    await engine.sync();

    const receipts: Array<Promise<unknown>> = [];
    stub.chassis.emit("ticket.intervene", {
      ticketId: "T-0001",
      text: "请补充边界测试",
      ticketPath: ".workbench/tickets/in-progress/T-0001/ticket.md",
      ack: (p: Promise<unknown>) => receipts.push(p),
    });
    expect(await receipts[0]).toEqual({ delivered: true, sessionId: "sess-1" });

    // Intervention on a ticket with NO active worker returns delivered: false truthfully
    const missingReceipts: Array<Promise<unknown>> = [];
    stub.chassis.emit("ticket.intervene", {
      ticketId: "T-9999",
      text: "未派单测试",
      ack: (p: Promise<unknown>) => missingReceipts.push(p),
    });
    expect(await missingReceipts[0]).toEqual({ delivered: false, reason: "no-active-worker" });
  });

  it("wakes worker on ticket.reworked and remounts slotDir if missing", async () => {
    const workspaceDir = tempRoot();
    const roles = [
      makeRole("coordinator", { category: "coordinator" }),
      makeRole("worker.dev", { runtime: { isolation: "git-worktree" } }),
      makeRole("qa.blackbox", { category: "qa" }),
    ];
    let prepCount = 0;
    const prepHook: WorkerPrepHook = async ({ ticketId, slotDir }) => {
      prepCount += 1;
      mkdirSync(slotDir!, { recursive: true });
      return { workDir: slotDir!, driverId: "git-worktree", branch: `worktree/${ticketId}` };
    };
    const ctx = harness(workspaceDir, roles, {}, [prepHook]);
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    await ctx.engine.sync();
    const slot1Dir = join(workspaceDir, ".worktrees", "slot-1");
    rmSync(slot1Dir, { recursive: true, force: true }); // simulate missing slotDir before rework

    const reworkRes = await ctx.engine.handleRework({ ticketId: "T-0001", reason: "缺少空值保护" });
    expect(reworkRes.notified).toEqual(["T-0001"]);
    expect(prepCount).toBe(2);
    expect(existsSync(slot1Dir)).toBe(true);
    expect(fake.sent.at(-1)?.content).toContain("缺少空值保护");
    expect(fake.sent.at(-1)?.sessionId).toBe("sess-1");
  });

  it("reports driver/role failures cleanly without breaking coordinator binding", async () => {
    const workspaceDir = tempRoot();
    const badRoles = [
      ...baseRoles().filter((r) => r.id !== "worker.dev"),
      { id: "worker.dev", category: "worker", name: "Broken" } as unknown as RoleProvider,
    ];
    const ctx = harness(workspaceDir, badRoles);
    ctx.register(new FakeDriver(BUILTIN_DRIVER_ID));
    await ctx.engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    const sync = await ctx.engine.sync();
    expect(sync.failed.some((f) => f.phase === "role" && f.message.includes('missing "tools"'))).toBe(true);
  });

  it("cleans up worktree on spawn failure and omits contradictory wb_ticket(start) from worker prompt", async () => {
    const workspaceDir = tempRoot();
    const roles = [
      makeRole("coordinator", { category: "coordinator" }),
      makeRole("worker.dev", { runtime: { isolation: "git-worktree" } }),
      makeRole("qa.blackbox", { category: "qa" }),
    ];
    let cleaned = 0;
    const prepHook: WorkerPrepHook = async ({ ticketId, slotDir }) => {
      mkdirSync(slotDir!, { recursive: true });
      return {
        workDir: slotDir!,
        driverId: "git-worktree",
        branch: `worktree/${ticketId}`,
        cleanup: async () => { cleaned += 1; rmSync(slotDir!, { recursive: true, force: true }); },
      };
    };
    const ctx = harness(workspaceDir, roles, {}, [prepHook]);
    const failingDriver = new FakeDriver(BUILTIN_DRIVER_ID);
    failingDriver.spawnError = new Error("spawn failed");
    ctx.register(failingDriver);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    const res = await ctx.engine.sync();
    expect(res.failed.some((f) => f.phase === "spawn")).toBe(true);
    expect(cleaned).toBe(1);
    expect(existsSync(join(workspaceDir, ".worktrees", "slot-1"))).toBe(false);

    // On valid spawn, worker message never asks worker to call coordinator-only wb_ticket(action='start')
    failingDriver.spawnError = undefined;
    await ctx.engine.sync();
    const hostWake = failingDriver.sent.find((m) => m.sessionId === "host-1");
    expect(hostWake?.content).toContain("会话失败");
    const workerMsg = failingDriver.sent.find((m) => m.sessionId !== "host-1");
    expect(workerMsg?.content).not.toContain("wb_ticket(action='start')");
    expect(workerMsg?.content).toContain("wb_submit");
  });
});

describe("Stage B autonomous progression, QA dreaming context & coordinator auto-wake", () => {
  it("skips held tickets and waits on dependsOn until dependency moves into done/", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles(), { maxConcurrentWorkers: 2 });
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001", { held: true });
    createBacklogTicket(workspaceDir, "T-0002", { held: true, dependsOn: ["T-0001"] });

    const r1 = await ctx.engine.sync();
    expect(r1.held).toEqual(["T-0001", "T-0002"]);
    expect(fake.spawnCalls).toHaveLength(0);

    // Simulate UI/coordinator release: delete held flag on both
    createBacklogTicket(workspaceDir, "T-0001");
    createBacklogTicket(workspaceDir, "T-0002", { dependsOn: ["T-0001"] });
    const r2 = await ctx.engine.sync();
    expect(r2.notified).toEqual(["T-0001"]);
    expect(r2.waiting).toEqual(["T-0002"]);
    expect(fake.spawnCalls).toHaveLength(1);

    // Complete T-0001 into done/ and trigger handleQaReviewed(pass) -> T-0002 unlocks!
    mkdirSync(join(workspaceDir, ".workbench", "tickets", "done", "T-0001"), { recursive: true });
    rmSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0001"), { recursive: true, force: true });
    const r3 = await ctx.engine.handleQaReviewed({
      id: "ev-qa-1",
      ticketId: "T-0001",
      verdict: "pass",
      moved: true,
      report: "Feature T-0001 verified end-to-end.",
      blueprintCheck: "All blueprint faces aligned.",
    });
    expect(r3.notified).toContain("T-0002");
    expect(fake.spawnCalls).toHaveLength(2);
  });

  it("auto-wakes coordinator via mode='queue' with compact 3-part report on qa.reviewed & conflict, deduplicated, and steers on question.resolved", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    await ctx.engine.handleQaReviewed({
      id: "ev-1",
      ticketId: "T-0009",
      verdict: "fail",
      moved: false,
      report: "Login form returns 500 when password has quotes.",
      blueprintCheck: "Missing error boundary.",
    });
    const hostMsgs = fake.sent.filter((m) => m.sessionId === "host-1");
    expect(hostMsgs).toHaveLength(1);
    expect(hostMsgs[0].mode).toBe("queue");
    expect(hostMsgs[0].content).toContain("1. 验收结论");
    expect(hostMsgs[0].content).toContain("2. 体验与问题摘要");
    expect(hostMsgs[0].content).toContain("3. 蓝图核查与看板进展");
    expect(hostMsgs[0].content.length).toBeLessThanOrEqual(900);

    // Dedupe same event
    await ctx.engine.handleQaReviewed({ id: "ev-1", ticketId: "T-0009", verdict: "fail", moved: false, report: "dup" });
    expect(fake.sent.filter((m) => m.sessionId === "host-1")).toHaveLength(1);

    await ctx.engine.handleWorktreeConflict({ ticketId: "T-0009", detail: "CONFLICT in src/auth.ts" });
    expect(fake.sent.filter((m) => m.sessionId === "host-1")).toHaveLength(2);
    expect(fake.sent.at(-1)?.content).toContain("合并冲突阻断");

    await ctx.engine.handleQuestionResolved({ questionId: "Q-1", question: "Which port?", answer: "Use 8080", ticketId: "T-0009" });
    expect(fake.sent.at(-1)?.mode).toBe("steer");
    expect(fake.sent.at(-1)?.content).toContain("Use 8080");
  });

  it("emits an attention coordinator.wake carrying the failed ticket and summary on session.failed", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    await ctx.engine.ensure({ sessionId: "host-1" });

    // No runtime registered -> dispatch fails at the driver phase and must not stay silent.
    createBacklogTicket(workspaceDir, "T-0007");
    const res = await ctx.engine.sync();
    expect(res.failed.some((failure) => failure.ticketId === "T-0007")).toBe(true);

    const failedWakes = () =>
      ctx.emitted
        .filter((entry) => entry.event === "coordinator.wake")
        .map((entry) => entry.payload as Record<string, unknown>)
        .filter((payload) => payload.kind === "session.failed");
    const wakes = failedWakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ urgency: "attention", ticketId: "T-0007", roleId: "worker.dev" });
    expect(String(wakes[0].summary)).toContain("T-0007");

    // An identical repeated failure is deduplicated instead of spamming the coordinator.
    await ctx.engine.sync();
    expect(failedWakes()).toHaveLength(1);
  });

  it("assembles QA dreamContext (ticket appends + timeline + host human msgs) and injects frozen bootMemory on new spawn", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles(), {}, [], {
      getBootMemory: async () => "LESSON: Always test edge quotes in inputs.",
      readHumanMessages: async () => [{ at: "2026-12-02T10:00:00Z", text: "不要降级成静态页面" }],
    });
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createReviewTicket(workspaceDir, "T-0001");
    writeFileSync(
      join(workspaceDir, ".workbench", "tickets", "in-review", "T-0001", "ticket.md"),
      "# T-0001\n[紧急纠偏 | 2026-12-02T10:05:00.000Z] 必须支持中文输入\n",
      "utf8",
    );
    await ctx.engine.sync();

    const qaSpawn = fake.spawnCalls.find((s) => s.roleId === "qa.blackbox");
    expect(qaSpawn?.systemPrompt).toContain("Always test edge quotes in inputs.");
    const qaMsg = fake.sent.find((m) => m.content.includes("T-0001"))?.content ?? "";
    expect(qaMsg).toContain("QA 做梦素材包");
    expect(qaMsg).toContain("必须支持中文输入");
    expect(qaMsg).toContain("不要降级成静态页面");
  });

  it("supports external butler mode (no driver.send) and emits tiered coordinator.wake urgency (info vs milestone vs attention)", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "external:antigravity" });

    // T-0001 done while T-0002 still held in backlog -> urgency: "info", NO driver.send!
    createBacklogTicket(workspaceDir, "T-0002", { held: true });
    mkdirSync(join(workspaceDir, ".workbench", "tickets", "done", "T-0001"), { recursive: true });
    await ctx.engine.handleQaReviewed({ id: "ev-b1", ticketId: "T-0001", verdict: "pass", moved: true, report: "T1 ok" });
    const wakes1 = ctx.emitted.filter((e) => e.event === "coordinator.wake").map((e) => e.payload as { urgency: string; allDone?: boolean });
    expect(wakes1).toHaveLength(1);
    expect(wakes1[0].urgency).toBe("info");
    expect(wakes1[0].allDone).toBe(false);
    expect(fake.sent.filter((m) => m.sessionId === "external:antigravity")).toHaveLength(0);

    // T-0002 fails -> urgency: "attention"
    mkdirSync(join(workspaceDir, ".workbench", "tickets", "in-review", "T-0002"), { recursive: true });
    rmSync(join(workspaceDir, ".workbench", "tickets", "backlog", "T-0002"), { recursive: true, force: true });
    await ctx.engine.handleQaReviewed({ id: "ev-b2", ticketId: "T-0002", verdict: "fail", moved: false, report: "Broken edge" });
    const wakes2 = ctx.emitted.filter((e) => e.event === "coordinator.wake").map((e) => e.payload as { urgency: string; allDone?: boolean });
    expect(wakes2.at(-1)?.urgency).toBe("attention");

    // T-0002 passes & moves to done with 0 remaining tickets -> urgency: "milestone", allDone: true
    mkdirSync(join(workspaceDir, ".workbench", "tickets", "done", "T-0002"), { recursive: true });
    rmSync(join(workspaceDir, ".workbench", "tickets", "in-review", "T-0002"), { recursive: true, force: true });
    await ctx.engine.handleQaReviewed({ id: "ev-b3", ticketId: "T-0002", verdict: "pass", moved: true, report: "All good" });
    const wakes3 = ctx.emitted.filter((e) => e.event === "coordinator.wake").map((e) => e.payload as { urgency: string; allDone?: boolean });
    expect(wakes3.at(-1)?.urgency).toBe("milestone");
    expect(wakes3.at(-1)?.allDone).toBe(true);
    expect(fake.sent.filter((m) => m.sessionId === "external:antigravity")).toHaveLength(0);
  });

  it("wakes coordinator on human agent.sync to @coordinator and ignores non-human/self syncs", async () => {
    const workspaceDir = tempRoot();
    const ctx = harness(workspaceDir, baseRoles());
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    // Non-human actors or non-coordinator targets must be ignored
    await ctx.engine.handleAgentSync({ id: "s1", seq: 1, actor: "coordinator", to: "@coordinator", topic: "t", summary: "ignore self" });
    await ctx.engine.handleAgentSync({ id: "s2", seq: 2, actor: "worker.dev", to: "@coordinator", topic: "t", summary: "ignore worker" });
    await ctx.engine.handleAgentSync({ id: "s3", seq: 3, actor: "user", to: "@qa", topic: "t", summary: "ignore qa target" });
    expect(ctx.emitted.filter((e) => e.event === "coordinator.wake")).toHaveLength(0);

    // Human feedback addressed to @coordinator wakes host session via queue + emits coordinator.wake(human.feedback)
    const woke = await ctx.engine.handleAgentSync({
      id: "s4",
      seq: 4,
      actor: "user",
      to: "@coordinator",
      topic: "preview-feedback",
      summary: "请把沙盘里的按钮间距再放宽一点",
    });
    expect(woke).toBe(true);
    const wakes = ctx.emitted.filter((e) => e.event === "coordinator.wake");
    expect(wakes).toHaveLength(1);
    expect(wakes[0].payload).toMatchObject({ kind: "human.feedback", urgency: "attention", topic: "preview-feedback" });
    expect(fake.sent.at(-1)).toMatchObject({ sessionId: "host-1", mode: "queue" });
    expect(fake.sent.at(-1)?.content).toContain("请把沙盘里的按钮间距再放宽一点");
  });
});

describe("jump-coordinator route", () => {
  type FakeRes = { statusCode: number; headers: Record<string, string>; body: string; setHeader?: (k: string, v: string) => void; end?: (b?: string) => void };
  const makeRes = (): FakeRes => ({
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(k: string, v: string) { this.headers[k] = v; },
    end(b?: string) { this.body = b ?? ""; },
  });
  const makeReq = (method: string) => {
    const listeners: Record<string, Array<(chunk?: unknown) => void>> = {};
    const backlog: Record<string, unknown[]> = {};
    const emit = (event: string, chunk?: unknown) => {
      const list = listeners[event] ?? [];
      if (list.length === 0) { (backlog[event] ??= []).push(chunk); return; }
      for (const fn of list) fn(chunk);
    };
    const req = {
      method,
      on(event: string, fn: (chunk?: unknown) => void) {
        (listeners[event] ??= []).push(fn);
        for (const pending of backlog[event] ?? []) fn(pending);
        delete backlog[event];
        return req;
      },
      feed(payload?: unknown) {
        if (payload !== undefined) emit("data", payload);
        emit("end");
      },
    };
    return req;
  };
  const run = async (
    handler: (ctx: { req: unknown; res: unknown }) => Promise<void>,
    method: string,
    body?: unknown,
  ) => {
    const req = makeReq(method);
    const res = makeRes();
    const pending = handler({ req, res });
    req.feed(body === undefined ? undefined : JSON.stringify(body));
    await pending;
    return { status: res.statusCode, json: JSON.parse(res.body) as Record<string, unknown> };
  };

  it("answers unbound / internal honestly and rejects non-POST or unknown actions", async () => {
    const unbound = createJumpCoordinatorHandler({ getHostSessionId: () => undefined });
    expect(await run(unbound, "POST", { action: "jump" })).toEqual({
      status: 200,
      json: { ok: true, mode: "unbound", coordinatorSessionId: null, activated: false },
    });

    const internal = createJumpCoordinatorHandler({ getHostSessionId: () => "sess-host-1" });
    const internalOut = await run(internal, "POST", {});
    expect(internalOut.json).toMatchObject({ ok: true, mode: "internal", coordinatorSessionId: "sess-host-1", activated: true });

    expect((await run(internal, "GET")).status).toBe(405);
    expect((await run(internal, "POST", { action: "explode" })).status).toBe(400);
  });

  it("infers the external client window, honours a registered title, and reports activation honestly", async () => {
    expect(inferClientTitle("external:antigravity")).toBe("Antigravity");
    expect(inferClientTitle("external:codex")).toBe("Codex");
    expect(inferClientTitle("external:some-client")).toBe("some-client");
    expect(inferClientTitle("external:cursor", { clientTitle: "Cursor 主控", updatedAt: "" })).toBe("Cursor 主控");

    const focused: string[] = [];
    const handler = createJumpCoordinatorHandler({
      getHostSessionId: () => "external:claude",
      focusWindow: (title) => { focused.push(title); return true; },
    });
    // register an explicit window title first
    const registered = await run(handler, "POST", { action: "register", clientTitle: "Claude 桌面端", clientPid: 4242 });
    expect(registered.status).toBe(200);
    expect(registered.json).toMatchObject({ ok: true, registered: { clientTitle: "Claude 桌面端", clientPid: 4242 } });

    const jumped = await run(handler, "POST", { action: "jump" });
    expect(jumped.json).toMatchObject({ ok: true, mode: "external", coordinatorSessionId: "external:claude", clientTitle: "Claude 桌面端", activated: true });
    expect(focused).toEqual(["Claude 桌面端"]);
  });

  it("never steals OS focus under VITEST and still answers the jump", async () => {
    const handler = createJumpCoordinatorHandler({
      getHostSessionId: () => "external:antigravity",
      focusWindow: () => false,
    });
    const out = await run(handler, "POST", { action: "jump" });
    expect(out.json).toMatchObject({ ok: true, mode: "external", clientTitle: "Antigravity", activated: false });
  });
});

describe("Step 1 reliability: failure wake, deterministic unsubmitted idle receipt, and slot recycle", () => {
  it("wakeCoordinatorOnSessionFailure delivers to coordinator via driver.send and guards against coordinator self-recursion", async () => {
    const workspaceDir = tempRoot();
    const store = new SessionStateStore(workspaceDir);
    store.setHostSession("host-1");
    store.bind("host-1", "coordinator", undefined);
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const wokenKeys = new Set<string>();
    const wakeCtx = {
      ticketsRoot: join(workspaceDir, ".workbench", "tickets"),
      coordinatorRoleId: "coordinator",
      store,
      getRoles: baseRoles,
      getRuntimes: () => [fake],
      wokenKeys,
      emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
    };

    const workerOk = await wakeCoordinatorOnSessionFailure(
      { roleId: "worker.dev", phase: "spawn", ticketId: "T-0001", message: "boom" },
      wakeCtx,
    );
    expect(workerOk).toBe(true);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ sessionId: "host-1", mode: "queue" });
    expect(fake.sent[0].content).toContain("T-0001");

    // Self-recursion guard: coordinator failure emits coordinator.wake WITHOUT calling driver.send
    const coordOk = await wakeCoordinatorOnSessionFailure(
      { roleId: "coordinator", phase: "bind", sessionId: "host-1", message: "coord fail" },
      wakeCtx,
    );
    expect(coordOk).toBe(true);
    expect(fake.sent).toHaveLength(1);
    expect(emitted.filter((e) => e.event === "coordinator.wake")).toHaveLength(2);
  });

  it("checkWorkerUnsubmittedIdle fires once on silent turn end and skips when open question or host turnOpen === true", async () => {
    const workspaceDir = tempRoot();
    const ticketsRoot = join(workspaceDir, ".workbench", "tickets");
    const { timeline, events } = memoryTimeline();
    const store = new SessionStateStore(workspaceDir);
    store.setHostSession("host-1");
    store.bind("host-1", "coordinator", undefined);
    store.bind("w-1", "worker.dev", undefined, { status: "busy", activeTicketId: "T-0001", slotId: "slot-1" });
    const tDir = join(ticketsRoot, "in-progress", "T-0001");
    mkdirSync(tDir, { recursive: true });
    writeFileSync(join(tDir, "ticket.md"), "# T-0001\n", "utf8");
    writeFileSync(join(tDir, "meta.json"), JSON.stringify({ ticketId: "T-0001" }), "utf8");

    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const wokenKeys = new Set<string>();
    let hostTurn: "running" | "idle" | "unknown" = "running";
    const baseTurnCtx = {
      workspaceDir,
      ticketsRoot,
      coordinatorRoleId: "coordinator",
      store,
      timeline,
      wokenKeys,
      save: () => { store.save(); return undefined; },
      wakeContext: () => ({
        ticketsRoot,
        coordinatorRoleId: "coordinator",
        store,
        getRoles: baseRoles,
        getRuntimes: () => [fake],
        wokenKeys,
        emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
      }),
      emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
      getHostSessionTurnState: () => hostTurn,
      hasActiveTool: () => false,
    };

    // 1. Does NOT fire when host turnOpen === true ("running")
    expect(await checkWorkerUnsubmittedIdle({ sessionId: "w-1", ticketId: "T-0001", turnStamp: "turn-1" }, baseTurnCtx)).toBe(false);
    expect(fake.sent).toHaveLength(0);

    // 2. Does NOT fire when an open question exists for T-0001
    hostTurn = "idle";
    const qEv = timeline.append({ kind: "question", topic: "arch", actor: "worker.dev", summary: "Need?", data: { ticketId: "T-0001", questionId: "Q-1" } });
    expect(await checkWorkerUnsubmittedIdle({ sessionId: "w-1", ticketId: "T-0001", turnStamp: "turn-1" }, baseTurnCtx)).toBe(false);

    // Resolve question -> now fires ONCE
    timeline.append({ kind: "decision", topic: "arch", actor: "human", summary: "Use A", supersedes: qEv.id, data: { questionId: "Q-1" } });
    expect(await checkWorkerUnsubmittedIdle({ sessionId: "w-1", ticketId: "T-0001", turnStamp: "turn-1" }, baseTurnCtx)).toBe(true);
    expect(store.getSession("w-1")?.status).toBe("idle");
    expect(events.some((e) => e.topic === "worker.unsubmitted_idle")).toBe(true);
    expect(emitted.some((e) => e.event === "session.turn" && (e.payload as { turnState: string }).turnState === "idle")).toBe(true);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].content).toContain("T-0001");

    // 3. Deduplicates same (sessionId, ticketId, turnStamp)
    expect(await checkWorkerUnsubmittedIdle({ sessionId: "w-1", ticketId: "T-0001", turnStamp: "turn-1" }, baseTurnCtx)).toBe(false);
    expect(fake.sent).toHaveLength(1);
  });

  it("recycleSession stops old session, preserves uncommitted files in workDir, spawns replacement with git summary, and rejects coordinator", async () => {
    const workspaceDir = tempRoot();
    initGitRepo(workspaceDir);
    const slotWorkDir = join(workspaceDir, ".worktrees", "slot-1");

    const roles = [
      makeRole("coordinator", { category: "coordinator" }),
      makeRole("worker.dev", { runtime: { isolation: "git-worktree" } }),
      makeRole("qa.blackbox", { category: "qa" }),
    ];
    const prepHook: WorkerPrepHook = async ({ ticketId, slotDir }) => {
      mkdirSync(slotDir!, { recursive: true });
      return {
        workDir: slotDir!,
        driverId: "git-worktree",
        branch: `worktree/${ticketId}`,
      };
    };
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    const stub = createChassisStub(roles, [fake], [prepHook]);
    await sessionOrchestratorPart.mount(stub.chassis, {
      workspaceDir,
      homeDir: tempRoot(),
      config: { maxConcurrentWorkers: 2, spawnTimeoutMs: 200 },
    });
    const engine = getSessionOrchestrator(stub.chassis)!;
    await engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    await engine.sync();
    expect(fake.spawnCalls).toHaveLength(1);
    initGitRepo(slotWorkDir);

    // Create uncommitted modified + untracked files in slotWorkDir
    writeFileSync(join(slotWorkDir, "README.md"), "# modified by worker\n", "utf8");
    writeFileSync(join(slotWorkDir, "wip-notes.txt"), "half finished work\n", "utf8");

    // Reject coordinator recycle via HTTP route -> 400
    const recycleRoute = stub.routes.get("/sessions/recycle")!;
    const badRes = { statusCode: 0, body: "", setHeader: () => {}, end: (b?: string) => { badRes.body = b ?? ""; } };
    await recycleRoute({
      req: { method: "POST", body: { roleId: "coordinator", reason: "invalid" } },
      res: badRes,
      url: new URL("http://127.0.0.1/api/workbench-v2/sessions/recycle"),
    });
    expect(badRes.statusCode).toBe(400);

    // Recycle worker via POST /sessions/recycle
    const okRes = { statusCode: 0, body: "", setHeader: () => {}, end: (b?: string) => { okRes.body = b ?? ""; } };
    await recycleRoute({
      req: { method: "POST", body: { ticketId: "T-0001", reason: "context overflow" } },
      res: okRes,
      url: new URL("http://127.0.0.1/api/workbench-v2/sessions/recycle"),
    });
    expect(okRes.statusCode).toBe(200);
    const body = JSON.parse(okRes.body) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      oldSessionId: "sess-1",
      newSessionId: "sess-2",
      roleId: "worker.dev",
      ticketId: "T-0001",
      slotId: "slot-1",
      workDir: slotWorkDir,
    });
    expect(String(body.gitSummary)).toContain("README.md");
    expect(String(body.gitSummary)).toContain("wip-notes.txt");

    // Old session stopped & removed; uncommitted files preserved untouched; ticket meta updated
    expect(fake.stopped).toEqual(["sess-1"]);
    expect(engine.snapshot().sessions["sess-1"]).toBeUndefined();
    expect(engine.snapshot().sessions["sess-2"]).toMatchObject({
      roleId: "worker.dev",
      slotId: "slot-1",
      activeTicketId: "T-0001",
    });
    expect(readFileSync(join(slotWorkDir, "wip-notes.txt"), "utf8")).toBe("half finished work\n");
    expect(readFileSync(join(slotWorkDir, "README.md"), "utf8")).toBe("# modified by worker\n");

    const updatedMeta = JSON.parse(readFileSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0001", "meta.json"), "utf8"));
    expect(updatedMeta.workerSessionId).toBe("sess-2");
    expect(fake.spawnCalls[1].cwd).toBe(slotWorkDir);
    expect(fake.spawnCalls[1].systemPrompt).toContain("wip-notes.txt");
    expect(fake.sent.at(-1)?.content).toContain("context overflow");
    expect(stub.chassis.timeline.readAll().some((e) => e.topic === "session.recycled")).toBe(true);
    expect(stub.emitted.some((e) => e.event === "session.spawned" && (e.payload as { source?: string }).source === "recycle")).toBe(true);

    // Also verify wb_orchestrator(action="recycle") works via tool interface
    const tool = stub.tools.find((t) => t.name === "wb_orchestrator")!;
    const toolRes = (await tool.execute(
      { action: "recycle", sessionId: "sess-2", reason: "second recycle" },
      { workspaceDir, actor: "coordinator", role: "coordinator" },
    )) as Record<string, unknown>;
    expect(toolRes).toMatchObject({ ok: true, oldSessionId: "sess-2", newSessionId: "sess-3", ticketId: "T-0001" });
    expect(fake.stopped).toEqual(["sess-1", "sess-2"]);
  }, 15_000);

  it("defaults maxConcurrentWorkers to 4, drains backlog on remote.updated(paused:false), and decouples turnTimeoutMs from spawnTimeoutMs", async () => {
    const workspaceDir = tempRoot();
    const roles = baseRoles();
    const slowDriver: AgentRuntimeDriver = {
      id: BUILTIN_DRIVER_ID,
      name: "SlowTurnDriver",
      isAvailable: () => true,
      async spawn(opts) { return { sessionId: `s-${Math.random().toString(36).slice(2, 7)}`, driverId: BUILTIN_DRIVER_ID, roleId: opts.roleId }; },
      async send() {
        await new Promise((r) => setTimeout(r, 80));
        return { accepted: true };
      },
      async stop() {},
    };
    const stub = createChassisStub(roles, [slowDriver]);
    // Explicitly omit maxConcurrentWorkers -> must default to 4!
    // spawnTimeoutMs is 40ms, while turnTimeoutMs is 500ms -> driver.send taking 80ms (> spawnTimeoutMs) must NOT time out!
    await sessionOrchestratorPart.mount(stub.chassis, {
      workspaceDir,
      homeDir: tempRoot(),
      config: { spawnTimeoutMs: 40, turnTimeoutMs: 500 },
    });
    const engine = getSessionOrchestrator(stub.chassis)!;
    await engine.ensure({ sessionId: "host-1" });

    // Create .workbench/paused, emit remote.updated({ paused: true }) -> nothing dispatches
    mkdirSync(join(workspaceDir, ".workbench"), { recursive: true });
    writeFileSync(join(workspaceDir, ".workbench", "paused"), "paused\n", "utf8");
    for (const id of ["T-0001", "T-0002", "T-0003", "T-0004", "T-0005"]) createBacklogTicket(workspaceDir, id);
    stub.chassis.emit("remote.updated", { paused: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(engine.listActiveWorkers()).toHaveLength(0);

    // Clear pause and emit remote.updated({ paused: false }) -> sync drains up to default 4 concurrent workers!
    rmSync(join(workspaceDir, ".workbench", "paused"), { force: true });
    stub.chassis.emit("remote.updated", { paused: false });
    await new Promise((r) => setTimeout(r, 550));
    expect(engine.listActiveWorkers()).toHaveLength(4);
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "backlog", "T-0005"))).toBe(true);
    stub.controller.abort();
  });

  it("rejects reuseFrom role/driver mismatch and preserves reused worktree on notify rollback", async () => {
    const workspaceDir = tempRoot();
    const roles = [
      makeRole("coordinator", { category: "coordinator" }),
      makeRole("worker.dev", { runtime: { isolation: "git-worktree" } }),
      makeRole("worker.design", { runtime: { isolation: "git-worktree" } }),
      makeRole("qa.blackbox", { category: "qa" }),
    ];
    let cleaned = 0;
    const prepHook: WorkerPrepHook = async ({ ticketId, slotDir }) => {
      mkdirSync(slotDir!, { recursive: true });
      return {
        workDir: slotDir!,
        driverId: "git-worktree",
        branch: `worktree/${ticketId}`,
        cleanup: async () => { cleaned += 1; rmSync(slotDir!, { recursive: true, force: true }); },
      };
    };
    const fake = new FakeDriver(BUILTIN_DRIVER_ID);
    const ctx = harness(workspaceDir, roles, {}, [prepHook]);
    ctx.register(fake);
    await ctx.engine.ensure({ sessionId: "host-1" });

    createBacklogTicket(workspaceDir, "T-0001");
    await ctx.engine.sync();
    const slot1Dir = join(workspaceDir, ".worktrees", "slot-1");
    writeFileSync(join(slot1Dir, "keep.txt"), "precious", "utf8");

    // Mark T-0001 completed
    mkdirSync(join(workspaceDir, ".workbench", "tickets", "done"), { recursive: true });
    renameSync(join(workspaceDir, ".workbench", "tickets", "in-progress", "T-0001"), join(workspaceDir, ".workbench", "tickets", "done", "T-0001"));
    await ctx.engine.handleWorktreeMerged({ ticketId: "T-0001" });

    // Role mismatch on reuseFrom -> bind failure
    createBacklogTicket(workspaceDir, "T-0002", { roleId: "worker.design", reuseFrom: "T-0001" });
    const mismatchRes = await ctx.engine.sync();
    expect(mismatchRes.failed.some((f) => f.phase === "bind" && f.ticketId === "T-0002" && f.message.includes("禁止跨角色复用"))).toBe(true);
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "backlog", "T-0002"))).toBe(true);
    rmSync(join(workspaceDir, ".workbench", "tickets", "backlog", "T-0002"), { recursive: true, force: true });

    // Notify failure during reuseWorkerSlot -> moves ticket back to backlog WITHOUT deleting pre-existing slot1Dir!
    fake.send = async () => ({ accepted: false });
    createBacklogTicket(workspaceDir, "T-0003", { roleId: "worker.dev", reuseFrom: "T-0001" });
    const rollbackRes = await ctx.engine.sync();
    expect(rollbackRes.failed.some((f) => f.phase === "notify" && f.ticketId === "T-0003")).toBe(true);
    expect(existsSync(join(workspaceDir, ".workbench", "tickets", "backlog", "T-0003"))).toBe(true);
    expect(existsSync(join(slot1Dir, "keep.txt"))).toBe(true);
    expect(cleaned).toBe(0);
  });
});
