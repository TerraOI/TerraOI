// Runs the baseline step exactly as .github/workflows/main-guard.yml carries it, against a fake API.
// The code lives inline in the workflow on purpose: it chooses which commit's scripts to trust, so it
// cannot itself be loaded from a commit that has not been judged yet.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// Almost every case starts node or bash, and one polls 40 times: over the 5 s default on a busy Windows machine.
vi.setConfig({ testTimeout: 60_000 });

const workflow = readFileSync(".github/workflows/main-guard.yml", "utf8").replace(/\r\n/g, "\n");
const deploy = readFileSync(".github/workflows/deploy-staging.yml", "utf8").replace(/\r\n/g, "\n");
const inline = /<<'BASELINE'\n([\s\S]*?)\n\s*BASELINE\n/.exec(workflow)?.[1] ?? "";

const [OLD, SKIPPED, BEFORE, AFTER] = ["a", "b", "c", "d"].map((c) => c.repeat(40));
const CHECK = "Every new commit came through a merged PR";
const ISSUE = "Open a policy-violation issue";
const RECORDED = "Recorded on the open violation issue";
const run = (id, head_sha, conclusion = "success", extra = {}) => ({
  id,
  head_sha,
  conclusion,
  event: "push",
  head_repository: { full_name: "o/r" },
  path: ".github/workflows/main-guard.yml",
  ...extra,
});
const jobs = (check, issue, recorded = "skipped") => ({
  jobs: [{ name: "provenance", steps: [{ name: CHECK, conclusion: check }, { name: RECORDED, conclusion: recorded }, { name: ISSUE, conclusion: issue }] }],
});

