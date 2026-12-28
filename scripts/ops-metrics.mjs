/**
 * T-405 (plan §17.1): the metric set and the alert vocabulary, as data.
 *
 * Two rules this module exists to enforce:
 *
 * 1. **A metric with no source underneath it reads `not_available` and names what is owed —
 *    never `0`.** Plan §8.2's "empty and failed are different answers", applied to operations.
 *    An ops dashboard that shows zero stuck jobs while the stuck-job table does not exist is worse
 *    than one that admits it cannot look. `owedFor` says exactly what is missing (a table, a
 *    column, or a writer for a column that exists), and the unit test checks each entry against
 *    the merged migrations so a claim cannot outlive the migration that settles it (#192 B7).
 * 2. **A rule nobody can make fire is not evidence.** Every rule here carries a synthetic
 *    condition that must fire it (`runDryRuns`), and a rule whose threshold nobody has set
 *    reports `threshold_unset` instead of passing quietly — the same defect class as issue #180,
 *    where a lint step that could not fail was reported as a passing gate.
 *
 * Nothing here connects to a database. Availability is an *input* (`facts.tables`,
 * `facts.columnsByTable`, and `facts.writtenColumns` for a column nobody writes yet), because a
 * hard-coded "these tables exist as of today" rots the moment a migration merges. The definitions,
 * the units, the tenant scoping and the alert rules are the deliverable; the SQL that fills them in
 * is read-only views and functions over the owning packets' tables, read **server-only**
 * (`READ_PATH`): the `ops_metrics` schema, with pgTAP slot 111.
 */

export const LATENCY_CLASSES = [
  "interactive",
  "ingestion_queue",
  "extraction_index",
  "manual_review",
];

/**
 * The supervisor's ruling on T-405's read path (#190 rulings comment, S6): fleet metrics span
 * tenants, and plan §3.2 gives a platform admin no automatic customer access, so there is no
 * `ops.read` area and no request-role grant. The views are aggregate and content-free, and the
 * dashboard product reads them through its own NOLOGIN role (one role per server path, #134),
 * recorded on T-004 like the others. Tenant-facing spend views stay T-313's.
 */
export const READ_PATH = {
  mode: "server_only",
  requestRoleGrants: [],
  permissionArea: null,
  reader: "the dashboard product's own NOLOGIN role (one role per server path, #134), recorded on T-004",
  ruling: "https://github.com/TerraOI/TerraOI/pull/190#issuecomment-6986310396 (S6)",
};

/**
 * §17.1's negative test, made checkable: a metric row is an aggregate, and these field shapes
 * are the ones that would turn an operations view into a content-read channel. Provider
 * *display* identity is included because §17.1 and `src/contracts/chat.ts` keep provider and
 * model naming away from employee-visible surfaces; a server-only metric may group by the
 * registry key `provider_key`.
 */
export const FORBIDDEN_OUTPUT_FIELDS = [
  /prompt_body/i,
  /personal_prompt/i,
  /document_text/i,
  /chunk_(text|detail|body)/i,
  /query_string/i,
  /signed_url/i,
  /object_key/i,
  /provider_(name|slug|display|label)/i,
  /eval_case_text/i,
  /email|address|phone/i,
];

const ORGANISATION = {
  mode: "organisation",
  note: "one row per organisation_id; a row never mixes two tenants; read server-only (READ_PATH)",
};
const PLATFORM = {
  mode: "platform",
  note: "provider- or switch-level rows with no tenant column and no per-tenant breakdown; read server-only (READ_PATH)",
};

/**
 * The durable run audit (T-313, 20261223071000_run_audit_store.sql) records attempts, commits and
 * delivery outcomes. Three things about it keep metrics owed, each named where it applies.
 */
const RUN_AUDIT = "T-313 F22, the run audit (20261223071000_run_audit_store.sql)";
const RUN_AUDIT_WRITER = `${RUN_AUDIT} and T-004: the store, its server role (#831) and the chat path's writes are merged, but no environment has the RUN_AUDIT_DB login and binding yet, so both tables stay empty`;

const m = (spec) => ({
  scoping: ORGANISATION,
  owedBy: null,
  owedFor: [],
  latencyClass: null,
  columns: ["organisation_id"],
  sourceColumns: [],
  ...spec,
});

