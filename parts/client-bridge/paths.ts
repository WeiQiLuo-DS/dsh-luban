/** 主目录/包根解析与删除前路径护栏。 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_ANCESTOR_WALK = 5;

export interface PathOptions {
  workspaceDir: string;
  /** 覆盖 os.homedir()，便于单测完全沙盒隔离。 */
  userHomeDir?: string;
  /** 含 scripts/wb.mjs 的包根目录。 */
  pkgRoot?: string;
  config?: Record<string, unknown>;
  customDir?: string;
}

export const homeOf = (opts: PathOptions): string => (opts.userHomeDir ?? homedir()).trim() || homedir();

/** 优先显式 pkgRoot / config.pkgRoot，其次从 import.meta.url 向上最多 5 层找 scripts/wb.mjs，最后回退工作区。 */
export function resolvePkgRoot(opts: PathOptions): string {
  const explicit = (opts.pkgRoot ?? "").trim();
  if (explicit) return resolve(explicit);
  const configured = opts.config?.pkgRoot;
  if (typeof configured === "string" && configured.trim()) return resolve(configured.trim());

  let dir = dirname(fileURLToPath(import.meta.url));
  for (let level = 0; level <= MAX_ANCESTOR_WALK; level += 1) {
    if (existsSync(join(dir, "scripts", "wb.mjs"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(opts.workspaceDir);
}

export function resolveCustomDir(opts: PathOptions): string {
  const raw = (opts.customDir ?? "").trim();
  if (!raw) throw new Error('targetId="custom" 时必须提供 customDir（绝对路径或相对当前工作区的路径）。');
  return isAbsolute(raw) ? resolve(raw) : resolve(opts.workspaceDir, raw);
}

/** 技能目录必须是一个真正的技能目录，不能是主目录/工作区/盘根，防止误删。 */
export function assertSafeSkillDir(skillDir: string, opts: PathOptions): void {
  const target = resolve(skillDir);
  if (target.split(sep).filter(Boolean).length < 2) throw new Error(`拒绝操作过浅的技能目录：${target}`);
  if (target === resolve(homeOf(opts)) || target === resolve(opts.workspaceDir)) {
    throw new Error(`拒绝把用户主目录或工作区当作技能目录：${target}`);
  }
}
