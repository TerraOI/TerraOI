import { describe, expect, it } from "vitest";
import { checkMigrations, parseNameStatus } from "./migrations.mjs";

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
