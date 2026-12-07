import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EXPECTED_PARTS,
  HOST_SEAMS,
  formatDoctorReport,
  resolveEndpointFor,
  runDoctor,
} from "../scripts/doctor.mjs";

const tempDirs: string[] = [];
const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const GOOD_LOADER = `export default function register(ctx) {
  ctx.on("tools/post-execute", () => [{
    additionalContexts: [{ source: { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" } }],
  }]);
  ctx.systemPrompt.section({ name: "dsh-workbench-v2", order: 3, text: "frozen" });
}
`;

function makeHostWorkspace(options: { loader?: string; dropClient?: boolean; dropKernel?: boolean; dropConfinement?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "wb-doctor-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "loader"), { recursive: true });
  mkdirSync(join(dir, "client"), { recursive: true });
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "parts", "role-confinement"), { recursive: true });
  writeFileSync(join(dir, "loader", "index.js"), options.loader ?? GOOD_LOADER, "utf8");
  writeFileSync(join(dir, "parts", "role-confinement", "index.ts"), "export {};\n", "utf8");
  if (!options.dropClient) {
    writeFileSync(
      join(dir, "client", "index.js"),
      "// shell.overlay\nvar Z_BASE = 860;\n// .dsh-wb-root{position:fixed;top:0;left:0;width:0;height:0;z-index:850}\n",
      "utf8",
    );
  }
  if (!options.dropKernel) writeFileSync(join(dir, "dist", "active.json"), '{"current":"releases/v1/kernel.mjs"}\n', "utf8");
  if (options.dropConfinement) rmSync(join(dir, "parts", "role-confinement"), { recursive: true, force: true });
  return dir;
}

interface MockModel {
  config?: unknown;
  parts?: unknown;
  failRoutes?: string[];
}

async function startMock(model: MockModel): Promise<string> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (model.failRoutes?.includes(path)) {
      res.statusCode = 500;
      res.end("boom");
      return;
    }
    const payload =
      path === "/config" ? model.config
        : path === "/parts" ? model.parts
          : path === "/state" ? { blueprint: { nodes: [] }, tickets: {} }
            : path === "/manual" ? { ok: true, markdown: "# manual" }
              : undefined;
    if (payload === undefined) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  servers.push({ close: () => new Promise<void>((resolve) => server.close(() => resolve())) });
  return `http://127.0.0.1:${port}`;
}

const healthyConfig = { sessionControllerReady: true, llmReady: true, disabledParts: [] as string[], maxConcurrentWorkers: 2 };
const healthyParts = EXPECTED_PARTS.map((id) => ({ id, status: "active" }));

