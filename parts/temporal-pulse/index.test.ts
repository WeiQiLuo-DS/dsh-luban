import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KernelRuntime, TimelineEvent } from "../../core/contracts.ts";
import { createKernel } from "../../core/kernel.ts";
import { TimelineStore } from "../../core/timeline.ts";
import {
  TemporalPulseTracker,
  formatIdleDuration,
  temporalPulsePart,
} from "./index.ts";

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

describe("formatIdleDuration", () => {
  it("formats compact human spans", () => {
    expect(formatIdleDuration(0)).toBe("0s");
    expect(formatIdleDuration(45_000)).toBe("45s");
    expect(formatIdleDuration(12 * 60_000)).toBe("12m");
    expect(formatIdleDuration((3 * 60 + 20) * 60_000)).toBe("3h20m");
    expect(formatIdleDuration((2 * 24 + 4) * 3600_000)).toBe("2d4h");
    expect(formatIdleDuration(2 * 24 * 3600_000)).toBe("2d");
  });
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

describe("TemporalPulseTracker (visibility)", () => {
  it("delivers directed and broadcast syncs without leaking DMs or echoing the sender", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    store.append({
      kind: "sync",
      topic: "api",
      actor: "@worker-1",
      to: "@worker-2",
      summary: "Port changed to 4010",
    });
    store.append({
      kind: "sync",
      topic: "all",
      actor: "@worker-1",
      to: "broadcast",
      summary: "Schema frozen",
    });
    store.append({
      kind: "sync",
      topic: "self",
      actor: "@worker-2",
      to: "broadcast",
      summary: "Self echo",
    });

    const tracker = new TemporalPulseTracker(store);
    const worker3 = tracker.buildPulse("@worker-3", new Date("2025-01-01T00:00:00.000Z"));
    expect(worker3).toContain("<events>");
    expect(worker3).toContain("Schema frozen");
    expect(worker3).not.toContain("Port changed to 4010");
    // "Self echo" is only a self-echo for its sender; other actors still receive the broadcast.
    expect(worker3).toContain("Self echo");

    const worker2 = tracker.buildPulse("@worker-2", new Date("2025-01-01T00:00:00.000Z"));
    expect(worker2).toContain("Port changed to 4010");
    expect(worker2).toContain("Schema frozen");
    expect(worker2).not.toContain("Self echo");
  });

  it("includes project changes from other actors only", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    store.append({ kind: "decision", topic: "auth", actor: "coordinator", summary: "Use tokens" });
    store.append({ kind: "ticket", topic: "w4", actor: "@worker-1", summary: "Claim W5" });
    store.append({ kind: "system", topic: "runtime", actor: "system", summary: "Node 24 ready" });
    store.append({ kind: "lesson", topic: "auth", actor: "coordinator", summary: "Ignored kind" });

    const pulse = new TemporalPulseTracker(store).buildPulse(
      "@worker-2",
      new Date("2025-01-01T00:00:00.000Z"),
    );
    expect(pulse).toContain("Use tokens");
    expect(pulse).toContain("Claim W5");
    expect(pulse).toContain("Node 24 ready");
    expect(pulse).not.toContain("Ignored kind");
  });
});

describe("TemporalPulseTracker (cursor & idle anchor)", () => {
  it("advances the cursor, stays silent on short quiet ticks, and anchors after 5 minutes", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    const tracker = new TemporalPulseTracker(store);
    const t0 = new Date("2025-01-01T00:00:00.000Z");

    expect(tracker.buildPulse("@worker-1", t0)).toBe("");

    store.append({
      kind: "sync",
      topic: "api",
      actor: "@worker-2",
      to: "broadcast",
      summary: "Ping",
    });

    const t1 = new Date(t0.getTime() + 60_000);
    const withEvent = tracker.buildPulse("@worker-1", t1);
    expect(withEvent).toContain("<events>");
    expect(withEvent).toContain("Ping");
    expect(withEvent).toContain('tick="2"');
    expect(withEvent).toContain('idle="1m"');

    expect(tracker.buildPulse("@worker-1", new Date(t1.getTime() + 60_000))).toBe("");

    const t2 = new Date(t1.getTime() + 60_000 + 5 * 60_000);
    expect(tracker.buildPulse("@worker-1", t2)).toBe(
      '<temporal-pulse tick="4" now="2025-01-01T00:07:00.000Z" idle="5m" />',
    );
  });

  it("never redelivers already-seen events", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    store.append({
      kind: "sync",
      topic: "api",
      actor: "@worker-2",
      to: "broadcast",
      summary: "One shot",
    });
    const tracker = new TemporalPulseTracker(store);
    const t0 = new Date("2025-01-01T00:00:00.000Z");
    expect(tracker.buildPulse("@worker-1", t0)).toContain("One shot");
    expect(tracker.buildPulse("@worker-1", new Date(t0.getTime() + 1_000))).toBe("");
    expect(tracker.buildPulse("@worker-1", new Date(t0.getTime() + 6 * 60_000))).not.toContain(
      "One shot",
    );
  });
});

