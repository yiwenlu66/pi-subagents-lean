import { randomUUID } from "node:crypto";

const PREFIX = "subagents:rpc:v1";

/** Async single-agent run deadline, in milliseconds.
 *
 *  pi-subagents falls back to a 30-minute backstop for a plain async launch when
 *  neither the request nor the agent sets one, and expiry is terminal: the child
 *  is killed mid-tool and its partial output becomes the run's result. Real runs
 *  here hit that limit ("Subagent timed out after 1800000ms."), so this surface
 *  raises the policy to 60 minutes. It is deliberately not a caller knob: the
 *  tool schema exposes no timeout parameter and the spawn whitelist drops any
 *  value a caller smuggles in. */
export const ASYNC_RUN_TIMEOUT_MS = 60 * 60 * 1000;

/** Only readiness probes are retried. A dispatched mutation is never replayed. */
export function createRpcClient(events) {
  let ready = false;
  const pending = new Set();
  let disposed = false;
  const unsubscribeReady = events.on(`${PREFIX}:ready`, (data) => {
    ready = data?.version === 1 && Boolean(data.session?.sessionId);
  });

  function exchange(method, params, signal, probe = false) {
    if (disposed) return Promise.reject(new Error("Spawn RPC client has shut down."));
    if (signal?.aborted) return Promise.reject(new Error("Spawn RPC request cancelled."));
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      let timer;
      const cleanup = () => {
        unsubscribe();
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        pending.delete(shutdown);
      };
      const fail = (message) => { cleanup(); reject(new Error(message)); };
      const cancel = () => fail("Spawn RPC request cancelled; dispatched work may still be running.");
      const shutdown = () => fail("Spawn RPC client has shut down; dispatched work may still be running.");
      const unsubscribe = events.on(`${PREFIX}:reply:${requestId}`, (reply) => {
        if (reply?.version !== 1 || reply.requestId !== requestId) return;
        cleanup();
        if (reply.success) resolve(reply.data);
        else reject(new Error(`pi-subagents ${reply.error?.code ?? "rpc_error"}: ${reply.error?.message ?? "RPC failed"}`));
      });
      pending.add(shutdown);
      signal?.addEventListener("abort", cancel, { once: true });
      // This bounds only a harmless bridge probe, never the run or a mutation.
      if (probe) timer = setTimeout(() => { cleanup(); resolve(undefined); }, 250);
      try {
        events.emit(`${PREFIX}:request`, { version: 1, requestId, method, params });
      } catch (error) {
        fail(`Spawn RPC dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  return {
    async request(method, params, signal) {
      for (let attempt = 0; !ready && attempt < 20; attempt++) {
        const data = await exchange("ping", {}, signal, true);
        ready = data?.version === 1 && Boolean(data.session?.sessionId);
      }
      if (!ready) throw new Error("pi-subagents RPC bridge is unavailable; load pi-subagents and start a session.");
      return exchange(method, params, signal);
    },
    dispose() {
      disposed = true;
      ready = false;
      unsubscribeReady();
      for (const cancel of [...pending]) cancel();
    },
  };
}

export function spawnParams(input) {
  if (input.script !== undefined) {
    if (!input.script.trim()) throw new Error("script must be non-empty.");
    if (input.agent !== undefined || input.task !== undefined) throw new Error("script is mutually exclusive with agent/task.");
  } else if (!input.agent?.trim() || !input.task?.trim()) {
    throw new Error("agent and task are required unless script is provided.");
  }
  // Whitelist fields rather than forwarding arbitrary caller properties.
  const params = { context: "fresh", async: true };
  // A scripted workflow is a composite: pi-subagents leaves its top level
  // unbounded and bounds each child separately, so a run-level deadline here
  // would cap multi-step orchestration that runs fine today. Only the plain
  // single-agent async launch carries the 60-minute deadline.
  if (input.script === undefined) params.timeoutMs = ASYNC_RUN_TIMEOUT_MS;
  const keys = input.script !== undefined
    ? ["script", "args", "model", "cwd", "worktree"]
    : ["agent", "task", "model", "output", "worktree", "cwd"];
  for (const key of keys) {
    if (input[key] !== undefined) params[key] = input[key];
  }
  return params;
}

export function controlParams(input) {
  if (!["status", "steer", "stop", "resume"].includes(input.op)) throw new Error("Unknown run operation.");
  const params = {};
  if (input.op !== "status" && !input.id?.trim()) throw new Error(`id is required for ${input.op}.`);
  if (input.id?.trim()) params.id = input.id;
  if (input.op === "steer" || input.op === "resume") {
    if (!input.message?.trim()) throw new Error(`message is required for ${input.op}.`);
    params.message = input.message;
  }
  if (input.op === "resume") params.timeoutMs = ASYNC_RUN_TIMEOUT_MS;
  return params;
}
