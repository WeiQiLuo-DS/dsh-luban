import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntimeDriver, RoleProvider, TimelineEvent, TimelineReaderWriter } from "../../core/contracts.ts";
import {
  BUILTIN_DRIVER_ID,
  OffPeakGate,
  SessionOrchestrator,
  evaluateRoleGate,
  fetchLiveOffPeakData,
  matchLiveSchedule,
  parseDeepSeekPricingHtml,
  parseHolidayPayload,
  type OffPeakLiveCache,
} from "./index.ts";

const roots: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wb-offpeak-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTimeline(): TimelineReaderWriter {
  const events: TimelineEvent[] = [];
  return {
    append(input) {
      const ev: TimelineEvent = { ...input, id: `ev-${events.length + 1}`, seq: events.length + 1, recordedAt: new Date().toISOString(), validFrom: new Date().toISOString() };
      events.push(ev);
      return ev;
    },
    readAll: () => events,
    readSince: (seq) => events.filter((e) => e.seq > seq),
  };
}

function makeWorkerRole(provider = "deepseek-account", model = "deepseek-flash"): RoleProvider {
  return {
    id: "worker.dev",
    category: "worker",
    name: "开发执行",
    icon: "🛠",
    color: "#7b61ff",
    promptInjection: "执行测试任务",
    tools: {},
    runtime: { driver: BUILTIN_DRIVER_ID, model: { provider, model }, isolation: "none" },
    rules: [],
    qaHint: "",
  };
}

function makeTicketFiles(ticketsRoot: string, column: "backlog" | "in-progress" | "in-review", ticketId: string, metaExtra: Record<string, unknown> = {}): void {
  const dir = join(ticketsRoot, column, ticketId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `# ${ticketId}\n`, "utf8");
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ ticketId, nodeId: "n1", title: ticketId, roleId: "worker.dev", actor: "coordinator", createdAt: new Date().toISOString(), ticketPath: `.workbench/tickets/${column}/${ticketId}/ticket.md`, ...metaExtra }), "utf8");
}

const SAMPLE_HTML = `<div><p>说明：(2) 空闲时段价格为高峰时段价格的一半。北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段；其余时段，包括周末及中国法定节假日全天均为空闲时段。</p></div>`;
const SAMPLE_HOLIDAY = { year: 2026, days: [{ date: "2026-10-01", isOffDay: true }, { date: "2026-10-10", isOffDay: false }] };

