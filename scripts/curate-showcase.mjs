/**
 * 开源示范工程脱敏固化脚本。
 *
 * 一座「能给自己当教科书」的仓库，靠的不是事后补写文档，而是把真实研发历程原样冻结进
 * 版本库：`.workbench/blueprint.json`（活蓝图）、`.workbench/preview/`（定稿原型）与
 * `.workbench/tickets/done/`（已完成切片与 QA 报告）随仓库一起版本化保存。
 *
 * 但真值里混着本机绝对路径这类一次性痕迹——它们对读者毫无意义，却会把作者机器的用户名
 * 与目录结构永久写进公开历史。人工逐个改写既慢又会漏，所以交给确定性程序机械装配：
 * 一次扫描，把工作区路径替换成 `<workspace>`、把用户主目录替换成 `~`，并把 `.gitignore`
 * 收成精准分层规则，让「哪些是活体示范、哪些是瞬态运行态」由忽略规则本身结构化决定。
 *
 * 用法：
 *   node scripts/curate-showcase.mjs [--dry-run] [--workspace <dir>]
 *
 * 也可作为纯函数被单测调用：
 *   import { curateWorkbenchShowcase } from "../scripts/curate-showcase.mjs";
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WORKSPACE_PLACEHOLDER = "<workspace>";
export const HOME_PLACEHOLDER = "~";

/**
 * 精准分层忽略规则：先整体排除瞬态运行态，再只把「活体示范」的核心真值放行回来。
 * 顺序即语义——git 的最后一条匹配规则生效，所以放行紧跟排除。
 */
export const SHOWCASE_GITIGNORE = [
  "# 瞬态运行态：只与单机当前一次运行绑定，永不入库（保留预置稳定内核供零编译安装）",
  "node_modules/",
  "dist/*",
  "!dist/kernel.mjs",
  "!dist/boot.py",
  "!dist/contracts.js",
  ".worktrees/",
  "*.log",
  "*.tmp",
  "",
  "# .workbench 默认整体排除，只放行构成「活体示范」的核心真值",
  ".workbench/*",
  "!.workbench/blueprint.json",
  "!.workbench/preview/",
  "!.workbench/tickets/",
  "",
  "# 工单只看已完成切片；各目录下的 evidence/ 是 QA 本地取证（截图 / 端口报告），永不入库",
  ".workbench/tickets/*",
  "!.workbench/tickets/done/",
  ".workbench/tickets/done/*/evidence/",
  "",
].join("\n");

const TEXT_EXTENSIONS = [".json", ".md"];

