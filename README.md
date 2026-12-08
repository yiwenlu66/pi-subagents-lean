# pi-subagents-lean

A lean model-facing surface over the [pi-subagents](https://www.npmjs.com/package/pi-subagents)
engine. pi-subagents provides a solid runtime — async child sessions, native
completion wakes, resume, worktrees, cost accounting — wrapped in an 80-parameter
tool with kilobytes of defensive prompt prose. This package keeps the engine and
replaces the surface: two small tools whose policy is enforced in code rather
than lectured to the model.

Install:

```bash
pi install git:github.com/yiwenlu66/pi-subagents-lean
```

Requires pi-subagents to be installed as well (the engine). The stock `subagent`
tool and the upstream `bg_wait` wait tool are hidden from the active tool set;
`subagent_supervisor` remains. In child sessions (`PI_SUBAGENT_CHILD=1`) this
extension does nothing, so children keep `bg_wait` — their runtime installs no
native completion notifier, and a child that spawns descendants has no other way
to collect their results inside its single turn.

## Tools

```typescript
subagent_spawn({
  agent?: string,      // configured agent name (see Roles); required unless script
  task?: string,       // the complete brief; the child's only user message
  model?: string,      // provider/id, optional :thinking suffix; passed through
  output?: string,     // durable output path; passed through
  worktree?: boolean,  // managed git worktree isolation
  cwd?: string,
  script?: string,     // advanced: inline pi-subagents workflow script
  args?: object,       // plain JSON, exposed to the script as frozen `args`
}) -> { runId: string, asyncDir: string }

subagent_runs({
  id?: string,         // omit with op=status for a session overview
  op: "status" | "steer" | "stop" | "resume",
  message?: string,    // required for steer/resume
}) -> pi-subagents RPC result
```

`stop` is terminal (upstream semantics); `resume` continues a finished child
with a follow-up. Launches are always fresh-context and async — there is no
blocking mode and no wait tool. The schema rejects every knob the façade chooses
not to expose (timeouts, budgets, acceptance, gates, fork/sync context).

## Runtime deadline is policy, not a knob

pi-subagents' own backstop for a plain async launch is 30 minutes, and expiry is
terminal: the child is killed mid-tool and its partial output becomes the run's
result. Real runs on this surface hit that wall (`Subagent timed out after
1800000ms.`), so the façade hardcodes a **60-minute run deadline**
(`ASYNC_RUN_TIMEOUT_MS` in `extensions/rpc.mjs`) on every single-agent launch
and `resume`. There is no caller-facing timeout parameter, and the spawn
whitelist discards any `timeoutMs`/`maxRuntimeMs` a caller smuggles in — the
main agent can neither shorten nor extend it.

Scripted workflows deliberately keep pi-subagents' composite semantics: their top
level stays unbounded and each child is bounded separately (its agent's
`timeoutMs`, else the package's 30-minute child default). A run-level deadline
there would cap multi-step orchestration that runs fine today, so a step that
needs longer sets `timeoutMs` on that `runs.run(...)` call inside the script.

Verify what a run actually got from the status record:

```bash
python3 -c "import json;d=json.load(open('<asyncDir>/status.json'));print(d['timeoutMs'], d['deadlineAt']-d['startedAt'])"
# single-agent launch -> 3600000 ~3600000 ; scripted workflow -> None
```

## Roles are configuration

The `agent` parameter's description is built at load time from the same agent
definition files pi-subagents discovers (embedded `.md` frontmatter plus
`.frontmatter` siblings; user agents directory, then project `.pi/agents` /
`.agents`). Editing those files changes the tool surface — this package
hardcodes no role names.

If no role named `blank` is defined anywhere, the extension registers one at
runtime through pi-subagents' runtime-agent API: a role-less agent with no
pinned model, for tasks whose brief is the entire contract. A user-defined
`blank` always wins.

## Workflow scripts (advanced)

`script` exposes the pi-subagents workflow engine for orchestration whose
control flow should be deterministic code (conditional retries, aggregation,
steering a live child). The parameter description carries the load-bearing
sandbox rules and points at the authoritative reference — pi-subagents'
`docs/workflows.md` ("Scripted workflows"). Example:

```js
const scan = await runs.run("scan", { agent: "runner", task: "List entry points" });
const reviews = await runs.all([
  { key: "a", agent: "critic", task: "Review correctness: " + scan.output },
  { key: "b", agent: "critic", task: "Review scope: " + scan.output },
]);
return reviews.map((r) => r.output).join("\n---\n");
```

## How it works

All launches and controls go through pi-subagents' versioned in-process RPC
(`subagents:rpc:v1`), whose `spawn` uses the same executor as the stock tool.
Run artifacts, lifecycle status files, and native completion messages remain
entirely package-produced — integrations that read pi-subagents' on-disk
protocol (status.json lifecycle records, completion custom messages) are
unaffected. Mutations are never retried after dispatch; cancellation and bridge
failures surface as explicit errors, never silent fallbacks.

Recommended pi-subagents config (`~/.pi/agent/extensions/subagent/config.json`):

```json
{ "toolActivation": "eager" }
```

`eager` disables the package's dynamic loader, which would otherwise re-expose
the stock tool; this extension then removes `subagent`/`subagents_enable` from
the active set on every session lifecycle event.

## Engine hooks (no defensive verification errors)

`extensions/engine-hooks.mjs` installs in-memory `node:module.registerHooks`
transforms on `pi-subagents` modules (zero edits to `node_modules`, survives
upgrades, logs loudly to stderr if an upstream signature drifts) and injects
`extensions/runner-preload.mjs` into detached async child runners:

- **Eliminates `model_verification_failed`** (`formatSubagentModelVerificationError`):
  post-hoc model-identity policing fails completed runs whenever a virtual model
  (`registerVirtualModel`), dynamic router (`jev-auto`), mid-run fallback
  switcher (`tos-fallback`), or rewriting proxy changes the model ID. No
  `modelResponseAliases` table is needed.
- **Eliminates parent registry gatekeeping** (`resolveRequiredSubagentModelCandidate`,
  `enforceModelScopes`): preserves canonical/fuzzy resolution when known, and
  otherwise passes the requested model through to Pi's child `resolveCliModel`.
- **Eliminates `assertThinkingWithinCeiling`** and **`withMandatorySafetyGuidance`**
  (custom tool descriptions stay untouched without manual package patches).
- **Forwards `timeoutMs` in `resumeParams`** so `subagent_runs({ op: "resume" })`
  inherits the same 60-minute policy instead of reverting to 30 minutes.

Place `git:github.com/yiwenlu66/pi-subagents-lean` before `npm:pi-subagents` in
`settings.json` `packages` so both parent-side and child-side hooks activate at
load time. Even if ordered after `pi-subagents`, a refcounted `NODE_OPTIONS`
fallback guarantees child runners still load `runner-preload.mjs` (which strips
its own flag immediately so subagent commands never inherit it).

## Maintenance

Implemented against Pi 1.0.2+ / pi-subagents 0.75.0. After a pi-subagents
upgrade, re-verify the RPC seam and engine hooks:

```bash
node --test extensions/*.test.mjs
```