export const METRICS = [
  // ---- model chain, interactive -------------------------------------------------------
  m({
    id: "interactive_latency_p95",
    label: "Answer latency a user actually waits for",
    unit: "seconds",
    kind: "latency",
    latencyClass: "interactive",
    source: {
      table: "public.agent_runs",
      query: "percentile_cont(0.95) of (completed_at - started_at) where status <> 'running' and not (status = 'unavailable' and answer_status is null), per organisation and expert_key over the owner-set window",
    },
    sourceColumns: ["organisation_id", "expert_key", "status", "answer_status", "started_at", "completed_at"],
    columns: ["organisation_id", "expert_key", "p95_seconds", "run_count"],
    owningPacket: "T-104 (agent_runs, merged as #178; started_at and completed_at are written once per run)",
  }),
  // ---- ingestion queue ---------------------------------------------------------------
  m({
    id: "ingestion_queue_depth",
    label: "Jobs waiting by stage",
    unit: "count",
    kind: "count",
    latencyClass: "ingestion_queue",
    source: { table: "public.ingestion_jobs", query: "count(*) where status in ('queued','leased','running') group by stage, executor" },
    sourceColumns: ["organisation_id", "stage", "executor", "status"],
    columns: ["organisation_id", "stage", "executor", "waiting_count"],
    owningPacket: "T-211 (job API) over T-111's table",
  }),
  m({
    id: "ingestion_queue_oldest_age",
    label: "How long the oldest waiting job has been waiting",
    unit: "seconds",
    kind: "age",
    latencyClass: "ingestion_queue",
    source: { table: "public.ingestion_jobs", query: "max(extract(epoch from now() - updated_at)) where status = 'queued'" },
    sourceColumns: ["organisation_id", "stage", "status", "updated_at"],
    columns: ["organisation_id", "stage", "oldest_wait_seconds"],
    owningPacket: "T-211 (job API)",
  }),
  m({
    id: "ingestion_lease_expired_count",
    label: "Leases that ran out while the worker was still holding them",
    unit: "count",
    kind: "count",
    latencyClass: "ingestion_queue",
    source: { table: "public.ingestion_jobs", query: "count(*) where status in ('leased','running') and lease_expires_at < now()" },
    sourceColumns: ["organisation_id", "stage", "status", "lease_expires_at"],
    columns: ["organisation_id", "stage", "expired_lease_count"],
    owningPacket: "T-211 (job API)",
  }),
  m({
    id: "ingestion_failed_not_replayed",
    label: "Dead-lettered jobs — status=failed and last_error=retries_exhausted (ADR-0005 §10b / #99)",
    unit: "count",
    kind: "count",
    latencyClass: "ingestion_queue",
    source: {
      table: "public.ingestion_jobs",
      query: "count(*) where status = 'failed' and last_error = 'retries_exhausted'",
    },
    sourceColumns: ["organisation_id", "stage", "status", "last_error", "updated_at"],
    columns: ["organisation_id", "stage", "dead_letter_count", "oldest_dead_letter_seconds"],
    owningPacket:
      "T-211 (writes retries_exhausted per ADR-0005 §10b / #99); replay under a new parser generation is T-405's own, deferred past M1",
  }),
  m({
    id: "ingestion_failed_other",
    label: "Failed jobs that are not dead letters (last_error is not retries_exhausted)",
    unit: "count",
    kind: "count",
    latencyClass: "ingestion_queue",
    source: {
      table: "public.ingestion_jobs",
      query: "count(*) where status = 'failed' and (last_error is distinct from 'retries_exhausted')",
    },
    sourceColumns: ["organisation_id", "stage", "status", "last_error"],
    columns: ["organisation_id", "stage", "other_failed_count"],
    owningPacket: "T-211 (job API); abort reasons stay a closed vocabulary per ADR-0005 §10b",
  }),
  m({
    id: "ingestion_attempt_pressure",
    label: "Jobs one attempt away from the dead letter",
    unit: "count",
    kind: "count",
    latencyClass: "ingestion_queue",
    source: {
      table: "public.ingestion_jobs",
      query: "count(*) where status in ('queued','leased','running') and attempt >= job_api.max_attempts() - 1",
    },
    sourceColumns: ["organisation_id", "stage", "attempt", "status"],
    columns: ["organisation_id", "stage", "high_attempt_count", "max_attempt"],
    owningPacket: "T-211 (job API; job_api.max_attempts() = 5 per ADR-0005 §10b and §10c)",
  }),
  m({
    id: "reconciler_findings",
    label: "The reconciler's findings: stuck_job, recent_failure and missing_job",
    unit: "count",
    kind: "count",
    latencyClass: "ingestion_queue",
    source: { table: "job_api.reconciler_findings", query: "count(*) group by finding, stage" },
    sourceColumns: ["organisation_id", "finding", "stage", "status"],
    columns: ["organisation_id", "finding", "stage", "finding_count"],
    owningPacket:
      "T-211 (the reconciler view, 20261120212000_ocr_job_leases.sql §13; granted to nobody, so it is read only through T-405's server-only path); T-405's dashboards read it, and replay under a new parser generation is T-405's own per #99 / ADR-0005 §10b, deferred past M1",
  }),
  m({
    id: "embedding_budget_wait",
    label: "Documents that wait to be indexed because the budget refuses them, and for how long",
    unit: "seconds",
    kind: "age",
    latencyClass: "ingestion_queue",
    source: {
      table: "public.ingestion_jobs",
      query:
        "count(*) and max(extract(epoch from now() - budget_refused_since)) where status in ('queued','leased','running') and last_error = 'embedding_budget_refused', per organisation",
    },
    sourceColumns: ["organisation_id", "status", "last_error", "budget_refused_since"],
    columns: ["organisation_id", "waiting_count", "oldest_wait_seconds"],
    owningPacket: "T-113 (the index job) over T-313's ledger (#819)",
  }),
  // ---- extraction and index ----------------------------------------------------------
  m({
    id: "extract_stage_age_local_box",
    label: "OCR queue age on the tenant's local box",
    unit: "seconds",
    kind: "age",
    latencyClass: "extraction_index",
    source: {
      table: "public.ingestion_jobs",
      query:
        "max(extract(epoch from now() - updated_at)) where stage = 'extract' and executor = 'local_box' and status in ('queued','leased','running')",
    },
    sourceColumns: ["organisation_id", "stage", "executor", "status", "updated_at", "created_at"],
    columns: ["organisation_id", "oldest_extract_seconds", "waiting_count"],
    owningPacket: "T-211 (job API) + T-314 (the box's health record)",
  }),
  m({
    id: "extract_stage_age_cloud_worker",
    label: "Extraction queue age on the platform Worker",
    unit: "seconds",
    kind: "age",
    latencyClass: "extraction_index",
    source: {
      table: "public.ingestion_jobs",
      query:
        "max(extract(epoch from now() - updated_at)) where stage = 'extract' and executor = 'cloud_worker' and status in ('queued','leased','running')",
    },
    sourceColumns: ["organisation_id", "stage", "executor", "status", "updated_at", "created_at"],
    columns: ["organisation_id", "oldest_extract_seconds", "waiting_count"],
    owningPacket: "T-211 (job API)",
  }),
  m({
    id: "index_generation_publish_lag",
    label: "How long an index generation has been building without becoming active",
    unit: "seconds",
    kind: "age",
    latencyClass: "extraction_index",
    source: {
      table: "public.embedding_indexes",
      query: "max(extract(epoch from now() - created_at)) where status = 'building'",
    },
    sourceColumns: ["organisation_id", "generation", "status", "created_at"],
    columns: ["organisation_id", "generation", "build_age_seconds"],
    owningPacket: "T-113 (chunk embed and publish)",
  }),
  m({
    id: "published_generation_pinned",
    label: "Which index generation retrieval is answering from (status=active), and how many are active",
    unit: "count",
    kind: "count",
    source: {
      table: "public.embedding_indexes",
      query: "count(*) filter (where status = 'active') and the active generation per organisation_id, index_key",
    },
    sourceColumns: ["organisation_id", "index_key", "generation", "status"],
    columns: ["organisation_id", "index_key", "pinned_generation", "active_generation_count"],
    owningPacket: "T-113; the pointer switch is its SQL half (slot 036)",
  }),
  // ---- corpus freshness and review ---------------------------------------------------
  m({
    id: "collection_freshness_age",
    label: "How stale each critical collection is",
    unit: "seconds",
    kind: "age",
    source: {
      table: "public.knowledge_collections",
      query:
        "max(extract(epoch from now() - sv.published_at)) per collection over its newest published source version, filtered to critical collections",
    },
    sourceColumns: ["organisation_id", "id", "criticality"],
    columns: ["organisation_id", "collection_id", "stale_seconds"],
    owningPacket: "T-111 (merged) for the collection; which packet adds the criticality mark is an owner decision",
    owedBy:
      "a needs-contract request: no merged migration records collection criticality (T-213 added review_independent and auto_publish only), and which packet adds it is an owner decision",
    owedFor: ["column:public.knowledge_collections.criticality"],
  }),
  m({
    id: "quarantined_sources_count",
    label: "Source versions in quarantined state",
    unit: "count",
    kind: "count",
    source: { table: "public.source_versions", query: "count(*) where state = 'quarantined'" },
    sourceColumns: ["organisation_id", "state", "collection_id"],
    columns: ["organisation_id", "quarantined_count"],
    owningPacket: "T-111 (merged) + T-213 (quarantine and revoke, merged)",
  }),
  m({
    id: "review_backlog_age",
    label: "How long a source version has been waiting on a human reviewer",
    unit: "seconds",
    kind: "age",
    latencyClass: "manual_review",
    source: {
      table: "public.source_versions",
      query:
        "max(extract(epoch from now() - updated_at)) and count(*) where state = 'awaiting_review', per collection (updated_at stands in for time-in-state; there is no per-state timestamp)",
    },
    sourceColumns: ["organisation_id", "collection_id", "state", "updated_at"],
    columns: ["organisation_id", "collection_id", "oldest_pending_seconds", "pending_count"],
    owningPacket:
      "T-213 (the review queue is source_versions in awaiting_review; decisions land in knowledge_review_decisions, 20261124130000_review_publish.sql)",
  }),
  // ---- outbox and reminders ----------------------------------------------------------
  m({
    id: "outbox_unprocessed_depth",
    label: "Domain events waiting to be dispatched",
    unit: "count",
    kind: "count",
    source: {
      table: "public.outbox_events",
      query: "count(*) where processed_at is null and event_type in job_api.dispatched_events group by aggregate_type",
    },
    sourceColumns: ["organisation_id", "aggregate_type", "event_type", "processed_at"],
    columns: ["organisation_id", "aggregate_type", "unprocessed_count"],
    owningPacket: "T-111 (merged) + T-211 (the dispatcher)",
  }),
  m({
    id: "outbox_oldest_lag",
    label: "How long the oldest event waiting to be dispatched has waited",
    unit: "seconds",
    kind: "age",
    source: {
      table: "public.outbox_events",
      query:
        "max(extract(epoch from now() - created_at)) where processed_at is null and event_type in job_api.dispatched_events",
    },
    sourceColumns: ["organisation_id", "event_type", "processed_at", "created_at"],
    columns: ["organisation_id", "oldest_event_seconds"],
    owningPacket: "T-111 (merged) + T-211 (the dispatcher)",
  }),
  m({
    id: "operational_reminder_lag",
    label: "Scheduled reminders that stopped going out",
    unit: "seconds",
    kind: "age",
    source: { table: "public.scheduled_reminders", query: "max(extract(epoch from now() - due_at)) over reminders that are due and unsent" },
    sourceColumns: ["organisation_id", "reminder_type", "due_at"],
    columns: ["organisation_id", "reminder_type", "oldest_overdue_seconds"],
    owningPacket: "TOI-07 (plan §15.1: reminder consistency; scheduled after M1)",
    owedBy: "TOI-07, after M1 (plan §15.1): no reminder schedule is merged and no M1 packet owns one; the table name is TOI-07's to choose",
    owedFor: ["table:public.scheduled_reminders"],
  }),
  // ---- §17.1's five alert classes: the facts they read -------------------------------
  m({
    id: "authz_anomaly_count",
    label: "Authorization decisions that look wrong",
    unit: "count",
    kind: "count",
    source: {
      table: "public.run_audit_commits",
      query:
        "count(*) where refusal_marker = 'permission_denied' and committed_at within the owner-set window, per organisation; anomaly_class is the marker",
    },
    sourceColumns: ["organisation_id", "refusal_marker", "committed_at"],
    columns: ["organisation_id", "anomaly_class", "anomaly_count"],
    owningPacket: "T-313 (the run-audit commit and its closed refusal markers, F22)",
    owedBy: RUN_AUDIT_WRITER,
    owedFor: ["writer:public.run_audit_commits.refusal_marker"],
  }),
  m({
    id: "audit_write_failure_count",
    label: "Audit rows that failed to be written",
    unit: "count",
    kind: "count",
    source: { table: "public.audit_write_failures", query: "count(*) over the owner-set window; any is reportable" },
    sourceColumns: ["organisation_id"],
    columns: ["organisation_id", "failed_write_count"],
    owningPacket: "T-313 (the audit writer, F22)",
    owedBy: `${RUN_AUDIT}: a write that failed leaves nothing behind in it, and which packet records one is undecided`,
    owedFor: ["table:public.audit_write_failures"],
  }),
  m({
    id: "budget_reservation_failure",
    label: "Budget liability the ledger could not settle (reservations reconciled as ambiguous)",
    unit: "count",
    kind: "count",
    source: {
      table: "public.budget_reservations",
      query: "count(*) where state = 'ambiguous' and created_at within the owner-set window",
    },
    sourceColumns: ["organisation_id", "state", "created_at"],
    columns: ["organisation_id", "ambiguous_count"],
    owningPacket: "T-313 (F19 reserve and reconcile, 20261124120000_budget_reserve.sql)",
  }),
  m({
    id: "budget_refused_runs",
    label: "Runs in which budget refused a call",
    unit: "count",
    kind: "count",
    source: {
      table: "public.run_audit_commits",
      query: "count(*) where refusal_marker = 'budget_exhausted' and committed_at within the owner-set window, per organisation",
    },
    sourceColumns: ["organisation_id", "refusal_marker", "committed_at"],
    columns: ["organisation_id", "refused_count"],
    owningPacket: "T-313 (budget authority, §12.3, and the run-audit commit that records the refusal)",
    owedBy: `${RUN_AUDIT_WRITER}; budget_ledger.reserve_v1 refuses by raising P0001 and writes no row of its own`,
    owedFor: ["writer:public.run_audit_commits.refusal_marker"],
  }),
  // ---- model-chain metrics (§17.1 v1.3, per provider × task class) -------------------
  m({
    id: "provider_availability",
    label: "Provider availability from the health checks",
    unit: "ratio",
    kind: "ratio",
    scoping: PLATFORM,
    source: {
      table: "public.provider_health",
      query:
        "count(*) filter (where status = 'healthy') / count(*) per provider_key over the owner-set window of checked_at; per task class by joining public.provider_routes",
    },
    sourceColumns: ["provider_key", "status", "checked_at"],
    columns: ["provider_key", "availability_ratio", "check_count"],
    owningPacket: "T-116 (provider_health) + T-314 (its writer, 20261126150000_provider_health_writer.sql)",
  }),
  m({
    id: "local_box_uptime",
    label: "Local-box offline age (seconds since the last healthy check); §17.1 local-box uptime",
    unit: "seconds",
    kind: "age",
    scoping: PLATFORM,
    source: {
      table: "public.provider_health",
      query:
        "extract(epoch from now() - max(checked_at) filter (where status = 'healthy')) where provider_key = 'local_box', when its newest check is not healthy; 0 while it is",
    },
    sourceColumns: ["provider_key", "status", "checked_at"],
    columns: ["provider_key", "offline_seconds"],
    owningPacket:
      "T-314 (F37 health writer; docs/runbooks/box-offline-drill.md). The registry has one local_box provider row; per-tenant boxes are not modelled on main",
  }),
  m({
    id: "provider_latency_p95",
    label: "Provider call latency",
    unit: "seconds",
    kind: "latency",
    latencyClass: "interactive",
    source: { table: "public.run_audit_attempts", query: "percentile_cont(0.95) of call duration per provider_key x task" },
    sourceColumns: ["organisation_id", "provider_key", "task", "duration_ms"],
    columns: ["organisation_id", "provider_key", "task_class", "p95_seconds"],
    owningPacket: "T-313 (attempt records, F22)",
    owedBy: `a needs-contract request against ${RUN_AUDIT}: an attempt row records neither its task nor how long the call took (recorded_at is one instant), and the column names are T-313's to choose; provider_health.latency_ms is probe latency, not call latency, so it is not substituted`,
    owedFor: ["column:public.run_audit_attempts.task", "column:public.run_audit_attempts.duration_ms"],
  }),
  m({
    id: "fallback_rate",
    label: "How often the chain fell back, by the attempt outcome F40 already records",
    unit: "ratio",
    kind: "ratio",
    source: {
      table: "public.run_audit_attempts",
      query:
        "count(*) / the organisation's count(*) over attempts with created_at within the owner-set window, group by outcome; the fallback rate is the sum over every outcome but 'answered', so an 'answered' row at 1 is a real 0",
    },
    sourceColumns: ["organisation_id", "outcome", "created_at"],
    columns: ["organisation_id", "outcome", "outcome_ratio", "outcome_count", "attempt_count"],
    owningPacket: "T-313 (attempt records); the outcome vocabulary is F40's and already closed",
    owedBy: `${RUN_AUDIT_WRITER}. The breakdown by task class is a separate needs-contract request: an attempt row has no task column`,
    owedFor: ["writer:public.run_audit_attempts.outcome"],
  }),
  m({
    id: "misconfigured_call_count",
    label: "Model calls a provider refused as malformed, which stop the chain",
    unit: "count",
    kind: "count",
    source: {
      table: "public.run_audit_attempts",
      query:
        "count(*) where outcome = 'invalid_request' and created_at within the owner-set window, per organisation",
    },
    sourceColumns: ["organisation_id", "outcome", "created_at"],
    columns: ["organisation_id", "misconfigured_count"],
    owningPacket: "T-313 (attempt records) + T-115 (the gateway's invalid_request, #636)",
    owedBy: RUN_AUDIT_WRITER,
    owedFor: ["writer:public.run_audit_attempts.outcome"],
  }),
  m({
    id: "verification_pass_rate",
    label: "Verifier pass rate per tier",
    unit: "ratio",
    kind: "ratio",
    source: {
      table: "public.run_audit_commits",
      query:
        "count(*) filter (where verifier_outcome = 'pass') / count(*) per tier, the tier being run_audit_attempts.capability_tier of the run's answering attempt",
    },
    sourceColumns: ["organisation_id", "verifier_outcome"],
    columns: ["organisation_id", "tier", "pass_ratio", "run_count"],
    owningPacket: "T-313 (the verifier outcome is traced per run, F22)",
    owedBy: `a needs-contract request against ${RUN_AUDIT}: a commit records answer_status and the verifier's route (F40) but not what the verifier decided, and the column name is T-313's to choose`,
    owedFor: ["column:public.run_audit_commits.verifier_outcome"],
  }),
  m({
    id: "eval_score_by_tier",
    label: "Eval score per tier, the baseline the alarms compare against",
    unit: "score",
    kind: "score",
    source: {
      table: "public.eval_results",
      query:
        "avg(score) per eval_runs.chain_config->'compose' over completed eval runs (join on run_id); a single-provider compose chain is that tier's baseline",
    },
    sourceColumns: ["organisation_id", "run_id", "score"],
    columns: ["organisation_id", "compose_chain", "eval_run_id", "mean_score", "case_count"],
    owningPacket: "T-312 (eval_runs and eval_results, 20261125100000_evals.sql; writers in 20261126140000_eval_run_writers.sql)",
  }),
  m({
    id: "cost_per_answered_question",
    label: "What an answered question cost, in the ledger's units",
    unit: "units",
    kind: "cost",
    source: {
      table: "public.budget_reservations",
      query:
        "sum(used_units) over settled reservations whose agent_runs row has status = 'answered', divided by the count of those runs, per organisation",
    },
    sourceColumns: ["organisation_id", "run_id", "state", "used_units"],
    columns: ["organisation_id", "units_per_answer", "answered_count"],
    owningPacket: "T-313 (the F19 ledger meters units, §12.3; a currency rate is owner-set) + T-104 (agent_runs)",
  }),
  m({
    id: "free_allowance_burn",
    label: "How much of a provider's free allowance has been used",
    unit: "ratio",
    kind: "ratio",
    scoping: PLATFORM,
    source: {
      table: "public.budget_reservations",
      query: "sum(used_units) per provider_key per month_key over settled and ambiguous reservations, divided by the owner-set allowance for that provider",
    },
    sourceColumns: ["provider_key", "state", "used_units", "month_key"],
    columns: ["provider_key", "period", "burn_ratio", "allowance_basis"],
    owningPacket: "T-313 (the ledger) + T-116 (the provider registry)",
  }),
  m({
    id: "paid_tier_share",
    label: "Share of answers composed on a paid provider",
    unit: "ratio",
    kind: "ratio",
    source: {
      table: "public.budget_reservations",
      query:
        "count(distinct run_id) filter (where task = 'compose' and state = 'settled' and provider_key in the owner-set paid list) / count(distinct run_id) filter (where task = 'compose' and state = 'settled')",
    },
    sourceColumns: ["organisation_id", "run_id", "task", "state", "provider_key"],
    columns: ["organisation_id", "paid_share_ratio", "run_count"],
    owningPacket:
      "T-313 (one reservation per attempt, with provider_key and task) + T-116 (the registry: capability_tier and cost_rank, no paid flag, so which keys count as paid is owner-set)",
  }),
  m({
    id: "stale_saved_answers",
    label: "Saved answers marked requiring revalidation after corpus change",
    unit: "count",
    kind: "count",
    source: { table: "public.saved_answers", query: "count(*) where revalidation_required = true" },
    sourceColumns: ["organisation_id", "revalidation_required"],
    columns: ["organisation_id", "stale_answer_count"],
    owningPacket: "saved-answer revalidation, deferred after M1 (plan §15.0)",
    owedBy:
      "deferred after M1 (plan §15.0 lists saved-answer revalidation jobs; T-213 and T-302 keep them out of scope): no saved-answer store is merged",
    owedFor: ["table:public.saved_answers"],
  }),
  m({
    id: "per_tenant_fairness",
    label: "Per-tenant concurrent-run and daily-ceiling use against the §12.3 caps",
    unit: "ratio",
    kind: "ratio",
    source: {
      table: "public.budget_accounts",
      query:
        "count of budget_reservations in state 'reserved' / concurrent_run_cap, and (day_reserved_units + day_settled_units) / daily_ceiling_units, per organisation",
    },
    sourceColumns: ["organisation_id", "concurrent_run_cap", "daily_ceiling_units", "day_reserved_units", "day_settled_units"],
    columns: ["organisation_id", "concurrent_ratio", "daily_ceiling_ratio"],
    owningPacket: "T-313 (budget authority, §12.3; per-user burst is enforced inside reserve_v1 and not read here)",
  }),
  m({
    id: "expert_usefulness",
    label: "Expert usefulness / correctness from eval outcomes",
    unit: "score",
    kind: "score",
    source: {
      table: "public.eval_results",
      query:
        "avg(score) and count(*) filter (where failure_class is not null) per eval_runs.expert_key over completed eval runs (join on run_id)",
    },
    sourceColumns: ["organisation_id", "run_id", "score", "failure_class"],
    columns: ["organisation_id", "expert_key", "mean_score", "failed_case_count", "case_count"],
    owningPacket: "T-312 (eval harness)",
  }),
  m({
    id: "switch_state_age",
    label: "Kill-switch state and how long each switch has held it",
    unit: "seconds",
    kind: "age",
    scoping: PLATFORM,
    source: {
      table: "toi_control.lifecycle_switches",
      query:
        "state and extract(epoch from now() - flipped_at) per scope_kind, scope_key (one current row per switch; history is toi_control.lifecycle_switch_flips)",
    },
    sourceColumns: ["scope_kind", "scope_key", "state", "flipped_at"],
    columns: ["scope_kind", "scope_key", "state", "state_age_seconds"],
    owningPacket:
      "T-304 (expert and provider switches, 20261120214000_lifecycle_switches.sql); the tenant switch is organisations.status, not this table",
  }),
];

