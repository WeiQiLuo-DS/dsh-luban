import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KernelRuntime, TimelineEvent } from "../../core/contracts.ts";
import { createKernel } from "../../core/kernel.ts";
import { TimelineStore } from "../../core/timeline.ts";
import {
  blackboxQaPart,
  formatReviewMarkdown,
  parseReviewMarkdown,
  submitBlackboxReview,
  validateVerdict,
} from "./index.ts";

const tempDirs: string[] = [];
const kernels: KernelRuntime[] = [];

const makeTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wb-blackbox-qa-"));
  tempDirs.push(dir);
  return dir;
};

const makeTicket = (ticketsRoot: string, ticketId: string, column = "in-review"): string => {
  const dir = join(ticketsRoot, column, ticketId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `# ${ticketId}\n`, "utf8");
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ id: ticketId }), "utf8");
  return dir;
};

const readTimeline = (file: string): TimelineEvent[] => {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TimelineEvent);
};

afterEach(async () => {
  while (kernels.length > 0) await kernels.pop()!.dispose();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("validateVerdict", () => {
  it("forbids pass whenever any core path is still missing", () => {
    expect(() =>
      validateVerdict({
        verdict: "pass",
        missingBlocks: ["离线导出", "移动端深链"],
        report: "我在影子环境里体验了主要路径。",
      }),
    ).toThrow(/missingBlocks/);

    expect(
      validateVerdict({
        verdict: "pass",
        missingBlocks: [],
        report: "主要路径已全部实测。",
      }),
    ).toEqual({ verdict: "pass", missingBlocks: [], report: "主要路径已全部实测。" });

    expect(() =>
      validateVerdict({ verdict: "pass", missingBlocks: [""], report: "空标签也不能放行。" }),
    ).toThrow(/missingBlocks/);

    expect(
      validateVerdict({
        verdict: "blocked",
        missingBlocks: ["离线导出"],
        report: "离线导出依赖尚未就绪。",
      }),
    ).toMatchObject({ verdict: "blocked", missingBlocks: ["离线导出"] });
  });

  it("rejects unknown verdicts and empty reports", () => {
    expect(() =>
      validateVerdict({ verdict: "maybe" as never, report: "..." }),
    ).toThrow(/Invalid verdict/);
    expect(() => validateVerdict({ verdict: "fail", report: "   \n\t " })).toThrow(
      /non-empty/,
    );
  });
});

describe("formatReviewMarkdown / parseReviewMarkdown", () => {
  it("round-trips a 12,000+ character report without losing a single newline", () => {
    const sentence =
      "我作为完全不看源码的真实用户，从首页进入核心流程，点击、等待、返回、再前进，界面状态和错误提示都保持稳定。";
    const body = Array.from({ length: 70 }, (_, index) =>
      [
        `### ${index + 1}. 第 ${index + 1} 个真实体验`,
        "",
        sentence.repeat(3),
        "",
        "- 观察 A：状态保持",
        "- 观察 B：刷新后一致",
        "",
        "> 引用块与 **Markdown** 排版原样保留。",
      ].join("\n"),
    ).join("\n\n");
    const report = `# 真实用户视角体验报告\n\n${body}\n\n\`\`\`text\n尾随换行与代码块\n\`\`\`\n\n`;
    expect(report.length).toBeGreaterThan(12_000);

    const markdown = formatReviewMarkdown({
      verdict: "fail",
      missingBlocks: ["移动端", "离线导出"],
      report,
    });
    expect(markdown.startsWith('verdict: fail\nmissing_blocks: ["移动端","离线导出"]\n\n')).toBe(
      true,
    );

    const parsed = parseReviewMarkdown(markdown);
    expect(parsed).toEqual({
      verdict: "fail",
      missingBlocks: ["移动端", "离线导出"],
      report,
    });
    expect(parsed.report.length).toBe(report.length);
  });

  it("preserves leading whitespace, blank lines, and CRLF report content exactly", () => {
    const tricky = "  \n\n# 标题\n\n- 列表\n\n尾随空格  \n\n";
    const parsed = parseReviewMarkdown(
      formatReviewMarkdown({ verdict: "blocked", missingBlocks: ["通知"], report: tricky }),
    );
    expect(parsed.report).toBe(tricky);

    const crlf = "verdict: pass\r\nmissing_blocks: []\r\n\r\n第一行\r\n第二行\r\n";
    expect(parseReviewMarkdown(crlf)).toEqual({
      verdict: "pass",
      missingBlocks: [],
      report: "第一行\r\n第二行\r\n",
    });
  });

  it("rejects malformed headers and invalid missing_blocks JSON", () => {
    expect(() => parseReviewMarkdown("verdict: pass\n\nbody")).toThrow(/Invalid review.md/);
    expect(() =>
      parseReviewMarkdown("verdict: pass\nmissing_blocks: nope\n\nbody"),
    ).toThrow(/missing_blocks JSON/);
    expect(() =>
      parseReviewMarkdown("verdict: pass\nmissing_blocks: {}\n\nbody"),
    ).toThrow(/array/);
    expect(() =>
      parseReviewMarkdown("verdict: pass\nmissing_blocks: null\n\nbody"),
    ).toThrow(/array/);
  });
});

describe("submitBlackboxReview", () => {
  it("writes review.md and atomically archives a passing ticket under done/", async () => {
    const dir = makeTemp();
    const ticketsRoot = join(dir, "tickets");
    const source = makeTicket(ticketsRoot, "w7-qa");
    const timelineFile = join(dir, "timeline.jsonl");
    const timeline = new TimelineStore(timelineFile);
    const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const report = "# 报告\n\n全部核心路径已由真实用户视角走通。";

    const submission = await submitBlackboxReview({
      ticketsRoot,
      timeline,
      emit: (event, payload) => emitted.push({ event, payload: payload as Record<string, unknown> }),
      ticketId: "w7-qa",
      verdict: "pass",
      report,
      actor: "@qa",
    });

    expect(submission.moved).toBe(true);
    expect(existsSync(source)).toBe(false);
    const archived = join(ticketsRoot, "done", "w7-qa");
    expect(submission.ticketDir).toBe(archived);
    expect(submission.reviewPath).toBe(join(archived, "review.md"));
    expect(existsSync(join(archived, "ticket.md"))).toBe(true);
    expect(existsSync(join(archived, "meta.json"))).toBe(true);
    expect(parseReviewMarkdown(readFileSync(join(archived, "review.md"), "utf8"))).toEqual({
      verdict: "pass",
      missingBlocks: [],
      report,
    });

    const events = readTimeline(timelineFile);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "ticket",
      topic: "w7-qa",
      actor: "@qa",
      data: {
        ticketId: "w7-qa",
        verdict: "pass",
        missingBlocks: [],
        moved: true,
        reviewPath: join(archived, "review.md"),
      },
    });
    expect(events[0].summary).toContain("moved to done");

    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe("qa.reviewed");
    expect(emitted[0].payload).toMatchObject({
      ticketId: "w7-qa",
      verdict: "pass",
      moved: true,
      event: { kind: "ticket", seq: 1 },
    });
  });

  it("keeps fail and blocked tickets in in-review/ with a readable review.md", async () => {
    for (const verdict of ["fail", "blocked"] as const) {
      const dir = makeTemp();
      const ticketsRoot = join(dir, "tickets");
      const ticketId = `w7-${verdict}`;
      const source = makeTicket(ticketsRoot, ticketId);
      const timeline = new TimelineStore(join(dir, "timeline.jsonl"));
      const report = `# ${verdict}\n\n真实用户视角长报告：核心路径暂未达标。`;

      const submission = await submitBlackboxReview({
        ticketsRoot,
        timeline,
        emit: () => {},
        ticketId,
        verdict,
        missingBlocks: ["移动端"],
        report,
      });

      expect(submission.moved).toBe(false);
      expect(existsSync(source)).toBe(true);
      expect(existsSync(join(ticketsRoot, "done", ticketId))).toBe(false);
      expect(parseReviewMarkdown(readFileSync(join(source, "review.md"), "utf8"))).toEqual({
        verdict,
        missingBlocks: ["移动端"],
        report,
      });
    }
  });

  it("rejects a pass with missing blocks before touching the ticket or timeline", async () => {
    const dir = makeTemp();
    const ticketsRoot = join(dir, "tickets");
    const source = makeTicket(ticketsRoot, "w7-guard");
    const timelineFile = join(dir, "timeline.jsonl");
    const timeline = new TimelineStore(timelineFile);

    await expect(
      submitBlackboxReview({
        ticketsRoot,
        timeline,
        emit: () => {},
        ticketId: "w7-guard",
        verdict: "pass",
        missingBlocks: ["离线导出"],
        report: "报告",
      }),
    ).rejects.toThrow(/missingBlocks/);
    expect(existsSync(join(source, "review.md"))).toBe(false);
    expect(readTimeline(timelineFile)).toHaveLength(0);
  });

  it("rejects unknown tickets", async () => {
    const dir = makeTemp();
    const ticketsRoot = join(dir, "tickets");
    mkdirSync(join(ticketsRoot, "in-review"), { recursive: true });

    await expect(
      submitBlackboxReview({
        ticketsRoot,
        timeline: new TimelineStore(join(dir, "timeline.jsonl")),
        emit: () => {},
        ticketId: "absent",
        verdict: "fail",
        report: "报告",
      }),
    ).rejects.toThrow(/not found/);
  });

  it("appends a lesson pulse only when the lesson is non-empty", async () => {
    const dir = makeTemp();
    const ticketsRoot = join(dir, "tickets");
    makeTicket(ticketsRoot, "w7-lesson");
    const timelineFile = join(dir, "timeline.jsonl");
    const timeline = new TimelineStore(timelineFile);
    const emitted: Record<string, unknown>[] = [];

    await submitBlackboxReview({
      ticketsRoot,
      timeline,
      emit: (_event, payload) => emitted.push(payload as Record<string, unknown>),
      ticketId: "w7-lesson",
      verdict: "fail",
      report: "报告",
      lesson: "  跨任务经验：先跑 typecheck 再跑 test。  ",
    });

    const events = readTimeline(timelineFile);
    expect(events.map((event) => event.kind)).toEqual(["ticket", "lesson"]);
    expect(events[1]).toMatchObject({
      kind: "lesson",
      topic: "w7-lesson",
      actor: "qa",
      summary: "跨任务经验：先跑 typecheck 再跑 test。",
    });
    expect((emitted[0].lessonEvent as TimelineEvent).kind).toBe("lesson");

    makeTicket(ticketsRoot, "w7-blank-lesson");
    await submitBlackboxReview({
      ticketsRoot,
      timeline,
      emit: () => {},
      ticketId: "w7-blank-lesson",
      verdict: "blocked",
      report: "另一份报告",
      lesson: "   ",
    });
    expect(readTimeline(timelineFile).filter((event) => event.kind === "lesson")).toHaveLength(1);
  });

  it("embeds blueprintCheck cleanly in review.md and blocks move to done/ when a finalize hook reports conflict", async () => {
    const dir = makeTemp();
    const ticketsRoot = join(dir, "tickets");
    const source = makeTicket(ticketsRoot, "w7-merge");
    const timeline = new TimelineStore(join(dir, "timeline.jsonl"));
    const emitted: string[] = [];

    const blocked = await submitBlackboxReview({
      ticketsRoot,
      workspaceDir: dir,
      timeline,
      emit: (ev) => emitted.push(ev),
      ticketId: "w7-merge",
      verdict: "pass",
      report: "真机路径通过。",
      blueprintCheck: "与蓝图 node-1 一致，无降级，尚缺导出模块。",
      finalizeHooks: [
        async () => ({ ok: false, conflict: true, detail: "CONFLICT (content): Merge conflict in src/app.ts" }),
      ],
    });

    expect(blocked.moved).toBe(false);
    expect(blocked.merged).toBe(false);
    expect(blocked.conflict).toBe(true);
    expect(blocked.mergeDetail).toContain("Merge conflict");
    expect(existsSync(source)).toBe(true);
    expect(existsSync(join(ticketsRoot, "done", "w7-merge"))).toBe(false);
    expect(emitted).toEqual(["qa.reviewed"]);
    const parsedBlocked = parseReviewMarkdown(readFileSync(join(source, "review.md"), "utf8"));
    expect(parsedBlocked.report).toContain("与蓝图 node-1 一致");
    expect(parsedBlocked.report).toContain("CONFLICT (content)");

    const passed = await submitBlackboxReview({
      ticketsRoot,
      workspaceDir: dir,
      timeline,
      emit: (ev) => emitted.push(ev),
      ticketId: "w7-merge",
      verdict: "pass",
      report: "真机路径通过。",
      blueprintCheck: "与蓝图一致。",
      finalizeHooks: [async () => ({ ok: true, merged: true, detail: "Merged cleanly" })],
    });

    expect(passed.moved).toBe(true);
    expect(passed.merged).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(existsSync(join(ticketsRoot, "done", "w7-merge", "review.md"))).toBe(true);
    expect(emitted).toEqual(["qa.reviewed", "qa.reviewed"]);
  });
});

