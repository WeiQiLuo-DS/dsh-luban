/** python-runtime: persistent `wb_python`; variables/imports/cwd survive across calls, isolated per session/cwd. */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PartDefinition, WorkbenchChassis, WorkbenchToolDef } from "../../core/contracts.ts";

const BOOT_SCRIPT = fileURLToPath(new URL("./boot.py", import.meta.url));
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_POOL_SIZE = 8;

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
  if (!raw || typeof raw !== "object") throw new Error("Python 运行时返回了非对象响应");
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
    if (typeof code !== "string") return Promise.reject(new TypeError("code 必须为字符串"));
    const run = this.queue.then(() => this.runWithTimeout(code));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    this.chunks = [];
    this.buffered = 0;
    this.failPending(new Error("PersistentPythonSession has been disposed"));
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const force = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* exited */ } }, 1000);
    force.unref();
    let hardStop: NodeJS.Timeout | undefined;
    const exited = new Promise<void>((resolve) => {
      hardStop = setTimeout(resolve, 4000);
      hardStop.unref();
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

  /** Terminate only the timed-out child process so the session auto-recovers on next exec(). */
  private resetOnTimeout(error: Error): void {
    const child = this.child;
    this.child = null;
    this.chunks = [];
    this.buffered = 0;
    this.failPending(error);
    this.deadError = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.stdin.end(); } catch { /* Pipe already closed. */ }
    try { child.kill(); } catch { /* Process already gone. */ }
    const force = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      } catch { /* exited */ }
    }, 500);
    force.unref();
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
            const error = new Error(`Python 执行超时（>${timeoutMs}ms），已重置当前子进程，下次调用将自动恢复`);
            this.resetOnTimeout(error);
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
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FRAME_BYTES) {
      throw new Error(`Python 运行时返回非法帧长度: ${size}`);
    }
    const payload = await this.readExact(size);
    let raw: unknown;
    try {
      raw = JSON.parse(payload.toString("utf8"));
    } catch {
      throw new Error("Python 运行时返回了无法解析的 JSON");
    }
    return normalizeResponse(raw);
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.disposed) throw new Error("PersistentPythonSession has been disposed");
    if (this.child) return this.child;
    const pythonPath = this.options.pythonPath ?? detectPythonExecutable();
    if (!pythonPath) throw new Error("未找到可用的 Python 3 可执行文件（已尝试 python3 与 python）");
    mkdirSync(this.captureDir, { recursive: true });
    this.chunks = [];
    this.buffered = 0;
    this.deadError = null;
    this.stderrTail = "";
    const child = spawn(pythonPath, [BOOT_SCRIPT, "--capture-dir", this.captureDir], {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env, WB_PY_CAPTURE_DIR: this.captureDir },
      stdio: "pipe",
      windowsHide: true,
    });
    this.child = child;
    child.unref();
    const unrefStream = (s: unknown) => (s as { unref?: () => void } | null)?.unref?.();
    unrefStream(child.stdin); unrefStream(child.stdout); unrefStream(child.stderr);
    const killOnExit = () => { try { child.kill(); } catch { /* exited */ } };
    process.once("exit", killOnExit);
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      this.pumpRead();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4000);
    });
    child.on("error", (error) => {
      if (this.child !== child) return;
      this.failPending(new Error(`启动 Python 运行时失败: ${error.message}`));
    });
    child.stdin.on("error", (error) => {
      if (this.child !== child) return;
      this.failPending(error);
    });
    child.on("exit", (code, signal) => {
      process.off("exit", killOnExit);
      if (this.child !== child) return;
      this.child = null;
      const tail = this.stderrTail.trim();
      this.failPending(new Error(`Python 运行时意外退出 (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail}` : ""}`));
    });
    return child;
  }

  private readExact(size: number): Promise<Buffer> {
    if (this.deadError) return Promise.reject(this.deadError);
    if (this.pending) return Promise.reject(new Error("不允许并发读取 Python 协议帧"));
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

interface PoolEntry { session: PersistentPythonSession; lastUsed: number; active: number; }

export const pythonRuntimePart: PartDefinition = {
  id: "python-runtime",
  name: "常驻 Python 运行时",
  summary: "按会话与工作目录隔离的常驻 wb_python 工具：跨轮次保留内存变量与目录，支持超时自愈、图片展示与安全溢出落盘。",
  requires: ["python"],
  provides: ["tool:wb_python", "runtime:python"],
  standalone: true,
  isReady: () => detectPythonExecutable() !== null,
  mount(chassis: WorkbenchChassis, env): void {
    const captureDir = typeof env.config.captureDir === "string"
      ? env.config.captureDir : join(env.workspaceDir, ".workbench", "python-captures");
    const pythonPath = typeof env.config.pythonPath === "string" ? env.config.pythonPath : undefined;
    const timeoutMs = typeof env.config.pythonTimeoutMs === "number" ? env.config.pythonTimeoutMs : undefined;
    const pool = new Map<string, PoolEntry>();
    let aborted = chassis.signal.aborted;

    function acquireSession(key: string, cwd: string): PoolEntry {
      const existing = pool.get(key);
      if (existing && !existing.session.isDisposed) {
        existing.lastUsed = Date.now();
        return existing;
      }
      if (pool.size >= MAX_POOL_SIZE) {
        let victimKey: string | undefined;
        let victimTime = Infinity;
        for (const [k, entry] of pool.entries()) {
          if (entry.active === 0 && entry.lastUsed < victimTime) {
            victimKey = k;
            victimTime = entry.lastUsed;
          }
        }
        if (victimKey) {
          const victim = pool.get(victimKey);
          pool.delete(victimKey);
          if (victim) void victim.session.dispose();
        }
      }
      const created: PoolEntry = {
        session: new PersistentPythonSession({ pythonPath, captureDir, cwd, timeoutMs }),
        lastUsed: Date.now(),
        active: 0,
      };
      pool.set(key, created);
      return created;
    }

    const tool: WorkbenchToolDef = {
      name: "wb_python",
      description:
        "在按会话与工作目录隔离的常驻 Python 3 解释器中执行代码（跨轮次保留变量、导入模块与当前目录，单次超时后自动重建恢复）。调用 show_image('/abs/path.png') 可附带最多 2 张本地图片（PNG/JPEG/GIF/WebP，单张 ≤5 MiB）；16 KiB 以内的输出直接内联返回，超长或非 UTF-8 输出自动落盘并返回文件路径。",
      roles: ["worker", "coordinator", "qa"],
      parameters: {
        code: { type: "string", description: "要在常驻 Python 解释器中执行的源码。", required: true },
      },
      async execute(args, callCtx) {
        if (aborted) throw new Error("Python runtime pool has been disposed");
        if (typeof args.code !== "string") throw new TypeError("wb_python 需要字符串类型的 code 参数");
        const cwd = callCtx.cwd || env.workspaceDir;
        const key = `${callCtx.sessionId || callCtx.actor || "default"}::${cwd}`;
        const entry = acquireSession(key, cwd);
        entry.active += 1;
        entry.lastUsed = Date.now();
        try {
          return await entry.session.exec(args.code);
        } finally {
          entry.active = Math.max(0, entry.active - 1);
          entry.lastUsed = Date.now();
        }
      },
    };
    chassis.registerTool(tool);
    const onAbort = () => {
      aborted = true;
      for (const entry of pool.values()) void entry.session.dispose();
      pool.clear();
    };
    if (chassis.signal.aborted) { onAbort(); return; }
    chassis.signal.addEventListener("abort", onAbort, { once: true });
    if (chassis.signal.aborted) onAbort();
  },
};
