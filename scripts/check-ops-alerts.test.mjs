import { describe, expect, it } from "vitest";

import { evaluateMode, parseArgs } from "./check-ops-alerts.mjs";
import { ALERT_RULES, METRICS, evaluateAlerts, ruleIds } from "./ops-metrics.mjs";

/**
 * The CLI is thin on purpose, so these tests are about the three things a thin CLI gets wrong:
 * which modes it accepts, which exit code means which fact, and whether its "proof" can
 * actually fail. A dry-run that always exits 0 is the #180 defect again - a step that cannot
 * fail is not evidence.
 */
describe("argument handling", () => {
  it("asks for usage when nothing is given", () => {
    expect(parseArgs([])).toEqual({ error: expect.stringContaining("usage") });
  });

  it("names an unrecognised flag instead of ignoring it", () => {
    const r = parseArgs(["--dry-run", "--enviro"]);
    expect(r.error).toContain("--enviro");
  });

  it("refuses a dry-run and a facts file together", () => {
    // A dry run invents its own conditions; a facts file is real input. Accepting both would
    // print a verdict whose provenance nobody could tell.
    const r = parseArgs(["--dry-run", "--facts", "x.json"]);
    expect(r.error).toContain("cannot be combined");
  });

  it("refuses an unknown rule id rather than evaluating nothing and calling it green", () => {
    const r = parseArgs(["--dry-run", "--rule", "no_such_rule"]);
    expect(r.error).toContain("no_such_rule");
  });

  it("refuses a thresholds file with a dry run or a rules listing instead of ignoring it (Round 1 N7)", () => {
    // A dry run carries its own synthetic thresholds and a listing evaluates nothing, so a
    // thresholds file there would be silently unused, and the operator would think it was applied.
    expect(parseArgs(["--dry-run", "--thresholds", "t.json"]).error).toContain("--thresholds");
    expect(parseArgs(["--thresholds", "t.json", "--rules"]).error).toContain("--thresholds");
  });

  it("refuses a thresholds file given twice instead of keeping the last one (Round 1 N7)", () => {
    const r = parseArgs(["--facts", "f.json", "--thresholds", "a.json", "--thresholds", "b.json"]);
    expect(r.error).toContain("--thresholds given twice");
  });

  it("accepts a facts file with one thresholds file", () => {
    expect(parseArgs(["--facts", "f.json", "--thresholds", "t.json"])).toEqual({
      mode: "evaluate",
      ruleIds: null,
      factsFile: "f.json",
      thresholdsFile: "t.json",
    });
  });

  it("accepts the three real modes", () => {
    expect(parseArgs(["--dry-run"])).toEqual({ mode: "dry-run", ruleIds: null });
    expect(parseArgs(["--rules"])).toEqual({ mode: "rules", ruleIds: null });
    expect(parseArgs(["--facts", "f.json"])).toEqual({ mode: "evaluate", ruleIds: null, factsFile: "f.json" });
  });
});

describe("dry-run mode: every rule must be shown capable of firing", () => {
  it("prints one line per rule and exits 0 when every rule fires", () => {
    const out = evaluateMode({ mode: "dry-run" });
    expect(out.lines).toHaveLength(10);
    expect(out.code).toBe(0);
    for (const line of out.lines) {
      expect(line).toContain("fired");
    }
  });

  it("carries the synthetic condition on the line, so the verdict can be read", () => {
    const out = evaluateMode({ mode: "dry-run" });
    const line = out.lines.find((l) => l.startsWith("box_offline_too_long"));
    expect(line).toContain("ADR-0005");
  });

  it("exits 1 when a rule cannot be made to fire", () => {
    // The negative that keeps the dry-run honest: a rule whose synthetic condition is too weak
    // must be reported as a failure of the rule, not as a passing check.
    const out = evaluateMode({
      mode: "dry-run",
      rules: [
        {
          id: "never_fires",
          className: "authorization",
          metricIds: ["authz_anomaly_count"],
          thresholdKind: "definitional",
          definition: "anomaly count above one million",
          predicate: ({ values }) => values.authz_anomaly_count > 1_000_000,
          dryRun: { condition: "two anomalies", values: { authz_anomaly_count: 2 }, thresholds: {} },
        },
      ],
    });
    expect(out.code).toBe(1);
    expect(out.lines[0]).toContain("could not be made to fire");
  });

  it("exits 1 when a dry run reports anything other than fired", () => {
    const out = evaluateMode({
      mode: "dry-run",
      rules: [
        {
          id: "needs_a_threshold",
          className: "budget",
          metricIds: ["budget_reservation_failure"],
          thresholdKind: "owner_set",
          thresholdKey: "budget_refusal_count_max",
          definition: "refusals above the ceiling",
          predicate: ({ values, thresholds }) => values.budget_reservation_failure > thresholds.budget_refusal_count_max,
          dryRun: { condition: "no threshold supplied", values: { budget_reservation_failure: 9 }, thresholds: {} },
        },
      ],
    });
    expect(out.code).toBe(1);
    expect(out.lines[0]).toContain("threshold_unset");
  });
});

