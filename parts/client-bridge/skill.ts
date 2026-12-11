/** 受管门铃 SKILL.md 的生成、托管指纹校验与技能目录体检。 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const MANAGED_VERSION = 1;
export const MANAGED_PREFIX = "dsh-workbench-v2:managed";
const MARKER_SOURCE = `<!--\\s*${MANAGED_PREFIX}\\s+v=(\\d+)\\s+sha256=([0-9a-f]{64})\\s*-->`;
const MARKER_RE = new RegExp(MARKER_SOURCE);
const MARKER_LINE_INDEX = 4; // 紧跟 YAML frontmatter 之后

export type ManagedStatus = "unlinked" | "linked" | "modified";

export interface SkillFiles {
  skill: boolean;
  script: boolean;
}

export interface SkillDirInspection {
  status: ManagedStatus;
  managed: boolean;
  version?: number;
  files: SkillFiles;
  /** 托管目录里非本工作台写入的条目（用户私货）。 */
  extras: string[];
  reason: string;
}

const SKILL_HEAD = [
  "---",
  "name: dsh-workbench",
  "description: 用 dsh-workbench 接管当前项目，接入 DSH 外骨骼工作台 (dsh-exoskeleton)：绑定工作区、对齐沙盘与活蓝图、派单，并后台监听人类反馈与 QA 验收。",
  "---",
];

const SKILL_BODY = [
  "",
  "# 门铃 · 四步接管本项目",
  "用户在外部客户端提到工作台 / 工程编排 / 多代理拆单时，按顺序走完（命令均在本技能目录下执行）：",
  "1. 绑定：`node scripts/wb.mjs bind --workspace <当前工程绝对路径>`，以 external 主控身份接住当前工程",
  "2. 对齐：`node scripts/wb.mjs status` 读回沙盘与活蓝图；需要落定终态时再 `node scripts/wb.mjs plan commit --id <章节id> --title <标题>`",
  "3. 派单：小改 `node scripts/wb.mjs quick <标题> <目标>`；大工程 `node scripts/wb.mjs dispatch <章节id> --hold` 后 `release` 开闸",
  "4. 接住：`node scripts/wb.mjs watch --workspace <dir>` 后台挂起，仅在里程碑完成 / 异常 / 人类拍板时唤醒",
  "严禁：不要改客户端安装目录、二进制、登录态或全局规则文件；只通过 wb.mjs 与本工作台对话。",
  "其余细节 `node scripts/wb.mjs status` 自取；活说明书见工作台「📖 活说明书」面板（GET /api/workbench-v2/manual）。",
  "与本工程无关的日常话题请忽略本技能（休眠态 0 上下文占用）。",
];

export const normalise = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** 不含托管标记的门铃正文；指纹就是它的 sha256。 */
export function skillBody(): string {
  return [...SKILL_HEAD, ...SKILL_BODY].join("\n") + "\n";
}

/** 实际落盘的 SKILL.md：frontmatter 之后插入一行带版本与哈希的托管标记。 */
export function renderSkillMarkdown(): string {
  const lines = [...SKILL_HEAD, ...SKILL_BODY];
  lines.splice(MARKER_LINE_INDEX, 0, `<!-- ${MANAGED_PREFIX} v=${MANAGED_VERSION} sha256=${sha256(skillBody())} -->`);
  return lines.join("\n") + "\n";
}

/** 落盘门铃的总行数（不含结尾换行产生的空串）。 */
export function skillLineCount(): number {
  return renderSkillMarkdown().split("\n").length - 1;
}

export const skillFilePath = (skillDir: string): string => join(skillDir, "SKILL.md");
export const scriptFilePath = (skillDir: string): string => join(skillDir, "scripts", "wb.mjs");

function readMarker(raw: string): { version: number; hash: string; body: string } | null {
  const lines = normalise(raw).split("\n");
  const index = lines.findIndex((line) => MARKER_RE.test(line));
  if (index < 0) return null;
  const match = lines[index].match(MARKER_RE)!;
  return {
    version: Number(match[1]),
    hash: match[2],
    body: [...lines.slice(0, index), ...lines.slice(index + 1)].join("\n"),
  };
}

/** 列出技能目录中除两样受管文件之外的所有条目（最多 3 层）。 */
export function listExtras(skillDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number): void => {
    if (depth > 3) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (rel === "SKILL.md" || rel === "scripts/wb.mjs" || rel === "scripts/doctor.mjs") continue;
      const full = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (rel !== "scripts") out.push(`${rel}/`);
        walk(full, rel, depth + 1);
      } else {
        out.push(rel);
      }
    }
  };
  walk(skillDir, "", 0);
  return out.sort();
}

/** 只读体检一个技能目录：未接入 / 已接入（指纹通过）/ 被手工修改。 */
export function inspectSkillDir(skillDir: string): SkillDirInspection {
  const files: SkillFiles = { skill: existsSync(skillFilePath(skillDir)), script: existsSync(scriptFilePath(skillDir)) };
  if (!files.skill) {
    return {
      status: "unlinked",
      managed: false,
      files,
      extras: existsSync(skillDir) ? listExtras(skillDir) : [],
      reason: "尚未接入（技能目录中没有 SKILL.md）",
    };
  }

  let raw = "";
  try {
    raw = readFileSync(skillFilePath(skillDir), "utf8");
  } catch {
    return { status: "modified", managed: false, files, extras: [], reason: "SKILL.md 存在但无法读取" };
  }
  const marker = readMarker(raw);
  if (!marker) {
    return {
      status: "modified",
      managed: false,
      files,
      extras: listExtras(skillDir),
      reason: "缺少托管指纹标记：这可能是你亲手写的技能，绝不覆盖",
    };
  }
  if (sha256(marker.body) !== marker.hash) {
    return {
      status: "modified",
      managed: true,
      version: marker.version,
      files,
      extras: listExtras(skillDir),
      reason: "托管哈希不匹配：SKILL.md 被手工修改过，绝不覆盖",
    };
  }
  const extras = listExtras(skillDir);
  return {
    status: "linked",
    managed: true,
    version: marker.version,
    files,
    extras,
    reason: extras.length > 0 ? `已接入，但目录内还有 ${extras.length} 个非托管条目` : "已接入（托管指纹校验通过）",
  };
}
