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
  const confinedAgentRoles = new WeakMap();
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

  function applyConfinementOnce(kernel, agent, roleId) {
    if (!kernel || typeof kernel.confineAgent !== "function" || !agent || !roleId) {
      return { applied: false, alreadyConfined: false, denied: [], skipped: [] };
    }
    const prev = confinedAgentRoles.get(agent);
    if (prev && prev.roleId === roleId) return { applied: true, alreadyConfined: true, denied: prev.denied, skipped: [] };
    try {
      const res = kernel.confineAgent(agent, roleId);
      if (res?.applied) confinedAgentRoles.set(agent, { roleId, denied: res.denied ?? [] });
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
    if (!defineToolFn || !toolsSvc || typeof toolsSvc.register !== "function" || toolStore.has(tool.name)) return;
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
        const sid = execCtx?.sessionId;
        if (typeof sid === "string" && sid.trim()) setLastHostSessionId(sid.trim());
        const cwd = execCtx?.agent?.session?.cwd ?? execCtx?.cwd;
        const entry = getPool().resolveEntry({ sessionId: sid });
        const k = entry.loader.getKernel();
        const boundRole = sid && typeof k?.resolveRoleForSession === "function" ? k.resolveRoleForSession(sid)?.category : undefined;
        const rawData = await entry.loader.callTool(tool.name, args ?? {}, {
          actor: sid ?? "dsh",
          role: boundRole ?? execCtx?.agentPreset,
          ...(typeof sid === "string" && sid.trim() ? { sessionId: sid.trim() } : {}),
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
    toolStore.set(tool.name, { def, dispose: typeof dispose === "function" ? dispose : undefined });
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

  return {
    resolveLlmService,
    resolveAttachmentsService,
    findLiveAgent,
    applyConfinementOnce,
    confineAgentWhenReady,
    confineAlreadyLiveBoundAgents,
    requestHostApproval,
    disposeHostLlmAdapters,
    syncHostLlmAdapters,
    registerOneHostTool,
    syncHostTools,
    getLastLlmSyncErrors: () => lastLlmSyncErrors,
  };
}
