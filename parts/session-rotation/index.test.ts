import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkbenchChassis } from "../../core/contracts.ts";
import { TimelineStore } from "../../core/timeline.ts";
import {
  DEFAULT_HANDOFF_TIMEOUT_MS,
  RotationEngine,
  assembleBootstrapPack,
  sessionRotationPart,
  shouldRotateByPressure,
} from "./index.ts";
import type { BootstrapPack } from "./index.ts";

const temps: string[] = [];
const makeTimeline = (): TimelineStore => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-w8-"));
  temps.push(dir);
  return new TimelineStore(join(dir, "timeline.jsonl"));
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("shouldRotateByPressure", () => {
  it("trips at the default coordinator (65%) and QA (75%) waterlines", () => {
    expect(
      shouldRotateByPressure({ role: "coordinator", pressureTokens: 6500, contextWindow: 10000 }),
    ).toEqual({ rotate: true, ratio: 0.65, reason: "pressure-threshold" });
    expect(
      shouldRotateByPressure({ role: "qa", pressureTokens: 7500, contextWindow: 10000 }),
    ).toEqual({ rotate: true, ratio: 0.75, reason: "pressure-threshold" });
    expect(
      shouldRotateByPressure({ role: "coordinator", pressureTokens: 6499, contextWindow: 10000 }),
    ).toMatchObject({ rotate: false, reason: "below-threshold" });
    expect(
      shouldRotateByPressure({ role: "qa", pressureTokens: 7000, contextWindow: 10000 }),
    ).toMatchObject({ rotate: false, ratio: 0.7, reason: "below-threshold" });
  });

  it("never fires on missing or invalid telemetry", () => {
    expect(shouldRotateByPressure({ role: "coordinator" })).toEqual({
      rotate: false,
      ratio: null,
      reason: "unavailable",
    });
    expect(
      shouldRotateByPressure({ role: "coordinator", pressureTokens: null, contextWindow: 10000 }),
    ).toEqual({ rotate: false, ratio: null, reason: "unavailable" });
    expect(
      shouldRotateByPressure({ role: "coordinator", pressureTokens: 6000 }),
    ).toEqual({ rotate: false, ratio: null, reason: "unavailable" });
    expect(
      shouldRotateByPressure({ role: "qa", pressureTokens: 6000, contextWindow: 0 }),
    ).toEqual({ rotate: false, ratio: null, reason: "unavailable" });
    expect(
      shouldRotateByPressure({ role: "qa", pressureTokens: Number.NaN, contextWindow: 10000 }),
    ).toEqual({ rotate: false, ratio: null, reason: "unavailable" });
    expect(
      shouldRotateByPressure({ role: "qa", pressureTokens: 6000, contextWindow: -10 }),
    ).toEqual({ rotate: false, ratio: null, reason: "unavailable" });
    expect(
      shouldRotateByPressure({
        role: "coordinator",
        pressureTokens: 6000,
        contextWindow: 10000,
        thresholds: { coordinator: Number.NaN },
      }),
    ).toEqual({ rotate: false, ratio: null, reason: "unavailable" });
  });

  it("honours per-role threshold overrides and falls back per role", () => {
    expect(
      shouldRotateByPressure({
        role: "qa",
        pressureTokens: 7000,
        contextWindow: 10000,
        thresholds: { qa: 0.7 },
      }),
    ).toMatchObject({ rotate: true, ratio: 0.7, reason: "pressure-threshold" });
    expect(
      shouldRotateByPressure({
        role: "coordinator",
        pressureTokens: 6000,
        contextWindow: 10000,
        thresholds: { coordinator: 0.9, qa: 0.1 },
      }),
    ).toMatchObject({ rotate: false, ratio: 0.6, reason: "below-threshold" });
    expect(
      shouldRotateByPressure({
        role: "qa",
        pressureTokens: 6000,
        contextWindow: 10000,
        thresholds: { coordinator: 0.1 },
      }),
    ).toMatchObject({ rotate: false, ratio: 0.6 }); // QA still uses its 0.75 default
  });
});

