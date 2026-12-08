import { describe, expect, it } from "vitest";
import { buildPreExecuteCursor, cursorEventFor, wrapToolResultContexts } from "./pulse-hooks.ts";

describe("kernel-side pre/post-execute hooks", () => {
  it("stays silent without a bound role, then reports activity and a semantic cursor", () => {
    expect(buildPreExecuteCursor({ toolName: "wb_submit" })).toBeNull();
    expect(buildPreExecuteCursor({ toolName: "" , role: { id: "worker.dev", name: "执行代理" } })).toBeNull();

    const decision = buildPreExecuteCursor({
      toolName: "wb_submit",
      args: { ticketId: "T-0011" },
      role: { id: "worker.dev", name: "执行代理", category: "worker" },
      ticketId: "T-0011",
      at: "2026-12-06T00:00:00.000Z",
    })!;
    expect(decision.activity).toMatchObject({
      at: "2026-12-06T00:00:00.000Z",
      tool: "wb_submit",
      phase: "start",
      ticketId: "T-0011",
    });
    expect(decision.activity?.summary).toContain("执行代理");
    expect(decision.activity?.summary).toContain("wb_submit");
    expect(decision.cursor).toMatchObject({
      roleId: "worker.dev",
      roleName: "执行代理",
      anchorId: "ticket:T-0011",
      target: "ticket:T-0011",
      phase: "execution",
      action: "wb_submit",
    });
    expect(decision.cursor?.intent).toContain("交卷");
  });

  it("keeps background tools cursor-free but still records real activity", () => {
    const decision = buildPreExecuteCursor({
      toolName: "write",
      args: { filePath: "src/a.ts" },
      role: { id: "worker.dev", name: "执行代理" },
    })!;
    // `write` without a ticket has no anchored surface, so no cursor payload is invented.
    expect(decision.cursor).toBeNull();
    expect(decision.activity?.summary).toContain("src/a.ts");

    expect(cursorEventFor("read", { filePath: "x" }, { id: "worker.dev", name: "执行代理" })).toBeNull();
  });

  it("anchors file-edit aliases and wb_python to the active ticket card only when ticketId is present", () => {
    for (const toolName of ["write_file", "edit_file", "wb_python"]) {
      const anchored = buildPreExecuteCursor({
        toolName,
        args: {},
        role: { id: "qa.blackbox", name: "黑盒 QA 验收" },
        ticketId: "T-0099",
      })!;
      expect(anchored.cursor).toMatchObject({
        anchorId: "ticket:T-0099",
        target: "ticket:T-0099",
        phase: "execution",
        ticketId: "T-0099",
      });
      expect(cursorEventFor(toolName, {}, { id: "qa.blackbox", name: "黑盒 QA 验收" })).toBeNull();
    }
  });

  it("wraps tool-result contexts into v4 synthetic messages and drops blanks", () => {
    expect(wrapToolResultContexts([]).additionalContexts).toEqual([]);
    expect(wrapToolResultContexts(["   ", ""]).additionalContexts).toEqual([]);

    const wrapped = wrapToolResultContexts(["同步脉冲 A", "  同步脉冲 B  "]) as {
      additionalContexts: Array<Record<string, unknown>>;
    };
    expect(wrapped.additionalContexts).toHaveLength(2);
    for (const message of wrapped.additionalContexts) {
      expect(message).toMatchObject({
        role: "user",
        source: { kind: "workbench-sync-pulse", form: "notice", summary: "sync-pulse" },
      });
      expect((message.source as { kind: string }).kind).not.toBe("plugin");
    }
    expect(wrapped.additionalContexts.map((m) => (m.content as Array<{ text: string }>)[0].text)).toEqual([
      "同步脉冲 A",
      "同步脉冲 B",
    ]);
  });
});
