/**
 * Two-tier reload scheduler.
 *
 * Tier 1 (99%): a new browser bundle / kernel — broadcast `client.reload`, page swaps in place.
 * Tier 2 (1%): the static shell changed — arm, wait for a *double idle* (no busy agent or job,
 * no in-progress/in-review ticket, and a quiet keyboard/mouse window), then hand off to the
 * external silent-restart script. This module never kills anything itself.
 */
import { spawn } from "node:child_process";
import { readClientBundleHash, shellIsDirty } from "../../core/client-bundle.ts";
import {
  buildLaunchPlan,
  resolveHostFacts,
  resolveRestartScript,
  validateLaunchPlan,
  writeJsonFile,
  type LaunchPlan,
} from "./launch-plan.ts";
import { dryRunPath, launchPlanPath } from "./handoff.ts";
import { evaluateIdle, readBusySnapshot, type BusySnapshot, type IdleVerdict } from "./idle.ts";
import { executeSilentRestart, writeDryRunPreview } from "./restart.ts";
import { performHotSwap } from "./hot.ts";
import { renderStatus } from "./status.ts";
import { ChassisLink } from "./chassis.ts";
import {
  DEFAULT_COUNTDOWN_SEC,
  DEFAULT_QUIET_SEC,
  MODES,
  TICK_MS,
  clampNumber,
  cleanPartIds,
  isoOrNull,
  type ReloaderOptions,
  type ReloadMode,
  type ReloadPhase,
  type ReloadRequest,
} from "./types.ts";

export class HostReloader {
  readonly workspaceDir: string;
  private readonly homeDir: string;
  private readonly config: Record<string, unknown>;
  private readonly link: ChassisLink;
  private readonly nowFn: () => number;
  private readonly setIntervalFn: NonNullable<ReloaderOptions["setIntervalFn"]>;
  private readonly clearIntervalFn: NonNullable<ReloaderOptions["clearIntervalFn"]>;
  private readonly spawnFn: NonNullable<ReloaderOptions["spawnFn"]>;
  private readonly platform: string;

  phase: ReloadPhase = "idle";
  tier: "hot" | "restart" | null = null;
  private mode: ReloadMode = "auto";
  private quietWindowSec = DEFAULT_QUIET_SEC;
  private countdownSec = DEFAULT_COUNTDOWN_SEC;
  private enableParts: string[] = [];
  private dryRun = false;
  private armedAt: number | null = null;
  private countingUntil: number | null = null;
  private lastActivityAt: number | null = null;
  private plan: LaunchPlan | null = null;
  private lastError: string | null = null;
  private runId: string | null = null;
  private timer: unknown = null;
  private timerRunning = false;

  constructor(options: ReloaderOptions) {
    this.workspaceDir = options.workspaceDir;
    this.homeDir = options.homeDir;
    this.config = options.config ?? {};
    this.link = new ChassisLink(options.chassis, () => this.stopTimer());
    this.nowFn = options.now ?? (() => Date.now());
    this.setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearIntervalFn ?? ((id) => clearInterval(id as ReturnType<typeof setInterval>));
    this.spawnFn = options.spawnFn ?? ((command, args, opts) => spawn(command, args, opts));
    this.platform = options.platform ?? process.platform;
  }

  /**
   * One controller is shared by every workspace kernel in the process (restart is process-wide).
   * A kernel swap re-points the emitter; an armed/counting schedule survives the swap.
   */
  rebindChassis(chassis: ReloaderOptions["chassis"]): void {
    this.link.bind(chassis);
    if (this.phase === "armed" || this.phase === "counting") this.startTimer();
  }

  private emitEvent(event: string, payload: unknown): void {
    this.link.emit(this.config, event, payload);
  }

  private now(): number { return this.nowFn(); }

  get shellDirty(): boolean {
    const getter = this.config.getShellDirty;
    if (typeof getter === "function") {
      try {
        return Boolean((getter as () => unknown)());
      } catch {
        return false;
      }
    }
    if (typeof this.config.shellDirty === "boolean") return this.config.shellDirty;
    return shellIsDirty(String(this.config.shellHash ?? ""), String(this.config.diskShellHash ?? ""));
  }

  private clientHash(): string {
    const root = typeof this.config.pkgRoot === "string" ? this.config.pkgRoot : "";
    return root ? readClientBundleHash(root) : "";
  }

  private coordinatorId(): string | null {
    const getter = this.config.getCoordinatorSessionId;
    const raw = typeof getter === "function" ? (getter as () => unknown)() : this.config.coordinatorSessionId;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  }

