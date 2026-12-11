/**
 * 宿主焊点体检（doctor）——独立纯模块，供 `node scripts/wb.mjs doctor` 与单测共用。
 *
 * 工作台不是独立宿主，而是焊在 DSH 上的 7 个接缝。DSH 升级时最先坏的永远是接缝，
 * 且报错往往长得像业务 bug。这个模块把「怎么知道自己脱焊了」做成一批可机械判定的
 * 检查项，每条都指向 docs/HOST-SEAMS.md 里的焊点编号与修法，让 Agent 排障不用靠猜。
 *
 * 判定口径：PASS 就绪 / WARN 可用但降级（例如某零件被人类在设置页停用）/ FAIL 已脱焊。
 * 只要有 1 条 FAIL，整份体检即 ok=false，CLI 退出码 1。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 底板标配的 16 个零耦合零件；少一个就说明装载层的清单被改坏了。 */
export const EXPECTED_PARTS = [
  "worktree-isolation",
  "python-runtime",
  "knowledge-vault",
  "temporal-pulse",
  "role-confinement",
  "blueprint-board",
  "blackbox-qa",
  "session-orchestrator",
  "dropin-parts",
  "execution-guard",
  "overlay-drawer",
  "virtual-cursors",
  "external-router",
  "client-bridge",
  "host-reloader",
  "remote-commander",
];

/** 与 docs/HOST-SEAMS.md 一一对应的 7 个宿主焊点。 */
export const HOST_SEAMS = [
  { seam: 1, key: "ctx.on(\"tools/post-execute\")", name: "工具回执后注入" },
  { seam: 2, key: "ctx.inject([\"sessionController\"])", name: "会话创建 / 投递 / 取消" },
  { seam: 3, key: "ctx.on(\"agent/created\") + agent.tools.restrict", name: "角色物理权限封闭" },
  { seam: 4, key: "ctx.inject([\"webServer\"])", name: "HTTP 路由挂载与端口广播" },
  { seam: 5, key: "ctx.inject([\"llm\"])", name: "外部模型桥接与实时审批透传" },
  { seam: 6, key: "ctx.inject([\"systemPrompt\"])", name: "角色提示词冻结注入" },
  { seam: 7, key: "shell.overlay & settings.section", name: "前端叠层与设置页面板" },
];

const STATUS_FAIL = "FAIL";
const STATUS_WARN = "WARN";
const STATUS_PASS = "PASS";

