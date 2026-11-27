import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkbenchChassis, WorkbenchToolDef } from "../../core/contracts.ts";
import {
  detectPythonExecutable,
  PersistentPythonSession,
  pythonRuntimePart,
  type PythonExecResult,
} from "./index.ts";

const pythonPath = detectPythonExecutable();
const tempDirs: string[] = [];
const sessions: PersistentPythonSession[] = [];

function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wb-python-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeSession(): PersistentPythonSession {
  const session = new PersistentPythonSession({
    pythonPath: pythonPath ?? undefined,
    captureDir: makeTemp(),
  });
  sessions.push(session);
  return session;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function removeTempDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // On Windows the abort-disposed Python child may still be exiting while
      // this directory is its cwd; wait for the OS to release the handle.
      if (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY") throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

// A minimal, valid 1x1 transparent PNG.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose()));
  while (tempDirs.length > 0) await removeTempDir(tempDirs.pop()!);
});

it("detectPythonExecutable returns a working interpreter", () => {
  expect(pythonPath).toBeTypeOf("string");
  expect(pythonPath).toBeTruthy();
});

const describeWithPython = pythonPath ? describe : describe.skip;

describeWithPython("PersistentPythonSession (real Python subprocess)", () => {
  it(
    "keeps variables alive across calls",
    async () => {
      const session = makeSession();
      const first = await session.exec("x = 41");
      expect(first.ok).toBe(true);
      expect(first.bytes).toBe(0);

      const second = await session.exec("print(x + 1)");
      expect(second.ok).toBe(true);
      expect(second.output).toBe("42\n");
      expect(second.bytes).toBe(3);
    },
    20_000,
  );

  it(
    "survives exceptions with prior state intact",
    async () => {
      const session = makeSession();
      await session.exec("x = 41");

      const failure = await session.exec("print(1 / 0)");
      expect(failure.ok).toBe(false);
      expect(failure.output).toContain("ZeroDivisionError");

      const next = await session.exec("print(x)");
      expect(next.ok).toBe(true);
      expect(next.output.trim()).toBe("41");
    },
    20_000,
  );

  it(
    "attaches PNG images and rejects more than two per call",
    async () => {
      const session = makeSession();
      const pngPath = join(makeTemp(), "pixel.png");
      writeFileSync(pngPath, PNG_1X1);

      const attached = await session.exec(`show_image(${JSON.stringify(pngPath)})`);
      expect(attached.ok).toBe(true);
      expect(attached.images).toHaveLength(1);
      expect(attached.images[0]?.mimeType).toBe("image/png");
      expect(attached.images[0]?.base64).toBe(PNG_1X1.toString("base64"));

      const tooMany = await session.exec(
        `show_image(${JSON.stringify(pngPath)})\nshow_image(${JSON.stringify(pngPath)})\nshow_image(${JSON.stringify(pngPath)})`,
      );
      expect(tooMany.ok).toBe(false);
      expect(tooMany.output).toContain("ValueError");
    },
    20_000,
  );

  it(
    "spills more than 16 KiB to captureDir with the complete content",
    async () => {
      const session = makeSession();
      const size = 25 * 1024;
      const result = await session.exec(`import sys\nsys.stdout.write("z" * ${size})`);

      expect(result.ok).toBe(true);
      expect(result.bytes).toBe(size);
      expect(result.spilledPath).toBeTruthy();
      expect(result.output).toContain(result.spilledPath!);
      expect(readFileSync(result.spilledPath!, "utf8")).toBe("z".repeat(size));
    },
    20_000,
  );

  it(
    "disposes cleanly without a residual process",
    async () => {
      const session = makeSession();
      const result = await session.exec("print('alive')");
      expect(result.output.trim()).toBe("alive");
      const pid = session.pid;
      expect(pid).toBeTypeOf("number");

      await session.dispose();
      await expect(session.exec("1 + 1")).rejects.toThrow(/disposed/i);

      for (let attempt = 0; attempt < 100 && isAlive(pid!); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(isAlive(pid!)).toBe(false);
    },
    20_000,
  );
});

describeWithPython("pythonRuntimePart", () => {
  it(
    "mounts wb_python for worker/coordinator roles and disposes on abort",
    async () => {
      const controller = new AbortController();
      const tools = new Map<string, WorkbenchToolDef>();
      const chassis = {
        signal: controller.signal,
        registerTool: (tool: WorkbenchToolDef) => tools.set(tool.name, tool),
      } as unknown as WorkbenchChassis;
      const workspaceDir = makeTemp();

      await pythonRuntimePart.mount(chassis, { workspaceDir, homeDir: workspaceDir, config: {} });
      const tool = tools.get("wb_python");
      expect(tool).toBeDefined();
      expect(tool!.roles).toEqual(["worker", "coordinator"]);

      const result = (await tool!.execute(
        { code: "print('mounted')" },
        { workspaceDir },
      )) as PythonExecResult;
      expect(result.ok).toBe(true);
      expect(result.output.trim()).toBe("mounted");

      controller.abort();
      await expect(tool!.execute({ code: "print('after abort')" }, { workspaceDir })).rejects.toThrow(
        /disposed/i,
      );
    },
    20_000,
  );
});
