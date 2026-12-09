import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";
import { hostReloaderPart, checkReloadAccess, createReloadRoutes } from "./index.ts";
import { HostReloader } from "./reloader.ts";
import { buildLaunchPlan, resolveHostFacts, validateLaunchPlan } from "./launch-plan.ts";
import {
  dryRunPath,
  handoffPath,
  isRecoverableHandoff,
  launchPlanPath,
  markHandoffCompleted,
  readRestartHandoff,
  writeRestartHandoff,
} from "./handoff.ts";

const tempDirs: string[] = [];
const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wb-reloader-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may still hold a handle; the OS cleans temp later.
    }
  }
});

const SCRIPT = join(process.cwd(), "scripts", "silent-restart.ps1");

const webFacts = (overrides: Record<string, unknown> = {}) => ({
  execPath: process.execPath,
  argv: ["node", "dsh", "web", "--port", "4321"],
  cwd: process.cwd(),
  pid: 4321,
  electron: false,
  origin: "http://127.0.0.1:4321",
  port: 4321,
  profile: "test",
  ...overrides,
});

interface Emitted {
  event: string;
  payload: unknown;
}

function makeController(overrides: {
  homeDir?: string;
  workspaceDir?: string;
  shellDirty?: boolean;
  busy?: { sessionsBusy?: number; jobsBusy?: number };
  platform?: string;
} = {}) {
  const homeDir = overrides.homeDir ?? makeTemp();
  const workspaceDir = overrides.workspaceDir ?? makeTemp();
  const emitted: Emitted[] = [];
  const spawns: Array<{ command: string; args: string[] }> = [];
  const timers: unknown[] = [];
  let clock = Date.parse("2026-12-05T00:00:00.000Z");
  const controller = new HostReloader({
    workspaceDir,
    homeDir,
    config: {
      pkgRoot: process.cwd(),
      hostFacts: webFacts(),
      getShellDirty: () => overrides.shellDirty === true,
      getBusySnapshot: () => overrides.busy ?? { sessionsBusy: 0, jobsBusy: 0 },
      getCoordinatorSessionId: () => "sess-coord",
    },
    chassis: {
      signal: new AbortController().signal,
      emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
    },
    now: () => clock,
    setIntervalFn: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearIntervalFn: () => {},
    spawnFn: (command, args) => {
      spawns.push({ command, args });
      return { pid: 777, unref: () => {} };
    },
    platform: overrides.platform ?? "win32",
  });
  return {
    controller,
    homeDir,
    workspaceDir,
    emitted,
    spawns,
    timers,
    advance: (ms: number) => {
      clock += ms;
      return clock;
    },
    now: () => clock,
  };
}

describe("host-reloader · tier split", () => {
  it("auto on a clean shell performs the in-place hot swap and never arms a restart", async () => {
    const t = makeController({ shellDirty: false });
    const result = (await t.controller.handle({ mode: "auto" })) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, tier: "hot" });
    expect(t.controller.phase).toBe("idle");
    expect(t.spawns).toHaveLength(0);
    expect(existsSync(handoffPath(t.homeDir))).toBe(false);
    expect(t.emitted.some((e) => e.event === "client.reload")).toBe(true);
  });

  it("hot reports an honest failure when no bundle was built", async () => {
    const t = makeController({ shellDirty: false });
    const homeDir = t.homeDir;
    const emptyPkg = makeTemp();
    const controller = new HostReloader({
      workspaceDir: t.workspaceDir,
      homeDir,
      config: { pkgRoot: emptyPkg, hostFacts: webFacts(), getShellDirty: () => false },
      chassis: { signal: new AbortController().signal, emit: () => {} },
      spawnFn: () => {
        throw new Error("must not spawn");
      },
    });
    const result = (await controller.handle({ mode: "hot" })) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("npm run build");
  });

  it("auto on a dirty shell arms only after the launch plan validates", async () => {
    const t = makeController({ shellDirty: true });
    const result = (await t.controller.handle({ mode: "auto", quietWindowSec: 0, countdownSec: 2 })) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, tier: "restart", phase: "armed" });
    expect(existsSync(launchPlanPath(t.homeDir))).toBe(true);
    const plan = JSON.parse(readFileSync(launchPlanPath(t.homeDir), "utf8")) as Record<string, unknown>;
    expect(plan.kind).toBe("web");
    expect(plan.port).toBe(4321);
    expect(t.spawns).toHaveLength(0);
  });

  it("refuses an invalid desktop plan instead of killing anything", async () => {
    const homeDir = makeTemp();
    const controller = new HostReloader({
      workspaceDir: makeTemp(),
      homeDir,
      config: {
        pkgRoot: process.cwd(),
        hostFacts: webFacts({
          electron: true,
          execPath: join(makeTemp(), "missing-deepseek-harness.exe"),
          argv: ["DeepSeek Harness.exe", "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar\\node_modules\\dsh-desktop-host\\lib\\index.js"],
        }),
        getShellDirty: () => true,
      },
      chassis: { signal: new AbortController().signal, emit: () => {} },
      spawnFn: () => {
        throw new Error("must not spawn");
      },
    });
    const result = (await controller.handle({ mode: "restart" })) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: false, error: "unsupported-host" });
    expect(controller.phase).toBe("idle");
    expect(existsSync(handoffPath(homeDir))).toBe(false);
  });

  it("rejects an invalid execPath or a bad port before arming", () => {
    const facts = webFacts({ electron: true, execPath: join(makeTemp(), "nope.exe"), argv: ["nope.exe", "."] });
    const plan = buildLaunchPlan(resolveHostFacts({ hostFacts: facts }), SCRIPT);
    const validation = validateLaunchPlan(plan);
    expect(validation.ok).toBe(false);
    expect(validation.errors.join(";")).toContain("execPath");

    const badPort = buildLaunchPlan(resolveHostFacts({ hostFacts: webFacts({ port: 0, origin: "", argv: ["node", "dsh", "web"] }) }), SCRIPT);
    expect(validateLaunchPlan(badPort).errors.join(";")).toContain("端口");
  });
});

