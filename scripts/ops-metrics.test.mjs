import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  ALERT_RULES,
  FORBIDDEN_OUTPUT_FIELDS,
  LATENCY_CLASSES,
  METRICS,
  READ_PATH,
  evaluateAlerts,
  metricValue,
  ruleIds,
  runDryRuns,
} from "./ops-metrics.mjs";

const byId = (id) => METRICS.find((m) => m.id === id);

/**
 * The schema merged on `main`, read off the migrations tree rather than typed in here. Round 3 of
 * #192 (B7) found the catalogue saying "no … on main" about tables that had landed since: a
 * hard-coded list rots the moment a migration merges, so every availability claim below is checked
 * against this parse instead. It reads the three shapes the tree uses to give a relation a column:
 * `create table <schema>.<name> ( … \n);`, `alter table <schema>.<name> add column …;`, and the
 * select list of `create [or replace] view <schema>.<name> as select …` (first arm only: every arm
 * of a `union all` shares the first arm's column names).
 */
function schemaFromMergedMigrations() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
  const files = readdirSync(root).filter((f) => f.endsWith(".sql")).sort();
  const byTable = {};
  const add = (table, col) => {
    const list = (byTable[table] ??= []);
    if (!list.includes(col)) list.push(col);
  };
  for (const file of files) {
    const sql = readFileSync(join(root, file), "utf8");
    let match;
    const create = /create\s+table\s+(?:if\s+not\s+exists\s+)?([a-z_]+\.\w+)\s*\(([\s\S]*?)\n\);/gi;
    while ((match = create.exec(sql)) !== null) {
      const table = match[1].toLowerCase();
      byTable[table] ??= [];
      for (const line of match[2].split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("--")) continue;
        if (/^(constraint|unique|primary|check|foreign|exclude)\b/i.test(trimmed)) continue;
        const col = trimmed.match(/^([a-z_][a-z0-9_]*)\s+/i);
        if (col) add(table, col[1].toLowerCase());
      }
    }
    const alter = /alter\s+table\s+(?:only\s+)?([a-z_]+\.\w+)\s+([\s\S]*?);/gi;
    while ((match = alter.exec(sql)) !== null) {
      const table = match[1].toLowerCase();
      for (const added of match[2].matchAll(/add\s+column\s+(?:if\s+not\s+exists\s+)?([a-z_][a-z0-9_]*)/gi)) {
        add(table, added[1].toLowerCase());
      }
    }
    const view = /create\s+(?:or\s+replace\s+)?view\s+([a-z_]+\.\w+)\s+as\s+select\s+([\s\S]*?)\n\s*from\s/gi;
    while ((match = view.exec(sql)) !== null) {
      const table = match[1].toLowerCase();
      byTable[table] ??= [];
      for (const line of match[2].split("\n")) {
        const trimmed = line.trim();
        const named = trimmed.match(/\bas\s+([a-z_][a-z0-9_]*)\s*,?$/i);
        const bare = trimmed.match(/^[a-z]\.([a-z_][a-z0-9_]*)\s*,?$/i);
        if (named) add(table, named[1].toLowerCase());
        else if (bare) add(table, bare[1].toLowerCase());
      }
    }
  }
  return byTable;
}

/**
 * The objects the merged migrations create in `ops_metrics`: a view maps to `null`, a function to
 * the column names of its `returns table (…)`. pgTAP slot 111 pins the same against the catalogue;
 * this is the half that runs without a database.
 */
function opsObjectsFromMergedMigrations() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "supabase", "migrations");
  const objects = {};
  for (const file of readdirSync(root).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(root, file), "utf8");
    for (const match of sql.matchAll(/create\s+(?:or\s+replace\s+)?view\s+ops_metrics\.(\w+)/gi)) {
      objects[match[1]] = null;
    }
    const fn = /create\s+(?:or\s+replace\s+)?function\s+ops_metrics\.(\w+)\s*\([^)]*\)\s*returns\s+table\s*\(([^)]*)\)/gi;
    for (const match of sql.matchAll(fn)) {
      objects[match[1]] = match[2].split(",").map((part) => part.trim().split(/\s+/)[0]);
    }
  }
  return objects;
}

const SCHEMA = schemaFromMergedMigrations();
const OPS_OBJECTS = opsObjectsFromMergedMigrations();
const MAIN_TABLES = Object.keys(SCHEMA);

/**
 * Every way an `owedBy` can be stale against the merged schema. B7's rule: a metric may say it is
 * owed only for something `main` does not have, and `owedFor` names exactly what that is:
 *   table:<schema.table>            the relation is in no merged migration
 *   column:<schema.table>.<column>  the relation is merged, the column is not
 *   writer:<schema.table>.<column>  both are merged, but nothing writes the value yet
 * The prose may not call a merged relation missing either ("no agent_runs …", "… not on main").
 */
