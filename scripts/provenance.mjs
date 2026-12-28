// Did changes reach the protected branch through a merged AND reviewed pull request?
// Checks after the merge what the protect-main ruleset let through, its bypass included (T-004, #654).
// Pure functions only; all GitHub API access lives in check-pr-provenance.mjs.

/** PRs among `pulls` that were merged into `base`. */
export function mergedInto(pulls, base = "main") {
  return (Array.isArray(pulls) ? pulls : []).filter((p) => Boolean(p?.merged_at) && p?.base?.ref === base);
}

/**
 * The protected-path list, read from `.github/CODEOWNERS` (the one source of truth, #63).
 * Returns path prefixes without the leading slash: "dir/" for a folder, "FILE" for a file.
 * TerraOI's CODEOWNERS uses only anchored literal paths; a glob, an unanchored pattern or an
 * empty file throws, so the guard fails closed instead of silently protecting less.
 */
export function parseCodeowners(text) {
  const patterns = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const [pattern] = line.split(/\s+/);
    if (!pattern.startsWith("/") || /[*?[\]!\\]/.test(pattern) || pattern === "/") {
      throw new Error(`CODEOWNERS pattern ${JSON.stringify(pattern)} is not an anchored literal path`);
    }
    patterns.push(pattern.slice(1));
  }
  if (patterns.length === 0) throw new Error("CODEOWNERS lists no protected paths");
  return patterns;
}

/**
 * Paths that stay protected whatever any CODEOWNERS copy says: the list itself, the workflows,
 * and the guard's own code. Without this floor, a PR approved by a non-supervisor could remove
 * a line from CODEOWNERS, or weaken the guard, and the next run would trust the result.
 */
export const GUARD_FLOOR = [".github/", "scripts/provenance.mjs", "scripts/check-pr-provenance.mjs"];

/**
 * The protected list the guard enforces: the floor, plus every CODEOWNERS copy it was given
 * (the trusted pre-push copy and the pushed one), so a removal never narrows it.
 */
export function protectedPatternsFrom(codeownersTexts) {
  const texts = Array.isArray(codeownersTexts) ? codeownersTexts : [];
  if (texts.length === 0) throw new Error("no CODEOWNERS copy to read");
  return [...new Set([...GUARD_FLOOR, ...texts.flatMap((t) => parseCodeowners(t))])];
}

/** Does any changed file fall under a protected pattern from parseCodeowners? */
export function touchesProtected(files, patterns) {
  return (Array.isArray(files) ? files : []).some((f) =>
    patterns.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p || f.startsWith(`${p}/`))),
  );
}

/**
 * Docs-only (#302): every changed path is under `docs/` or is a root-level `*.md` file
 * (AGENTS.md, CLAUDE.md, README.md). A missing or empty file list is not docs-only, so the
 * supervisor exemption fails closed. `.github/` and the guard's own files are never docs.
 */
export function isDocsOnly(files) {
  return (
    Array.isArray(files) &&
    files.length > 0 &&
    files.every((f) => typeof f === "string" && (f.startsWith("docs/") || (!f.includes("/") && f.endsWith(".md"))))
  );
}

/**
 * The builders' logins. With the supervisors they are the only people whose reviews count (#654): the
 * repository is public, so anyone may post one. Kept here because main-guard loads this file from the
 * last judged commit, so a PR cannot add its own reviewer.
 */
export const BUILDERS = ["wyuinline"];

/**
 * Why a merged PR does not count as reviewed, or null when it does (#63, #302, #654).
 *
 * It needs an approval of its final commit, as that person's latest decision, from a supervisor or a
 * builder who did not open the PR and did not author or commit any commit in it. Merge commits count.
 * On a protected path (`needsSupervisor`) the approval must be a supervisor's.
 *
 * A commit whose author or committer GitHub links to no account fails: it may be the approver's own,
 * pushed from a machine whose commit email is not on their account.
 *
 * An open change request from a supervisor or a builder blocks, on whichever commit it was made, until
 * that person approves or it is dismissed.
 *
 * A PR is the supervisor's own work when a supervisor opened it and GitHub names a supervisor as the
 * author of every commit. Then docs alone need no approval, and on a protected path a builder's
 * approval is enough. A commit with no known author ends that.
 *
 * `reviews` and `commits` are GitHub's own objects, oldest first. A missing commit list fails.
 */