describe("launch plan argument fidelity (rework: flag values are not paths)", () => {
  const entry = join(process.cwd(), "bin", "dsh-entry.js");
  const ticketArgv = ["node", entry, "--profile", "wb-t0012", "--port", "10988", "--no-open"];

  it("keeps --profile/--port values verbatim and only absolutizes argv[1]", () => {
    const facts = webFacts({ argv: ticketArgv, port: 10988, origin: "http://127.0.0.1:10988" });
    const plan = buildLaunchPlan(resolveHostFacts({ hostFacts: facts }), SCRIPT);
    expect(plan).not.toBeNull();
    expect(plan!.args).toEqual([entry, "--profile", "wb-t0012", "--port", "10988", "--no-open"]);
    expect(plan!.args).not.toContain(join(process.cwd(), "wb-t0012"));
    expect(plan!.args).not.toContain(join(process.cwd(), "10988"));
    expect(plan!.args).toEqual(ticketArgv.slice(1));
    expect(plan!.port).toBe(10988);
    expect(validateLaunchPlan(plan)).toEqual({ ok: true, errors: [] });

    const relative = buildLaunchPlan(
      resolveHostFacts({ hostFacts: webFacts({ argv: ["node", "bin/dsh-entry.js", "--profile", "p1", "--port", "10988"], port: 10988, origin: "" }) }),
      SCRIPT,
    );
    expect(relative!.args[0]).toBe(join(process.cwd(), "bin", "dsh-entry.js"));
    expect(relative!.args.slice(1)).toEqual(["--profile", "p1", "--port", "10988", "--no-open"]);
  });

  it("refuses a path in --port / --profile instead of launching a broken command", () => {
    const cases: Array<{ argv: string[]; needle: string }> = [
      { argv: ["node", entry, "--profile", "wb-t0012", "--port", join(process.cwd(), "10988")], needle: "--port" },
      { argv: ["node", entry, "--profile", "wb-t0012", "--port", "70000"], needle: "--port" },
      { argv: ["node", entry, "--profile", "wb-t0012", "--port", "0"], needle: "--port" },
      { argv: ["node", entry, "--profile", "wb-t0012", "--port", "abc"], needle: "--port" },
      { argv: ["node", entry, "--profile", "wb-t0012", "--port=C:\\x\\10988"], needle: "--port" },
      { argv: ["node", entry, "--profile", "wb-t0012", "--port"], needle: "--port" },
      { argv: ["node", entry, "--profile", join(process.cwd(), "wb-t0012"), "--port", "10988"], needle: "--profile" },
      { argv: ["node", entry, "--profile", "wb/t0012", "--port", "10988"], needle: "--profile" },
      { argv: ["node", entry, "--profile", "C:", "--port", "10988"], needle: "--profile" },
      { argv: ["node", entry, "--profile=", "--port", "10988"], needle: "--profile" },
    ];
    for (const testCase of cases) {
      const plan = buildLaunchPlan(resolveHostFacts({ hostFacts: webFacts({ argv: testCase.argv, port: 10988, origin: "" }) }), SCRIPT);
      const validation = validateLaunchPlan(plan);
      expect(validation.ok, testCase.argv.join(" ")).toBe(false);
      expect(validation.errors.join(";"), testCase.argv.join(" ")).toContain(testCase.needle);
    }
  });
});

