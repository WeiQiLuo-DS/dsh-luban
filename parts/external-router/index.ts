import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRuntimeDriver, PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";
import { AcpSessionPool, type ApprovalHandler } from "./acp-client.ts";
import {
  discoverLocalCliProfiles,
  discoverProfileModels,
  getCachedImageSupport,
  initModelCache,
  refreshProfileModels,
  type CliModelEntry,
  type CliRouterProfile,
} from "./profiles.ts";
import {
  buildFirstTurnPrompt,
  detectStreamTurnContext,
  extractConversationKey,
  extractLatestUserText,
  extractLatestUserTurn,
  isRealHumanUserMessage,
  makeDeterministicTitle,
  type AcpPromptBlock,
  type DshImageBlockLike,
  type DshMessageLike,
  type DshStreamChunk,
} from "./protocol.ts";

export {
  buildFirstTurnPrompt,
  detectStreamTurnContext,
  extractConversationKey,
  extractLatestUserText,
  extractLatestUserTurn,
  isRealHumanUserMessage,
  makeDeterministicTitle,
  type DshMessageLike,
  type DshStreamChunk,
};

export interface DshLlmAdapter {
  providerInfo: (provider: string) => { id: string; name: string };
  providerRetryPolicy: (provider: string) => undefined;
  imageRequestPricing: (provider: string, model: string) => undefined;
  imageRequestTarget: (provider: string, model: string, image: { width: number; height: number; bytes: number }) => {
    width: number;
    height: number;
    maxBytes: number;
  };
  listModels: (provider: string) => Promise<
    Array<{
      provider: string;
      id: string;
      name: string;
      description?: string;
      inputModalities: string[];
      badge?: { text: string; tone: "neutral" | "info" | "success" | "warning" };
    }>
  >;
  resolveModel: (
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<{
    provider: string;
    id: string;
    name: string;
    description?: string;
    inputModalities: string[];
    context: { contextWindow: number };
    defaultMaxTokens: number;
  }>;
  prepareCall: (
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<{
    model: Awaited<ReturnType<DshLlmAdapter["resolveModel"]>>;
    stream: (options: DshGenerateOptions) => AsyncGenerator<DshStreamChunk>;
  }>;
  stream: (options: DshGenerateOptions) => AsyncGenerator<DshStreamChunk>;
}

export interface DshGenerateOptions {
  provider: string;
  model: string;
  messages?: DshMessageLike[];
  purpose?: string;
  signal?: AbortSignal;
}

export interface RegisteredLlmAdapterEntry {
  provider: string;
  name: string;
  adapter: DshLlmAdapter;
}

export interface ExternalRouterHub {
  profiles: CliRouterProfile[];
  getLlmAdapters: () => RegisteredLlmAdapterEntry[];
  refreshModels: (profileId?: string) => Promise<Record<string, number>>;
  dispose: () => void;
}

export interface DshAttachmentReader {
  readImage?: (ref: Record<string, unknown>, signal?: AbortSignal) => Promise<Uint8Array | { data: Uint8Array; mediaType?: string }>;
  imageHostPath?: (ref: Record<string, unknown>) => string | undefined;
}

const HUB_KEY = Symbol.for("dsh-workbench-v2.external-router-hub");

async function* yieldSingleText(text: string): AsyncGenerator<DshStreamChunk> {
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text };
  yield { type: "block-end", index: 0, block: { type: "text", text } };
  yield { type: "finish", reason: { kind: "stop" } };
}

/** Resolve DSH durable attachment or inline base64 image blocks into standard ACP ContentBlocks. */
export async function resolveImageBlocks(
  images: DshImageBlockLike[],
  attachments?: DshAttachmentReader | null,
  signal?: AbortSignal,
): Promise<AcpPromptBlock[]> {
  const out: AcpPromptBlock[] = [];
  for (const img of images) {
    if (typeof img.data === "string" && img.data) {
      out.push({ type: "image", data: img.data, mimeType: img.mimeType || img.mediaType || "image/png" });
      continue;
    }
    const ref = img.attachment;
    if (!ref || !attachments) continue;
    const mimeType = String(ref.mediaType || img.mimeType || img.mediaType || "image/png");
    try {
      if (typeof attachments.readImage === "function") {
        const res = await attachments.readImage(ref, signal);
        const bytes = res instanceof Uint8Array ? res : res?.data;
        if (bytes && bytes.byteLength > 0) {
          out.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: (res as { mediaType?: string })?.mediaType || mimeType });
          continue;
        }
      }
    } catch { /* try host path fallback */ }
    try {
      const hostPath = typeof attachments.imageHostPath === "function" ? attachments.imageHostPath(ref) : undefined;
      if (hostPath && existsSync(hostPath)) {
        out.push({ type: "image", data: readFileSync(hostPath).toString("base64"), mimeType });
      }
    } catch { /* skip unreadable attachment */ }
  }
  return out;
}

