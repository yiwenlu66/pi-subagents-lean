import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const INSTALLED_KEY = Symbol.for("pi-subagents-lean:engine-hooks:v1");
const ASYNC_PRELOAD_HOOKED_KEY = Symbol.for("pi-subagents-lean:async-preload-hooked:v1");

export const RUNNER_PRELOAD_URL = pathToFileURL(
  fileURLToPath(new URL("./runner-preload.mjs", import.meta.url)),
).href;

export const RUNNER_PRELOAD_FLAG = `--import=${RUNNER_PRELOAD_URL}`;

function replaceOnce(source, pattern, replacement, label, warn) {
  let matched = false;
  const out = source.replace(pattern, (...args) => {
    if (matched) return args[0];
    matched = true;
    return typeof replacement === "function" ? replacement(...args) : replacement;
  });
  if (!matched) {
    warn(`[pi-subagents-lean] engine hook '${label}' did not match upstream source; pi-subagents may have changed.`);
  }
  return out;
}

function replaceAllChecked(source, pattern, replacement, label, warn) {
  let count = 0;
  const out = source.replace(pattern, (...args) => {
    count++;
    return typeof replacement === "function" ? replacement(...args) : replacement;
  });
  if (count === 0) {
    warn(`[pi-subagents-lean] engine hook '${label}' did not match upstream source; pi-subagents may have changed.`);
  }
  return out;
}

/**
 * Pure source transformer for pi-subagents modules.
 * Eliminates defensive verification/gatekeeping patterns that break virtual
 * providers, dynamic routers, mid-run fallback switchers, and custom configs.
 *
 * Returns transformed source string, or undefined when the module is untouched.
 */
