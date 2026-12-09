#!/usr/bin/env node
/**
 * Generic role-aware stdio MCP bridge for dsh-workbench-v2.
 * Exposes live workbench tools filtered by `DSH_WORKBENCH_ROLE` from a running DSH host
 * (`DSH_WORKBENCH_API` or `<workbenchHome>/runtime-endpoint.json`).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const COORDINATOR_EXCLUDED_TOOLS = new Set(["wb_submit", "wb_review", "wb_mobile"]);
const ERRAND_TOOLS = new Set(["wb_mobile", "wb_submit", "wb_sync", "wb_vault"]);
const WORKER_TOOLS = new Set(["wb_submit", "wb_sync", "wb_vault", "wb_python"]);
const QA_TOOLS = new Set(["wb_review", "wb_sync", "wb_vault", "wb_python"]);
const BUILTIN_WORKBENCH_TOOLS = new Set([
  "wb_plan",
  "wb_ticket",
  "wb_submit",
  "wb_surface",
  "wb_sync",
  "wb_vault",
  "wb_python",
  "wb_review",
  "wb_role",
  "wb_bridge",
  "wb_reload",
  "wb_remote",
  "wb_mobile",
]);

function inferCategoryFromRole(roleLower) {
  if (roleLower === "worker" || roleLower.startsWith("worker.")) return "worker";
  if (roleLower === "qa" || roleLower.startsWith("qa.")) return "qa";
  return "coordinator";
}

function resolveRolePolicy(rawRole, rolesList) {
  const roleKey = String(rawRole || "").trim().toLowerCase() || "coordinator";
  const roleMap = new Map();
  if (Array.isArray(rolesList)) {
    for (const r of rolesList) {
      if (r && typeof r.id === "string" && r.id.trim()) {
        roleMap.set(r.id.trim().toLowerCase(), r);
      }
    }
  }
  const chain = [];
  const visited = new Set();
  let cur = roleMap.get(roleKey);
  while (cur && typeof cur.id === "string") {
    const idLower = cur.id.trim().toLowerCase();
    if (visited.has(idLower)) break;
    visited.add(idLower);
    chain.unshift(cur);
    const parentId = typeof cur.extends === "string" ? cur.extends.trim().toLowerCase() : "";
    cur = parentId ? roleMap.get(parentId) : undefined;
  }
  let category = inferCategoryFromRole(roleKey);
  const allowSet = new Set();
  const denySet = new Set();
  for (const node of chain) {
    if (node.category === "coordinator" || node.category === "worker" || node.category === "qa") {
      category = node.category;
    }
    if (Array.isArray(node.tools?.allow)) {
      for (const name of node.tools.allow) {
        if (typeof name === "string" && name.trim()) allowSet.add(name.trim());
      }
    }
    if (Array.isArray(node.tools?.deny)) {
      for (const name of node.tools.deny) {
        if (typeof name === "string" && name.trim()) denySet.add(name.trim());
      }
    }
  }
  return {
    matchedRole: chain[chain.length - 1],
    category,
    allowSet,
    denySet,
  };
}

function isDynamicToolAllowed(tool, rawRole, rolesList = []) {
  const toolName = String(tool?.name || "").trim();
  if (!toolName) return false;
  const { matchedRole, category, allowSet, denySet } = resolveRolePolicy(rawRole, rolesList);
  const hasExplicitRoles = Array.isArray(tool?.roles);
  if (hasExplicitRoles && !tool.roles.includes(category)) return false;
  if (denySet.has(toolName)) return false;
  if (allowSet.size > 0) {
    if (allowSet.has(toolName)) return true;
    if (hasExplicitRoles && !BUILTIN_WORKBENCH_TOOLS.has(toolName) && matchedRole?.builtin === true) {
      return true;
    }
    return false;
  }
  if (matchedRole) {
    return hasExplicitRoles ? true : isToolAllowedForRole(toolName, rawRole);
  }
  if (hasExplicitRoles && !BUILTIN_WORKBENCH_TOOLS.has(toolName)) return true;
  return isToolAllowedForRole(toolName, rawRole);
}

function isToolAllowedForRole(toolName, rawRole) {
  const role = String(rawRole || "").trim().toLowerCase();
  if (!role || role === "coordinator" || role.startsWith("coordinator.")) {
    return !COORDINATOR_EXCLUDED_TOOLS.has(toolName);
  }
  if (role === "worker.errand") return ERRAND_TOOLS.has(toolName);
  if (role === "worker" || role.startsWith("worker.")) return WORKER_TOOLS.has(toolName);
  if (role === "qa" || role.startsWith("qa.")) return QA_TOOLS.has(toolName);
  return !COORDINATOR_EXCLUDED_TOOLS.has(toolName);
}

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

async function fetchJson(path, init = {}) {
  const apiBase = resolveApiBase();
  const headers = { "x-workbench-client": "1", ...(init.headers || {}) };
  const res = await fetch(`${apiBase}${path}`, { ...init, headers });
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
    if (spec.type === "array") prop.items = spec.items && typeof spec.items === "object" ? spec.items : { type: "string" };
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
  { name: "wb_mobile", description: "外勤手机副屏操控（bg_open / bg_snapshot / bg_act_batch / bg_recipe / bg_handoff_human / bg_close）", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_submit", description: "执行代理提交结果与使用说明", inputSchema: { type: "object", additionalProperties: true } },
  { name: "wb_review", description: "黑盒 QA 提交验收结论", inputSchema: { type: "object", additionalProperties: true } },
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
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") {
    const apiBase = resolveApiBase();
    const roleEnv = process.env.DSH_WORKBENCH_ROLE?.trim() || "";
    const wsEnv = process.env.DSH_WORKBENCH_WORKSPACE?.trim() || undefined;
    let tools = FALLBACK_TOOLS.filter((t) => isToolAllowedForRole(t.name, roleEnv));
    let workspaceDir = wsEnv || "";
    try {
      const statePath = wsEnv ? `/state?workspaceDir=${encodeURIComponent(wsEnv)}` : "/state";
      const state = await fetchJson(statePath);
      workspaceDir = state.workspaceDir || workspaceDir;
      if (Array.isArray(state.tools) && state.tools.length > 0) {
        const rolesList = Array.isArray(state.roles) ? state.roles : [];
        tools = state.tools
          .filter((t) => isDynamicToolAllowed(t, roleEnv, rolesList))
          .map((t) => ({
            name: t.name,
            description: t.description || t.name,
            inputSchema: toJsonSchema(t.parameters),
          }));
      }
    } catch { /* keep role-filtered fallback schemas when DSH host is offline or booting */ }
    return send({ jsonrpc: "2.0", id, result: { tools, _meta: { workspaceDir, apiBase, role: roleEnv || "coordinator" } } });
  }
  if (method === "tools/call") {
    const wsEnv = process.env.DSH_WORKBENCH_WORKSPACE?.trim() || undefined;
    const roleEnv = process.env.DSH_WORKBENCH_ROLE?.trim() || "";
    const sidEnv = process.env.DSH_WORKBENCH_SESSION_ID?.trim() || "";
    const out = await fetchJson("/tool", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: params?.name,
        args: params?.arguments ?? {},
        actor: sidEnv || "external-router",
        role: roleEnv || "coordinator",
        ...(roleEnv ? { roleId: roleEnv } : {}),
        ...(sidEnv ? { sessionId: sidEnv } : {}),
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