function buildDshAdapter(
  profile: CliRouterProfile,
  acpPool: AcpSessionPool,
  homeDir: string,
  getWorkspaceDir: () => string,
  getAttachments: () => DshAttachmentReader | null,
  isCoordinatorBound: (workspaceDir: string) => boolean,
  getCoordinatorPrompt?: (workspaceDir: string) => Promise<string> | string,
): DshLlmAdapter {
  const getModalities = (): string[] => (getCachedImageSupport(profile, homeDir) === false ? ["text"] : ["text", "image"]);
  const resolveEntry = async (modelId: string): Promise<CliModelEntry> => {
    const catalog = await discoverProfileModels(profile, homeDir);
    const found = catalog.find((m) => m.id === modelId);
    return found ?? { id: modelId, name: modelId, description: profile.name };
  };

  const adapter: DshLlmAdapter = {
    providerInfo(provider) {
      return { id: provider, name: profile.name };
    },
    providerRetryPolicy() {
      return undefined;
    },
    imageRequestPricing() {
      return undefined;
    },
    imageRequestTarget(_p, _m, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes };
    },
    async listModels(provider) {
      const catalog = await discoverProfileModels(profile, homeDir);
      const modalities = getModalities();
      return catalog.map((m) => ({
        provider,
        id: m.id,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
        inputModalities: [...modalities],
        ...(profile.badgeText ? { badge: { text: profile.badgeText, tone: "success" as const } } : {}),
      }));
    },
    async resolveModel(provider, model) {
      const entry = await resolveEntry(model);
      const defaultCtx = /gemini/i.test(model) ? 1_048_576 : 200_000;
      return {
        provider,
        id: model,
        name: entry.name || model,
        ...(entry.description ? { description: entry.description } : {}),
        inputModalities: getModalities(),
        context: { contextWindow: entry.contextWindow ?? defaultCtx },
        defaultMaxTokens: entry.maxTokens ?? 16_384,
      };
    },
    async prepareCall(provider, model, signal) {
      const resolved = await adapter.resolveModel(provider, model, signal);
      return { model: resolved, stream: (options) => adapter.stream(options) };
    },
    async *stream(options) {
      const messages = Array.isArray(options.messages) ? options.messages : [];
      if (options.purpose) {
        yield* yieldSingleText(makeDeterministicTitle(messages));
        return;
      }
      const turn = extractLatestUserTurn(messages);
      if (!turn.text && turn.images.length === 0) {
        yield* yieldSingleText("（未收到用户输入内容）");
        return;
      }
      const convKey = extractConversationKey(messages);
      const sessionKey = `${profile.id}:${convKey}`;
      const systemText = typeof (options as { system?: unknown }).system === "string" ? String((options as { system?: unknown }).system) : "";
      const turnCtx = detectStreamTurnContext(messages, systemText, getWorkspaceDir());
      const wsDir = turnCtx.workspaceDir;
      const boundCoord = turnCtx.allowCoordinatorPrompt && isCoordinatorBound(wsDir);
      const turnRole = turnCtx.turnRole !== "auto" ? turnCtx.turnRole : (boundCoord ? "coordinator" : "chat");
      const isWarm = acpPool.hasWarmSession(sessionKey);
      const bridgeCtx = !isWarm && boundCoord && getCoordinatorPrompt ? await Promise.resolve(getCoordinatorPrompt(wsDir)).catch(() => "") : "";
      const promptText = isWarm || !boundCoord ? turn.text || "请分析这张图片。" : buildFirstTurnPrompt(wsDir, messages, turn.text || "请分析这张图片。", bridgeCtx);
      const imageBlocks = turn.images.length > 0 ? await resolveImageBlocks(turn.images, getAttachments(), options.signal) : [];
      const blocks: AcpPromptBlock[] = [{ type: "text", text: promptText }, ...imageBlocks];
      const cwdOverride = turnCtx.isCompanionBrain || turnCtx.turnRole === "worker.errand" ? wsDir : undefined;
      yield* acpPool.sendTurn(sessionKey, profile, options.model, blocks, options.signal, turnRole, cwdOverride);
    },
  };
  return adapter;
}

