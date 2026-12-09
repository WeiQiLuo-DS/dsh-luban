import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KnowledgeSource, WorkbenchChassis } from "../../core/contracts.ts";
import { createKnowledgeVault, knowledgeVaultPart } from "./index.ts";
import { appendScratchNote, readScratchNotes } from "./scratch-notes.ts";

type Vault = ReturnType<typeof createKnowledgeVault>;

const roots: string[] = [];
let vault: Vault | undefined;

function setup(withCorpus = false) {
  const root = mkdtempSync(join(tmpdir(), "knowledge-vault-"));
  roots.push(root);
  const memoryDir = join(root, "memory");
  const corpusDir = join(root, "chem-notes");
  mkdirSync(memoryDir, { recursive: true });
  if (withCorpus) mkdirSync(corpusDir, { recursive: true });
  const instance = createKnowledgeVault({
    memoryDir,
    corpusDirs: withCorpus ? [{ id: "chem-notes", name: "Chem Notes", dir: corpusDir }] : undefined,
  });
  vault = instance;
  return { vault: instance, root, memoryDir, corpusDir };
}

afterEach(() => {
  vault?.close();
  vault = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("getBootSnapshot", () => {
  it("keeps only the last 48h of journal and respects character budgets", async () => {
    const { vault, memoryDir } = setup();
    const now = new Date("2026-02-01T12:00:00.000Z");
    writeFileSync(join(memoryDir, "USER.md"), "U".repeat(120), "utf8");
    writeFileSync(
      join(memoryDir, "journal.jsonl"),
      [
        { topic: "old", summary: "seventy-three hours old", recordedAt: "2026-01-29T11:00:00.000Z" },
        { topic: "edge", summary: "forty-seven hours old", recordedAt: "2026-01-30T13:00:00.000Z" },
        { topic: "recent", summary: "two hours old", recordedAt: "2026-02-01T10:00:00.000Z" },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      "utf8",
    );

    const snap = await vault.getBootSnapshot({ now, userMaxChars: 50, journalMaxChars: 400, windowHours: 48 });

    expect(snap.userMd).toHaveLength(50);
    expect(snap.recentJournal).toContain("edge");
    expect(snap.recentJournal).toContain("recent");
    expect(snap.recentJournal).not.toContain("seventy-three");
    expect(snap.recentJournal.length).toBeLessThanOrEqual(400);
    expect(snap.totalChars).toBe(snap.userMd.length + snap.recentJournal.length);
  });

  it("keeps the newest journal lines when the journal budget is tight", async () => {
    const { vault, memoryDir } = setup();
    const now = new Date();
    const entries = Array.from({ length: 8 }, (_, index) => ({
      topic: `topic-${index}`,
      summary: "x".repeat(80),
      recordedAt: new Date(now.getTime() - index * 60_000).toISOString(),
    }));
    writeFileSync(join(memoryDir, "journal.jsonl"), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

    const snap = await vault.getBootSnapshot({ now, userMaxChars: 0, journalMaxChars: 200 });

    expect(snap.userMd).toBe("");
    expect(snap.recentJournal.length).toBeLessThanOrEqual(200);
    expect(snap.recentJournal).toContain("topic-0");
    expect(snap.recentJournal).not.toContain("topic-7");
  });
});

describe("appendJournal", () => {
  it("appends JSONL to disk and never rewrites USER.md", async () => {
    const { vault, memoryDir } = setup();
    const userPath = join(memoryDir, "USER.md");
    writeFileSync(userPath, "# Profile\nStable preferences.\n", "utf8");
    const before = readFileSync(userPath, "utf8");

    const first = await vault.appendJournal({ topic: "NMR", summary: "Assigned the 1H spectrum", tags: ["chem"] });
    await vault.appendJournal({ topic: "Rotovap", summary: "Dry the sample", recordedAt: "2026-01-01T00:00:00.000Z" });

    expect(first.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(first.tags).toEqual(["chem"]);
    const lines = readFileSync(join(memoryDir, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ topic: "NMR", summary: "Assigned the 1H spectrum", tags: ["chem"] });
    expect(lines[1].recordedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(readFileSync(userPath, "utf8")).toBe(before);
  });
});

describe("index and query", () => {
  it("rebuilds the FTS5 index and retrieves English, Chinese, journal, and corpus notes", async () => {
    const { vault, memoryDir, corpusDir } = setup(true);
    mkdirSync(join(memoryDir, "wiki"), { recursive: true });
    writeFileSync(join(memoryDir, "USER.md"), "# User\nConcise chemistry notes.\n");
    writeFileSync(join(memoryDir, "wiki", "nmr.md"), "# 核磁共振\nNMR spectroscopy notes: chemical shifts in ppm.\n");
    writeFileSync(join(memoryDir, "wiki", "unnamed.md"), "no markdown heading here\n");
    writeFileSync(join(corpusDir, "rotovap.md"), "# Rotovap\nRemove solvent under reduced pressure.\n");
    await vault.appendJournal({ topic: "NMR assignment", summary: "Assigned the aromatic protons", tags: ["nmr"] });

    await vault.rebuildIndex();
    expect(existsSync(join(memoryDir, "index.sqlite"))).toBe(true);

    const english = await vault.query("NMR");
    expect(english.length).toBeGreaterThan(0);
    expect(english.some((hit) => hit.snippet.toLowerCase().includes("nmr"))).toBe(true);
    expect(english.every((hit) => hit.source === "builtin.memory")).toBe(true);

    const chinese = await vault.query("核磁共振");
    expect(chinese.some((hit) => hit.locator === "wiki/nmr.md")).toBe(true);
    expect(chinese.some((hit) => hit.snippet.includes("核磁共振"))).toBe(true);

    const corpus = await vault.query("rotovap", { sourceGroup: "chem-notes" });
    expect(corpus.length).toBeGreaterThan(0);
    expect(corpus.every((hit) => hit.source === "chem-notes")).toBe(true);

    const journal = await vault.query("aromatic");
    expect(journal.some((hit) => hit.locator === "journal.jsonl:1")).toBe(true);

    const wiki = await vault.getWikiIndex();
    expect(wiki).toContain("wiki/nmr.md — 核磁共振");
    expect(wiki).toContain("unnamed.md — unnamed");
  });

  it("auto-rebuilds a deleted index on the next query", async () => {
    const { vault, memoryDir } = setup();
    mkdirSync(join(memoryDir, "wiki"), { recursive: true });
    writeFileSync(join(memoryDir, "wiki", "chem.md"), "# Chem\nNuclear magnetic resonance shifts.\n");
    await vault.rebuildIndex();

    rmSync(join(memoryDir, "index.sqlite"));
    expect(existsSync(join(memoryDir, "index.sqlite"))).toBe(false);

    const hits = await vault.query("resonance");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].locator).toBe("wiki/chem.md");
    expect(existsSync(join(memoryDir, "index.sqlite"))).toBe(true);
  });
});

describe("knowledgeVaultPart", () => {
  it("registers builtin.memory plus one source per corpus dir and closes on abort", async () => {
    const controller = new AbortController();
    const root = mkdtempSync(join(tmpdir(), "knowledge-mount-"));
    roots.push(root);
    const homeDir = join(root, "home");
    mkdirSync(join(homeDir, "memory", "wiki"), { recursive: true });
    mkdirSync(join(root, "corpus"), { recursive: true });
    writeFileSync(join(homeDir, "memory", "wiki", "alpha.md"), "# Alpha\nHello from the wiki.\n");
    writeFileSync(join(root, "corpus", "note.txt"), "Rotovap solvent removal.\n");

    const sources: KnowledgeSource[] = [];
    const tools: Array<{ name: string; execute: (args: Record<string, unknown>, ctx: any) => Promise<unknown> }> = [];
    const chassis = {
      signal: controller.signal,
      timeline: {} as WorkbenchChassis["timeline"],
      registerPanel: () => {},
      registerRole: () => {},
      registerIsolation: () => {},
      registerKnowledge: (source: KnowledgeSource) => sources.push(source),
      registerTool: (tool: any) => tools.push(tool),
      emit: () => {},
      on: () => () => {},
      getPanels: () => [],
      getRoles: () => [],
      getIsolations: () => [],
      getKnowledgeSources: () => sources,
      getTools: () => tools as any,
    } as WorkbenchChassis;

    await knowledgeVaultPart.mount(chassis, {
      workspaceDir: root,
      homeDir,
      config: { corpusDirs: [{ id: "chem", name: "Chem", dir: join(root, "corpus") }] },
    });

    expect(sources.map((source) => [source.id, source.kind])).toEqual([
      ["builtin.memory", "memory"],
      ["chem", "corpus"],
    ]);
    expect(await sources[0].getIndex?.()).toContain("wiki/alpha.md");
    const memoryHits = await sources[0].query("Hello");
    expect(memoryHits.some((hit) => hit.locator === "wiki/alpha.md")).toBe(true);
    const corpusHits = await sources[1].query("Rotovap");
    expect(corpusHits.some((hit) => hit.source === "chem")).toBe(true);

    const vaultTool = tools.find((t) => t.name === "wb_vault");
    expect(vaultTool).toBeDefined();
    await vaultTool!.execute({ action: "write", topic: "acp-lesson", summary: "Always inject MCP per-session" }, { workspaceDir: root });
    const searchRes = (await vaultTool!.execute({ action: "search", query: "per-session" }, { workspaceDir: root })) as { count: number; hits: Array<{ snippet: string }> };
    expect(searchRes.count).toBeGreaterThan(0);
    expect(searchRes.hits[0].snippet).toMatch(/per.*session/i);

    controller.abort();
  });

  it("supports wb_vault dual-ledger ttlHours transient notes, auto-archives expired notes, and never pollutes USER.md", async () => {
    const controller = new AbortController();
    const root = mkdtempSync(join(tmpdir(), "knowledge-dual-"));
    roots.push(root);
    const homeDir = join(root, "home");
    const wsDir = join(root, "ws");
    mkdirSync(join(homeDir, "memory"), { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(homeDir, "memory", "USER.md"), "# User\nGlobal stable prefs.\n", "utf8");

    const tools: Array<{ name: string; execute: (args: Record<string, unknown>, ctx: any) => Promise<unknown> }> = [];
    let bootProvider: (() => Promise<string>) | undefined;
    const chassis = {
      signal: controller.signal,
      timeline: {} as WorkbenchChassis["timeline"],
      registerPanel: () => {},
      registerRole: () => {},
      registerIsolation: () => {},
      registerKnowledge: () => {},
      registerTool: (tool: any) => tools.push(tool),
      contributeBootMemory: (fn: () => Promise<string>) => { bootProvider = fn; },
      emit: () => {},
      on: () => () => {},
      getPanels: () => [],
      getRoles: () => [],
      getIsolations: () => [],
      getKnowledgeSources: () => [],
      getTools: () => tools as any,
    } as unknown as WorkbenchChassis;

    await knowledgeVaultPart.mount(chassis, { workspaceDir: wsDir, homeDir, config: {} });
    const vaultTool = tools.find((t) => t.name === "wb_vault")!;

    const written = (await vaultTool.execute(
      { action: "write", topic: "temp-token", summary: "Use port 18888 during debug", ttlHours: 2, tags: ["tmp"] },
      { workspaceDir: wsDir },
    )) as { written: boolean; scope: string; note: { id: string } };
    expect(written).toMatchObject({ written: true, scope: "transient" });
    expect(existsSync(join(wsDir, ".workbench", "memory", "scratch-notes.jsonl"))).toBe(true);

    // USER.md and bootMemory must remain untouched by transient notes.
    expect(readFileSync(join(homeDir, "memory", "USER.md"), "utf8")).toBe("# User\nGlobal stable prefs.\n");
    const boot = await bootProvider!();
    expect(boot).toContain("Global stable prefs");
    expect(boot).not.toContain("18888");

    const readRes = (await vaultTool.execute({ action: "read_notes" }, { workspaceDir: wsDir })) as { count: number; notes: Array<{ title: string }> };
    expect(readRes.count).toBe(1);
    expect(readRes.notes[0].title).toBe("temp-token");

    const searchRes = (await vaultTool.execute({ action: "search", query: "18888" }, { workspaceDir: wsDir })) as { count: number; hits: Array<{ source: string }> };
    expect(searchRes.count).toBe(1);
    expect(searchRes.hits[0].source).toBe("transient.notes");

    // Expired note gets archived cleanly on read/search.
    const scratchDir = join(wsDir, ".workbench", "memory");
    appendScratchNote(scratchDir, {
      title: "stale-note",
      content: "expired secret 99999",
      ttlHours: 1,
      now: new Date(Date.now() - 3 * 3_600_000),
    });
    const remaining = readScratchNotes(scratchDir);
    expect(remaining.map((n) => n.title)).toEqual(["temp-token"]);
    const archived = readFileSync(join(scratchDir, "scratch-archive.jsonl"), "utf8");
    expect(archived).toContain("stale-note");
    const afterExpireSearch = (await vaultTool.execute({ action: "search", query: "99999" }, { workspaceDir: wsDir })) as { count: number };
    expect(afterExpireSearch.count).toBe(0);

    controller.abort();
  });

  it("auto-reindexes when manual edits advance file mtimeMs and scopes bootMemory lessons by workspace", async () => {
    const { root, memoryDir } = setup();
    const wsA = join(root, "proj-a");
    const wsB = join(root, "proj-b");
    mkdirSync(join(memoryDir, "wiki"), { recursive: true });
    writeFileSync(join(memoryDir, "USER.md"), "# User\nGlobal rule.\n", "utf8");
    writeFileSync(join(memoryDir, "wiki", "notes.md"), "# Notes\nInitial content.\n", "utf8");

    const vaultA = createKnowledgeVault({ memoryDir, workspaceDir: wsA });
    const vaultB = createKnowledgeVault({ memoryDir, workspaceDir: wsB });
    try {
      await vaultA.rebuildIndex();
      // Manually edit wiki/notes.md with a strictly newer mtimeMs than index.sqlite
      writeFileSync(join(memoryDir, "wiki", "notes.md"), "# Notes\nUpdated manualxylophone insight.\n", "utf8");
      const future = new Date(Date.now() + 5_000);
      utimesSync(join(memoryDir, "wiki", "notes.md"), future, future);

      const hits = await vaultA.query("manualxylophone");
      expect(hits.some((h) => h.locator === "wiki/notes.md")).toBe(true);

      await vaultA.appendJournal({ topic: "T-A", summary: "Lesson alpha only", tags: ["qa-lesson"] });
      await vaultB.appendJournal({ topic: "T-B", summary: "Lesson beta only", tags: ["qa-lesson"] });

      const snapA = await vaultA.getBootSnapshot();
      expect(snapA.userMd).toContain("Global rule");
      expect(snapA.recentJournal).toContain("Lesson alpha only");
      expect(snapA.recentJournal).not.toContain("Lesson beta only");
    } finally {
      vaultA.close();
      vaultB.close();
    }
  });
});