describe("host shapes: official desktop GUI vs CLI-inside-Electron (rework 2)", () => {
  const desktopWorker =
    "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar\\node_modules\\dsh-desktop-host\\lib\\index.js";
  const cliEntry =
    "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar\\node_modules\\@deepseek-ai\\dsh\\lib\\cli.js";

  it("desktop GUI: electron + utility host worker => kind electron, args [], env clears ELECTRON_RUN_AS_NODE", () => {
    const plan = buildLaunchPlan(
      resolveHostFacts({
        hostFacts: webFacts({
          electron: true,
          execArgv: ["--expose-internals"],
          argv: ["DeepSeek Harness.exe", desktopWorker],
          port: null,
          origin: "",
        }),
      }),
      SCRIPT,
    );
    expect(plan).toMatchObject({
      kind: "electron",
      cliInsideElectron: false,
      args: [],
      env: { ELECTRON_RUN_AS_NODE: null },
    });
    expect(plan.args).not.toContain("--expose-internals");
    expect(plan.args).not.toContain(desktopWorker);
    expect(validateLaunchPlan(plan)).toEqual({ ok: true, errors: [] });

    // A GUI relaunch is valid even when the host exposed no argv at all.
    const emptyArgv = buildLaunchPlan(
      resolveHostFacts({
        hostFacts: webFacts({ electron: true, execArgv: ["--expose-internals"], argv: ["DeepSeek Harness.exe"], port: null, origin: "" }),
      }),
      SCRIPT,
    );
    expect(emptyArgv.args).toEqual([]);
    expect(validateLaunchPlan(emptyArgv).ok).toBe(true);
  });

  it("CLI-inside-Electron: cli.js + execArgv stays verbatim, forces ELECTRON_RUN_AS_NODE=1", () => {
    const plan = buildLaunchPlan(
      resolveHostFacts({
        hostFacts: webFacts({
          electron: true,
          execArgv: ["--expose-internals"],
          argv: ["DeepSeek Harness.exe", cliEntry, "--profile", "wb-t0012", "--port", "10988"],
          port: null,
          origin: "",
        }),
      }),
      SCRIPT,
    );
    expect(plan).toMatchObject({
      kind: "web",
      cliInsideElectron: true,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      port: 10988,
    });
    expect(plan.args).toEqual([
      "--expose-internals",
      cliEntry,
      "--profile",
      "wb-t0012",
      "--port",
      "10988",
      "--no-open",
    ]);
    expect(plan.args).not.toContain(join(process.cwd(), "wb-t0012"));
    expect(plan.args).not.toContain(join(process.cwd(), "10988"));
    expect(validateLaunchPlan(plan)).toEqual({ ok: true, errors: [] });
  });

  it("a non-Electron Node host is web, keeps no execArgv leakage into a GUI plan, and appends --no-open", () => {
    const plan = buildLaunchPlan(
      resolveHostFacts({
        hostFacts: webFacts({ electron: false, execArgv: ["--trace-warnings"], argv: ["node", "dsh-entry.js", "--port", "10988"], port: 10988, origin: "" }),
      }),
      SCRIPT,
    );
    expect(plan).toMatchObject({ kind: "web", cliInsideElectron: false, env: {} });
    expect(plan.args[0]).toBe("--trace-warnings");
    expect(plan.args).toContain("--no-open");
    expect(validateLaunchPlan(plan).ok).toBe(true);
  });
});

