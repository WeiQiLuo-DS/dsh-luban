import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KernelRuntime, TimelineEvent } from "../../core/contracts.ts";
import { createKernel } from "../../core/kernel.ts";
import { TimelineStore } from "../../core/timeline.ts";
import {
  BlueprintStore,
  TicketBoard,
  blueprintBoardPart,
  compileWorkerPacket,
  type BlueprintNode,
  type TicketMeta,
} from "./index.ts";

const tempDirs: string[] = [];
const kernels: KernelRuntime[] = [];

const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wb-blueprint-"));
  tempDirs.push(dir);
  return dir;
};

const makeKernel = async (dir: string): Promise<KernelRuntime> => {
  const kernel = await createKernel({
    workspaceDir: dir,
    timelinePath: join(dir, "timeline.jsonl"),
    parts: [blueprintBoardPart],
  });
  kernels.push(kernel);
  return kernel;
};

const NODE: BlueprintNode = {
  id: "auth",
  title: "Token authentication",
  form: "Mount a /login route in core/http.ts and render the form in the auth panel.",
  scenario: "A returning user signs in once, then refreshes the page without being logged out.",
  capability: "Issue a short-lived access token and a rotating refresh token, rejecting replayed tokens.",
};

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

afterEach(async () => {
  while (kernels.length > 0) await kernels.pop()!.dispose();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("blueprint truth", () => {
  it("migrates a scratchpad draft into the blueprint and closes it with a decision", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);

    const draft = (await kernel.handleTool(
      "wb_plan",
      { action: "draft", topic: "auth", summary: "Use short-lived tokens" },
      { actor: "coordinator" },
    )) as TimelineEvent;
    expect(draft).toMatchObject({ kind: "draft", topic: "auth", summary: "Use short-lived tokens", seq: 1 });

    const result = (await kernel.handleTool(
      "wb_plan",
      { action: "commit", draftId: draft.id, node: NODE, whyChanged: "User approved token auth" },
      { actor: "coordinator" },
    )) as { event: TimelineEvent };
    expect(result.event).toMatchObject({
      kind: "decision",
      topic: NODE.id,
      supersedes: draft.id,
      whyChanged: "User approved token auth",
    });

    const blueprint = readJson<{ nodes: BlueprintNode[] }>(join(dir, ".workbench", "blueprint.json"));
    expect(blueprint.nodes).toEqual([NODE]);
    expect(blueprint.nodes[0]).not.toHaveProperty("status");
    expect(kernel.getChassis().timeline.readAll().map((event) => event.kind)).toEqual([
      "draft",
      "decision",
    ]);
  });

  it("requires id, title, and at least one description while allowing summary-only nodes and never persisting status", () => {
    const dir = makeTemp();
    const store = new BlueprintStore(join(dir, "blueprint.json"));

    expect(() => store.addNode({ id: "   ", title: "X", summary: "ok" } as BlueprintNode)).toThrow("id");
    expect(() => store.addNode({ id: "x", title: "   ", summary: "ok" } as BlueprintNode)).toThrow("title");
    expect(() => store.addNode({ id: "x", title: "X" } as BlueprintNode)).toThrow(/描述/);
    expect(store.load().nodes).toEqual([]);
    expect(existsSync(join(dir, "blueprint.json"))).toBe(false);

    store.addNode({ ...NODE, status: "done" } as BlueprintNode);
    const raw = readFileSync(join(dir, "blueprint.json"), "utf8");
    expect(raw).not.toContain('"status"');
    expect(store.getNode(NODE.id)).toEqual(NODE);

    store.addNode({ id: "human-sec", title: "Human Section", summary: "Clean plain-language final state." });
    expect(store.getNode("human-sec")).toEqual({
      id: "human-sec",
      title: "Human Section",
      summary: "Clean plain-language final state.",
    });
    expect(new BlueprintStore(join(dir, ".workbench", "blueprint.json")).workspaceDir).toBe(resolve(dir));
  });

  it("refuses a decision when all descriptions are missing and leaves the timeline untouched", () => {
    const dir = makeTemp();
    const store = new BlueprintStore(dir);
    const timeline = new TimelineStore(join(dir, "timeline.jsonl"));

    expect(() =>
      store.commitDraft(timeline, {
        node: { id: "auth", title: "Token auth", summary: "  ", form: "", scenario: "", capability: "" },
        whyChanged: "Broken",
        actor: "coordinator",
      }),
    ).toThrow(/描述/);
    expect(timeline.readAll()).toEqual([]);
  });
});