describe("assembleBootstrapPack", () => {
  const openDrafts = [{ id: "draft-1", sourceFiles: ["draft.ts"] }];
  const blueprint = { title: "blueprint", sourceFiles: ["bp.ts"] };

  it("keeps the coordinator pack source-complete, board-aware, and note-bearing", () => {
    const latestHandoff = { summary: "last handoff" };
    const pack = assembleBootstrapPack({
      role: "coordinator",
      blueprint,
      openDrafts,
      boardSummary: "board snapshot",
      approvedPreview: { url: "/preview" },
      latestHandoff,
      extraNotes: "manual refresh",
    });
    expect(pack).toEqual({
      role: "coordinator",
      blueprint,
      openDrafts,
      boardSummary: "board snapshot",
      latestHandoff,
      extraNotes: "manual refresh",
    });
    expect("approvedPreview" in pack).toBe(false);
  });

  it("builds a QA pack with only the three approved sections and zero source fields", () => {
    const approvedPreview = {
      url: "/preview",
      sourceFiles: ["src/a.ts"],
      nested: { codeDiff: "diff", keep: true },
      list: [{ codeDiff: "x", keep: 2 }],
    };
    const latestHandoff = {
      summary: "last handoff",
      sourceFiles: ["src/b.ts"],
      meta: { codeDiff: "d", keep: true },
    };
    const pack = assembleBootstrapPack({
      role: "qa",
      blueprint,
      openDrafts,
      boardSummary: "board snapshot",
      approvedPreview,
      latestHandoff,
      extraNotes: "must not leak into QA",
    });

    expect(Object.keys(pack).sort()).toEqual(["approvedPreview", "blueprint", "latestHandoff", "role"]);
    expect(pack.approvedPreview).toEqual({
      url: "/preview",
      nested: { keep: true },
      list: [{ keep: 2 }],
    });
    expect(pack.blueprint).toEqual({ title: "blueprint" });
    expect(JSON.stringify(pack)).not.toContain("sourceFiles");
    expect(JSON.stringify(pack)).not.toContain("codeDiff");
    // Inputs stay untouched: filtering is a copy, not mutation.
    expect(approvedPreview.sourceFiles).toHaveLength(1);
    expect(approvedPreview.nested.codeDiff).toBe("diff");
  });
});