describe("TemporalPulseTracker (stale drafts)", () => {
  it("surfaces drafts open for over 24h and hides them once superseded", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    const draft = store.append({
      kind: "draft",
      topic: "auth",
      actor: "coordinator",
      summary: "Use token auth",
    });
    const tracker = new TemporalPulseTracker(store);
    const recordedAt = Date.parse(draft.recordedAt);

    const early = tracker.buildPulse("@worker-1", new Date(recordedAt + 23 * 3600_000));
    expect(early).not.toContain("<stale-drafts>");

    const stale = tracker.buildPulse("@worker-1", new Date(recordedAt + 25 * 3600_000));
    expect(stale).toContain("<stale-drafts>");
    expect(stale).toContain(`id="${draft.id}"`);
    expect(stale).toContain("Use token auth");
    expect(stale).toContain('age="1d1h"');

    store.append({
      kind: "decision",
      topic: "auth",
      actor: "coordinator",
      summary: "Confirmed token auth",
      supersedes: draft.id,
    });
    const closed = tracker.buildPulse("@worker-1", new Date(recordedAt + 25 * 3600_000 + 1_000));
    expect(closed).not.toContain("<stale-drafts>");
    expect(closed).toContain("Confirmed token auth");
  });

  it("also accepts data.closedDraftId as a close signal", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    const draft = store.append({
      kind: "draft",
      topic: "ui",
      actor: "coordinator",
      summary: "Drawer sketch",
    });
    const tracker = new TemporalPulseTracker(store);
    const recordedAt = Date.parse(draft.recordedAt);

    store.append({
      kind: "system",
      topic: "ui",
      actor: "coordinator",
      summary: "Draft closed",
      data: { closedDraftId: draft.id },
    });
    const pulse = tracker.buildPulse("@worker-1", new Date(recordedAt + 25 * 3600_000));
    expect(pulse).not.toContain("<stale-drafts>");
  });

  it("honors a custom staleDraftMs threshold", () => {
    const dir = makeTemp();
    const store = new TimelineStore(join(dir, "timeline.jsonl"));
    const draft = store.append({
      kind: "draft",
      topic: "api",
      actor: "coordinator",
      summary: "Old decision",
    });
    const tracker = new TemporalPulseTracker(store, { staleDraftMs: 60_000 });
    const pulse = tracker.buildPulse(
      "@worker-1",
      new Date(Date.parse(draft.recordedAt) + 2 * 60_000),
    );
    expect(pulse).toContain("<stale-drafts>");
  });

  it("wires onToolResult with zero-byte idle delta and delivers only unread wb_sync messages", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    const hooks = kernel.getChassis().getToolResultHooks?.() ?? [];
    expect(hooks).toHaveLength(1);

    // Silent when no unread sync events exist (0 bytes — clock belongs to DSH native dsh-time-context)
    expect(await hooks[0]({ sessionId: "s1", actor: "@qa", toolName: "read" })).toBe("");

    await kernel.handleTool(
      "wb_sync",
      { to: "@qa", topic: "ready", message: "Worktree build green" },
      { actor: "@worker-1", role: "worker" },
    );
    const delta = await hooks[0]({ sessionId: "s1", actor: "@qa", toolName: "read" });
    expect(delta).toContain("<sync-pulse>");
    expect(delta).toContain("Worktree build green");
    expect(delta).not.toContain("now=");
    // Already read -> 0 bytes again
    expect(await hooks[0]({ sessionId: "s1", actor: "@qa", toolName: "read" })).toBe("");
  });
});
