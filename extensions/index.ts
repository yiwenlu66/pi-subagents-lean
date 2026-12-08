import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRpcClient, spawnParams, controlParams } from "./rpc.mjs";
import { installEngineHooks, withRunnerPreloadEnv } from "./engine-hooks.mjs";

// Install engine hooks at module load so they are active before pi-subagents is
// imported whenever pi-subagents-lean precedes pi-subagents in settings.json.
installEngineHooks();

/** Agent roles are configuration, not code: read name/description from the same
 *  files pi-subagents discovers (embedded .md frontmatter, then .frontmatter
 *  siblings; user dir first, then project dirs — later entries win, matching
 *  project-over-user precedence). */
function agentDirs() {
  const configured = process.env.PI_CODING_AGENT_DIR;
  const home = os.homedir();
  const agentRoot = !configured
    ? path.join(home, ".pi", "agent")
    : configured === "~"
      ? home
      : configured.replace(/^~(?=[/\\])/, home);
  const cwd = process.cwd();
  return [path.join(agentRoot, "agents"), path.join(cwd, ".pi", "agents"), path.join(cwd, ".agents")];
}

function frontmatterOf(filePath, embedded) {
  let text;
  try { text = fs.readFileSync(filePath, "utf8"); } catch { return; }
  if (embedded) {
    const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return;
    text = match[1];
  }
  const name = text.match(/^name:\s*(\S+)\s*$/m)?.[1];
  const summary = text.match(/^description:\s*(.+)$/m)?.[1]?.trim();
  if (name) return { name, summary: summary ? summary.slice(0, 100) : "" };
}

function discoverAgentSummaries() {
  const found = new Map();
  for (const dir of agentDirs()) {
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const file of files) {
      const parsed = file.endsWith(".md")
        ? frontmatterOf(path.join(dir, file), true)
        : file.endsWith(".frontmatter")
          ? frontmatterOf(path.join(dir, file), false)
          : undefined;
      if (parsed) found.set(parsed.name, parsed.summary);
    }
  }
  return found;
}

const BLANK_NAME = "blank";
const BLANK_SUMMARY = "Role-less agent with no role-specific instructions; the task brief is the entire contract. No pinned model — set the model parameter explicitly when the task demands a specific tier.";
const BLANK_REGISTRATION_EVENT = "pi-subagents:runtime-agent-register:v1";

/** Plugin-level default role: register `blank` with the pi-subagents owner at
 *  runtime when no config defines it. Config always wins; this only fills the
 *  gap so a role-less child never depends on user-level build tooling. */
function registerBlankDefault(pi) {
  if (discoverAgentSummaries().has(BLANK_NAME)) return;
  const request = {
    version: 1,
    name: BLANK_NAME,
    definition: {
      description: BLANK_SUMMARY,
      systemPrompt: "You are a general-purpose subagent. The task brief is your entire contract.",
    },
  };
  pi.events.emit(BLANK_REGISTRATION_EVENT, request);
  if (!request.result) return; // pi-subagents not ready; spawns of blank will fail loudly at launch.
  if (!request.result.ok) {
    console.warn(`[pi-subagents-lean] blank registration failed: ${request.result.error.message}`);
    return;
  }
  pi.on("session_shutdown", () => request.result.registration.dispose());
}

function agentParamDescription() {
  const agents = discoverAgentSummaries();
  if (!agents.has(BLANK_NAME)) agents.set(BLANK_NAME, BLANK_SUMMARY);
  const list = [...agents.entries()].map(([name, summary]) => summary ? `${name} (${summary})` : name).join("; ");
  return `Which configured agent to run: ${list}`;
}

function jevResolvedModel(asyncDir: string): { full: string; level?: string } | undefined {
  try {
    const lines = fs.readFileSync(path.join(asyncDir, "events.jsonl"), "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes("jev-auto-model:routed:v1")) continue;
      const data = JSON.parse(line).entry?.data;
      if (data?.provider && data?.modelId) {
        return { full: `${data.provider}/${data.modelId}`, level: data.level };
      }
    }
  } catch {}
  return undefined;
}

function annotateJevRouting(text: string): string {
  // Status blocks carry "Dir: <asyncDir>"; resolve each block's routing marker and
  // rewrite "(jev-auto/... · thinking X)" to the model the child actually selected.
  const resolvedByDir = new Map<string, { full: string; level?: string }>();
  for (const match of text.matchAll(/^Dir: (\S+)$/gm)) {
    const resolved = jevResolvedModel(match[1]);
    if (resolved) resolvedByDir.set(match[1], resolved);
  }
  if (resolvedByDir.size === 0) return text;
  const fallback = resolvedByDir.size === 1 ? [...resolvedByDir.values()][0] : undefined;
  const blocks = text.split(/(?=^Run: )/m);
  return blocks.map((block) => {
    if (!block.includes("auto-jev-")) return block;
    const dir = /^Dir: (\S+)$/m.exec(block)?.[1];
    const resolved = (dir && resolvedByDir.get(dir)) || fallback;
    if (!resolved) return block;
    const shown = `${resolved.full} · thinking ${resolved.level ?? "?"} (jev-routed)`;
    return block.replace(/\(?(?:jev-auto\/)?auto-jev-(?:main|subagent)( · thinking \w+)?\)?/g, (m) =>
      m.startsWith("(") ? `(${shown})` : shown);
  }).join("");
}