/** `routes` maps a path fragment to a JSON body; an unlisted path answers 500. */
function baseline({ before = BEFORE, routes }) {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  try {
    const out = join(dir, "out");
    writeFileSync(out, "");
    const fake = `const routes = ${JSON.stringify(routes)};
globalThis.fetch = async (url) => {
  const hit = Object.keys(routes).find((k) => String(url).includes(k));
  return hit ? Response.json(routes[hit]) : new Response("", { status: 500 });
};\n`;
    const done = spawnSync(process.execPath, ["--input-type=module"], {
      input: fake + inline,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "99", GH_TOKEN: "x", BEFORE: before, AFTER },
    });
    return { status: done.status, start: /^start=(.*)$/m.exec(readFileSync(out, "utf8"))?.[1] ?? null, problem: /^problem=(.*)$/m.exec(readFileSync(out, "utf8"))?.[1] ?? null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** The run list, plus a passing check step for every successful run (a failed one brings its own). */
const history = (...runs) => ({
  ...Object.fromEntries(runs.filter((r) => r.conclusion === "success").map((r) => [`/runs/${r.id}/jobs`, jobs("success", "skipped")])),
  "/runs?": { workflow_runs: runs },
});
const ahead = (sha) => ({ [`/compare/${sha}...`]: { status: "ahead" } });

describe("main-guard baseline: the range starts at the last commit the guard judged", () => {
  it("is carried inline by the workflow", () => expect(inline).toContain("GITHUB_OUTPUT"));

  it("keeps an ordinary push's own range", () =>
    expect(baseline({ routes: { ...history(run(1, BEFORE)), ...ahead(BEFORE) } })).toEqual({ status: 0, start: BEFORE, problem: null }));

  it("reaches back over a push that never ran the guard", () =>
    expect(baseline({ before: SKIPPED, routes: { ...history(run(1, OLD)), ...ahead(OLD) } }).start).toBe(OLD));

  it("works on a scheduled run, which has no previous commit", () =>
    expect(baseline({ before: "", routes: { ...history(run(1, OLD)), ...ahead(OLD) } }).start).toBe(OLD));

  it("passes over this run and a run that died before judging", () =>
    expect(
      baseline({ routes: { ...history(run(99, AFTER), run(3, SKIPPED, "failure"), run(2, OLD)), "/runs/3/jobs": { jobs: [{ name: "provenance", steps: [] }] }, ...ahead(OLD) } }).start,
    ).toBe(OLD));

  it("passes over a failed verdict that was never recorded in an issue", () =>
    expect(baseline({ routes: { ...history(run(3, SKIPPED, "failure"), run(2, OLD)), "/runs/3/jobs": jobs("failure", "failure"), ...ahead(OLD) } }).start).toBe(OLD));

  it.each([
    ["in a new issue", "success", "skipped"],
    ["on the open issue", "skipped", "success"],
  ])("accepts a failed verdict recorded %s, so a resolved violation does not block main forever", (_n, issue, recorded) =>
    expect(baseline({ routes: { ...history(run(3, SKIPPED, "failure"), run(2, OLD)), "/runs/3/jobs": jobs("failure", issue, recorded), ...ahead(SKIPPED) } }).start).toBe(SKIPPED));

  it("passes over a failed check that recorded nothing: the issue step was skipped and there is no marker", () =>
    expect(baseline({ routes: { ...history(run(3, SKIPPED, "failure"), run(2, OLD)), "/runs/3/jobs": jobs("failure", "skipped"), ...ahead(OLD) } }).start).toBe(OLD));

  it("uses the push's own range when a later push was judged first", () =>
    expect(baseline({ routes: { ...history(run(1, OLD)), [`/compare/${OLD}...`]: { status: "behind" }, ...ahead(BEFORE) } }).start).toBe(BEFORE));

  // A force-push with no run, then a push back onto a descendant of the judged commit: BEFORE is on a
  // side line no run judged, so it must not supply the guard.
  it.each([
    ["ahead of the baseline", { [`/compare/${OLD}...${BEFORE}`]: { status: "diverged" }, ...ahead(OLD) }],
    ["behind the baseline", { [`/compare/${OLD}...`]: { status: "behind" }, [`/compare/${BEFORE}...${OLD}`]: { status: "diverged" } }],
  ])("never trusts a BEFORE that diverged from the judged commit, with the push %s", (_n, compare) => {
    const r = baseline({ routes: { ...compare, ...history(run(1, OLD)) } });
    expect(r.start).toBeNull();
    expect(r.problem).toContain(`${BEFORE} is diverged relative to ${OLD}`);
  });

  it.each([
    ["a pull_request run from a head branch named main", { event: "pull_request" }],
    ["a fork's run", { head_repository: { full_name: "fork/r" } }],
    ["a run of another workflow file", { path: ".github/workflows/other.yml" }],
  ])("never takes %s as the baseline", (_n, extra) =>
    expect(baseline({ routes: { ...history(run(5, AFTER, "success", extra), run(2, OLD)), ...ahead(OLD) } }).start).toBe(OLD));

  it("does not count a successful run whose check step did not pass", () =>
    expect(baseline({ routes: { ...history(run(5, AFTER), run(2, OLD)), "/runs/5/jobs": jobs("skipped", "skipped"), ...ahead(OLD) } }).start).toBe(OLD));

  it("never starts a push later than its own BEFORE", () =>
    expect(
      baseline({ routes: { [`/compare/${OLD}...${BEFORE}`]: { status: "behind" }, ...history(run(1, OLD)), ...ahead(OLD) } }).start,
    ).toBe(BEFORE));

  it.each([
    ["no judged run", history()],
    ["an API error", {}],
    ["a rewritten history", { ...history(run(1, OLD)), [`/compare/${OLD}...`]: { status: "diverged" } }],
  ])("gives no starting point on %s, so the guard fails closed", (_n, routes) => expect(baseline({ routes }).start).toBeNull());

  it("says why there is no starting point", () =>
    expect(baseline({ routes: { ...history(run(1, OLD)), [`/compare/${OLD}...`]: { status: "diverged" } } }).problem).toContain("diverged"));
});

// Needs a POSIX bash; on Windows that means running the suite from Git Bash.
describe.skipIf(process.platform === "win32" && !process.env.MSYSTEM)("main-guard check step: every failure is recorded", () => {
  const body = workflow.split(`- name: ${CHECK}\n`)[1].split("        run: |\n")[1].split("\n      - name:")[0].replace(/^ {10}/gm, "");

  function check(env, guard = "") {
    const dir = mkdtempSync(join(tmpdir(), "guard-")).replaceAll("\\", "/");
    try {
      writeFileSync(`${dir}/out`, "");
      writeFileSync(`${dir}/check-pr-provenance.mjs`, guard);
      // A stand-in gh that logs its arguments; GH_FAILS makes it fail.
      const script = `gh() { printf '%s\\n' "$*" >> "$GUARD_DIR/gh"; [ -z "${"$"}{GH_FAILS:-}" ]; }\n${body}`;
      writeFileSync(`${dir}/gh`, "");
      const done = spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: `${dir}/out`, GITHUB_REPOSITORY: "o/r", GUARD_DIR: dir, BEFORE: "", PUSH_BEFORE: "", AFTER, FORCED: "", OPEN_ISSUES: "", PROBLEM: "", RUN_URL: "u", ...env },
      });
      return { status: done.status, out: readFileSync(`${dir}/out`, "utf8"), gh: readFileSync(`${dir}/gh`, "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("records the range when the trusted guard dies without a verdict", () => {
    const r = check({ STATE: "trusted", BEFORE }, "throw new Error('boom');");
    expect(r.status).toBe(1);
    expect(r.out).toContain("violations<<EOF");
    expect(r.out).toContain(`${BEFORE}..${AFTER}`);
  });
  it("keeps the guard's own verdict when it gives one", () => {
    const r = check({ STATE: "trusted", BEFORE }, "import fs from 'node:fs'; fs.appendFileSync(process.env.GITHUB_OUTPUT, 'violations<<EOF\\nmine\\nEOF\\n'); process.exit(1);");
    expect(r.status).toBe(1);
    expect(r.out).toBe("violations<<EOF\nmine\nEOF\n");
  });
  it("passes when the guard passes", () => expect(check({ STATE: "trusted", BEFORE })).toMatchObject({ status: 0, out: "" }));
  it("marks a blocked push recorded once the open issue has the comment", () => {
    const r = check({ STATE: "blocked", OPEN_ISSUES: "7", BEFORE: SKIPPED, PUSH_BEFORE: BEFORE });
    expect(r).toMatchObject({ status: 1, out: "recorded=true\n" });
    expect(r.gh).toContain("issue comment 7");
    expect(r.gh).toContain(`${SKIPPED}..${AFTER}`);
    expect(r.gh).toContain("forced: n/a");
    expect(r.gh).not.toContain("no starting point");
  });
  it("comments on a blocked push with no starting point but does not count it as judged", () => {
    const r = check({ STATE: "blocked", OPEN_ISSUES: "7", PUSH_BEFORE: SKIPPED, PROBLEM: "GitHub API /x -> 500" });
    expect(r).toMatchObject({ status: 1, out: "" });
    expect(r.gh).toContain(`${SKIPPED}..${AFTER}`);
    expect(r.gh).toContain("no starting point was found (GitHub API /x -> 500)");
  });
  it("opens a new issue instead when the comment fails, and does not claim it was recorded", () => {
    const r = check({ STATE: "blocked", OPEN_ISSUES: "7", BEFORE, GH_FAILS: "1" });
    expect(r.out).toContain("violations<<EOF");
    expect(r.out).not.toContain("recorded=true");
  });
  it("says why no trusted guard could be loaded, and which range to review", () => {
    const { out } = check({ STATE: "unloadable", PROBLEM: "x is diverged relative to y", PUSH_BEFORE: SKIPPED });
    expect(out).toContain("diverged");
    expect(out).toContain(`${SKIPPED}..${AFTER}`);
    expect(out).toContain("earlier commits may be unverified too");
  });
  it("names the judged range when the starting point is known but its guard could not be loaded", () =>
    expect(check({ STATE: "unloadable", BEFORE: OLD, PUSH_BEFORE: SKIPPED }).out).toContain(`${OLD}..${AFTER}`));

  // deploy-staging's gate, with a gh that answers the run list and then that run's check step.
  it.each([
    ["accepts a pass whose check step passed", "completed success 5", "success", 0],
    ["refuses a pass whose check step was skipped", "completed success 5", "skipped", 1],
    ["refuses a failed run", "completed failure 5", "success", 1],
    ["refuses when no verdict arrives", "null null null", "", 1],
  ])("the deploy gate %s", (_n, verdict, step, status) => {
    const gate = deploy.split("- name: main-guard passed for this commit\n")[1].split("        run: |\n")[1].split("\n      - name:")[0].replace(/^ {10}/gm, "");
    const fake = 'sleep() { :; }\ngh() { case "$2" in */jobs*) echo "$STEP" ;; *) echo "$VERDICT" ;; esac; }\n';
    const done = spawnSync("bash", ["-e", "-o", "pipefail", "-c", fake + gate], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: AFTER, VERDICT: verdict, STEP: step },
    });
    expect(done.status, done.stdout + done.stderr).toBe(status);
  });
});

