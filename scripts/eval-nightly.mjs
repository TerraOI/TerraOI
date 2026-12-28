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

import process from "node:process";

import { requireAppModule } from "./app-modules.mjs";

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
 * False until this job has a signed-in eval user and a gateway, and calls `runLiveEvalExperts`
 * (src/platform/evals/live-eval-runner.ts; #474 ruling §1). A code change only: never read from the environment.
 */
export const LIVE_ASKER_WIRED = false;

/** A case that ends in one of these measured the infrastructure, not the expert (failure-classes.ts). */
const INFRASTRUCTURE_FAILURES = ["provider_outage", "corpus_generation_drift"];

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
 * @typedef {import("../src/platform/evals/export-approved-cases").ExportApprovedEvalCasesOutcome} ExportOutcome
 */

/**
 * Approved cases for one expert in the database export (#963: no approved case is committed). Throws
 * when the count is not known.
 * @param {string} expertKey
 * @param {ExportOutcome | { ok: false, reason: string }} exported
 * @returns {number}
 */
function countApprovedCases(expertKey, exported) {
  if (!exported.ok) throw new Error(exported.reason);
  const { exportedCasesToEvalCases } = requireAppModule("platform/evals/export-approved-cases.ts");
  const { cases, refused } = exportedCasesToEvalCases(exported.cases.filter((row) => row.expertKey === expertKey));
  if (refused.length > 0) {
    const fields = [...new Set(refused.flatMap((row) => row.fields))].join(" and ");
    throw new Error(`invalid exported cases: ${refused.length}, in ${fields}`);
  }
  return cases.length;
}

/**
 * The two prerequisites besides the secrets; tests inject their own. The export runs as a signed-in user
 * (ADR-0016). The nightly has none until the T-312 PR that wires the live asker, so no count is known.
 */
const PREREQUISITES = {
  liveAskerWired: LIVE_ASKER_WIRED,
  exportApproved: async () => ({ ok: false, reason: "no signed-in eval user" }),
};

/**
 * @typedef {{ label: string, required: string, actual: string, passed: boolean }} Check
 *   One row of `evaluatePublishGate` (src/platform/evals/thresholds.ts).
 * @typedef {{ expertKey: string, checks: Check[], failureClasses: (string | null)[] }} ExpertResult
 */

/**
 * Run the live eval only when every prerequisite is met; otherwise name each missing one.
 * @param {Record<string, string | undefined>} env
 * @param {() => ExpertResult[] | Promise<ExpertResult[]>} [runEval]
 * @param {{ liveAskerWired: boolean, exportApproved: () => Promise<ExportOutcome | { ok: false, reason: string }> }} [prerequisites]
 * @returns {Promise<{ status: "unavailable", missing: string[] } | { status: "measured", experts: ExpertResult[] } | { status: "failed", reason: string }>}
 */
export async function runNightlyEval(env, runEval = liveAskerNotWired, prerequisites = PREREQUISITES) {
  const missing = [...assessStagingGate(env).missing];
  if (!prerequisites.liveAskerWired) missing.push("live asker (T-312)");
  const exported = await prerequisites.exportApproved().catch((error) => ({ ok: false, reason: oneLine(error) }));
  for (const expertKey of EVAL_EXPERT_KEYS) {
    const item = `approved cases for ${expertKey}`;
    try {
      if (countApprovedCases(expertKey, exported) < 1) missing.push(item);
    } catch (error) {
      missing.push(`${item} (unreadable: ${oneLine(error)})`);
    }
  }
  if (missing.length > 0) return { status: "unavailable", missing };

  try {
    const experts = await runEval();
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
 * @param {Parameters<typeof runNightlyEval>[1]} [runEval]
 * @param {Parameters<typeof runNightlyEval>[2]} [prerequisites]
 * @returns {Promise<number>}
 */
export async function main(env = process.env, runEval = undefined, prerequisites = undefined) {
  const outcome = await runNightlyEval(env, runEval, prerequisites);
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
  process.exitCode = await main();
}