/**
 * §17.1's five alert classes, §17.1 v1.3's three model-chain alarms, and two alerts the owner ruled: the
 * misconfigured call (#636) and the document the budget keeps waiting (#819). The `predicate` sees
 * the metric values and the thresholds; `thresholdKind` separates a definitional threshold
 * ("any audit write failure is reportable", which is §17.1's wording, not an invented number)
 * from an owner-set one. Owner-set numbers are **never** filled in here: §18.3 makes them the
 * owner's, so a rule with no number says `threshold_unset`. A `ruled` threshold is a number the owner has
 * given (`thresholdDefault`); a threshold passed in replaces it.
 */
export const ALERT_RULES = [
  {
    id: "authorization_anomalies",
    className: "authorization",
    metricIds: ["authz_anomaly_count"],
    thresholdKind: "owner_set",
    thresholdKey: "authz_anomaly_count_max",
    destination: "<owner-set: alert destination per §20.8>",
    definition: "anomaly count over the window exceeds the owner-set ceiling",
    predicate: ({ values, thresholds }) => values.authz_anomaly_count > thresholds.authz_anomaly_count_max,
    dryRun: {
      condition: "one organisation records 5 permission refusals in the window, ceiling 3",
      values: { authz_anomaly_count: 5 },
      thresholds: { authz_anomaly_count_max: 3 },
    },
  },
  {
    id: "audit_loss",
    className: "audit",
    metricIds: ["audit_write_failure_count"],
    thresholdKind: "definitional",
    definition: "any audit row that failed to be written is reportable (§17.1: audit loss)",
    predicate: ({ values }) => values.audit_write_failure_count > 0,
    dryRun: {
      condition: "one audit write fails",
      values: { audit_write_failure_count: 1 },
      thresholds: {},
    },
  },
  {
    id: "budget_failure",
    className: "budget",
    metricIds: ["budget_reservation_failure", "budget_refused_runs"],
    thresholdKind: "owner_set",
    thresholdKey: "budget_refusal_count_max",
    destination: "<owner-set>",
    definition: "runs in which budget refused a call, plus reservations the ledger could not settle, exceed the owner-set ceiling over the window",
    predicate: ({ values, thresholds }) =>
      values.budget_reservation_failure + values.budget_refused_runs > thresholds.budget_refusal_count_max,
    dryRun: {
      condition: "10 budget-refused runs and 2 ambiguous reservations against a ceiling of 5",
      values: { budget_reservation_failure: 2, budget_refused_runs: 10 },
      thresholds: { budget_refusal_count_max: 5 },
    },
  },
  {
    id: "stale_critical_collections",
    className: "freshness",
    metricIds: ["collection_freshness_age"],
    thresholdKind: "owner_set",
    thresholdKey: "critical_collection_max_age_seconds",
    destination: "<owner-set>",
    definition: "a collection marked critical is older than the owner-set age",
    predicate: ({ values, thresholds }) =>
      values.collection_freshness_age > thresholds.critical_collection_max_age_seconds,
    dryRun: {
      condition: "a critical collection 40 days stale against a 21-day ceiling",
      values: { collection_freshness_age: 40 * 86400 },
      thresholds: { critical_collection_max_age_seconds: 21 * 86400 },
    },
  },
  {
    id: "stopped_operational_reminders",
    className: "scheduler",
    metricIds: ["operational_reminder_lag", "outbox_oldest_lag"],
    thresholdKind: "owner_set",
    thresholdKey: "reminder_overdue_max_seconds",
    destination: "<owner-set>",
    definition: "a due reminder is older than the owner-set window, or the outbox has stopped draining",
    predicate: ({ values, thresholds }) =>
      values.operational_reminder_lag > thresholds.reminder_overdue_max_seconds ||
      values.outbox_oldest_lag > thresholds.reminder_overdue_max_seconds,
    dryRun: {
      condition: "the outbox's oldest unprocessed event is 3 hours old against a 30-minute window",
      values: { operational_reminder_lag: 10800, outbox_oldest_lag: 10800 },
      thresholds: { reminder_overdue_max_seconds: 1800 },
    },
  },
  {
    id: "paid_tier_share_drift",
    className: "model_chain",
    metricIds: ["paid_tier_share"],
    thresholdKind: "owner_set",
    thresholdKey: "paid_tier_share_max",
    destination: "<owner-set>",
    definition:
      "answers drifting to paid tiers beyond the owner-set share (§17.1's first named alarm; which provider keys count as paid is owner-set too)",
    predicate: ({ values, thresholds }) => values.paid_tier_share > thresholds.paid_tier_share_max,
    dryRun: {
      condition: "45% of answers on paid tiers against a 25% ceiling",
      values: { paid_tier_share: 0.45 },
      thresholds: { paid_tier_share_max: 0.25 },
    },
  },
  {
    id: "box_offline_too_long",
    className: "model_chain",
    metricIds: ["local_box_uptime", "extract_stage_age_local_box"],
    thresholdKind: "owner_set",
    thresholdKey: "box_offline_max_seconds",
    destination: "<owner-set>",
    definition:
      "the local box offline, or its OCR queue unattended, longer than the owner-set window (§17.1's second named alarm)",
    predicate: ({ values, thresholds }) =>
      values.local_box_uptime > thresholds.box_offline_max_seconds ||
      values.extract_stage_age_local_box > thresholds.box_offline_max_seconds,
    dryRun: {
      condition:
        "a tenant's box offline 6 hours and extract queue 6 hours deep against a 2-hour window (ADR-0005: one stuck job blocks that box)",
      values: { local_box_uptime: 21600, extract_stage_age_local_box: 21600 },
      thresholds: { box_offline_max_seconds: 7200 },
    },
  },
  {
    id: "verification_pass_rate_below_baseline",
    className: "model_chain",
    metricIds: ["verification_pass_rate", "eval_score_by_tier"],
    thresholdKind: "owner_set",
    thresholdKey: "verification_pass_floor",
    destination: "<owner-set>",
    definition: "a tier's verification pass rate falls below its eval baseline floor (§17.1's third named alarm)",
    predicate: ({ values, thresholds }) => values.verification_pass_rate < thresholds.verification_pass_floor,
    dryRun: {
      condition: "a tier verifying 0.62 against a 0.80 floor",
      values: { verification_pass_rate: 0.62, eval_score_by_tier: 0.84 },
      thresholds: { verification_pass_floor: 0.8 },
    },
  },
  {
    id: "misconfigured_model_call",
    className: "model_chain",
    metricIds: ["misconfigured_call_count"],
    thresholdKind: "definitional",
    definition:
      "a provider refused a model call as malformed, so the chain stopped and nobody was served; any is reportable (#636)",
    predicate: ({ values }) => values.misconfigured_call_count > 0,
    dryRun: {
      condition: "one attempt recorded as invalid_request",
      values: { misconfigured_call_count: 1 },
      thresholds: {},
    },
  },
  {
    id: "document_waiting_for_budget",
    className: "budget",
    metricIds: ["embedding_budget_wait"],
    thresholdKind: "ruled",
    thresholdKey: "embedding_budget_wait_max_seconds",
    thresholdDefault: 86400,
    definition:
      "the budget has kept a document from being indexed for more than 24 hours, so the daily budget has reset at least once (#819)",
    predicate: ({ values, thresholds }) => values.embedding_budget_wait > thresholds.embedding_budget_wait_max_seconds,
    dryRun: {
      condition: "one document refused by the budget for 25 hours",
      values: { embedding_budget_wait: 25 * 3600 },
      thresholds: {},
    },
  },
];

