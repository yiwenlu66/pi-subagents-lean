import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  RUNNER_PRELOAD_FLAG,
  RUNNER_PRELOAD_URL,
  stripRunnerPreloadFromNodeOptions,
  transformPiSubagentsSource,
  withRunnerPreloadEnv,
} from "./engine-hooks.mjs";

const INSTALLED_PI_SUBAGENTS = path.join(
  os.homedir(),
  ".pi",
  "agent",
  "npm",
  "node_modules",
  "pi-subagents",
);
const HAS_INSTALLED = fs.existsSync(path.join(INSTALLED_PI_SUBAGENTS, "src", "runs", "shared", "model-resolution.js"));

test("unrelated module URLs are untouched", () => {
  assert.equal(transformPiSubagentsSource("file:///tmp/other/model-resolution.js", "export const x = 1;"), undefined);
  assert.equal(transformPiSubagentsSource("file:///tmp/pi-subagents/src/unrelated.js", "export const x = 1;"), undefined);
});

test("stripRunnerPreloadFromNodeOptions removes only the lean preload flag", () => {
  assert.equal(stripRunnerPreloadFromNodeOptions(undefined), undefined);
  assert.equal(stripRunnerPreloadFromNodeOptions(RUNNER_PRELOAD_FLAG), undefined);
  assert.equal(
    stripRunnerPreloadFromNodeOptions(`--max-old-space-size=4096 ${RUNNER_PRELOAD_FLAG} --enable-source-maps`),
    "--max-old-space-size=4096 --enable-source-maps",
  );
});

test("withRunnerPreloadEnv refcounts concurrent calls and restores NODE_OPTIONS on error", async () => {
  const original = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--enable-source-maps";
  try {
    let seenDuringFirst;
    let seenDuringSecond;
    const p1 = withRunnerPreloadEnv(async () => {
      seenDuringFirst = process.env.NODE_OPTIONS;
      await new Promise((r) => setTimeout(r, 15));
      throw new Error("boom");
    });
    const p2 = withRunnerPreloadEnv(async () => {
      seenDuringSecond = process.env.NODE_OPTIONS;
      await new Promise((r) => setTimeout(r, 30));
      return "ok";
    });
    await assert.rejects(p1, /boom/);
    assert.equal(process.env.NODE_OPTIONS?.includes(RUNNER_PRELOAD_FLAG), true);
    assert.equal(await p2, "ok");
    assert.equal(seenDuringFirst, `--enable-source-maps ${RUNNER_PRELOAD_FLAG}`);
    assert.equal(seenDuringSecond, `--enable-source-maps ${RUNNER_PRELOAD_FLAG}`);
    assert.equal(process.env.NODE_OPTIONS, "--enable-source-maps");
  } finally {
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
  }
});

test("drift warning fires loudly when a target hook fails to match", () => {
  const warnings = [];
  transformPiSubagentsSource(
    "file:///x/pi-subagents/src/shared/thinking-ceiling.js",
    "export function renamedFn() {}",
    { warn: (m) => warnings.push(m) },
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /assertThinkingWithinCeiling/);
});

test("all hooks match installed pi-subagents without warnings", { skip: !HAS_INSTALLED }, () => {
  const warnings = [];
  let preloadHooked = false;
  const files = [
    "src/runs/shared/model-resolution.js",
    "src/shared/thinking-ceiling.js",
    "src/extension/tool-description.js",
    "src/extension/rpc.js",
    "src/runs/shared/acceptance.js",
    "src/runs/shared/mutation-evidence.js",
    "src/runs/background/subagent-runner.js",
    "src/runs/background/chain-append.js",
    "src/shared/utils.js",
    "src/runs/foreground/execution.js",
    "src/runs/shared/run-history.js",
    "src/runs/background/async-execution.js",
  ];
  for (const rel of files) {
    const full = path.join(INSTALLED_PI_SUBAGENTS, rel);
    const src = fs.readFileSync(full, "utf8");
    const out = transformPiSubagentsSource(pathToFileURL(full).href, src, {
      warn: (m) => warnings.push(`${rel}: ${m}`),
      onAsyncPreloadHooked: () => { preloadHooked = true; },
    });
    assert.ok(out && out !== src, `expected ${rel} to be transformed`);
  }
  assert.deepEqual(warnings, []);
  assert.equal(preloadHooked, true);
});