describe("prototype preview and /preview route", () => {
  it("registers versions, validates file existence, switches the current one, and approves the final one", () => {
    const dir = makeTemp();
    mkdirSync(join(dir, ".workbench", "preview", "v1"), { recursive: true });
    mkdirSync(join(dir, ".workbench", "preview", "v2"), { recursive: true });
    writeFileSync(join(dir, ".workbench", "preview", "v1", "index.html"), "<h1>v1</h1>", "utf8");
    writeFileSync(join(dir, ".workbench", "preview", "v2", "index.html"), "<h1>v2</h1>", "utf8");
    const store = new BlueprintStore(dir);

    expect(() => store.managePreview({ op: "register", versionId: "missing", filePath: ".workbench/preview/missing.html" })).toThrow(/不存在/);
    expect(() => store.managePreview({ op: "register", versionId: "escape", filePath: "../../etc/passwd" })).toThrow(/越出/);

    store.managePreview({ op: "register", versionId: "v1", filePath: ".workbench/preview/v1/index.html", label: "Sketch" });
    store.managePreview({ op: "register", versionId: "v2", filePath: ".workbench/preview/v2/index.html", label: "Final" });
    expect(store.loadPreview().currentVersionId).toBeNull();

    const switched = store.managePreview({ op: "switch", versionId: "v2" });
    expect(switched.currentVersionId).toBe("v2");
    expect(switched.approvedVersionId).toBeNull();

    const approved = store.managePreview({ op: "approve", versionId: "v2" });
    expect(approved.currentVersionId).toBe("v2");
    expect(approved.approvedVersionId).toBe("v2");
    expect(approved.versions[1]).toMatchObject({
      versionId: "v2",
      filePath: ".workbench/preview/v2/index.html",
      label: "Final",
    });
    expect(approved.versions[1].approvedAt).toBeTruthy();

    expect(() => store.managePreview({ op: "switch", versionId: "ghost" })).toThrow(/ghost/);
  });

  it("serves preview HTML and relative static assets while rejecting traversal with 403", async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, ".workbench", "preview", "v1", "assets"), { recursive: true });
    writeFileSync(join(dir, ".workbench", "preview", "v1", "index.html"), "<link rel='stylesheet' href='assets/app.css'>", "utf8");
    writeFileSync(join(dir, ".workbench", "preview", "v1", "assets", "app.css"), "body{color:#111}", "utf8");

    const kernel = await makeKernel(dir);
    await kernel.handleTool(
      "wb_plan",
      { action: "preview", op: "register", versionId: "v1", filePath: ".workbench/preview/v1/index.html", label: "初版" },
      { actor: "coordinator" },
    );
    await kernel.handleTool("wb_plan", { action: "preview", op: "approve", versionId: "v1" }, { actor: "coordinator" });

    const previewRoute = kernel.getChassis().getRoutes!().find((r) => r.suffix === "/preview")!;
    expect(previewRoute.kind).toBe("prefix");
    const callRoute = async (rawUrl: string) => {
      const chunks: Array<Buffer | string> = [];
      const headers: Record<string, string> = {};
      const res = {
        statusCode: 0,
        setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
        end: (b?: Buffer | string) => { if (b) chunks.push(b); },
      };
      await previewRoute.handler({ req: { method: "GET", url: rawUrl }, res, url: new URL(`http://127.0.0.1${rawUrl}`) });
      return {
        status: res.statusCode,
        headers,
        body: Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))).toString("utf8"),
      };
    };

    const htmlRes = await callRoute("/api/workbench-v2/preview?versionId=v1");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers["content-type"]).toContain("text/html");
    expect(htmlRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(htmlRes.headers["content-security-policy"]).toBeUndefined();
    expect(htmlRes.body).not.toContain("__wbCursorQuery");
    expect(htmlRes.body).toBe("<link rel='stylesheet' href='assets/app.css'>");

    const cssViaQuery = await callRoute("/api/workbench-v2/preview?versionId=v1&asset=assets/app.css");
    expect(cssViaQuery.status).toBe(200);
    expect(cssViaQuery.headers["content-type"]).toContain("text/css");
    expect(cssViaQuery.headers["content-security-policy"]).toBeUndefined();
    expect(cssViaQuery.body).not.toContain("__wbCursorQuery");
    expect(cssViaQuery.body).toContain("color:#111");

    const cssViaPath = await callRoute("/api/workbench-v2/preview/v1/assets/app.css");
    expect(cssViaPath.status).toBe(200);
    expect(cssViaPath.body).toContain("color:#111");

    const escapeAsset = await callRoute("/api/workbench-v2/preview?versionId=v1&asset=../../blueprint.json");
    expect(escapeAsset.status).toBe(403);

    const escapePath = await callRoute("/api/workbench-v2/preview/v1/..%2F..%2Fetc%2Fpasswd");
    expect(escapePath.status).toBe(403);
  });
});

describe("zero-translation dispatch", () => {
  it("writes four-directory tickets, stores reuseFrom, and emits ticket.dispatched without fake drafts", async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, ".workbench", "preview", "v1"), { recursive: true });
    writeFileSync(join(dir, ".workbench", "preview", "v1", "index.html"), "<h1>Wireframe</h1>", "utf8");
    const store = new BlueprintStore(dir);
    store.addNode(NODE);
    store.managePreview({ op: "register", versionId: "v1", filePath: ".workbench/preview/v1/index.html", label: "Wireframe" });
    store.managePreview({ op: "approve", versionId: "v1" });
    const kernel = await makeKernel(dir);

    const received: Array<{ event: string; payload: Record<string, unknown> }> = [];
    for (const event of ["ticket.dispatched", "ticket.draft.field", "agent.cursor"]) {
      kernel.getChassis().on(event, (payload) =>
        received.push({ event, payload: payload as Record<string, unknown> }),
      );
    }

    const result = (await kernel.handleTool(
      "wb_ticket",
      { action: "dispatch", nodeId: NODE.id, roleId: "worker.dev", extraNote: "Use Node 24.", reuseFrom: "last" },
      { actor: "coordinator" },
    )) as TicketMeta & { dir: string };
    expect(result.ticketId).toMatch(/^T-\d{4}$/);
    expect(result.nodeId).toBe(NODE.id);
    expect(result.reuseFrom).toBe("last");

    const ticketDir = join(dir, ".workbench", "tickets", "backlog", result.ticketId);
    expect(existsSync(join(ticketDir, "meta.json"))).toBe(true);
    const markdown = readFileSync(join(ticketDir, "ticket.md"), "utf8");
    expect(markdown).toBe(
      compileWorkerPacket({
        node: NODE,
        roleId: "worker.dev",
        previewRef: {
          versionId: "v1",
          filePath: ".workbench/preview/v1/index.html",
          label: "Wireframe",
          approved: true,
        },
        extraNote: "Use Node 24.",
      }),
    );

    const meta = readJson<TicketMeta & { status?: string }>(join(ticketDir, "meta.json"));
    expect(meta).toMatchObject({ ticketId: result.ticketId, nodeId: NODE.id, roleId: "worker.dev", reuseFrom: "last" });
    expect(meta).not.toHaveProperty("status");

    // No fake streaming draft fields or cursor events
    expect(received.filter((entry) => entry.event === "ticket.draft.field")).toHaveLength(0);
    expect(received.filter((entry) => entry.event === "agent.cursor")).toHaveLength(0);
    const dispatched = received.filter((entry) => entry.event === "ticket.dispatched");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].payload).toMatchObject({ ticketId: result.ticketId, reuseFrom: "last" });
  });

  it("throws for an unknown blueprint node and never invents a ticket", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    await expect(
      kernel.handleTool("wb_ticket", { action: "dispatch", nodeId: "ghost", roleId: "worker.dev" }),
    ).rejects.toThrow(/ghost/);
    expect(existsSync(join(dir, ".workbench", "tickets"))).toBe(false);
  });

  it("supports direct TicketBoard dispatch, updateMeta, and quick without a kernel", () => {
    const dir = makeTemp();
    const store = new BlueprintStore(dir);
    store.addNode(NODE);
    const timeline = new TimelineStore(join(dir, "timeline.jsonl"));
    const emitted: string[] = [];
    const board = new TicketBoard({
      workspaceDir: dir,
      blueprint: store,
      timeline,
      emit: (event) => emitted.push(event),
    });
    const ticket = board.dispatch({ nodeId: NODE.id, roleId: "worker.dev", actor: "coordinator", reuseFrom: "T-0000" });
    expect(ticket.ticketId).toBe("T-0001");
    expect(emitted).toEqual(["ticket.dispatched"]);

    const updated = board.updateMeta("T-0001", { slotId: "slot-1", branch: "worktree/T-0001", workerSessionId: "s-1" });
    expect(updated).toMatchObject({ slotId: "slot-1", branch: "worktree/T-0001", workerSessionId: "s-1" });

    const quick = board.quick({ title: "Quick fix", goal: "Fix CSS", reuseFrom: "T-0001" });
    expect(quick.reuseFrom).toBe("T-0001");
    expect(emitted).toEqual(["ticket.dispatched", "ticket.dispatched"]);
  });
});

