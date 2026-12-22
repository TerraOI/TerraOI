// Migration ordering rules (docs/COORDINATION.md §3, AGENTS.md §6).
export const MIGRATION_RE = /^(\d{14})_[a-z0-9_]+\.sql$/;
const DIR = "supabase/migrations/";

const nameOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const isMigration = (path) => path.startsWith(DIR) && path.endsWith(".sql");

/**
 * Changes from `git diff --no-renames -z --name-status`: `status NUL path NUL` records, never
 * C-quoted, so a non-ASCII path keeps its real prefix. With --no-renames a moved file arrives as a
 * delete plus an add; a rename or copy record (`R100 NUL old NUL new NUL`) is still read in case
 * git is run without that flag. Returns [{ status, path, oldPath? }].
 */
export function parseNameStatus(out) {
  const fields = out.split("\0");
  const changes = [];
  for (let i = 0; i < fields.length && fields[i]; ) {
    const status = fields[i][0];
    if (status === "R" || status === "C") {
      changes.push({ status, oldPath: fields[i + 1], path: fields[i + 2] });
      i += 3;
    } else {
      changes.push({ status, path: fields[i + 1] });
      i += 2;
    }
  }
  return changes;
}

/** How far ahead of the commit a new migration's timestamp may be (#538). */
export const MAX_FUTURE_DAYS = 7;

/**
 * The UTC instant a 14-digit timestamp names, or null when it is not a real date and time
 * (month 13, 31 February, hour 24 and so on). Date.UTC rolls such values over, so the
 * round trip back to the same fields is the test.
 */
export function timestampToDate(ts) {
  const [y, mo, d, h, mi, s] = [ts.slice(0, 4), ts.slice(4, 6), ts.slice(6, 8), ts.slice(8, 10), ts.slice(10, 12), ts.slice(12, 14)].map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const same =
    date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d &&
    date.getUTCHours() === h && date.getUTCMinutes() === mi && date.getUTCSeconds() === s;
  return same ? date : null;
}

/**
 * baseFiles: migration filenames on the base branch.
 * changes: [{ status: "A"|"M"|"D"|"R", path, oldPath? }] from parseNameStatus().
 * options.now: the commit time new timestamps are measured against; omitted, the future bound is
 *   not checked.
 * options.onePerChange: false for a push to main, which may carry several merged PRs at once.
 * Returns { ok, problems: string[] }.
 */
export function checkMigrations(baseFiles, changes, { now = null, onePerChange = true } = {}) {
  const problems = [];
  const base = new Set(baseFiles);
  const baseMax = baseFiles.map((f) => MIGRATION_RE.exec(f)?.[1]).filter(Boolean).sort().at(-1) ?? "";
  const added = [];

  for (const c of changes) {
    const touched = [c.path, c.oldPath].filter((p) => p && isMigration(p));
    if (touched.length === 0) continue;
    if (c.status !== "A" || touched.some((p) => base.has(nameOf(p)))) {
      problems.push(`${touched.join(" -> ")}: merged migrations must not be edited, renamed or deleted; add a new migration instead`);
      continue;
    }
    added.push(nameOf(c.path));
  }

  for (const name of added) {
    const m = MIGRATION_RE.exec(name);
    if (!m) {
      problems.push(`${name}: name must be YYYYMMDDHHMMSS_short_name.sql (UTC, lowercase)`);
    } else if (m[1] <= baseMax) {
      problems.push(`${name}: timestamp must be later than the newest migration on main (${baseMax}); rebase and rename`);
    } else {
      const at = timestampToDate(m[1]);
      if (!at) {
        problems.push(`${name}: ${m[1]} is not a real UTC date and time`);
      } else if (now && at.getTime() > now.getTime() + MAX_FUTURE_DAYS * 86_400_000) {
        problems.push(
          `${name}: timestamp is more than ${MAX_FUTURE_DAYS} days after the commit (${now.toISOString()}); use the current UTC time`,
        );
      }
    }
  }
  if (onePerChange && added.length > 1) problems.push(`one migration per PR; this PR adds ${added.length}: ${added.join(", ")}`);
  return { ok: problems.length === 0, problems };
}
