import type { PartDefinition, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import { BlueprintStore } from "./blueprint.ts";
import { executePlanAction, optional, raw, text } from "./plan-actions.ts";
import { collectOpenDrafts, createPreviewRouteHandler } from "./preview-route.ts";
import { deferQuestion, handleSyncQuestionEvent, projectPendingQuestions, resolveQuestion } from "./ticket-questions.ts";
import { createTicketDetailHandler } from "./ticket-route.ts";
import { TicketBoard, compileWorkerPacket } from "./tickets.ts";

export { BlueprintStore, TicketBoard, compileWorkerPacket };
export type {
  AdoptDraftInput,
  Blueprint,
  BlueprintNode,
  BlueprintNote,
  CommitDraftInput,
  ManagePreviewInput,
  PreviewOp,
  PreviewState,
  PreviewVersion,
  SetOverviewInput,
} from "./blueprint.ts";
export type {
  CompilePacketInput,
  DispatchInput,
  InterveneDelivery,
  InterveneResult,
  NodeProgress,
  PreviewRef,
  QuickDispatchInput,
  TicketBoardOptions,
  TicketCard,
  TicketColumn,
  TicketMeta,
  TicketSnapshot,
} from "./tickets.ts";

const blueprintBoardMount = (chassis: WorkbenchChassis, env: PartEnv): void => {
  const blueprint = new BlueprintStore(env.workspaceDir);
  const board = new TicketBoard({
    workspaceDir: env.workspaceDir,
    blueprint,
    timeline: chassis.timeline,
    emit: (event, payload) => chassis.emit(event, payload),
    isRoleSkipQa: (roleId) => Boolean(chassis.getRoles().find((r) => r.id === roleId)?.skipQa),
  });

  chassis.contributeState?.("tickets", () => board.getSnapshot());
  chassis.contributeState?.("blueprint", () => ({
    ...blueprint.load(),
    scratchpad: collectOpenDrafts(chassis.timeline),
  }));
  chassis.contributeState?.("previews", () => blueprint.loadPreview());
  chassis.contributeState?.("questions", () => projectPendingQuestions(chassis.timeline));
  chassis.registerRoute?.("/preview", createPreviewRouteHandler(env.workspaceDir, blueprint), { kind: "prefix" });
  chassis.registerRoute?.(
    "/ticket",
    createTicketDetailHandler({
      ticketsRoot: board.ticketsRoot,
      timeline: chassis.timeline,
      getSessionFeed: (sid) => chassis.getSessionFeed?.(sid) ?? [],
    }),
    { kind: "exact" },
  );

  chassis.registerTool({
    name: "wb_plan",
    description:
      "管理活的设计蓝图（总纲与红线 overview / 分节 commit / 删除 remove / 批注 annotate）、关联草稿（draft / adopt_draft / discard_draft）与原型沙盘（preview）。",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "操作类型：overview | draft | commit | remove | annotate | adopt_draft | discard_draft | preview", required: true },
      id: { type: "string", description: "蓝图章节 ID（commit / remove / annotate / adopt_draft 可选使用）。" },
      nodeId: { type: "string", description: "目标蓝图章节 ID。" },
      parentId: { type: "string", description: "可选：父蓝图章节 ID，用于多级分节拆解。" },
      topic: { type: "string", description: "草稿关联的蓝图章节 ID 或主题标识（draft 时使用，匹配章节 ID 时会在对应章节旁亮出悬浮草稿钮）。" },
      summary: { type: "string", description: "人话终态描述或草稿正文（draft / commit 时使用，避免塞具体源码实现）。" },
      overview: { type: "string", description: "整套工程的全局简介（overview 时使用）。" },
      principles: { type: "array", description: "设计哲学与不可妥协的红线列表（overview 时使用）。", items: { type: "string" } },
      node: { type: "object", description: "蓝图章节对象，含 id、title、summary（或 form/scenario/capability）及可选 parentId、previewVersionId、dependsOn。" },
      previewVersionId: { type: "string", description: "可选：关联的沙盘原型版本 ID（overview / commit 时使用）。" },
      draftId: { type: "string", description: "草稿事件 ID（commit / adopt_draft / discard_draft 时使用）。" },
      mode: { type: "string", description: "adopt_draft 收纳方式：merge（并入正文）| note（留作批注）| new（建为新节）。" },
      title: { type: "string", description: "章节标题或蓝图总标题。" },
      text: { type: "string", description: "批注正文（annotate 时使用）。" },
      whyChanged: { type: "string", description: "本次蓝图变更原因或人类拍板依据（可选）。" },
      op: { type: "string", description: "预览子操作：register | switch | approve（preview 时使用）。" },
      versionId: { type: "string", description: "原型预览版本 ID（preview 时使用）。" },
      filePath: { type: "string", description: "工作区内原型文件路径（register 时使用）。" },
      label: { type: "string", description: "供界面展示的可读预览标签（可选）。" },
    },
    execute(args, callCtx) {
      return executePlanAction(chassis, blueprint, args, callCtx);
    },
  });

  const offSync = chassis.on("agent.sync", (payload) => {
    try {
      handleSyncQuestionEvent(chassis.timeline, chassis.emit, payload, env.workspaceDir);
    } catch {
      /* isolated */
    }
  });
  chassis.signal.addEventListener("abort", offSync, { once: true });

  chassis.registerTool({
    name: "wb_ticket",
    description: "按蓝图节点拆出施工切片工单（dispatch）或一步轻量直派（quick），并支持提问裁决（open_question/defer/resolve_question）与实时干预。",
    roles: ["coordinator", "worker", "qa"],
    parameters: {
      action: {
        type: "string",
        description: "操作类型：dispatch | quick | release | start | rework | intervene | defer | open_question | resolve_question | snapshot",
        required: true,
      },
      nodeId: { type: "string", description: "引用的蓝图章节 ID（dispatch 时必填）。" },
      title: { type: "string", description: "简短工单标题（quick 时必填；dispatch 时可选作该施工切片标题）。" },
      task: { type: "string", description: "可选：同一蓝图章节拆多张单时，本单具体负责的施工做法与范围（dispatch 时使用）。" },
      goal: { type: "string", description: "清晰具体的单步目标描述（quick 时必填）。" },
      verifyHint: { type: "string", description: "可选验收提示（quick 时使用）。" },
      roleId: { type: "string", description: "目标执行代理角色 ID（dispatch/quick 时使用，默认 worker.dev）。" },
      extraNote: { type: "string", description: "可选：附在工单末尾的一两句补充前提。" },
      reuseFrom: { type: "string", description: "可选：传前序工单号（如 T-0001）或 \"last\"，复用热备执行代理原槽位与上下文续跑新分支。" },
      hold: { type: "boolean", description: "可选：设为 true 时暂存进待派池，不立即启动执行代理（待人类开闸 release 后统一启动）。" },
      urgent: { type: "boolean", description: "可选：设为 true 时标记为⚡急单，豁免峰谷限流立即派发。" },
      skipQa: { type: "boolean", description: "可选：设为 true 时免除黑盒 QA 验收，调 wb_submit 直接进入 done（worker.errand 默认 true）。" },
      tier: { type: "string", description: "可选分层等级：standard | errand_no_qa（外勤轻骑直结层）。" },
      dependsOn: { type: "array", description: "可选：前置依赖工单 ID 数组（全部进入 done 后才自动解锁启动）。", items: { type: "string" } },
      ticketId: { type: "string", description: "既有工单主键（release 可选；start / rework / intervene 必填；defer 可选关联）。" },
      reason: { type: "string", description: "退回返工原因（rework 时必填）。" },
      prefix: { type: "string", description: "可选：追加干预前缀标记（intervene 时使用，默认 \"用户追加\"）。" },
      text: { type: "string", description: "用户实时追加的原始干预指令（intervene 时必填）。" },
      topic: { type: "string", description: "待裁决主题标识（defer 时使用）。" },
      question: { type: "string", description: "需要人类拍板裁决的问题描述（defer 时必填）。" },
      options: { type: "array", description: "可选：供人类参考的候选选项列表（defer 时使用）。", items: { type: "string" } },
      questionId: { type: "string", description: "待裁决问题主键（resolve_question 时必填）。" },
      answer: { type: "string", description: "人类的裁决答案文本（resolve_question 时必填）。" },
    },
    async execute(args, callCtx) {
      const action = text(args, "action");
      const actor = callCtx.actor?.trim() || text(args, "actor") || "coordinator";
      const deps = Array.isArray(args.dependsOn) ? (args.dependsOn as string[]) : undefined;
      if (action === "dispatch") {
        return board.dispatch({
          nodeId: text(args, "nodeId"),
          roleId: optional(args, "roleId") || "worker.dev",
          title: optional(args, "title"),
          task: raw(args, "task") || undefined,
          extraNote: raw(args, "extraNote") || undefined,
          reuseFrom: optional(args, "reuseFrom"),
          hold: args.hold === true,
          urgent: args.urgent === true,
          ...(typeof args.skipQa === "boolean" ? { skipQa: args.skipQa } : {}),
          ...(args.tier === "errand_no_qa" ? { tier: "errand_no_qa" as const } : {}),
          dependsOn: deps,
          actor,
        });
      }
      if (action === "quick") {
        return board.quick({
          title: text(args, "title"),
          goal: raw(args, "goal") || raw(args, "summary"),
          roleId: optional(args, "roleId"),
          verifyHint: raw(args, "verifyHint") || undefined,
          extraNote: raw(args, "extraNote") || undefined,
          reuseFrom: optional(args, "reuseFrom"),
          hold: args.hold === true,
          urgent: args.urgent === true,
          ...(typeof args.skipQa === "boolean" ? { skipQa: args.skipQa } : {}),
          ...(args.tier === "errand_no_qa" ? { tier: "errand_no_qa" as const } : {}),
          dependsOn: deps,
          actor,
        });
      }
      if (action === "release") return board.release(optional(args, "ticketId"), actor);
      if (action === "start") return board.start(text(args, "ticketId"), actor);
      if (action === "rework") return board.rework(text(args, "ticketId"), raw(args, "reason") || raw(args, "text"), actor);
      if (action === "intervene") return board.intervene(text(args, "ticketId"), raw(args, "text") || raw(args, "note"), optional(args, "prefix"));
      if (action === "defer" || action === "open_question") {
        return deferQuestion(chassis.timeline, chassis.emit, {
          topic: args.topic, question: raw(args, "question") || raw(args, "text"),
          options: args.options, ticketId: args.ticketId, actor, workspaceDir: env.workspaceDir,
        });
      }
      if (action === "resolve_question") {
        return resolveQuestion(chassis.timeline, chassis.emit, {
          questionId: args.questionId, answer: raw(args, "answer") || raw(args, "text"), actor, workspaceDir: env.workspaceDir,
        });
      }
      if (action === "snapshot") return board.getSnapshot();
      throw new Error(`未知的 wb_ticket 操作：${action}`);
    },
  });

  chassis.registerTool({
    name: "wb_submit",
    description: "执行代理交卷出口：写入使用说明 usage-guide.md 并将工单原子移入待验列（in-review）。",
    roles: ["worker"],
    parameters: {
      ticketId: { type: "string", description: "既有工单主键。", required: true },
      usageGuide: { type: "string", description: "完整的 Markdown 使用与验证说明。", required: true },
    },
    async execute(args, callCtx) {
      return board.submit(text(args, "ticketId"), raw(args, "usageGuide"), callCtx.actor?.trim() || "worker");
    },
  });
};

export const blueprintBoardPart: PartDefinition = {
  id: "blueprint-board",
  name: "蓝图与工单看板",
  summary: "总纲红线/多级分节/原地批注与悬浮草稿蓝图、原型版本、四目录看板（wb_plan/wb_ticket/wb_submit）与实时干预。",
  requires: [],
  provides: ["tool:wb_plan", "tool:wb_ticket", "tool:wb_submit", "blueprint:confirmed", "tickets:board"],
  standalone: true,
  mount: blueprintBoardMount,
};