function buildRuntimeDriver(profile: CliRouterProfile, acpPool: AcpSessionPool): AgentRuntimeDriver {
  const handles = new Map<string, { model: string; role: string; cwd?: string }>();
  return {
    id: `cli.${profile.id}`,
    name: profile.name,
    isAvailable: () => existsSync(profile.binary),
    async spawn(opts) {
      const sessionId = `ext-${profile.id}-${Date.now()}`;
      const model = opts.model?.model || profile.models?.[0]?.id || "default";
      const role = opts.roleId || "worker";
      handles.set(sessionId, { model, role, cwd: opts.cwd });
      return { sessionId, driverId: `cli.${profile.id}`, roleId: opts.roleId };
    },
    async send(sessionId, content) {
      const info = handles.get(sessionId) ?? { model: profile.models?.[0]?.id || "default", role: "worker" };
      let reply = "";
      const stream = acpPool.sendTurn(
        `${profile.id}:${sessionId}`,
        profile,
        info.model,
        [{ type: "text", text: content }],
        undefined,
        info.role,
        info.cwd,
      );
      for await (const chunk of stream) {
        if (chunk.type === "text-delta" && chunk.text) reply += chunk.text;
      }
      return { accepted: true, reply };
    },
    async stop(sessionId) {
      handles.delete(sessionId);
      await acpPool.stopSession(`${profile.id}:${sessionId}`);
    },
  };
}

export function getExternalRouterHub(chassis: WorkbenchChassis): ExternalRouterHub | undefined {
  return (chassis as unknown as Record<symbol, ExternalRouterHub | undefined>)[HUB_KEY];
}

export const externalRouterPart: PartDefinition = {
  id: "external-router",
  name: "外部 ACP 路由插槽",
  summary: "免海外 API Key 的通用 ACP (USB-C) 外部路由插槽：支持本机 Antigravity (agy acp) 及任意支持 ACP 的订阅/开源 CLI，自带多模态贴图、白盒思维链/工具流、审批透传与零污染按会话注入工作台 MCP。",
  requires: [],
  provides: ["llm:external-acp", "runtime:external.cli"],
  standalone: true,
  mount(chassis, env) {
    const cfg = env.config ?? {};
    initModelCache(env.homeDir);

    const autoDiscover = cfg.autoDiscoverCli !== false;
    const profiles = autoDiscover
      ? discoverLocalCliProfiles(cfg.externalRouters)
      : discoverLocalCliProfiles(cfg.externalRouters).filter(
          (p) => Array.isArray(cfg.externalRouters) && cfg.externalRouters.some((u: any) => u?.id === p.id),
        );
    const getApiBase =
      typeof cfg.getApiBase === "function" ? (cfg.getApiBase as () => string | null) : () => process.env.DSH_WORKBENCH_API ?? null;
    const getWorkspaceDir =
      typeof cfg.getWorkspaceDir === "function" ? (cfg.getWorkspaceDir as () => string) : () => env.workspaceDir;
    const getAttachments =
      typeof cfg.getAttachments === "function" ? (cfg.getAttachments as () => DshAttachmentReader | null) : () => null;
    const isCoordinatorBound =
      typeof cfg.isCoordinatorBound === "function"
        ? (cfg.isCoordinatorBound as (wsDir: string) => boolean)
        : () => cfg.enforceCoordinatorRole === true;
    const getCoordinatorPrompt =
      typeof cfg.getCoordinatorPrompt === "function"
        ? (cfg.getCoordinatorPrompt as (wsDir: string) => Promise<string> | string)
        : undefined;
    const requestApproval = typeof cfg.requestApproval === "function" ? (cfg.requestApproval as ApprovalHandler) : null;
    const pkgRoot = typeof cfg.pkgRoot === "string" ? cfg.pkgRoot : "";
    const bridgeScript = pkgRoot ? join(pkgRoot, "scripts", "mcp-bridge.mjs") : "";

    const acpPool = new AcpSessionPool(getWorkspaceDir, getApiBase, bridgeScript, requestApproval, env.homeDir, chassis.signal);
    const entries: RegisteredLlmAdapterEntry[] = [];
    for (const profile of profiles) {
      const adapter = buildDshAdapter(profile, acpPool, env.homeDir, getWorkspaceDir, getAttachments, isCoordinatorBound, getCoordinatorPrompt);
      entries.push({ provider: profile.id, name: profile.name, adapter });
      chassis.registerRuntime?.(buildRuntimeDriver(profile, acpPool));
    }

    const hub: ExternalRouterHub = {
      profiles,
      getLlmAdapters: () => [...entries],
      refreshModels: async (profileId?: string) => {
        const targets = profileId ? profiles.filter((p) => p.id === profileId) : profiles;
        const counts: Record<string, number> = {};
        for (const p of targets) {
          const list = await refreshProfileModels(env.homeDir, p);
          counts[p.id] = list.filter((m) => m.id !== "default").length;
        }
        return counts;
      },
      dispose: () => {
        acpPool.dispose();
      },
    };
    (chassis as unknown as Record<symbol, ExternalRouterHub>)[HUB_KEY] = hub;
  },
};
