#!/usr/bin/env node
/**
 * Generic ~60-line stdio MCP bridge for dsh-workbench-v2.
 * Exposes live workbench tools from a running DSH host (`DSH_WORKBENCH_API`) to any
 * MCP-capable external client with zero external dependencies and zero product lock-in.
 */
import { createInterface } from "node:readline";

const API_BASE = (process.env.DSH_WORKBENCH_API || "http://127.0.0.1:4190/api/workbench-v2").replace(/\/+$/, "");

async function fetchJson(path, init) {
  const res = await fetch(`${API_BASE}${path}`, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(req) {
  const { id, method, params } = req;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "dsh-workbench-v2-bridge", version: "0.2.0" } } });
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list") {
    const state = await fetchJson("/state");
    const tools = [
      { name: "wb_plan", description: "读写定稿蓝图与草稿", inputSchema: { type: "object", additionalProperties: true } },
      { name: "wb_ticket", description: "派单、启动与实时干预", inputSchema: { type: "object", additionalProperties: true } },
      { name: "wb_surface", description: "按语义推送/收起桌面面板", inputSchema: { type: "object", additionalProperties: true } },
      { name: "wb_sync", description: "跨代理同步与时间锚点", inputSchema: { type: "object", additionalProperties: true } },
      { name: "wb_submit", description: "执行代理交卷", inputSchema: { type: "object", additionalProperties: true } },
      { name: "wb_review", description: "黑盒 QA 验收", inputSchema: { type: "object", additionalProperties: true } },
      { name: "wb_python", description: "常驻 Python 运行时", inputSchema: { type: "object", additionalProperties: true } },
    ];
    return send({ jsonrpc: "2.0", id, result: { tools, _meta: { workspaceDir: state.workspaceDir } } });
  }
  if (method === "tools/call") {
    const out = await fetchJson("/tool", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: params?.name, args: params?.arguments ?? {}, actor: "mcp-external" }),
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
    if (req?.id !== undefined) send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
  });
});