describe("RotationEngine", () => {
  it("runs all four steps atomically, writes handoff + system events, and switches the pointer", async () => {
    const timeline = makeTimeline();
    const emitted: Array<{ event: string; payload: any }> = [];
    const calls: string[] = [];
    let createdRole = "";
    let createdPack: BootstrapPack | undefined;
    const truth = {
      blueprint: { title: "blueprint" },
      openDrafts: [{ id: "draft-1" }],
      boardSummary: "board snapshot",
      approvedPreview: { url: "/preview" },
      latestHandoff: { summary: "disk handoff" },
    };
    const engine = new RotationEngine({
      timeline,
      emit: (event, payload) => emitted.push({ event, payload }),
      readTruth: (role) => {
        expect(role).toBe("coordinator");
        return truth;
      },
      adapter: {
        collectHandoff: async (oldSessionId, role, reason) => {
          calls.push(`collect:${oldSessionId}:${role}:${reason}`);
          return { summary: "live handoff", data: { files: ["a.ts"] } };
        },
        createSession: async (role, pack) => {
          calls.push(`create:${role}`);
          createdRole = role;
          createdPack = pack;
          return "session-2";
        },
        applyRestriction: async (newSessionId, role) => {
          calls.push(`restrict:${newSessionId}:${role}`);
        },
        archiveSession: async (oldSessionId) => {
          calls.push(`archive:${oldSessionId}`);
        },
      },
    });

    const result = await engine.rotate({
      role: "coordinator",
      reason: "manual",
      oldSessionId: "session-1",
    });

    expect(result.handoffDegraded).toBe(false);
    expect(result.newSessionId).toBe("session-2");
    expect(result.pack.role).toBe("coordinator");
    expect(engine.getActiveSession("coordinator")).toBe("session-2");
    expect(engine.getActiveSession("qa")).toBeUndefined();
    expect(createdRole).toBe("coordinator");
    expect(createdPack).toMatchObject({
      role: "coordinator",
      blueprint: truth.blueprint,
      openDrafts: truth.openDrafts,
      boardSummary: "board snapshot",
      latestHandoff: truth.latestHandoff,
    });
    expect(calls).toEqual([
      "collect:session-1:coordinator:manual",
      "create:coordinator",
      "restrict:session-2:coordinator",
      "archive:session-1",
    ]);

    const events = timeline.readAll();
    expect(events.map((event) => event.kind)).toEqual(["handoff", "system"]);
    expect(events[0]).toMatchObject({
      actor: "coordinator",
      summary: "live handoff",
      data: { role: "coordinator", oldSessionId: "session-1", reason: "manual", files: ["a.ts"] },
    });
    expect(events[1].data).toMatchObject({
      role: "coordinator",
      newSessionId: "session-2",
      handoffDegraded: false,
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe("session.rotated");
    expect(emitted[0].payload).toMatchObject({
      role: "coordinator",
      newSessionId: "session-2",
      handoffDegraded: false,
    });
  });

  it("falls back to the freshest timeline handoff when disk truth omits one", async () => {
    const timeline = makeTimeline();
    let captured: BootstrapPack | undefined;
    const engine = new RotationEngine({
      timeline,
      emit: () => {},
      readTruth: () => ({ blueprint: { title: "blueprint" } }),
      adapter: {
        collectHandoff: async () => ({ summary: "live handoff" }),
        createSession: async (_role, pack) => {
          captured = pack;
          return "coordinator-fresh";
        },
      },
    });

    const result = await engine.rotate({
      role: "coordinator",
      reason: "project-switch",
      oldSessionId: "coordinator-old",
    });

    expect(result.handoffDegraded).toBe(false);
    expect(captured?.latestHandoff).toEqual({ summary: "live handoff" });
  });

  it("degrades a throwing handoff and still completes Steps 2–4", async () => {
    const timeline = makeTimeline();
    let captured: BootstrapPack | undefined;
    let restricted = "";
    const engine = new RotationEngine({
      timeline,
      emit: () => {},
      readTruth: () => ({ blueprint: { title: "blueprint" } }),
      adapter: {
        collectHandoff: () => {
          throw new Error("context window exceeded");
        },
        createSession: async (_role, pack) => {
          captured = pack;
          return { id: "qa-fresh" };
        },
        applyRestriction: async (newSessionId, role) => {
          restricted = `${newSessionId}:${role}`;
        },
      },
    });

    const result = await engine.rotate({
      role: "qa",
      reason: "pressure-threshold",
      oldSessionId: "qa-old",
    });

    expect(result.handoffDegraded).toBe(true);
    expect(engine.getActiveSession("qa")).toBe("qa-fresh");
    expect(restricted).toBe("qa-fresh:qa");
    expect(captured).toMatchObject({ role: "qa", blueprint: { title: "blueprint" } });
    expect(timeline.readAll().map((event) => event.kind)).toEqual(["system"]);
  });

  it("times out a hanging handoff, skips it, and still rotates safely", async () => {
    const timeline = makeTimeline();
    const started = Date.now();
    let created = false;
    const engine = new RotationEngine({
      timeline,
      emit: () => {},
      readTruth: () => ({ blueprint: { title: "blueprint" } }),
      adapter: {
        collectHandoff: () => new Promise(() => {}),
        createSession: async () => {
          created = true;
          return "coordinator-fresh";
        },
      },
    });

    const result = await engine.rotate({
      role: "coordinator",
      reason: "circuit-breaker",
      oldSessionId: "coordinator-old",
      handoffTimeoutMs: 10,
    });

    expect(result.handoffDegraded).toBe(true);
    expect(created).toBe(true);
    expect(engine.getActiveSession("coordinator")).toBe("coordinator-fresh");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(timeline.readAll().map((event) => event.kind)).toEqual(["system"]);
  });

  it("injects a strict zero-source QA pack assembled from disk truth", async () => {
    const timeline = makeTimeline();
    let captured: BootstrapPack | undefined;
    const truth = {
      blueprint: { title: "blueprint", sourceFiles: ["bp.ts"] },
      openDrafts: [{ id: "draft-1", sourceFiles: ["draft.ts"] }],
      boardSummary: { codeDiff: "board-diff" },
      approvedPreview: {
        url: "/preview",
        sourceFiles: ["src/a.ts"],
        nested: { codeDiff: "diff", keep: true },
      },
      latestHandoff: {
        summary: "last handoff",
        sourceFiles: ["src/b.ts"],
        nested: { codeDiff: "d", keep: 1 },
      },
    };
    const engine = new RotationEngine({
      timeline,
      emit: () => {},
      readTruth: () => truth,
      adapter: {
        createSession: async (_role, pack) => {
          captured = pack;
          return "qa-fresh";
        },
      },
    });

    await engine.rotate({ role: "qa", reason: "blueprint-finalized", oldSessionId: "qa-old" });

    expect(captured).toBeDefined();
    expect(Object.keys(captured!).sort()).toEqual([
      "approvedPreview",
      "blueprint",
      "latestHandoff",
      "role",
    ]);
    expect(JSON.stringify(captured)).not.toContain("sourceFiles");
    expect(JSON.stringify(captured)).not.toContain("codeDiff");
    expect(captured).toMatchObject({
      role: "qa",
      blueprint: { title: "blueprint" },
      approvedPreview: { url: "/preview", nested: { keep: true } },
    });
  });
});

describe("sessionRotationPart", () => {
  it("self-describes and exposes the default rotation config on mount", () => {
    const emitted: Array<{ event: string; payload: any }> = [];
    const chassis = {
      emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
    } as unknown as WorkbenchChassis;

    expect(sessionRotationPart.id).toBe("session-rotation");
    expect(sessionRotationPart.standalone).toBe(true);
    expect(sessionRotationPart.defaults).toEqual({
      thresholds: { coordinator: 0.65, qa: 0.75 },
      handoffTimeoutMs: DEFAULT_HANDOFF_TIMEOUT_MS,
    });
    expect(DEFAULT_HANDOFF_TIMEOUT_MS).toBe(30_000);

    sessionRotationPart.mount(chassis, { workspaceDir: "", homeDir: "", config: {} });

    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe("part.session-rotation.ready");
    expect(emitted[0].payload).toMatchObject({
      part: { id: "session-rotation", standalone: true },
      defaults: { handoffTimeoutMs: 30_000 },
    });
  });
});
