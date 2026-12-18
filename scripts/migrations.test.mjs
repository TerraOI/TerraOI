import { describe, expect, it } from "vitest";
import { checkMigrations, parseNameStatus, timestampToDate } from "./migrations.mjs";

const base = ["20261110090000_tenancy_core.sql"];
const add = (name) => ({ status: "A", path: `supabase/migrations/${name}` });

describe("checkMigrations", () => {
  it("accepts one new, later, well-named migration", () =>
    expect(checkMigrations(base, [add("20261111080000_knowledge.sql")]).ok).toBe(true));
  it("ignores non-migration changes", () =>
    expect(checkMigrations(base, [{ status: "M", path: "src/app/page.tsx" }]).ok).toBe(true));
  it("rejects editing a merged migration", () =>
    expect(checkMigrations(base, [{ status: "M", path: "supabase/migrations/20261110090000_tenancy_core.sql" }]).ok).toBe(false));
  it("rejects deleting or renaming a merged migration", () => {
    expect(checkMigrations(base, [{ status: "D", path: "supabase/migrations/20261110090000_tenancy_core.sql" }]).ok).toBe(false);
    expect(checkMigrations(base, [{ status: "R", oldPath: "supabase/migrations/20261110090000_tenancy_core.sql", path: "supabase/migrations/20261112000000_x.sql" }]).ok).toBe(false);
  });
  it("rejects a timestamp not later than main", () =>
    expect(checkMigrations(base, [add("20261110085959_late.sql")]).problems[0]).toMatch(/later than/));
  it("rejects bad names", () => expect(checkMigrations(base, [add("2026_Knowledge.sql")]).ok).toBe(false));
  it("rejects more than one migration per PR", () =>
    expect(checkMigrations(base, [add("20261111080000_a.sql"), add("20261111080001_b.sql")]).problems.at(-1)).toMatch(/one migration per PR/));
  it("accepts the first migration when main has none", () =>
    expect(checkMigrations([], [add("20261110090000_tenancy_core.sql")]).ok).toBe(true));

  // #538: fourteen digits are not enough; the timestamp must be a real UTC instant, not far ahead.
  it("rejects a timestamp that is not a real date and time", () => {
    for (const ts of ["20261310090000", "20261131090000", "20261111240000", "20261111086000", "20261111080060"])
      expect(checkMigrations(base, [add(`${ts}_x.sql`)]).problems[0]).toMatch(/not a real UTC date and time/);
  });
  it("accepts 29 February in a leap year and rejects it otherwise", () => {
    expect(checkMigrations([], [add("20280229090000_leap.sql")]).ok).toBe(true);
    expect(checkMigrations([], [add("20270229090000_leap.sql")]).ok).toBe(false);
  });
  it("rejects a timestamp more than seven days after the commit", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    expect(checkMigrations(base, [add("20261225120000_ok.sql")], { now }).ok).toBe(true);
    expect(checkMigrations(base, [add("20261225120001_late.sql")], { now }).problems[0]).toMatch(/more than 7 days after the commit/);
    expect(checkMigrations(base, [add("20991231235959_far.sql")], { now }).ok).toBe(false);
  });
  it("does not check the future bound when no commit time is given", () =>
    expect(checkMigrations(base, [add("20991231235959_far.sql")]).ok).toBe(true));
  it("lets one push to main carry several merged migrations, each still later than main", () => {
    const two = [add("20261111080000_a.sql"), add("20261111080001_b.sql")];
    expect(checkMigrations(base, two, { onePerChange: false }).ok).toBe(true);
    expect(checkMigrations(["20261111090000_newer.sql"], two, { onePerChange: false }).problems).toHaveLength(2);
  });
});

describe("timestampToDate", () => {
  it("reads a valid timestamp as that UTC instant", () =>
    expect(timestampToDate("20261217210000")?.toISOString()).toBe("2026-12-17T21:00:00.000Z"));
  it("returns null for a value Date.UTC would roll over", () => expect(timestampToDate("20261232000000")).toBeNull());
});

describe("parseNameStatus", () => {
  // The shape of `git diff --no-renames -z --name-status`: status NUL path NUL, never C-quoted.
  it("reads status/path pairs from NUL-separated output", () =>
    expect(parseNameStatus("A\0supabase/migrations/20261111080000_knowledge.sql\0M\0src/app/page.tsx\0")).toEqual([
      { status: "A", path: "supabase/migrations/20261111080000_knowledge.sql" },
      { status: "M", path: "src/app/page.tsx" },
    ]));
  it("returns no changes for an empty diff", () => expect(parseNameStatus("")).toEqual([]));
  it("keeps a non-ASCII path whole, so the migration rules still see it", () => {
    const changes = parseNameStatus("A\0supabase/migrations/20261111080000_café.sql\0");
    expect(changes).toEqual([{ status: "A", path: "supabase/migrations/20261111080000_café.sql" }]);
    expect(checkMigrations(base, changes).problems[0]).toMatch(/name must be/);
  });
  it("reports a moved merged migration as a delete plus an add, and the rules reject it", () => {
    const changes = parseNameStatus(
      "D\0supabase/migrations/20261110090000_tenancy_core.sql\0A\0supabase/migrations/20261112000000_x.sql\0",
    );
    expect(changes).toEqual([
      { status: "D", path: "supabase/migrations/20261110090000_tenancy_core.sql" },
      { status: "A", path: "supabase/migrations/20261112000000_x.sql" },
    ]);
    expect(checkMigrations(base, changes).ok).toBe(false);
  });
  it("still reads a rename or copy record (status, old path, new path) if git emits one", () =>
    expect(parseNameStatus("R100\0supabase/migrations/a.sql\0supabase/migrations/b.sql\0M\0x.ts\0")).toEqual([
      { status: "R", oldPath: "supabase/migrations/a.sql", path: "supabase/migrations/b.sql" },
      { status: "M", path: "x.ts" },
    ]));
});
