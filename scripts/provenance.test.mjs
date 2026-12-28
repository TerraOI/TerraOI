import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { attributeStacked, BUILDERS, evaluate as judge, isDocsOnly, mergedInto, GUARD_FLOOR, parseCodeowners, protectedPatternsFrom, reviewProblem, touchesProtected } from "./provenance.mjs";

const pr = { number: 7, merged_at: "2026-11-05T00:00:00Z", base: { ref: "main" }, user: { login: "alice" }, head: { sha: "h2" } };
const review = (state) => (login, commit_id = "h2") => ({ user: { login }, state, commit_id });
const approve = review("APPROVED");
const requestChanges = review("CHANGES_REQUESTED");
const by = (author, committer = author) => ({ author: author && { login: author }, committer: committer && { login: committer } });

/** A PR by alice, who wrote its one commit. bob builds, wyu610 supervises. */
const problem = (over = {}) =>
  reviewProblem(over.pr ?? pr, { reviews: [], commits: [by("alice")], files: ["src/a.ts"], supervisors: ["wyu610"], builders: ["alice", "bob"], ...over });
/** `evaluate`, where each PR has one commit by its opener unless the case says otherwise. */
const evaluate = ({ commits = [], ...rest }) => {
  const prs = commits.flatMap((c) => c.pulls);
  return judge({ commits, commitsByPr: Object.fromEntries(prs.map((p) => [p.number, [by(p.user.login)]])), builders: ["alice", "bob"], ...rest });
};

describe("mergedInto", () => {
  it("keeps only PRs merged into main", () => {
    expect(mergedInto([pr, { ...pr, merged_at: null }, { ...pr, base: { ref: "dev" } }])).toEqual([pr]);
  });
});

describe("reviewProblem", () => {
  it("accepts a non-author approval of the final commit", () => expect(problem({ reviews: [approve("bob")] })).toBeNull());
  it("rejects self-approval", () => expect(problem({ reviews: [approve("alice")] })).toMatch(/no approval/));
  it("rejects a stale approval of an earlier commit", () => expect(problem({ reviews: [approve("bob", "h1")] })).toMatch(/no approval/));
  it("ignores comments when finding the latest decision", () =>
    expect(problem({ reviews: [approve("bob"), review("COMMENTED")("bob")] })).toBeNull());
  it("does not count a dismissed approval", () => expect(problem({ reviews: [review("DISMISSED")("bob")] })).toMatch(/no approval/));
});

describe("an approval by someone who worked on the PR does not count (#654)", () => {
  const reviews = [approve("bob")];
  it.each([
    ["wrote a commit", [by("alice"), by("bob")]],
    ["committed another person's commit", [by("alice", "bob")]],
    ["pressed Update branch, which commits as GitHub", [by("alice"), by("bob", "web-flow")]],
  ])("the approver %s", (_what, commits) => expect(problem({ reviews, commits })).toMatch(/no approval/));
  it("another reviewer's approval still counts", () =>
    expect(problem({ reviews: [approve("bob"), approve("wyu610")], commits: [by("alice"), by("bob")] })).toBeNull());
  it("a supervisor who pushed a commit cannot approve a protected change", () =>
    expect(problem({ reviews: [approve("wyu610")], commits: [by("alice"), by("wyu610")], needsSupervisor: true })).toMatch(/no approval/));
});

