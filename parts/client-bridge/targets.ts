/** 外部客户端技能目标探测 + 受管门铃发放/收回。 */
import { copyFileSync, existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertSafeSkillDir, homeOf, resolveCustomDir, resolvePkgRoot, type PathOptions } from "./paths.ts";
import {
  inspectSkillDir,
  renderSkillMarkdown,
  scriptFilePath,
  sha256,
  skillBody,
  skillFilePath,
  skillLineCount,
  type ManagedStatus,
} from "./skill.ts";

export * from "./paths.ts";
export * from "./skill.ts";

export const BRIDGE_WAKE_PROMPT = "用 dsh-workbench 接管当前项目并开启后台监听";

export type BridgeTargetStatus = ManagedStatus;

export interface BridgeTargetSpec {
  id: string;
  name: string;
  actor: string;
  /** 相对用户主目录的存在性探测路径；命中任一条即视为已安装。 */
  detect: string[];
  /** 相对用户主目录的技能目录（可空）。 */
  homeSkillDir?: string;
  /** 相对工作区的技能目录（可空）。 */
  workspaceSkillDir?: string;
  alwaysDetected?: boolean;
  /** 由调用方显式提供目录（自定义目标）。 */
  custom?: boolean;
}

export interface BridgeTargetOptions extends PathOptions {
  targetId?: string;
  force?: boolean;
}

export interface BridgeTargetReport {
  id: string;
  name: string;
  actor: string;
  detected: boolean;
  skillDir: string;
  status: BridgeTargetStatus;
  managed: boolean;
  version?: number;
  files: { skill: boolean; script: boolean };
  extras: string[];
  reason: string;
}

export interface BridgeOpResult {
  ok: boolean;
  action: "link" | "unlink";
  status: BridgeTargetStatus;
  target: BridgeTargetReport;
  written: string[];
  removed: string[];
  retained: string[];
  message: string;
}

export const BRIDGE_TARGETS: BridgeTargetSpec[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    actor: "external:antigravity",
    detect: [".gemini/antigravity", ".gemini/config"],
    homeSkillDir: ".gemini/config/skills/dsh-workbench",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    actor: "external:claude-code",
    detect: [".claude"],
    homeSkillDir: ".claude/skills/dsh-workbench",
  },
  {
    id: "codex-cli",
    name: "Codex CLI",
    actor: "external:codex",
    detect: [".codex"],
    homeSkillDir: ".codex/skills/dsh-workbench",
  },
  {
    id: "opencode",
    name: "OpenCode",
    actor: "external:opencode",
    detect: [".config/opencode"],
    homeSkillDir: ".config/opencode/skills/dsh-workbench",
  },
  {
    id: "workspace-agents",
    name: "当前工程通用 (.agents/skills)",
    actor: "external:client",
    detect: [],
    workspaceSkillDir: ".agents/skills/dsh-workbench",
    alwaysDetected: true,
  },
];

export const CUSTOM_TARGET: BridgeTargetSpec = {
  id: "custom",
  name: "自定义技能目录",
  actor: "external:client",
  detect: [],
  custom: true,
};

export function skillDirOf(spec: BridgeTargetSpec, opts: BridgeTargetOptions): string {
  if (spec.custom) return resolveCustomDir(opts);
  if (spec.workspaceSkillDir) return resolve(join(opts.workspaceDir, spec.workspaceSkillDir));
  if (spec.homeSkillDir) return resolve(join(homeOf(opts), spec.homeSkillDir));
  return resolve(opts.workspaceDir);
}

function isDetected(spec: BridgeTargetSpec, opts: BridgeTargetOptions): boolean {
  if (spec.alwaysDetected || spec.custom) return true;
  const home = homeOf(opts);
  return spec.detect.some((rel) => existsSync(join(home, ...rel.split("/"))));
}

export function listTargetSpecs(opts: BridgeTargetOptions): BridgeTargetSpec[] {
  const specs = [...BRIDGE_TARGETS];
  if ((opts.customDir ?? "").trim()) specs.push(CUSTOM_TARGET);
  return specs;
}

export function resolveTargetSpec(targetId: string, opts: BridgeTargetOptions): BridgeTargetSpec {
  const id = targetId.trim();
  if (id === CUSTOM_TARGET.id) return CUSTOM_TARGET;
  const found = BRIDGE_TARGETS.find((spec) => spec.id === id);
  if (found) return found;
  const known = BRIDGE_TARGETS.map((spec) => spec.id).concat("custom").join(" | ");
  throw new Error(`未知的外部客户端目标 targetId="${id}"；可选：${known}`);
}

function inspectOne(spec: BridgeTargetSpec, opts: BridgeTargetOptions): BridgeTargetReport {
  const skillDir = skillDirOf(spec, opts);
  return {
    id: spec.id,
    name: spec.name,
    actor: spec.actor,
    detected: isDetected(spec, opts),
    skillDir,
    ...inspectSkillDir(skillDir),
  };
}

