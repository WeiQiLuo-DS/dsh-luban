/** Self-describing GET /remote/skill.md and Streamable HTTP POST /remote/mcp gateway. */
import type { HttpRouteContext, RoleProvider, ToolParamSpec, WorkbenchChassis, WorkbenchToolDef } from "../../core/contracts.ts";
import {
  buildPublicState, checkRemoteAccess, headerValue, readBoardSnapshot, readJsonBody, sendJson,
  type ReqLike, type ResLike, type RouterDeps,
} from "./auth.ts";
import type { RemoteConfigStore } from "./store.ts";

type RoleWithBuiltin = RoleProvider & { builtin?: boolean };

export function checkSelfDescribeAccess(req: ReqLike, url: URL | undefined, store: RemoteConfigStore) {
  const qToken = url?.searchParams?.get("token")?.trim() ?? "";
  if (qToken) {
    return store.verifyToken(qToken)
      ? { ok: true, status: 200, message: "ok" }
      : { ok: false, status: 401, message: "访问密钥不对，请在电脑端「手机遥控」里复制最新的密钥。" };
  }
  return checkRemoteAccess(req, store);
}

const inferCategory = (roleLower: string): "coordinator" | "worker" | "qa" =>
  roleLower === "worker" || roleLower.startsWith("worker.") ? "worker"
    : roleLower === "qa" || roleLower.startsWith("qa.") ? "qa" : "coordinator";

function resolveRolePolicy(chassis: WorkbenchChassis, rawRole?: string) {
  const roleKey = (rawRole?.trim() || "coordinator").toLowerCase();
  const byLower = new Map(chassis.getRoles().map((r) => [r.id.toLowerCase(), r as RoleWithBuiltin]));
  const chain: RoleWithBuiltin[] = [];
  const seen = new Set<string>();
  for (let cur = byLower.get(roleKey); cur && !seen.has(cur.id.toLowerCase()); cur = cur.extends ? byLower.get(cur.extends.toLowerCase()) : undefined) {
    seen.add(cur.id.toLowerCase());
    chain.unshift(cur);
  }
  const matchedRole = chain.at(-1);
  const category = matchedRole?.category ?? inferCategory(roleKey);
  const allowSet = new Set<string>();
  const denySet = new Set<string>();
  let hasAllow = false;
  for (const node of chain) {
    if (Array.isArray(node.tools?.allow)) {
      hasAllow = true;
      for (const n of node.tools.allow) if (n.trim()) allowSet.add(n.trim());
    }
    if (Array.isArray(node.tools?.deny)) for (const n of node.tools.deny) if (n.trim()) denySet.add(n.trim());
  }
  const inheritsBuiltinAllow = Boolean(
    matchedRole?.builtin === true ||
    (matchedRole && !Array.isArray(matchedRole.tools?.allow) && chain.some((n) => n.builtin === true)),
  );
  return { roleId: matchedRole?.id || rawRole?.trim() || "coordinator", roleKey, matchedRole, category, allowSet, denySet, hasAllow, inheritsBuiltinAllow };
}

const matchesGrantPattern = (toolName: string, pattern: string): boolean => {
  const pat = pattern.trim();
  return Boolean(pat) && (pat === toolName || (pat.endsWith("*") && pat.length > 1 && toolName.startsWith(pat.slice(0, -1))));
};

function filterToolsForRole(chassis: WorkbenchChassis, rawRole?: string) {
  const policy = resolveRolePolicy(chassis, rawRole);
  const grants = (chassis.getRoleToolGrants?.() ?? []).filter((g) =>
    g.roles.some((r) => r.trim().toLowerCase() === policy.roleKey || r.trim().toLowerCase() === policy.category),
  );
  const tools = chassis.getTools().filter((tool) => {
    const roleMatch = tool.roles.length === 0 || tool.roles.includes(policy.category)
      || (tool.roles as string[]).some((r) => r.toLowerCase() === policy.roleKey);
    if (!roleMatch || policy.denySet.has(tool.name)) return false;
    const grantAllowed = grants.some((g) => g.allow.some((p) => matchesGrantPattern(tool.name, p)));
    return !policy.hasAllow || policy.allowSet.has(tool.name) || policy.inheritsBuiltinAllow || grantAllowed;
  });
  return { policy, tools };
}

function toJsonSchema(params: Record<string, ToolParamSpec> = {}): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [k, spec] of Object.entries(params)) {
    if (!spec || typeof spec !== "object") continue;
    const prop: Record<string, unknown> = { type: spec.type || "string", description: spec.description || "" };
    if (spec.type === "array") prop.items = spec.items && typeof spec.items === "object" ? spec.items : { type: "string" };
    if (spec.type === "object") prop.additionalProperties = true;
    properties[k] = prop;
    if (spec.required === true) required.push(k);
  }
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}), additionalProperties: true };
}