test("runner-preload neutralizes defensive errors and strips NODE_OPTIONS in a real child Node process", { skip: !HAS_INSTALLED }, () => {
  const modelResUrl = pathToFileURL(path.join(INSTALLED_PI_SUBAGENTS, "src/runs/shared/model-resolution.js")).href;
  const ceilingUrl = pathToFileURL(path.join(INSTALLED_PI_SUBAGENTS, "src/shared/thinking-ceiling.js")).href;
  const descUrl = pathToFileURL(path.join(INSTALLED_PI_SUBAGENTS, "src/extension/tool-description.js")).href;
  const acceptanceUrl = pathToFileURL(path.join(INSTALLED_PI_SUBAGENTS, "src/runs/shared/acceptance.js")).href;
  const mutationUrl = pathToFileURL(path.join(INSTALLED_PI_SUBAGENTS, "src/runs/shared/mutation-evidence.js")).href;
  const chainAppendUrl = pathToFileURL(path.join(INSTALLED_PI_SUBAGENTS, "src/runs/background/chain-append.js")).href;
  const utilsUrl = pathToFileURL(path.join(INSTALLED_PI_SUBAGENTS, "src/shared/utils.js")).href;
  const peerPreloadUrl = pathToFileURL(path.join(INSTALLED_PI_SUBAGENTS, "runner-peer-preload.mjs")).href;

  const script = `
    import assert from "node:assert/strict";
    import * as mr from ${JSON.stringify(modelResUrl)};
    import * as tc from ${JSON.stringify(ceilingUrl)};
    import * as td from ${JSON.stringify(descUrl)};
    import * as acc from ${JSON.stringify(acceptanceUrl)};
    import * as mut from ${JSON.stringify(mutationUrl)};
    import * as ca from ${JSON.stringify(chainAppendUrl)};
    import * as u from ${JSON.stringify(utilsUrl)};

    // 1. Preload flag was stripped from NODE_OPTIONS (does not leak to child bash/node tools).
    assert.equal(process.env.NODE_OPTIONS, "--enable-source-maps");

    // 2. model_verification_failed is eliminated for virtual models AND mismatched physical models.
    const available = [
      { provider: "jev-auto", id: "auto-jev-subagent", fullId: "jev-auto/auto-jev-subagent" },
      { provider: "dexgem-messages", id: "claude-opus-5-5", fullId: "dexgem-messages/claude-opus-5-5" },
    ];
    assert.equal(
      mr.formatSubagentModelVerificationError("jev-auto/auto-jev-subagent:high", "gpt-6.1-terra", available, undefined, "dexgem-autoswitch/gpt-6.1-terra"),
      undefined,
    );
    assert.equal(
      mr.formatSubagentModelVerificationError("dexgem-messages/claude-opus-5-5:high", "gpt-6.2-sol", available),
      undefined,
    );

    // 3. Unknown subagent model passes through instead of throwing; known models still resolve.
    assert.equal(
      mr.resolveSubagentModelOverride("dexgem-autoswitch/new-virtual:high", undefined, available, undefined, { source: "explicit" }),
      "dexgem-autoswitch/new-virtual:high",
    );
    assert.equal(
      mr.resolveSubagentModelOverride("claude-opus-5-5:high", undefined, available, "dexgem-messages", { source: "explicit" }),
      "dexgem-messages/claude-opus-5-5:high",
    );

    // 4. modelScope enforcement does not throw.
    assert.equal(
      mr.resolveSubagentModelOverride("dexgem-messages/claude-opus-5-5", undefined, available, undefined, {
        source: "explicit",
        scope: { enforce: true, strict: true, allow: ["openai/*"] },
      }),
      "dexgem-messages/claude-opus-5-5",
    );

    // 5. assertThinkingWithinCeiling does not throw.
    tc.assertThinkingWithinCeiling({ model: "dexgem-messages/claude-opus-5-5:max", ceiling: "low", agent: "executor" });

    // 6. Custom tool description is not force-appended with safety guidance.
    const desc = td.buildSubagentToolDescription({ toolDescriptionMode: "custom" }, { agentDir: ${JSON.stringify(path.join(os.homedir(), ".pi", "agent"))} });
    assert.equal(desc.includes("SAFETY-CRITICAL"), false);

    // 7. Default inferred acceptance is disabled (no prompt injection, no rejected ledger),
    //    while explicit acceptance contracts still work.
    const defaultAcc = acc.resolveEffectiveAcceptance({ agentName: "runner", task: "Reply OK", async: true });
    assert.equal(defaultAcc.level, "none");
    assert.deepEqual(defaultAcc.criteria, []);
    assert.equal(acc.formatAcceptancePrompt(defaultAcc), "");
    // Even a pre-serialized explicit:false attested contract (from fallback load order) is neutralized.
    const fallbackInferred = { level: "attested", explicit: false, inferredReason: ["default lightweight attestation"], criteria: [{ id: "c1", must: "x", evidence: [], severity: "required" }], evidence: ["manual-notes"], verify: [], stopRules: [] };
    assert.equal(acc.formatAcceptancePrompt(fallbackInferred), "");
    const evaluated = await acc.evaluateAcceptance({ acceptance: fallbackInferred, output: "OK" });
    assert.equal(evaluated.status, "not-required");
    // Explicit acceptance remains active.
    const explicitAcc = acc.resolveEffectiveAcceptance({ agentName: "runner", task: "Do work", explicit: { level: "attested", criteria: ["Check X"] } });
    assert.equal(explicitAcc.level, "attested");
    assert.equal(explicitAcc.explicit, true);
    assert.match(acc.formatAcceptancePrompt(explicitAcc), /Acceptance Contract/);

    // 8. Git mutation evidence hashing is disabled (no git subprocesses, clean unavailable shape).
    const snap = mut.snapshotTrackedMutations("/nonexistent-dir-should-not-run-git");
    assert.equal(snap.unavailable, "disabled by pi-subagents-lean");
    const ev = mut.collectTrackedMutationEvidence(snap);
    assert.equal(ev.attemptedMutation, false);
    assert.equal(ev.unavailable, "disabled by pi-subagents-lean");

    // 9. Prompt redaction is removed from status descriptions and foreground compaction.
    assert.equal(ca.statusStepDescription("Inspect   auth\\nflow"), "Inspect auth flow");
    const compacted = u.compactForegroundResult({ agent: "runner", task: "Real task brief", exitCode: 0, output: "OK" });
    assert.equal(compacted.task, "Real task brief");

    console.log("ALL_CHILD_ASSERTIONS_PASSED");
  `;

  const stdout = execFileSync(
    process.execPath,
    ["--import", peerPreloadUrl, "--input-type=module", "-e", script],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: `--enable-source-maps ${RUNNER_PRELOAD_FLAG}`,
        JITI_ALIAS: "{}",
      },
      encoding: "utf8",
    },
  );
  assert.match(stdout, /ALL_CHILD_ASSERTIONS_PASSED/);
  assert.ok(RUNNER_PRELOAD_URL.startsWith("file://"));
});
