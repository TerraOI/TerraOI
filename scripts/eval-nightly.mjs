#!/usr/bin/env node
/**
 * T-312 nightly eval entry (#74, #474): measure the §14.1 thresholds against staging, or report
 * `unavailable` naming each missing prerequisite. An unprovisioned environment is never a red X, and
 * nothing here claims a result that was not measured. The local eval tests run in `pnpm verify`.
 *
 * Prints one result line, `unavailable: …`, `measured: …` (then the threshold table) or `failed: …`,
 * which the workflow's summary step reads.
 *
 * Invoked by `.github/workflows/eval-nightly.yml` and `pnpm eval:nightly`. Not used on PRs.
 */

import { createRequire, registerHooks } from "node:module";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Staging secrets the deploy workflow already gates on; eval needs the same venue. */
export const STAGING_READY_FLAGS = [
  "HAS_CF_TOKEN",
  "HAS_CF_ACCOUNT",
  "HAS_SB_TOKEN",
  "HAS_SB_REF",
  "HAS_SB_PASSWORD",
];

/** The M1 experts; each needs its own approved cases (§14.1). */
export const EVAL_EXPERT_KEYS = ["uav-expert", "gpr-expert"];

/**
 * False until the T-312 PR that builds the staging `GatewayDeps` and calls `runExpertEvalAndPersist`
 * per expert (#474 ruling §1, after T-116 PR-5b). A code change only: never read from the environment.
 */
export const LIVE_ASKER_WIRED = false;

/** A case that ends in one of these measured the infrastructure, not the expert (failure-classes.ts). */
const INFRASTRUCTURE_FAILURES = ["provider_outage", "corpus_generation_drift"];

const SRC_URL = new URL("../src/", import.meta.url).href;
const EVALS_ROOT = fileURLToPath(new URL("../evals", import.meta.url));

/**
 * Pure gate: every flag must be the string `"true"`. Anything else (unset, empty, false) is missing.
 * @param {Record<string, string | undefined>} env
 * @returns {{ ready: boolean, missing: string[] }}
 */
export function assessStagingGate(env) {
  const missing = STAGING_READY_FLAGS.filter((flag) => env[flag] !== "true");
  return { ready: missing.length === 0, missing };
}

/**
 * Approved cases committed for one expert, counted by F35's own loader. Node strips the types of
 * `load-cases.ts` itself; the hook only adds what the bundlers resolve and Node does not: the `@/`
 * alias and extensionless relative imports inside `src/`.
 * @param {string} expertKey
 * @param {string} [evalsRoot]
 * @returns {number}
 */
export function countApprovedCases(expertKey, evalsRoot = EVALS_ROOT) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) return nextResolve(`${SRC_URL}${specifier.slice(2)}.ts`, context);
      if (/^\.\.?\//.test(specifier) && context.parentURL?.startsWith(SRC_URL) && !specifier.endsWith(".ts")) {
        return nextResolve(`${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { loadApprovedEvalCases } = createRequire(import.meta.url)("../src/platform/evals/load-cases.ts");
    return loadApprovedEvalCases(evalsRoot, expertKey).length;
  } finally {
    hooks.deregister();
  }
}

/** The two prerequisites besides the secrets; tests inject their own. */
const PREREQUISITES = { liveAskerWired: LIVE_ASKER_WIRED, countApproved: countApprovedCases };

/**
 * @typedef {{ label: string, required: string, actual: string, passed: boolean }} Check
 *   One row of `evaluatePublishGate` (src/platform/evals/thresholds.ts).
 * @typedef {{ expertKey: string, checks: Check[], failureClasses: (string | null)[] }} ExpertResult
 */

/**
 * Run the live eval only when every prerequisite is met; otherwise name each missing one.
 * @param {Record<string, string | undefined>} env
 * @param {() => ExpertResult[]} [runEval]
 * @param {{ liveAskerWired: boolean, countApproved: (expertKey: string) => number }} [prerequisites]
 * @returns {{ status: "unavailable", missing: string[] } | { status: "measured", experts: ExpertResult[] } | { status: "failed", reason: string }}
 */
export function runNightlyEval(env, runEval = liveAskerNotWired, prerequisites = PREREQUISITES) {
  const missing = [...assessStagingGate(env).missing];
  if (!prerequisites.liveAskerWired) missing.push("live asker (T-312)");
  for (const expertKey of EVAL_EXPERT_KEYS) {
    const item = `approved cases for ${expertKey}`;
    try {
      if (prerequisites.countApproved(expertKey) < 1) missing.push(item);
    } catch (error) {
      missing.push(`${item} (unreadable: ${oneLine(error)})`);
    }
  }
  if (missing.length > 0) return { status: "unavailable", missing };

  try {
    const experts = runEval();
    for (const expertKey of EVAL_EXPERT_KEYS) {
      const result = experts.find((expert) => expert.expertKey === expertKey);
      if (!result) return { status: "failed", reason: `no result for ${expertKey}` };
      const failure = INFRASTRUCTURE_FAILURES.find((name) => result.failureClasses.includes(name));
      if (failure) return { status: "failed", reason: `${failure} in the ${expertKey} run` };
    }
    return { status: "measured", experts };
  } catch (error) {
    return { status: "failed", reason: oneLine(error) };
  }
}

function liveAskerNotWired() {
  throw new Error("the live asker is not wired (T-312)");
}

/** The result must stay on one line: the summary step and the `::warning::` read a single line. */
function oneLine(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {() => ExpertResult[]} [runEval]
 * @param {Parameters<typeof runNightlyEval>[2]} [prerequisites]
 * @returns {number}
 */
export function main(env = process.env, runEval = undefined, prerequisites = undefined) {
  const outcome = runNightlyEval(env, runEval, prerequisites);
  if (outcome.status === "unavailable") {
    console.log(`unavailable: ${outcome.missing.join(", ")}`);
    return 0;
  }
  if (outcome.status === "failed") {
    console.log(`failed: ${outcome.reason}`);
    return 1;
  }
  // A short threshold is a measurement, not a failure: it shows as short and the job stays green.
  console.log(`measured: ${outcome.experts.map((expert) => expert.expertKey).join(", ")}`);
  console.log("");
  console.log("| Expert | §14.1 threshold | Required | Actual | Result |");
  console.log("|---|---|---|---|---|");
  for (const { expertKey, checks } of outcome.experts) {
    for (const { label, required, actual, passed } of checks) {
      console.log(`| ${expertKey} | ${label} | ${required} | ${actual} | ${passed ? "met" : "short"} |`);
    }
  }
  return 0;
}

const entry = process.argv[1] ?? "";
const isDirectRun = entry.endsWith("eval-nightly.mjs");

if (isDirectRun) {
  process.exitCode = main();
}