describe("blackboxQaPart / wb_review", () => {
  it("registers the QA-only exit and drives the same pipeline through the kernel", async () => {
    const dir = makeTemp();
    const ticketsRoot = join(dir, "tickets");
    const source = makeTicket(ticketsRoot, "w7-tool");
    const timelineFile = join(dir, "timeline.jsonl");
    const kernel = await createKernel({
      workspaceDir: dir,
      timelinePath: timelineFile,
      config: { ticketsRoot: "tickets" },
      parts: [blackboxQaPart],
    });
    kernels.push(kernel);

    expect(blackboxQaPart).toMatchObject({ id: "blackbox-qa", standalone: true });
    expect(blackboxQaPart.provides).toContain("tool:wb_review");
    const tool = kernel
      .getChassis()
      .getTools()
      .find((candidate) => candidate.name === "wb_review");
    expect(tool).toBeDefined();
    expect(tool?.roles).toEqual(["qa"]);
    expect(tool?.parameters.ticketId.required).toBe(true);
    expect(tool?.parameters.report.required).toBe(true);
    expect(tool?.parameters.lesson.required).toBeUndefined();

    const reviewed: Record<string, unknown>[] = [];
    kernel.getChassis().on("qa.reviewed", (payload) => {
      reviewed.push(payload as Record<string, unknown>);
    });

    const result = (await kernel.handleTool(
      "wb_review",
      {
        ticketId: "w7-tool",
        verdict: "blocked",
        missingBlocks: ["通知中心"],
        report: "# 体验\n\n通知中心还没测。",
        lesson: "通知类路径需要单独造数据。",
      },
      { actor: "@qa", role: "qa" },
    )) as { moved: boolean; verdict: string };

    expect(result).toMatchObject({ moved: false, verdict: "blocked" });
    expect(existsSync(source)).toBe(true);
    expect(readTimeline(timelineFile).map((event) => event.kind)).toEqual([
      "ticket",
      "lesson",
    ]);
    expect(readTimeline(timelineFile)[0].actor).toBe("@qa");
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]).toMatchObject({
      ticketId: "w7-tool",
      verdict: "blocked",
      moved: false,
    });
  });

  it("defaults ticketsRoot to <workspace>/.workbench/tickets", async () => {
    const dir = makeTemp();
    const source = makeTicket(join(dir, ".workbench", "tickets"), "w7-default");
    const kernel = await createKernel({
      workspaceDir: dir,
      timelinePath: join(dir, "timeline.jsonl"),
      parts: [blackboxQaPart],
    });
    kernels.push(kernel);

    await expect(
      kernel.handleTool("wb_review", { ticketId: "w7-default", verdict: "pass", report: "x" }, { actor: "w", role: "worker" }),
    ).rejects.toThrow(/not available to role/);

    const result = (await kernel.handleTool(
      "wb_review",
      { ticketId: "w7-default", verdict: "pass", report: "默认目录下全部通过。" },
      { actor: "qa", role: "qa" },
    )) as { moved: boolean };

    expect(result.moved).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(existsSync(join(dir, ".workbench", "tickets", "done", "w7-default", "review.md"))).toBe(true);
  });

  it("moves ticket to done/ BEFORE finalizeHooks emit completion signal and preserves lesson on merge conflict", async () => {
    const dir = makeTemp();
    const ticketsRoot = join(dir, ".workbench", "tickets");
    const source = makeTicket(ticketsRoot, "w7-order");
    const timelineFile = join(dir, ".workbench", "timeline.jsonl");
    const timeline = new TimelineStore(timelineFile);
    let doneExistsDuringFinalize = false;

    const passed = await submitBlackboxReview({
      ticketsRoot,
      workspaceDir: dir,
      timeline,
      emit: () => {},
      ticketId: "w7-order",
      verdict: "pass",
      report: "真机全部通过。",
      finalizeHooks: [
        async () => {
          doneExistsDuringFinalize = existsSync(join(ticketsRoot, "done", "w7-order"));
          return { ok: true, merged: true };
        },
      ],
    });
    expect(passed.moved).toBe(true);
    expect(doneExistsDuringFinalize).toBe(true);
    expect(existsSync(source)).toBe(false);

    // Conflict rollback: keeps ticket in in-review/ with verdict: blocked (not pass) and preserves lesson
    const conflictSource = makeTicket(ticketsRoot, "w7-conflict-lesson");
    const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const blocked = await submitBlackboxReview({
      ticketsRoot,
      workspaceDir: dir,
      timeline,
      emit: (event, payload) => emitted.push({ event, payload: payload as Record<string, unknown> }),
      ticketId: "w7-conflict-lesson",
      verdict: "pass",
      report: "核心流程通过但合并冲突。",
      lesson: "并行修改同一文件前先同步拆分。",
      finalizeHooks: [
        async () => ({ ok: false, conflict: true, detail: "CONFLICT in src/index.ts" }),
      ],
    });

    expect(blocked.moved).toBe(false);
    expect(blocked.verdict).toBe("blocked");
    expect(blocked.conflict).toBe(true);
    expect(existsSync(conflictSource)).toBe(true);
    expect(existsSync(join(ticketsRoot, "done", "w7-conflict-lesson"))).toBe(false);
    expect(parseReviewMarkdown(readFileSync(join(conflictSource, "review.md"), "utf8")).verdict).toBe("blocked");
    expect(blocked.lessonEvent?.summary).toBe("并行修改同一文件前先同步拆分。");
    expect(emitted[0].payload.conflict).toBe(true);
    expect((emitted[0].payload.lessonEvent as TimelineEvent)?.summary).toBe("并行修改同一文件前先同步拆分。");
  });
});
