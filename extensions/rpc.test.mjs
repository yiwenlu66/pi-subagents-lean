import test from "node:test";
import assert from "node:assert/strict";
import { createRpcClient, spawnParams, controlParams, ASYNC_RUN_TIMEOUT_MS } from "./rpc.mjs";

function bus() {
  const listeners = new Map();
  return {
    on(name, fn) {
      const set = listeners.get(name) ?? new Set();
      listeners.set(name, set);
      set.add(fn);
      return () => { set.delete(fn); if (!set.size) listeners.delete(name); };
    },
    emit(name, data) { for (const fn of [...listeners.get(name) ?? []]) fn(data); },
    listeners,
  };
}
const prefix = "subagents:rpc:v1";
const ping = { version: 1, session: { sessionId: "parent" } };
function bridge(events, calls) {
  return events.on(`${prefix}:request`, (request) => {
    calls.push(request);
    queueMicrotask(() => events.emit(`${prefix}:reply:${request.requestId}`, {
      version: 1, requestId: request.requestId, success: request.method !== "stop",
      data: request.method === "ping" ? ping : request.params,
      error: { code: "invalid_state", message: "Already stopped" },
    }));
  });
}

test("strict fresh async launch whitelist and conditional requirements", () => {
  assert.deepEqual(spawnParams({ agent: "runner", task: "OK", context: "fork", async: false, timeoutMs: 2, acceptance: {}, model: "p/m:high", output: "x", cwd: "/tmp", worktree: false }), {
    agent: "runner", task: "OK", context: "fresh", async: true, timeoutMs: ASYNC_RUN_TIMEOUT_MS, model: "p/m:high", output: "x", cwd: "/tmp", worktree: false,
  });
  assert.deepEqual(spawnParams({ script: "return 1", args: { a: 1 } }), { script: "return 1", args: { a: 1 }, context: "fresh", async: true });
  assert.deepEqual(spawnParams({ script: "return 1" }), { script: "return 1", context: "fresh", async: true });
  for (const input of [{}, { agent: "runner" }, { agent: " ", task: "OK" }, { task: "OK" }, { script: " " }, { script: "return 1", task: "OK" }, { script: "return 1", agent: "runner" }]) assert.throws(() => spawnParams(input));
});

test("single-agent launches carry the hardcoded 60-minute deadline; callers cannot set it", () => {
  assert.equal(ASYNC_RUN_TIMEOUT_MS, 3_600_000);
  for (const smuggled of [{ timeoutMs: 1 }, { timeoutMs: 2_147_483_647 }, { maxRuntimeMs: 5 }, { checkpointBeforeDeadlineMs: 1 }]) {
    assert.equal(spawnParams({ agent: "runner", task: "OK", ...smuggled }).timeoutMs, ASYNC_RUN_TIMEOUT_MS);
    assert.equal(spawnParams({ agent: "runner", task: "OK", ...smuggled }).maxRuntimeMs, undefined);
  }
  // Composites stay unbounded at the top level; pi-subagents bounds each child itself.
  const scripted = spawnParams({ script: "return runs.run('a', { agent: 'runner', task: 'x' })" });
  assert.equal("timeoutMs" in scripted, false);
});

test("control mapping forwards only required message and target", () => {
  for (const op of ["steer", "resume"]) {
    assert.throws(() => controlParams({ id: "run", op }));
    assert.throws(() => controlParams({ id: "run", op, message: " " }));
    assert.throws(() => controlParams({ op }));
  }
  assert.deepEqual(controlParams({ id: "run", op: "steer", message: "hello", timeoutMs: 1 }), { id: "run", message: "hello" });
  assert.deepEqual(controlParams({ id: "run", op: "resume", message: "hello", timeoutMs: 1 }), { id: "run", message: "hello", timeoutMs: ASYNC_RUN_TIMEOUT_MS });
  assert.throws(() => controlParams({ op: "stop" }));
  assert.deepEqual(controlParams({ id: "run", op: "stop", message: "ignored" }), { id: "run" });
  assert.deepEqual(controlParams({ op: "status" }), {});
  assert.deepEqual(controlParams({ id: "run", op: "status" }), { id: "run" });
  assert.throws(() => controlParams({ id: "run", op: "interrupt" }));
});

test("late subscription probes; parallel requests have independent identities", async () => {
  const events = bus();
  events.emit(`${prefix}:ready`, ping); // deliberately missed
  const calls = [];
  const off = bridge(events, calls);
  const rpc = createRpcClient(events);
  const replies = await Promise.all([rpc.request("spawn", { task: "A" }), rpc.request("spawn", { task: "B" })]);
  assert.deepEqual(replies, [{ task: "A" }, { task: "B" }]);
  assert.equal(calls.filter((c) => c.method === "spawn").length, 2);
  assert.equal(new Set(calls.map((c) => c.requestId)).size, calls.length);
  rpc.dispose(); off();
  assert.equal(events.listeners.size, 0);
});

test("bridge loaded later is discovered by retrying only ping", async () => {
  const events = bus(), calls = [];
  const rpc = createRpcClient(events);
  let off;
  const timer = setTimeout(() => { off = bridge(events, calls); }, 20);
  assert.deepEqual(await rpc.request("spawn", { task: "once" }), { task: "once" });
  clearTimeout(timer);
  assert.equal(calls.filter((c) => c.method === "spawn").length, 1);
  rpc.dispose(); off();
  assert.equal(events.listeners.size, 0);
});

test("ready event bypasses ping and RPC errors surface", async () => {
  const events = bus(), calls = [], off = bridge(events, calls), rpc = createRpcClient(events);
  events.emit(`${prefix}:ready`, ping);
  await assert.rejects(rpc.request("stop", { id: "run" }), /invalid_state: Already stopped/);
  assert.deepEqual(calls.map((c) => c.method), ["stop"]);
  rpc.dispose(); off();
  assert.equal(events.listeners.size, 0);
});

test("abort and shutdown release listeners without replaying dispatched mutations", async () => {
  const events = bus(), rpc = createRpcClient(events), calls = [];
  const off = events.on(`${prefix}:request`, (r) => calls.push(r));
  events.emit(`${prefix}:ready`, ping);
  const controller = new AbortController();
  const pending = rpc.request("spawn", {}, controller.signal);
  controller.abort();
  await assert.rejects(pending, /dispatched work may still be running/);
  const second = rpc.request("resume", {});
  rpc.dispose();
  await assert.rejects(second, /shut down/);
  await assert.rejects(rpc.request("spawn", {}), /shut down/);
  assert.deepEqual(calls.map((c) => c.method), ["spawn", "resume"]);
  off();
  assert.equal(events.listeners.size, 0);
});