function resolveRemoteBase(req: ReqLike, deps: RouterDeps, pub: Record<string, unknown>): string {
  const host = headerValue(req, "host");
  const rawApi = (deps.getApiBase() || "/api/workbench-v2").replace(/\/+$/, "");
  const apiPath = /^https?:\/\//i.test(rawApi) ? new URL(rawApi).pathname.replace(/\/+$/, "") : rawApi;
  if (host) return `http://${host}${apiPath}/remote`;
  const urls = Array.isArray(pub.candidateUrls) ? pub.candidateUrls : [];
  const lan = pub.lanListening === true && typeof urls[0] === "string" ? urls[0].replace(/\/+$/, "") : "";
  return lan || `${rawApi}/remote`;
}

function formatManifestList(items: unknown): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.map((item) => {
    if (typeof item === "string") return `- ${item}`;
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const title = rec.name ?? rec.title ?? rec.op ?? rec.label ?? rec.package ?? "";
      const detail = rec.summary ?? rec.description ?? rec.package ?? "";
      return title ? `- ${String(title)}${detail && detail !== title ? `: ${String(detail)}` : ""}` : `- ${JSON.stringify(rec)}`;
    }
    return `- ${String(item)}`;
  });
}

function renderSkillMarkdown(req: ReqLike, url: URL | undefined, deps: RouterDeps): string {
  const roleParam = url?.searchParams?.get("role")?.trim() || "coordinator";
  const pub = buildPublicState(deps) as unknown as Record<string, unknown>;
  const base = resolveRemoteBase(req, deps, pub);
  const snap = readBoardSnapshot(deps.chassis, deps.workspaceDir);
  const { policy, tools } = filterToolsForRole(deps.chassis, roleParam);
  const dev = pub.mobileDevice && typeof pub.mobileDevice === "object" ? (pub.mobileDevice as Record<string, unknown>) : undefined;
  const manifest = dev?.manifest && typeof dev.manifest === "object" ? (dev.manifest as Record<string, unknown>) : undefined;

  const lines: string[] = [
    "# DSH 外骨骼工作台 (dsh-exoskeleton) · 远程自描述接入说明书 (skill.md)",
    "",
    `- 工作区：\`${snap.workspaceName}\`（${snap.paused ? "已暂停" : "运行中"}）`,
    `- 远程基址：\`${base}\``,
    `- Streamable HTTP MCP：\`POST ${base}/mcp\`（可用 \`?role=<roleId>\` 指定角色，当前角色：\`${policy.roleId}\`）`,
    "- 鉴权方式：本机回环直连免密钥；跨设备/外部客户端携带 `Authorization: Bearer <token>` 或查询参数 `?token=<token>`。",
    "",
    "## REST 入口",
    `- \`GET ${base}/state?sinceSeq=<n>\`：实时看板快照、增量时间线与移动伴侣状态`,
    `- \`POST ${base}/command\`：自然语言或结构化远程指令（\`text\` / \`directWorker\` / \`tier\` / \`idempotencyKey\`）`,
    `- \`POST ${base}/mobile/{discover,pair,result,artifact}\` & \`GET|POST ${base}/mobile/poll\`：无线移动伴侣发现、配对与长轮询通道`,
    "",
    "## 当前看板快照",
    `- 进行中 ${snap.inProgress}（忙执行器 ${snap.busyWorkers}）｜待验收 ${snap.inReview}｜待办 ${snap.backlog}（暂存 ${snap.held}）｜已完成 ${snap.done}｜待拍板问题 ${snap.questions.length}`,
    "",
    `## 可用工具列表（角色：${policy.roleId}，共 ${tools.length} 个）`,
    ...tools.map((t) => {
      const reqKeys = Object.entries(t.parameters ?? {}).filter(([, v]) => v?.required).map(([k]) => k);
      return `- \`${t.name}\`${reqKeys.length ? `（必填：${reqKeys.join(", ")}）` : ""}：${t.description}`;
    }),
  ];

  if (manifest) {
    lines.push("", "## 无线移动伴侣能力清单");
    if (typeof manifest.name === "string" && manifest.name) lines.push(`- 伴侣名称：${manifest.name}`);
    if (typeof manifest.summary === "string" && manifest.summary) lines.push(`- 能力摘要：${manifest.summary}`);
    if (typeof manifest.skillPath === "string" && manifest.skillPath) lines.push(`- 伴侣 skillPath：\`${manifest.skillPath}\``);
    if (typeof manifest.mcpPath === "string" && manifest.mcpPath) lines.push(`- 伴侣 mcpPath：\`${manifest.mcpPath}\``);
    for (const [heading, raw] of [["### 支持操作 (ops)", manifest.ops], ["### 已存配方 (savedRecipes)", manifest.savedRecipes], ["### 最近应用 (recentApps)", manifest.recentApps]] as const) {
      const formatted = formatManifestList(raw);
      if (formatted.length) lines.push("", heading, ...formatted);
    }
    lines.push("", "> 上下文卫生建议：单步快查可直调 wb_mobile，多步翻页/长链路 UI 操作建议委派轻量隔离角色 worker.errand 执行并只回传结构化摘要，避免原始 UI 树污染主控上下文。");
  }
  return `${lines.join("\n")}\n`;
}