export function reviewProblem(pr, { reviews, commits, files, supervisors = [], builders = BUILDERS, needsSupervisor = false }) {
  if (!Array.isArray(commits)) return `the commit list of PR #${pr.number} could not be read`;
  const latest = new Map();
  const blocking = new Set();
  for (const r of Array.isArray(reviews) ? reviews : []) {
    const who = r?.user?.login;
    if (r?.state === "COMMENTED" || !(supervisors.includes(who) || builders.includes(who))) continue;
    latest.set(who, r);
    if (r.state === "CHANGES_REQUESTED") blocking.add(who);
    // GitHub rewrites a dismissed change request to DISMISSED, so it never got here. A dismissed
    // approval looks the same and must not close an earlier change request.
    if (r.state === "APPROVED") blocking.delete(who);
  }
  if (blocking.size > 0) return `merged PR #${pr.number} has an open change request from ${[...blocking].join(", ")}`;

  const opener = pr.user?.login;
  const supervisorsWork =
    supervisors.includes(opener) && commits.length > 0 && commits.every((c) => supervisors.includes(c?.author?.login));
  if (supervisorsWork && isDocsOnly(files)) return null;

  const contributors = new Set([opener, ...commits.flatMap((c) => [c?.author?.login, c?.committer?.login])]);
  const approvers = [...latest]
    .filter(([who, r]) => !contributors.has(who) && r.state === "APPROVED" && r.commit_id === pr.head?.sha)
    .map(([who]) => who);
  if (approvers.length === 0) return `merged PR #${pr.number} has no approval on its final commit from a reviewer who did not work on it`;
  if (needsSupervisor && !supervisorsWork && !approvers.some((who) => supervisors.includes(who))) {
    return `protected path merged without a supervisor approval (PR #${pr.number}; .github/CODEOWNERS, #63)`;
  }
  if (commits.some((c) => !c?.author?.login || !c?.committer?.login)) {
    return `merged PR #${pr.number} has a commit that GitHub links to no account, so its approver may have written it`;
  }
  return null;
}

/**
 * GitHub's /commits/{sha}/pulls lists the PR that first carried a commit. A commit from a stacked
 * PR (merged into a feature branch, then brought to main by a later PR) therefore shows no PR
 * merged into main. Credit such an orphan to a main-merged PR from the same range whose own
 * commit list (`prCommits`: { [number]: sha[] }) contains it. A direct push has no such PR and
 * stays a violation; the carrier PR still has to pass reviewProblem.
 */
export function attributeStacked(commits, prCommits, base = "main") {
  const carriers = new Map();
  for (const { pulls } of commits) for (const p of mergedInto(pulls, base)) carriers.set(p.number, p);
  return commits.map((c) => {
    if (mergedInto(c.pulls, base).length > 0) return c;
    const extra = [...carriers.values()].filter((p) => (prCommits?.[p.number] ?? []).includes(c.sha));
    return extra.length > 0 ? { ...c, pulls: [...(c.pulls ?? []), ...extra] } : c;
  });
}

/**
 * Evaluates a set of commits. Inputs:
 *  - forced: push was a force-push
 *  - rangeProblem: string when the commit range could not be fully determined (fail closed)
 *  - openViolations: open policy-violation issue numbers (deploys stay blocked until resolved)
 *  - commits: [{ sha, pulls }]; reviewsByPr: { [number]: reviews[] }; supervisors, builders: logins
 *  - commitsByPr: { [number]: commits[] }, whole lists; a PR with none fails (#654)
 *  - protectedPatterns: from parseCodeowners; filesByPr: { [number]: changed paths[] }. A PR
 *    whose file list is missing is treated as touching a protected path (fails closed).
 * Returns { ok, violations: [{ sha, reason }] }.
 */
export function evaluate({ forced = false, rangeProblem = null, openViolations = [], commits = [], reviewsByPr = {}, commitsByPr = {}, supervisors = [], builders = BUILDERS, base = "main", protectedPatterns = [], filesByPr = {} }) {
  const isProtected = (pr) =>
    protectedPatterns.length > 0 && (!Array.isArray(filesByPr[pr.number]) || touchesProtected(filesByPr[pr.number], protectedPatterns));
  const violations = [];
  if (forced) violations.push({ sha: "(push)", reason: "force-push to protected branch" });
  if (rangeProblem) violations.push({ sha: "(range)", reason: `could not verify full commit range: ${rangeProblem}` });
  for (const n of openViolations) violations.push({ sha: `(issue #${n})`, reason: "unresolved policy-violation issue" });
  for (const { sha, pulls } of commits) {
    const merged = mergedInto(pulls, base);
    if (merged.length === 0) {
      violations.push({ sha, reason: "not part of a merged pull request" });
      continue;
    }
    const problems = merged.map((pr) =>
      reviewProblem(pr, {
        reviews: reviewsByPr[pr.number],
        commits: commitsByPr[pr.number],
        files: filesByPr[pr.number],
        supervisors,
        builders,
        needsSupervisor: isProtected(pr),
      }),
    );
    if (!problems.includes(null)) violations.push({ sha, reason: problems[0] });
  }
  return { ok: violations.length === 0, violations };
}
