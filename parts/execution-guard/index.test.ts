import { describe, expect, it } from "vitest";
import { createKernel } from "../../core/kernel.ts";
import { ExecutionGuard, executionGuardPart, getExecutionGuard } from "./index.ts";

describe("execution-guard", () => {
  it("unconditionally blocks process-kill commands unless explicitly approved by human", async () => {
    const guard = new ExecutionGuard();
    for (const cmd of [
      "Stop-Process -Name MestReNova -Force",
      "taskkill /F /IM ChemDraw.exe",
      "kill -9 12345",
      "pkill python",
    ]) {
      const res = await guard.checkToolCall("s1", "pwsh", { command: cmd });
      expect(res.allow).toBe(false);
      expect(res.rule).toBe("process-kill");
      expect(res.reason).toContain("人类");
    }

    const approved = await guard.checkToolCall("s1", "pwsh", {
      command: "# 用户已授权关闭：你关吧\nStop-Process -Name demo",
    });
    expect(approved.allow).toBe(true);
  });

  it("blocks broken JSON/JS syntax before write while allowing valid code silently", async () => {
    const guard = new ExecutionGuard();
    const badJson = await guard.checkToolCall("s1", "write", { file_path: "a.json", content: "{ bad json" });
    expect(badJson.allow).toBe(false);
    expect(badJson.rule).toBe("syntax-error");

    const goodJson = await guard.checkToolCall("s1", "write", { file_path: "a.json", content: '{"ok":true}' });
    expect(goodJson.allow).toBe(true);

    const badJs = await guard.checkToolCall("s1", "write", { file_path: "a.mjs", content: "export const x = (((;" });
    expect(badJs.allow).toBe(false);
    expect(badJs.rule).toBe("syntax-error");

    const goodJs = await guard.checkToolCall("s1", "write", { file_path: "a.mjs", content: "export const x = 42;\n" });
    expect(goodJs.allow).toBe(true);
  });

  it("warns at 3rd and breaks at 5th identical write-like tool retry", async () => {
    const guard = new ExecutionGuard();
    const args = { command: "mkdir foo && echo hi > foo/a.txt" };
    expect((await guard.checkToolCall("s2", "bash", args)).allow).toBe(true);
    expect((await guard.checkToolCall("s2", "bash", args)).allow).toBe(true);
    const third = await guard.checkToolCall("s2", "bash", args);
    expect(third.allow).toBe(true);
    expect(third.mode).toBe("warn");
    expect((await guard.checkToolCall("s2", "bash", args)).allow).toBe(true);
    const fifth = await guard.checkToolCall("s2", "bash", args);
    expect(fifth.allow).toBe(false);
    expect(fifth.rule).toBe("repeat-signature");
  });

  it("mounts cleanly onto kernel chassis and detects interrupted sessions", async () => {
    const k = await createKernel({ workspaceDir: process.cwd(), homeDir: process.cwd(), parts: [executionGuardPart] });
    const guard = getExecutionGuard(k.getChassis());
    expect(guard).toBeDefined();
    expect(guard!.isInterruptedSession([{ type: "turn/end", reason: "interrupted" }])).toBe(true);
    expect(guard!.isInterruptedSession([{ type: "turn/end", reason: "complete" }])).toBe(false);
    await k.dispose();
  });

  it("defers generic repeat reminders when deferRepeatToHost=true while keeping process-kill and syntax gates", async () => {
    const guard = new ExecutionGuard({ deferRepeatToHost: true });
    const args = { command: "mkdir foo && echo hi > foo/a.txt" };
    for (let i = 0; i < 6; i += 1) {
      expect((await guard.checkToolCall("s3", "bash", args)).allow).toBe(true);
    }
    expect((await guard.checkToolCall("s3", "pwsh", { command: "taskkill /F /IM notepad.exe" })).allow).toBe(false);
    expect((await guard.checkToolCall("s3", "write", { file_path: "x.json", content: "{" })).allow).toBe(false);
  });
});