export const ruleIds = () => ALERT_RULES.map((r) => r.id);

const metricById = (id) => METRICS.find((x) => x.id === id);

/** `writer:<schema.table>.<column>` entries: the schema exists, nothing writes the value yet. */
const writerGaps = (metric) =>
  (metric.owedFor ?? []).filter((e) => e.startsWith("writer:")).map((e) => e.slice("writer:".length));

function missingSourceColumns(metric, columnsByTable) {
  const declared = metric.sourceColumns ?? [];
  if (declared.length === 0) return [];
  if (!columnsByTable || typeof columnsByTable !== "object") {
    // No schema listing: an owedBy metric (table or column gap) is not measurable.
    return metric.owedBy ? declared : [];
  }
  const have = columnsByTable[metric.source.table];
  if (!Array.isArray(have)) {
    return metric.owedBy ? declared : [];
  }
  return declared.filter((c) => !have.includes(c));
}

/**
 * One metric's answer, with the different kinds of "no answer" kept apart: the source could not
 * be reached (including an expired credential), the table does not exist yet, a declared column
 * is missing, nothing writes the column yet, or the query ran and nothing was read. None of them
 * is a zero.
 */
export function metricValue(metric, facts = {}) {
  const { tables, values = {}, error, columnsByTable, writtenColumns = [] } = facts;
  if (error) {
    return { metricId: metric.id, status: "not_available", value: null, reason: `source unreachable: ${error}` };
  }
  if (!Array.isArray(tables)) {
    return { metricId: metric.id, status: "not_available", value: null, reason: "no source listing was supplied" };
  }
  if (!tables.includes(metric.source.table)) {
    return {
      metricId: metric.id,
      status: "not_available",
      value: null,
      reason: `no table ${metric.source.table} merged yet`,
      owedBy: metric.owedBy ?? metric.owningPacket,
    };
  }
  const absentCols = missingSourceColumns(metric, columnsByTable);
  if (absentCols.length > 0) {
    return {
      metricId: metric.id,
      status: "not_available",
      value: null,
      reason: `source columns not measurable yet: ${absentCols.join(", ")}`,
      owedBy: metric.owedBy ?? metric.owningPacket,
    };
  }
  const unwritten = writerGaps(metric).filter((target) => !writtenColumns.includes(target));
  if (unwritten.length > 0) {
    // The column exists, so a query would return a number, and it would be 0 forever. That zero
    // is the failure this module exists to prevent.
    return {
      metricId: metric.id,
      status: "not_available",
      value: null,
      reason: `no writer yet: ${unwritten.join(", ")}`,
      owedBy: metric.owedBy ?? metric.owningPacket,
    };
  }
  const value = values[metric.id];
  if (value === null || value === undefined) {
    return {
      metricId: metric.id,
      status: "not_available",
      value: null,
      reason: `the query for ${metric.id} was not read this run`,
    };
  }
  return { metricId: metric.id, status: "ok", value };
}