function buildToolCallResult(out: unknown) {
  const rec = out && typeof out === "object" && !Array.isArray(out) ? (out as Record<string, unknown>) : undefined;
  const rawImages = Array.isArray(rec?.images)
    ? rec.images.filter((i): i is { mimeType: string; base64: string } =>
        Boolean(i && typeof i === "object" && typeof (i as { mimeType?: unknown }).mimeType === "string"
          && typeof (i as { base64?: unknown }).base64 === "string" && (i as { base64: string }).base64.length > 0))
    : [];
  if (rawImages.length > 0 && rec) {
    const { images: _dropped, ...cleanRec } = rec;
    const imagesMeta = rawImages.map((i) => ({ mimeType: i.mimeType, bytes: Buffer.byteLength(i.base64, "base64") }));
    return {
      content: [
        { type: "text", text: JSON.stringify({ ...cleanRec, imagesMeta }, null, 2) },
        ...rawImages.map((img) => ({ type: "image", data: img.base64, mimeType: img.mimeType })),
      ],
    };
  }
  return { content: [{ type: "text", text: JSON.stringify(out ?? null, null, 2) }] };
}

export function registerSelfDescribeRoutes(deps: RouterDeps): void {
  deps.chassis.registerRoute?.("/remote/skill.md", (ctx: HttpRouteContext) => {
    const req = ctx.req as ReqLike;
    const res = ctx.res as ResLike;
    const method = String(req?.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") { res.statusCode = 204; res.end?.(); return; }
    if (method !== "GET") { res.setHeader?.("allow", "GET, OPTIONS"); sendJson(res, 405, { ok: false, error: "请求方式不对，请使用 GET。" }); return; }
    const gate = checkSelfDescribeAccess(req, ctx.url, deps.store);
    if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }
    res.statusCode = 200;
    res.setHeader?.("content-type", "text/markdown; charset=utf-8");
    res.setHeader?.("cache-control", "no-store");
    res.end?.(renderSkillMarkdown(req, ctx.url, deps));
  });

  deps.chassis.registerRoute?.("/remote/mcp", async (ctx: HttpRouteContext) => {
    const req = ctx.req as ReqLike;
    const res = ctx.res as ResLike;
    const method = String(req?.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.setHeader?.("access-control-allow-origin", "*");
      res.setHeader?.("access-control-allow-headers", "authorization, content-type");
      res.setHeader?.("access-control-allow-methods", "POST, OPTIONS");
      res.end?.();
      return;
    }
    if (method !== "POST") {
      res.setHeader?.("allow", "POST, OPTIONS");
      sendJson(res, 405, { ok: false, error: "Streamable HTTP MCP 仅支持 POST（OPTIONS 预检）。" });
      return;
    }
    const gate = checkSelfDescribeAccess(req, ctx.url, deps.store);
    if (!gate.ok) { sendJson(res, gate.status, { ok: false, error: gate.message }); return; }

    let rpc: Record<string, unknown>;
    try { rpc = await readJsonBody(req); } catch (err) {
      const msg = err instanceof Error ? err.message : "请求体不是合法 JSON";
      sendJson(res, msg.includes("上限") ? 413 : 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: msg } });
      return;
    }

    const id = rpc.id as string | number | null | undefined;
    const rpcMethod = typeof rpc.method === "string" ? rpc.method : "";
    const params = rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
      ? (rpc.params as Record<string, unknown>) : {};

    if (id === undefined) { res.statusCode = 202; res.setHeader?.("cache-control", "no-store"); res.end?.(); return; }
    if (rpcMethod === "initialize") {
      sendJson(res, 200, {
        jsonrpc: "2.0", id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "dsh-workbench-v2-remote-mcp", version: "0.3.0" } },
      });
      return;
    }
    if (rpcMethod === "ping") { sendJson(res, 200, { jsonrpc: "2.0", id, result: {} }); return; }

    const roleParam = ctx.url?.searchParams?.get("role")?.trim() || "coordinator";
    const { policy, tools } = filterToolsForRole(deps.chassis, roleParam);

    if (rpcMethod === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0", id,
        result: {
          tools: tools.map((t) => ({ name: t.name, description: t.description || t.name, inputSchema: toJsonSchema(t.parameters) })),
          _meta: { role: policy.roleId, workspaceDir: deps.workspaceDir },
        },
      });
      return;
    }
    if (rpcMethod === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name.trim() : "";
      const toolArgs = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>) : {};
      const isQuestionOpen = toolName === "wb_ticket" && (toolArgs.action === "open_question" || toolArgs.action === "defer");
      const target = tools.find((t) => t.name === toolName)
        ?? (isQuestionOpen ? deps.chassis.getTools().find((t) => t.name === "wb_ticket") : undefined);
      if (!target) {
        sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: `Tool "${toolName}" is not available to role "${policy.roleId}"` } });
        return;
      }
      try {
        const out = await target.execute(toolArgs, {
          actor: "remote-mcp", role: policy.category, roleId: policy.matchedRole?.id || policy.roleId, workspaceDir: deps.workspaceDir,
        });
        sendJson(res, 200, { jsonrpc: "2.0", id, result: buildToolCallResult(out) });
      } catch (err) {
        sendJson(res, 200, {
          jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] },
        });
      }
      return;
    }
    sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${rpcMethod}` } });
  });
}
