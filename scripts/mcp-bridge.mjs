#!/usr/bin/env node
/**
 * Generic stdio MCP bridge for dsh-workbench-v2.
 * Exposes live workbench tools from a running DSH host (`DSH_WORKBENCH_API` or
 * `~/.dsh/workbench-v2/runtime-endpoint.json`) to any MCP-capable external client
 * (Antigravity CLI, Claude Code, Codex, etc.) with zero external dependencies.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const ENDPOINT_FILE = join(homedir(), ".dsh", "workbench-v2", "runtime-endpoint.json");

function resolveApiBase() {
  const fromEnv = process.env.DSH_WORKBENCH_API?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  if (existsSync(ENDPOINT_FILE)) {
    try {
      const data = JSON.parse(readFileSync(ENDPOINT_FILE, "utf8"));
      if (typeof data?.apiBase === "string" && data.apiBase.trim()) {
        return data.apiBase.trim().replace(/\/+$/, "");
      }
    } catch { /* ignore */ }
  }
  return "http://127.0.0.1:4190/api/workbench-v2";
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
  { name: "wb_ticket", description: "派单、启动与实时干预（写入 tickets/backlog 自动拉起 DSH Worker）", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_surface", description: "按语义推送/收起 DSH 桌面浮动面板", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_sync", description: "跨代理同步与时间锚点", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_vault", description: "检索与写入项目纯文本知识库", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_submit", description: "执行代理交卷", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_review", description: "黑盒 QA 验收", inputSchema: { type: "object", additionalProperties: true } },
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
    let tools = FALLBACK_TOOLS;
    let workspaceDir = "";
    try {
      const state = await fetchJson("/state");
      workspaceDir = state.workspaceDir || "";
      if (Array.isArray(state.tools) && state.tools.length > 0) {
        tools = state.tools.map((t) => ({
          name: t.name,
          description: t.description || t.name,
          inputSchema: toJsonSchema(t.parameters),
        }));
      }
    } catch { /* keep fallback tool schemas if DSH host is booting */ }
    return send({ jsonrpc: "2.0", id, result: { tools, _meta: { workspaceDir, apiBase: resolveApiBase() } } });
  }
  if (method === "tools/call") {
    const out = await fetchJson("/tool", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: params?.name,
        args: params?.arguments ?? {},
        actor: "external-router",
        role: "coordinator",
      }),
    });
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
