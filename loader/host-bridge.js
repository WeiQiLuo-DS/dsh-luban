/**
 * Host service bridge: tool registration, multimodal image attachments,
 * approval prompts, LLM adapter sync, and agent role confinement.
 */
import { toDshParameters } from "./host-config.js";

function sanitizeImageOutput(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.images) || data.images.length === 0) {
    return { cleanData: data, validImages: [] };
  }
  const validImages = data.images.filter(
    (img) => img && typeof img.mimeType === "string" && typeof img.base64 === "string" && img.base64.length > 0,
  );
  if (validImages.length === 0) return { cleanData: data, validImages: [] };
  const { images: _dropped, ...rest } = data;
  const imagesMeta = validImages.map((i) => ({ mimeType: i.mimeType, bytes: Buffer.byteLength(i.base64, "base64") }));
  return { cleanData: { ...rest, imagesMeta }, validImages };
}

/** Tools that only read or run commands in the background: they must never drag a visible cursor. */
export const CURSOR_BACKGROUND_TOOLS = new Set([
  "job_output", "job_list", "job_kill", "read", "read_file", "grep", "glob", "pwsh", "bash", "shell",
  "exec", "web_fetch", "web_search", "web_call", "todo_write", "list_agents", "wait_agent",
  "session_list", "session_search", "session_event_read", "session_event_search", "session_trace",
]);

const CURSOR_PHASE_BY_TOOL = {
  wb_plan: "intent", wb_ticket: "intent", wb_submit: "execution", wb_review: "review",
  wb_role: "presence", wb_bridge: "presence", wb_surface: "presence", wb_sync: "execution",
  write: "execution", edit: "execution",
};

const PLAN_INTENTS = {
  annotate: "正在把批注写到蓝图章节上", commit: "正在更新蓝图正文",
  overview: "正在查看蓝图总纲与红线", draft: "正在起草蓝图草稿",
};
const TICKET_INTENTS = {
  dispatch: "正在把施工切片派给执行代理", quick: "正在直派一步快单",
  release: "正在开闸放行待派工单", start: "正在启动执行代理",
  rework: "正在把工单退回返工", intervene: "正在把人类纠偏推进工单",
  defer: "正在把待裁决问题摆到人类面前", resolve_question: "正在记录人类裁决",
  snapshot: "正在刷新任务看板快照",
};
const TOOL_INTENTS = {
  wb_submit: "正在交卷，等待黑盒 QA 验收", wb_review: "正在以住户视角黑盒验收",
  wb_role: "正在调整角色分工与工作流", wb_bridge: "正在探测外部客户端的可用能力",
  wb_surface: "正在把面板摆到桌面上", wb_sync: "正在向主控同步进展",
  write: "正在改开工单对应的文件", edit: "正在修订工单对应的文件",
};

const str = (value) => (typeof value === "string" ? value.trim() : "");

/** Semantic anchor: only workbench-surface tools get one; background reads and anchorless writes get "". */
export function cursorAnchorFor(toolName, args = {}) {
  const ticketId = str(args.ticketId);
  const nodeId = str(args.nodeId);
  if (toolName === "wb_plan") return nodeId ? `node:${nodeId}` : "panel:blueprint";
  if (toolName === "wb_ticket" || toolName === "wb_submit" || toolName === "wb_review") {
    return ticketId ? `ticket:${ticketId}` : "panel:task-board";
  }
  if (toolName === "wb_role") return "panel:workbench.settings";
  if (toolName === "wb_bridge") return "panel:client-bridge";
  if (toolName === "wb_surface") return str(args.panelId) ? `panel:${str(args.panelId)}` : "";
  if (toolName === "wb_sync") return "panel:activity-stream";
  if (toolName === "write" || toolName === "edit") return ticketId ? `ticket:${ticketId}` : "";
  return "";
}

/** Human intent for a workbench tool; never leaks a raw tool name. */
export function cursorIntentFor(toolName, args = {}) {
  const verb = str(args.action);
  if (toolName === "wb_plan") return PLAN_INTENTS[verb] || "正在整理蓝图与草稿";
  if (toolName === "wb_ticket") return TICKET_INTENTS[verb] || "正在更新任务看板";
  return TOOL_INTENTS[toolName] || "正在推进工作台任务";
}

