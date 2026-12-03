import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
  STAGING_READY_FLAGS,
  assessStagingGate,
  main,
  runNightlyEval,
} from "./eval-nightly.mjs";

const allReady = Object.fromEntries(STAGING_READY_FLAGS.map((flag) => [flag, "true"]));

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
  it("returns unavailable without calling the runner when staging is not ready", () => {
    const runEval = vi.fn(() => ({ status: 0 }));
    const outcome = runNightlyEval({}, runEval);
    expect(runEval).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      status: "unavailable",
      reason: "staging secrets are not set (T-004); nightly eval did not run",
      missing: [...STAGING_READY_FLAGS],
    });
  });

  it("runs the eval and surfaces a non-zero exit when staging is ready", () => {
    const runEval = vi.fn(() => ({ status: 7 }));
    expect(runNightlyEval(allReady, runEval)).toEqual({ status: "ran", exitCode: 7 });
    expect(runEval).toHaveBeenCalledOnce();
  });
});

describe("main CLI exit codes", () => {
  it("exits 0 with unavailable when keys are missing (schedule stays green)", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(main({})).toBe(0);
    expect(log.mock.calls[0]?.[0]).toMatch(/^unavailable:/);
    log.mockRestore();
  });
});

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
  });
});

/** Drop YAML `#` comments (whole-line and trailing) so prose cannot satisfy or trip a check. */
function withoutComments(yml) {
  return yml.replace(/(^|\s)#.*$/gm, "$1");
}