describe("evaluate mode: real input, three different absences kept apart", () => {
  it("reports not_available with the owning packet, and never a zero", () => {
    const out = evaluateMode({
      mode: "evaluate",
      facts: { tables: ["public.ingestion_jobs"], values: { authz_anomaly_count: 4 } },
      thresholds: { authz_anomaly_count_max: 3 },
    });
    const line = out.lines.find((l) => l.startsWith("authorization_anomalies"));
    // The metric value supplied here is for a table that is not merged, so the honest answer is
    // not_available even though a number was handed in - a value with no source is not a fact.
    expect(line).toContain("not_available");
    expect(line).toContain("T-313");
    expect(out.code).toBe(0);
  });

  it("fires a real alert only when every metric input is present and the threshold is set", () => {
    const out = evaluateMode({
      mode: "evaluate",
      facts: {
        tables: ["public.outbox_events", "public.scheduled_reminders"],
        values: { outbox_oldest_lag: 90000, operational_reminder_lag: 90000 },
        columnsByTable: {
          "public.outbox_events": ["organisation_id", "event_type", "processed_at", "created_at"],
          "public.scheduled_reminders": ["organisation_id", "reminder_type", "due_at"],
        },
      },
      thresholds: { reminder_overdue_max_seconds: 1800 },
    });
    expect(out.lines.find((l) => l.startsWith("stopped_operational_reminders"))).toContain("fired");
    expect(out.code).toBe(0);
  });

  it("reports not_available for stopped_operational_reminders when a metric input is missing", () => {
    const out = evaluateMode({
      mode: "evaluate",
      facts: {
        tables: ["public.outbox_events"],
        values: { outbox_oldest_lag: 90000 },
        columnsByTable: {
          "public.outbox_events": ["organisation_id", "event_type", "processed_at", "created_at"],
        },
      },
      thresholds: { reminder_overdue_max_seconds: 1800 },
    });
    const line = out.lines.find((l) => l.startsWith("stopped_operational_reminders"));
    expect(line).toContain("not_available");
    expect(line).toMatch(/operational_reminder_lag/);
    expect(out.code).toBe(0);
  });

  it("reports not_available for verification_pass_rate_below_baseline when a metric input is missing", () => {
    const out = evaluateMode({
      mode: "evaluate",
      facts: {
        tables: ["public.audit_runs"],
        values: { verification_pass_rate: 0.5 },
        columnsByTable: {
          "public.audit_runs": ["organisation_id", "tier", "verifier_outcome"],
        },
      },
      thresholds: { verification_pass_floor: 0.8 },
    });
    const line = out.lines.find((l) => l.startsWith("verification_pass_rate_below_baseline"));
    expect(line).toContain("not_available");
    expect(line).toMatch(/eval_score_by_tier/);
    expect(out.code).toBe(0);
  });

  it("does not evaluate stale_critical_collections as ok while criticality is owed", () => {
    const out = evaluateMode({
      mode: "evaluate",
      facts: {
        tables: ["public.knowledge_collections"],
        values: { collection_freshness_age: 10 },
      },
      thresholds: { critical_collection_max_age_seconds: 1_000_000 },
    });
    const line = out.lines.find((l) => l.startsWith("stale_critical_collections"));
    expect(line).toContain("not_available");
    expect(line).toMatch(/T-213|criticality/);
    expect(out.code).toBe(0);
  });

  it("exits 1 if any evaluation errored", () => {
    const out = evaluateMode({
      mode: "evaluate",
      rules: [
        {
          id: "broken",
          className: "authorization",
          metricIds: ["nope_not_a_metric"],
          thresholdKind: "definitional",
          definition: "reads a metric that does not exist",
          predicate: () => false,
          dryRun: { condition: "n/a", values: {}, thresholds: {} },
        },
      ],
    });
    expect(out.code).toBe(1);
    expect(out.lines[0]).toContain("unknown metric");
  });
});