/** 匹配 `C:\Users\<name>` / `C:/Users/<name>` / `/Users/<name>` / `/home/<name>`，兼容 JSON 双反斜杠转义。 */
const WINDOWS_HOME_PREFIX = /[A-Za-z]:(?:\\{1,2}|\/{1,2})Users(?:\\{1,2}|\/{1,2})[^\\/\s"'<>]+/g;
const WINDOWS_HOME_BARE = /[A-Za-z]:(?:\\{1,2}|\/{1,2})Users(?![\\/\w])/g;
const POSIX_HOME_PREFIX = /\/(?:Users|home)(?:\/{1,2})[^\\/\s"'<>]+/g;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 同一段绝对路径在文本里有四种写法：原生、正斜杠、JSON 双反斜杠转义、以及正斜杠转义。
 * 长的先替换，避免转义形式被当成两条单反斜杠路径而拼出半个占位符。
 */
function pathVariants(absolutePath) {
  const native = String(absolutePath ?? "");
  if (!native) return [];
  const posix = native.replaceAll("\\", "/");
  const escaped = native.replaceAll("\\", "\\\\");
  const escapedPosix = posix.replaceAll("\\", "\\\\");
  return Array.from(new Set([escaped, escapedPosix, native, posix]))
    .filter((variant) => variant.length > 3)
    .sort((left, right) => right.length - left.length);
}

export function buildSanitizerContext(workspaceDir, homeDir = homedir()) {
  const workspace = String(workspaceDir ?? "").trim();
  const home = String(homeDir ?? "").trim();
  return {
    workspaceDir: workspace,
    homeDir: home,
    workspaceVariants: pathVariants(workspace),
    homeVariants: pathVariants(home),
  };
}

/**
 * 单段文本脱敏：先替换当前工作区路径（最长、最具体），再替换主目录，最后兜住
 * 任意 `C:\Users\<name>` / `/Users/<name>` / `/home/<name>` 形态。
 * 只做字符串替换，不解析外层格式——因此对 .md 与 .json 一视同仁。
 */
export function sanitizeShowcaseText(text, context) {
  let output = String(text ?? "");
  let replacements = 0;

  const substitute = (needle, placeholder) => {
    if (!needle) return;
    const pattern = new RegExp(escapeRegExp(needle), "gi");
    output = output.replace(pattern, () => {
      replacements += 1;
      return placeholder;
    });
  };

  for (const variant of context?.workspaceVariants ?? []) substitute(variant, WORKSPACE_PLACEHOLDER);
  for (const variant of context?.homeVariants ?? []) substitute(variant, HOME_PLACEHOLDER);
  for (const pattern of [WINDOWS_HOME_PREFIX, WINDOWS_HOME_BARE, POSIX_HOME_PREFIX]) {
    output = output.replace(pattern, () => {
      replacements += 1;
      return HOME_PLACEHOLDER;
    });
  }

  return { text: output, replacements };
}

function readTextFile(file) {
  try {
    return statSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isTextAsset(file) {
  const lower = file.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function walkTextAssets(dir) {
  const found = [];
  for (const name of safeReaddir(dir).sort()) {
    const path = join(dir, name);
    if (isDirectory(path)) found.push(...walkTextAssets(path));
    else if (isTextAsset(name)) found.push(path);
  }
  return found;
}

function isValidJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** 待固化清单：定稿活蓝图、原型版本表，以及 done/ 下全部已完成切片的文本资产。 */
export function listShowcaseFiles(workbenchDir) {
  const targets = [];
  const blueprint = join(workbenchDir, "blueprint.json");
  if (existsSync(blueprint)) targets.push(blueprint);
  const versions = join(workbenchDir, "preview", "versions.json");
  if (existsSync(versions)) targets.push(versions);

  const doneRoot = join(workbenchDir, "tickets", "done");
  for (const ticketId of safeReaddir(doneRoot).sort()) {
    const ticketDir = join(doneRoot, ticketId);
    if (isDirectory(ticketDir)) targets.push(...walkTextAssets(ticketDir));
  }
  return targets;
}

/**
 * 机械装配一次脱敏固化，返回可核对的结构化摘要（不依赖控制台输出）。
 *
 * @param {string} workspaceDir 目标工作区根目录
 * @param {{ dryRun?: boolean, gitignore?: boolean, homeDir?: string }} [options]
 */
export function curateWorkbenchShowcase(workspaceDir, options = {}) {
  const root = resolve(String(workspaceDir ?? process.cwd()));
  const workbenchDir = join(root, ".workbench");
  const context = buildSanitizerContext(root, options.homeDir ?? homedir());
  const dryRun = options.dryRun === true;

  const summary = {
    workspaceDir: root,
    workbenchDir,
    gitignorePath: join(root, ".gitignore"),
    gitignoreChanged: false,
    filesScanned: 0,
    filesChanged: 0,
    replacements: 0,
    changedFiles: [],
    blockedFiles: [],
    dryRun,
  };

  if (options.gitignore !== false) {
    const before = (readTextFile(summary.gitignorePath) ?? "").replace(/\r\n/g, "\n");
    if (before !== SHOWCASE_GITIGNORE) {
      summary.gitignoreChanged = true;
      if (!dryRun) writeFileSync(summary.gitignorePath, SHOWCASE_GITIGNORE, "utf8");
    }
  }

  for (const file of listShowcaseFiles(workbenchDir)) {
    const source = readTextFile(file);
    if (source === undefined) continue;
    summary.filesScanned += 1;

    const { text, replacements } = sanitizeShowcaseText(source, context);
    if (text === source) continue;

    // 双保险：原本合法的 JSON 脱敏后必须仍合法，否则宁可不动也绝不产出半截文件。
    const lower = file.toLowerCase();
    if (lower.endsWith(".json") && isValidJson(source) && !isValidJson(text)) {
      summary.blockedFiles.push(relative(root, file).replaceAll("\\", "/"));
      continue;
    }

    summary.filesChanged += 1;
    summary.replacements += replacements;
    summary.changedFiles.push(relative(root, file).replaceAll("\\", "/"));
    if (!dryRun) writeFileSync(file, text, "utf8");
  }

  return summary;
}

export function formatCurationReport(summary) {
  const gitignoreNote = summary.gitignoreChanged
    ? (summary.dryRun ? "将更新为精准分层规则（预览未写入）" : "已更新为精准分层规则")
    : "已是最新";
  const lines = [
    `▸ 工作区：${summary.workspaceDir}`,
    `▸ .gitignore：${gitignoreNote}`,
    `▸ 扫描文本资产：${summary.filesScanned} 个；改写 ${summary.filesChanged} 个；共替换隐私路径 ${summary.replacements} 处`,
  ];
  if (summary.changedFiles.length > 0) {
    lines.push(`▸ 涉及文件：${summary.changedFiles.join("、")}`);
  }
  if (summary.blockedFiles.length > 0) {
    lines.push(`▸ 跳过（脱敏后 JSON 会损坏，需人工复核）：${summary.blockedFiles.join("、")}`);
  }
  if (summary.dryRun) lines.push("▸ 预览模式：未写入磁盘");
  return lines.join("\n");
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (path) => resolve(path).replaceAll("\\", "/").toLowerCase();
  try {
    return normalize(entry) === normalize(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const workspaceIndex = argv.findIndex((arg) => arg === "--workspace");
  const workspaceArg = workspaceIndex >= 0 ? argv[workspaceIndex + 1] : undefined;
  const summary = curateWorkbenchShowcase(workspaceArg ?? process.cwd(), { dryRun });
  console.log(formatCurationReport(summary));
  if (summary.blockedFiles.length > 0) process.exitCode = 1;
}