describe("role-aware live real-time off-peak gate", () => {
  it("parses official DeepSeek pricing HTML and statutory holiday JSON without hardcoded dates", async () => {
    const sched = parseDeepSeekPricingHtml(SAMPLE_HTML, "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/", "2026-12-09T00:00:00Z");
    expect(sched).not.toBeNull();
    expect(sched?.windows.map((w) => w.label)).toEqual(["09:00-12:00", "14:00-18:00"]);
    expect(sched?.offPeakMultiplier).toBe(0.5);
    expect(sched?.holidaysOffPeak).toBe(true);
    expect(sched?.weekendsOffPeak).toBe(true);
    expect(parseDeepSeekPricingHtml("<html><body>no pricing rules</body></html>", "https://x", "2026-12-09T00:00:00Z")).toBeNull();

    const cal1 = parseHolidayPayload(SAMPLE_HOLIDAY, 2026, "https://cdn", "2026-12-09T00:00:00Z");
    expect(cal1?.holidays).toEqual(["2026-10-01"]);
    expect(cal1?.adjustedWorkdays).toEqual(["2026-10-10"]);

    const cal2 = parseHolidayPayload({ code: 0, holiday: { "01-01": { date: "2026-01-01", holiday: true }, "02-14": { date: "2026-02-14", holiday: false } } }, 2026, "https://timor", "2026-12-09T00:00:00Z");
    expect(cal2?.holidays).toEqual(["2026-01-01"]);
    expect(cal2?.adjustedWorkdays).toEqual(["2026-02-14"]);

    const dshRoot = tempDir();
    const fakeFetch = (async (url: string) => {
      if (url.includes("pricing")) return { ok: true, status: 200, text: async () => SAMPLE_HTML };
      return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE_HOLIDAY) };
    }) as unknown as typeof fetch;
    const live = await fetchLiveOffPeakData({ dshRoot, years: [2026], fetchFn: fakeFetch });
    expect(live.schedules).toHaveLength(1);
    expect(live.holidaysByYear["2026"]?.holidays).toEqual(["2026-10-01"]);
    expect(existsSync(join(dshRoot, "workbench-v2", "offpeak-live-cache.json"))).toBe(true);
  });

  it("evaluates peak/holiday/weekend/adjusted-workday/buffer and fails closed when cache is missing", () => {
    const sched = parseDeepSeekPricingHtml(SAMPLE_HTML, "https://ds", "2026-12-09T00:00:00Z")!;
    const cal = parseHolidayPayload(SAMPLE_HOLIDAY, 2026, "https://cal", "2026-12-09T00:00:00Z")!;
    const cache: OffPeakLiveCache = { fetchedAt: "2026-12-09T00:00:00Z", schedules: [sched], holidaysByYear: { "2026": cal }, errors: [] };
    const cfg = { mode: "new-only" as const, checkpointMinutes: 5, stopMinutes: 1, startBufferSec: 5 };
    const ds = { provider: "deepseek-account", model: "deepseek-flash" };
    const acp = { provider: "external-agy", model: "gemini-4-neon-xhigh" };

    // Fail-closed when live cache is null: DeepSeek held, ACP model open!
    expect(evaluateRoleGate(Date.parse("2026-12-09T10:30:00+08:00"), ds, null, cfg)).toMatchObject({ status: "unavailable", canDispatch: false });
    expect(evaluateRoleGate(Date.parse("2026-12-09T10:30:00+08:00"), acp, null, cfg)).toMatchObject({ status: "flat", canDispatch: true });

    // Weekday peak vs off-peak + 5s buffer
    expect(evaluateRoleGate(Date.parse("2026-12-09T10:30:00+08:00"), ds, cache, cfg)).toMatchObject({ status: "peak", canDispatch: false });
    expect(evaluateRoleGate(Date.parse("2026-12-09T12:00:02+08:00"), ds, cache, cfg)).toMatchObject({ status: "buffer", canDispatch: false });
    expect(evaluateRoleGate(Date.parse("2026-12-09T12:00:06+08:00"), ds, cache, cfg)).toMatchObject({ status: "offpeak", canDispatch: true });

    // Live statutory holiday (2026-10-01 Thursday) -> offpeak; Saturday 2026-10-10 adjusted workday at 10:30 -> peak; normal Saturday 2026-12-12 -> offpeak
    expect(evaluateRoleGate(Date.parse("2026-10-01T10:30:00+08:00"), ds, cache, cfg)).toMatchObject({ status: "offpeak", canDispatch: true });
    expect(evaluateRoleGate(Date.parse("2026-10-10T10:30:00+08:00"), ds, cache, cfg)).toMatchObject({ status: "peak", canDispatch: false });
    expect(evaluateRoleGate(Date.parse("2026-12-12T10:30:00+08:00"), ds, cache, cfg)).toMatchObject({ status: "offpeak", canDispatch: true });

    // Empty host default model falls back to schedules[0] when providerPattern doesn't match "deepseek-host"
    const customSched = { ...sched, providerPattern: "^custom-provider$" };
    expect(matchLiveSchedule(undefined, [customSched])).toEqual(customSched);
    expect(matchLiveSchedule({ provider: "external-agy", model: "gemini" }, [customSched])).toBeUndefined();
  });

  it("defers peak DeepSeek backlog tickets, allows urgent bypass, and checkpoints/stops only in-progress workers before peak", async () => {
    const ws = tempDir();
    const dshRoot = tempDir();
    const ticketsRoot = join(ws, ".workbench", "tickets");
    const sched = parseDeepSeekPricingHtml(SAMPLE_HTML, "https://ds", "2026-12-09T00:00:00Z")!;
    const cal = parseHolidayPayload(SAMPLE_HOLIDAY, 2026, "https://cal", "2026-12-09T00:00:00Z")!;
    const wbDir = join(dshRoot, "workbench-v2");
    mkdirSync(wbDir, { recursive: true });
    writeFileSync(join(wbDir, "offpeak-live-cache.json"), JSON.stringify({ fetchedAt: "2026-12-09T00:00:00Z", schedules: [sched], holidaysByYear: { "2026": cal }, errors: [] }));

    let nowMs = Date.parse("2026-12-09T15:00:00+08:00"); // peak hour
    const sent: Array<{ sessionId: string; content: string; mode?: string }> = [];
    const stopped: string[] = [];
    let seq = 0;
    const driver: AgentRuntimeDriver = {
      id: BUILTIN_DRIVER_ID,
      name: "Fake",
      isAvailable: () => true,
      spawn: async ({ roleId }) => ({ sessionId: `sess-${roleId}-${++seq}`, driverId: BUILTIN_DRIVER_ID, roleId }),
      send: async (sessionId, content, mode) => { sent.push({ sessionId, content, mode }); return { accepted: true }; },
      stop: async (sessionId) => { stopped.push(sessionId); },
    };

    const timeline = makeTimeline();
    const roles = [makeWorkerRole("deepseek-account", "deepseek-flash")];
    const orch = new SessionOrchestrator({ workspaceDir: ws, config: { ticketsRoot, maxConcurrentWorkers: 4 }, timeline, getRoles: () => roles, registerRuntime: () => {}, getRuntimes: () => [driver] });
    const fakeFetch = (async (url: string) => {
      if (url.includes("pricing")) return { ok: true, status: 200, text: async () => SAMPLE_HTML };
      return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE_HOLIDAY) };
    }) as unknown as typeof fetch;
    const gate = new OffPeakGate({
      workspaceDir: ws,
      dshRoot,
      ticketsRoot,
      workerRoleId: "worker.dev",
      getRoleModel: () => ({ provider: "deepseek-account", model: "deepseek-flash" }),
      getActiveWorkers: () => orch.listActiveWorkers(),
      steerWorker: (sid, rid, msg) => orch.steerWorkerSession(sid, rid, msg),
      stopWorkerForOffPeak: (sid, rid, tid) => orch.pauseWorkerTicketForOffPeak(sid, rid, tid),
      onWakeSync: () => orch.sync(),
      timeline,
      nowFn: () => nowMs,
      fetchFn: fakeFetch,
    });
    orch.setOffPeakGate(gate);
    await gate.configure({ mode: "checkpoint", checkpointMinutes: 5, stopMinutes: 1, startBufferSec: 5 });

    makeTicketFiles(ticketsRoot, "backlog", "T-0001");
    makeTicketFiles(ticketsRoot, "backlog", "T-0002", { urgent: true });
    const ensureRes = await orch.ensure({ sessionId: "coord-1" });
    // T-0002 urgent dispatches immediately during peak; T-0001 stays deferred in backlog
    expect(ensureRes.spawned.map((s) => s.activeTicketId)).toEqual(["T-0002"]);
    expect(existsSync(join(ticketsRoot, "backlog", "T-0001"))).toBe(true);
    expect(existsSync(join(ticketsRoot, "in-progress", "T-0002"))).toBe(true);

    // Exempt T-0001 -> moves to in-progress immediately
    const route = gate.createRouteHandler();
    let routeStatus = 0;
    let routeJson: Record<string, unknown> = {};
    await route({
      req: { method: "POST", body: { action: "exempt", ticketId: "T-0001", urgent: true } },
      res: { statusCode: 200, end: (b?: string) => { routeStatus = 200; routeJson = JSON.parse(b || "{}"); } },
      url: new URL("http://127.0.0.1/api/workbench-v2/offpeak"),
    });
    expect(routeStatus).toBe(200);
    expect(routeJson.urgent).toBe(true);
    expect(existsSync(join(ticketsRoot, "in-progress", "T-0001"))).toBe(true);

    // Switch to 13:56 (4 min before 14:00 peak) and add non-urgent T-0003 in-progress + T-0004 already in-review
    nowMs = Date.parse("2026-12-09T13:56:00+08:00");
    await orch.sync();
    makeTicketFiles(ticketsRoot, "backlog", "T-0003");
    await orch.sync();
    expect(existsSync(join(ticketsRoot, "in-progress", "T-0003"))).toBe(true);
    makeTicketFiles(ticketsRoot, "in-review", "T-0004");
    writeFileSync(join(ticketsRoot, "in-review", "T-0004", "usage-guide.md"), "# guide\n", "utf8");
    // Run pre-peak steer: notifies only non-urgent T-0003 once (skips urgent T-0001/T-0002 and in-review T-0004)
    const steered = await gate.runCheckpointSteer();
    expect(steered).toEqual(["T-0003"]);
    expect(await gate.runCheckpointSteer()).toEqual([]);

    // Run pre-peak stop: stops T-0003, moves back to backlog with reuseFrom: T-0003; skips urgent & in-review
    const stoppedTickets = await gate.runPeakStop();
    expect(stoppedTickets).toEqual(["T-0003"]);
    expect(existsSync(join(ticketsRoot, "backlog", "T-0003"))).toBe(true);
    expect(existsSync(join(ticketsRoot, "in-review", "T-0004"))).toBe(true);
    const meta3 = JSON.parse(readFileSync(join(ticketsRoot, "backlog", "T-0003", "meta.json"), "utf8"));
    expect(meta3.reuseFrom).toBe("T-0003");
    expect(meta3.offpeakPaused).toBe(true);
    expect(stopped.length).toBe(1);

    // Advance into off-peak (+6s buffer after 18:00): T-0003 resumes back into in-progress reusing warm worker session
    nowMs = Date.parse("2026-12-09T18:00:06+08:00");
    const resumed = await orch.sync();
    expect(resumed.notified).toContain("T-0003");
    expect(existsSync(join(ticketsRoot, "in-progress", "T-0003"))).toBe(true);

    gate.dispose();
    orch.dispose();
  });

  it("evaluates overnight cross-midnight weekday windows accurately (e.g. Friday 22:00 -> Saturday 00:15)", () => {
    const baseSched = parseDeepSeekPricingHtml(SAMPLE_HTML, "https://ds", "2026-12-09T00:00:00Z")!;
    const overnightSched = {
      ...baseSched,
      windows: [{ startMin: 22 * 60, endMin: 2 * 60, label: "22:00-02:00" }],
    };
    const cal = parseHolidayPayload(SAMPLE_HOLIDAY, 2026, "https://cal", "2026-12-09T00:00:00Z")!;
    const cache: OffPeakLiveCache = { fetchedAt: "2026-12-09T00:00:00Z", schedules: [overnightSched], holidaysByYear: { "2026": cal }, errors: [] };
    const cfg = { mode: "new-only" as const, checkpointMinutes: 5, stopMinutes: 1, startBufferSec: 5 };
    const ds = { provider: "deepseek-account", model: "deepseek-flash" };

    // Friday 2026-12-11 22:30 -> peak; Saturday 2026-12-12 00:15 (trailing Friday window) -> peak;
    // Saturday 2026-12-12 02:01 -> offpeak; Monday 2026-12-14 00:15 (trailing Sunday) -> offpeak!
    expect(evaluateRoleGate(Date.parse("2026-12-11T22:30:00+08:00"), ds, cache, cfg)).toMatchObject({ status: "peak", canDispatch: false });
    expect(evaluateRoleGate(Date.parse("2026-12-12T00:15:00+08:00"), ds, cache, cfg)).toMatchObject({ status: "peak", canDispatch: false });
    expect(evaluateRoleGate(Date.parse("2026-12-12T02:01:00+08:00"), ds, cache, cfg)).toMatchObject({ status: "offpeak", canDispatch: true });
    expect(evaluateRoleGate(Date.parse("2026-12-14T00:15:00+08:00"), ds, cache, cfg)).toMatchObject({ status: "offpeak", canDispatch: true });
  });
});
