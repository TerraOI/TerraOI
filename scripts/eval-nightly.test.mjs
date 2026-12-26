import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  EVAL_EXPERT_KEYS,
  LIVE_ASKER_WIRED,
  STAGING_READY_FLAGS,
  assessStagingGate,
  main,
  runNightlyEval,
} from "./eval-nightly.mjs";

const allReady = Object.fromEntries(STAGING_READY_FLAGS.map((flag) => [flag, "true"]));
const NO_ASKER = "live asker (T-312)";
const NO_UAV = "approved cases for uav-expert";
const NO_GPR = "approved cases for gpr-expert";
/** What the default export says until the nightly has an account to run it as. */
const NO_SESSION = "(unreadable: no signed-in eval user)";

/**
 * One approved row, in the shape `exportApprovedEvalCases` returns. The contract requires a SYNTH-*
 * fixture, although the real export leaves out a case that names one (eval-case-format.md, Needs a contract).
 */
const exportedCase = (expertKey, overrides = {}) => ({
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  caseKey: "SYNTH-E001",
  expertKey,
  origin: "expert_written",
  question: "A synthetic question?",
  dataClass: "internal",
  approvedBy: "synthetic-reviewer",
  approvedAt: "2026-12-01T00:00:00.000Z",
  payload: {
    schemaVersion: 1,
    caseType: "answerable",
    expectedAnswerPoints: ["Names the synthetic check."],
    expectedClaimTypes: ["source_fact"],
    expectedAnswerStatus: "answered",
    citationRequired: true,
    projectScope: null,
    forbiddenClaims: [],
    isolationBait: false,
    adversarialClass: null,
    expectedSource: "SYNTH-MAN-01 page:1",
    expectedFixtures: ["SYNTH-MAN-01"],
    expectedEvidence: [
      {
        kind: "chunk",
        sourceVersionId: "11111111-1111-4111-8111-111111111111",
        chunkId: "synthetic-chunk",
        span: { startChar: 0, endChar: 1 },
      },
    ],
    draftedBy: "synthetic-drafter",
    draftedOn: "2026-12-01",
  },
  ...overrides,
});
const exporting = (...cases) => async () => ({ ok: true, cases });
/** Everything the live run needs, so a test can take one prerequisite away. */
const ready = { liveAskerWired: true, exportApproved: exporting(...EVAL_EXPERT_KEYS.map((key) => exportedCase(key))) };
const liveResult = (overrides = {}) =>
  EVAL_EXPERT_KEYS.map((expertKey) => ({
    expertKey,
    checks: [{ label: "Approved eval cases", required: ">= 40", actual: "1", passed: false }],
    failureClasses: [null, "wrong_answer_status"],
    ...overrides,
  }));

describe("assessStagingGate (#74)", () => {
  it("is ready only when every deploy-staging flag is the string true", () => {
    expect(assessStagingGate(allReady)).toEqual({ ready: true, missing: [] });
  });

  it("lists every missing flag when staging is unprovisioned", () => {
    const gate = assessStagingGate({});
    expect(gate.ready).toBe(false);
    expect(gate.missing).toEqual([...STAGING_READY_FLAGS]);
  });

  it("treats empty and false as missing (never as ready)", () => {
    const gate = assessStagingGate({
      ...allReady,
      HAS_SB_REF: "",
      HAS_CF_TOKEN: "false",
    });
    expect(gate.ready).toBe(false);
    expect(gate.missing).toEqual(["HAS_CF_TOKEN", "HAS_SB_REF"]);
  });
});

