import type { PartDefinition, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import { BlueprintStore, type BlueprintNode, type PreviewOp } from "./blueprint.ts";
import { collectOpenDrafts, createPreviewRouteHandler } from "./preview-route.ts";
import { deferQuestion, projectPendingQuestions, resolveQuestion } from "./ticket-questions.ts";
import { createTicketDetailHandler } from "./ticket-route.ts";
import { TicketBoard, compileWorkerPacket } from "./tickets.ts";

export { BlueprintStore, TicketBoard, compileWorkerPacket };
export type {
  Blueprint,
  BlueprintNode,
  CommitDraftInput,
  ManagePreviewInput,
  PreviewOp,
  PreviewState,
  PreviewVersion,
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

function text(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}

function optional(args: Record<string, unknown>, key: string): string | undefined {
  return text(args, key) || undefined;
}

function raw(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === "string" ? (args[key] as string) : "";
}

function nodeArg(args: Record<string, unknown>): BlueprintNode {
  const base = args.node && typeof args.node === "object"
    ? { ...(args.node as Record<string, unknown>) }
    : typeof args.node === "string"
      ? (JSON.parse(args.node) as Record<string, unknown>)
      : {
          id: text(args, "id"),
          title: text(args, "title"),
          form: text(args, "form"),
          scenario: text(args, "scenario"),
          capability: text(args, "capability"),
        };
  const pv = optional(args, "previewVersionId");
  if (pv && (typeof base.previewVersionId !== "string" || !base.previewVersionId.trim())) {
    base.previewVersionId = pv;
  }
  return base as unknown as BlueprintNode;
}

const blueprintBoardMount = (chassis: WorkbenchChassis, env: PartEnv): void => {
  const blueprint = new BlueprintStore(env.workspaceDir);
  const board = new TicketBoard({
    workspaceDir: env.workspaceDir,
    blueprint,
    timeline: chassis.timeline,
    emit: (event, payload) => chassis.emit(event, payload),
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
    description: "记录讨论草稿（draft）、定稿三面蓝图节点（commit）以及管理原型预览版本（preview）。",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "操作类型：draft | commit | preview", required: true },
      topic: { type: "string", description: "草稿主题标识（draft 时使用）。" },
      summary: { type: "string", description: "写入 timeline.jsonl 的原始草稿文本（draft 时必填）。" },
      node: { type: "object", description: "三面蓝图节点对象，包含 id、title、form、scenario、capability 及可选 previewVersionId（commit 时使用）。" },
      previewVersionId: { type: "string", description: "可选：为本蓝图节点绑定的沙盘原型版本 ID（commit 时使用）。" },
      draftId: { type: "string", description: "本次定稿所关闭的草稿事件 ID（可选）。" },
      whyChanged: { type: "string", description: "用户拍板确认该方案的决策依据（commit 时可选）。" },
      op: { type: "string", description: "预览子操作：register | switch | approve（preview 时使用）。" },
      versionId: { type: "string", description: "原型预览版本 ID（preview 时使用）。" },
      filePath: { type: "string", description: "工作区内原型文件路径（register 时使用）。" },
      label: { type: "string", description: "供界面展示的可读预览标签（可选）。" },
    },
    async execute(args, callCtx) {
      const action = text(args, "action");
      const actor = callCtx.actor?.trim() || text(args, "actor") || "coordinator";
      if (action === "draft") {
        const summary = raw(args, "summary") || raw(args, "content");
        if (!summary.trim()) throw new Error("wb_plan(draft) 需要非空的 summary");
        const ev = chassis.timeline.append({ kind: "draft", topic: text(args, "topic") || "scratchpad", actor, summary });
        chassis.emit("plan.drafted", {
          event: "plan.drafted",
          draftId: ev.id,
          topic: ev.topic,
          summary: ev.summary,
          actor,
          at: ev.recordedAt,
        });
        return ev;
      }
      if (action === "commit") {
        const node = nodeArg(args);
        const event = blueprint.commitDraft(chassis.timeline, {
          draftId: optional(args, "draftId"),
          node,
          whyChanged: text(args, "whyChanged") || text(args, "reason"),
          actor,
        });
        const saved = blueprint.getNode(node.id);
        chassis.emit("blueprint.updated", {
          event: "blueprint.updated",
          nodeId: node.id,
          title: saved?.title ?? node.title,
          ...(saved?.previewVersionId ? { previewVersionId: saved.previewVersionId } : {}),
          summary: event.summary,
          actor,
          at: event.recordedAt,
        });
        return { node: saved, event };
      }
      if (action === "preview") {
        const op = (text(args, "op") || text(args, "previewOp") || "register") as PreviewOp;
        const versionId = text(args, "versionId");
        const state = blueprint.managePreview({
          op,
          versionId,
          filePath: optional(args, "filePath"),
          label: optional(args, "label"),
        });
        if (op === "approve") {
          chassis.emit("preview.approved", {
            event: "preview.approved",
            versionId,
            approvedVersionId: state.approvedVersionId,
            actor,
            at: new Date().toISOString(),
          });
        } else {
          chassis.emit("preview.updated", {
            event: "preview.updated",
            op,
            versionId,
            currentVersionId: state.currentVersionId,
            approvedVersionId: state.approvedVersionId,
            actor,
            at: new Date().toISOString(),
          });
        }
        return state;
      }
      throw new Error(`未知的 wb_plan 操作：${action}`);
    },
  });

  chassis.registerTool({
    name: "wb_ticket",
    description: "按定稿蓝图派发工单（dispatch）或一步轻量直派（quick），并驱动四目录工单状态与实时干预。",
    roles: ["coordinator"],
    parameters: {
      action: {
        type: "string",
        description: "操作类型：dispatch | quick | release | start | rework | intervene | defer | resolve_question | snapshot",
        required: true,
      },
      nodeId: { type: "string", description: "已定稿的蓝图节点 ID（dispatch 时必填）。" },
      title: { type: "string", description: "简短工单标题（quick 时必填；dispatch 时可选作该施工切片标题）。" },
      task: { type: "string", description: "可选：同一蓝图节点拆多张单时，本单具体负责的施工任务与范围（dispatch 时使用）。" },
      goal: { type: "string", description: "清晰具体的单步目标描述（quick 时必填）。" },
      verifyHint: { type: "string", description: "可选验收提示（quick 时使用）。" },
      roleId: { type: "string", description: "目标执行代理角色 ID（dispatch/quick 时使用，默认 worker.dev）。" },
      extraNote: { type: "string", description: "可选：附在工单末尾的一两句补充前提。" },
      reuseFrom: { type: "string", description: "可选：传前序工单号（如 T-0001）或 \"last\"，复用热备执行代理原槽位与上下文续跑新分支。" },
      hold: { type: "boolean", description: "可选：设为 true 时暂存进待派池，不立即启动执行代理（待人类开闸 release 后统一启动）。" },
      dependsOn: { type: "array", description: "可选：前置依赖工单 ID 数组（全部进入 done 后才自动解锁启动）。" },
      ticketId: { type: "string", description: "既有工单主键（release 可选；start / rework / intervene 必填；defer 可选关联）。" },
      reason: { type: "string", description: "退回返工原因（rework 时必填）。" },
      prefix: { type: "string", description: "可选：追加干预前缀标记（intervene 时使用，默认 \"用户追加\"）。" },
      text: { type: "string", description: "用户实时追加的原始干预指令（intervene 时必填）。" },
      topic: { type: "string", description: "待裁决主题标识（defer 时使用）。" },
      question: { type: "string", description: "需要人类拍板裁决的问题描述（defer 时必填）。" },
      options: { type: "array", description: "可选：供人类参考的候选选项列表（defer 时使用）。" },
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
          roleId: text(args, "roleId"),
          title: optional(args, "title"),
          task: raw(args, "task") || undefined,
          extraNote: raw(args, "extraNote") || undefined,
          reuseFrom: optional(args, "reuseFrom"),
          hold: args.hold === true,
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
          dependsOn: deps,
          actor,
        });
      }
      if (action === "release") return board.release(optional(args, "ticketId"), actor);
      if (action === "start") return board.start(text(args, "ticketId"), actor);
      if (action === "rework") return board.rework(text(args, "ticketId"), raw(args, "reason") || raw(args, "text"), actor);
      if (action === "intervene") return board.intervene(text(args, "ticketId"), raw(args, "text") || raw(args, "note"), optional(args, "prefix"));
      if (action === "defer") {
        return deferQuestion(chassis.timeline, chassis.emit, {
          topic: args.topic, question: raw(args, "question") || raw(args, "text"),
          options: args.options, ticketId: args.ticketId, actor,
        });
      }
      if (action === "resolve_question") {
        return resolveQuestion(chassis.timeline, chassis.emit, {
          questionId: args.questionId, answer: raw(args, "answer") || raw(args, "text"), actor,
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
  summary: "形状/图景/功能三面定稿蓝图、草稿本、原型版本、四目录工单流转（wb_plan/wb_ticket/wb_submit）与实时干预。",
  requires: [],
  provides: ["tool:wb_plan", "tool:wb_ticket", "tool:wb_submit", "blueprint:confirmed", "tickets:board"],
  standalone: true,
  mount: blueprintBoardMount,
};
