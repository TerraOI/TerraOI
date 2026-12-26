import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SEEDED_FORM_TEMPLATE_ROWS } from "./seeded-template-fixtures";
import { extractFormFields, mapFormTemplateRow } from "./template-schema";

/**
 * #686: one list of templates, run here through the app's parser and in pgTAP 170 through the
 * database guard. The list lives in the SQL file, because pgTAP in CI reads only .sql files.
 */
const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
const suite = read("supabase/tests/database/170_template_guard.test.sql");

interface TemplateCase {
  name: string;
  set: Record<string, unknown>;
  fill?: string;
  times?: number;
}

const quoted = (sql: string, tag: string) => sql.split(`$${tag}$`)[1] ?? "";
const cases = (kind: "bad" | "good") => JSON.parse(quoted(suite, kind)) as TemplateCase[];

/** What a page does with a row: parse it, then list its fields. */
const load = (set: Record<string, unknown>) =>
  extractFormFields(
    mapFormTemplateRow({
      ...SEEDED_FORM_TEMPLATE_ROWS[0]!,
      json_schema: { type: "object", properties: { note: { type: "string" } } },
      ui_hints: {},
      ...set,
    }),
  );

const setOf = ({ set, fill, times }: TemplateCase) =>
  fill === undefined ? set : (JSON.parse(JSON.stringify(set).replaceAll("~", fill.repeat(times ?? 0))) as typeof set);

describe("the templates that pgTAP 170 also runs through the database guard (#686)", () => {
  it.each(cases("bad"))("the app refuses: $name", (entry) => {
    expect(() => load(setOf(entry))).toThrow();
  });

  it.each(cases("good"))("the app accepts: $name", (entry) => {
    expect(() => load(setOf(entry))).not.toThrow();
  });

  it("the app cannot read a schema nested 2000 levels deep", () => {
    const x: unknown = JSON.parse("[".repeat(2000) + "]".repeat(2000));
    expect(() => load({ json_schema: { type: "object", x } })).toThrow();
  });

  it("pgTAP 170 tests the check that the migration runs", () => {
    const migration = read("supabase/migrations/20261226000000_form_template_guard.sql");
    expect(quoted(migration, "check")).toContain("raise exception");
    expect(quoted(suite, "check")).toBe(quoted(migration, "check"));
  });
});