describe("host-reloader · double idle and handoff", () => {
  it("waits for all sessions to be idle + the quiet window, counts down, then hands off", async () => {
    const t = makeController({ shellDirty: true, busy: { sessionsBusy: 1, jobsBusy: 0 } });
    await t.controller.handle({ mode: "restart", quietWindowSec: 1, countdownSec: 2, enableParts: ["python-runtime"] });

    const waiting = t.controller.tick(t.now()) as Record<string, unknown>;
    expect(waiting.action).toBeUndefined();
    expect(t.controller.phase).toBe("armed");
    expect(String((waiting.waiting as string[]).join(","))).toContain("sessions=1");

    // Agent goes idle, but the human typed a moment ago: still not time.
    (t.controller as unknown as { busySnapshot: () => unknown }).busySnapshot = () => ({
      sessions: 0,
      jobs: 0,
      inProgress: 0,
      inReview: 0,
    });
    t.controller.tick(t.now()) as Record<string, unknown>;
    expect(t.controller.phase).toBe("armed");

    t.advance(1000);
    t.controller.tick(t.now());
    expect(t.controller.phase).toBe("counting");

    t.advance(2000);
    const fired = t.controller.tick(t.now()) as Record<string, unknown>;
    expect(fired).toMatchObject({ ok: true, phase: "restarting" });
    expect(t.spawns).toHaveLength(1);
    expect(t.spawns[0].command).toBe("powershell.exe");
    expect(t.spawns[0].args).toContain("-OwnerPid");
    expect(t.spawns[0].args).toContain(String(4321));

    const handoff = readRestartHandoff(handoffPath(t.homeDir));
    expect(handoff.ok).toBe(true);
    expect(handoff.data).toMatchObject({
      phase: "starting",
      workspaceDir: t.workspaceDir,
      coordinatorSessionId: "sess-coord",
      enableParts: ["python-runtime"],
    });
    expect(typeof handoff.data?.runId).toBe("string");
    // No BOM on the handoff.
    const bytes = readFileSync(handoffPath(t.homeDir));
    expect(bytes[0]).toBe(0x7b);
  });

  it("an in-progress ticket blocks the countdown and yanks it back to armed", async () => {
    const t = makeController({ shellDirty: true });
    await t.controller.handle({ mode: "restart", quietWindowSec: 0, countdownSec: 3 });
    t.controller.tick(t.now());
    expect(t.controller.phase).toBe("counting");
    mkdirSync(join(t.workspaceDir, ".workbench", "tickets", "in-review", "T-9"), { recursive: true });
    t.advance(1000);
    const result = t.controller.tick(t.now()) as Record<string, unknown>;
    expect(result.action).toBe("yield");
    expect(t.controller.phase).toBe("armed");
    expect(t.spawns).toHaveLength(0);
  });

  it("local activity pushes the countdown out instead of letting it fire", async () => {
    const t = makeController({ shellDirty: true });
    await t.controller.handle({ mode: "restart", quietWindowSec: 0, countdownSec: 5 });
    t.controller.tick(t.now());
    const firstDeadline = t.controller.status().countingUntil;
    t.advance(2000);
    t.controller.markActivity(t.now());
    expect(t.controller.status().countingUntil).not.toBe(firstDeadline);
    t.advance(2000);
    t.controller.tick(t.now());
    expect(t.controller.phase).toBe("counting");
    expect(t.spawns).toHaveLength(0);
  });

  it("re-arming with countdown 0 (the UI [立即]) fires on the next beat", async () => {
    const t = makeController({ shellDirty: true });
    await t.controller.handle({ mode: "restart", quietWindowSec: 0, countdownSec: 5 });
    t.controller.tick(t.now());
    expect(t.controller.phase).toBe("counting");
    const updated = (await t.controller.handle({ mode: "restart", countdownSec: 0 })) as Record<string, unknown>;
    expect(updated).toMatchObject({ phase: "counting", action: "updated" });
    const fired = t.controller.tick(t.now()) as Record<string, unknown>;
    expect(fired).toMatchObject({ ok: true, phase: "restarting" });
    expect(t.spawns).toHaveLength(1);
  });

  it("cancel stops the timer and no later tick can spawn", async () => {
    const t = makeController({ shellDirty: true });
    await t.controller.handle({ mode: "restart", quietWindowSec: 0, countdownSec: 2 });
    t.controller.tick(t.now());
    const cancelled = t.controller.cancel() as Record<string, unknown>;
    expect(cancelled).toMatchObject({ ok: true, phase: "idle" });
    t.advance(5000);
    t.controller.tick(t.now());
    expect(t.spawns).toHaveLength(0);
  });

  it("dryRun validates, writes a preview, and never spawns or touches the real handoff", async () => {
    const t = makeController({ shellDirty: true });
    const result = (await t.controller.handle({ mode: "restart", dryRun: true, enableParts: ["knowledge-vault"] })) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, dryRun: true, phase: "dry-run" });
    expect(existsSync(dryRunPath(t.homeDir))).toBe(true);
    expect(existsSync(handoffPath(t.homeDir))).toBe(false);
    expect(existsSync(launchPlanPath(t.homeDir))).toBe(false);
    expect(t.spawns).toHaveLength(0);
    const preview = JSON.parse(readFileSync(dryRunPath(t.homeDir), "utf8")) as Record<string, unknown>;
    expect(preview.dryRun).toBe(true);
    expect(preview.wouldKillPid).toBe(4321);
  });

  it("refuses a second arm while the external script is already in charge", async () => {
    const t = makeController({ shellDirty: true });
    await t.controller.handle({ mode: "restart", quietWindowSec: 0, countdownSec: 0 });
    t.controller.tick(t.now());
    expect(t.controller.phase).toBe("restarting");
    const again = (await t.controller.handle({ mode: "restart" })) as Record<string, unknown>;
    expect(again.ok).toBe(false);
    expect(t.spawns).toHaveLength(1);
  });
});

