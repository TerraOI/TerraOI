#!/usr/bin/env node
// CI: verify commits on main arrived through merged, reviewed PRs (beside the protect-main ruleset, T-004).
// Fails closed: any API error or unverifiable range is a violation.
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, BASE_BRANCH (default main), SUPERVISOR_LOGINS (comma list),
//      BEFORE + AFTER (push range) or SHAS (space-separated), FORCED ("true"),
//      CHECK_OPEN_VIOLATIONS ("true": also fail while policy-violation issues are open),
//      CODEOWNERS_PATHS (colon-separated; default .github/CODEOWNERS): every copy is read and the
//      lists are unioned with GUARD_FLOOR (#63). main-guard passes the pre-push copy and the pushed one.
// Writes `violations` (markdown list) to $GITHUB_OUTPUT; exits 1 on any violation.
import { appendFileSync, readFileSync } from "node:fs";
import { attributeStacked, evaluate, mergedInto, protectedPatternsFrom } from "./provenance.mjs";

const env = process.env;
const base = env.BASE_BRANCH || "main";
const supervisors = (env.SUPERVISOR_LOGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const MAX_COMPARE = 250; // compare API returns at most this many commits

async function api(path) {
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}${path}`, {
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json" },
  });
  if (!r.ok) throw new Error(`GitHub API ${path} -> ${r.status}`);
  return r.json();
}
const MAX_FILE_PAGES = 30; // the pulls/files API stops at 3000 files

/** Every item of a paged list. */
async function all(path) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await api(`${path}?per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

/** Every commit of a PR. The API stops at 250, so the PR's own count decides whether that is all (#654). */
async function prCommits(number) {
  const { commits: expected } = await api(`/pulls/${number}`);
  const commits = await all(`/pulls/${number}/commits`);
  if (commits.length !== expected) throw new Error(`PR #${number} has ${expected} commits; only ${commits.length} could be read`);
  return commits;
}

/** Every changed path of a PR. Throws past the API's limit, so the guard fails closed. */
async function prFiles(number) {
  const files = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const batch = await api(`/pulls/${number}/files?per_page=100&page=${page}`);
    for (const f of batch) {
      files.push(f.filename);
      if (f.previous_filename) files.push(f.previous_filename); // a rename out of a protected path counts
    }
    if (batch.length < 100) return files;
  }
  throw new Error(`PR #${number} changes more files than the API lists`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function resolveRange() {
  if (env.SHAS) return { shas: env.SHAS.split(/\s+/).filter(Boolean), rangeProblem: null };
  if (!env.AFTER) return { shas: [], rangeProblem: "no commit range given" };
  if (!env.BEFORE || /^0+$/.test(env.BEFORE)) return { shas: [env.AFTER], rangeProblem: "branch created (no previous commit to compare)" };
  try {
    const cmp = await api(`/compare/${env.BEFORE}...${env.AFTER}`);
    const shas = cmp.commits.map((c) => c.sha);
    if (cmp.total_commits > shas.length || shas.length >= MAX_COMPARE) {
      return { shas, rangeProblem: `range has ${cmp.total_commits} commits; only ${shas.length} verifiable` };
    }
    return { shas, rangeProblem: null };
  } catch (e) {
    return { shas: [env.AFTER], rangeProblem: e.message };
  }
}

async function pullsFor(sha) {
  // PR association can lag a few seconds right after a merge; retry before judging.
  let pulls = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    pulls = await api(`/commits/${sha}/pulls`);
    if (mergedInto(pulls, base).length > 0) return pulls;
    // Already tied to a PR merged elsewhere (a stacked PR): waiting won't change that.
    if (pulls.some((p) => p.merged_at)) return pulls;
    await sleep(5000);
  }
  return pulls;
}

let result;
try {
  const codeownersPaths = (env.CODEOWNERS_PATHS || ".github/CODEOWNERS").split(":").filter(Boolean);
  const protectedPatterns = protectedPatternsFrom(codeownersPaths.map((p) => readFileSync(p, "utf8")));
  const { shas, rangeProblem } = await resolveRange();
  const commits = [];
  for (const sha of shas) commits.push({ sha, pulls: await pullsFor(sha) });
  const commitsByPr = {};
  const reviewsByPr = {};
  const filesByPr = {};
  for (const { number } of commits.flatMap((c) => mergedInto(c.pulls, base))) {
    if (number in commitsByPr) continue;
    commitsByPr[number] = await prCommits(number);
    reviewsByPr[number] = await all(`/pulls/${number}/reviews`);
    filesByPr[number] = await prFiles(number);
  }
  // Stacked PRs: credit orphans to a main-merged PR in this range that lists them.
  const shasByPr = Object.fromEntries(Object.entries(commitsByPr).map(([number, list]) => [number, list.map((c) => c.sha)]));
  const attributed = attributeStacked(commits, shasByPr, base);
  let openViolations = [];
  if (env.CHECK_OPEN_VIOLATIONS === "true") {
    const issues = await api(`/issues?labels=policy-violation&state=open&per_page=100`);
    openViolations = issues.filter((i) => !i.pull_request).map((i) => i.number);
  }
  result = evaluate({ forced: env.FORCED === "true", rangeProblem, openViolations, commits: attributed, reviewsByPr, commitsByPr, supervisors, base, protectedPatterns, filesByPr });
} catch (e) {
  result = { ok: false, violations: [{ sha: "(check)", reason: `provenance check failed closed: ${e.message}` }] };
}

const list = result.violations.map((v) => `- \`${v.sha}\`: ${v.reason}`).join("\n");
if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `violations<<EOF\n${list}\nEOF\n`);
if (result.ok) {
  console.log(`Provenance OK on ${base}: every checked commit came through a merged, reviewed PR.`);
} else {
  console.error(`Provenance violations on ${base}:\n${list}`);
  process.exit(1);
}