function staleOwedClaims(metric, schema) {
  const problems = [];
  const owedFor = metric.owedFor ?? [];
  if (!metric.owedBy && owedFor.length > 0) problems.push(`${metric.id}: owedFor without owedBy`);
  if (metric.owedBy && owedFor.length === 0) problems.push(`${metric.id}: owedBy without owedFor`);
  for (const entry of owedFor) {
    const [, kind, target] = entry.match(/^(table|column|writer):(.+)$/) ?? [];
    if (!kind) {
      problems.push(`${metric.id}: unreadable owedFor entry ${entry}`);
      continue;
    }
    const parts = target.split(".");
    const table = parts.slice(0, 2).join(".");
    const column = parts[2];
    const have = schema[table];
    if (kind === "table" && have) problems.push(`${metric.id}: owed for ${table}, which a merged migration creates`);
    if (kind !== "table" && !have) problems.push(`${metric.id}: ${entry} names a relation no migration creates`);
    if (kind === "column" && have?.includes(column)) problems.push(`${metric.id}: owed for ${target}, which is merged`);
    if (kind === "writer" && have && !have.includes(column)) {
      problems.push(`${metric.id}: ${entry} names a column that is not merged (say column:)`);
    }
  }
  if (metric.owedBy) {
    for (const table of Object.keys(schema)) {
      const name = table.split(".")[1];
      const said = new RegExp(`\\bno\\s+(?:[a-z_]+\\.)?${name}\\b|\\b${name}\\b[^;]*\\bnot on main\\b`, "i");
      if (said.test(metric.owedBy)) problems.push(`${metric.id}: owedBy calls ${table} missing, but it is merged`);
    }
  }
  return problems;
}