function evaluateRule(rule, { facts, thresholds: given }) {
  const thresholds =
    rule.thresholdKind === "ruled"
      ? { ...given, [rule.thresholdKey]: given[rule.thresholdKey] ?? rule.thresholdDefault }
      : given;
  if (rule.thresholdKind === "owner_set" && (thresholds[rule.thresholdKey] === null || thresholds[rule.thresholdKey] === undefined)) {
    return {
      ruleId: rule.id,
      verdict: "threshold_unset",
      detail: `${rule.thresholdKey} has no owner-set value yet (§18.3); the rule was not evaluated and stays enabled for the next run`,
    };
  }
  const values = {};
  const missing = [];
  for (const id of rule.metricIds) {
    const metric = metricById(id);
    if (!metric) {
      return { ruleId: rule.id, verdict: "evaluation_error", detail: `unknown metric ${id}` };
    }
    const v = metricValue(metric, facts);
    if (v.status !== "ok") {
      missing.push(`${id}: ${v.reason}${v.owedBy ? ` (owed by ${v.owedBy})` : ""}`);
      continue;
    }
    values[id] = v.value;
  }
  // Any non-ok input → not_available (never ok / never fire on a partial reading).
  if (missing.length > 0) {
    return { ruleId: rule.id, verdict: "not_available", detail: missing.join("; ") };
  }
  try {
    const fired = rule.predicate({ values, thresholds });
    return {
      ruleId: rule.id,
      verdict: fired ? "fired" : "ok",
      detail: fired ? rule.definition : `below rule: ${rule.definition}`,
    };
  } catch (err) {
    // A failed evaluation is a finding about the evaluator. The rule is not disabled, and the
    // other rules are still evaluated by the caller's loop.
    return { ruleId: rule.id, verdict: "evaluation_error", detail: err.message };
  }
}

