// Runs the baseline step exactly as .github/workflows/main-guard.yml carries it, against a fake API.
// The code lives inline in the workflow on purpose: it chooses which commit's scripts to trust, so it
// cannot itself be loaded from a commit that has not been judged yet.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(".github/workflows/main-guard.yml", "utf8").replace(/\r\n/g, "\n");
const deploy = readFileSync(".github/workflows/deploy-staging.yml", "utf8").replace(/\r\n/g, "\n");
const inline = /<<'BASELINE'\n([\s\S]*?)\n\s*BASELINE\n/.exec(workflow)?.[1] ?? "";

const [OLD, SKIPPED, BEFORE, AFTER] = ["a", "b", "c", "d"].map((c) => c.repeat(40));
const CHECK = "Every new commit came through a merged PR";
const ISSUE = "Open a policy-violation issue";
const run = (id, head_sha, conclusion = "success", extra = {}) => ({
  id,
  head_sha,
  conclusion,
  event: "push",
  head_repository: { full_name: "o/r" },
  path: ".github/workflows/main-guard.yml",
  ...extra,
});
const jobs = (check, issue) => ({ jobs: [{ name: "provenance", steps: [{ name: CHECK, conclusion: check }, { name: ISSUE, conclusion: issue }] }] });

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
    return { status: done.status, start: /^start=(.*)$/m.exec(readFileSync(out, "utf8"))?.[1] ?? null };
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
    expect(baseline({ routes: { ...history(run(1, BEFORE)), ...ahead(BEFORE) } })).toEqual({ status: 0, start: BEFORE }));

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

  it.each(["success", "skipped"])("accepts a failed verdict recorded in an issue (issue step %s), so a resolved violation does not block main forever", (issue) =>
    expect(baseline({ routes: { ...history(run(3, SKIPPED, "failure"), run(2, OLD)), "/runs/3/jobs": jobs("failure", issue), ...ahead(SKIPPED) } }).start).toBe(SKIPPED));

  it("uses the push's own range when a later push was judged first", () =>
    expect(baseline({ routes: { ...history(run(1, OLD)), [`/compare/${OLD}...`]: { status: "behind" } } }).start).toBe(BEFORE));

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
});

describe("main-guard and deploy-staging wiring", () => {
  it("loads the guard from the baseline and judges from it", () => {
    expect(workflow.match(/BEFORE: \$\{\{ steps\.baseline\.outputs\.start \}\}/g)).toHaveLength(2);
    expect(workflow).toContain("actions: read");
  });
  it("also runs on a schedule and on demand, on main only", () => {
    expect(workflow).toMatch(/\n {2}schedule:\n/);
    expect(workflow).toMatch(/\n {2}workflow_dispatch:\n/);
    expect(workflow).toContain("if: github.ref == 'refs/heads/main'");
  });
  it("deploys only a commit main-guard passed", () => {
    expect(deploy).toContain("main-guard.yml/runs?branch=main&head_sha=$GITHUB_SHA");
    expect(deploy).toContain('select((.event == "push" or .event == "schedule" or .event == "workflow_dispatch") and .head_repository.full_name == env.GITHUB_REPOSITORY)');
    expect(deploy).toContain("actions: read");
  });
});