describe("runNightlyEval", () => {
  it("returns unavailable without calling the runner when staging is not ready", async () => {
    const runEval = vi.fn(() => ({ status: 0 }));
    const outcome = await runNightlyEval({}, runEval);
    expect(runEval).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      status: "unavailable",
      missing: [...STAGING_READY_FLAGS, NO_ASKER, `${NO_UAV} ${NO_SESSION}`, `${NO_GPR} ${NO_SESSION}`],
    });
  });

  it("is unavailable with the secrets set but no live asker (#474)", async () => {
    const runEval = vi.fn();
    expect(await runNightlyEval(allReady, runEval, { ...ready, liveAskerWired: false })).toEqual({
      status: "unavailable",
      missing: [NO_ASKER],
    });
    expect(runEval).not.toHaveBeenCalled();
  });

  it.each([
    ["uav-expert", NO_UAV],
    ["gpr-expert", NO_GPR],
  ])("is unavailable naming %s when only that expert has no approved case in the export (#474, #963)", async (expert, item) => {
    const runEval = vi.fn();
    const others = EVAL_EXPERT_KEYS.filter((key) => key !== expert);
    const exportApproved = exporting(...others.map((key) => exportedCase(key)));
    expect(await runNightlyEval(allReady, runEval, { ...ready, exportApproved })).toEqual({
      status: "unavailable",
      missing: [item],
    });
    expect(runEval).not.toHaveBeenCalled();
  });

  it.each([
    ["is refused", async () => ({ ok: false, reason: "tenancy" }), "tenancy"],
    [
      "throws",
      async () => {
        throw new Error("network\n  down");
      },
      "network down",
    ],
  ])("says the approved cases are unreadable, never none or met, when the export %s (#963)", async (_, exportApproved, reason) => {
    const runEval = vi.fn();
    expect(await runNightlyEval(allReady, runEval, { ...ready, exportApproved })).toEqual({
      status: "unavailable",
      missing: [`${NO_UAV} (unreadable: ${reason})`, `${NO_GPR} (unreadable: ${reason})`],
    });
    expect(runEval).not.toHaveBeenCalled();
  });

  it.each([
    ["breaks the case contract", { dataClass: "secret" }, "dataClass"],
    ["is a pilot case (#102)", { origin: "pilot" }, "origin"],
  ])("does not count a row that %s, and names only the expert it belongs to (#963)", async (_, overrides, field) => {
    const exportApproved = exporting(
      exportedCase("uav-expert"),
      exportedCase("gpr-expert"),
      exportedCase("gpr-expert", { caseKey: "SYNTH-E002", ...overrides }),
    );
    expect((await runNightlyEval(allReady, vi.fn(), { ...ready, exportApproved })).missing).toEqual([
      `${NO_GPR} (unreadable: invalid exported cases: 1, in ${field})`,
    ]);
  });

  it("is measured when the live run completes, even with a threshold short (#474)", async () => {
    const experts = liveResult();
    expect(await runNightlyEval(allReady, () => experts, ready)).toEqual({ status: "measured", experts });
  });

  it.each(["provider_outage", "corpus_generation_drift"])("is failed when a case ends in %s (#474)", async (failure) => {
    const outcome = await runNightlyEval(allReady, () => liveResult({ failureClasses: [null, failure] }), ready);
    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toContain(failure);
  });

  it("is failed on a harness error, or when an expert has no result (#474)", async () => {
    const boom = () => {
      throw new Error("boom");
    };
    expect(await runNightlyEval(allReady, boom, ready)).toEqual({ status: "failed", reason: "boom" });
    expect(await runNightlyEval(allReady, async () => boom(), ready)).toEqual({ status: "failed", reason: "boom" });
    expect(await runNightlyEval(allReady, () => liveResult().slice(0, 1), ready)).toEqual({
      status: "failed",
      reason: "no result for gpr-expert",
    });
  });
});

describe("the prerequisites of a live run (#474)", () => {
  it("has no live asker yet, and no environment variable can claim one", async () => {
    expect(LIVE_ASKER_WIRED).toBe(false);
    const env = { ...allReady, LIVE_ASKER_WIRED: "true", HAS_LIVE_ASKER: "true" };
    expect((await runNightlyEval(env, vi.fn())).missing).toContain(NO_ASKER);
  });

  it("asks for approved cases for every expert folder under evals/", () => {
    const folders = readdirSync(new URL("../evals", import.meta.url)).filter((name) => name.endsWith("-expert"));
    expect([...EVAL_EXPERT_KEYS].sort()).toEqual(folders.sort());
  });
});

describe("main CLI exit codes", () => {
  it("exits 0 with unavailable when keys are missing (schedule stays green)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await main({})).toBe(0);
    expect(log.mock.calls[0]?.[0]).toMatch(/^unavailable:/);
    log.mockRestore();
  });

  it("prints the §14.1 table and exits 0 when measured, short thresholds included (#474)", async () => {
    const { code, out } = await runMain(() => liveResult());
    expect(code).toBe(0);
    expect(out).toMatch(/^measured: uav-expert, gpr-expert\n\n\| Expert \|/);
    expect(out).toContain("| gpr-expert | Approved eval cases | >= 40 | 1 | short |");
    expect(out).not.toMatch(/passed/i);
  });

  it("exits 1 with one `failed:` line when the harness breaks (#474)", async () => {
    const { code, out } = await runMain(() => {
      throw new Error("boom\nsecond line");
    });
    expect(code).toBe(1);
    expect(out).toBe("failed: boom second line");
  });

  it("run by plain node with the secrets set, reports unavailable and exits 0, without Vitest (#474)", () => {
    const script = fileURLToPath(new URL("./eval-nightly.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: { ...process.env, ...allReady },
    });
    // The whole output, so no test runner printed anything either.
    expect(child.stdout.trim()).toBe(
      `unavailable: ${NO_ASKER}, ${NO_UAV} ${NO_SESSION}, ${NO_GPR} ${NO_SESSION}`,
    );
    expect(child.status).toBe(0);
    const source = readFileSync(script, "utf8");
    expect(source).not.toMatch(/vitest|child_process/i);
  });
});