describe("doctor (host seam health check)", () => {
  it("declares exactly 7 seams and the 16 bottom-board parts", () => {
    expect(HOST_SEAMS.map((seam) => seam.seam)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(EXPECTED_PARTS).toHaveLength(16);
    expect(new Set(EXPECTED_PARTS).size).toBe(16);
    expect(EXPECTED_PARTS).toContain("host-reloader");
    expect(EXPECTED_PARTS).toContain("remote-commander");
  });

  it("reports all PASS on a healthy host and keeps the JSON contract stable", async () => {
    const apiBase = await startMock({ config: healthyConfig, parts: healthyParts });
    const workspaceDir = makeHostWorkspace();

    const result = await runDoctor({ workspaceDir, apiBase });

    expect(result.ok).toBe(true);
    expect(result.checks.every((check) => check.status === "PASS")).toBe(true);
    for (const check of result.checks) {
      expect(typeof check.id).toBe("string");
      expect(typeof check.seam).toBe("number");
      expect(["PASS", "WARN", "FAIL"]).toContain(check.status);
      expect(typeof check.detail).toBe("string");
      expect(HOST_SEAMS.some((seam) => seam.seam === check.seam)).toBe(true);
    }
    // 四个 HTTP 探针都真的打到了
    expect(result.checks.filter((check) => check.id.startsWith("http-")).map((check) => check.id)).toEqual([
      "http-config", "http-state", "http-parts", "http-manual",
    ]);
  });

  it("treats a human-disabled part as WARN, not FAIL", async () => {
    const apiBase = await startMock({ config: { ...healthyConfig, disabledParts: ["temporal-pulse"] }, parts: healthyParts });
    const result = await runDoctor({ workspaceDir: makeHostWorkspace(), apiBase });

    expect(result.ok).toBe(true);
    const partsCheck = result.checks.find((check) => check.id === "parts-complete");
    expect(partsCheck?.status).toBe("WARN");
    expect(partsCheck?.detail).toContain("temporal-pulse");
  });

  it("warns (not fails) when the static shell is stale and the silent reloader can fix it", async () => {
    const apiBase = await startMock({ config: { ...healthyConfig, shellDirty: true }, parts: healthyParts });
    const dirty = await runDoctor({ workspaceDir: makeHostWorkspace(), apiBase });
    expect(dirty.ok).toBe(true);
    expect(dirty.checks.find((check) => check.id === "shell-freshness")).toMatchObject({ status: "WARN", seam: 4 });
    expect(dirty.checks.find((check) => check.id === "shell-freshness")?.detail).toContain("静默");

    const cleanBase = await startMock({ config: { ...healthyConfig, shellDirty: false }, parts: healthyParts });
    const clean = await runDoctor({ workspaceDir: makeHostWorkspace(), apiBase: cleanBase });
    expect(clean.checks.find((check) => check.id === "shell-freshness")?.status).toBe("PASS");
  });

  it("fails when sessionController or llm seams are not ready", async () => {
    const apiBase = await startMock({
      config: { ...healthyConfig, sessionControllerReady: false, llmReady: false },
      parts: healthyParts,
    });
    const result = await runDoctor({ workspaceDir: makeHostWorkspace(), apiBase });

    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === "session-controller")).toMatchObject({ status: "FAIL", seam: 2 });
    expect(result.checks.find((check) => check.id === "llm-adapter")).toMatchObject({ status: "FAIL", seam: 5 });
  });

  it("fails when a bottom-board part disappears, and when an HTTP route is gone", async () => {
    const parts = healthyParts.filter((part) => part.id !== "virtual-cursors");
    const apiBase = await startMock({ config: healthyConfig, parts, failRoutes: ["/state"] });
    const result = await runDoctor({ workspaceDir: makeHostWorkspace(), apiBase });

    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === "parts-complete")?.status).toBe("FAIL");
    expect(result.checks.find((check) => check.id === "parts-complete")?.detail).toContain("virtual-cursors");
    expect(result.checks.find((check) => check.id === "http-state")).toMatchObject({ status: "FAIL", seam: 4 });
  });

  it("fails the local artifacts when the shell loses its v4 source marker or the kernel is unbuilt", async () => {
    const apiBase = await startMock({ config: healthyConfig, parts: healthyParts });
    const workspaceDir = makeHostWorkspace({
      loader: 'export default function register() { /* stale shell: no pulse source, no systemPrompt */ }\n',
      dropKernel: true,
      dropClient: true,
      dropConfinement: true,
    });

    const result = await runDoctor({ workspaceDir, apiBase });

    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === "loader-sync-pulse")).toMatchObject({ status: "FAIL", seam: 1 });
    expect(result.checks.find((check) => check.id === "loader-system-prompt")).toMatchObject({ status: "FAIL", seam: 6 });
    expect(result.checks.find((check) => check.id === "client-overlay")).toMatchObject({ status: "FAIL", seam: 7 });
    expect(result.checks.find((check) => check.id === "active-kernel")).toMatchObject({ status: "FAIL", seam: 4 });
    expect(result.checks.find((check) => check.id === "role-confinement")).toMatchObject({ status: "FAIL", seam: 3 });
  });

  it("degrades honestly instead of throwing when no endpoint file exists", async () => {
    const workspaceDir = makeHostWorkspace();
    const missingEndpoint = join(workspaceDir, "nope", "runtime-endpoint.json");

    const result = await runDoctor({ workspaceDir, endpointFile: missingEndpoint });

    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === "endpoint-file")).toMatchObject({ status: "FAIL", seam: 4 });
    expect(result.checks.find((check) => check.id === "http-config")?.status).toBe("FAIL");
    expect(result.checks.find((check) => check.id === "session-controller")?.status).toBe("FAIL");
  });

  it("resolves the endpoint from an explicit file and reports unreadable ones as invalid", () => {
    const dir = mkdtempSync(join(tmpdir(), "wb-doctor-endpoint-"));
    tempDirs.push(dir);
    const good = join(dir, "runtime-endpoint.json");
    writeFileSync(good, JSON.stringify({ apiBase: "http://127.0.0.1:4321/api/workbench-v2/" }), "utf8");
    expect(resolveEndpointFor({ endpointFile: good })).toMatchObject({
      apiBase: "http://127.0.0.1:4321/api/workbench-v2",
      source: "file",
    });

    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{not json", "utf8");
    expect(resolveEndpointFor({ endpointFile: broken })).toMatchObject({ apiBase: undefined, source: "invalid" });

    expect(resolveEndpointFor({ endpointFile: join(dir, "absent.json") })).toMatchObject({ source: "missing" });
  });

  it("renders a human report that tags every check and points at the seam doc", async () => {
    const apiBase = await startMock({ config: { ...healthyConfig, llmReady: false }, parts: healthyParts });
    const report = formatDoctorReport(await runDoctor({ workspaceDir: makeHostWorkspace(), apiBase }));

    expect(report).toContain("[PASS]");
    expect(report).toContain("[FAIL] llm-adapter · 焊点 5");
    expect(report).toContain("docs/HOST-SEAMS.md");
  });

  it("detects legacy full-screen/high-z client bundles in client-overlay", async () => {
    const apiBase = await startMock({ config: healthyConfig, parts: healthyParts });
    const dir = makeHostWorkspace();
    writeFileSync(join(dir, "client", "index.js"), ".dsh-wb-root{position:fixed;inset:0;z-index:2147483000}", "utf8");

    const result = await runDoctor({ workspaceDir: dir, apiBase });
    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === "client-overlay")?.status).toBe("FAIL");
  });
});