describe("main-guard and deploy-staging wiring", () => {
  it("loads the guard from the baseline and judges from it", () => {
    expect(workflow.match(/BEFORE: \$\{\{ steps\.baseline\.outputs\.start \}\}/g)).toHaveLength(2);
    expect(workflow).toContain("actions: read");
  });
  it("marks a failure recorded only when the check step says it commented", () =>
    expect(workflow).toContain(`- name: ${RECORDED}\n        if: failure() && steps.check.outputs.recorded == 'true'\n`));
  it("also runs on a schedule and on demand, on main only", () => {
    expect(workflow).toMatch(/\n {2}schedule:\n/);
    expect(workflow).toMatch(/\n {2}workflow_dispatch:\n/);
    expect(workflow).toContain("if: github.ref == 'refs/heads/main'");
  });
  it("deploys only a commit main-guard passed", () => {
    expect(deploy).toContain("main-guard.yml/runs?branch=main&head_sha=$GITHUB_SHA");
    expect(deploy).toContain('select((.event == "push" or .event == "schedule" or .event == "workflow_dispatch") and .head_repository.full_name == env.GITHUB_REPOSITORY)');
    expect(deploy).toContain("actions: read");
    expect(deploy).toContain(`select(.name == "${CHECK}")`);
  });
});
