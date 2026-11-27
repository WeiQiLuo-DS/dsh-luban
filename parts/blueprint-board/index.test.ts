import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

    const blueprint = readJson<{ nodes: BlueprintNode[] }>(join(dir, "blueprint.json"));
    expect(blueprint.nodes).toEqual([NODE]);
    expect(blueprint.nodes[0]).not.toHaveProperty("status");
    expect(kernel.getChassis().timeline.readAll().map((event) => event.kind)).toEqual([
      "draft",
      "decision",
    ]);
  });

  it("rejects a node missing any one of the three faces and never persists status", () => {
    const dir = makeTemp();
    const store = new BlueprintStore(join(dir, "blueprint.json"));

    for (const field of ["id", "title", "form", "scenario", "capability"] as const) {
      expect(() => store.addNode({ ...NODE, [field]: "   " } as BlueprintNode)).toThrow(field);
    }
    expect(store.load().nodes).toEqual([]);
    expect(existsSync(join(dir, "blueprint.json"))).toBe(false);

    store.addNode({ ...NODE, status: "done" } as BlueprintNode);
    const raw = readFileSync(join(dir, "blueprint.json"), "utf8");
    expect(raw).not.toContain('"status"');
    expect(store.getNode(NODE.id)).toEqual(NODE);
  });

  it("refuses a decision when a face is missing and leaves the timeline untouched", () => {
    const dir = makeTemp();
    const store = new BlueprintStore(dir);
    const timeline = new TimelineStore(join(dir, "timeline.jsonl"));

    expect(() =>
      store.commitDraft(timeline, {
        node: { ...NODE, scenario: "" },
        whyChanged: "Broken",
        actor: "coordinator",
      }),
    ).toThrow("scenario");
    expect(timeline.readAll()).toEqual([]);
  });
});

describe("prototype preview", () => {
  it("registers versions, switches the current one, and approves the final one", () => {
    const dir = makeTemp();
    const store = new BlueprintStore(dir);

    store.managePreview({ op: "register", versionId: "v1", filePath: "preview/v1/index.html", label: "Sketch" });
    store.managePreview({ op: "register", versionId: "v2", filePath: "preview/v2/index.html", label: "Final" });
    expect(store.loadPreview().currentVersionId).toBeNull();

    const switched = store.managePreview({ op: "switch", versionId: "v2" });
    expect(switched.currentVersionId).toBe("v2");
    expect(switched.approvedVersionId).toBeNull();

    const approved = store.managePreview({ op: "approve", versionId: "v2" });
    expect(approved.currentVersionId).toBe("v2");
    expect(approved.approvedVersionId).toBe("v2");
    expect(approved.versions[1]).toMatchObject({
      versionId: "v2",
      filePath: "preview/v2/index.html",
      label: "Final",
    });
    expect(approved.versions[1].approvedAt).toBeTruthy();

    const raw = readJson<{ currentVersionId: string; approvedVersionId: string; versions: unknown[] }>(
      join(dir, "preview", "versions.json"),
    );
    expect(raw.currentVersionId).toBe("v2");
    expect(raw.approvedVersionId).toBe("v2");
    expect(raw.versions).toHaveLength(2);
    expect(() => store.managePreview({ op: "switch", versionId: "ghost" })).toThrow(/ghost/);
  });

  it("drives register, switch, and approve through wb_plan", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    const registered = (await kernel.handleTool(
      "wb_plan",
      { action: "preview", op: "register", versionId: "v1", filePath: "preview/v1/index.html", label: "One" },
      { actor: "coordinator" },
    )) as { versions: unknown[] };
    expect(registered.versions).toHaveLength(1);
    const switched = (await kernel.handleTool(
      "wb_plan",
      { action: "preview", op: "switch", versionId: "v1" },
      { actor: "coordinator" },
    )) as { currentVersionId: string };
    expect(switched.currentVersionId).toBe("v1");
    const approved = (await kernel.handleTool(
      "wb_plan",
      { action: "preview", op: "approve", versionId: "v1" },
      { actor: "coordinator" },
    )) as { approvedVersionId: string };
    expect(approved.approvedVersionId).toBe("v1");
  });
});