/** 探测全部标准目标（给了 customDir 时附带自定义目标）。纯只读，不写盘。 */
export function inspectTargets(opts: BridgeTargetOptions): BridgeTargetReport[] {
  return listTargetSpecs(opts).map((spec) => inspectOne(spec, opts));
}

export function inspectTarget(targetId: string, opts: BridgeTargetOptions): BridgeTargetReport {
  return inspectOne(resolveTargetSpec(targetId, opts), opts);
}

/** 发放触手：写入受管门铃 + wb.mjs 副本；遇到非托管内容且未 force 时拒绝覆盖。 */
export function linkTarget(opts: BridgeTargetOptions & { targetId: string }): BridgeOpResult {
  const spec = resolveTargetSpec(opts.targetId, opts);
  const before = inspectOne(spec, opts);
  assertSafeSkillDir(before.skillDir, opts);

  if (before.status === "modified" && opts.force !== true) {
    return {
      ok: false,
      action: "link",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `「${before.name}」技能目录里有非托管内容（${before.reason}）；为避免覆盖你的心血已停手。确认可覆盖后加 force=true 重试。目录：${before.skillDir}`,
    };
  }

  const scriptSource = join(resolvePkgRoot(opts), "scripts", "wb.mjs");
  if (!existsSync(scriptSource)) {
    return {
      ok: false,
      action: "link",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `未找到可拷贝的桥接脚本：${scriptSource}。请确认 pkgRoot 指向含 scripts/wb.mjs 的安装目录。`,
    };
  }

  const targetSkillPath = skillFilePath(before.skillDir);
  const targetScriptPath = scriptFilePath(before.skillDir);
  const doctorSource = join(resolvePkgRoot(opts), "scripts", "doctor.mjs");
  const targetDoctorPath = join(before.skillDir, "scripts", "doctor.mjs");
  const written = [targetSkillPath, targetScriptPath];
  try {
    mkdirSync(join(before.skillDir, "scripts"), { recursive: true });
    writeFileSync(targetSkillPath, renderSkillMarkdown(), "utf8");
    copyFileSync(scriptSource, targetScriptPath);
    if (existsSync(doctorSource)) {
      copyFileSync(doctorSource, targetDoctorPath);
      written.push(targetDoctorPath);
    }
  } catch (error) {
    return {
      ok: false,
      action: "link",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `写入「${before.name}」技能目录失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const after = inspectOne(spec, opts);
  const hash = sha256(skillBody());
  return {
    ok: after.status === "linked",
    action: "link",
    status: after.status,
    target: after,
    written,
    removed: [],
    retained: after.extras,
    message:
      after.status === "linked"
        ? `已为「${after.name}」发放 ${skillLineCount()} 行受管门铃（v${after.version} sha256=${hash.slice(0, 8)}…）+ wb.mjs 副本；日常无关话题时 0 上下文占用。`
        : `已写入「${after.name}」，但回读校验未通过：${after.reason}`,
  };
}

/** 收回触手：校验指纹后删除两样受管文件，并清掉变空的 scripts/ 与技能目录（0 残留）。 */
export function unlinkTarget(opts: BridgeTargetOptions & { targetId: string }): BridgeOpResult {
  const spec = resolveTargetSpec(opts.targetId, opts);
  const before = inspectOne(spec, opts);
  assertSafeSkillDir(before.skillDir, opts);

  if (before.status === "unlinked") {
    return {
      ok: true,
      action: "unlink",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `「${before.name}」本来就没有接入，无需收回。`,
    };
  }
  if (before.status === "modified" && opts.force !== true) {
    return {
      ok: false,
      action: "unlink",
      status: before.status,
      target: before,
      written: [],
      removed: [],
      retained: before.extras,
      message: `「${before.name}」检测到非托管内容（${before.reason}）；已温柔拦下，不误删你的心血。确认可收回后加 force=true 重试。目录：${before.skillDir}`,
    };
  }

  const removed: string[] = [];
  const doctorCopy = join(before.skillDir, "scripts", "doctor.mjs");
  for (const file of [skillFilePath(before.skillDir), scriptFilePath(before.skillDir), doctorCopy]) {
    if (!existsSync(file)) continue;
    try {
      rmSync(file, { force: true });
      removed.push(file);
    } catch {
      // 单文件删除失败不阻断，最终回读会如实反映残留。
    }
  }
  for (const dir of [join(before.skillDir, "scripts"), before.skillDir]) {
    try {
      rmdirSync(dir);
    } catch {
      // 非空目录保留（用户私货），绝不递归强删。
    }
  }

  const after = inspectOne(spec, opts);
  const dirGone = !existsSync(before.skillDir);
  return {
    ok: after.status === "unlinked" && dirGone,
    action: "unlink",
    status: after.status,
    target: after,
    written: [],
    removed,
    retained: after.extras,
    message: dirGone
      ? `已校验托管指纹并从「${before.name}」0 残留收回触手。`
      : `已收回「${before.name}」的受管文件，但目录中仍有非托管条目（${after.extras.join("、") || "未知"}），保留未删。`,
  };
}