  /** Ticket columns are process-wide too: the loader aggregates every workspace. */
  busySnapshot(): BusySnapshot {
    return readBusySnapshot(this.config, this.workspaceDir);
  }

  private idle(now: number): IdleVerdict {
    return evaluateIdle(this.busySnapshot(), this.lastActivityAt, this.quietWindowSec, now);
  }

  status(): Record<string, unknown> {
    const now = this.now();
    return renderStatus({
      now,
      phase: this.phase,
      tier: this.tier,
      mode: this.mode,
      shellDirty: this.shellDirty,
      clientHash: this.clientHash(),
      quietWindowSec: this.quietWindowSec,
      countdownSec: this.countdownSec,
      enableParts: this.enableParts,
      dryRun: this.dryRun,
      armedAt: this.armedAt,
      countingUntil: this.countingUntil,
      lastActivityAt: this.lastActivityAt,
      busy: this.busySnapshot(),
      plan: this.plan,
      homeDir: this.homeDir,
      runId: this.runId,
      lastError: this.lastError,
    });
  }

  private activeWorkspaceDir(): string {
    const getter = this.config.getWorkspaceDir;
    const raw = typeof getter === "function" ? (getter as () => unknown)() : this.workspaceDir;
    return typeof raw === "string" && raw.trim() ? raw.trim() : this.workspaceDir;
  }

  /** Tier 1: reload every workspace kernel and broadcast the fresh browser bundle. Never kills the host. */
  async hot(mode: ReloadMode = "hot"): Promise<Record<string, unknown>> {
    const reloadKernels = typeof this.config.reloadKernels === "function"
      ? (this.config.reloadKernels as () => Promise<unknown>)
      : undefined;
    const result = await performHotSwap({
      hash: this.clientHash(),
      shellDirty: this.shellDirty,
      mode,
      now: this.now(),
      emit: (event, payload) => this.emitEvent(event, payload),
      reloadKernels,
    });
    if (result.ok === true) this.tier = "hot";
    return result;
  }

  async handle(raw: ReloadRequest): Promise<Record<string, unknown>> {
    const requested = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "auto";
    const mode = (MODES.includes(requested as ReloadMode) ? requested : "auto") as ReloadMode;
    if (mode === "status") return { ...this.status(), mode: "status" };
    if (mode === "cancel") return this.cancel();
    if (mode === "hot") return this.hot("hot");
    if (mode === "restart") return this.arm(raw, "restart");
    // auto: 99% of edits only need the bundle + kernel reload; the shell is the only reason to arm.
    return this.shellDirty ? this.arm(raw, "auto") : this.hot("auto");
  }

  /** Arm the silent restart (or dry-run it): validate the plan before anything can be killed. */
  arm(raw: ReloadRequest, mode: ReloadMode): Record<string, unknown> {
    const now = this.now();
    const wsDir = this.activeWorkspaceDir();
    this.mode = mode;
    if (raw.dryRun === true && (this.phase === "counting" || this.phase === "armed")) {
      return { ...this.status(), ok: false, error: "当前已有倒计时中的真实重启，请先 cancel 再 dryRun" };
    }
    this.quietWindowSec = clampNumber(raw.quietWindowSec, Number.isFinite(this.quietWindowSec) ? this.quietWindowSec : DEFAULT_QUIET_SEC, 0, 600);
    this.countdownSec = clampNumber(raw.countdownSec, Number.isFinite(this.countdownSec) ? this.countdownSec : DEFAULT_COUNTDOWN_SEC, 0, 60);
    this.dryRun = raw.dryRun === true;
    if (Array.isArray(raw.enableParts)) this.enableParts = cleanPartIds(raw.enableParts);
    if (this.phase === "counting" || this.phase === "armed") {
      // Re-arming with a shorter countdown (the UI's [立即]) must actually move the deadline.
      if (this.phase === "counting") this.countingUntil = now + this.countdownSec * 1000;
      this.publish();
      return { ...this.status(), ok: true, action: "updated" };
    }
    if (this.phase === "restarting") {
      return { ...this.status(), ok: false, action: "restarting", error: "静默重启已交接到外部脚本，拒绝重复拉起" };
    }
    const plan = buildLaunchPlan(resolveHostFacts(this.config), resolveRestartScript(this.config));
    if (!plan) {
      this.phase = "idle";
      this.lastError = "unsupported-host";
      return { ok: false, tier: "restart", error: "unsupported-host", detail: "既不是官方桌面端也不是 dsh web 启动，拒绝重启" };
    }
    const validation = validateLaunchPlan(plan);
    if (!validation.ok) {
      this.phase = "idle";
      this.lastError = validation.errors.join("; ");
      return { ok: false, tier: "restart", error: "unsupported-host", errors: validation.errors };
    }
    this.plan = plan;
    this.armedAt = now;
    this.lastActivityAt = now;
    this.countingUntil = null;
    if (this.dryRun) {
      const previewPath = dryRunPath(this.homeDir);
      writeJsonFile(previewPath, writeDryRunPreview({
        plan,
        homeDir: this.homeDir,
        workspaceDir: wsDir,
        coordinatorSessionId: this.coordinatorId(),
        enableParts: this.enableParts,
        now,
        previewPath,
      }));
      this.phase = "dry-run";
      this.publish();
      return { ...this.status(), ok: true, tier: "restart", dryRun: true, previewPath, plan };
    }
    writeJsonFile(launchPlanPath(this.homeDir), plan);
    this.phase = "armed";
    this.startTimer();
    this.publish();
    return { ...this.status(), ok: true, tier: "restart", action: "armed" };
  }

