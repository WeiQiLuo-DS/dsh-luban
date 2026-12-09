import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KernelRuntime, TimelineEvent } from "../../core/contracts.ts";
import { createKernel } from "../../core/kernel.ts";
import { TimelineStore } from "../../core/timeline.ts";
import { TemporalPulseTracker, matchRecipient, temporalPulsePart } from "./index.ts";

const tempDirs: string[] = [];
const kernels: KernelRuntime[] = [];

const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wb-temporal-"));
  tempDirs.push(dir);
  return dir;
};

const makeKernel = async (dir: string): Promise<KernelRuntime> => {
  const kernel = await createKernel({
    workspaceDir: dir,
    timelinePath: join(dir, "timeline.jsonl"),
    parts: [temporalPulsePart],
  });
  kernels.push(kernel);
  return kernel;
};

const readTimeline = (file: string): TimelineEvent[] => {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TimelineEvent);
};

afterEach(async () => {
  while (kernels.length > 0) await kernels.pop()!.dispose();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("wb_sync", () => {
  it("appends a sync event to timeline.jsonl and emits agent.sync", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    const file = join(dir, "timeline.jsonl");
    const emitted: TimelineEvent[] = [];
    kernel.getChassis().on("agent.sync", (payload) => emitted.push(payload as TimelineEvent));

    const tool = kernel.getChassis().getTools().find((candidate) => candidate.name === "wb_sync");
    expect(tool?.roles).toEqual(["coordinator", "worker", "qa"]);
    expect(tool?.parameters.topic.required).toBe(true);
    expect(tool?.parameters.message.required).toBe(true);
    expect(tool?.parameters.to.required).toBeUndefined();

    const result = (await kernel.handleTool(
      "wb_sync",
      { to: "@worker-2", topic: "api", message: "Port changed to 4010" },
      { actor: "@worker-1", role: "worker" },
    )) as TimelineEvent;

    expect(result).toMatchObject({ seq: 1, kind: "sync", actor: "@worker-1" });
    const events = readTimeline(file);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "sync",
      actor: "@worker-1",
      to: "@worker-2",
      topic: "api",
      summary: "Port changed to 4010",
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ id: events[0].id, seq: 1, summary: "Port changed to 4010" });

    await kernel.handleTool(
      "wb_sync",
      { topic: "all", message: "Schema frozen" },
      { actor: "@worker-1" },
    );
    expect(readTimeline(file)[1]).toMatchObject({ seq: 2, to: "broadcast", topic: "all" });
  });
});

describe("TemporalPulseTracker", () => {
  it("delivers directed, role-targeted, @all, and broadcast syncs without leaking DMs or self-echoing", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    store.append({ kind: "sync", topic: "api", actor: "@worker-1", to: "@worker-2", summary: "DM to worker-2" });
    store.append({ kind: "sync", topic: "role", actor: "@worker-1", to: "@qa", summary: "Targeted to QA role" });
    store.append({ kind: "sync", topic: "all", actor: "@worker-1", to: "@all", summary: "Broadcast via @all" });
    store.append({ kind: "sync", topic: "self", actor: "@worker-2", to: "broadcast", summary: "From worker-2" });
    store.append({ kind: "decision", topic: "ignored", actor: "coordinator", summary: "Non-sync ignored" });

    const tracker = new TemporalPulseTracker(store);

    const worker3 = tracker.buildSyncDelta({ sessionId: "s-3", actor: "@worker-3", role: "worker" });
    expect(worker3).toContain("<sync-pulse>");
    expect(worker3).toContain("Broadcast via @all");
    expect(worker3).toContain("From worker-2");
    expect(worker3).not.toContain("DM to worker-2");
    expect(worker3).not.toContain("Targeted to QA role");
    expect(worker3).not.toContain("Non-sync ignored");

    const worker2 = tracker.buildSyncDelta({ sessionId: "s-2", actor: "@worker-2", role: "worker" });
    expect(worker2).toContain("DM to worker-2");
    expect(worker2).toContain("Broadcast via @all");
    expect(worker2).not.toContain("From worker-2");

    const qa = tracker.buildSyncDelta({ sessionId: "qa-sess", actor: "qa-agent", role: "qa" });
    expect(qa).toContain("Targeted to QA role");
    expect(qa).toContain("Broadcast via @all");
    expect(qa).not.toContain("DM to worker-2");
  });

  it("isolates cursors by sessionId so concurrent workers with identical actor/role never steal messages", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    store.append({ kind: "sync", topic: "spec", actor: "coordinator", to: "broadcast", summary: "Spec v2" });

    const tracker = new TemporalPulseTracker(store);

    const w1First = tracker.buildSyncDelta({ sessionId: "slot-1", actor: "worker.dev", role: "worker" });
    expect(w1First).toContain("Spec v2");

    // Concurrent worker on slot-2 with same actor & role still receives Spec v2
    const w2First = tracker.buildSyncDelta({ sessionId: "slot-2", actor: "worker.dev", role: "worker" });
    expect(w2First).toContain("Spec v2");

    // Both are now silent (0 bytes) until a new sync arrives
    expect(tracker.buildSyncDelta({ sessionId: "slot-1", actor: "worker.dev", role: "worker" })).toBe("");
    expect(tracker.buildSyncDelta({ sessionId: "slot-2", actor: "worker.dev", role: "worker" })).toBe("");

    // Targeted by sessionId
    store.append({ kind: "sync", topic: "fix", actor: "coordinator", to: "@slot-2", summary: "Fix slot-2 only" });
    expect(tracker.buildSyncDelta({ sessionId: "slot-1", actor: "worker.dev", role: "worker" })).toBe("");
    expect(tracker.buildSyncDelta({ sessionId: "slot-2", actor: "worker.dev", role: "worker" })).toContain("Fix slot-2 only");
  });

  it("wires onToolResult with zero-byte idle delta and delivers only unread wb_sync messages", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    const hooks = kernel.getChassis().getToolResultHooks?.() ?? [];
    expect(hooks).toHaveLength(1);

    expect(await hooks[0]({ sessionId: "s1", actor: "@qa", role: "qa", toolName: "read" })).toBe("");

    await kernel.handleTool(
      "wb_sync",
      { to: "@qa", topic: "ready", message: "Worktree build green" },
      { actor: "@worker-1", role: "worker" },
    );
    const delta = await hooks[0]({ sessionId: "s1", actor: "@qa", role: "qa", toolName: "read" });
    expect(delta).toContain("<sync-pulse>");
    expect(delta).toContain("Worktree build green");
    expect(delta).not.toContain("<temporal-pulse");
    expect(await hooks[0]({ sessionId: "s1", actor: "@qa", role: "qa", toolName: "read" })).toBe("");
  });
});