describe("live intervention, submission, and rework", () => {
  const seed = async (dir: string) => {
    const store = new BlueprintStore(dir);
    store.addNode(NODE);
    const kernel = await makeKernel(dir);
    const ticket = (await kernel.handleTool(
      "wb_ticket",
      { action: "dispatch", nodeId: NODE.id, roleId: "worker.dev" },
      { actor: "coordinator" },
    )) as TicketMeta;
    return { kernel, ticket };
  };

  it("appends exact words and reports honest delivery receipt on ticket.intervene", async () => {
    const dir = makeTemp();
    const { kernel, ticket } = await seed(dir);
    const events: unknown[] = [];
    kernel.getChassis().on("ticket.intervene", (payload) => events.push(payload));

    const undelivered = (await kernel.handleTool(
      "wb_ticket",
      { action: "intervene", ticketId: ticket.ticketId, text: "Also rotate refresh tokens." },
      { actor: "coordinator" },
    )) as { at: string; delivered: boolean; reason?: string };
    expect(undelivered.delivered).toBe(false);
    expect(undelivered.reason).toContain("当前无运行中执行代理");

    const file = join(dir, ".workbench", "tickets", "backlog", ticket.ticketId, "ticket.md");
    expect(readFileSync(file, "utf8")).toContain(`[用户追加 | ${undelivered.at}] Also rotate refresh tokens.`);
    expect(events).toHaveLength(1);

    // Register a live ack responder
    kernel.getChassis().on("ticket.intervene", (payload) => {
      const ack = (payload as { ack?: (r: unknown) => void }).ack;
      ack?.(Promise.resolve({ delivered: true, sessionId: "worker-slot-1" }));
    });
    const delivered = (await kernel.handleTool(
      "wb_ticket",
      { action: "intervene", ticketId: ticket.ticketId, text: "Keep the old login route." },
      { actor: "coordinator" },
    )) as { delivered: boolean; sessionId?: string };
    expect(delivered).toMatchObject({ delivered: true, sessionId: "worker-slot-1" });

    await expect(
      kernel.handleTool("wb_ticket", { action: "intervene", ticketId: ticket.ticketId, text: "  " }),
    ).rejects.toThrow(/text/);
  });

  it("submits through wb_submit (emitting ticket.submitted) and reworks (emitting ticket.reworked)", async () => {
    const dir = makeTemp();
    const { kernel, ticket } = await seed(dir);
    const id = ticket.ticketId;
    const events: string[] = [];
    kernel.getChassis().on("ticket.submitted", () => events.push("ticket.submitted"));
    kernel.getChassis().on("ticket.reworked", () => events.push("ticket.reworked"));

    const started = (await kernel.handleTool(
      "wb_ticket",
      { action: "start", ticketId: id },
      { actor: "coordinator" },
    )) as { column: string };
    expect(started.column).toBe("in-progress");

    const usageGuide = "# Usage\n\nRun `npm run test` and open /login.";
    const submitted = (await kernel.handleTool(
      "wb_submit",
      { ticketId: id, usageGuide },
      { actor: "worker.dev" },
    )) as { column: string; usageGuidePath: string };
    expect(submitted.column).toBe("in-review");
    expect(submitted.usageGuidePath).toBe(`.workbench/tickets/in-review/${id}/usage-guide.md`);
    expect(events).toEqual(["ticket.submitted"]);

    const reworked = (await kernel.handleTool(
      "wb_ticket",
      { action: "rework", ticketId: id, reason: "Missing refresh-token replay test" },
      { actor: "coordinator" },
    )) as { ticketId: string; column: string };
    expect(reworked.ticketId).toBe(id);
    expect(reworked.column).toBe("in-progress");
    expect(events).toEqual(["ticket.submitted", "ticket.reworked"]);

    await expect(
      kernel.handleTool("wb_submit", { ticketId: id, usageGuide: "   " }),
    ).rejects.toThrow(/usageGuide/);
  });
});

describe("four-column snapshot", () => {
  it("derives columns and node progress from the four directories on every read", async () => {
    const dir = makeTemp();
    const store = new BlueprintStore(dir);
    store.addNode(NODE);
    const kernel = await makeKernel(dir);
    const dispatch = async (): Promise<string> => {
      const ticket = (await kernel.handleTool(
        "wb_ticket",
        { action: "dispatch", nodeId: NODE.id, roleId: "worker.dev" },
        { actor: "coordinator" },
      )) as TicketMeta;
      return ticket.ticketId;
    };

    const a = await dispatch();
    const b = await dispatch();
    const c = await dispatch();
    const d = await dispatch();

    await kernel.handleTool("wb_ticket", { action: "start", ticketId: b }, { actor: "coordinator" });
    await kernel.handleTool("wb_ticket", { action: "start", ticketId: c }, { actor: "coordinator" });
    await kernel.handleTool("wb_submit", { ticketId: c, usageGuide: "C guide" }, { actor: "worker.dev" });
    await kernel.handleTool("wb_ticket", { action: "start", ticketId: d }, { actor: "coordinator" });
    await kernel.handleTool("wb_submit", { ticketId: d, usageGuide: "D guide" }, { actor: "worker.dev" });
    mkdirSync(join(dir, ".workbench", "tickets", "done"), { recursive: true });
    renameSync(join(dir, ".workbench", "tickets", "in-review", d), join(dir, ".workbench", "tickets", "done", d));

    const snapshot = (await kernel.handleTool(
      "wb_ticket",
      { action: "snapshot" },
      { actor: "coordinator" },
    )) as {
      columns: Record<string, Array<{ ticketId: string }>>;
      nodeProgress: Record<string, Record<string, number>>;
    };
    expect(snapshot.columns.backlog.map((ticket) => ticket.ticketId)).toEqual([a]);
    expect(snapshot.columns.inProgress.map((ticket) => ticket.ticketId)).toEqual([b]);
    expect(snapshot.columns.inReview.map((ticket) => ticket.ticketId)).toEqual([c]);
    expect(snapshot.columns.done.map((ticket) => ticket.ticketId)).toEqual([d]);
    expect(snapshot.nodeProgress[NODE.id]).toMatchObject({ total: 4, done: 1, doneRatio: 0.25 });
  });
});

