import { randomUUID } from "node:crypto";

const PREFIX = "subagents:rpc:v1";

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
  return params;
}