describe("bidirectional addressing & extended wb_sync metadata", () => {
  it("matches @coordinator, @qa, @qa.blackbox, @worker.<role>, @T-xxxx (case-insensitive), @human/@ui/user, @all, and exact sessionId", () => {
    expect(matchRecipient("@coordinator", { sessionId: "h1", role: "coordinator" })).toBe(true);
    expect(matchRecipient("coordinator", { sessionId: "h1", roleId: "coordinator" })).toBe(true);
    expect(matchRecipient("@qa", { sessionId: "q1", role: "qa", roleId: "qa.blackbox" })).toBe(true);
    expect(matchRecipient("@qa.blackbox", { sessionId: "q1", role: "qa", roleId: "qa.blackbox" })).toBe(true);
    expect(matchRecipient("@qa.blackbox", { sessionId: "q2", role: "qa", roleId: "qa.perf" })).toBe(false);
    expect(matchRecipient("@worker.research", { sessionId: "w1", role: "worker", roleId: "worker.research" })).toBe(true);
    expect(matchRecipient("@worker.research", { sessionId: "w2", role: "worker", roleId: "worker.dev" })).toBe(false);
    expect(matchRecipient("@t-0002", { sessionId: "w2", role: "worker", roleId: "worker.dev", ticketId: "T-0002" })).toBe(true);
    expect(matchRecipient("@T-0002", { sessionId: "w1", role: "worker", roleId: "worker.dev", ticketId: "T-0001" })).toBe(false);
    expect(matchRecipient("@human", { actor: "ui" })).toBe(true);
    expect(matchRecipient("user", { actor: "human" })).toBe(true);
    expect(matchRecipient("@ui", { actor: "user" })).toBe(true);
    expect(matchRecipient("@human", { sessionId: "w1", role: "worker" })).toBe(false);
    expect(matchRecipient("@all", { sessionId: "w1", role: "worker" })).toBe(true);
    expect(matchRecipient("all", { sessionId: "q1", role: "qa" })).toBe(true);
    expect(matchRecipient("sess-XYZ", { sessionId: "sess-XYZ", role: "worker" })).toBe(true);
    expect(matchRecipient("sess-xyz", { sessionId: "sess-XYZ", role: "worker" })).toBe(false);
  });

  it("persists extended wb_sync metadata and routes @T-xxxx in TemporalPulseTracker", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    const emitted: Array<Record<string, unknown>> = [];
    kernel.getChassis().on("agent.sync", (p) => emitted.push(p as Record<string, unknown>));

    const tool = kernel.getChassis().getTools().find((t) => t.name === "wb_sync")!;
    expect(tool.parameters.ticketId?.type).toBe("string");
    expect(tool.parameters.urgent?.type).toBe("boolean");
    expect(tool.parameters.needDecision?.type).toBe("boolean");
    expect(tool.parameters.options).toMatchObject({ type: "array", items: { type: "string" } });

    await kernel.handleTool(
      "wb_sync",
      {
        to: "@t-0002",
        topic: "schema-question",
        message: "Use snake_case or camelCase?",
        ticketId: "T-0002",
        urgent: true,
        needDecision: true,
        options: ["snake_case", "camelCase"],
        data: { extra: 1 },
      },
      { actor: "worker-1", sessionId: "sess-1", role: "worker", roleId: "worker.dev" },
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      actor: "worker-1",
      fromSessionId: "sess-1",
      fromRole: "worker.dev",
      to: "@t-0002",
      topic: "schema-question",
      message: "Use snake_case or camelCase?",
      ticketId: "T-0002",
      urgent: true,
      needDecision: true,
      options: ["snake_case", "camelCase"],
      data: {
        extra: 1,
        ticketId: "T-0002",
        urgent: true,
        needDecision: true,
        options: ["snake_case", "camelCase"],
        fromSessionId: "sess-1",
        fromRole: "worker.dev",
      },
    });
    expect(typeof emitted[0].ts).toBe("string");

    const tracker = new TemporalPulseTracker(kernel.getChassis().timeline);
    expect(tracker.buildSyncDelta({ sessionId: "sess-1", role: "worker", ticketId: "T-0001" })).toBe("");
    const t2Delta = tracker.buildSyncDelta({ sessionId: "sess-2", role: "worker", ticketId: "T-0002" });
    expect(t2Delta).toContain("Use snake_case or camelCase?");
  });
});