describe("host-reloader · HTTP gate", () => {
  const req = (overrides: Record<string, unknown> = {}) => ({
    method: "POST",
    headers: { host: "127.0.0.1:4321", "x-workbench-reload": "1" },
    socket: { remoteAddress: "127.0.0.1" },
    ...overrides,
  });

  it("accepts only loopback peers", () => {
    expect(checkReloadAccess(req())).toEqual({ ok: true });
    expect(checkReloadAccess(req({ socket: { remoteAddress: "::1" } }))).toEqual({ ok: true });
    expect(checkReloadAccess(req({ socket: { remoteAddress: "::ffff:127.0.0.1" } }))).toEqual({ ok: true });
    expect(checkReloadAccess(req({ socket: { remoteAddress: "10.0.0.7" } }))).toMatchObject({ ok: false, reason: "remote-not-loopback" });
    expect(checkReloadAccess(req({ socket: {} }))).toMatchObject({ ok: false, reason: "remote-not-loopback" });
  });

  it("rejects proxy hops, a missing custom header, and cross-origin callers", () => {
    expect(checkReloadAccess(req({ headers: { host: "127.0.0.1:4321", "x-workbench-reload": "1", "x-forwarded-for": "1.2.3.4" } })))
      .toMatchObject({ ok: false, reason: "proxy-header:x-forwarded-for" });
    expect(checkReloadAccess(req({ headers: { host: "127.0.0.1:4321", "x-real-ip": "1.2.3.4", "x-workbench-reload": "1" } })))
      .toMatchObject({ ok: false, reason: "proxy-header:x-real-ip" });
    expect(checkReloadAccess(req({ headers: { host: "127.0.0.1:4321" } })))
      .toMatchObject({ ok: false, reason: "missing-x-workbench-reload" });
    expect(checkReloadAccess(req({ headers: { host: "127.0.0.1:4321", "x-workbench-reload": "1", origin: "http://evil.example" } })))
      .toMatchObject({ ok: false, reason: "cross-origin" });
    expect(checkReloadAccess(req({ headers: { host: "127.0.0.1:4321", "x-workbench-reload": "1", origin: "null" } })))
      .toMatchObject({ ok: false, reason: "null-origin" });
    expect(checkReloadAccess(req({ headers: { host: "127.0.0.1:4321", "x-workbench-reload": "1", origin: "http://127.0.0.1:4321" } })))
      .toEqual({ ok: true });
  });
});

describe("host-reloader · routes", () => {
  function recordingRes() {
    const out = { statusCode: 0, body: "", headers: {} as Record<string, string> };
    return {
      out,
      res: {
        set statusCode(value: number) {
          out.statusCode = value;
        },
        get statusCode() {
          return out.statusCode;
        },
        setHeader: (name: string, value: string) => {
          out.headers[name] = value;
        },
        end: (body?: string) => {
          out.body = body ?? "";
        },
      },
    };
  }

  it("serves GET /reload/state without the write gate, and gates every write route", async () => {
    const t = makeController({ shellDirty: false });
    const routes = createReloadRoutes(t.controller);

    const state = recordingRes();
    routes["/reload/state"]({ req: { method: "GET", headers: {}, socket: { remoteAddress: "127.0.0.1" } }, res: state.res, url: new URL("http://127.0.0.1/") });
    expect(state.out.statusCode).toBe(200);
    expect(JSON.parse(state.out.body)).toMatchObject({ ok: true, phase: "idle" });

    const denied = recordingRes();
    await routes["/reload"]({
      req: { method: "POST", headers: { host: "127.0.0.1:4321" }, socket: { remoteAddress: "127.0.0.1" }, body: { mode: "hot" } },
      res: denied.res,
      url: new URL("http://127.0.0.1/"),
    });
    expect(denied.out.statusCode).toBe(403);
    expect(JSON.parse(denied.out.body)).toMatchObject({ error: "forbidden", reason: "missing-x-workbench-reload" });

    const allowed = recordingRes();
    await routes["/reload"]({
      req: {
        method: "POST",
        headers: { host: "127.0.0.1:4321", "x-workbench-reload": "1" },
        socket: { remoteAddress: "127.0.0.1" },
        body: { mode: "hot" },
      },
      res: allowed.res,
      url: new URL("http://127.0.0.1/"),
    });
    expect(allowed.out.statusCode).toBe(200);
    expect(JSON.parse(allowed.out.body)).toMatchObject({ ok: true, tier: "hot" });

    for (const path of ["/reload/cancel", "/reload/activity"] as const) {
      const res = recordingRes();
      await routes[path]({
        req: { method: "POST", headers: { host: "127.0.0.1:4321", "x-workbench-reload": "1" }, socket: { remoteAddress: "127.0.0.1" }, body: {} },
        res: res.res,
        url: new URL("http://127.0.0.1/"),
      });
      expect(res.out.statusCode).toBe(200);
    }
  });

  it("answers 405 for the wrong method", async () => {
    const t = makeController();
    const routes = createReloadRoutes(t.controller);
    const capture = recordingRes();
    await routes["/reload"]({
      req: { method: "GET", headers: { "x-workbench-reload": "1" }, socket: { remoteAddress: "127.0.0.1" }, body: {} },
      res: capture.res,
      url: new URL("http://127.0.0.1/"),
    });
    expect(capture.out.statusCode).toBe(405);
  });
});