describe("compileWorkerPacket", () => {
  it("keeps the three faces verbatim and marks an unfinalized prototype explicitly", () => {
    const packet = compileWorkerPacket({ node: NODE, roleId: "worker.dev" });
    expect(packet).toContain(NODE.form);
    expect(packet).toContain(NODE.scenario);
    expect(packet).toContain(NODE.capability);
    expect(packet).toContain("未定稿");
  });
});

describe("Stage B autonomy: hold/release, dependsOn, prefixed intervene, defer/resolve, GET /ticket", () => {
  it("holds & releases backlog tickets, validates dependsOn, and writes custom-prefix intervene", async () => {
    const dir = makeTemp();
    const store = new BlueprintStore(dir);
    store.addNode(NODE);
    const kernel = await makeKernel(dir);
    const releasedEvents: unknown[] = [];
    kernel.getChassis().on("ticket.released", (p) => releasedEvents.push(p));

    const t1 = (await kernel.handleTool(
      "wb_ticket",
      { action: "dispatch", nodeId: NODE.id, roleId: "worker.dev", hold: true },
      { actor: "coordinator" },
    )) as TicketMeta;
    const t2 = (await kernel.handleTool(
      "wb_ticket",
      { action: "quick", title: "Dep Task", goal: "Wait on T1", hold: true, dependsOn: [t1.ticketId] },
      { actor: "coordinator" },
    )) as TicketMeta;

    expect(t1.held).toBe(true);
    expect(t2.held).toBe(true);
    expect(t2.dependsOn).toEqual([t1.ticketId]);
    await expect(
      kernel.handleTool("wb_ticket", { action: "quick", title: "Bad", goal: "Self", dependsOn: ["T-0003"] }),
    ).rejects.toThrow(/不能依赖自身/);

    const snapBefore = (await kernel.handleTool("wb_ticket", { action: "snapshot" })) as {
      columns: { backlog: Array<{ ticketId: string; held?: boolean; unmetDeps?: string[] }> };
    };
    expect(snapBefore.columns.backlog.find((c) => c.ticketId === t2.ticketId)?.unmetDeps).toEqual([t1.ticketId]);

    const rel = (await kernel.handleTool("wb_ticket", { action: "release" })) as { released: string[] };
    expect(rel.released).toEqual([t1.ticketId, t2.ticketId]);
    expect(releasedEvents).toHaveLength(1);

    await kernel.handleTool("wb_ticket", {
      action: "intervene",
      ticketId: t1.ticketId,
      prefix: "紧急纠偏",
      text: "补充空指针检查",
    });
    const md = readFileSync(join(dir, t1.ticketPath), "utf8");
    expect(md).toMatch(/\[紧急纠偏 \| [^\]]+\] 补充空指针检查/);
  });

  it("projects deferred questions into state and closes them via supersedes on resolve_question", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    const opened: unknown[] = [];
    const resolved: unknown[] = [];
    kernel.getChassis().on("question.opened", (p) => opened.push(p));
    kernel.getChassis().on("question.resolved", (p) => resolved.push(p));

    const q = (await kernel.handleTool(
      "wb_ticket",
      { action: "defer", topic: "auth-mode", question: "用 Cookie 还是 Bearer Token？", options: ["Cookie", "Bearer"] },
      { actor: "coordinator" },
    )) as { questionId: string };
    expect(opened).toHaveLength(1);

    const contribs = kernel.getChassis().getStateContributions?.() ?? {};
    expect((contribs.questions?.() as Array<{ questionId: string }>).map((x) => x.questionId)).toEqual([q.questionId]);

    await kernel.handleTool(
      "wb_ticket",
      { action: "resolve_question", questionId: q.questionId, answer: "统一采用 HttpOnly Cookie" },
      { actor: "human" },
    );
    expect(resolved).toHaveLength(1);
    expect(contribs.questions?.()).toEqual([]);
  });

  it("serves read-only ticket detail via GET /ticket and blocks traversal", async () => {
    const dir = makeTemp();
    const store = new BlueprintStore(dir);
    store.addNode(NODE);
    const kernel = await makeKernel(dir);
    const ticket = (await kernel.handleTool(
      "wb_ticket",
      { action: "dispatch", nodeId: NODE.id, roleId: "worker.dev" },
      { actor: "coordinator" },
    )) as TicketMeta;
    await kernel.handleTool("wb_ticket", { action: "intervene", ticketId: ticket.ticketId, prefix: "范围调整", text: "加单元测试" });
    const route = kernel.getChassis().getRoutes?.().find((r: { suffix: string }) => r.suffix === "/ticket");
    expect(route).toBeDefined();

    const okChunks: string[] = [];
    const okRes = { statusCode: 0, setHeader: () => {}, end: (b?: Buffer | string) => { if (b) okChunks.push(String(b)); } };
    await route!.handler({
      req: { method: "GET", url: `/ticket?ticketId=${ticket.ticketId}` },
      res: okRes,
      url: new URL(`http://127.0.0.1/api/workbench-v2/ticket?ticketId=${ticket.ticketId}`),
    });
    expect(okRes.statusCode).toBe(200);
    const body = JSON.parse(okChunks.join("")) as { ticketId: string; column: string; ticketMd: string; timeline: unknown[]; liveFeed: unknown[] };
    expect(body.ticketId).toBe(ticket.ticketId);
    expect(body.column).toBe("backlog");
    expect(body.ticketMd).toContain("范围调整");
    expect(Array.isArray(body.timeline)).toBe(true);
    expect(Array.isArray(body.liveFeed)).toBe(true);

    const badRes = { statusCode: 0, setHeader: () => {}, end: () => {} };
    await route!.handler({
      req: { method: "GET", url: "/ticket?ticketId=../secret" },
      res: badRes,
      url: new URL("http://127.0.0.1/api/workbench-v2/ticket?ticketId=../secret"),
    });
    expect(badRes.statusCode).toBe(400);
  });

  it("emits preview.approved when wb_plan(preview, approve) runs", async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, ".workbench", "preview"), { recursive: true });
    writeFileSync(join(dir, ".workbench", "preview", "p.html"), "<h1>ok</h1>", "utf8");
    const kernel = await makeKernel(dir);
    const approvedEvents: Array<{ approvedVersionId?: string }> = [];
    kernel.getChassis().on("preview.approved", (p) => approvedEvents.push(p as { approvedVersionId?: string }));

    await kernel.handleTool("wb_plan", { action: "preview", op: "register", versionId: "v1", filePath: ".workbench/preview/p.html" }, { actor: "coordinator" });
    await kernel.handleTool("wb_plan", { action: "preview", op: "approve", versionId: "v1" }, { actor: "human" });
    expect(approvedEvents).toHaveLength(1);
    expect(approvedEvents[0].approvedVersionId).toBe("v1");
  });
});

