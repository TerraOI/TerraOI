# Observability: what is measured, what alerts, what nobody has set yet (plan §17.1)

**Status: the metric set, the alert vocabulary and the rule evaluator exist and run (Observed, below), and `20261217224000_ops_metrics.sql`, `20261223121000_ops_metrics_run_audit.sql`, `20261224170000_misconfigured_call_count.sql`, `20261224180000_dispatched_events.sql`, `20261225160000_form_ingestion.sql` and `20261226170000_budget_refused_jobs.sql` hold the SQL read path** (pgTAP slot `111`; see [The SQL objects](#the-sql-objects)). No dashboard and no alert destination exists yet, and none is invented here. Nothing in this file has been configured in any provider console, because that is an `OWNER` action (§20.8).

**The read path is server-only** (supervisor ruling S6, [#190 rulings](https://github.com/TerraOI/TerraOI/pull/190#issuecomment-6986310396)). Fleet metrics span tenants, and plan §3.2 gives a platform admin no automatic customer access, so there is no `ops.read` permission area and no grant to `anon` or `authenticated`. The views are aggregate and content-free, and the dashboard product reads them through its own NOLOGIN role (one role per server path, [#134](https://github.com/TerraOI/TerraOI/issues/134)), recorded on [T-004](../tasks/T-004-infrastructure.md) like the others. Tenant-facing spend views stay T-313's. `READ_PATH` in `scripts/ops-metrics.mjs` states the same, and its test fails if a grant or an `ops.read` area appears.

### The SQL objects

Schema `ops_metrics`, read only as the NOLOGIN role `toi_ops_metrics`. Each object is named after its metric id and returns that metric's `columns`. Values only the owner sets are required arguments; a missing one is refused with `22023`.

| Kind | Objects |
|---|---|
| Views | `ingestion_queue_depth`, `ingestion_queue_oldest_age`, `ingestion_lease_expired_count`, `ingestion_failed_not_replayed`, `ingestion_failed_other`, `extract_stage_age_local_box`, `extract_stage_age_cloud_worker`, `index_generation_publish_lag`, `published_generation_pinned`, `quarantined_sources_count`, `review_backlog_age`, `outbox_unprocessed_depth`, `outbox_oldest_lag`, `cost_per_answered_question`, `local_box_uptime`, `switch_state_age`, `eval_score_by_tier`, `expert_usefulness`, `embedding_budget_wait` |
| Functions, no argument | `ingestion_attempt_pressure()`, `reconciler_findings()` |
| Functions, owner-set window | `interactive_latency_p95(interval)`, `budget_reservation_failure(interval)`, `provider_availability(interval)`, and over the run audit `fallback_rate(interval)`, `budget_refused_runs(interval)`, `authz_anomaly_count(interval)`, `misconfigured_call_count(interval)` |
| Functions, other owner-set value | `free_allowance_burn(provider_key, allowance_units)`, `paid_tier_share(paid_provider_keys)` |

No row means the source holds nothing for that tenant. A count of `0` means it was read and none matched. A null age means nothing is waiting, or the age is unknown; it is never reported as `0`. A metric with no object here stays `not_available`.

`fallback_rate` returns one row per attempt outcome recorded in the window, `answered` included, each as a share of the tenant's attempts. The fallback rate is the sum over every outcome but `answered`, so a tenant whose only row is `answered` at `1` reads a real `0`. It has no provider and no task-class column.

`misconfigured_call_count` counts the attempts a provider refused as malformed (outcome `invalid_request`). The gateway stops the chain there, so nobody was served. When it is above 0, find the runs in `run_audit_attempts` and compare the provider's documented account errors with the adapter: a changed message for a spend limit also ends here ([#636](https://github.com/TerraOI/TerraOI/issues/636)). It does not count a call the gateway refused before it asked a provider, because that leaves no attempt. For an answer, the `chat run` line then says `misconfigured_call` with no provider attempts.

`embedding_budget_wait` counts the documents that wait to be indexed because the budget refuses them, with the seconds since the oldest was first refused ([#819](https://github.com/TerraOI/TerraOI/issues/819)). What to do is in [incident-notes.md](incident-notes.md#a-document-waits-because-of-the-budget).

`outbox_unprocessed_depth` and `outbox_oldest_lag` count only the event types in `job_api.dispatched_events`, the list the dispatcher itself reads. What happens to the other events ([#898](https://github.com/TerraOI/TerraOI/issues/898), [#535](https://github.com/TerraOI/TerraOI/issues/535)):

| Event | In the metrics | What the dispatcher does |
|---|---|---|
| `knowledge.source_version.received` of a submitted form | Yes | Queues its `index` job. With no active `corpus` index the event waits |
| `knowledge.source_version.received` of an upload | No | Marks it processed. Its job was queued at capture |
| `knowledge.source_version.received` of an approved note | No | Leaves it open on purpose: approved notes are not processed yet. The note is listed as `missing_job` in `reconciler_findings` |
| `knowledge.source_version.published` | No | Nothing. It is a record |

Do not mark an open event processed to lower a number. When either metric keeps growing, the dispatcher is behind or stopped, or a tenant with waiting forms has no active `corpus` index: check `embedding_indexes` for that tenant. The next dispatch after an index is active takes its forms.

### The rule evaluator

Observed on the evaluator's branch (`t-405-ops-metrics-takeover`, after merging `main` of 2026-12-05):

```
$ node scripts/check-ops-alerts.mjs --dry-run      → exit 0, 9 lines, each rule fired on its synthetic condition
$ node scripts/check-ops-alerts.mjs --rules        → exit 0, the ten rules with the threshold key each still needs
$ node scripts/check-ops-alerts.mjs                → exit 2 (usage), nothing evaluated
```

**What a green dry run does not mean:** it proves each rule is *capable* of firing. It is not an alert that was delivered, not a threshold that was chosen, and not a metric that was read from a database. §17.3 labels keep those apart for a reason.

## What is measurable on `main` today

Every metric declares the relation and columns it reads (`sourceColumns`), and a metric that cannot be measured says what is owed in `owedFor`: a `table:` no migration creates, a `column:` on a merged table, or a `writer:` for a merged column nothing writes yet. The unit test parses the merged migrations (`create table`, `alter table … add column`, and view select lists) and fails if a metric reads a column that is not there without saying so, or if an `owedFor` entry names something `main` already has. That is how [#192](https://github.com/TerraOI/TerraOI/pull/192) Round 3's B7 finding (nine tables called missing after they merged) is kept from recurring.

| Source on `main` | Metrics that read it |
|---|---|
| `public.agent_runs` (T-104) | `interactive_latency_p95` |
| `public.ingestion_jobs` (T-111, T-211) | queue depth and oldest age, expired leases, dead letters, other failures, attempt pressure (against `job_api.max_attempts()`), local-box and Worker extract age |
| `job_api.reconciler_findings` (T-211) | `reconciler_findings` (stuck_job, recent_failure, missing_job) |
| `public.embedding_indexes` (T-113) | `index_generation_publish_lag`, `published_generation_pinned` |
| `public.source_versions` (T-111, T-213) | `quarantined_sources_count`, `review_backlog_age` (state `awaiting_review`) |
| `public.outbox_events` (T-111, T-211) | `outbox_unprocessed_depth`, `outbox_oldest_lag` (event types in `job_api.dispatched_events` only) |
| `public.run_audit_attempts`, `public.run_audit_commits` (T-313 F22) | the SQL objects exist for `fallback_rate` (by `outcome`), `misconfigured_call_count` (`outcome = 'invalid_request'`), `budget_refused_runs` (`refusal_marker = 'budget_exhausted'`: budget refused a call of this run, which may still have delivered a `partial` answer, [#922](https://github.com/TerraOI/TerraOI/issues/922); a run withheld by the final access check is `permission_denied` instead) and `authz_anomaly_count` (`refusal_marker = 'permission_denied'`); none reads a value yet, see the next table |
| `public.budget_reservations`, `public.budget_accounts` (T-313 F19) | `budget_reservation_failure` (state `ambiguous`), `cost_per_answered_question` (units, not currency), `free_allowance_burn`, `paid_tier_share`, `per_tenant_fairness` |
| `public.provider_health` (T-116, T-314 writer) | `provider_availability`, `local_box_uptime`. The extraction Worker's cron writes one row a minute for each configured provider ([#1036](https://github.com/TerraOI/TerraOI/issues/1036)). A provider with no key has no row, so it is in neither metric |
| `public.eval_results` + `eval_runs` (T-312) | `eval_score_by_tier` (per `chain_config.compose`), `expert_usefulness` (per `expert_key`) |
| `toi_control.lifecycle_switches` (T-304) | `switch_state_age` |

Still owed, each reported as `not_available` with its reason and **never `0`**:

| Metric | What is missing | Owed by |
|---|---|---|
| `fallback_rate`, `misconfigured_call_count`, `budget_refused_runs`, `authz_anomaly_count` | a running writer: the chat path writes the run audit as `toi_run_audit` ([#831](https://github.com/TerraOI/TerraOI/issues/831)), but no environment has the `RUN_AUDIT_DB` login and binding yet, so both tables are empty and each function returns no row | `OWNER`, on [T-004](../tasks/T-004-infrastructure.md) |
| `fallback_rate` by task class | a task column on `run_audit_attempts` | needs-contract, T-313 |
| `provider_latency_p95` | a task column and a call duration on `run_audit_attempts` (`recorded_at` is one instant; `provider_health.latency_ms` is probe latency) | needs-contract, T-313 |
| `verification_pass_rate` | the verifier's decision on `run_audit_commits` (it holds `answer_status` and the verifier's route, not the outcome) | needs-contract, T-313 |
| `audit_write_failure_count` | a record of an audit write that failed; the store keeps none | T-313 F22; which packet records it is undecided |
| `collection_freshness_age` | `knowledge_collections.criticality` | needs-contract; which packet adds it is an owner decision |
| `operational_reminder_lag` | a reminder schedule | TOI-07, after M1 (plan §15.1) |
| `stale_saved_answers` | a saved-answer store | deferred after M1 (plan §15.0) |

A multi-metric rule with any missing input is `not_available` listing those inputs, never `ok`.

## The four latency classes stay four numbers

§17.1 asks the dashboards to distinguish them; §14 measures them separately. One "latency" panel is how an ingestion backlog gets read as a slow answer, which is the misreading that sends the wrong person looking at the wrong half of the system.

| Class | Metric (`scripts/ops-metrics.mjs`) | The one query |
|---|---|---|
| interactive | `interactive_latency_p95`; `provider_latency_p95` (owed: no call duration on an attempt) | p95 of `completed_at - started_at` over finished runs, per expert, leaving out runs closed by the stale-run sweep (`unavailable` with a null `answer_status`); p95 of provider call duration |
| ingestion queue | `ingestion_queue_depth`, `ingestion_queue_oldest_age`, `ingestion_lease_expired_count`, `ingestion_failed_not_replayed`, `ingestion_failed_other`, `ingestion_attempt_pressure`, `reconciler_findings`, `embedding_budget_wait` | over `public.ingestion_jobs` by `stage` and `executor`; dead letter = `status='failed' AND last_error='retries_exhausted'` ([#99](https://github.com/TerraOI/TerraOI/issues/99) / ADR-0005 §10b); the reconciler's three findings from T-211's view |
| extraction / index | `extract_stage_age_local_box`, `extract_stage_age_cloud_worker`, `index_generation_publish_lag`, `published_generation_pinned` | oldest **in-flight** `extract` (`status in ('queued','leased','running')`, wait on `updated_at`); building→active lag; `status='active'` pin |
| manual review | `review_backlog_age` | oldest `source_versions` row in `awaiting_review`, per collection |

## The ten rules

Five §17.1 classes, the three named model-chain alarms, and two that the owner ruled: `misconfigured_model_call` ([#636](https://github.com/TerraOI/TerraOI/issues/636)) and `document_waiting_for_budget` ([#819](https://github.com/TerraOI/TerraOI/issues/819)). `thresholdKind: definitional` means §17.1 itself sets the number ("any audit write failure"); `owner_set` means nobody may fill it in from a builder's side (§18.3):

| Rule | Class | Threshold | Proof it can fire (the dry run) | Live on `main` today |
|---|---|---|---|---|
| `authorization_anomalies` | authorization | `authz_anomaly_count_max` ⟨owner-set⟩ | 5 permission refusals vs ceiling 3 | `not_available` until the run audit has a writer |
| `audit_loss` | audit | definitional: any failed audit write | one failed write | `not_available` (no record of a failed write) |
| `budget_failure` | budget | `budget_refusal_count_max` ⟨owner-set⟩ | 10 budget-refused runs + 2 ambiguous reservations vs 5 | `not_available` until budget-refused runs have a writer |
| `stale_critical_collections` | freshness | `critical_collection_max_age_seconds` ⟨owner-set⟩ | a critical collection 40 days stale vs 21 days | `not_available` (criticality) |
| `stopped_operational_reminders` | scheduler | `reminder_overdue_max_seconds` ⟨owner-set⟩ | reminder lag and outbox lag both supplied | `not_available` (reminders are TOI-07) |
| `paid_tier_share_drift` | model chain | `paid_tier_share_max` ⟨owner-set⟩, plus the owner's list of paid provider keys | 45% paid vs 25% | measurable once the paid list is set |
| `box_offline_too_long` | model chain | `box_offline_max_seconds` ⟨owner-set⟩ | box offline and extract queue both over the window (ADR-0005: one stuck job blocks that box) | measurable |
| `verification_pass_rate_below_baseline` | model chain | `verification_pass_floor` ⟨owner-set⟩ | pass rate and eval baseline both present | `not_available` (the run audit has no verifier outcome; the eval baseline is measurable) |
| `misconfigured_model_call` | model chain | definitional: any such call | one attempt recorded as `invalid_request` | `not_available` until the run audit has a writer |
| `document_waiting_for_budget` | budget | `ruled`: `embedding_budget_wait_max_seconds` is 86,400 (24 hours). The owner can pass another value | one document refused for 25 hours | measurable |

A rule with no threshold reports `threshold_unset` and **stays enabled for the next run**; it does not count as passing. A rule whose evaluation throws reports `evaluation_error`, the other rules are still evaluated, and the CLI exits 1 so nobody reads it as a clean run. `--thresholds` is refused with `--dry-run` or `--rules` (it would be ignored) and when given twice.

## Panel list, and the `OWNER` lines

| # | Panel | Source | Who |
|---|---|---|---|
| 1 | Queue age by stage and executor | `ingestion_queue_oldest_age`, `ingestion_queue_depth` | `AGENT` defines; `OWNER` picks the product |
| 2 | Stuck, dead-letter and other failures | `reconciler_findings` (T-211's `job_api.reconciler_findings`), `ingestion_failed_not_replayed` (dead letter per #99 / ADR-0005 §10b), `ingestion_failed_other`, `ingestion_lease_expired_count`, `ingestion_attempt_pressure` | `AGENT` defines; **replay** under a new parser generation is T-405's own (#99 / ADR-0005 §10b), deferred past M1 |
| 3 | Box health | `local_box_uptime` (`provider_health`, T-314) + `extract_stage_age_local_box` (in-flight only) | `AGENT` defines; the extraction Worker's cron runs the probe ([#1036](https://github.com/TerraOI/TerraOI/issues/1036)) once the `OWNER` has set its secrets ([T-004](../tasks/T-004-infrastructure.md)) |
| 4 | Corpus freshness and pinned generation | `collection_freshness_age` (owed: criticality), `quarantined_sources_count`, `published_generation_pinned` (`status='active'`), `index_generation_publish_lag` (`status='building'`) | `AGENT` defines |
| 5 | Model chain per provider × task class | measurable: availability, eval score by tier, cost per answered question, free-allowance burn, paid-tier share, fairness, expert usefulness; owed (run-audit writer): fallback rate; owed (needs-contract on the run audit): latency, verification pass rate, fallback rate by task class; owed (post-M1): stale saved answers | `AGENT` defines |
| 6 | Review backlog | `review_backlog_age` | `AGENT` defines |
| 7 | Kill switches | `switch_state_age` (expert and provider switches; the tenant switch is `organisations.status`) | `AGENT` defines |

`OWNER` in the provider console, whichever product is chosen (Workers Observability + alert rules, an external APM, or a page over the server-only read path; an owner choice with a cost, and the metric definitions are written to survive any of the three):

1. Create the dashboard and attach panels 1–7. `OWNER`
2. Enter the seven ⟨owner-set⟩ thresholds above and the list of provider keys that count as paid, and **write the same numbers into the week's register** so a rule's behaviour is knowable without console access. `OWNER`
3. Choose and test the alert destination (page, e-mail, or a channel) and record who is on call. `OWNER`. The destination does not exist in this repository, and a scheduled job that reads a production database needs a credential story that is still open: T-004's environment-support checkbox (where such a secret can live safely) is unticked, and the login in step 4 does not exist yet.
4. Create the login user `IN ROLE toi_ops_metrics` for the dashboard product's server path ([T-004](../tasks/T-004-infrastructure.md), S6). The NOLOGIN role itself comes from the migration. `OWNER`
5. Add the box-uptime probe and the OCR-queue-age probe per tenant box. `OWNER` ([box-offline-drill.md](box-offline-drill.md) proves detection within one check interval).
6. Set retention for metric and log data. `OWNER` (§17.2 keeps the rollback artifact pair; retention decides how far back either can be read).
7. No `.github/workflows/` alert job is written here, and none should be written by a builder: a workflow whose job is to page a human about production is a protected-path, owner-side change ([#180](https://github.com/TerraOI/TerraOI/issues/180) records the same scope limit).

## Log and metric hygiene, as a check

The machine half is `FORBIDDEN_OUTPUT_FIELDS` in `scripts/ops-metrics.mjs`: a metric's declared output columns are refused if they carry a prompt body, a personal prompt, document text, chunk text, a query string, a signed URL, an object key, a provider display name (grouping is by the registry's `provider_key`), eval case text, or a contact field. The test asserts the list is non-vacuous. Every metric is scoped: `organisation` rows carry `organisation_id` and never mix two tenants; `platform` rows (provider health, free-allowance burn, switches) carry no tenant column at all. Both are read server-only.

**The chat run line** (T-117 PR-6b, `src/platform/chat/run-log.ts`): each run writes one `chat run` line with its run id, outcome, failure reason, provider attempts by `provider_key`, and counts of rejected claims. It holds no question, answer, person or tenant. The run id leads to the run row and the run audit. Lines and runs do not match one to one:

- A request refused before a run starts writes no line.
- A store failure before the stream opens writes a `store_failure` line. Its `runId` is `null` when the conversation or the question could not be stored. When the run itself could not be stored (`stage: "run"`), its `runId` may lead to no row.
- A repeated submit of the same question writes another line with the same `runId`. To count runs, count distinct `runId` values.

When a failed search or a missing gateway stops a run before any model call, the line has no provider attempts and its `reason` is one of two words:

- `search_failed`: the document search failed. It is also the word when the gateway is missing too.
- `gateway_unavailable`: the search worked, but no model gateway was available.

A search that worked and found nothing is normally a refusal, and its line has no `reason`.

The human half, restated from AGENTS §4.6/§4.7 and §17.1: no raw document in a log line, no credential in a message or a panel title, no alert body that quotes a user's prompt, and the content-rich audit views stay separate from ordinary operational counts. An operations metric must never become a way to read someone's corpus.

## What Cloudflare stores for the app Worker

Owner ruling, [#909](https://github.com/TerraOI/TerraOI/issues/909) (2026-12-24). It covers the app Worker only. The extraction Worker has its own ruling, [#648](https://github.com/TerraOI/TerraOI/issues/648).

`wrangler.jsonc` sets this in both `env.staging` and `env.production`, and `scripts/wrangler-configs.test.mjs` fails if either block lacks it or differs:

```jsonc
"observability": { "logs": { "enabled": true, "invocation_logs": false }, "redact_query_string": true }
```

- **Stored:** the lines the app and its framework write with `console`. Cloudflare keeps them for up to 7 days ([Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)).
- **Not stored:** Cloudflare's own line for each request. It holds the request address with its query string, and the request headers. Its redaction is a heuristic: client IP addresses and some query values can remain.
- **Removed:** the query string of any request address in the stored logs (`redact_query_string`). The sign-in callback carries `code` and `state` there. So when you trace a fault, a stored address shows no query string.
- A named environment inherits `observability` from the top level, and its own value replaces the inherited one whole. The top level (`terraoi-web-dev`) does not set it, so a new Worker deployed from it gets Cloudflare's default, which stores both.

**What the app's lines hold** (checked for #909 against `main` at `0a2ac1fc`): a fixed message, plus a step, a reason code, an error's class name or code, a form template id, the workspace host, or a provider and model name with unit counts. A new line keeps to the ruling: no personal data, codes, addresses or document text. So never log an error object or its text, because a database or provider error can quote any of them.

**Framework lines can repeat text a caller sent.** Measured for [#928](https://github.com/TerraOI/TerraOI/pull/928) with `next start`, not on Cloudflare. Treat that text as untrusted input. `redact_query_string` covers request addresses, not the text of a line.

| Line | What it repeats |
|---|---|
| `Failed to find Server Action "<id>"` | the caller's `next-action` header |
| `x-forwarded-host … does not match origin …` | the workspace host and the caller's `Origin` header |
| `internal image response failed for <path>` | the path given to `/_next/image` |

**Open, for the owner** (the setting applies from the next deploy):

- [ ] In the Cloudflare dashboard, check whether Workers Logs is on now for the app Worker, in each environment.
- [ ] After [#396](https://github.com/TerraOI/TerraOI/issues/396), check once on staging that no request line and no query string is stored. Open one stored app line too, and look at its `$workers.event` field: Cloudflare's documentation does not say whether the app's own lines carry the request address there. If one does, it must have no query string.

## What Cloudflare stores for the extraction Worker

Owner ruling, [#648](https://github.com/TerraOI/TerraOI/issues/648) (2026-12-24). `workers/wrangler.jsonc` sets this in both `env.staging` and `env.production`, and `scripts/wrangler-configs.test.mjs` fails if either block lacks it or differs:

```jsonc
"observability": { "logs": { "enabled": true, "head_sampling_rate": 1, "invocation_logs": true }, "redact_query_string": true }
```

- **Stored:** every line the Worker writes, with no sampling, for up to 7 days. Cloudflare's own line per run is stored too. It shows that the cron is alive when the Worker writes nothing.
- **An idle tick writes no line.** `outbox_dispatch` appears only when one of its counts is above zero, and an empty queue writes nothing.
- **Every skip and failure is written, every minute, until it is fixed.** `index_embed_unwired` means that a setting for indexing is missing.
- **Every line of the cron has a `stage`:** `outbox`, `extract`, `index` or `publish`. The same event can come from any of them (`job_db_unbound`, `lease_lost`, `aborted`), so filter on it first. An `object_url_unavailable` line comes from `mintObjectUrl`, not from the cron, and has no stage.
- **What a line may hold:** closed words, counts, a data class, and job and source version ids. Never document text, a file name, an address, an object key, a credential or raw error text.

This stores the lines only. The dashboard and alert product is still the open `OWNER` choice in the panel list above.

**Open, for the owner** (the setting applies from the next deploy):

- [ ] Check once on staging that the lines are stored, and that Cloudflare's own lines hold no object key and no signed URL. Include the lines for `mintObjectUrl` calls.

## What has to happen before this is more than definitions

| Step | Blocked on | Who |
|---|---|---|
| Create the `toi_ops_metrics` login and give the dashboard product its binding | the dashboard-product choice (T-004) | `OWNER` |
| Alert dry-runs **on staging**, one verdict per rule in the register | a staging deploy of this evaluator and the read role (T-004, §20.8) | `OWNER` provisions, then `AGENT` runs |
| The seven thresholds and the paid-provider list | §18.3 | `OWNER` |
| The destination and the on-call line | T-004's plan-level checkbox | `OWNER` |
| Dead-letter **replay** under a new parser generation | T-405's own, deferred past M1 ([#99](https://github.com/TerraOI/TerraOI/issues/99) / ADR-0005 §10b); observed now through `reconciler_findings` and `ingestion_failed_not_replayed` | lane (a later T-405 PR) |
| `criticality`, so stale-critical alerts can evaluate | an owner decision on which packet adds it | `OWNER`, then that lane |
| The `RUN_AUDIT_DB` login and binding, so `fallback_rate`, `misconfigured_call_count`, `budget_refused_runs` and `authz_anomaly_count` read values | [T-004](../tasks/T-004-infrastructure.md) | `OWNER` |
| A task, a call duration and a verifier outcome on the run audit, so `provider_latency_p95` and `verification_pass_rate` can read | a needs-contract request against T-313 | lane 2 |
