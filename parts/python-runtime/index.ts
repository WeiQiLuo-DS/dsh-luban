/** python-runtime: persistent `wb_python`; variables/imports/cwd survive across calls. */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PartDefinition, WorkbenchChassis, WorkbenchToolDef } from "../../core/contracts.ts";

const BOOT_SCRIPT = fileURLToPath(new URL("./boot.py", import.meta.url));
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface PythonImage { mimeType: string; base64: string; }
export interface PythonExecResult { ok: boolean; output: string; spilledPath?: string; bytes: number; images: PythonImage[]; }
export interface PersistentPythonSessionOptions { pythonPath?: string; captureDir?: string; cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; }
interface PendingRead { size: number; resolve: (value: Buffer) => void; reject: (error: Error) => void; }

/** Locate a real Python 3 interpreter on PATH (returns an absolute path or null). */
export function detectPythonExecutable(): string | null {
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const candidate of candidates) {
    try {
      const probe = spawnSync(candidate, ["-c", "import sys; assert sys.version_info[0] == 3; print(sys.executable)"], {
        encoding: "utf8", timeout: 5000, windowsHide: true,
      });
      if (probe.error || probe.status !== 0) continue;
      const executable = (probe.stdout ?? "").trim().split(/\r?\n/).pop()?.trim();
      if (executable) return executable;
    } catch {
      // Candidate is missing or not executable; try the next name.
    }
  }
  return null;
}

function writeFrame(child: ChildProcessWithoutNullStreams, frame: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      child.stdin.off("error", onError);
      reject(error);
    };
    child.stdin.once("error", onError);
    child.stdin.write(frame, (error?: Error | null) => {
      child.stdin.off("error", onError);
      if (error) reject(error);
      else resolve();
    });
  });
}

function normalizeResponse(raw: unknown): PythonExecResult {
  if (!raw || typeof raw !== "object") throw new Error("Python runtime returned a non-object response");
  const value = raw as Record<string, unknown>;
  const images = Array.isArray(value.images)
    ? value.images.flatMap((image): PythonImage[] => {
        if (!image || typeof image !== "object") return [];
        const record = image as Record<string, unknown>;
        if (typeof record.mimeType !== "string" || typeof record.base64 !== "string") return [];
        return [{ mimeType: record.mimeType, base64: record.base64 }];
      })
    : [];
  const result: PythonExecResult = {
    ok: value.ok === true,
    output: typeof value.inlineText === "string" ? value.inlineText : "",
    bytes: typeof value.bytes === "number" && Number.isFinite(value.bytes) ? value.bytes : 0,
    images,
  };
  if (typeof value.spilledPath === "string") result.spilledPath = value.spilledPath;
  return result;
}

/** A long-lived Python interpreter; calls are serialized through one queue. */
export class PersistentPythonSession {
  private readonly options: PersistentPythonSessionOptions;
  private readonly captureDir: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private queue: Promise<void> = Promise.resolve();
  private chunks: Buffer[] = [];
  private buffered = 0;
  private pending: PendingRead | null = null;
  private deadError: Error | null = null;
  private stderrTail = "";
  private disposed = false;

  constructor(options: PersistentPythonSessionOptions = {}) {
    this.options = options;
    this.captureDir = options.captureDir ?? join(tmpdir(), "dsh-python-runtime");
  }

  get pid(): number | undefined { return this.child?.pid; }
  get isDisposed(): boolean { return this.disposed; }

  exec(code: string): Promise<PythonExecResult> {
    if (typeof code !== "string") return Promise.reject(new TypeError("code must be a string"));
    const run = this.queue.then(() => this.runWithTimeout(code));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.failPending(new Error("PersistentPythonSession has been disposed"));
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const force = setTimeout(() => child.kill("SIGKILL"), 1000);
    let hardStop: NodeJS.Timeout | undefined;
    const exited = new Promise<void>((resolve) => {
      hardStop = setTimeout(resolve, 4000);
      child.once("exit", resolve);
    });
    try { child.stdin.end(); } catch { /* Pipe already closed. */ }
    try { child.kill(); } catch { /* Process already gone. */ }
    try {
      await exited;
    } finally {
      clearTimeout(force);
      if (hardStop) clearTimeout(hardStop);
    }
  }