describe("three-layer restoration: per-node preview binding, 1-to-N ticket slicing, and live wb_plan SSE", () => {
  it("persists previewVersionId only when provided and binds dispatch previewRef to the node's own version", async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, ".workbench", "preview"), { recursive: true });
    writeFileSync(join(dir, ".workbench", "preview", "v1.html"), "<h1>V1</h1>", "utf8");
    writeFileSync(join(dir, ".workbench", "preview", "v2.html"), "<h1>V2</h1>", "utf8");
    const kernel = await makeKernel(dir);

    await kernel.handleTool("wb_plan", { action: "preview", op: "register", versionId: "v1", filePath: ".workbench/preview/v1.html", label: "Old" });
    await kernel.handleTool("wb_plan", { action: "preview", op: "approve", versionId: "v1" });
    await kernel.handleTool("wb_plan", { action: "preview", op: "register", versionId: "v2", filePath: ".workbench/preview/v2.html", label: "Bridge" });

    // Omitting previewVersionId keeps the node JSON clean (no undefined/blank key)
    const plainRes = (await kernel.handleTool("wb_plan", { action: "commit", node: { ...NODE, previewVersionId: "   " } })) as { node: BlueprintNode };
    expect(plainRes.node).toEqual(NODE);
    expect(plainRes.node).not.toHaveProperty("previewVersionId");

    // Committing with previewVersionId stores it and binds dispatched tickets to v2 even though v1 is approved globally
    const boundNode: BlueprintNode = {
      id: "bridge-node",
      title: "跨端大脑触手",
      form: "独立的后端零件 + 抽屉插件面板",
      scenario: "用户在 DSH 桌面一键连通外部客户端",
      capability: "扫描本机客户端并发放托管 skill",
      previewVersionId: "v2",
    };
    const boundRes = (await kernel.handleTool("wb_plan", { action: "commit", node: boundNode })) as { node: BlueprintNode };
    expect(boundRes.node.previewVersionId).toBe("v2");

    const t = (await kernel.handleTool("wb_ticket", {
      action: "dispatch",
      nodeId: "bridge-node",
      roleId: "worker.dev",
    })) as TicketMeta;
    const packet = readFileSync(join(dir, t.ticketPath), "utf8");
    expect(packet).toContain("- 版本：v2");
    expect(packet).toContain("- 直链：.workbench/preview/v2.html");
    expect(packet).toContain("- 状态：当前版本（未定稿）");
  });

  it("slices 1 blueprint node into 2 worker tickets with distinct title/task and aggregates nodeProgress", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    await kernel.handleTool("wb_plan", { action: "commit", node: NODE });

    const t1 = (await kernel.handleTool("wb_ticket", {
      action: "dispatch",
      nodeId: NODE.id,
      roleId: "worker.dev",
      title: "后端路由与签发",
      task: "实现 /login 与刷新令牌轮转接口",
    })) as TicketMeta;
    const t2 = (await kernel.handleTool("wb_ticket", {
      action: "dispatch",
      nodeId: NODE.id,
      roleId: "worker.dev",
      title: "前端登录面板",
      task: "对接 /login 表单与过期重登提示",
    })) as TicketMeta;

    expect(t1.title).toBe("后端路由与签发");
    expect(t2.title).toBe("前端登录面板");

    const md1 = readFileSync(join(dir, t1.ticketPath), "utf8");
    expect(md1).toContain("# 执行工单 · 后端路由与签发");
    expect(md1).toContain(`- 节点：\`${NODE.id}\`（所属蓝图：${NODE.title}）`);
    expect(md1).toContain(NODE.form);
    expect(md1).toContain("## 本单施工任务\n\n实现 /login 与刷新令牌轮转接口");

    const md2 = readFileSync(join(dir, t2.ticketPath), "utf8");
    expect(md2).toContain("# 执行工单 · 前端登录面板");
    expect(md2).toContain("## 本单施工任务\n\n对接 /login 表单与过期重登提示");

    const snap = (await kernel.handleTool("wb_ticket", { action: "snapshot" })) as {
      nodeProgress: Record<string, { total: number; backlog: number }>;
    };
    expect(snap.nodeProgress[NODE.id]).toMatchObject({ total: 2, backlog: 2 });
  });

  it("emits plan.drafted, blueprint.updated, and preview.updated for live overlay updates", async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, ".workbench", "preview"), { recursive: true });
    writeFileSync(join(dir, ".workbench", "preview", "p.html"), "<h1>ok</h1>", "utf8");
    const kernel = await makeKernel(dir);

    const seen: Array<{ event: string; payload: Record<string, unknown> }> = [];
    for (const ev of ["plan.drafted", "blueprint.updated", "preview.updated"]) {
      kernel.getChassis().on(ev, (payload) => seen.push({ event: ev, payload: payload as Record<string, unknown> }));
    }

    await kernel.handleTool("wb_plan", { action: "preview", op: "register", versionId: "v1", filePath: ".workbench/preview/p.html" });
    await kernel.handleTool("wb_plan", { action: "preview", op: "switch", versionId: "v1" });
    const draft = (await kernel.handleTool("wb_plan", { action: "draft", topic: "ux", summary: "保持右下角抽屉轻量" })) as TimelineEvent;
    await kernel.handleTool("wb_plan", {
      action: "commit",
      draftId: draft.id,
      node: { ...NODE },
      previewVersionId: "v1",
    });

    expect(seen.map((x) => x.event)).toEqual(["preview.updated", "preview.updated", "plan.drafted", "blueprint.updated"]);
    expect(seen[0].payload).toMatchObject({ op: "register", versionId: "v1" });
    expect(seen[1].payload).toMatchObject({ op: "switch", versionId: "v1", currentVersionId: "v1" });
    expect(seen[2].payload).toMatchObject({ draftId: draft.id, topic: "ux" });
    expect(seen[3].payload).toMatchObject({ nodeId: NODE.id, previewVersionId: "v1" });
  });

  it("supports overview, hierarchical sections, inline notes, remove, and injects principles/notes into packets", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);

    await kernel.handleTool("wb_plan", {
      action: "overview",
      title: "桌面协作工作台",
      overview: "平时零打扰，按需铺开蓝图与看板。",
      principles: ["懒与能量最低点", "蓝图只写终态不写源码"],
    });
    await kernel.handleTool("wb_plan", {
      action: "commit",
      id: "tabletop",
      title: "桌面台面",
      summary: "右下角轻胶囊点开弹出选单抽屉。",
    });
    await kernel.handleTool("wb_plan", {
      action: "commit",
      id: "tabletop-zoom",
      parentId: "tabletop",
      title: "浮窗缩放",
      summary: "所有浮窗支持拖拽缩放与一键铺满。",
    });
    await kernel.handleTool("wb_plan", {
      action: "annotate",
      nodeId: "tabletop-zoom",
      text: "工单小窗同样需要拖角缩放。",
    }, { actor: "human" });

    // Upserting summary preserves existing notes when notes isn't explicitly passed
    await kernel.handleTool("wb_plan", {
      action: "commit",
      id: "tabletop-zoom",
      parentId: "tabletop",
      title: "浮窗缩放",
      summary: "所有浮窗与工单小窗支持拖角缩放与一键铺满。",
    });

    const t = (await kernel.handleTool("wb_ticket", {
      action: "dispatch",
      nodeId: "tabletop-zoom",
      roleId: "worker.dev",
      title: "前端缩放手柄",
      task: "为 .wb-mini 添加右下角拖拽手柄",
    })) as TicketMeta;
    const md = readFileSync(join(dir, t.ticketPath), "utf8");
    expect(md).toContain("## 全局设计红线\n\n- 懒与能量最低点\n- 蓝图只写终态不写源码");
    expect(md).toContain("## 所属蓝图章节\n\n所有浮窗与工单小窗支持拖角缩放与一键铺满。");
    expect(md).toContain("## 蓝图批注与原话\n\n- [human] 工单小窗同样需要拖角缩放。");
    expect(md).toContain("## 本单施工任务\n\n为 .wb-mini 添加右下角拖拽手柄");
    expect(md).not.toContain("## 形状 · Form");

    // Removing a parent unlinks its child's parentId cleanly
    const rem = (await kernel.handleTool("wb_plan", { action: "remove", id: "tabletop" })) as { removed: boolean; blueprint: { nodes: BlueprintNode[] } };
    expect(rem.removed).toBe(true);
    expect(rem.blueprint.nodes.map((n) => n.id)).toEqual(["tabletop-zoom"]);
    expect(rem.blueprint.nodes[0].parentId).toBeUndefined();
  });

  it("adopts/discards floating drafts (merge, note, new) and auto-closes matching topic drafts on commit", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    await kernel.handleTool("wb_plan", { action: "commit", id: "sec-1", title: "跨端触手", summary: "自动连通外部客户端。" });

    const dMerge = (await kernel.handleTool("wb_plan", { action: "draft", topic: "sec-1", summary: "支持扫描 Antigravity 与 Claude Code。" })) as TimelineEvent;
    const dNote = (await kernel.handleTool("wb_plan", { action: "draft", topic: "sec-1", summary: "不得修改受保护内置二进制。" })) as TimelineEvent;
    const dDiscard = (await kernel.handleTool("wb_plan", { action: "draft", topic: "sec-1", summary: "废弃想法：手填端口" })) as TimelineEvent;
    const dNew = (await kernel.handleTool("wb_plan", { action: "draft", topic: "manual-panel", summary: "胶囊内自带双入口说明书。" })) as TimelineEvent;

    await kernel.handleTool("wb_plan", { action: "adopt_draft", draftId: dMerge.id, nodeId: "sec-1", mode: "merge" }, { actor: "human" });
    await kernel.handleTool("wb_plan", { action: "adopt_draft", draftId: dNote.id, nodeId: "sec-1", mode: "note" }, { actor: "human" });
    await kernel.handleTool("wb_plan", { action: "discard_draft", draftId: dDiscard.id }, { actor: "human" });
    await kernel.handleTool("wb_plan", { action: "adopt_draft", draftId: dNew.id, mode: "new", title: "内置说明书" }, { actor: "human" });

    // Auto-close drafts sharing topic === node.id on direct commit without explicit draftId
    await kernel.handleTool("wb_plan", { action: "draft", topic: "sec-1", summary: "待整合补充" });
    await kernel.handleTool("wb_plan", { action: "commit", id: "sec-1", title: "跨端触手", summary: "含待整合补充后的终态。" });

    const contribs = kernel.getChassis().getStateContributions?.() ?? {};
    const bpState = contribs.blueprint?.() as { nodes: BlueprintNode[]; scratchpad: TimelineEvent[] };
    expect(bpState.scratchpad).toEqual([]);
    const sec1 = bpState.nodes.find((n) => n.id === "sec-1")!;
    expect(sec1.notes?.map((n) => n.text)).toContain("不得修改受保护内置二进制。");
    expect(bpState.nodes.some((n) => n.id === "manual-panel" && n.title === "内置说明书")).toBe(true);
  });

  it("leaves no orphan backlog folder on invalid dependsOn and blocks preview junctions escaping workspace", async () => {
    const dir = makeTemp();
    const outside = makeTemp();
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE_SECRET", "utf8");
    mkdirSync(join(dir, ".workbench", "preview", "v1"), { recursive: true });
    writeFileSync(join(dir, ".workbench", "preview", "v1", "index.html"), "<h1>ok</h1>", "utf8");
    symlinkSync(outside, join(dir, ".workbench", "preview", "v1", "escape-link"), process.platform === "win32" ? "junction" : "dir");

    const kernel = await makeKernel(dir);
    await expect(
      kernel.handleTool("wb_ticket", { action: "quick", title: "坏单", goal: "自依赖", dependsOn: ["T-0001"] }),
    ).rejects.toThrow(/不能依赖自身/);
    expect(existsSync(join(dir, ".workbench", "tickets", "backlog", "T-0001"))).toBe(false);

    await kernel.handleTool(
      "wb_plan",
      { action: "preview", op: "register", versionId: "v1", filePath: ".workbench/preview/v1/index.html" },
      { actor: "coordinator" },
    );
    const previewRoute = kernel.getChassis().getRoutes!().find((r) => r.suffix === "/preview")!;
    const res = { statusCode: 0, setHeader: () => {}, end: () => {} };
    await previewRoute.handler({
      req: { method: "GET", url: "/api/workbench-v2/preview/v1/escape-link/secret.txt" },
      res,
      url: new URL("http://127.0.0.1/api/workbench-v2/preview/v1/escape-link/secret.txt"),
    });
    expect(res.statusCode).toBe(403);
  });

  it("honors data-driven isRoleSkipQa callback on quick dispatch and submit without hardcoding role ids", () => {
    const dir = makeTemp();
    const timeline = new TimelineStore(join(dir, "timeline.jsonl"));
    const board = new TicketBoard({
      workspaceDir: dir,
      timeline,
      isRoleSkipQa: (roleId) => roleId === "worker.custom_fast",
    });
    const meta = board.quick({ title: "快单", goal: "直接完成", roleId: "worker.custom_fast" });
    expect(meta.skipQa).toBe(true);
    board.start(meta.ticketId, "worker.custom_fast");
    const submitted = board.submit(meta.ticketId, "已直接完成", "worker.custom_fast");
    expect(submitted.column).toBe("done");
    expect(submitted.skipQa).toBe(true);
  });

  it("bypasses QA into done/ when skipQa: true is passed to wb_ticket, and blocks .env/.git/.workbench in /preview", async () => {
    const dir = makeTemp();
    writeFileSync(join(dir, "index.html"), "<html><body><h1>Root</h1></body></html>", "utf8");
    writeFileSync(join(dir, ".env"), "SECRET_KEY=topsecret", "utf8");
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git", "config"), "[core]\n", "utf8");
    mkdirSync(join(dir, ".workbench"), { recursive: true });
    writeFileSync(join(dir, ".workbench", "blueprint.json"), '{"nodes":[]}', "utf8");

    const kernel = await makeKernel(dir);
    const events: string[] = [];
    kernel.getChassis().on("ticket.submitted", () => events.push("ticket.submitted"));
    kernel.getChassis().on("ticket.completed", () => events.push("ticket.completed"));

    const fast = (await kernel.handleTool(
      "wb_ticket",
      { action: "quick", title: "免审快单", goal: "直接结单", roleId: "worker.dev", skipQa: true },
      { actor: "coordinator" },
    )) as TicketMeta;
    expect(fast.skipQa).toBe(true);
    await kernel.handleTool("wb_ticket", { action: "start", ticketId: fast.ticketId }, { actor: "worker.dev" });
    const doneRes = (await kernel.handleTool(
      "wb_submit",
      { ticketId: fast.ticketId, usageGuide: "已核验结果并输出结论" },
      { actor: "worker.dev" },
    )) as { column: string; usageGuidePath: string; skipQa?: boolean };
    expect(doneRes.column).toBe("done");
    expect(doneRes.skipQa).toBe(true);
    expect(doneRes.usageGuidePath).toBe(`.workbench/tickets/done/${fast.ticketId}/usage-guide.md`);
    expect(existsSync(join(dir, ".workbench", "tickets", "done", fast.ticketId, "usage-guide.md"))).toBe(true);
    expect(events).toEqual(["ticket.completed"]);

    await kernel.handleTool(
      "wb_plan",
      { action: "preview", op: "register", versionId: "root", filePath: "index.html" },
      { actor: "coordinator" },
    );
    const previewRoute = kernel.getChassis().getRoutes!().find((r) => r.suffix === "/preview")!;
    const hitPreview = async (rawUrl: string) => {
      const chunks: Array<Buffer | string> = [];
      const headers: Record<string, string> = {};
      const res = {
        statusCode: 0,
        setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
        end: (b?: Buffer | string) => { if (b) chunks.push(b); },
      };
      await previewRoute.handler({ req: { method: "GET", url: rawUrl }, res, url: new URL(`http://127.0.0.1${rawUrl}`) });
      return { status: res.statusCode, headers, body: Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))).toString("utf8") };
    };

    const okHtml = await hitPreview("/api/workbench-v2/preview?versionId=root");
    expect(okHtml.status).toBe(200);
    expect(okHtml.headers["content-security-policy"]).toBeUndefined();
    expect(okHtml.body).toBe("<html><body><h1>Root</h1></body></html>");

    for (const sensitive of [".env", ".git/config", ".workbench/blueprint.json"]) {
      const blocked = await hitPreview(`/api/workbench-v2/preview?versionId=root&asset=${encodeURIComponent(sensitive)}`);
      expect(blocked.status).toBe(403);
    }
  });

  it("allows coordinator, worker.*, and qa.* to call wb_ticket(open_question) and auto-opens questions from agent.sync(needDecision)", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    const opened: Array<Record<string, unknown>> = [];
    kernel.getChassis().on("question.opened", (p) => opened.push(p as Record<string, unknown>));

    const qWorker = (await kernel.handleTool(
      "wb_ticket",
      { action: "open_question", topic: "db", question: "SQLite or Postgres?", options: ["SQLite", "Postgres"], ticketId: "T-0001" },
      { actor: "worker.dev", role: "worker", roleId: "worker.dev" },
    )) as { questionId: string; askedBy?: string };
    const qQa = (await kernel.handleTool(
      "wb_ticket",
      { action: "open_question", topic: "ux", question: "Should empty state show CTA?", ticketId: "T-0002" },
      { actor: "qa.blackbox", role: "qa", roleId: "qa.blackbox" },
    )) as { questionId: string; askedBy?: string };
    expect(qWorker.askedBy).toBe("worker.dev");
    expect(qQa.askedBy).toBe("qa.blackbox");

    // agent.sync with needDecision: true auto-creates a pending question & writes questions.json
    kernel.getChassis().emit("agent.sync", {
      actor: "worker.research",
      topic: "unit",
      message: "Use mmol or mg/dL?",
      ticketId: "T-0003",
      needDecision: true,
      options: ["mmol", "mg/dL"],
      data: { ticketId: "T-0003", needDecision: true, options: ["mmol", "mg/dL"] },
    });
    // Duplicate sync already carrying questionId must not spawn a second question
    kernel.getChassis().emit("agent.sync", {
      actor: "worker.research",
      topic: "unit",
      message: "Already linked",
      needDecision: true,
      data: { questionId: "Q-existing", needDecision: true },
    });

    expect(opened).toHaveLength(3);
    expect(opened[2]).toMatchObject({ ticketId: "T-0003", options: ["mmol", "mg/dL"], askedBy: "worker.research" });
    const qFile = readJson<Array<{ questionId: string; ticketId?: string; askedBy?: string }>>(
      join(dir, ".workbench", "questions.json"),
    );
    expect(qFile).toHaveLength(3);
    expect(qFile[2]).toMatchObject({ ticketId: "T-0003", askedBy: "worker.research" });

    const autoQid = opened[2].questionId as string;
    await kernel.handleTool("wb_ticket", { action: "resolve_question", questionId: autoQid, answer: "Use mmol" }, { actor: "coordinator" });
    const afterResolve = readJson<Array<{ questionId: string }>>(join(dir, ".workbench", "questions.json"));
    expect(afterResolve.some((q) => q.questionId === autoQid)).toBe(false);
  });

  it("supports .mp4/.webm Range 206 streaming in /preview and enforces dependsOn guard on wb_ticket(start)", async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, ".workbench", "preview", "vid"), { recursive: true });
    const videoBytes = Buffer.from("0123456789ABCDEFGHIJ", "utf8");
    writeFileSync(join(dir, ".workbench", "preview", "vid", "demo.mp4"), videoBytes);
    writeFileSync(join(dir, ".workbench", "preview", "vid", "clip.webm"), "webmdata", "utf8");

    const kernel = await makeKernel(dir);
    await kernel.handleTool(
      "wb_plan",
      { action: "preview", op: "register", versionId: "vid", entryFile: ".workbench/preview/vid/demo.mp4", label: "Demo Video" },
      { actor: "coordinator" },
    );

    const previewRoute = kernel.getChassis().getRoutes!().find((r) => r.suffix === "/preview")!;
    const hitRange = async (rawUrl: string, range?: string) => {
      const chunks: Buffer[] = [];
      const headers: Record<string, string> = {};
      const res = {
        statusCode: 0,
        setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
        end: (b?: Buffer | string) => { if (b !== undefined) chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); },
      };
      await previewRoute.handler({
        req: { method: "GET", url: rawUrl, headers: range ? { range } : {} },
        res,
        url: new URL(`http://127.0.0.1${rawUrl}`),
      });
      return { status: res.statusCode, headers, body: Buffer.concat(chunks).toString("utf8") };
    };

    const fullMp4 = await hitRange("/api/workbench-v2/preview?versionId=vid");
    expect(fullMp4.status).toBe(200);
    expect(fullMp4.headers["content-type"]).toBe("video/mp4");
    expect(fullMp4.headers["accept-ranges"]).toBe("bytes");
    expect(fullMp4.body).toBe("0123456789ABCDEFGHIJ");

    const rangeMp4 = await hitRange("/api/workbench-v2/preview?versionId=vid", "bytes=4-9");
    expect(rangeMp4.status).toBe(206);
    expect(rangeMp4.headers["content-type"]).toBe("video/mp4");
    expect(rangeMp4.headers["content-range"]).toBe("bytes 4-9/20");
    expect(rangeMp4.headers["content-length"]).toBe("6");
    expect(rangeMp4.body).toBe("456789");

    const suffixWebm = await hitRange("/api/workbench-v2/preview/vid/clip.webm", "bytes=-4");
    expect(suffixWebm.status).toBe(206);
    expect(suffixWebm.headers["content-type"]).toBe("video/webm");
    expect(suffixWebm.headers["content-range"]).toBe("bytes 4-7/8");
    expect(suffixWebm.body).toBe("data");

    const badRange = await hitRange("/api/workbench-v2/preview?versionId=vid", "bytes=99-120");
    expect(badRange.status).toBe(416);
    expect(badRange.headers["content-range"]).toBe("bytes */20");

    // wb_ticket(start) dependency guard + ticket.started emission
    const startedEvents: Array<Record<string, unknown>> = [];
    kernel.getChassis().on("ticket.started", (p) => startedEvents.push(p as Record<string, unknown>));

    const depA = (await kernel.handleTool(
      "wb_ticket",
      { action: "quick", title: "Step A", goal: "Do A first" },
      { actor: "coordinator" },
    )) as TicketMeta;
    const depB = (await kernel.handleTool(
      "wb_ticket",
      { action: "quick", title: "Step B", goal: "Wait for A", hold: true, dependsOn: [depA.ticketId] },
      { actor: "coordinator" },
    )) as TicketMeta;

    await expect(
      kernel.handleTool("wb_ticket", { action: "start", ticketId: depB.ticketId }, { actor: "worker.dev" }),
    ).rejects.toThrow(/前置依赖尚未完成/);
    expect(existsSync(join(dir, ".workbench", "tickets", "backlog", depB.ticketId))).toBe(true);
    expect(existsSync(join(dir, ".workbench", "tickets", "in-progress", depB.ticketId))).toBe(false);
    expect(startedEvents).toHaveLength(0);

    // Move depA to done/ and start depB
    await kernel.handleTool("wb_ticket", { action: "start", ticketId: depA.ticketId }, { actor: "worker.dev" });
    await kernel.handleTool("wb_submit", { ticketId: depA.ticketId, usageGuide: "Done A" }, { actor: "worker.dev" });
    mkdirSync(join(dir, ".workbench", "tickets", "done"), { recursive: true });
    renameSync(
      join(dir, ".workbench", "tickets", "in-review", depA.ticketId),
      join(dir, ".workbench", "tickets", "done", depA.ticketId),
    );

    const startedB = (await kernel.handleTool(
      "wb_ticket",
      { action: "start", ticketId: depB.ticketId },
      { actor: "worker.dev" },
    )) as { column: string; ticketId: string };
    expect(startedB.column).toBe("in-progress");
    expect(startedEvents.some((e) => e.ticketId === depB.ticketId)).toBe(true);
  });
});