/** Build the `agent.cursor` payload for one pre-execute hook, or null to stay silent. */
export function cursorEventFor(toolName, args = {}, role = {}, ticketId = "") {
  const name = str(toolName);
  if (!name || CURSOR_BACKGROUND_TOOLS.has(name)) return null;
  // ticketId normally comes from the orchestrator snapshot, not from the tool args.
  const mergedArgs = ticketId && !str(args.ticketId) ? { ...args, ticketId } : args;
  const anchorId = cursorAnchorFor(name, mergedArgs);
  if (!anchorId) return null;
  const phase = CURSOR_PHASE_BY_TOOL[name] || "presence";
  const verb = str(args.action);
  const roleId = str(role.id);
  const payload = {
    roleId,
    roleName: str(role.name) || roleId,
    slotId: roleId,
    phase,
    intent: cursorIntentFor(name, args),
    action: verb ? `${name} · ${verb}` : name,
    anchorId,
    target: anchorId,
  };
  if (ticketId) payload.ticketId = ticketId;
  if (str(args.nodeId)) payload.nodeId = str(args.nodeId);
  return payload;
}

export function createHostBridge({
  ctx,
  defineToolFn,
  toolStore,
  llmAdapterHandles,
  sessionRoleCache,
  getPool,
  getLastHostSessionId,
  setLastHostSessionId,
}) {
  const confinedAgents = new WeakMap();
  let lastLlmSyncErrors = [];

  const resolveLlmService = (fallback) => ctx?.root?.get?.("llm") ?? ctx?.get?.("llm") ?? ctx?.llm ?? fallback ?? null;
  const resolveAttachmentsService = () => ctx?.root?.get?.("attachments") ?? ctx?.get?.("attachments") ?? null;
  const resolveApprovalService = () => ctx?.root?.get?.("approval") ?? ctx?.get?.("approval") ?? null;
  const resolveAgentsService = () => ctx?.root?.get?.("agents") ?? ctx?.get?.("agents") ?? null;
  const toolsSvc = ctx?.root?.get?.("tools") ?? ctx?.get?.("tools") ?? ctx?.tools;

  function findLiveAgent(sidHint) {
    const agentsSvc = resolveAgentsService();
    if (!agentsSvc || typeof agentsSvc.list !== "function") return null;
    let list = [];
    try { list = agentsSvc.list(); } catch { return null; }
    if (!Array.isArray(list) || list.length === 0) return null;
    const hint = typeof sidHint === "string" ? sidHint.trim() : "";
    if (hint) {
      const exact = list.find((a) => a?.session?.id === hint);
      if (exact) return exact;
    }
    const lastSid = getLastHostSessionId();
    if (lastSid) {
      const byLast = list.find((a) => a?.session?.id === lastSid);
      if (byLast) return byLast;
    }
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const a = list[i];
      const id = a?.session?.id;
      const role = typeof id === "string" ? sessionRoleCache.get(id) : undefined;
      if (role && role !== "coordinator") continue;
      if (a?.session?.id) return a;
    }
    return list[list.length - 1] ?? null;
  }

  function toDisposeFn(res) {
    const cand = res?.dispose ?? res?.disposable;
    if (typeof cand === "function") return cand;
    if (cand && typeof cand.dispose === "function") return () => cand.dispose();
    if (cand && typeof cand.lift === "function") return () => cand.lift();
    return undefined;
  }

  function computeConfinementSignature(kernel, agent, roleId) {
    const chassis = kernel?.getChassis?.();
    const roles = typeof chassis?.getRoles === "function" ? chassis.getRoles() : [];
    const tools = typeof chassis?.getTools === "function" ? chassis.getTools() : [];
    const grants = typeof chassis?.getRoleToolGrants === "function" ? chassis.getRoleToolGrants() : [];
    const chainAllowDeny = [];
    const seen = new Set();
    let cur = Array.isArray(roles) ? roles.find((r) => r?.id === roleId) : undefined;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chainAllowDeny.push({
        id: cur.id,
        allow: Array.isArray(cur.tools?.allow) ? [...cur.tools.allow].sort() : null,
        deny: Array.isArray(cur.tools?.deny) ? [...cur.tools.deny].sort() : null,
      });
      cur = cur.extends && Array.isArray(roles) ? roles.find((r) => r?.id === cur.extends) : undefined;
    }
    const toolSignature = Array.isArray(tools)
      ? tools
          .filter((t) => t && typeof t.name === "string")
          .map((t) => `${t.name}:${Array.isArray(t.roles) ? t.roles.join(",") : ""}`)
          .sort()
          .join("|")
      : "";
    const grantSignature = Array.isArray(grants)
      ? grants
          .filter((g) => g && typeof g.id === "string")
          .map((g) => `${g.id}:${Array.isArray(g.roles) ? [...g.roles].sort().join(",") : ""}:${Array.isArray(g.allow) ? [...g.allow].sort().join(",") : ""}`)
          .sort()
          .join("|")
      : "";
    let restrictable = [];
    try {
      const tSvc = agent?.ctx?.tools;
      const v = tSvc?.view?.(agent) ?? (agent?.ctx !== undefined ? tSvc?.view?.(agent.ctx) : undefined);
      if (v?.restrictableNames) restrictable = [...v.restrictableNames].sort();
    } catch { /* ignore */ }
    return JSON.stringify({ roleId, chainAllowDeny, toolSignature, grantSignature, restrictable });
  }

  function applyConfinementOnce(kernel, agent, roleId, forceReapply = false) {
    if (!kernel || typeof kernel.confineAgent !== "function" || !agent || !roleId) {
      return { applied: false, alreadyConfined: false, denied: [], skipped: [] };
    }
    const signature = computeConfinementSignature(kernel, agent, roleId);
    const prev = confinedAgents.get(agent);
    if (!forceReapply && prev && prev.roleId === roleId && prev.signature === signature) {
      return { applied: true, alreadyConfined: true, denied: prev.denied, skipped: [] };
    }
    try {
      if (prev && typeof prev.dispose === "function") {
        try { prev.dispose(); } catch { /* ignore */ }
      }
      const res = kernel.confineAgent(agent, roleId);
      if (res?.applied) {
        confinedAgents.set(agent, {
          roleId,
          signature,
          denied: res.denied ?? [],
          dispose: toDisposeFn(res),
        });
      } else if (prev) {
        confinedAgents.delete(agent);
      }
      return { ...(res ?? { applied: false, denied: [], skipped: [] }), alreadyConfined: false };
    } catch {
      return { applied: false, alreadyConfined: false, denied: [], skipped: [] };
    }
  }

  function confineAgentWhenReady(entry, agent, roleIdOrLookup) {
    const run = () => {
      const k = entry?.loader?.getKernel?.();
      if (!k) return;
      const roleId = typeof roleIdOrLookup === "function" ? roleIdOrLookup(k) : roleIdOrLookup;
      if (roleId) applyConfinementOnce(k, agent, roleId);
    };
    if (entry?.loader?.getKernel?.()) run();
    else if (entry?.startPromise) void entry.startPromise.then(run).catch(() => {});
  }

  function confineAlreadyLiveBoundAgents(kernel) {
    if (!kernel || typeof kernel.resolveRoleForSession !== "function") return;
    const agentsSvc = resolveAgentsService();
    if (!agentsSvc || typeof agentsSvc.list !== "function") return;
    let list = [];
    try { list = agentsSvc.list(); } catch { return; }
    for (const agent of list) {
      const sid = agent?.session?.id;
      if (typeof sid !== "string" || !sid.trim()) continue;
      const role = kernel.resolveRoleForSession(sid.trim());
      if (role) applyConfinementOnce(kernel, agent, role.id);
    }
  }

  async function requestHostApproval(req, preferredAgent) {
    const approvalSvc = resolveApprovalService();
    const agentsSvc = resolveAgentsService();
    if (!approvalSvc || typeof approvalSvc.request !== "function" || !agentsSvc) return "unavailable";
    let list = [];
    try { list = typeof agentsSvc.list === "function" ? agentsSvc.list() : []; } catch { return "unavailable"; }
    const lastSid = getLastHostSessionId();
    const preferredSid = typeof req?.sessionId === "string" ? req.sessionId.trim() : "";
    const isTurnOpen = (a) => Boolean(a?.session && approvalSvc.approvalStateOf?.(a.session)?.turnOpen);
    const activeAgent =
      (isTurnOpen(preferredAgent) ? preferredAgent : null) ??
      (preferredSid ? list.find((a) => a?.session?.id === preferredSid && isTurnOpen(a)) : null) ??
      list.find((a) => a?.session?.id === lastSid && isTurnOpen(a)) ??
      list.find((a) => isTurnOpen(a)) ??
      null;
    if (!activeAgent) return "unavailable";
    const policy = typeof approvalSvc.effectivePolicy === "function"
      ? approvalSvc.effectivePolicy(activeAgent.session)
      : approvalSvc.approvalStateOf?.(activeAgent.session)?.policy;
    if (policy === "never") return "policy-never";
    try {
      const raw = await approvalSvc.request({
        agent: activeAgent,
        toolName: req.toolName,
        callId: req.callId,
        reason: req.reason,
        signal: req.signal,
      });
      return raw === "allowed-once" || raw === "approved" ? "approved" : raw;
    } catch { return "unavailable"; }
  }

  function disposeHostLlmAdapters() {
    for (const item of llmAdapterHandles.values()) {
      try {
        if (typeof item === "function") item();
        else item?.dispose?.();
      } catch { /* ignore */ }
    }
    llmAdapterHandles.clear();
  }

  function createStableLlmProxy(slot) {
    return {
      providerInfo: (p) => slot.currentAdapter.providerInfo(p),
      providerRetryPolicy: (p) => slot.currentAdapter.providerRetryPolicy(p),
      imageRequestPricing: (p, m) => slot.currentAdapter.imageRequestPricing(p, m),
      imageRequestTarget: (p, m, img) => slot.currentAdapter.imageRequestTarget(p, m, img),
      listModels: (p) => slot.currentAdapter.listModels(p),
      resolveModel: (p, m, sig) => slot.currentAdapter.resolveModel(p, m, sig),
      prepareCall: (p, m, sig) => slot.currentAdapter.prepareCall(p, m, sig),
      stream: (opts) => slot.currentAdapter.stream(opts),
    };
  }

  function syncHostLlmAdapters(kernel, fallbackLlm) {
    const llmSvc = resolveLlmService(fallbackLlm);
    if (!llmSvc || typeof llmSvc.registerAdapter !== "function") return;
    lastLlmSyncErrors = [];
    const adapters = typeof kernel?.getLlmAdapters === "function" ? kernel.getLlmAdapters() : [];
    const desiredProviders = new Set(adapters.map((e) => e?.provider).filter(Boolean));
    for (const [pid, existing] of [...llmAdapterHandles.entries()]) {
      if (!desiredProviders.has(pid) || typeof existing === "function") {
        try {
          if (typeof existing === "function") existing();
          else existing?.dispose?.();
        } catch { /* ignore */ }
        llmAdapterHandles.delete(pid);
      }
    }
    for (const entry of adapters) {
      if (!entry?.provider || !entry?.adapter) continue;
      const existing = llmAdapterHandles.get(entry.provider);
      if (existing && typeof existing === "object") {
        existing.currentAdapter = entry.adapter;
        continue;
      }
      try {
        const slot = { currentAdapter: entry.adapter, dispose: undefined };
        const handle = llmSvc.registerAdapter([entry.provider], createStableLlmProxy(slot));
        slot.dispose = typeof handle === "function" ? handle : undefined;
        llmAdapterHandles.set(entry.provider, slot);
      } catch (err) {
        lastLlmSyncErrors.push(`${entry.provider}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  function registerOneHostTool(tool) {
    if (!defineToolFn || !toolsSvc || typeof toolsSvc.register !== "function") return;
    const paramSig = JSON.stringify({ description: tool.description, parameters: tool.parameters });
    const existing = toolStore.get(tool.name);
    if (existing) {
      existing.tool = tool;
      if (existing.paramSig === paramSig) return;
      try { existing.dispose?.(); } catch { /* ignore */ }
      toolStore.delete(tool.name);
    }
    const slot = { tool, paramSig, def: null, dispose: undefined };
    const def = defineToolFn({
      name: tool.name,
      description: tool.description,
      parameters: toDshParameters(tool.parameters),
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_input, out) => {
          if (out && typeof out === "object" && Array.isArray(out._dshImageRefs) && out._dshImageRefs.length > 0) {
            const { _dshImageRefs, ...rest } = out;
            return [
              { type: "text", text: JSON.stringify(rest, null, 2) },
              ..._dshImageRefs.map((attachment) => ({ type: "image", attachment })),
            ];
          }
          return [{ type: "text", text: JSON.stringify(out, null, 2) }];
        },
      },
      async execute(args, execCtx) {
        const sidRaw = execCtx?.agent?.session?.id ?? execCtx?.sessionId;
        const sid = typeof sidRaw === "string" && sidRaw.trim() ? sidRaw.trim() : undefined;
        const cwd =
          execCtx?.agent?.session?.cwd ??
          execCtx?.agent?.session?.header?.cwd ??
          execCtx?.cwd;
        const pool = getPool();
        const entry = pool.resolveEntry({
          sessionId: sid,
          ...(!pool.hasSessionBinding?.(sid) && typeof cwd === "string" && cwd.trim() ? { workspaceDir: cwd.trim() } : {}),
        });
        const k = entry.loader.getKernel();
        const boundRole = sid && typeof k?.resolveRoleForSession === "function" ? k.resolveRoleForSession(sid) : undefined;
        const cachedRoleId = !boundRole && sid ? sessionRoleCache.get(sid) : undefined;
        const preset =
          execCtx?.agent?.session?.header?.agentPreset ??
          execCtx?.agent?.session?.header?.preset ??
          execCtx?.agentPreset;
        if (sid && (!boundRole || boundRole.category === "coordinator") && !cachedRoleId) {
          setLastHostSessionId(sid);
        }
        const validPreset =
          typeof preset === "string" && /^(coordinator|worker|qa)(\.[a-z0-9_-]+)?$/i.test(preset.trim())
            ? preset.trim()
            : undefined;
        const effectiveRole = boundRole?.category ?? cachedRoleId ?? validPreset ?? "coordinator";
        const effectiveRoleId = boundRole?.id ?? cachedRoleId;
        const rawData = await entry.loader.callTool(slot.tool.name, args ?? {}, {
          actor: sid ?? "dsh",
          role: effectiveRole,
          ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
          ...(sid ? { sessionId: sid } : {}),
          ...(typeof cwd === "string" && cwd.trim() ? { cwd: cwd.trim() } : {}),
        });
        const { cleanData, validImages } = sanitizeImageOutput(rawData);
        let dshImageRefs;
        if (validImages.length > 0) {
          const attachmentsSvc = resolveAttachmentsService();
          if (typeof attachmentsSvc?.saveImages === "function") {
            try {
              const saved = await attachmentsSvc.saveImages(
                validImages.map((img, idx) => ({
                  data: new Uint8Array(Buffer.from(img.base64, "base64")),
                  mediaType: img.mimeType,
                  name: `wb-python-${idx + 1}`,
                })),
              );
              if (Array.isArray(saved) && saved.length > 0) dshImageRefs = saved;
            } catch { /* best-effort image persistence */ }
          }
        }
        return dshImageRefs ? { ok: true, data: cleanData, _dshImageRefs: dshImageRefs } : { ok: true, data: cleanData };
      },
    });
    const dispose = toolsSvc.register(def);
    slot.def = def;
    slot.dispose = typeof dispose === "function" ? dispose : undefined;
    toolStore.set(tool.name, slot);
  }

  function syncHostTools(kernel) {
    if (!defineToolFn || !toolsSvc || typeof toolsSvc.register !== "function" || !kernel) return;
    const activeTools = kernel.getChassis().getTools();
    const activeNames = new Set(activeTools.map((t) => t.name));
    for (const [tname, entry] of [...toolStore.entries()]) {
      if (!activeNames.has(tname)) {
        try { entry.dispose?.(); } catch { /* ignore */ }
        toolStore.delete(tname);
      }
    }
    for (const t of activeTools) registerOneHostTool(t);
  }

  function getHostSessionTurnState(sessionId) {
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!sid) return "unknown";
    const agentsSvc = resolveAgentsService();
    const approvalSvc = resolveApprovalService();
    if (!agentsSvc || typeof agentsSvc.list !== "function" || !approvalSvc || typeof approvalSvc.approvalStateOf !== "function") {
      return "unknown";
    }
    let list = [];
    try { list = agentsSvc.list(); } catch { return "unknown"; }
    if (!Array.isArray(list)) return "unknown";
    const agent = list.find((a) => a?.session?.id === sid);
    if (!agent?.session) return "unknown";
    const turnOpen = approvalSvc.approvalStateOf(agent.session)?.turnOpen;
    if (turnOpen === true) return "running";
    if (turnOpen === false) return "idle";
    return "unknown";
  }

  function countBusyHostSessions() {
    const agentsSvc = resolveAgentsService();
    const approvalSvc = resolveApprovalService();
    if (!agentsSvc || typeof agentsSvc.list !== "function" || !approvalSvc || typeof approvalSvc.approvalStateOf !== "function") {
      return 0;
    }
    let list = [];
    try { list = agentsSvc.list(); } catch { return 0; }
    if (!Array.isArray(list)) return 0;
    let busy = 0;
    for (const agent of list) {
      try {
        if (agent?.session && approvalSvc.approvalStateOf(agent.session)?.turnOpen === true) {
          busy += 1;
        }
      } catch { /* ignore */ }
    }
    return busy;
  }

  return {
    resolveLlmService,
    resolveAttachmentsService,
    findLiveAgent,
    applyConfinementOnce,
    confineAgentWhenReady,
    confineAlreadyLiveBoundAgents,
    requestHostApproval,
    getHostSessionTurnState,
    countBusyHostSessions,
    disposeHostLlmAdapters,
    syncHostLlmAdapters,
    registerOneHostTool,
    syncHostTools,
    getLastLlmSyncErrors: () => lastLlmSyncErrors,
  };
}