describe("zero-translation dispatch", () => {
  it("writes four-directory tickets and emits draft fields plus a cursor", async () => {
    const dir = makeTemp();
    const store = new BlueprintStore(dir);
    store.addNode(NODE);
    store.managePreview({ op: "register", versionId: "v1", filePath: "preview/v1/index.html", label: "Wireframe" });
    store.managePreview({ op: "approve", versionId: "v1" });
    const kernel = await makeKernel(dir);

    const received: Array<{ event: string; payload: Record<string, unknown> }> = [];
    for (const event of ["ticket.draft.field", "agent.cursor"]) {
      kernel.getChassis().on(event, (payload) =>
        received.push({ event, payload: payload as Record<string, unknown> }),
      );
    }

    const result = (await kernel.handleTool(
      "wb_ticket",
      { action: "dispatch", nodeId: NODE.id, roleId: "worker.dev", extraNote: "Use Node 24." },
      { actor: "coordinator" },
    )) as TicketMeta & { dir: string };
    expect(result.ticketId).toMatch(/^T-\d{4}$/);
    expect(result.nodeId).toBe(NODE.id);

    const ticketDir = join(dir, "tickets", "backlog", result.ticketId);
    expect(existsSync(join(ticketDir, "meta.json"))).toBe(true);
    const markdown = readFileSync(join(ticketDir, "ticket.md"), "utf8");
    expect(markdown).toBe(
      compileWorkerPacket({
        node: NODE,
        roleId: "worker.dev",
        previewRef: {
          versionId: "v1",
          filePath: "preview/v1/index.html",
          label: "Wireframe",
          approved: true,
        },
        extraNote: "Use Node 24.",
      }),
    );
    expect(markdown).toContain(NODE.form);
    expect(markdown).toContain(NODE.scenario);
    expect(markdown).toContain(NODE.capability);
    expect(markdown).toContain("preview/v1/index.html");
    expect(markdown).toContain("Use Node 24.");

    const meta = readJson<TicketMeta & { status?: string }>(join(ticketDir, "meta.json"));
    expect(meta).toMatchObject({ ticketId: result.ticketId, nodeId: NODE.id, roleId: "worker.dev" });
    expect(meta).not.toHaveProperty("status");

    const fields = received.filter((entry) => entry.event === "ticket.draft.field");
    expect(fields.map((entry) => entry.payload.field)).toEqual([
      "ticketId",
      "nodeId",
      "title",
      "roleId",
      "form",
      "scenario",
      "capability",
    ]);
    expect(fields.find((entry) => entry.payload.field === "form")?.payload.value).toBe(NODE.form);
    expect(fields.every((entry) => entry.payload.ticketId === result.ticketId)).toBe(true);
    const cursors = received.filter((entry) => entry.event === "agent.cursor");
    expect(cursors).toHaveLength(1);
    expect(cursors[0].payload).toMatchObject({ ticketId: result.ticketId, agent: "worker.dev" });

    const ticketEvents = kernel.getChassis().timeline.readAll().filter((event) => event.kind === "ticket");
    expect(ticketEvents).toHaveLength(1);
    expect(ticketEvents[0]).toMatchObject({ topic: result.ticketId, actor: "coordinator", to: "worker.dev" });
    expect(ticketEvents[0].data).toMatchObject({ action: "dispatch", nodeId: NODE.id });
  });

  it("throws for an unknown blueprint node and never invents a ticket", async () => {
    const dir = makeTemp();
    const kernel = await makeKernel(dir);
    await expect(
      kernel.handleTool("wb_ticket", { action: "dispatch", nodeId: "ghost", roleId: "worker.dev" }),
    ).rejects.toThrow(/ghost/);
    expect(existsSync(join(dir, "tickets"))).toBe(false);
  });

  it("supports direct TicketBoard dispatch without a kernel", () => {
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
    const ticket = board.dispatch({ nodeId: NODE.id, roleId: "worker.dev", actor: "coordinator" });
    expect(ticket.ticketId).toBe("T-0001");
    expect(emitted.filter((event) => event === "ticket.draft.field")).toHaveLength(7);
    expect(emitted).toContain("agent.cursor");
    expect(timeline.readAll()[0]).toMatchObject({ kind: "ticket", topic: ticket.ticketId });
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

  it("appends the user's exact words atomically and emits ticket.intervene", async () => {
    const dir = makeTemp();
    const { kernel, ticket } = await seed(dir);
    const events: unknown[] = [];
    kernel.getChassis().on("ticket.intervene", (payload) => events.push(payload));

    const first = (await kernel.handleTool(
      "wb_ticket",
      { action: "intervene", ticketId: ticket.ticketId, text: "Also rotate refresh tokens." },
      { actor: "coordinator" },
    )) as { at: string; line: string };
    const file = join(dir, "tickets", "backlog", ticket.ticketId, "ticket.md");
    expect(readFileSync(file, "utf8")).toContain(`[用户追加 | ${first.at}] Also rotate refresh tokens.`);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      ticketId: ticket.ticketId,
      text: "Also rotate refresh tokens.",
      event: "ticket.intervene",
    });

    await kernel.handleTool(
      "wb_ticket",
      { action: "intervene", ticketId: ticket.ticketId, text: "Keep the old login route." },
      { actor: "coordinator" },
    );
    const markdown = readFileSync(file, "utf8");
    expect(markdown.match(/\[用户追加 \| /g)).toHaveLength(2);
    expect(markdown.indexOf("Also rotate refresh tokens.")).toBeLessThan(
      markdown.indexOf("Keep the old login route."),
    );
    expect(events).toHaveLength(2);
    await expect(
      kernel.handleTool("wb_ticket", { action: "intervene", ticketId: ticket.ticketId, text: "  " }),
    ).rejects.toThrow(/text/);
  });

  it("submits through wb_submit and reworks under the same ticketId", async () => {
    const dir = makeTemp();
    const { kernel, ticket } = await seed(dir);
    const id = ticket.ticketId;

    const started = (await kernel.handleTool(
      "wb_ticket",
      { action: "start", ticketId: id },
      { actor: "coordinator" },
    )) as { column: string };
    expect(started.column).toBe("in-progress");
    expect(existsSync(join(dir, "tickets", "in-progress", id, "ticket.md"))).toBe(true);

    const usageGuide = "# Usage\n\nRun `npm run test` and open /login.";
    const submitted = (await kernel.handleTool(
      "wb_submit",
      { ticketId: id, usageGuide },
      { actor: "worker.dev" },
    )) as { column: string; usageGuidePath: string };
    expect(submitted.column).toBe("in-review");
    expect(submitted.usageGuidePath).toBe(`tickets/in-review/${id}/usage-guide.md`);
    expect(existsSync(join(dir, "tickets", "backlog", id))).toBe(false);
    expect(existsSync(join(dir, "tickets", "in-progress", id))).toBe(false);
    expect(readFileSync(join(dir, "tickets", "in-review", id, "usage-guide.md"), "utf8")).toBe(usageGuide);
    expect(readJson<TicketMeta>(join(dir, "tickets", "in-review", id, "meta.json")).ticketPath).toBe(
      `tickets/in-review/${id}/ticket.md`,
    );

    const reworked = (await kernel.handleTool(
      "wb_ticket",
      { action: "rework", ticketId: id, reason: "Missing refresh-token replay test" },
      { actor: "coordinator" },
    )) as { ticketId: string; column: string };
    expect(reworked.ticketId).toBe(id);
    expect(reworked.column).toBe("in-progress");
    expect(existsSync(join(dir, "tickets", "in-review", id))).toBe(false);
    const reworkedDir = join(dir, "tickets", "in-progress", id);
    const markdown = readFileSync(join(reworkedDir, "ticket.md"), "utf8");
    expect(markdown).toContain("## 返工记录");
    expect(markdown).toContain("Missing refresh-token replay test");
    expect(readJson<TicketMeta>(join(reworkedDir, "meta.json")).ticketPath).toBe(
      `tickets/in-progress/${id}/ticket.md`,
    );
    expect(readdirSync(join(dir, "tickets", "backlog"))).toHaveLength(0);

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
    mkdirSync(join(dir, "tickets", "done"), { recursive: true });
    renameSync(join(dir, "tickets", "in-review", d), join(dir, "tickets", "done", d));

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
    expect(snapshot.nodeProgress[NODE.id]).toMatchObject({
      total: 4,
      backlog: 1,
      inProgress: 1,
      inReview: 1,
      done: 1,
      doneRatio: 0.25,
    });

    // No cached board state: moving a directory immediately changes the projection.
    renameSync(join(dir, "tickets", "backlog", a), join(dir, "tickets", "done", a));
    const refreshed = (await kernel.handleTool(
      "wb_ticket",
      { action: "snapshot" },
      { actor: "coordinator" },
    )) as {
      columns: Record<string, Array<{ ticketId: string }>>;
      nodeProgress: Record<string, Record<string, number>>;
    };
    expect(refreshed.columns.backlog).toHaveLength(0);
    expect(refreshed.columns.done.map((ticket) => ticket.ticketId)).toEqual([a, d]);
    expect(refreshed.nodeProgress[NODE.id]).toMatchObject({ total: 4, done: 2, doneRatio: 0.5 });
  });
});

describe("compileWorkerPacket", () => {
  it("keeps the three faces verbatim and marks an unfinalized prototype explicitly", () => {
    const packet = compileWorkerPacket({ node: NODE, roleId: "worker.dev" });
    expect(packet).toContain(NODE.form);
    expect(packet).toContain(NODE.scenario);
    expect(packet).toContain(NODE.capability);
    expect(packet).toContain("未定稿");
    expect(packet).toContain("（无额外前提）");
    expect(packet).not.toContain("status");
  });
});
