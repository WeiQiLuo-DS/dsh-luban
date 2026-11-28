import type { PartDefinition, PartEnv, WorkbenchChassis } from "../../core/contracts.ts";
import { BlueprintStore, type BlueprintNode, type PreviewOp } from "./blueprint.ts";
import { collectOpenDrafts, createPreviewRouteHandler } from "./preview-route.ts";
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
  if (args.node && typeof args.node === "object") return args.node as BlueprintNode;
  if (typeof args.node === "string") return JSON.parse(args.node) as BlueprintNode;
  return {
    id: text(args, "id"),
    title: text(args, "title"),
    form: text(args, "form"),
    scenario: text(args, "scenario"),
    capability: text(args, "capability"),
  };
}

const blueprintBoardMount = (chassis: WorkbenchChassis, env: PartEnv): void => {
  const blueprint = new BlueprintStore(env.workspaceDir);
  const board = new TicketBoard({
    workspaceDir: env.workspaceDir,
    blueprint,
    timeline: chassis.timeline,
    emit: (event, payload) => chassis.emit(event, payload),
  });

  // Self-assemble real disk state and safe read-only preview route onto the chassis.
  chassis.contributeState?.("tickets", () => board.getSnapshot());
  chassis.contributeState?.("blueprint", () => ({
    ...blueprint.load(),
    scratchpad: collectOpenDrafts(chassis.timeline),
  }));
  chassis.contributeState?.("previews", () => blueprint.loadPreview());
  chassis.registerRoute?.("/preview", createPreviewRouteHandler(env.workspaceDir, blueprint));

  chassis.registerTool({
    name: "wb_plan",
    description: "Draft scratchpads, commit confirmed three-face blueprint nodes, and manage prototype preview versions.",
    roles: ["coordinator"],
    parameters: {
      action: { type: "string", description: "draft | commit | preview", required: true },
      topic: { type: "string", description: "Scratchpad topic for draft." },
      summary: { type: "string", description: "Exact draft words appended to timeline.jsonl." },
      node: { type: "object", description: "Node with id, title, form, scenario, capability." },
      draftId: { type: "string", description: "Draft event id closed by this commit." },
      whyChanged: { type: "string", description: "Why the user approved this design." },
      op: { type: "string", description: "register | switch | approve" },
      versionId: { type: "string", description: "Preview version id." },
      filePath: { type: "string", description: "Direct prototype link/path." },
      label: { type: "string", description: "Human-readable preview label." },
    },
    async execute(args, callCtx) {
      const action = text(args, "action");
      const actor = callCtx.actor?.trim() || text(args, "actor") || "coordinator";
      if (action === "draft") {
        const summary = raw(args, "summary") || raw(args, "content");
        if (!summary.trim()) throw new Error("wb_plan(draft) requires a non-empty summary");
        return chassis.timeline.append({ kind: "draft", topic: text(args, "topic") || "scratchpad", actor, summary });
      }
      if (action === "commit") {
        const node = nodeArg(args);
        const event = blueprint.commitDraft(chassis.timeline, {
          draftId: optional(args, "draftId"),
          node,
          whyChanged: text(args, "whyChanged") || text(args, "reason"),
          actor,
        });
        return { node: blueprint.getNode(node.id), event };
      }
      if (action === "preview") {
        const op = (text(args, "op") || text(args, "previewOp") || "register") as PreviewOp;
        return blueprint.managePreview({
          op,
          versionId: text(args, "versionId"),
          filePath: optional(args, "filePath"),
          label: optional(args, "label"),
        });
      }
      throw new Error(`Unknown wb_plan action: ${action}`);
    },
  });

  chassis.registerTool({
    name: "wb_ticket",
    description: "Dispatch confirmed blueprint tickets or 1-step lightweight quick tickets and drive the four-directory board.",
    roles: ["coordinator"],
    parameters: {
      action: {
        type: "string",
        description: "dispatch | quick | start | rework | intervene | snapshot",
        required: true,
      },
      nodeId: { type: "string", description: "Confirmed blueprint node id (dispatch)." },
      title: { type: "string", description: "Short ticket title (quick)." },
      goal: { type: "string", description: "Clear concrete goal (quick)." },
      verifyHint: { type: "string", description: "Optional verification instruction (quick)." },
      roleId: { type: "string", description: "Target worker role (dispatch/quick, default worker.dev)." },
      extraNote: { type: "string", description: "Optional 1-2 sentence premise appended to the packet." },
      ticketId: { type: "string", description: "Existing primary key (start/rework/intervene)." },
      reason: { type: "string", description: "Rework reason (rework)." },
      text: { type: "string", description: "User's exact words (intervene)." },
    },
    async execute(args, callCtx) {
      const action = text(args, "action");
      const actor = callCtx.actor?.trim() || text(args, "actor") || "coordinator";
      if (action === "dispatch") {
        return board.dispatch({
          nodeId: text(args, "nodeId"),
          roleId: text(args, "roleId"),
          extraNote: raw(args, "extraNote") || undefined,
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
          actor,
        });
      }
      if (action === "start") return board.start(text(args, "ticketId"), actor);
      if (action === "rework") return board.rework(text(args, "ticketId"), raw(args, "reason") || raw(args, "text"), actor);
      if (action === "intervene") return board.intervene(text(args, "ticketId"), raw(args, "text") || raw(args, "note"));
      if (action === "snapshot") return board.getSnapshot();
      throw new Error(`Unknown wb_ticket action: ${action}`);
    },
  });

  chassis.registerTool({
    name: "wb_submit",
    description: "Worker terminal: write usage-guide.md and atomically move the ticket to in-review.",
    roles: ["worker"],
    parameters: {
      ticketId: { type: "string", description: "Existing ticket primary key.", required: true },
      usageGuide: { type: "string", description: "Complete Markdown usage guide.", required: true },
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