describe("the metric set is closed and named", () => {
  // The list is written out here on purpose: a metric added without a decision here fails.
  const EXPECTED_IDS = [
    "interactive_latency_p95",
    "ingestion_queue_depth",
    "ingestion_queue_oldest_age",
    "ingestion_lease_expired_count",
    "ingestion_failed_not_replayed",
    "ingestion_failed_other",
    "ingestion_attempt_pressure",
    "reconciler_findings",
    "embedding_budget_wait",
    "extract_stage_age_local_box",
    "extract_stage_age_cloud_worker",
    "index_generation_publish_lag",
    "published_generation_pinned",
    "collection_freshness_age",
    "quarantined_sources_count",
    "review_backlog_age",
    "outbox_unprocessed_depth",
    "outbox_oldest_lag",
    "operational_reminder_lag",
    "authz_anomaly_count",
    "audit_write_failure_count",
    "budget_reservation_failure",
    "budget_refused_runs",
    "provider_availability",
    "local_box_uptime",
    "provider_latency_p95",
    "fallback_rate",
    "misconfigured_call_count",
    "verification_pass_rate",
    "eval_score_by_tier",
    "cost_per_answered_question",
    "free_allowance_burn",
    "paid_tier_share",
    "stale_saved_answers",
    "per_tenant_fairness",
    "expert_usefulness",
    "switch_state_age",
  ];

  it("contains exactly the listed metrics, in the listed order", () => {
    expect(METRICS.map((m) => m.id)).toEqual(EXPECTED_IDS);
    expect(new Set(METRICS.map((m) => m.id)).size).toBe(EXPECTED_IDS.length);
  });

  it("gives every metric one source table, one owning packet, one unit and one definition", () => {
    for (const m of METRICS) {
      expect(m.source?.table, m.id).toBeTruthy();
      expect(m.owningPacket, m.id).toBeTruthy();
      expect(m.unit, m.id).toBeTruthy();
      expect(m.source.query, m.id).toBeTruthy();
      expect(Array.isArray(m.columns) && m.columns.length > 0, m.id).toBe(true);
      expect(Array.isArray(m.sourceColumns) && m.sourceColumns.length > 0, m.id).toBe(true);
    }
  });

  it("gives no two metrics the same query", () => {
    const queries = METRICS.map((mt) => mt.source.query);
    expect(new Set(queries).size).toBe(queries.length);
  });

  it("names what is owed for a metric whose relation no merged migration creates", () => {
    for (const m of METRICS) {
      if (!SCHEMA[m.source.table]) {
        expect(m.owedBy, `${m.id} has no relation on main and no owedBy`).toBeTruthy();
        expect(m.owedFor, m.id).toContain(`table:${m.source.table}`);
      }
    }
  });

  it("keeps sourceColumns honest against merged migration DDL", () => {
    for (const metric of METRICS) {
      const tableCols = SCHEMA[metric.source.table];
      if (!tableCols) continue;
      const missing = metric.sourceColumns.filter((c) => !tableCols.includes(c));
      for (const col of missing) {
        expect(metric.owedFor, `${metric.id} reads ${metric.source.table}.${col}, which is not merged`).toContain(
          `column:${metric.source.table}.${col}`,
        );
      }
    }
  });

  it("never keeps an owedBy for a table, column or writer main already has (#192 Round 3 B7)", () => {
    const problems = METRICS.flatMap((m) => staleOwedClaims(m, SCHEMA));
    expect(problems).toEqual([]);
  });

  it("catches a stale owedBy, so the check above is not vacuous", () => {
    const stale = {
      id: "tampered",
      owedBy: "T-104 — no agent_runs table on main",
      owedFor: ["table:public.agent_runs"],
    };
    expect(staleOwedClaims(stale, SCHEMA)).toHaveLength(2);
    const staleColumn = { id: "tampered", owedBy: "T-213", owedFor: ["column:public.knowledge_collections.auto_publish"] };
    expect(staleOwedClaims(staleColumn, SCHEMA)).toHaveLength(1);
    const wrongWriter = { id: "tampered", owedBy: "T-213", owedFor: ["writer:public.knowledge_collections.criticality"] };
    expect(staleOwedClaims(wrongWriter, SCHEMA)).toHaveLength(1);
    const silent = { id: "tampered", owedBy: "T-313", owedFor: [] };
    expect(staleOwedClaims(silent, SCHEMA)).toHaveLength(1);
  });

  it("measures on main what main now has (agent_runs, the budget ledger, evals, provider health, review state, switches)", () => {
    const measurable = {
      interactive_latency_p95: "public.agent_runs",
      reconciler_findings: "job_api.reconciler_findings",
      review_backlog_age: "public.source_versions",
      budget_reservation_failure: "public.budget_reservations",
      provider_availability: "public.provider_health",
      local_box_uptime: "public.provider_health",
      eval_score_by_tier: "public.eval_results",
      cost_per_answered_question: "public.budget_reservations",
      free_allowance_burn: "public.budget_reservations",
      paid_tier_share: "public.budget_reservations",
      per_tenant_fairness: "public.budget_accounts",
      expert_usefulness: "public.eval_results",
      switch_state_age: "toi_control.lifecycle_switches",
    };
    for (const [id, table] of Object.entries(measurable)) {
      const metric = byId(id);
      expect(metric.source.table, id).toBe(table);
      expect(metric.owedBy, `${id} is measurable on main and must not claim to be owed`).toBeNull();
      expect(SCHEMA[table], `${table} is not in the merged schema`).toBeTruthy();
      for (const col of metric.sourceColumns) expect(SCHEMA[table], `${id}.${col}`).toContain(col);
    }
  });

  it("reads the durable run audit for the four metrics its columns can answer (T-313's store)", () => {
    const fromRunAudit = {
      fallback_rate: ["public.run_audit_attempts", ["organisation_id", "outcome", "created_at"], "outcome"],
      misconfigured_call_count: ["public.run_audit_attempts", ["organisation_id", "outcome", "created_at"], "outcome"],
      budget_refused_runs: ["public.run_audit_commits", ["organisation_id", "refusal_marker", "committed_at"], "refusal_marker"],
      authz_anomaly_count: ["public.run_audit_commits", ["organisation_id", "refusal_marker", "committed_at"], "refusal_marker"],
    };
    for (const [id, [table, sourceColumns, written]] of Object.entries(fromRunAudit)) {
      const metric = byId(id);
      expect(metric.source.table, id).toBe(table);
      expect(metric.sourceColumns, id).toEqual(sourceColumns);
      for (const col of sourceColumns) expect(SCHEMA[table], `${id}.${col}`).toContain(col);
      // The store is merged, and nothing on a request path writes to it yet: a reading would be
      // empty for ever, so the metric stays not_available until the caller says the writer runs.
      expect(metric.owedFor, id).toEqual([`writer:${table}.${written}`]);
    }
    expect(byId("budget_refused_runs").source.query).toMatch(/refusal_marker = 'budget_exhausted'/);
    expect(byId("authz_anomaly_count").source.query).toMatch(/refusal_marker = 'permission_denied'/);
    expect(byId("fallback_rate").source.query).toMatch(/group by outcome/);
  });

  it("names no audit table that was only ever a placeholder", () => {
    const text = JSON.stringify(METRICS);
    expect(text).not.toMatch(/public\.audit_(attempts|runs|events)\b/);
  });

  it("keeps the metrics the run audit has no column for owed, naming the column", () => {
    const latency = byId("provider_latency_p95");
    expect(latency.source.table).toBe("public.run_audit_attempts");
    expect(latency.owedFor).toEqual([
      "column:public.run_audit_attempts.task",
      "column:public.run_audit_attempts.duration_ms",
    ]);
    const pass = byId("verification_pass_rate");
    expect(pass.source.table).toBe("public.run_audit_commits");
    expect(pass.owedFor).toEqual(["column:public.run_audit_commits.verifier_outcome"]);
    // No task column on an attempt, so the fallback rate has no task-class breakdown.
    expect(byId("fallback_rate").columns).not.toContain("task_class");
    expect(byId("fallback_rate").owedBy).toMatch(/task/);
    for (const id of ["provider_latency_p95", "verification_pass_rate"]) {
      const v = metricValue(byId(id), { tables: MAIN_TABLES, values: { [id]: 1 }, columnsByTable: SCHEMA });
      expect(v.status, id).toBe("not_available");
      expect(v.reason, id).toMatch(/source columns not measurable yet/);
    }
  });

  it("has one ops_metrics object per metric that has a table and its columns, and none for the rest", () => {
    // per_tenant_fairness is measurable and has no object yet: 111's test 4 says the same.
    const readable = METRICS.filter(
      (mt) => mt.id !== "per_tenant_fairness" && !(mt.owedFor ?? []).some((e) => /^(table|column):/.test(e)),
    ).map((mt) => mt.id);
    expect(Object.keys(OPS_OBJECTS).sort()).toEqual([...readable].sort());
    expect(readable).toHaveLength(30);
  });

  it("gives each ops_metrics function exactly the columns its metric declares, in order", () => {
    const functions = Object.entries(OPS_OBJECTS).filter(([, columns]) => columns !== null);
    expect(functions).toHaveLength(11);
    for (const [id, columns] of functions) expect(columns, id).toEqual(byId(id).columns);
  });

  it("keeps the four latency classes as separate metrics", () => {
    expect(LATENCY_CLASSES).toEqual([
      "interactive",
      "ingestion_queue",
      "extraction_index",
      "manual_review",
    ]);
    for (const cls of LATENCY_CLASSES) {
      expect(METRICS.some((m) => m.latencyClass === cls), cls).toBe(true);
    }
    expect(byId("ingestion_queue_oldest_age").latencyClass).toBe("ingestion_queue");
    expect(byId("interactive_latency_p95").latencyClass).toBe("interactive");
    expect(byId("extract_stage_age_local_box").latencyClass).toBe("extraction_index");
    expect(byId("review_backlog_age").latencyClass).toBe("manual_review");
  });

  it("leaves chat runs closed by the sweep out of the interactive latency (#562)", () => {
    const latency = byId("interactive_latency_p95");
    expect(latency.source.query).toMatch(/not \(status = 'unavailable' and answer_status is null\)/);
    expect(latency.sourceColumns).toContain("answer_status");
  });

  it("defines dead-letter as failed + retries_exhausted, with other failures counted apart", () => {
    const dead = byId("ingestion_failed_not_replayed");
    expect(dead.source.table).toBe("public.ingestion_jobs");
    expect(dead.source.query).toMatch(/status = 'failed'/);
    expect(dead.source.query).toMatch(/last_error = 'retries_exhausted'/);
    expect(dead.gap).toBeUndefined();
    expect(dead.gapNote).toBeUndefined();
    expect(dead.owningPacket).toMatch(/ADR-0005 §10b|#99|T-405/);
    const other = byId("ingestion_failed_other");
    expect(other.source.query).toMatch(/last_error is distinct from 'retries_exhausted'/);
  });

  it("reads T-211's reconciler view and keeps replay as T-405's own, deferred past M1 (#190 Round 1 B1)", () => {
    const rec = byId("reconciler_findings");
    expect(rec.source.table).toBe("job_api.reconciler_findings");
    expect(rec.source.query).toMatch(/group by finding/);
    expect(rec.owningPacket).toMatch(/T-211/);
    expect(rec.owningPacket).toMatch(/replay[^;]*T-405[^;]*deferred past M1/);
    // JSON.stringify drops each rule's predicate function and keeps every string it carries.
    const text = JSON.stringify([METRICS, ALERT_RULES]);
    expect(text).not.toMatch(/U-3|unowned|no packet owns/i);
  });

  it("bounds attempt pressure by the merged job_api.max_attempts(), not an invented ceiling", () => {
    expect(byId("ingestion_attempt_pressure").source.query).toMatch(/job_api\.max_attempts\(\)/);
  });

  it("reads only the event types the dispatcher takes, from the dispatcher's own list (#898)", () => {
    for (const id of ["outbox_unprocessed_depth", "outbox_oldest_lag"]) {
      expect(byId(id).source.query, id).toMatch(/event_type in job_api\.dispatched_events/);
      expect(byId(id).sourceColumns, id).toContain("event_type");
    }
  });

  it("filters extract-stage age to in-flight statuses and uses updated_at", () => {
    for (const id of ["extract_stage_age_local_box", "extract_stage_age_cloud_worker"]) {
      const q = byId(id).source.query;
      expect(q).toMatch(/status in \('queued','leased','running'\)/);
      expect(q).toMatch(/updated_at/);
    }
  });

  it("pins published generations to status=active with no published_at", () => {
    expect(byId("published_generation_pinned").source.query).toMatch(/status = 'active'/);
    expect(byId("published_generation_pinned").source.query).not.toMatch(/published_at/);
    expect(byId("index_generation_publish_lag").source.query).toMatch(/status = 'building'/);
    expect(byId("index_generation_publish_lag").source.query).not.toMatch(/published_at/);
    expect(byId("collection_freshness_age").owedFor).toContain("column:public.knowledge_collections.criticality");
    expect(byId("collection_freshness_age").sourceColumns).toContain("criticality");
  });
});

describe("metric evaluation", () => {
  it("reports not_available with a reason for a metric whose table is missing", () => {
    const v = metricValue(byId("audit_write_failure_count"), { tables: MAIN_TABLES, values: {} });
    expect(v.status).toBe("not_available");
    expect(v.value).toBeNull();
    expect(v.reason).toContain("public.audit_write_failures");
    expect(v.owedBy).toBeTruthy();
  });

  it("reports a real zero as a real zero", () => {
    const v = metricValue(byId("ingestion_failed_not_replayed"), {
      tables: MAIN_TABLES,
      values: { ingestion_failed_not_replayed: 0 },
      columnsByTable: {
        "public.ingestion_jobs": ["organisation_id", "stage", "status", "last_error", "updated_at"],
      },
    });
    expect(v.status).toBe("ok");
    expect(v.value).toBe(0);
  });

  it("reads a metric that main now has as ok when its columns are listed", () => {
    const v = metricValue(byId("interactive_latency_p95"), {
      tables: MAIN_TABLES,
      values: { interactive_latency_p95: 4.2 },
      columnsByTable: SCHEMA,
    });
    expect(v).toEqual({ metricId: "interactive_latency_p95", status: "ok", value: 4.2 });
  });

  it("reports not_available when the table exists but the value was never read", () => {
    const v = metricValue(byId("outbox_oldest_lag"), {
      tables: MAIN_TABLES,
      values: {},
      columnsByTable: {
        "public.outbox_events": ["organisation_id", "event_type", "processed_at", "created_at"],
      },
    });
    expect(v.status).toBe("not_available");
    expect(v.reason).toMatch(/not read/);
    expect(v.value).toBeNull();
  });

  it("reports not_available rather than throwing when the source cannot be reached", () => {
    const v = metricValue(byId("ingestion_queue_depth"), {
      tables: null,
      values: {},
      error: "connection timed out",
    });
    expect(v.status).toBe("not_available");
    expect(v.reason).toContain("connection timed out");
  });

  it("reports an expired credential as not_available with its reason, not as an empty reading", () => {
    // Round 1 N7: the packet's failure box names three absences; the expired credential had no
    // test of its own. The evaluator receives it as the source error the reader reports.
    const v = metricValue(byId("provider_availability"), {
      tables: MAIN_TABLES,
      values: { provider_availability: 1 },
      columnsByTable: SCHEMA,
      error: "credential expired (28P01 password authentication failed)",
    });
    expect(v.status).toBe("not_available");
    expect(v.value).toBeNull();
    expect(v.reason).toContain("credential expired");
  });

  it("does not treat criticality-backed freshness as ok while criticality is owed", () => {
    const v = metricValue(byId("collection_freshness_age"), {
      tables: MAIN_TABLES,
      values: { collection_freshness_age: 10 },
    });
    expect(v.status).toBe("not_available");
    expect(v.owedBy).toMatch(/criticality/);
  });

  it("keeps a metric not_available while nothing writes its column, even with table and column merged", () => {
    const v = metricValue(byId("budget_refused_runs"), {
      tables: MAIN_TABLES,
      values: { budget_refused_runs: 0 },
      columnsByTable: SCHEMA,
    });
    expect(v.status).toBe("not_available");
    expect(v.value).toBeNull();
    expect(v.reason).toMatch(/no writer yet: public\.run_audit_commits\.refusal_marker/);
    const written = metricValue(byId("budget_refused_runs"), {
      tables: MAIN_TABLES,
      values: { budget_refused_runs: 0 },
      columnsByTable: SCHEMA,
      writtenColumns: ["public.run_audit_commits.refusal_marker"],
    });
    expect(written.status).toBe("ok");
    expect(written.value).toBe(0);
  });
});

describe("the alert vocabulary", () => {
  it("is exactly the five §17.1 classes, the three model-chain alarms and the two ruled alerts (#636, #819)", () => {
    expect(ALERT_RULES.map((r) => r.id)).toEqual([
      "authorization_anomalies",
      "audit_loss",
      "budget_failure",
      "stale_critical_collections",
      "stopped_operational_reminders",
      "paid_tier_share_drift",
      "box_offline_too_long",
      "verification_pass_rate_below_baseline",
      "misconfigured_model_call",
      "document_waiting_for_budget",
    ]);
    expect(ruleIds()).toHaveLength(10);
  });

  it("raises document_waiting_for_budget after 24 hours and not before, unless the owner sets another limit (#819)", () => {
    const evaluate = (seconds, thresholds = {}) =>
      evaluateAlerts({
        rules: ALERT_RULES.filter((r) => r.id === "document_waiting_for_budget"),
        facts: { tables: MAIN_TABLES, values: { embedding_budget_wait: seconds }, columnsByTable: SCHEMA },
        thresholds,
      })[0].verdict;
    expect(evaluate(86400)).toBe("ok");
    expect(evaluate(86401)).toBe("fired");
    expect(evaluate(86401, { embedding_budget_wait_max_seconds: 2 * 86400 })).toBe("ok");
    expect(evaluate(7200, { embedding_budget_wait_max_seconds: 3600 })).toBe("fired");
  });

  it("raises misconfigured_model_call on one event, with no threshold to set (#636)", () => {
    const evaluate = (count, writtenColumns = ["public.run_audit_attempts.outcome"]) =>
      evaluateAlerts({
        rules: ALERT_RULES.filter((r) => r.id === "misconfigured_model_call"),
        facts: {
          tables: MAIN_TABLES,
          values: { misconfigured_call_count: count },
          columnsByTable: SCHEMA,
          writtenColumns,
        },
      })[0].verdict;
    expect(evaluate(1)).toBe("fired");
    expect(evaluate(0)).toBe("ok");
    // Until the run audit is written, a 0 would only mean that nobody is counting.
    expect(evaluate(0, [])).toBe("not_available");
  });

  it("references only metrics that exist", () => {
    for (const r of ALERT_RULES) {
      for (const id of r.metricIds) {
        expect(byId(id), `${r.id} references unknown metric ${id}`).toBeTruthy();
      }
    }
  });

  it("reads both local_box_uptime and extract queue age for box_offline_too_long", () => {
    const rule = ALERT_RULES.find((r) => r.id === "box_offline_too_long");
    expect(rule.metricIds).toEqual(["local_box_uptime", "extract_stage_age_local_box"]);
  });

  it("marks which thresholds are the owner's and refuses to invent a number", () => {
    const ownerSet = ALERT_RULES.filter((r) => r.thresholdKind === "owner_set");
    expect(ownerSet.length).toBeGreaterThanOrEqual(6);
    for (const r of ALERT_RULES) {
      expect(["owner_set", "definitional", "ruled", "none"], r.id).toContain(r.thresholdKind);
      if (r.thresholdKind === "owner_set") {
        expect(r.thresholdKey, `${r.id} is owner-set but names no key`).toBeTruthy();
      }
    }
  });

  it("reports threshold_unset instead of silently passing", () => {
    const verdicts = evaluateAlerts({
      facts: { tables: MAIN_TABLES, values: {} },
      thresholds: {},
    });
    const unset = verdicts.filter((v) => v.verdict === "threshold_unset");
    expect(unset.length).toBeGreaterThan(0);
    expect(verdicts).toHaveLength(ALERT_RULES.length);
    for (const r of ALERT_RULES.filter((x) => x.thresholdKind === "owner_set")) {
      expect(verdicts.find((v) => v.ruleId === r.id).verdict).toBe("threshold_unset");
    }
  });

  it("fires each rule on a synthetic condition, so no rule is incapable of firing", () => {
    const runs = runDryRuns();
    expect(runs).toHaveLength(ALERT_RULES.length);
    for (const run of runs) {
      expect(run.verdict, `${run.ruleId} cannot be made to fire: ${run.detail ?? ""}`).toBe("fired");
      expect(run.condition, run.ruleId).toBeTruthy();
    }
  });

  it("returns one dry-run row per rule id with no duplicates", () => {
    const runs = runDryRuns();
    const ids = runs.map((r) => r.ruleId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps evaluating sibling rules when one predicate throws", () => {
    const boom = {
      id: "boom_rule",
      className: "authorization",
      metricIds: ["authz_anomaly_count"],
      thresholdKind: "definitional",
      predicate: () => {
        throw new Error("predicate exploded");
      },
    };
    const verdicts = evaluateAlerts({
      rules: [boom, ...ALERT_RULES],
      facts: {
        tables: MAIN_TABLES,
        values: { authz_anomaly_count: 5 },
        columnsByTable: SCHEMA,
        writtenColumns: ["public.run_audit_commits.refusal_marker"],
      },
      thresholds: {},
    });
    const bad = verdicts.find((v) => v.ruleId === "boom_rule");
    expect(bad.verdict).toBe("evaluation_error");
    expect(bad.detail).toContain("predicate exploded");
    expect(verdicts.filter((v) => v.verdict === "evaluation_error")).toHaveLength(1);
    expect(verdicts.length).toBe(ALERT_RULES.length + 1);
  });

  it("reports not_available for stopped_operational_reminders when a metric input is missing", () => {
    const [verdict] = evaluateAlerts({
      rules: ALERT_RULES.filter((r) => r.id === "stopped_operational_reminders"),
      facts: {
        tables: ["public.outbox_events"],
        values: { outbox_oldest_lag: 90000 },
        columnsByTable: {
          "public.outbox_events": ["organisation_id", "event_type", "processed_at", "created_at"],
        },
      },
      thresholds: { reminder_overdue_max_seconds: 1800 },
    });
    expect(verdict.verdict).toBe("not_available");
    expect(verdict.detail).toMatch(/operational_reminder_lag/);
    expect(verdict.detail).toMatch(/scheduled_reminders|owed by/i);
  });

  it("reports not_available for verification_pass_rate_below_baseline when a metric input is missing", () => {
    const [verdict] = evaluateAlerts({
      rules: ALERT_RULES.filter((r) => r.id === "verification_pass_rate_below_baseline"),
      facts: {
        tables: ["public.run_audit_commits"],
        values: { verification_pass_rate: 0.5 },
        columnsByTable: {
          "public.run_audit_commits": ["organisation_id", "verifier_outcome"],
        },
      },
      thresholds: { verification_pass_floor: 0.8 },
    });
    expect(verdict.verdict).toBe("not_available");
    expect(verdict.detail).toMatch(/eval_score_by_tier/);
  });

  it("on main's schema the verification alarm waits on the run ledger, not on the merged eval tables", () => {
    const [verdict] = evaluateAlerts({
      rules: ALERT_RULES.filter((r) => r.id === "verification_pass_rate_below_baseline"),
      facts: { tables: MAIN_TABLES, values: { eval_score_by_tier: 0.84 }, columnsByTable: SCHEMA },
      thresholds: { verification_pass_floor: 0.8 },
    });
    expect(verdict.verdict).toBe("not_available");
    expect(verdict.detail).toMatch(/verification_pass_rate/);
    expect(verdict.detail).not.toMatch(/eval_score_by_tier/);
    expect(verdict.detail).toMatch(/T-313/);
  });

  it("keeps budget_failure not_available while refused runs have no writer, even with the ledger read", () => {
    const [verdict] = evaluateAlerts({
      rules: ALERT_RULES.filter((r) => r.id === "budget_failure"),
      facts: { tables: MAIN_TABLES, values: { budget_reservation_failure: 9, budget_refused_runs: 9 }, columnsByTable: SCHEMA },
      thresholds: { budget_refusal_count_max: 5 },
    });
    expect(verdict.verdict).toBe("not_available");
    expect(verdict.detail).toMatch(/budget_refused_runs: no writer yet/);
  });

  it("can fire box_offline_too_long on main's real schema (provider_health + ingestion_jobs)", () => {
    const [verdict] = evaluateAlerts({
      rules: ALERT_RULES.filter((r) => r.id === "box_offline_too_long"),
      facts: {
        tables: MAIN_TABLES,
        values: { local_box_uptime: 9000, extract_stage_age_local_box: 60 },
        columnsByTable: SCHEMA,
      },
      thresholds: { box_offline_max_seconds: 7200 },
    });
    expect(verdict.verdict).toBe("fired");
  });
});

describe("the read path must not become a leak channel", () => {
  it("declares no forbidden field in any metric's output columns", () => {
    const offenders = [];
    for (const m of METRICS) {
      for (const col of m.columns) {
        if (FORBIDDEN_OUTPUT_FIELDS.some((f) => f.test(col))) offenders.push(`${m.id}.${col}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("actually rejects a forbidden column, so the check above is not vacuous", () => {
    const tampered = {
      ...byId("collection_freshness_age"),
      columns: ["organisation_id", "max_age_seconds", "prompt_body", "signed_url"],
    };
    const found = FORBIDDEN_OUTPUT_FIELDS.some((f) =>
      tampered.columns.some((c) => f.test(c)),
    );
    expect(found).toBe(true);
  });

  it("carries a tenant scoping on every metric that matches the rows it emits", () => {
    for (const m of METRICS) {
      expect(["organisation", "platform"], `${m.id} has no scoping mode`).toContain(m.scoping?.mode);
      if (m.scoping.mode === "organisation") {
        expect(m.columns, m.id).toContain("organisation_id");
        expect(m.sourceColumns, m.id).toContain("organisation_id");
        if (SCHEMA[m.source.table]) expect(SCHEMA[m.source.table], m.id).toContain("organisation_id");
      } else {
        // A platform row is provider- or switch-level: no tenant column, no per-tenant breakdown.
        expect(m.columns, m.id).not.toContain("organisation_id");
      }
    }
  });

  it("is server-only, with no request-role grant and no ops.read area (#190 rulings, S6)", () => {
    expect(READ_PATH.mode).toBe("server_only");
    expect(READ_PATH.requestRoleGrants).toEqual([]);
    expect(READ_PATH.permissionArea).toBeNull();
    expect(READ_PATH.reader).toMatch(/NOLOGIN/);
    expect(READ_PATH.ruling).toMatch(/^https:\/\/github\.com\/TerraOI\/TerraOI\/pull\/190#issuecomment-6986310396/);
    const text = JSON.stringify(METRICS);
    expect(text).not.toMatch(/ops\.read/);
  });
});

describe("every item of plan §17.1 has its metric", () => {
  const AFTER_M1 = "after M1: connectors come with TOI-08 (plan §17.1, M1 scope)";
  /** The plan's own words, and the metrics that answer them. */
  const ITEMS = {
    "interactive latency": ["interactive_latency_p95"],
    "connector discovery": AFTER_M1,
    "ingestion queue delay": ["ingestion_queue_oldest_age", "ingestion_queue_depth"],
    "extraction/index time": ["extract_stage_age_cloud_worker", "index_generation_publish_lag"],
    "manual review": ["review_backlog_age"],
    "last successful connector/ACL check": AFTER_M1,
    "published corpus freshness": ["collection_freshness_age", "published_generation_pinned"],
    "stale saved answers": ["stale_saved_answers"],
    "quarantined sources": ["quarantined_sources_count"],
    "failed/outbox jobs": ["ingestion_failed_other", "outbox_unprocessed_depth", "outbox_oldest_lag"],
    "retry/dead-letter volume": ["ingestion_attempt_pressure", "ingestion_failed_not_replayed"],
    "per-tenant fairness": ["per_tenant_fairness"],
    "expert usefulness/correctness": ["expert_usefulness"],
    availability: ["provider_availability"],
    latency: ["provider_latency_p95"],
    "fallback rate": ["fallback_rate"],
    "verification pass rate": ["verification_pass_rate"],
    "eval score by tier": ["eval_score_by_tier"],
    "cost per answered question": ["cost_per_answered_question"],
    "free-allowance burn": ["free_allowance_burn"],
    "local-box uptime": ["local_box_uptime"],
    "OCR queue age": ["extract_stage_age_local_box"],
  };

  /** The items of the four sentences in §17.1 that say what to measure, read from the plan itself. */
  function planItems() {
    const plan = readFileSync(new URL("../docs/plan/TerraOI-plan-v1.3.md", import.meta.url), "utf8");
    const section = plan.slice(plan.indexOf("### 17.1 "), plan.indexOf("### 17.2 "));
    const sentences = [
      /Dashboards distinguish ([^.]+)\./,
      /\. Track (last successful [^.]+)\./,
      /per provider and task class, track ([^.]+)\./,
      /\. Track (local-box [^.]+)\./,
    ].map((pattern) => pattern.exec(section)?.[1] ?? `not found: ${pattern}`);
    return sentences.flatMap((sentence) =>
      sentence
        .replace(/ \([^)]*\)/g, "")
        .split(/, and |, | and | from /)
        .map((item) => item.trim()),
    );
  }

  it("names every item of the plan's sentences, and none that the plan does not have", () => {
    expect(planItems().sort()).toEqual(Object.keys(ITEMS).sort());
  });

  it("maps each item to metrics that exist, each metric to one item, and leaves out connectors only", () => {
    const mapped = Object.values(ITEMS).filter(Array.isArray).flat();
    expect(mapped.filter((id) => !METRICS.some((metric) => metric.id === id))).toEqual([]);
    expect(new Set(mapped).size).toBe(mapped.length);
    expect(Object.keys(ITEMS).filter((item) => ITEMS[item] === AFTER_M1)).toEqual([
      "connector discovery",
      "last successful connector/ACL check",
    ]);
  });
});
