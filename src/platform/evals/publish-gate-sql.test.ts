import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { evaluatePublishGate, PILOT_ENTRY_THRESHOLDS } from "./thresholds";

const MIGRATIONS = join(process.cwd(), "supabase", "migrations");

/** The body of a function's newest definition: a later `create or replace` wins, as in the database. */
function newestBody(signatureStart: string): string {
  const bodies = readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .flatMap((name) => {
      const sql = readFileSync(join(MIGRATIONS, name), "utf8");
      return sql.split(`create or replace function ${signatureStart}`).slice(1);
    })
    .map((rest) => rest.split("$$")[1]);
  const body = bodies.at(-1);
  if (body === undefined) throw new Error(`no migration defines ${signatureStart}`);
  return body;
}

describe("the SQL publication gate and evaluatePublishGate (F36, §14.1)", () => {
  it("use the same limits", () => {
    const literal = /'(\{[^']*\})'::jsonb/.exec(newestBody("toi_control.pilot_entry_thresholds_v1("));
    expect(JSON.parse(literal?.[1] ?? "null")).toEqual(PILOT_ENTRY_THRESHOLDS);
  });

  it("run the same checks in the same order, plus the SQL-only evidence check", () => {
    const sqlChecks = [...newestBody("toi_control.expert_publish_gate_v1(").matchAll(/\(\d+, '([a-z0-9_]+)',/g)].map(
      (match) => match[1],
    );
    const tsChecks = evaluatePublishGate({
      approvedCases: [],
      results: [],
      unsupportedNormativeClaimsDisplayed: 0,
    }).checks.map((check) => check.id);
    expect(sqlChecks).toEqual([...tsChecks, "evidence_complete"]);
  });
});