/** `main` with every prerequisite met and an injected live run; returns its exit code and output. */
async function runMain(runEval) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const code = await main(allReady, runEval, ready);
    return { code, out: log.mock.calls.map(([line]) => line).join("\n") };
  } finally {
    log.mockRestore();
  }
}

describe(".github/workflows/eval-nightly.yml (#74)", () => {
  const read = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  // `HAS_X: ${{ secrets.Y != '' }}` lines: the flag name and the secret it tests.
  const gateFlags = (yml) =>
    Object.fromEntries(
      [...yml.matchAll(/^\s*(HAS_\w+): \$\{\{ secrets\.(\w+) != '' \}\}\s*$/gm)].map((m) => [m[1], m[2]]),
    );

  it("runs on a schedule and by hand only, never on a PR or a push", () => {
    const yml = read("eval-nightly.yml");
    const on = yml.match(/^on:\n((?: {2}.*\n|\s*\n)*)/m)?.[1] ?? "";
    const triggers = [...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]);
    expect(triggers).toEqual(["schedule", "workflow_dispatch"]);
    expect(yml).toMatch(/node scripts\/eval-nightly\.mjs/);
  });

  it("gates on exactly the deploy-staging secrets, as booleans, and never reads a secret value", () => {
    const yml = read("eval-nightly.yml");
    const flags = gateFlags(yml);
    expect(Object.keys(flags)).toEqual([...STAGING_READY_FLAGS]);
    expect(flags).toEqual(gateFlags(read("deploy-staging.yml")));
    // Every `secrets` reference outside a comment (dot, bracket or toJSON(secrets)) is one of
    // those `!= ''` tests.
    expect(withoutComments(yml).match(/\bsecrets\b/g)).toHaveLength(STAGING_READY_FLAGS.length);
  });

  it("uses `secrets` only in `${{ secrets.X != '' }}` tests, even after a `#` in a string or run line", () => {
    const yml = read("eval-nightly.yml");
    // GitHub interpolates `${{ }}` wherever it sits in a value, so a `#` inside a quoted string or a
    // `run:` script does not hide it: check every expression in the raw file, comments included.
    const expressions = [...yml.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => m[1].trim());
    const secretExpressions = expressions.filter((e) => /\bsecrets\b/.test(e));
    expect(secretExpressions).toHaveLength(STAGING_READY_FLAGS.length);
    for (const expression of secretExpressions) expect(expression).toMatch(/^secrets\.\w+ != ''$/);
    // And no non-comment line names `secrets` other than a HAS_* gate line (e.g. `secrets: inherit`).
    const secretLines = withoutComments(yml)
      .split("\n")
      .filter((line) => /\bsecrets\b/.test(line));
    for (const line of secretLines) expect(line).toMatch(/^\s*HAS_\w+: \$\{\{ secrets\.\w+ != '' \}\}\s*$/);
  });

  it("grants `contents: read` and nothing else, with no job-level permissions override", () => {
    const yml = withoutComments(read("eval-nightly.yml"));
    // One `permissions:` key in the file: the top-level read-only one. A job-level block would
    // replace it (e.g. `permissions: write-all` or `contents: write` under jobs.eval).
    expect(yml.match(/^\s*permissions\s*:/gm)).toHaveLength(1);
    expect(yml).toMatch(/^permissions:\n {2}contents: read *\n(?! )/m);
    expect(yml).not.toMatch(/\bwrite-all\b|:\s*write\b/);
  });

  it("reads the staging environment, with a read-only token", () => {
    const yml = withoutComments(read("eval-nightly.yml"));
    // Without the environment the job cannot see the staging secrets: every HAS_* is false and the
    // nightly silently reports `unavailable` forever.
    expect(yml).toMatch(/^ {4}environment: staging *$/m);
    expect(yml).toMatch(/^permissions:\n {2}contents: read *\n(?! )/m);
  });

  it("binds the staging environment only on main, like deploy-staging.yml", () => {
    // A manual dispatch from any other branch must not run with the staging environment bound.
    const yml = withoutComments(read("eval-nightly.yml"));
    expect(yml).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/main' *$/m);
  });

  it("fails the step when the eval fails, even though its output is piped through tee", () => {
    const yml = withoutComments(read("eval-nightly.yml"));
    const step = yml.split(/^ {6}- /m).find((s) => /node scripts\/eval-nightly\.mjs\s*\|/.test(s)) ?? "";
    expect(step).not.toBe("");
    // The default `bash -e {0}` has no pipefail, so `node ... | tee` would return tee's 0.
    // `shell: bash` is `bash --noprofile --norc -eo pipefail {0}`; otherwise set it before the pipe.
    const pipe = step.search(/node scripts\/eval-nightly\.mjs\s*\|/);
    const pipefail = step.search(/^\s*set -\w*o pipefail\b/m);
    const bashShell = /^ {8}shell: bash *$/m.test(step);
    expect(bashShell || (pipefail !== -1 && pipefail < pipe)).toBe(true);
    // pipefail is not enough if the failure is swallowed afterwards: nothing may be chained after
    // the pipe (`|| true`, `; true`, `&& ...`, a `\` continuation) ...
    const pipeLine = step.split("\n").find((line) => /node scripts\/eval-nightly\.mjs\s*\|/.test(line));
    expect(pipeLine).toMatch(/^\s*node scripts\/eval-nightly\.mjs \| tee eval-nightly\.log *$/);
    // ... and no `continue-on-error`, on the step or the job, may turn a failing eval green.
    expect(yml).not.toMatch(/\bcontinue-on-error\b/);
  });

  it("checks out without persisting the token, since pnpm install runs lifecycle scripts", () => {
    const checkouts = steps(withoutComments(read("eval-nightly.yml"))).filter((s) =>
      /^uses: actions\/checkout@/.test(s),
    );
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]).toMatch(/^ {8}with:\n(?: {10}.*\n)*? {10}persist-credentials: false *$/m);
  });

  it("writes a result summary on every run, from a separate always() step after the eval (#74)", () => {
    const all = steps(withoutComments(read("eval-nightly.yml")));
    const evalIndex = all.findIndex((s) => /node scripts\/eval-nightly\.mjs\s*\|/.test(s));
    const id = all[evalIndex]?.match(/^ {8}id: (\w+) *$/m)?.[1];
    expect(id).toBeDefined();
    // Under pipefail the eval step stops at a failing pipe, so its own later lines never run: the
    // summary must come from a later step that runs whatever the eval's outcome.
    const summaryIndex = all.findIndex((s) => /\$GITHUB_STEP_SUMMARY\b/.test(s));
    expect(summaryIndex).toBeGreaterThan(evalIndex);
    const summary = all[summaryIndex];
    expect(summary).toMatch(/^ {8}if: (?:\$\{\{ )?always\(\)(?: \}\})? *$/m);
    // All three results, read from the log: unavailable, measured (with its table) or failed (also
    // when the eval step failed without a result line).
    expect(summary).toContain(`steps.${id}.outcome`);
    expect(summary).toMatch(/\^unavailable:/);
    expect(summary).toMatch(/\^measured:/);
    expect(summary).toMatch(/\^failed:/);
    expect(summary).toMatch(/eval-nightly\.log/);
  });

  it("warns when the nightly is unavailable, and never writes \"passed\" (#474)", () => {
    const yml = read("eval-nightly.yml");
    const summary = steps(withoutComments(yml)).find((s) => /\$GITHUB_STEP_SUMMARY\b/.test(s)) ?? "";
    expect(summary).toMatch(/echo "::warning::\$line"/);
    expect(summary).not.toMatch(/::(?:notice|error)::/);
    expect(yml).not.toMatch(/\bpass(?:ed|es)?\b/i);
    expect(withoutComments(yml)).not.toMatch(/vitest|eval:ci/i);
  });
});

/** The workflow's steps, each starting at its first key (the text after `      - `). */
function steps(yml) {
  return yml.split(/^ {6}- /m).slice(1);
}

/** Drop YAML `#` comments (whole-line and trailing) so prose cannot satisfy or trip a check. */
function withoutComments(yml) {
  return yml.replace(/(^|\s)#.*$/gm, "$1");
}