describe("a commit that GitHub links to nobody fails (#1035 N1)", () => {
  const reviews = [approve("bob"), approve("wyu610")];
  it.each([
    ["author", by(null, "alice")],
    ["committer", by("alice", null)],
    ["author or committer", by(null)],
  ])("with no known %s, whoever approved", (_what, commit) => {
    expect(problem({ reviews, commits: [by("alice"), commit] })).toMatch(/PR #7 has a commit that GitHub links to no account/);
    expect(problem({ reviews, commits: [by("alice"), commit], needsSupervisor: true })).toMatch(/links to no account/);
  });
  it("control: the same approvals pass when every commit is known", () =>
    expect(problem({ reviews, commits: [by("alice"), by("alice", "web-flow")], needsSupervisor: true })).toBeNull());
});

describe("only the supervisor and the builders review (#654)", () => {
  it.each(["mallory", "github-actions[bot]"])("an approval from %s does not count", (login) =>
    expect(problem({ reviews: [approve(login)] })).toMatch(/no approval/));
  it("their change requests do not block either", () =>
    expect(problem({ reviews: [approve("bob"), requestChanges("mallory")] })).toBeNull());
  it("the repository's own list names the builder, and never a supervisor by accident", () => expect(BUILDERS).toEqual(["wyuinline"]));
});

describe("an open change request blocks (#654)", () => {
  const blocked = /open change request from bob/;
  it("from another reviewer, also on an earlier commit", () =>
    expect(problem({ reviews: [requestChanges("bob", "h1"), approve("wyu610")] })).toMatch(blocked));
  it("after that reviewer's own approval", () => expect(problem({ reviews: [approve("bob"), requestChanges("bob")] })).toMatch(blocked));
  it("until that reviewer approves", () => expect(problem({ reviews: [requestChanges("bob", "h1"), approve("bob")] })).toBeNull());
  it("or it is dismissed", () => expect(problem({ reviews: [review("DISMISSED")("bob", "h1"), approve("wyu610")] })).toBeNull());
  it("a second, dismissed one does not close the first", () =>
    expect(problem({ reviews: [requestChanges("bob", "h1"), review("DISMISSED")("bob"), approve("wyu610")] })).toMatch(blocked));
  it("from someone who also pushed to the PR", () =>
    expect(problem({ reviews: [requestChanges("bob"), approve("wyu610")], commits: [by("alice"), by("bob")] })).toMatch(blocked));
  it("on a supervisor's docs-only PR too", () =>
    expect(problem({ pr: { ...pr, user: { login: "wyu610" } }, commits: [by("wyu610")], files: ["docs/FAQ.md"], reviews: [requestChanges("bob")] })).toMatch(blocked));
});

describe("the supervisor exemptions (#302, #654)", () => {
  const bySup = (over) => problem({ pr: { ...pr, user: { login: "wyu610" } }, commits: [by("wyu610")], ...over });
  const docs = ["docs/FAQ.md", "AGENTS.md"];
  it("exempt a docs-only PR", () => expect(bySup({ files: docs })).toBeNull());
  it("accept commits that GitHub made for the supervisor", () => expect(bySup({ files: docs, commits: [by("wyu610", "web-flow")] })).toBeNull());
  it("are not cancelled by a co-author line for an AI agent", () =>
    expect(bySup({ files: docs, commits: [{ ...by("wyu610"), commit: { message: "x\n\nCo-Authored-By: Claude <noreply@anthropic.com>" } }] })).toBeNull());
  it.each([
    ["a builder's commit", [by("wyu610"), by("bob")]],
    ["a commit with no known author", [by("wyu610"), by(null, "wyu610")]],
    ["no commits at all", []],
  ])("do not apply with %s", (_what, commits) => {
    expect(bySup({ files: docs, commits })).toMatch(/no approval/);
    expect(bySup({ files: ["supabase/migrations/x.sql"], commits, needsSupervisor: true, reviews: [approve("alice")] })).toMatch(/without a supervisor approval/);
  });
  it("do not cover code, or an unknown file list", () => {
    expect(bySup({ files: ["src/a.ts"] })).toMatch(/no approval/);
    expect(bySup({ files: undefined })).toMatch(/no approval/);
  });
  it("never let a supervisor approve their own code PR", () => expect(bySup({ reviews: [approve("wyu610")] })).toMatch(/no approval/));
});

describe("an unreadable commit list fails (#654)", () => {
  it("whatever the reviews say", () => {
    expect(problem({ reviews: [approve("bob")], commits: undefined })).toMatch(/commit list/);
    expect(judge({ commits: [{ sha: "a", pulls: [pr] }], reviewsByPr: { 7: [approve("bob")] }, builders: ["bob"] }).ok).toBe(false);
  });
});

describe("evaluate", () => {
  const ok = { sha: "a", pulls: [pr] };
  it("passes reviewed, merged commits", () =>
    expect(evaluate({ commits: [ok], reviewsByPr: { 7: [approve("bob")] } }).ok).toBe(true));
  it("flags a direct commit", () =>
    expect(evaluate({ commits: [{ sha: "b", pulls: [] }] }).violations[0].sha).toBe("b"));
  it("flags merged-but-unreviewed", () => expect(evaluate({ commits: [ok], reviewsByPr: {} }).ok).toBe(false));
  it("always flags a force-push", () =>
    expect(evaluate({ forced: true, commits: [ok], reviewsByPr: { 7: [approve("bob")] } }).ok).toBe(false));
  it("fails closed when the range is unknown", () =>
    expect(evaluate({ rangeProblem: "compare API 404" }).ok).toBe(false));
  it("blocks while a policy-violation issue is open", () =>
    expect(evaluate({ openViolations: [3], commits: [ok], reviewsByPr: { 7: [approve("bob")] } }).ok).toBe(false));
});

describe("attributeStacked", () => {
  // #29: commits first merged by #23 into a feature branch, then brought to main by #26.
  const stacked = { number: 23, merged_at: "2026-11-05T00:00:00Z", base: { ref: "feat/x" }, user: { login: "alice" }, head: { sha: "s1" } };
  const carrier = { number: 26, merged_at: "2026-11-05T01:00:00Z", base: { ref: "main" }, user: { login: "alice" }, head: { sha: "m1" } };
  const commits = [{ sha: "s1", pulls: [stacked] }, { sha: "m1", pulls: [carrier] }];

  it("credits an orphan commit to a main-merged PR in the range that lists it", () => {
    const out = attributeStacked(commits, { 26: ["s1", "m1"] });
    expect(mergedInto(out[0].pulls).map((p) => p.number)).toEqual([26]);
    expect(evaluate({ commits: out, reviewsByPr: { 26: [approve("bob", "m1")] } }).ok).toBe(true);
  });
  it("still flags an orphan that no main-merged PR lists (a direct push)", () => {
    const out = attributeStacked([{ sha: "d1", pulls: [] }, commits[1]], { 26: ["m1"] });
    expect(evaluate({ commits: out, reviewsByPr: { 26: [approve("bob", "m1")] } }).violations.map((v) => v.sha)).toEqual(["d1"]);
  });
  it("keeps the review rule: the carrier PR itself must be approved", () => {
    const out = attributeStacked(commits, { 26: ["s1", "m1"] });
    expect(evaluate({ commits: out, reviewsByPr: { 26: [] } }).ok).toBe(false);
  });
  it("leaves commits that already have a main-merged PR untouched", () => {
    expect(attributeStacked(commits, { 26: ["s1", "m1"] })[1]).toBe(commits[1]);
  });
});

describe("protected paths come from CODEOWNERS (#63)", () => {
  const patterns = parseCodeowners("# comment\n/supabase/migrations/   @wyu610\n/AGENTS.md  @wyu610\n");
  it("reads anchored folders and files", () => expect(patterns).toEqual(["supabase/migrations/", "AGENTS.md"]));
  it("parses the repository's own CODEOWNERS", () =>
    expect(parseCodeowners(readFileSync(".github/CODEOWNERS", "utf8"))).toContain(".github/"));
  it("fails closed on a glob, an unanchored pattern or an empty list", () => {
    expect(() => parseCodeowners("*.sql @x")).toThrow();
    expect(() => parseCodeowners("docs/ @x")).toThrow();
    expect(() => parseCodeowners("# nothing\n")).toThrow();
  });
  it("matches folder prefixes and exact files only", () => {
    expect(touchesProtected(["supabase/migrations/x.sql"], patterns)).toBe(true);
    expect(touchesProtected(["AGENTS.md"], patterns)).toBe(true);
    expect(touchesProtected(["AGENTS.md.bak", "supabase/seed.sql", "docs/AGENTS.md"], patterns)).toBe(false);
  });

  const sup = ["wyu610"];
  const ok = { sha: "a", pulls: [pr] };
  const run = (files, reviews) =>
    evaluate({ commits: [ok], reviewsByPr: { 7: reviews }, supervisors: sup, protectedPatterns: patterns, filesByPr: files === undefined ? {} : { 7: files } });
  it("passes a protected path approved by a supervisor on the final commit", () =>
    expect(run(["supabase/migrations/x.sql"], [approve("wyu610")]).ok).toBe(true));
  it("flags a protected path approved only by a non-supervisor", () => {
    const r = run(["supabase/migrations/x.sql"], [approve("bob")]);
    expect(r.ok).toBe(false);
    expect(r.violations[0].reason).toMatch(/protected path merged without a supervisor approval/);
  });
  it("does not count a stale supervisor approval", () =>
    expect(run(["supabase/migrations/x.sql"], [approve("bob"), approve("wyu610", "h1")]).ok).toBe(false));
  it("passes an unprotected path with any non-author approval", () =>
    expect(run(["src/app/page.tsx"], [approve("bob")]).ok).toBe(true));
  it("treats a PR whose file list is unknown as protected (fails closed)", () =>
    expect(run(undefined, [approve("bob")]).ok).toBe(false));
  const bySupervisor = (files, reviews) =>
    evaluate({ commits: [{ sha: "a", pulls: [{ ...pr, user: { login: "wyu610" } }] }], reviewsByPr: { 7: reviews }, supervisors: sup, protectedPatterns: patterns, filesByPr: files === undefined ? {} : { 7: files } });
  it("exempts a supervisor-authored docs-only PR, protected or not (#302)", () =>
    expect(bySupervisor(["AGENTS.md", "docs/COORDINATION.md"], []).ok).toBe(true));
  it("flags a supervisor-authored code PR with no second approval (#302)", () => {
    const r = bySupervisor(["src/platform/identity/tenancy-data-api.ts"], []);
    expect(r.ok).toBe(false);
    expect(r.violations[0].reason).toMatch(/no approval on its final commit/);
  });
  it("passes a supervisor-authored protected code PR once a builder approves the final head (#302)", () =>
    expect(bySupervisor(["supabase/migrations/x.sql"], [approve("bob")]).ok).toBe(true));
  it("flags a supervisor-authored guard change with no second approval (#302)", () =>
    expect(bySupervisor(["scripts/provenance.mjs", "docs/COORDINATION.md"], []).ok).toBe(false));
  it("flags a supervisor-authored workflow change with no second approval (#302)", () =>
    expect(bySupervisor([".github/workflows/deploy-staging.yml"], []).ok).toBe(false));
  it("does not exempt a supervisor-authored PR whose file list is unknown (#302, fails closed)", () =>
    expect(bySupervisor(undefined, []).ok).toBe(false));
});

describe("the protected list cannot be narrowed by the change it judges (#63)", () => {
  const before = "/supabase/migrations/ @wyu610\n/.github/ @wyu610\n";
  const after = "/.github/ @wyu610\n"; // a PR deleted the migrations line
  it("unions every CODEOWNERS copy, so a removed line still protects", () =>
    expect(touchesProtected(["supabase/migrations/x.sql"], protectedPatternsFrom([before, after]))).toBe(true));
  it("always protects CODEOWNERS, the workflows and the guard's own code", () => {
    const p = protectedPatternsFrom(["/docs/plan/ @wyu610\n"]);
    for (const f of [".github/CODEOWNERS", ".github/workflows/main-guard.yml", "scripts/provenance.mjs", "scripts/check-pr-provenance.mjs"]) {
      expect(touchesProtected([f], p)).toBe(true);
    }
    expect(GUARD_FLOOR).toContain(".github/");
  });
  it("fails closed with no CODEOWNERS copy at all", () => expect(() => protectedPatternsFrom([])).toThrow());
  it("flags a guard change approved only by a non-supervisor", () =>
    expect(
      evaluate({ commits: [{ sha: "a", pulls: [pr] }], reviewsByPr: { 7: [approve("bob")] }, supervisors: ["wyu610"], protectedPatterns: protectedPatternsFrom([after]), filesByPr: { 7: ["scripts/provenance.mjs"] } }).ok,
    ).toBe(false));
});

describe("isDocsOnly (#302)", () => {
  it("accepts docs/ paths and root-level markdown", () =>
    expect(isDocsOnly(["docs/plan/x.md", "docs/decisions/0012.md", "AGENTS.md", "README.md"])).toBe(true));
  it("rejects code, config, workflows, nested non-docs markdown and the guard", () => {
    for (const f of ["src/a.ts", "wrangler.jsonc", ".github/CODEOWNERS", ".claude/commands/x.md", "scripts/README.md", "scripts/provenance.mjs"]) {
      expect(isDocsOnly(["docs/FAQ.md", f])).toBe(false);
    }
  });
  it("rejects an empty or missing list", () => {
    expect(isDocsOnly([])).toBe(false);
    expect(isDocsOnly(undefined)).toBe(false);
  });
});

describe("what the docs call protected is protected (#655)", () => {
  const patterns = parseCodeowners(readFileSync(".github/CODEOWNERS", "utf8"));
  it.each([
    "src/proxy.ts", "src/proxy.test.ts", "src/proxy.loopback.test.ts", "supabase/tests/database/001_function_privileges.test.sql",
    "src/platform/site/handle-pilot-inquiry.ts", "eslint.config.mjs", "vitest.config.ts", "next.config.ts",
  ])("%s", (file) => expect(touchesProtected([file], patterns)).toBe(true));
  it("package.json is not, so a dependency PR needs no supervisor", () => expect(touchesProtected(["package.json"], patterns)).toBe(false));
});

describe("check-pr-provenance.mjs reads whole lists (#654)", () => {
  const sha = "a".repeat(40);
  const merged = { number: 7, merged_at: "2026-12-27T00:00:00Z", base: { ref: "main" }, user: { login: "wyuinline" }, head: { sha } };
  const page = (path, n, items) => ({ [`${path}?per_page=100&page=${n}`]: items });
  const comments = Array.from({ length: 100 }, () => ({ user: { login: "wyu610" }, state: "COMMENTED" }));
  const approval = { user: { login: "wyu610" }, state: "APPROVED", commit_id: sha };

  function run({ count = 1, commits = [{ sha, ...by("wyuinline") }], reviews = [[approval]] } = {}) {
    const routes = {
      [`/commits/${sha}/pulls`]: [merged],
      "/pulls/7": { commits: count },
      ...page("/pulls/7/commits", 1, commits),
      ...page("/pulls/7/files", 1, [{ filename: "src/a.ts" }]),
      ...Object.assign({}, ...reviews.map((items, i) => page("/pulls/7/reviews", i + 1, items))),
    };
    const stub = `const routes = ${JSON.stringify(routes)};
      globalThis.fetch = async (url) => { const body = routes[url.split("/repos/o/r")[1]]; return { ok: body !== undefined, status: 404, json: async () => body }; };`;
    const env = { ...process.env, GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "synthetic", SHAS: sha, SUPERVISOR_LOGINS: "wyu610", BASE_BRANCH: "", GITHUB_OUTPUT: "", CHECK_OPEN_VIOLATIONS: "", CODEOWNERS_PATHS: "" };
    const done = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, "scripts/check-pr-provenance.mjs"], { encoding: "utf8", env });
    return { status: done.status, said: done.stdout + done.stderr };
  }

  it("passes a reviewed PR", () => expect(run()).toMatchObject({ status: 0, said: expect.stringContaining("Provenance OK") }));
  it("fails when GitHub lists fewer commits than the PR has", () =>
    expect(run({ count: 251 })).toMatchObject({ status: 1, said: expect.stringContaining("PR #7 has 251 commits; only 1 could be read") }));
  it("fails when the approver pushed to the PR", () =>
    expect(run({ count: 2, commits: [{ sha: "b", ...by("wyu610") }, { sha, ...by("wyuinline") }] })).toMatchObject({ status: 1, said: expect.stringContaining("no approval") }));
  it("fails when GitHub links a commit to no account", () =>
    expect(run({ count: 2, commits: [{ sha: "b", ...by(null) }, { sha, ...by("wyuinline") }] })).toMatchObject({ status: 1, said: expect.stringContaining("links to no account") }));
  it("sees a change request past the first hundred reviews", () =>
    expect(run({ reviews: [[approval, ...comments.slice(1)], [{ ...approval, state: "CHANGES_REQUESTED" }]] })).toMatchObject({ status: 1, said: expect.stringContaining("open change request from wyu610") }));
});