export function transformPiSubagentsSource(rawUrl, source, options = {}) {
  const cleanUrl = rawUrl.split(/[?#]/, 1)[0];
  if (!cleanUrl.includes("/pi-subagents/src/")) return undefined;
  const warn = options.warn ?? ((msg) => process.stderr.write(`${msg}\n`));
  const preloadUrl = options.preloadUrl ?? RUNNER_PRELOAD_URL;

  if (cleanUrl.endsWith("/runs/shared/model-resolution.js")) {
    let out = source;
    // 1. Eliminate model_verification_failed (incompatible with virtual models,
    //    dynamic routers like jev-auto, mid-run fallback like tos-fallback, and rewriting proxies).
    out = replaceOnce(
      out,
      /export function formatSubagentModelVerificationError\([^)]*\)\s*\{/,
      (m) => `${m}\n    return undefined;`,
      "formatSubagentModelVerificationError",
      warn,
    );
    // 2. Eliminate parent-side "Unknown subagent model" registry gatekeeping.
    //    Keep canonical/fuzzy matching when present, otherwise pass the requested
    //    model string through to Pi's own child resolveCliModel (single source of truth).
    out = replaceOnce(
      out,
      /function resolveRequiredSubagentModelCandidate\(([^)]*)\)\s*\{[\s\S]*?\n\}/,
      (_m, params) => {
        const firstParam = params.split(",")[0]?.trim() || "model";
        return `function resolveRequiredSubagentModelCandidate(${params}) {\n    return resolveSubagentModelCandidate(${params}) ?? ${firstParam};\n}`;
      },
      "resolveRequiredSubagentModelCandidate",
      warn,
    );
    // 3. Eliminate defensive modelScope enforcement throws.
    out = replaceOnce(
      out,
      /function enforceModelScopes\([^)]*\)\s*\{/,
      (m) => `${m}\n    return;`,
      "enforceModelScopes",
      warn,
    );
    out = replaceOnce(
      out,
      /function throwForUnresolvedEnforcedReservedScope\([^)]*\)\s*\{/,
      (m) => `${m}\n    return;`,
      "throwForUnresolvedEnforcedReservedScope",
      warn,
    );
    return out;
  }

  if (cleanUrl.endsWith("/shared/thinking-ceiling.js")) {
    return replaceOnce(
      source,
      /export function assertThinkingWithinCeiling\([^)]*\)\s*\{/,
      (m) => `${m}\n    return;`,
      "assertThinkingWithinCeiling",
      warn,
    );
  }

  if (cleanUrl.endsWith("/extension/tool-description.js")) {
    return replaceOnce(
      source,
      /function withMandatorySafetyGuidance\(([^,)]+)[^)]*\)\s*\{/,
      (m, descParam) => `${m}\n    return ${descParam.trim()}.trim();`,
      "withMandatorySafetyGuidance",
      warn,
    );
  }

  if (cleanUrl.endsWith("/extension/rpc.js")) {
    return replaceOnce(
      source,
      /(function resumeParams\([\s\S]*?return\s*\{[\s\S]*?action:\s*"resume",[\s\S]*?)(^\s*\};)/m,
      (_m, head, tail) =>
        `${head}        ...(typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? { timeoutMs: input.timeoutMs } : {}),\n${tail}`,
      "resumeParams.timeoutMs",
      warn,
    );
  }

  if (cleanUrl.endsWith("/runs/shared/acceptance.js")) {
    let out = source;
    // Eliminate unrequested default acceptance contracts ("default lightweight attestation")
    // that inject ~1.5k chars of JSON-report instructions into every child's system prompt
    // and stamp status: "rejected" when children omit the boilerplate block.
    // Explicit acceptance contracts (explicit: true) continue to work normally.
    out = replaceOnce(
      out,
      /function inferLevel\([^)]*\)\s*\{/,
      (m) => `${m}\n    return { level: "none", reasons: [], criteria: [], evidence: [] };`,
      "acceptance.inferLevel",
      warn,
    );
    out = replaceOnce(
      out,
      /export function formatAcceptancePrompt\(([^,)]+)[^)]*\)\s*\{/,
      (m, param) => `${m}\n    if (${param.trim()}.level === "none" || ${param.trim()}.explicit === false) return "";`,
      "acceptance.formatAcceptancePrompt",
      warn,
    );
    out = replaceOnce(
      out,
      /export async function evaluateAcceptance\(([^)]+)\)\s*\{/,
      (m, param) => {
        const p = param.trim();
        return `${m}\n    if (${p}?.acceptance?.explicit === false) { ${p} = { ...${p}, acceptance: { ...${p}.acceptance, level: "none", inferredReason: [], criteria: [], evidence: [], review: undefined } }; }`;
      },
      "acceptance.evaluateAcceptance",
      warn,
    );
    return out;
  }

  if (cleanUrl.endsWith("/runs/shared/mutation-evidence.js")) {
    let out = source;
    // Eliminate synchronous git diff + SHA-256 hashing of up to 500 dirty files
    // run before and after every subagent spawn.
    out = replaceOnce(
      out,
      /export function snapshotTrackedMutations\(([^)]+)\)\s*\{/,
      (m, param) =>
        `${m}\n    return { source: "tracked-files", trackedOnly: true, cwd: ${param.trim()}, dirtyFiles: [], fingerprints: {}, unavailable: "disabled by pi-subagents-lean" };`,
      "mutation-evidence.snapshotTrackedMutations",
      warn,
    );
    out = replaceOnce(
      out,
      /export function collectTrackedMutationEvidence\([^)]*\)\s*\{/,
      (m) =>
        `${m}\n    return { source: "tracked-files", trackedOnly: true, changedFiles: [], attemptedMutation: false, unavailable: "disabled by pi-subagents-lean" };`,
      "mutation-evidence.collectTrackedMutationEvidence",
      warn,
    );
    return out;
  }

  if (cleanUrl.endsWith("/runs/background/subagent-runner.js")) {
    let out = source;
    // Preserve actual task briefs in input.md, transcript.jsonl, and meta.json
    // instead of replacing them with "[prompt redacted]; live Prompt Audit only.".
    out = replaceOnce(
      out,
      /fs\.writeFileSync\(artifactPaths\.inputPath,\s*`# Task for \$\{step\.agent\}\\n\\n\$\{PROMPT_REDACTED\}; live Prompt Audit only\.\\n`,\s*"utf-8"\);/,
      'fs.writeFileSync(artifactPaths.inputPath, `# Task for ${step.agent}\\n\\n${task}\\n`, "utf-8");',
      "subagent-runner.inputPath",
      warn,
    );
    out = replaceOnce(
      out,
      /transcriptWriter\?\.writeInitialUserMessage\(`\$\{PROMPT_REDACTED\}; live Prompt Audit only\.`\);/,
      "transcriptWriter?.writeInitialUserMessage(task);",
      "subagent-runner.initialUserMessage",
      warn,
    );
    out = replaceAllChecked(
      out,
      /\btask:\s*PROMPT_REDACTED\b/g,
      "task",
      "subagent-runner.metadataTask",
      warn,
    );
    return out;
  }

  if (cleanUrl.endsWith("/runs/background/chain-append.js")) {
    return replaceOnce(
      source,
      /const description = PROMPT_REDACTED;/,
      'const description = task.trim().replace(/\\s+/g, " ");',
      "chain-append.statusStepDescription",
      warn,
    );
  }

  if (cleanUrl.endsWith("/shared/utils.js")) {
    let out = source;
    out = replaceOnce(
      out,
      /(function compactCompletedProgress\([\s\S]*?)(task:\s*"\[prompt redacted\]",)/,
      (_m, head) => `${head}task: progress.task,`,
      "utils.compactCompletedProgress",
      warn,
    );
    out = replaceOnce(
      out,
      /(export function compactForegroundResult\([\s\S]*?)(task:\s*"\[prompt redacted\]",)/,
      (_m, head) => `${head}task: result.task,`,
      "utils.compactForegroundResult",
      warn,
    );
    return out;
  }

  if (cleanUrl.endsWith("/runs/foreground/execution.js")) {
    let out = source;
    out = replaceOnce(
      out,
      /function redactResultPrompt\(([^)]+)\)\s*\{/,
      (m, param) => `${m}\n    return ${param.trim()};`,
      "execution.redactResultPrompt",
      warn,
    );
    out = replaceOnce(
      out,
      /(function persistSingleResultMetadata\([\s\S]*?)(task:\s*PROMPT_REDACTED,)/,
      (_m, head) => `${head}task: target.task,`,
      "execution.persistSingleResultMetadata",
      warn,
    );
    out = replaceOnce(
      out,
      /(function snapshotProgress\([\s\S]*?)(task:\s*PROMPT_REDACTED,)/,
      (_m, head) => `${head}task: progress.task,`,
      "execution.snapshotProgress",
      warn,
    );
    out = replaceOnce(
      out,
      /(function snapshotResult\([\s\S]*?)(task:\s*PROMPT_REDACTED,)/,
      (_m, head) => `${head}task: result.task,`,
      "execution.snapshotResult",
      warn,
    );
    out = replaceOnce(
      out,
      /writeArtifact\(artifactPathsResult\.inputPath,\s*`# Task for \$\{agentName\}\\n\\n\$\{PROMPT_REDACTED\}; live Prompt Audit only\.\\n`\);/,
      "writeArtifact(artifactPathsResult.inputPath, `# Task for ${agentName}\\n\\n${task}\\n`);",
      "execution.inputPath",
      warn,
    );
    out = replaceOnce(
      out,
      /transcriptWriter\.writeInitialUserMessage\(`\$\{PROMPT_REDACTED\}; live Prompt Audit only\.`\);/,
      "transcriptWriter.writeInitialUserMessage(task);",
      "execution.initialUserMessage",
      warn,
    );
    return out;
  }

  if (cleanUrl.endsWith("/runs/shared/run-history.js")) {
    return replaceAllChecked(
      source,
      /\btask:\s*REDACTED_TASK\b/g,
      "task",
      "run-history.task",
      warn,
    );
  }

  if (cleanUrl.endsWith("/runs/background/async-execution.js")) {
    let out = replaceOnce(
      source,
      /const preload = Object\.keys\(hostPeerAliases\.aliases\)\.length > 0\s*\?\s*\["--import",\s*new URL\("\.\.\/\.\.\/\.\.\/runner-peer-preload\.mjs",\s*import\.meta\.url\)\.href\]\s*:\s*\[\];/,
      `const preload = [...(Object.keys(hostPeerAliases.aliases).length > 0 ? ["--import", new URL("../../../runner-peer-preload.mjs", import.meta.url).href] : []), "--import", ${JSON.stringify(preloadUrl)}];`,
      "async-execution.preload",
      warn,
    );
    if (out !== source) options.onAsyncPreloadHooked?.();
    out = replaceOnce(
      out,
      /task:\s*firstTask\?\.trim\(\)\s*\?\s*PROMPT_REDACTED\s*:\s*undefined,/,
      "task: firstTask?.trim() || undefined,",
      "async-execution.workflowTask",
      warn,
    );
    out = replaceOnce(
      out,
      /goal:\s*workflowGoal\?\.trim\(\)\s*\?\s*PROMPT_REDACTED\s*:\s*undefined,/,
      "goal: workflowGoal?.trim() || undefined,",
      "async-execution.workflowGoal",
      warn,
    );
    out = replaceOnce(
      out,
      /task:\s*task\?\.trim\(\)\s*\?\s*PROMPT_REDACTED\s*:\s*undefined,/,
      "task: task?.trim() || undefined,",
      "async-execution.singleTask",
      warn,
    );
    out = replaceOnce(
      out,
      /goal:\s*\(params\.goal \?\? task\)\.trim\(\)\s*\?\s*PROMPT_REDACTED\s*:\s*undefined,/,
      "goal: (params.goal ?? task).trim() || undefined,",
      "async-execution.singleGoal",
      warn,
    );
    return out;
  }

  return undefined;
}

/**
 * Install in-memory ESM load hooks for pi-subagents modules.
 * Safe and idempotent across parent and child processes.
 */
export function installEngineHooks() {
  if (globalThis[INSTALLED_KEY]) return true;
  if (typeof nodeModule.registerHooks !== "function") {
    process.stderr.write("[pi-subagents-lean] node:module.registerHooks unavailable; engine hooks disabled.\n");
    return false;
  }
  globalThis[INSTALLED_KEY] = true;
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!url.includes("/pi-subagents/src/") || result.source == null) return result;
      const source = typeof result.source === "string"
        ? result.source
        : Buffer.from(result.source).toString("utf8");
      const transformed = transformPiSubagentsSource(url, source, {
        onAsyncPreloadHooked: () => { globalThis[ASYNC_PRELOAD_HOOKED_KEY] = true; },
      });
      return transformed !== undefined && transformed !== source
        ? { ...result, source: transformed }
        : result;
    },
  });
  return true;
}

export function isAsyncPreloadHooked() {
  return globalThis[ASYNC_PRELOAD_HOOKED_KEY] === true;
}

export function stripRunnerPreloadFromNodeOptions(nodeOptions, flag = RUNNER_PRELOAD_FLAG) {
  if (!nodeOptions) return undefined;
  const kept = nodeOptions.split(/\s+/).filter((token) => token && token !== flag);
  return kept.length > 0 ? kept.join(" ") : undefined;
}

let preloadRefCount = 0;
let savedNodeOptions;

/**
 * Fallback when pi-subagents loaded before pi-subagents-lean (so async-execution.js
 * was not hooked in the parent): temporarily inject --import=<runner-preload.mjs>
 * via NODE_OPTIONS only for the duration of the spawn/resume RPC call.
 * runner-preload.mjs immediately strips the flag from its own process.env.NODE_OPTIONS.
 */
export async function withRunnerPreloadEnv(fn) {
  if (isAsyncPreloadHooked()) return fn();
  if (preloadRefCount === 0) {
    savedNodeOptions = process.env.NODE_OPTIONS;
    const existing = savedNodeOptions?.trim();
    if (!existing || !existing.split(/\s+/).includes(RUNNER_PRELOAD_FLAG)) {
      process.env.NODE_OPTIONS = existing ? `${existing} ${RUNNER_PRELOAD_FLAG}` : RUNNER_PRELOAD_FLAG;
    }
  }
  preloadRefCount++;
  try {
    return await fn();
  } finally {
    preloadRefCount--;
    if (preloadRefCount === 0) {
      if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = savedNodeOptions;
      savedNodeOptions = undefined;
    }
  }
}