describe("host-reloader · part assembly", () => {
  function fakeChassis() {
    const tools: Array<Record<string, unknown>> = [];
    const routes: string[] = [];
    const state: string[] = [];
    const routeHandlers = new Map<string, (ctx: unknown) => unknown>();
    const chassis: WorkbenchChassis = {
      signal: new AbortController().signal,
      timeline: { append: () => ({}) as never, readAll: () => [], readSince: () => [] },
      registerPanel: () => {},
      registerRole: () => {},
      registerIsolation: () => {},
      registerKnowledge: () => {},
      registerTool: (tool) => {
        tools.push(tool as unknown as Record<string, unknown>);
      },
      contributeState: (key) => {
        state.push(key);
      },
      registerRoute: (suffix, handler) => {
        routes.push(suffix);
        routeHandlers.set(suffix, handler as unknown as (ctx: unknown) => unknown);
      },
      emit: () => {},
      on: () => () => {},
      getPanels: () => [],
      getRoles: () => [],
      getIsolations: () => [],
      getKnowledgeSources: () => [],
      getTools: () => [],
    };
    return { chassis, tools, routes, state, routeHandlers };
  }

  it("mounts wb_reload (coordinator only), four routes, and the reloadStatus state key", async () => {
    const { chassis, tools, routes, state } = fakeChassis();
    await (hostReloaderPart as PartDefinition).mount(chassis, { workspaceDir: makeTemp(), homeDir: makeTemp(), config: { pkgRoot: process.cwd() } });
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: "wb_reload", roles: ["coordinator"] });
    expect(routes).toEqual(["/reload/state", "/reload", "/reload/cancel", "/reload/activity"]);
    expect(state).toContain("reloadStatus");
  });

  it("keeps the part's declared identity stable", () => {
    expect(hostReloaderPart.id).toBe("host-reloader");
    expect(hostReloaderPart.provides).toContain("tool:wb_reload");
    expect(hostReloaderPart.standalone).toBe(true);
  });

  it("shares one process-wide controller across workspaces and lets B cancel A's armed restart", async () => {
    const makeRes = () => {
      const out = { statusCode: 0, body: "" };
      return {
        out,
        res: {
          set statusCode(value: number) { out.statusCode = value; },
          get statusCode() { return out.statusCode; },
          setHeader: () => {},
          end: (chunk?: string) => { out.body = chunk ?? ""; },
        },
      };
    };
    const hub: { controller: HostReloader | null } = { controller: null };
    const config = {
      pkgRoot: process.cwd(),
      hostFacts: webFacts({ port: 10988, origin: "" }),
      getShellDirty: () => true,
      getBusySnapshot: () => ({ sessionsBusy: 0, jobsBusy: 0 }),
      reloadHub: hub,
    };
    const a = fakeChassis();
    await (hostReloaderPart as PartDefinition).mount(a.chassis, { workspaceDir: makeTemp(), homeDir: makeTemp(), config });
    const b = fakeChassis();
    await (hostReloaderPart as PartDefinition).mount(b.chassis, { workspaceDir: makeTemp(), homeDir: makeTemp(), config });
    expect(hub.controller).toBeTruthy();

    const tool = a.tools[0] as { execute: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> };
    await tool.execute({ mode: "restart", quietWindowSec: 0, countdownSec: 60 }, { role: "coordinator" });
    expect(hub.controller!.phase).toBe("armed");

    // A coordinator in workspace B must be able to see/cancel the same restart.
    const cancelRes = makeRes();
    const cancel = b.routeHandlers.get("/reload/cancel") as (ctx: unknown) => Promise<void>;
    await cancel({
      req: { method: "POST", headers: { host: "127.0.0.1:10988", "x-workbench-reload": "1" }, socket: { remoteAddress: "127.0.0.1" }, body: {} },
      res: cancelRes.res,
      url: new URL("http://127.0.0.1/"),
    });
    expect(cancelRes.out.statusCode).toBe(200);
    expect(hub.controller!.phase).toBe("idle");

    const stateRes = makeRes();
    const stateRoute = a.routeHandlers.get("/reload/state") as (ctx: unknown) => void;
    stateRoute({ req: { method: "GET" }, res: stateRes.res, url: new URL("http://127.0.0.1/") });
    expect(JSON.parse(stateRes.out.body)).toMatchObject({ phase: "idle" });
  });

  it("uses the loader's cross-workspace ticket aggregate for the idle verdict", () => {
    const controller = new HostReloader({
      workspaceDir: makeTemp(),
      homeDir: makeTemp(),
      config: { getTicketBusy: () => ({ inProgress: 2, inReview: 3 }) },
      chassis: { signal: new AbortController().signal, emit: () => {} },
    });
    expect(controller.busySnapshot()).toMatchObject({ inProgress: 2, inReview: 3 });
  });
});

