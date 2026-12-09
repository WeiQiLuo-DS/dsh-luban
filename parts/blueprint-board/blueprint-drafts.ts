import type { TimelineEvent, TimelineReaderWriter } from "../../core/contracts.ts";
import type { AdoptDraftInput, BlueprintNode, BlueprintStore } from "./blueprint.ts";

export function collectClosedDraftIds(events: readonly TimelineEvent[]): Set<string> {
  const closed = new Set<string>();
  for (const ev of events) {
    if (ev.supersedes) closed.add(ev.supersedes);
    const single = ev.data?.closedDraftId;
    if (typeof single === "string" && single) closed.add(single);
    const multi = ev.data?.closedDraftIds;
    if (Array.isArray(multi)) {
      for (const id of multi) if (typeof id === "string" && id) closed.add(id);
    }
  }
  return closed;
}

function findOpenDraft(events: readonly TimelineEvent[], draftId: string): TimelineEvent {
  const closed = collectClosedDraftIds(events);
  const draft = events.find((ev) => ev.id === draftId && ev.kind === "draft");
  if (!draft) throw new Error(`未找到草稿：${draftId}`);
  if (closed.has(draft.id)) throw new Error(`草稿已关闭：${draftId}`);
  return draft;
}

export function adoptDraftIntoStore(
  store: BlueprintStore,
  timeline: TimelineReaderWriter,
  input: AdoptDraftInput,
): { node: BlueprintNode; draftId: string; mode: "merge" | "note" | "new"; event: TimelineEvent } {
  const draftId = typeof input?.draftId === "string" ? input.draftId.trim() : "";
  if (!draftId) throw new Error("adoptDraft 需要非空的 draftId");
  const draft = findOpenDraft(timeline.readAll(), draftId);

  const mode = input.mode ?? "merge";
  const actor = input.actor?.trim() || "human";
  const rawTarget = (input.nodeId?.trim() || draft.topic?.trim() || "").trim();
  const cur = store.load();
  let targetNode: BlueprintNode;

  if (mode === "note") {
    if (!rawTarget) throw new Error("留作批注需要指定目标蓝图节点 nodeId");
    targetNode = store.annotateNode(rawTarget, draft.summary, actor).node;
  } else if (mode === "new") {
    const baseSlug = (rawTarget || `sec-${Date.now().toString(36)}`).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || `sec-${Date.now().toString(36)}`;
    let newId = baseSlug;
    let seq = 2;
    while (cur.nodes.some((n) => n.id === newId)) { newId = `${baseSlug}-${seq}`; seq += 1; }
    const title = input.title?.trim() || (rawTarget && rawTarget !== "scratchpad" ? rawTarget : "新增蓝图章节");
    store.addNode({ id: newId, title, summary: draft.summary });
    targetNode = store.getNode(newId)!;
  } else {
    const existing = rawTarget ? cur.nodes.find((n) => n.id === rawTarget) : undefined;
    if (existing) {
      const mergedSummary = existing.summary?.trim() ? `${existing.summary.trim()}\n- ${draft.summary}` : draft.summary;
      store.addNode({ ...existing, summary: mergedSummary });
      targetNode = store.getNode(existing.id)!;
    } else {
      const newId = rawTarget && rawTarget !== "scratchpad" ? rawTarget : `sec-${Date.now().toString(36)}`;
      const title = input.title?.trim() || (rawTarget && rawTarget !== "scratchpad" ? rawTarget : "新增蓝图章节");
      store.addNode({ id: newId, title, summary: draft.summary });
      targetNode = store.getNode(newId)!;
    }
  }

  const event = timeline.append({
    kind: "decision",
    topic: targetNode.id,
    actor,
    supersedes: draft.id,
    summary: `${mode === "note" ? "草稿转为批注" : mode === "new" ? "草稿建为新章节" : "草稿并入蓝图"}「${targetNode.title}」`,
    data: { closedDraftId: draft.id, adoptedMode: mode, nodeId: targetNode.id },
  });
  return { node: targetNode, draftId: draft.id, mode, event };
}

export function discardDraftInTimeline(
  timeline: TimelineReaderWriter,
  draftId: string,
  actor = "human",
): { discarded: true; draftId: string; event: TimelineEvent } {
  const id = typeof draftId === "string" ? draftId.trim() : "";
  if (!id) throw new Error("discardDraft 需要非空的 draftId");
  const draft = findOpenDraft(timeline.readAll(), id);
  const event = timeline.append({
    kind: "decision",
    topic: draft.topic,
    actor: actor.trim() || "human",
    supersedes: draft.id,
    summary: `丢弃草稿：${draft.summary.slice(0, 60)}`,
    data: { discarded: true, closedDraftId: draft.id },
  });
  return { discarded: true, draftId: draft.id, event };
}