describe("a failed evaluation does not disable the rule (T-405, failure box)", () => {
  // The predicate throws on the first run only: the next run must evaluate the rule again.
  it("evaluates and fires the same rule on the run after the one that threw", () => {
    let runs = 0;
    const rule = {
      id: "throws_once",
      className: "scheduler",
      metricIds: ["outbox_oldest_lag"],
      thresholdKind: "definitional",
      definition: "any lag",
      predicate: ({ values }) => {
        runs += 1;
        if (runs === 1) throw new Error("predicate exploded");
        return values.outbox_oldest_lag > 0;
      },
    };
    const facts = {
      tables: ["public.outbox_events"],
      values: { outbox_oldest_lag: 60 },
      columnsByTable: { "public.outbox_events": ["organisation_id", "event_type", "processed_at", "created_at"] },
    };
    const rules = [rule];
    expect(evaluateAlerts({ rules, facts })).toEqual([{ ruleId: "throws_once", verdict: "evaluation_error", detail: "predicate exploded" }]);
    expect(rules).toEqual([rule]);
    expect(evaluateAlerts({ rules, facts })[0].verdict).toBe("fired");
    expect(runs).toBe(2);
  });

  it("evaluates every rule again after a run whose source could not be reached", () => {
    const thresholds = { box_offline_max_seconds: 7200 };
    const down = evaluateAlerts({ facts: { error: "connection timed out" }, thresholds });
    expect(down.find((v) => v.ruleId === "box_offline_too_long").verdict).toBe("not_available");
    const facts = {
      tables: ["public.provider_health", "public.ingestion_jobs"],
      values: { local_box_uptime: 9000, extract_stage_age_local_box: 60 },
    };
    const next = evaluateAlerts({ facts, thresholds });
    expect(next.map((v) => v.ruleId)).toEqual(ruleIds());
    expect(next.find((v) => v.ruleId === "box_offline_too_long").verdict).toBe("fired");
  });
});

describe("the rules listing", () => {
  it("prints every rule, its class, and what the owner still has to set", () => {
    const out = evaluateMode({ mode: "rules" });
    expect(out.code).toBe(0);
    expect(out.lines).toHaveLength(10);
    const unset = out.lines.filter((l) => l.includes("threshold to set:"));
    expect(unset).toHaveLength(7);
    expect(out.lines.join("\n")).toContain("definitional");
  });
});

describe("an alert line carries no content (T-405: a client_confidential corpus never surfaces in an alert message)", () => {
  const CONTENT = "Opsleak clause of a confidential report";
  const metricsOf = (rule) => METRICS.filter((metric) => rule.metricIds.includes(metric.id));

  /** Facts under which the rule fires, with the content in every place where a reader could leave it. */
  function factsFor(rule, values) {
    const metrics = metricsOf(rule);
    return {
      tables: [...metrics.map((metric) => metric.source.table), CONTENT],
      columnsByTable: {
        ...Object.fromEntries(metrics.map((metric) => [metric.source.table, [...(metric.sourceColumns ?? []), CONTENT]])),
        [CONTENT]: [CONTENT],
      },
      writtenColumns: [
        ...metrics.flatMap((metric) => metric.owedFor ?? []).map((gap) => gap.replace(/^writer:/, "")),
        CONTENT,
      ],
      values: { ...values, [CONTENT]: CONTENT },
      rows: [{ body_text: CONTENT, data_class: "client_confidential" }],
    };
  }
  const linesFor = (rule, facts, thresholds) =>
    evaluateMode({ mode: "evaluate", rules: [rule], facts, thresholds: { ...thresholds, [CONTENT]: CONTENT } }).lines;

  it.each(ALERT_RULES.map((rule) => [rule.id, rule]))("%s", (id, rule) => {
    const contentAsValue = Object.fromEntries(rule.metricIds.map((metricId) => [metricId, CONTENT]));
    const fired = linesFor(rule, factsFor(rule, rule.dryRun.values), rule.dryRun.thresholds);
    expect(fired).toEqual([expect.stringMatching(new RegExp(`^${id} fired`))]);

    const lines = [
      ...fired,
      ...linesFor(rule, factsFor(rule, contentAsValue), rule.dryRun.thresholds),
      ...linesFor(rule, factsFor(rule, {}), rule.dryRun.thresholds),
      ...linesFor(rule, { tables: [CONTENT], values: contentAsValue }, rule.dryRun.thresholds),
      ...linesFor(rule, factsFor(rule, contentAsValue), {}),
    ];
    expect(lines).toHaveLength(5);
    expect(lines.join("\n")).not.toContain("Opsleak");
  });
});
