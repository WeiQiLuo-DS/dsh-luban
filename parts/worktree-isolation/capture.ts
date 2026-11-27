import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Outputs at or below this UTF-8 byte size are returned inline. */
export const DEFAULT_INLINE_LIMIT = 16 * 1024;

export interface InlineCaptureResult {
  spilled: false;
  inlineText: string;
  bytes: number;
}

export interface SpilledCaptureResult {
  spilled: true;
  path: string;
  bytes: number;
  notice: string;
}

export type CaptureResult = InlineCaptureResult | SpilledCaptureResult;

/** Strictly decode UTF-8, returning undefined for malformed byte sequences. */
function decodeUtf8(buf: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return undefined;
  }
}

/**
 * Keep small, valid UTF-8 output inline. Anything over the limit or containing
 * malformed bytes is written losslessly to captureDir and only a path is returned.
 */
export function captureOutput(
  input: Buffer | string,
  captureDir: string,
  limitBytes: number = DEFAULT_INLINE_LIMIT,
): CaptureResult {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  const limit = Number.isFinite(limitBytes) && limitBytes >= 0 ? limitBytes : DEFAULT_INLINE_LIMIT;
  const inlineText = decodeUtf8(buf);

  if (inlineText !== undefined && buf.byteLength <= limit) {
    return { spilled: false, inlineText, bytes: buf.byteLength };
  }

  mkdirSync(captureDir, { recursive: true });
  const path = join(captureDir, `capture-${randomBytes(8).toString("hex")}.log`);
  writeFileSync(path, buf);
  const reason =
    inlineText === undefined ? "contains invalid UTF-8" : `exceeds the ${limit}-byte inline limit`;
  return {
    spilled: true,
    path,
    bytes: buf.byteLength,
    notice: `Output ${reason} (${buf.byteLength} bytes); full output saved to ${path}.`,
  };
}

export interface RunCaptureOptions {
  cwd: string;
  captureDir: string;
  limitBytes?: number;
  timeoutMs?: number;
}

export type RunCaptureResult = { exitCode: number } & CaptureResult;

/** Run a shell command with merged stdout/stderr and apply the capture policy. */
export function runWithCapture(command: string, opts: RunCaptureOptions): Promise<RunCaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: opts.cwd,
      shell: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let timedOut = false;
    const timer =
      opts.timeoutMs !== undefined && opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, opts.timeoutMs)
        : undefined;

    const collect = (chunk: Buffer) => chunks.push(chunk);
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      try {
        resolve({
          exitCode: code ?? (timedOut || signal ? 1 : 0),
          ...captureOutput(Buffer.concat(chunks), opts.captureDir, opts.limitBytes),
        });
      } catch (err) {
        reject(err);
      }
    });
  });
}