  cancel(): Record<string, unknown> {
    this.stopTimer();
    const wasActive = this.phase !== "idle";
    this.phase = "idle";
    this.countingUntil = null;
    this.armedAt = null;
    this.tier = null;
    this.lastError = null;
    this.publish();
    return { ...this.status(), ok: true, mode: "cancel", cancelled: wasActive };
  }

  /** Local UI input: during a countdown it pushes the deadline out instead of being ignored. */
  markActivity(atMs?: number): Record<string, unknown> {
    const when = Number.isFinite(atMs) ? Number(atMs) : this.now();
    this.lastActivityAt = Math.max(this.lastActivityAt ?? 0, when);
    if (this.phase === "counting" && this.countdownSec > 0) {
      this.countingUntil = this.now() + this.countdownSec * 1000;
      this.publish();
    }
    return { ok: true, phase: this.phase, countingUntil: isoOrNull(this.countingUntil) };
  }

  /** One scheduler beat. Exposed so tests drive time without real timers. */
  tick(nowMs?: number): Record<string, unknown> {
    if (this.dryRun) return this.status();
    const now = Number.isFinite(nowMs) ? Number(nowMs) : this.now();
    if (this.phase === "armed") {
      const idle = this.idle(now);
      if (!idle.ok) return { ...this.status(), ok: true, waiting: idle.reasons };
      this.countingUntil = now + this.countdownSec * 1000;
      this.phase = "counting";
      this.publish();
      return this.countdownSec <= 0 ? this.fire(now) : { ...this.status(), ok: true, action: "counting" };
    }
    if (this.phase === "counting") {
      const idle = this.idle(now);
      if (!idle.ok) {
        this.phase = "armed";
        this.countingUntil = null;
        this.publish();
        return { ...this.status(), ok: true, action: "yield", waiting: idle.reasons };
      }
      if (this.countingUntil !== null && now >= this.countingUntil) return this.fire(now);
    }
    return this.status();
  }

  private fire(now: number): Record<string, unknown> {
    if (this.dryRun) return this.status();
    const plan = this.plan;
    if (!plan) {
      this.phase = "failed";
      this.lastError = "no-plan";
      this.stopTimer();
      return { ...this.status(), ok: false, error: "no-plan" };
    }
    if (this.platform !== "win32") {
      this.phase = "failed";
      this.lastError = "unsupported-platform";
      this.stopTimer();
      return { ...this.status(), ok: false, error: "unsupported-platform", detail: "静默重启目前仅支持 Windows 宿主" };
    }
    this.runId = `hr-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const outcome = executeSilentRestart({
      plan,
      homeDir: this.homeDir,
      workspaceDir: this.activeWorkspaceDir(),
      coordinatorSessionId: this.coordinatorId(),
      enableParts: this.enableParts,
      runId: this.runId,
      now,
      spawnFn: this.spawnFn,
    });
    this.phase = outcome.phase;
    this.countingUntil = null;
    this.lastError = outcome.ok ? null : outcome.detail ?? outcome.error ?? "spawn-failed";
    this.stopTimer();
    this.publish();
    return { ...this.status(), ...outcome };
  }

  private startTimer(): void {
    if (this.timerRunning) return;
    this.timerRunning = true;
    this.timer = this.setIntervalFn(() => this.tick(), TICK_MS);
    (this.timer as { unref?: () => void } | null)?.unref?.();
  }

  private stopTimer(): void {
    if (!this.timerRunning) return;
    this.timerRunning = false;
    try {
      this.clearIntervalFn(this.timer);
    } catch {
      // Timer may already be gone.
    }
    this.timer = null;
  }

  private publish(): void {
    this.emitEvent("reload.status", { event: "reload.status", ...this.status() });
  }

}

