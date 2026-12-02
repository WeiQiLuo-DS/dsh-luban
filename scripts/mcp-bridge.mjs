#!/usr/bin/env node
/**
 * Generic stdio MCP bridge for dsh-workbench-v2.
 * Exposes live workbench tools from a running DSH host (`DSH_WORKBENCH_API` or
 * `<workbenchHome>/runtime-endpoint.json`) to any MCP-capable external client
 * (Antigravity CLI, Claude Code, Codex, etc.) with zero external dependencies.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const COORDINATOR_EXCLUDED_TOOLS = new Set(["wb_submit", "wb_review"]);

function resolveEndpointFile() {
  const explicitHome = process.env.DSH_WORKBENCH_HOME?.trim();
  if (explicitHome) return join(resolve(explicitHome), "runtime-endpoint.json");
  const dshRoot = process.env.DSH_HOME?.trim() ? resolve(process.env.DSH_HOME.trim()) : join(homedir(), ".dsh");
  return join(dshRoot, "workbench-v2", "runtime-endpoint.json");
}

function resolveApiBase() {
  const fromEnv = process.env.DSH_WORKBENCH_API?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const endpointFile = resolveEndpointFile();
  if (existsSync(endpointFile)) {
    try {
      const data = JSON.parse(readFileSync(endpointFile, "utf8"));
      if (typeof data?.apiBase === "string" && data.apiBase.trim()) {
        return data.apiBase.trim().replace(/\/+$/, "");
      }
    } catch { /* fall through to error */ }
  }
  throw new Error("未检测到运行中的 DSH 工作台服务端点，请确认 DeepSeek Harness 已启动");
}

async function fetchJson(path, init) {
  const apiBase = resolveApiBase();
  const res = await fetch(`${apiBase}${path}`, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} (${apiBase}${path}): ${text}`);
  return text ? JSON.parse(text) : {};
}

function toJsonSchema(params = {}) {
  const properties = {};
  const required = [];
  for (const [k, spec] of Object.entries(params)) {
    if (!spec || typeof spec !== "object") continue;
    const prop = { type: spec.type || "string", description: spec.description || "" };
    if (spec.type === "array") prop.items = { type: "string" };
    if (spec.type === "object") prop.additionalProperties = true;
    properties[k] = prop;
    if (spec.required === true) required.push(k);
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: true,
  };
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const FALLBACK_TOOLS = [
  { name: "wb_plan", description: "读写定稿蓝图与草稿", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_ticket", description: "派单、启动与实时干预（写入 .workbench/tickets/backlog 自动拉起 DSH Worker）", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_surface", description: "按语义推送/收起 DSH 桌面浮动面板", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_sync", description: "跨代理同步与时间锚点", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_vault", description: "检索与写入项目纯文本知识库", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_python", description: "常驻 Python 运行时", inputSchema: { type: "object", additionalProperties: true } },
];

async function handle(req) {
  const { id, method, params } = req;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "dsh-workbench-v2-bridge", version: "0.3.0" },
      },
    });
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list") {
    const apiBase = resolveApiBase();
    const wsEnv = process.env.DSH_WORKBENCH_WORKSPACE?.trim() || undefined;
    let tools = FALLBACK_TOOLS;
    let workspaceDir = wsEnv || "";
    try {
      const statePath = wsEnv ? `/state?workspaceDir=${encodeURIComponent(wsEnv)}` : "/state";
      const state = await fetchJson(statePath);
      workspaceDir = state.workspaceDir || workspaceDir;
      if (Array.isArray(state.tools) && state.tools.length > 0) {
        tools = state.tools
          .filter((t) => !COORDINATOR_EXCLUDED_TOOLS.has(t.name))
          .map((t) => ({
            name: t.name,
            description: t.description || t.name,
            inputSchema: toJsonSchema(t.parameters),
          }));
      }
    } catch { /* keep coordinator fallback tool schemas if DSH host is booting */ }
    return send({ jsonrpc: "2.0", id, result: { tools, _meta: { workspaceDir, apiBase } } });
  }
  if (method === "tools/call") {
    const wsEnv = process.env.DSH_WORKBENCH_WORKSPACE?.trim() || undefined;
    const out = await fetchJson("/tool", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: params?.name,
        args: params?.arguments ?? {},
        actor: "external-router",
        role: "coordinator",
        ...(wsEnv ? { workspaceDir: wsEnv } : {}),
      }),
    });
    const rawImages = Array.isArray(out?.data?.images)
      ? out.data.images.filter((i) => i && typeof i.mimeType === "string" && typeof i.base64 === "string" && i.base64.length > 0)
      : [];
    if (rawImages.length > 0) {
      const { images: _dropped, ...cleanData } = out.data;
      const imagesMeta = rawImages.map((i) => ({ mimeType: i.mimeType, bytes: Buffer.byteLength(i.base64, "base64") }));
      const cleanOut = { ...out, data: { ...cleanData, imagesMeta } };
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            { type: "text", text: JSON.stringify(cleanOut, null, 2) },
            ...rawImages.map((img) => ({ type: "image", data: img.base64, mimeType: img.mimeType })),
          ],
        },
      });
    }
    return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] } });
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  void handle(req).catch((err) => {
    if (req?.id !== undefined) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
    }
  });
});
