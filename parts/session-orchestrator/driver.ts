/**
 * Generic runtime-driver plumbing. The built-in driver only bridges to a host
 * supplied AgentRuntimeDriver; any external driver is selected purely by id.
 */
import type { AgentRuntimeDriver, AgentSessionHandle } from "../../core/contracts.ts";

export const BUILTIN_DRIVER_ID = "dsh.session";

export function asSessionRuntime(value: unknown): AgentRuntimeDriver | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Partial<AgentRuntimeDriver>;
  if (typeof candidate.id !== "string" || !candidate.id.trim()) return undefined;
  if (typeof candidate.isAvailable !== "function") return undefined;
  if (typeof candidate.spawn !== "function") return undefined;
  if (typeof candidate.send !== "function") return undefined;
  if (typeof candidate.stop !== "function") return undefined;
  return value as AgentRuntimeDriver;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The built-in driver delegates to the host's own AgentRuntimeDriver when attached.
 * Without a host runtime it reports unavailable and fails spawns with a readable
 * message instead of fabricating sessions.
 */
export function createBuiltinSessionDriver(host?: AgentRuntimeDriver): AgentRuntimeDriver {
  return {
    id: BUILTIN_DRIVER_ID,
    name: "Host Session",
    async isAvailable() {
      if (!host) return false;
      try {
        return await host.isAvailable();
      } catch {
        return false;
      }
    },
    async spawn(opts) {
      if (!host) {
        throw new Error(
          `The built-in "${BUILTIN_DRIVER_ID}" runtime is not attached: register an AgentRuntimeDriver ` +
            `via chassis.registerRuntime or inject config.sessionRuntime.`,
        );
      }
      let handle: AgentSessionHandle;
      try {
        handle = await host.spawn(opts);
      } catch (error) {
        throw new Error(`Host runtime failed to spawn role "${opts.roleId}": ${messageOf(error)}`);
      }
      const sessionId = typeof handle?.sessionId === "string" ? handle.sessionId.trim() : "";
      if (!sessionId) {
        throw new Error(`Host runtime returned no session id while spawning role "${opts.roleId}".`);
      }
      return {
        sessionId,
        driverId: BUILTIN_DRIVER_ID,
        roleId: opts.roleId,
        ...(handle.meta ? { meta: handle.meta } : {}),
      };
    },
    async send(sessionId, content, mode) {
      if (!host) {
        throw new Error(`The built-in "${BUILTIN_DRIVER_ID}" runtime has no host session to notify.`);
      }
      return host.send(sessionId, content, mode);
    },
    ...(host?.getState ? { getState: (sessionId) => host.getState!(sessionId) } : {}),
    ...(host?.waitForReply ? { waitForReply: (sessionId, opts) => host.waitForReply!(sessionId, opts) } : {}),
    ...(host?.renameSession ? { renameSession: (sessionId, title) => host.renameSession!(sessionId, title) } : {}),
    ...(host?.deleteSession ? { deleteSession: (sessionId) => host.deleteSession!(sessionId) } : {}),
    subscribe(sessionId, onEvent) {
      return host?.subscribe ? host.subscribe(sessionId, onEvent) : () => {};
    },
    async stop(sessionId) {
      if (host) await host.stop(sessionId);
    },
  };
}

/** Register any host runtime plus the built-in id, without clobbering an existing driver. */
export function installRuntimeDrivers(options: {
  getRuntimes: () => AgentRuntimeDriver[];
  registerRuntime?: (driver: AgentRuntimeDriver) => void;
  host?: AgentRuntimeDriver;
}): void {
  const { getRuntimes, registerRuntime, host } = options;
  if (!registerRuntime) return;
  const existing = () => new Set(getRuntimes().map((driver) => driver.id));
  if (host && host.id !== BUILTIN_DRIVER_ID && !existing().has(host.id)) registerRuntime(host);
  if (existing().has(BUILTIN_DRIVER_ID)) return;
  registerRuntime(host?.id === BUILTIN_DRIVER_ID ? host : createBuiltinSessionDriver(host));
}

export function withTimeout<T>(work: Promise<T>, timeoutMs: number, onTimeout: () => string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(onTimeout())), timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
