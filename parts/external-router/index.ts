import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRuntimeDriver, PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";
import { AcpSessionPool, type ApprovalHandler } from "./acp-client.ts";
import {
  discoverLocalCliProfiles,
  discoverProfileModels,
  ensureAgyMcpAllowRule,
  ensureWorkbenchMcpConfig,
  type CliModelEntry,
  type CliRouterProfile,
} from "./profiles.ts";
import {
  buildFirstTurnPrompt,
  extractConversationKey,
  extractLatestUserText,
  extractLatestUserTurn,
  isRealHumanUserMessage,
  makeDeterministicTitle,
  type AcpPromptBlock,
  type DshImageBlockLike,
  type DshMessageLike,
} from "./protocol.ts";
import { ExternalCliSessionPool, type DshStreamChunk } from "./stream-session.ts";

export {
  extractConversationKey,
  extractLatestUserText,
  extractLatestUserTurn,
  isRealHumanUserMessage,
  makeDeterministicTitle,
  type DshMessageLike,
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
  const tok = Math.max(1, Math.ceil(text.length / 2));
  yield { type: "usage", usage: { inputTokens: 0, outputTokens: tok, totalTokens: tok } };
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
  cliPool: ExternalCliSessionPool,
  getWorkspaceDir: () => string,
  getAttachments: () => DshAttachmentReader | null,
): DshLlmAdapter {
  const isAcp = profile.protocol === "acp-stdio";
  const modalities = isAcp ? ["text", "image"] : ["text"];
  let cachedCatalog: CliModelEntry[] = profile.models ? [...profile.models] : [];
  const resolveEntry = async (modelId: string): Promise<CliModelEntry> => {
    if (cachedCatalog.length === 0) cachedCatalog = await discoverProfileModels(profile);
    const found = cachedCatalog.find((m) => m.id === modelId);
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
      cachedCatalog = await discoverProfileModels(profile);
      return cachedCatalog.map((m) => ({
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
        inputModalities: [...modalities],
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
      if (isAcp) {
        const sessionKey = `${profile.id}:${convKey}`;
        const isWarm = acpPool.hasWarmSession(sessionKey);
        const promptText = isWarm
          ? turn.text || "请分析这张图片。"
          : buildFirstTurnPrompt(getWorkspaceDir(), messages, turn.text || "请分析这张图片。");
        const imageBlocks = turn.images.length > 0 ? await resolveImageBlocks(turn.images, getAttachments(), options.signal) : [];
        const blocks: AcpPromptBlock[] = [{ type: "text", text: promptText }, ...imageBlocks];
        yield* acpPool.sendTurn(sessionKey, profile, options.model, blocks, options.signal);
        return;
      }
      const sessionKey = `${profile.id}:${options.model}:${convKey}`;
      const isWarm = cliPool.hasWarmSession(sessionKey);
      const prompt = isWarm ? turn.text : buildFirstTurnPrompt(getWorkspaceDir(), messages, turn.text);
      yield* cliPool.sendTurn(sessionKey, profile, options.model, prompt, options.signal);
    },
  };
  return adapter;
}

function buildRuntimeDriver(profile: CliRouterProfile, acpPool: AcpSessionPool, cliPool: ExternalCliSessionPool): AgentRuntimeDriver {
  const handles = new Map<string, { model: string }>();
  return {
    id: `cli.${profile.id}`,
    name: profile.name,
    isAvailable: () => existsSync(profile.binary),
    async spawn(opts) {
      const sessionId = `ext-${profile.id}-${Date.now()}`;
      const model = opts.model?.model || profile.models?.[0]?.id || "gemini-4-neon-high";
      handles.set(sessionId, { model });
      return { sessionId, driverId: `cli.${profile.id}`, roleId: opts.roleId };
    },
    async send(sessionId, content) {
      const info = handles.get(sessionId) ?? { model: profile.models?.[0]?.id || "gemini-4-neon-high" };
      let reply = "";
      const stream =
        profile.protocol === "acp-stdio"
          ? acpPool.sendTurn(`${profile.id}:${sessionId}`, profile, info.model, [{ type: "text", text: content }])
          : cliPool.sendTurn(`${profile.id}:${info.model}:${sessionId}`, profile, info.model, content);
      for await (const chunk of stream) {
        if (chunk.type === "text-delta" && chunk.text) reply += chunk.text;
      }
      return { accepted: true, reply };
    },
    async stop(sessionId) {
      handles.delete(sessionId);
    },
  };
}

export function getExternalRouterHub(chassis: WorkbenchChassis): ExternalRouterHub | undefined {
  return (chassis as unknown as Record<symbol, ExternalRouterHub | undefined>)[HUB_KEY];
}

export const externalRouterPart: PartDefinition = {
  id: "external-router",
  name: "外部 ACP / CLI 路由插槽",
  summary: "免海外 API Key 的通用 ACP (USB-C) 外部路由插槽：支持本机 Antigravity (agy acp) 及任意支持 ACP 的订阅/开源 CLI，自带多模态贴图、白盒思维链/工具流、审批透传与零污染按会话注入工作台 MCP。",
  requires: [],
  provides: ["llm:external-acp", "runtime:external.cli"],
  standalone: true,
  mount(chassis, env) {
    const cfg = env.config ?? {};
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
    const requestApproval = typeof cfg.requestApproval === "function" ? (cfg.requestApproval as ApprovalHandler) : null;
    const pkgRoot = typeof cfg.pkgRoot === "string" ? cfg.pkgRoot : "";
    const bridgeScript = pkgRoot ? join(pkgRoot, "scripts", "mcp-bridge.mjs") : "";
    const autoConfigureMcp = cfg.autoConfigureMcp !== false;

    // Only legacy non-ACP `agy-stream-json` needs global config file edits; ACP injects MCP per session cleanly.
    if (autoConfigureMcp && bridgeScript && profiles.some((p) => p.protocol === "agy-stream-json" && p.wireWorkbenchMcp !== false)) {
      ensureWorkbenchMcpConfig(bridgeScript, typeof cfg.agyMcpConfigPath === "string" ? cfg.agyMcpConfigPath : undefined);
      ensureAgyMcpAllowRule(typeof cfg.agySettingsPath === "string" ? cfg.agySettingsPath : undefined);
    }

    const acpPool = new AcpSessionPool(getWorkspaceDir, getApiBase, bridgeScript, requestApproval, chassis.signal);
    const cliPool = new ExternalCliSessionPool(getWorkspaceDir, getApiBase, chassis.signal);
    const entries: RegisteredLlmAdapterEntry[] = [];
    for (const profile of profiles) {
      const adapter = buildDshAdapter(profile, acpPool, cliPool, getWorkspaceDir, getAttachments);
      entries.push({ provider: profile.id, name: profile.name, adapter });
      chassis.registerRuntime?.(buildRuntimeDriver(profile, acpPool, cliPool));
    }

    const hub: ExternalRouterHub = {
      profiles,
      getLlmAdapters: () => [...entries],
      dispose: () => {
        acpPool.dispose();
        cliPool.dispose();
      },
    };
    (chassis as unknown as Record<symbol, ExternalRouterHub>)[HUB_KEY] = hub;
  },
};