export function evaluateAlerts({ rules = ALERT_RULES, facts = {}, thresholds = {} } = {}) {
  return rules.map((rule) => evaluateRule(rule, { facts, thresholds }));
}

/**
 * The dry-run every rule must survive: a synthetic condition per rule that must fire it. This
 * is what a reviewer can ask for when the staging alert job does not exist yet — the rules can
 * be shown to be capable of firing without pretending an alert was delivered anywhere.
 */
export function runDryRuns({ rules = ALERT_RULES } = {}) {
  return rules.map((rule) => {
    const metrics = rule.metricIds.map((id) => metricById(id)).filter(Boolean);
    const facts = {
      tables: [...new Set(metrics.map((mt) => mt.source.table))],
      values: rule.dryRun.values,
      columnsByTable: columnsForRule(metrics),
      writtenColumns: metrics.flatMap(writerGaps),
    };
    const [verdict] = evaluateAlerts({
      rules: [rule],
      facts,
      thresholds: { ...rule.dryRun.thresholds },
    });
    return {
      ruleId: rule.id,
      condition: rule.dryRun.condition,
      verdict: verdict.verdict,
      detail: verdict.detail,
    };
  });
}

/**
 * A dry run supplies its synthetic values, so it pretends every source, declared column and writer
 * its own metrics need is present: the point is to exercise the predicate, not the migration state.
 */
function columnsForRule(metrics) {
  const columnsByTable = {};
  for (const mt of metrics) {
    const list = columnsByTable[mt.source.table] ?? [];
    for (const col of mt.sourceColumns ?? []) {
      if (!list.includes(col)) list.push(col);
    }
    columnsByTable[mt.source.table] = list;
  }
  return columnsByTable;
}
