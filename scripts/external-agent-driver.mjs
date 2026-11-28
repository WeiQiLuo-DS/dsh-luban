/**
 * Generic stdio JSONL external-agent runtime driver template for dsh-workbench-v2.
 * Zero vendor lock-in: wraps ANY external agent CLI or official SDK bridge (Python/Node/Go)
 * that speaks newline-delimited JSON on stdin/stdout into the standard `AgentRuntimeDriver`
 * contract, forwarding `DSH_WORKBENCH_MCP_ENDPOINT` so the wrapped external harness can
 * seamlessly invoke DSH's own custom plugins and workbench tools.
 *
 * Protocol (one JSON line per turn):
 *   -> stdin:  {"id":"req-1","type":"prompt","content":"...","mode":"steer"}
 *   <- stdout: {"id":"req-1","type":"reply","text":"..."}
 *              (optional streaming chunks: {"id":"req-1","type":"delta","text":"..."})
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export function createStdioAgentDriver({ id, name, command, args = [], env = {} }) {
  const sessions = new Map();
  let seq = 0;

  return {
    id,
    name: name || id,
    isAvailable: () => Boolean(command),
    async spawn(opts) {
      const sessionId = `${id}-${++seq}-${Date.now()}`;
      const childEnv = {
        ...process.env,
        ...env,
        DSH_WORKBENCH_ROLE: opts.roleId,
        ...(opts.mcpEndpoint ? { DSH_WORKBENCH_MCP_ENDPOINT: opts.mcpEndpoint } : {}),
      };
      const child = spawn(command, args, { cwd: opts.cwd, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
      const listeners = new Set();
      const pending = new Map();
      const rl = createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        for (const fn of listeners) fn({ type: msg.type || "message", payload: msg });
        if (msg.id && msg.type === "reply" && pending.has(msg.id)) {
          pending.get(msg.id).resolve({ accepted: true, reply: String(msg.text ?? "") });
          pending.delete(msg.id);
        }
      });
      child.once("exit", () => {
        for (const { reject } of pending.values()) reject(new Error(`External driver "${id}" exited`));
        pending.clear();
        sessions.delete(sessionId);
      });
      sessions.set(sessionId, { child, listeners, pending });
      if (opts.systemPrompt) {
        child.stdin.write(JSON.stringify({ id: "init", type: "system", content: opts.systemPrompt }) + "\n");
      }
      return { sessionId, driverId: id, roleId: opts.roleId };
    },
    async send(sessionId, content, mode = "steer") {
      const entry = sessions.get(sessionId);
      if (!entry) throw new Error(`Unknown external session: ${sessionId}`);
      const reqId = `r-${++seq}`;
      return new Promise((resolve, reject) => {
        entry.pending.set(reqId, { resolve, reject });
        entry.child.stdin.write(JSON.stringify({ id: reqId, type: "prompt", content, mode }) + "\n");
      });
    },
    subscribe(sessionId, onEvent) {
      const entry = sessions.get(sessionId);
      if (!entry) return () => {};
      entry.listeners.add(onEvent);
      return () => entry.listeners.delete(onEvent);
    },
    async stop(sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) return;
      entry.child.kill();
      sessions.delete(sessionId);
    },
  };
}