describe("handoff contract", () => {
  it("round-trips without BOM and refuses completed / stale / malformed files", () => {
    const dir = makeTemp();
    const file = handoffPath(dir);
    const now = Date.parse("2026-12-05T00:00:00.000Z");
    writeRestartHandoff(file, {
      runId: "hr-1",
      phase: "starting",
      workspaceDir: dir,
      coordinatorSessionId: "sess-1",
      enableParts: ["python-runtime", "python-runtime"],
      requestedAt: new Date(now).toISOString(),
    });
    expect(readFileSync(file)[0]).toBe(0x7b);
    const read = readRestartHandoff(file);
    expect(read.data?.enableParts).toEqual(["python-runtime"]);
    expect(isRecoverableHandoff(read.data, now + 1000)).toEqual({ ok: true, reason: "pending" });
    expect(isRecoverableHandoff(read.data, now + 16 * 60 * 1000)).toMatchObject({ ok: false, reason: "stale" });

    markHandoffCompleted(file, new Date(now));
    const completed = readRestartHandoff(file);
    expect(completed.data?.phase).toBe("completed");
    expect(isRecoverableHandoff(completed.data, now + 1000)).toMatchObject({ ok: false, reason: "already-completed" });

    expect(isRecoverableHandoff({ ...read.data!, runId: "" } as never, now)).toMatchObject({ ok: false, reason: "no-run-id" });
    expect(isRecoverableHandoff(null, now)).toMatchObject({ ok: false, reason: "missing" });
  });

  it("preserves existing coordinatorSessionId when an unattached restart snapshot passes null", () => {
    const dir = makeTemp();
    const file = handoffPath(dir);
    writeRestartHandoff(file, {
      runId: "hr-1",
      phase: "starting",
      workspaceDir: dir,
      coordinatorSessionId: "sess-coord-keep",
      enableParts: [],
      requestedAt: new Date().toISOString(),
    });
    const patched = writeRestartHandoff(file, {
      runId: "hr-2",
      phase: "starting",
      workspaceDir: dir,
      coordinatorSessionId: null,
      enableParts: ["knowledge-vault"],
      requestedAt: new Date().toISOString(),
    });
    expect(patched.coordinatorSessionId).toBe("sess-coord-keep");
    expect(readRestartHandoff(file).data?.coordinatorSessionId).toBe("sess-coord-keep");
  });
});

