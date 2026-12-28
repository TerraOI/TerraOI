import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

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

function newestSynthetic(): string {
  const all = readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(join(MIGRATIONS, name), "utf8"))
    .flatMap((sql) => sql.split(/create (?:or replace )?function toi_control\.eval_case_depends_on_synthetic_v1\(/).slice(1))
    .map((rest) => rest.split("$$")[1]);
  return all.at(-1) ?? "";
}

describe("the SQL publication gate and evaluatePublishGate (F36, §14.1)", () => {
  it("use the same limits", () => {
    const literal = /'(\{[^']*\})'::jsonb/.exec(newestBody("toi_control.pilot_entry_thresholds_v1("));
    expect(JSON.parse(literal?.[1] ?? "null")).toEqual(PILOT_ENTRY_THRESHOLDS);
  });

  it("run the same checks in the same order, plus the SQL-only evidence, asker and document checks", () => {
    const sqlChecks = [...newestBody("toi_control.expert_publish_gate_v1(").matchAll(/\(\d+, '([a-z0-9_]+)',/g)].map(
      (match) => match[1],
    );
    const tsChecks = evaluatePublishGate({
      approvedCases: [],
      results: [],
      unsupportedNormativeClaimsDisplayed: 0,
    }).checks.map((check) => check.id);
    expect(sqlChecks).toEqual([...tsChecks, "evidence_complete", "real_pipeline", "documents_unchanged"]);
  });

  it("counts a case only while its sources are current and none is synthetic (#817)", () => {
    const body = newestBody("toi_control.expert_publish_gate_v1(");
    expect(body).toMatch(/and public\.eval_case_sources_current\(c\.id\) is true/);
    expect(body).toMatch(/and toi_control\.eval_case_depends_on_synthetic_v1\(c\.id\) is false/);
  });

  it("leaves out every committed draft, because each names a SYNTH-* label (#860)", () => {
    const pattern = /c\.payload::text ~ '([^']+)'/.exec(newestSynthetic())?.[1];
    if (pattern === undefined) throw new Error("the synthetic rule no longer matches labels in the payload");
    const label = new RegExp(pattern);
    // Case columns, not payload: a label only there would not be seen by the gate.
    const columns = ["caseId", "expertKey", "status", "origin", "caseType", "question", "dataClass", "draftedBy", "draftedOn"];
    const counted: string[] = [];
    const seen: string[] = [];
    for (const expert of ["uav-expert", "gpr-expert"]) {
      const dir = join(process.cwd(), "evals", expert, "drafts");
      for (const name of readdirSync(dir).filter((file) => file.endsWith(".json"))) {
        const draft = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
        const payload = Object.fromEntries(Object.entries(draft).filter(([key]) => !columns.includes(key)));
        seen.push(basename(name, ".json"));
        if (!label.test(JSON.stringify(payload))) counted.push(basename(name, ".json"));
      }
    }
    expect(counted).toEqual([]);
    // The eight the owner named: their documents do not exist, so registering content cannot reach them.
    expect(seen).toEqual(
      expect.arrayContaining(["GPR-E012", "GPR-E041", "GPR-E044", "GPR-E045", "GPR-E046", "UAV-E022", "UAV-E041", "UAV-E045"]),
    );
  });

  it("counts unsupported claims over exactly the cases the gate counts (#548)", () => {
    const counted = (signature: string) =>
      /where c\.status = 'approved'[\s\S]*?and m\.status = 'active'\s*\)/.exec(newestBody(signature))?.[0];
    const gate = counted("toi_control.expert_publish_gate_v1(");
    expect(gate).toContain("m.user_id = c.approved_by");
    expect(counted("toi_control.eval_run_unsupported_claims_v1(")).toBe(gate);
  });

  it("grants no role execute on the gate (#817)", () => {
    const grants = readdirSync(MIGRATIONS)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => readFileSync(join(MIGRATIONS, name), "utf8"))
      .join("\n")
      .match(/grant\s+execute\s+on\s+function[^;]*expert_publish_gate_v1[^;]*;/gi);
    expect(grants).toBeNull();
  });
});
