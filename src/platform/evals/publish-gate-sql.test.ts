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

  it("counts a case only while its sources are current and none is synthetic (#817)", () => {
    const body = newestBody("toi_control.expert_publish_gate_v1(");
    expect(body).toMatch(/and public\.eval_case_sources_current\(c\.id\) is true/);
    expect(body).toMatch(/and toi_control\.eval_case_depends_on_synthetic_v1\(c\.id\) is false/);
  });

  it("keeps the two unrecorded facts null and grants no role execute on the gate (#817)", () => {
    expect(newestBody("toi_control.eval_run_recall_at_10_v1(")).toMatch(/select null::numeric/);
    expect(newestBody("toi_control.eval_run_unsupported_claims_v1(")).toMatch(/select null::bigint/);
    const grants = readdirSync(MIGRATIONS)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => readFileSync(join(MIGRATIONS, name), "utf8"))
      .join("\n")
      .match(/grant\s+execute\s+on\s+function[^;]*expert_publish_gate_v1[^;]*;/gi);
    expect(grants).toBeNull();
  });
});
