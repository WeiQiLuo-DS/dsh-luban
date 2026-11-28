import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentRuntimeDriver, PartDefinition, WorkbenchChassis } from "../../core/contracts.ts";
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
  isRealHumanUserMessage,
  makeDeterministicTitle,
  type DshMessageLike,
} from "./protocol.ts";
import { ExternalCliSessionPool, type DshStreamChunk } from "./stream-session.ts";

export { extractConversationKey, extractLatestUserText, isRealHumanUserMessage, makeDeterministicTitle, type DshMessageLike };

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

const HUB_KEY = Symbol.for("dsh-workbench-v2.external-router-hub");

async function* yieldSingleText(text: string): AsyncGenerator<DshStreamChunk> {
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text };
  yield { type: "block-end", index: 0, block: { type: "text", text } };
  yield { type: "usage", usage: { inputTokens: 0, outputTokens: Math.max(1, Math.ceil(text.length / 2)), totalTokens: Math.max(1, Math.ceil(text.length / 2)) } };
  yield { type: "finish", reason: { kind: "stop" } };
}

function buildDshAdapter(
  profile: CliRouterProfile,
  pool: ExternalCliSessionPool,
  getWorkspaceDir: () => string,
): DshLlmAdapter {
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
        inputModalities: ["text"],
        ...(profile.badgeText ? { badge: { text: profile.badgeText, tone: "success" as const } } : {}),
      }));
    },
    async resolveModel(provider, model) {
      const entry = await resolveEntry(model);
      return {
        provider,
        id: model,
        name: entry.name || model,
        ...(entry.description ? { description: entry.description } : {}),
        inputModalities: ["text"],
        context: { contextWindow: entry.contextWindow ?? 200_000 },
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
      const latestUser = extractLatestUserText(messages);
      if (!latestUser) {
        yield* yieldSingleText("（未收到用户输入内容）");
        return;
      }
      const convKey = extractConversationKey(messages);
      const sessionKey = `${profile.id}:${options.model}:${convKey}`;
      const isWarm = pool.hasWarmSession(sessionKey);
      const prompt = isWarm ? latestUser : buildFirstTurnPrompt(getWorkspaceDir(), messages, latestUser);
      yield* pool.sendTurn(sessionKey, profile, options.model, prompt, options.signal);
    },
  };
  return adapter;
}

function buildRuntimeDriver(profile: CliRouterProfile, pool: ExternalCliSessionPool): AgentRuntimeDriver {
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
      for await (const chunk of pool.sendTurn(`${profile.id}:${info.model}:${sessionId}`, profile, info.model, content)) {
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
  name: "外部 CLI 路由适配器",
  summary: "免海外 API Key 的可插拔外部 CLI 路由层：自动发现本机 Antigravity (agy) / Claude 等官方 CLI 并注册为 DSH 原生模型提供方，同时经 MCP 反哺工作台工具与派单能力。",
  requires: [],
  provides: ["llm:external-cli", "runtime:external.cli"],
  standalone: true,
  mount(chassis, env) {
    const cfg = env.config ?? {};
    const autoDiscover = cfg.autoDiscoverCli !== false;
    const profiles = autoDiscover
      ? discoverLocalCliProfiles(cfg.externalRouters)
      : discoverLocalCliProfiles(cfg.externalRouters).filter((p) =>
          Array.isArray(cfg.externalRouters) && cfg.externalRouters.some((u: any) => u?.id === p.id),
        );
    const getApiBase =
      typeof cfg.getApiBase === "function" ? (cfg.getApiBase as () => string | null) : () => process.env.DSH_WORKBENCH_API ?? null;
    const pkgRoot = typeof cfg.pkgRoot === "string" ? cfg.pkgRoot : "";
    const bridgeScript = pkgRoot ? join(pkgRoot, "scripts", "mcp-bridge.mjs") : "";
    const autoConfigureMcp = cfg.autoConfigureMcp !== false;

    if (autoConfigureMcp && bridgeScript && profiles.some((p) => p.wireWorkbenchMcp !== false)) {
      ensureWorkbenchMcpConfig(
        bridgeScript,
        typeof cfg.agyMcpConfigPath === "string" ? cfg.agyMcpConfigPath : undefined,
      );
      if (profiles.some((p) => p.protocol === "agy-stream-json")) {
        ensureAgyMcpAllowRule(typeof cfg.agySettingsPath === "string" ? cfg.agySettingsPath : undefined);
      }
    }

    const getWorkspaceDir =
      typeof cfg.getWorkspaceDir === "function" ? (cfg.getWorkspaceDir as () => string) : () => env.workspaceDir;
    const pool = new ExternalCliSessionPool(getWorkspaceDir, getApiBase, chassis.signal);
    const entries: RegisteredLlmAdapterEntry[] = [];
    for (const profile of profiles) {
      const adapter = buildDshAdapter(profile, pool, getWorkspaceDir);
      entries.push({ provider: profile.id, name: profile.name, adapter });
      chassis.registerRuntime?.(buildRuntimeDriver(profile, pool));
    }

    const hub: ExternalRouterHub = {
      profiles,
      getLlmAdapters: () => [...entries],
      dispose: () => pool.dispose(),
    };
    (chassis as unknown as Record<symbol, ExternalRouterHub>)[HUB_KEY] = hub;
  },
};