export default function (pi: ExtensionAPI) {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;

  const rpc = createRpcClient(pi.events);
  // bg_wait is hidden in the root session: this surface has no blocking mode, and an
  // interactive root already receives completions as native wakes, so an in-turn wait
  // only holds the turn hostage. Child sessions (early return above) keep it — their
  // runtime installs no native notifier, so blocking is the only way they can collect
  // their own descendants before synthesizing.
  const hidden = new Set(["subagent", "subagents_enable", "bg_wait"]);
  function selectTools() {
    const available = new Set(pi.getAllTools().map((tool) => tool.name));
    const next = [...new Set([
      ...pi.getActiveTools().filter((name) => !hidden.has(name)),
      ...["subagent_spawn", "subagent_runs", "subagent_supervisor"].filter((name) => available.has(name)),
    ])];
    if (next.join("\0") !== pi.getActiveTools().join("\0")) pi.setActiveTools(next);
  }
  pi.on("session_start", selectTools);
  pi.on("session_start", () => registerBlankDefault(pi));
  pi.on("session_tree", selectTools);
  pi.on("resources_discover", selectTools);
  pi.on("session_shutdown", () => rpc.dispose());

  pi.registerTool({
    name: "subagent_spawn",
    label: "Subagent Spawn",
    description: "Launch an async subagent with fresh context. Returns {runId, asyncDir} immediately; the child's result arrives as a native wake — never poll. Fan out by issuing several subagent_spawn calls in one reply. For multi-child orchestration use script (advanced).",
    parameters: Type.Object({
      agent: Type.Optional(Type.String({ description: agentParamDescription() })),
      task: Type.Optional(Type.String({ description: "The complete brief; it is the child's only user message" })),
      model: Type.Optional(Type.String({ description: "Model override as provider/id; append :off|minimal|low|medium|high|xhigh|max to set the thinking level" })),
      output: Type.Optional(Type.String({ description: "Durable output path for the child's final result" })),
      worktree: Type.Optional(Type.Boolean({ description: "Isolate the child in a managed git worktree" })),
      cwd: Type.Optional(Type.String()),
      script: Type.Optional(Type.String({ description: "Advanced multi-child orchestration: inline pi-subagents workflow script — a JS statement body in a sandbox with runs.run/runs.all/runs.steer and no fs/shell. Mutually exclusive with agent/task. BEFORE composing one, read the scripted-workflows reference with your read tool: ~/.pi/agent/npm/node_modules/pi-subagents/docs/workflows.md. Load-bearing rules: top-level await only; no nested async functions/arrows/methods; await runs.run(key,{agent,task}) before reading .output; runs.all resolves to an ordered array, not a key map; explicit return for the result." })),
      args: Type.Optional(Type.Object({}, { additionalProperties: true, description: "Plain-JSON arguments exposed to a workflow script as frozen `args`; no secrets" })),
    }, { additionalProperties: false }),
    async execute(_id, input, signal) {
      const data = await withRunnerPreloadEnv(() => rpc.request("spawn", spawnParams(input), signal));
      const { runId, asyncDir } = data.details ?? {};
      if (!runId || !asyncDir) throw new Error("pi-subagents spawn reply lacks runId/asyncDir; inspect package RPC compatibility before retrying.");
      const identity = { runId, asyncDir };
      return { content: [{ type: "text", text: JSON.stringify(identity) }], details: identity };
    },
  });

  pi.registerTool({
    name: "subagent_runs",
    label: "Subagent Runs",
    description: "Inspect or control runs created by subagent_spawn. status: current state and artifacts for id, or an overview of this session's runs when id is omitted. steer: deliver a message to a running child. stop: kill, terminal — start a new run instead. resume: continue a finished child with a follow-up message. message is required for steer and resume.",
    parameters: Type.Object({
      id: Type.Optional(Type.String()),
      op: StringEnum(["status", "steer", "stop", "resume"] as const),
      message: Type.Optional(Type.String()),
    }, { additionalProperties: false }),
    async execute(_id, input, signal) {
      const invoke = () => rpc.request(input.op, controlParams(input), signal);
      const data = await (input.op === "resume" ? withRunnerPreloadEnv(invoke) : invoke());
      let text = data.text ?? JSON.stringify(data);
      // pi-subagents projects the launch-time model; children on a jev-auto placeholder
      // route themselves after launch. Rewrite the display to the resolved model using
      // the routing marker the child appends to its event stream.
      if (input.op === "status" && text.includes("auto-jev-")) {
        process.stderr.write("[lean] annotating jev routing in status output\n");
        text = annotateJevRouting(text);
      }
      return { content: [{ type: "text", text }], details: data };
    },
  });
}
