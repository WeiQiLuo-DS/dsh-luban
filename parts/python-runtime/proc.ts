/** Low-level Python 3 detection, frame I/O, response normalization, and tree termination. */
import { execFile, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface PythonImage { mimeType: string; base64: string; }
export interface PythonExecResult { ok: boolean; output: string; spilledPath?: string; bytes: number; images: PythonImage[]; }
export interface PersistentPythonSessionOptions { pythonPath?: string; captureDir?: string; cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; }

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

export function writeFrame(child: ChildProcessWithoutNullStreams, frame: Buffer): Promise<void> {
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

export function normalizeResponse(raw: unknown): PythonExecResult {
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

export function killProcessTree(child: ChildProcessWithoutNullStreams, force = false): void {
  const pid = child.pid;
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, () => {});
    } catch { /* fallback below */ }
  }
  try {
    child.kill(force ? "SIGKILL" : undefined);
  } catch {
    /* already exited */
  }
}
