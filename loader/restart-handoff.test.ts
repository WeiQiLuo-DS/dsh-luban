import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readUserConfig, writeUserConfig } from "./host-config.js";
import {
  decideRecovery,
  handoffFilePath,
  readHandoff,
  recoverRestartHandoff,
} from "./restart-handoff.js";

const tempDirs: string[] = [];
const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wb-handoff-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort on Windows
    }
  }
});

function writeHandoff(file: string, data: Record<string, unknown>): void {
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

const NOW = Date.parse("2026-12-05T00:00:00.000Z");

function pendingHandoff(workspaceDir: string, overrides: Record<string, unknown> = {}) {
  return {
    runId: "hr-1",
    phase: "ready",
    workspaceDir,
    coordinatorSessionId: "sess-coord",
    enableParts: ["python-runtime"],
    requestedAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

describe("restart handoff boot recovery", () => {
  it("restores enableParts, rebinds the project/coordinator, writes host.reloaded, and completes once", async () => {
    const home = makeTemp();
    const workspaceDir = makeTemp();
    const configPath = join(home, "config.json");
    writeUserConfig(configPath, { disabledParts: ["python-runtime", "knowledge-vault"], roleModels: {} });
    const file = handoffFilePath(home);
    writeHandoff(file, pendingHandoff(workspaceDir));

    const calls: Record<string, unknown> = {};
    const deps = {
      existsDir: (dir: string) => dir === workspaceDir,
      reloadAll: async (next: { disabledParts: string[] }) => {
        calls.reloadedWith = next.disabledParts;
      },
      setActiveWorkspaceDir: (dir: string) => {
        calls.activeWorkspace = dir;
      },
      bindProject: async (body: Record<string, unknown>) => {
        calls.bind = body;
        return { ok: true };
      },
      getKernel: () => ({
        getChassis: () => ({
          timeline: {
            append: (event: Record<string, unknown>) => {
              calls.timeline = event;
              return event;
            },
          },
          emit: (name: string, payload: unknown) => {
            calls.emitted = { name, payload };
          },
        }),
      }),
    };

    const result = await recoverRestartHandoff({ workbenchHome: home, configPath, nowMs: NOW + 1000, deps });
    expect(result).toMatchObject({ recovered: true, runId: "hr-1", workspaceDir, enableParts: ["python-runtime"], bound: true });
    expect(readUserConfig(configPath).disabledParts).toEqual(["knowledge-vault"]);
    expect(calls.reloadedWith).toEqual(["knowledge-vault"]);
    expect(calls.activeWorkspace).toBe(workspaceDir);
    expect(calls.bind).toMatchObject({ sessionId: "sess-coord", workspaceDir, force: true });
    expect(calls.timeline).toMatchObject({ kind: "system", topic: "host.reloaded" });
    expect(readHandoff(file).data?.phase).toBe("completed");

    // A second boot must not replay it.
    const second = await recoverRestartHandoff({ workbenchHome: home, configPath, nowMs: NOW + 2000, deps });
    expect(second).toMatchObject({ recovered: false, reason: "already-completed" });
  }, 30_000);

  it("accepts a crashed restart left in starting and skips a stale or failed one", async () => {
    const home = makeTemp();
    const workspaceDir = makeTemp();
    const configPath = join(home, "config.json");
    writeUserConfig(configPath, { disabledParts: [], roleModels: {} });
    const file = handoffFilePath(home);

    writeHandoff(file, pendingHandoff(workspaceDir, { phase: "starting" }));
    expect(readHandoff(file).data?.phase).toBe("starting");
    expect(decideRecovery(readHandoff(file).data, NOW + 1000)).toEqual({ ok: true, reason: "pending" });

    writeHandoff(file, pendingHandoff(workspaceDir, { requestedAt: new Date(NOW - 16 * 60 * 1000).toISOString() }));
    expect(decideRecovery(readHandoff(file).data, NOW)).toMatchObject({ ok: false, reason: "stale" });
    expect(await recoverRestartHandoff({ workbenchHome: home, configPath, nowMs: NOW })).toMatchObject({ recovered: false, reason: "stale" });

    writeHandoff(file, pendingHandoff(workspaceDir, { phase: "failed" }));
    expect(decideRecovery(readHandoff(file).data, NOW)).toMatchObject({ ok: false, reason: "failed-restart" });

    writeHandoff(file, pendingHandoff(workspaceDir, { workspaceDir: "relative/path" }));
    expect(decideRecovery(readHandoff(file).data, NOW)).toMatchObject({ ok: false, reason: "relative-workspace" });
  });

  it("does nothing when there is no handoff file", async () => {
    const home = makeTemp();
    const result = await recoverRestartHandoff({ workbenchHome: home, configPath: join(home, "config.json"), nowMs: NOW });
    expect(result).toMatchObject({ recovered: false, reason: "missing-or-invalid" });
  });

  it("recovers a workspace that vanished without inventing a path", async () => {
    const home = makeTemp();
    const configPath = join(home, "config.json");
    writeUserConfig(configPath, { disabledParts: [], roleModels: {} });
    writeHandoff(handoffFilePath(home), pendingHandoff(join(home, "gone")));
    let rebound: unknown = null;
    const result = await recoverRestartHandoff({
      workbenchHome: home,
      configPath,
      nowMs: NOW + 1000,
      deps: {
        existsDir: () => false,
        bindProject: async (body: unknown) => {
          rebound = body;
          return { ok: true };
        },
      },
    });
    expect(result).toMatchObject({ recovered: true, workspaceDir: null });
    expect(rebound).toBeNull();
    expect(readHandoff(handoffFilePath(home)).data?.phase).toBe("completed");
  });
});
