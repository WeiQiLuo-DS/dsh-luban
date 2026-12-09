import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntimeDriver } from "./contracts.ts";
import { ALL_PARTS, bootKernel } from "./entry.ts";
import { SessionActivityTracker } from "./session-activity.ts";

const tempDirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-activity-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("SessionActivityTracker & live telemetry", () => {
  it("tracks tool start/end (including ok: false) and projects idle_unsubmitted accurately", () => {
    const tracker = new SessionActivityTracker();
    const start = tracker.onToolStart({
      sessionId: "w-1",
      roleId: "worker.dev",
      ticketId: "T-0001",
      toolName: "edit_file",
      summary: "editing app.ts",
      at: "2026-12-10T00:00:00.000Z",
    });
    expect(start).toMatchObject({
      sessionId: "w-1",
      roleId: "worker.dev",
      ticketId: "T-0001",
      activeTool: { name: "edit_file", summary: "editing app.ts", startedAt: "2026-12-10T00:00:00.000Z" },
      turnState: "running",
    });

    const sessions = {
      "w-1": { roleId: "worker.dev", status: "busy", activeTicketId: "T-0001" },
    };
    const inProgress = new Set(["T-0001"]);

    // While activeTool is set, turnState stays running even if host reports idle
    expect(tracker.snapshot(sessions, inProgress, new Set(), undefined, () => "idle")["w-1"].turnState).toBe("running");

    const endFail = tracker.onToolEnd({
      sessionId: "w-1",
      toolName: "edit_file",
      summary: "失败 edit_file",
      ok: false,
      at: "2026-12-10T00:00:05.000Z",
    });
    expect(endFail?.activeTool).toBeUndefined();
    expect(endFail?.lastTool).toEqual({
      name: "edit_file",
      summary: "失败 edit_file",
      finishedAt: "2026-12-10T00:00:05.000Z",
      ok: false,
    });

    // When status is busy & host turn state is unknown, FakeDriver tests stay running
    expect(tracker.snapshot(sessions, inProgress, new Set(), undefined, () => "unknown")["w-1"].turnState).toBe("running");

    // When host turn state is idle & no open question exists -> idle_unsubmitted
    expect(tracker.snapshot(sessions, inProgress, new Set(), undefined, () => "idle")["w-1"].turnState).toBe("idle_unsubmitted");

    // When an open question exists for that ticket -> plain idle (not unsubmitted stall)
    expect(tracker.snapshot(sessions, inProgress, new Set(["T-0001"]), undefined, () => "idle")["w-1"].turnState).toBe("idle");
  });

  it("wires buildPreExecuteCursor, recordToolActivity, session.turn, and /state projection in bootKernel", async () => {
    const wsDir = makeTemp();
    const homeDir = makeTemp();
    let hostTurnState: "running" | "idle" | "unknown" = "running";
    const fakeDriver: AgentRuntimeDriver = {
      id: "dsh.session",
      name: "Fake",
      isAvailable: () => true,
      spawn: async (opts) => ({ sessionId: "w-1", driverId: "dsh.session", roleId: opts.roleId }),
      send: async () => ({ accepted: true }),
      stop: async () => {},
    };

    // Create in-progress ticket T-0001 bound to w-1
    const tDir = join(wsDir, ".workbench", "tickets", "in-progress", "T-0001");
    mkdirSync(tDir, { recursive: true });
    writeFileSync(join(tDir, "ticket.md"), "# T-0001\n", "utf8");
    writeFileSync(join(tDir, "meta.json"), JSON.stringify({ ticketId: "T-0001", title: "T1", roleId: "worker.dev", workerSessionId: "w-1" }), "utf8");

    const kernel = await bootKernel({
      workspaceDir: wsDir,
      homeDir,
      sessionId: "host-1",
      runtimes: [fakeDriver],
      getHostSessionTurnState: (sid) => (sid === "w-1" ? hostTurnState : "unknown"),
      parts: ALL_PARTS.filter((p) => p.id === "blueprint-board" || p.id === "role-confinement" || p.id === "session-orchestrator"),
    });

    try {
      const emitted: unknown[] = [];
      const off = kernel.subscribeBridgeEvents((ev, payload) => {
        if (ev === "session.activity") emitted.push(payload);
      });

      const decision = kernel.buildPreExecuteCursor({
        sessionId: "w-1",
        toolName: "wb_submit",
        args: { ticketId: "T-0001" },
        role: { id: "worker.dev", name: "开发执行", category: "worker" },
        ticketId: "T-0001",
        at: "2026-12-10T01:00:00.000Z",
      });
      expect(decision?.activity?.tool).toBe("wb_submit");
      // Calling recordToolActivity("start") with same timestamp deduplicates emit
      kernel.recordToolActivity("start", {
        sessionId: "w-1",
        roleId: "worker.dev",
        ticketId: "T-0001",
        toolName: "wb_submit",
        summary: decision?.activity?.summary,
        at: "2026-12-10T01:00:00.000Z",
      });
      expect(emitted).toHaveLength(1);
      expect((kernel.getState().sessionActivity as Record<string, unknown>)["w-1"]).toMatchObject({
        activeTool: { name: "wb_submit" },
        turnState: "running",
      });

      kernel.recordToolActivity("end", {
        sessionId: "w-1",
        roleId: "worker.dev",
        ticketId: "T-0001",
        toolName: "wb_submit",
        summary: "失败 wb_submit",
        ok: false,
        at: "2026-12-10T01:00:02.000Z",
      });
      expect(emitted).toHaveLength(2);

      // Simulate turn ending without submitting
      hostTurnState = "idle";
      kernel.getChassis().emit("session.turn", {
        sessionId: "w-1",
        roleId: "worker.dev",
        ticketId: "T-0001",
        turnState: "idle",
      });
      expect(emitted).toHaveLength(3);
      expect((emitted[2] as { turnState: string }).turnState).toBe("idle_unsubmitted");
      expect((kernel.getState().sessionActivity as Record<string, unknown>)["w-1"]).toMatchObject({
        lastTool: { name: "wb_submit", ok: false },
        turnState: "idle_unsubmitted",
      });
      off();
    } finally {
      await kernel.dispose();
    }
  });
});