  private async runWithTimeout(code: string): Promise<PythonExecResult> {
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (timeoutMs <= 0) return this.runOnce(code);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.runOnce(code),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`Python execution timed out after ${timeoutMs}ms`);
            this.failPending(error);
            void this.dispose();
            reject(error);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runOnce(code: string): Promise<PythonExecResult> {
    const child = this.ensureStarted();
    if (this.deadError) throw this.deadError;
    const body = Buffer.from(code, "utf8");
    const header = Buffer.alloc(8);
    header.writeBigUInt64LE(BigInt(body.length));
    await writeFrame(child, Buffer.concat([header, body]));
    const size = Number((await this.readExact(8)).readBigUInt64LE(0));
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FRAME_BYTES) throw new Error(`Invalid Python runtime frame length: ${size}`);
    const payload = await this.readExact(size);
    let raw: unknown;
    try {
      raw = JSON.parse(payload.toString("utf8"));
    } catch {
      throw new Error("Python runtime returned malformed JSON");
    }
    return normalizeResponse(raw);
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.disposed) throw new Error("PersistentPythonSession has been disposed");
    if (this.child) return this.child;
    const pythonPath = this.options.pythonPath ?? detectPythonExecutable();
    if (!pythonPath) throw new Error("No Python 3 executable found (tried python3 and python)");
    mkdirSync(this.captureDir, { recursive: true });
    const child = spawn(pythonPath, [BOOT_SCRIPT, "--capture-dir", this.captureDir], {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env, WB_PY_CAPTURE_DIR: this.captureDir },
      stdio: "pipe",
      windowsHide: true,
    });
    this.child = child;
    this.deadError = null;
    this.stderrTail = "";
    child.unref();
    const unrefStream = (s: unknown) => (s as { unref?: () => void } | null)?.unref?.();
    unrefStream(child.stdin); unrefStream(child.stdout); unrefStream(child.stderr);
    const killOnExit = () => { try { child.kill(); } catch { /* exited */ } };
    process.once("exit", killOnExit);
    child.stdout.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      this.pumpRead();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4000);
    });
    child.on("error", (error) => {
      this.failPending(new Error(`Failed to start Python runtime: ${error.message}`));
    });
    child.stdin.on("error", (error) => this.failPending(error));
    child.on("exit", (code, signal) => {
      process.off("exit", killOnExit);
      if (this.child === child) this.child = null;
      const tail = this.stderrTail.trim();
      this.failPending(new Error(`Python runtime exited (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail}` : ""}`));
    });
    return child;
  }

  private readExact(size: number): Promise<Buffer> {
    if (this.deadError) return Promise.reject(this.deadError);
    if (this.pending) return Promise.reject(new Error("Concurrent Python protocol reads are not allowed"));
    return new Promise((resolve, reject) => {
      this.pending = { size, resolve, reject }; this.pumpRead();
    });
  }

  private pumpRead(): void {
    const pending = this.pending;
    if (!pending || this.buffered < pending.size) return;
    const merged = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.buffered);
    this.chunks = merged.length > pending.size ? [merged.subarray(pending.size)] : [];
    this.buffered = merged.length - pending.size;
    this.pending = null;
    pending.resolve(merged.subarray(0, pending.size));
  }

  private failPending(error: Error): void {
    this.deadError = error;
    const pending = this.pending;
    this.pending = null;
    pending?.reject(error);
  }
}

export const pythonRuntimePart: PartDefinition = {
  id: "python-runtime",
  name: "Persistent Python Runtime",
  summary: "One stateful wb_python tool: variables, imports, and cwd persist across calls, with image attachments and safe output spilling.",
  requires: ["python"],
  provides: ["tool:wb_python", "runtime:python"],
  standalone: true,
  isReady: () => detectPythonExecutable() !== null,
  mount(chassis: WorkbenchChassis, env): void {
    const captureDir = typeof env.config.captureDir === "string"
      ? env.config.captureDir : join(env.workspaceDir, ".workbench", "python-captures");
    const pythonPath = typeof env.config.pythonPath === "string" ? env.config.pythonPath : undefined;
    const session = new PersistentPythonSession({ pythonPath, captureDir, cwd: env.workspaceDir });
    const tool: WorkbenchToolDef = {
      name: "wb_python",
      description: "Execute Python 3 in a persistent interpreter. Variables, imports, functions, and the working directory survive between calls. Call show_image('/abs/path.png') to attach up to 2 local images (PNG/JPEG/GIF/WebP, <=5 MiB each). Combined stdout/stderr up to 16 KiB is returned inline; larger or non-UTF-8 output is spilled to a file and only its path is returned.",
      roles: ["worker", "coordinator"],
      parameters: {
        code: { type: "string", description: "Python source code to execute in the persistent interpreter.", required: true },
      },
      async execute(args) {
        if (typeof args.code !== "string") throw new TypeError("wb_python requires a string 'code' argument");
        return session.exec(args.code);
      },
    };
    chassis.registerTool(tool);
    const onAbort = () => { void session.dispose(); };
    if (chassis.signal.aborted) { onAbort(); return; }
    chassis.signal.addEventListener("abort", onAbort, { once: true });
    if (chassis.signal.aborted) onAbort();
  },
};