function readText(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function defaultEndpointFile(homeDir = homedir()) {
  const explicitHome = process.env.DSH_WORKBENCH_HOME?.trim();
  if (explicitHome) return join(resolve(explicitHome), "runtime-endpoint.json");
  const dshRoot = process.env.DSH_HOME?.trim() ? resolve(process.env.DSH_HOME.trim()) : join(homeDir, ".dsh");
  return join(dshRoot, "workbench-v2", "runtime-endpoint.json");
}

/** 端点解析不抛错：doctor 的职责是把「没跑起来」如实报成 FAIL，而不是自己崩掉。 */
export function resolveEndpointFor(options = {}) {
  const explicitApi = typeof options.apiBase === "string" ? options.apiBase.trim() : "";
  if (explicitApi) return { apiBase: explicitApi.replace(/\/+$/, ""), source: "flag", file: null };

  const file = options.endpointFile ? resolve(String(options.endpointFile)) : defaultEndpointFile(options.homeDir ?? homedir());
  if (!existsSync(file)) return { apiBase: undefined, source: "missing", file };
  try {
    const parsed = JSON.parse(readText(file) ?? "{}");
    const apiBase = typeof parsed?.apiBase === "string" ? parsed.apiBase.trim() : "";
    if (!apiBase) return { apiBase: undefined, source: "invalid", file };
    return { apiBase: apiBase.replace(/\/+$/, ""), source: "file", file };
  } catch {
    return { apiBase: undefined, source: "invalid", file };
  }
}

function resolvePkgRootForDoctor(workspaceDir, explicitPkgRoot) {
  if (typeof explicitPkgRoot === "string" && explicitPkgRoot.trim()) return resolve(explicitPkgRoot.trim());
  if (existsSync(join(workspaceDir, "loader", "index.js"))) return workspaceDir;
  let cur = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(cur, "loader", "index.js"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return workspaceDir;
}

async function probeJson(apiBase, path, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${apiBase}${path}`, { headers: { "x-workbench-client": "1" }, signal: controller.signal });
    const text = await res.text();
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    return { httpOk: res.ok, status: res.status, body };
  } catch (error) {
    return { httpOk: false, status: 0, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 跑一次完整体检。
 * @param {{ workspaceDir?: string, apiBase?: string, endpointFile?: string, homeDir?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, checks: Array<{ id: string, seam: number, status: string, detail: string }> }>}
 */
export async function runDoctor(options = {}) {
  const workspaceDir = resolve(String(options.workspaceDir ?? process.cwd()));
  const pkgRoot = resolvePkgRootForDoctor(workspaceDir, options.pkgRoot);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 2500;
  const checks = [];
  const add = (id, seam, status, detail) => checks.push({ id, seam, status, detail });

  // 焊点 4：端点广播文件
  const endpoint = resolveEndpointFor(options);
  if (endpoint.source === "missing") {
    add("endpoint-file", 4, STATUS_FAIL, `未找到 ${endpoint.file}，DSH 未启动或工作台插件未挂载`);
  } else if (endpoint.source === "invalid") {
    add("endpoint-file", 4, STATUS_FAIL, `${endpoint.file} 存在但缺少合法 apiBase，端口广播可能被截断`);
  } else {
    add("endpoint-file", 4, STATUS_PASS, endpoint.file ? `${endpoint.file} → ${endpoint.apiBase}` : `使用显式端点 ${endpoint.apiBase}`);
  }

  let config;
  let parts;

  if (endpoint.apiBase) {
    const probes = [
      { id: "http-config", path: "/config", label: "GET /config" },
      { id: "http-state", path: "/state", label: "GET /state" },
      { id: "http-parts", path: "/parts", label: "GET /parts" },
      { id: "http-manual", path: "/manual", label: "GET /manual" },
    ];
    for (const probe of probes) {
      const result = await probeJson(endpoint.apiBase, probe.path, timeoutMs);
      if (result.httpOk && result.body !== undefined) {
        add(probe.id, 4, STATUS_PASS, `${probe.label} → 200`);
        if (probe.path === "/config") config = result.body;
        if (probe.path === "/parts") parts = result.body;
      } else if (result.status === 0) {
        add(probe.id, 4, STATUS_FAIL, `${probe.label} 无法连通（${result.error}）：确认 DSH 在跑、端口未变`);
      } else {
        add(probe.id, 4, STATUS_FAIL, `${probe.label} → HTTP ${result.status}，路由未挂载或内核版本错配`);
      }
    }
  } else {
    for (const id of ["http-config", "http-state", "http-parts", "http-manual"]) {
      add(id, 4, STATUS_FAIL, "无可用端点，跳过探测（先修 endpoint-file）");
    }
  }

  // 焊点 2：会话控制器
  if (config === undefined) {
    add("session-controller", 2, STATUS_FAIL, "读不到 /config，无法确认会话控制器就绪");
  } else if (config.sessionControllerReady === true) {
    add("session-controller", 2, STATUS_PASS, "sessionControllerReady = true");
  } else {
    add("session-controller", 2, STATUS_FAIL, "sessionControllerReady = false：派单/投递链路会整体失效");
  }

  // 焊点 5：模型桥
  if (config === undefined) {
    add("llm-adapter", 5, STATUS_FAIL, "读不到 /config，无法确认 llm.registerAdapter 就绪");
  } else if (config.llmReady === true) {
    add("llm-adapter", 5, STATUS_PASS, "llmReady = true");
  } else {
    add("llm-adapter", 5, STATUS_FAIL, "llmReady = false：外部 ACP 模型桥与审批透传不可用");
  }

  // 焊点 4：14 零件清单
  if (!Array.isArray(parts)) {
    add("parts-complete", 4, STATUS_FAIL, "读不到 /parts，无法核对零件清单");
  } else {
    const listed = new Set(parts.map((part) => (typeof part?.id === "string" ? part.id : "")));
    const missing = EXPECTED_PARTS.filter((id) => !listed.has(id));
    const disabled = Array.isArray(config?.disabledParts)
      ? config.disabledParts.filter((id) => EXPECTED_PARTS.includes(id))
      : [];
    const notReady = parts.filter((part) => part?.status === "not-ready").map((part) => part.id);
    if (missing.length > 0) {
      add("parts-complete", 4, STATUS_FAIL, `缺少零件：${missing.join("、")}（装载层清单被改坏）`);
    } else if (disabled.length > 0 || notReady.length > 0) {
      const notes = [
        disabled.length > 0 ? `被停用：${disabled.join("、")}` : "",
        notReady.length > 0 ? `未就绪：${notReady.join("、")}` : "",
      ].filter(Boolean).join("；");
      add("parts-complete", 4, STATUS_WARN, `${EXPECTED_PARTS.length} 个零件齐全，其中 ${notes}`);
    } else {
      add("parts-complete", 4, STATUS_PASS, `${EXPECTED_PARTS.length} 个零件全部就位`);
    }
  }

  // 焊点 4：静态外壳新鲜度（99% 场景无需重启；需要时由工作台自己等空闲后静默更新）
  if (config === undefined) {
    add("shell-freshness", 4, STATUS_FAIL, "读不到 /config，无法确认静态外壳是否已是最新");
  } else if (config.shellDirty === true) {
    add(
      "shell-freshness",
      4,
      STATUS_WARN,
      "静态外壳已变更但进程仍在跑旧壳：让工作台在双空闲后静默自更新即可，不要手工强杀进程",
    );
  } else {
    add("shell-freshness", 4, STATUS_PASS, "静态外壳与磁盘一致（shellDirty=false）");
  }

  // 焊点 1 / 6：静态外壳里的注入标记
  const loaderFile = join(pkgRoot, "loader", "index.js");
  const loaderSource = readText(loaderFile);
  if (loaderSource === undefined) {
    add("loader-sync-pulse", 1, STATUS_FAIL, `缺少 ${loaderFile}`);
    add("loader-system-prompt", 6, STATUS_FAIL, `缺少 ${loaderFile}`);
  } else {
    const hasPulseSource = /kind:\s*["']workbench-sync-pulse["']/.test(loaderSource) && /form:\s*["']notice["']/.test(loaderSource);
    if (hasPulseSource) {
      add("loader-sync-pulse", 1, STATUS_PASS, "已带 workbench-sync-pulse v4 source 标记（kind + form）");
    } else {
      add("loader-sync-pulse", 1, STATUS_FAIL, "缺少 v4 source 标记：会话注入会抛 SessionFormatError / reading 'kind'");
    }
    if (/systemPrompt/.test(loaderSource) && /\.section\s*\(/.test(loaderSource)) {
      add("loader-system-prompt", 6, STATUS_PASS, "已调用 systemPrompt.section 做会话级冻结注入");
    } else {
      add("loader-system-prompt", 6, STATUS_FAIL, "缺少 systemPrompt.section 调用：角色提示词不会冻结注入");
    }
  }

  // 焊点 3：角色封闭零件
  const confinementEntry = join(pkgRoot, "parts", "role-confinement", "index.ts");
  if (existsSync(confinementEntry)) {
    add("role-confinement", 3, STATUS_PASS, "parts/role-confinement/index.ts 就位");
  } else {
    add("role-confinement", 3, STATUS_FAIL, "缺少 parts/role-confinement/index.ts：工具越权封闭失效");
  }

  // 焊点 7 与内核指针
  const clientEntry = join(pkgRoot, "client", "index.js");
  const clientSource = readText(clientEntry);
  if (clientSource === undefined) {
    add("client-overlay", 7, STATUS_FAIL, "缺少 client/index.js：跑一次 npm run build");
  } else {
    const hasLegacyRoot = /\.dsh-wb-root\{[^}]*inset:\s*0/.test(clientSource) || /2147483000/.test(clientSource);
    const hasIsolatedRoot = /\.dsh-wb-root\{[^}]*width:\s*0;\s*height:\s*0/.test(clientSource) && /Z_BASE\s*=\s*(?:8\d{2}|9[0-4]\d)/.test(clientSource);
    if (hasLegacyRoot || !hasIsolatedRoot) {
      add(
        "client-overlay",
        7,
        STATUS_FAIL,
        "client/index.js 仍使用全屏 inset:0 根层或超高层级 z-index（可能遮挡宿主弹窗并撞击其他 shell.overlay 插件）：重跑 npm run build",
      );
    } else {
      add("client-overlay", 7, STATUS_PASS, "client/index.js 存在且已启用零占地根层与弹窗安全 z-index");
    }
  }

  const activePointer = join(pkgRoot, "dist", "active.json");
  const prebuiltKernel = join(pkgRoot, "dist", "kernel.mjs");
  const kernelReady = existsSync(activePointer) || existsSync(prebuiltKernel);
  add(
    "active-kernel",
    4,
    kernelReady ? STATUS_PASS : STATUS_FAIL,
    existsSync(activePointer)
      ? "dist/active.json 存在"
      : existsSync(prebuiltKernel)
        ? "预置内核 dist/kernel.mjs 就位"
        : "缺少 dist/active.json 与 dist/kernel.mjs：请先跑 npm run build",
  );

  return { ok: checks.every((check) => check.status !== STATUS_FAIL), checks };
}

export function formatDoctorReport(result) {
  const lines = ["DSH 外骨骼工作台宿主焊点体检（doctor）", ""];
  for (const check of result.checks) {
    const tag = check.status === STATUS_PASS ? "[PASS]" : check.status === STATUS_WARN ? "[WARN]" : "[FAIL]";
    lines.push(`${tag} ${check.id} · 焊点 ${check.seam} — ${check.detail}`);
  }
  lines.push("");
  lines.push(
    result.ok
      ? "结论：焊点全部就位（WARN 表示可用但降级，不影响运行）"
      : "结论：存在脱焊点，请对照 docs/HOST-SEAMS.md 对应编号修复后重跑",
  );
  lines.push("对照文档：docs/HOST-SEAMS.md");
  return lines.join("\n");
}