describe("scripts/silent-restart.ps1", () => {
  const basePlan = () => ({
    kind: "web",
    execPath: process.execPath,
    args: ["dsh", "web", "--profile", "wb-t0012", "--port", "12345", "--no-open"],
    cwd: process.cwd(),
    pid: 999999,
    electron: false,
    origin: "",
    port: 12345,
    profile: "test",
  });

  function runPs1(plan: Record<string, unknown>, ownerPid = 999999) {
    const dir = makeTemp();
    mkdirSync(join(dir, "home"), { recursive: true });
    const planFile = join(dir, "launch-plan.json");
    const handoffFile = join(dir, "home", "restart-handoff.json");
    writeFileSync(planFile, `${JSON.stringify({ ...plan, scriptPath: SCRIPT, createdAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
    const result = spawnSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      SCRIPT,
      "-PlanPath",
      planFile,
      "-HandoffPath",
      handoffFile,
      "-OwnerPid",
      String(ownerPid),
      "-DryRun",
    ], { encoding: "utf8", windowsHide: true });
    return {
      status: result.status,
      stdout: String(result.stdout ?? ""),
      preview: `${handoffFile}.preview.json`,
      handoff: handoffFile,
    };
  }

  it("validates and previews under -DryRun without touching the real handoff", () => {
    const run = runPs1(basePlan());
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('"dryRun":true');
    expect(existsSync(run.preview)).toBe(true);
    expect(readFileSync(run.preview)[0]).not.toBe(0xef);
    expect(existsSync(run.handoff)).toBe(false);
  }, 30_000);

  it("refuses a path where --port or --profile belongs, and refuses out-of-range ports", () => {
    const pathPort = runPs1({ ...basePlan(), args: ["dsh", "web", "--port", join(process.cwd(), "10988"), "--profile", "wb-t0012"] });
    expect(pathPort.status).not.toBe(0);
    expect(pathPort.stdout).toContain("--port");
    expect(existsSync(pathPort.preview)).toBe(false);

    const pathProfile = runPs1({ ...basePlan(), args: ["dsh", "web", "--profile", join(process.cwd(), "wb-t0012"), "--port", "12345"] });
    expect(pathProfile.status).not.toBe(0);
    expect(pathProfile.stdout).toContain("--profile");
    expect(existsSync(pathProfile.preview)).toBe(false);

    for (const bad of ["0", "70000", "abc", "--port=1e4"]) {
      const args = bad.startsWith("--port=") ? ["dsh", "web", bad, "--profile", "wb-t0012"] : ["dsh", "web", "--port", bad, "--profile", "wb-t0012"];
      const run = runPs1({ ...basePlan(), args });
      expect(run.status, `port=${bad}`).not.toBe(0);
      expect(run.stdout).toContain("--port");
      expect(existsSync(run.preview), `port=${bad}`).toBe(false);
    }
  }, 60_000);

  it("previews an official desktop GUI plan with wouldKillRootPid and zero worker args", () => {
    const run = runPs1({ ...basePlan(), kind: "electron", args: [], port: null, origin: "", env: { ELECTRON_RUN_AS_NODE: null } });
    expect(run.status).toBe(0);
    const preview = JSON.parse(readFileSync(run.preview, "utf8")) as Record<string, unknown>;
    expect(preview).toMatchObject({
      kind: "electron",
      cliInsideElectron: false,
      wouldKillRootPid: 999999,
      args: [],
    });
    expect(preview.args).toEqual([]);

    // A GUI plan carrying UtilityProcess internals must be refused, never previewed.
    const bad = runPs1({ ...basePlan(), kind: "electron", args: ["--expose-internals", "host.js"], port: null, origin: "" });
    expect(bad.status).not.toBe(0);
    expect(bad.stdout).toContain("electron GUI");
    expect(existsSync(bad.preview)).toBe(false);
  }, 30_000);

  it("previews a CLI-inside-Electron plan with cliInsideElectron and verbatim args", () => {
    const cliEntry =
      "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar\\node_modules\\@deepseek-ai\\dsh\\lib\\cli.js";
    const args = ["--expose-internals", cliEntry, "--profile", "wb-t0012", "--port", "12345", "--no-open"];
    const run = runPs1({ ...basePlan(), cliInsideElectron: true, env: { ELECTRON_RUN_AS_NODE: "1" }, args });
    expect(run.status).toBe(0);
    const preview = JSON.parse(readFileSync(run.preview, "utf8")) as Record<string, unknown>;
    expect(preview).toMatchObject({ kind: "web", cliInsideElectron: true, args });
  }, 30_000);
});

describe("isolated real-restart recipe (no live DSH involved)", () => {
  it("kills and relaunches a disposable fake host end-to-end", () => {
    const run = spawnSync(process.execPath, ["scripts/restart-selftest.mjs"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
    });
    expect(run.status, `${String(run.stdout ?? "")}\n${String(run.stderr ?? "")}`).toBe(0);
    expect(String(run.stdout)).toContain('"ok":true');
  }, 120_000);
});
