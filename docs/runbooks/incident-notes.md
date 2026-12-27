# Incident notes (plan §17.1)

Short, because an incident is not the time to discover what a runbook means. Every line is either `AGENT` (a command that exists in this repository) or `OWNER` (an action plan §20.8 reserves to a human).

## The note §17.1 requires, stated first

**Cancelling new model calls does not erase data already sent.** A kill switch is meant to stop the next request; it never recalls the last one. On `main` the tenant and expert switches act in SQL, and the gateway reads the provider switch on every call ([#597](https://github.com/TerraOI/TerraOI/pull/597); see the table below). Chat builds its gateway per request (`gatewayFor`, `src/platform/chat/adapters.ts`), and makes no model call until `CONFIG_DB`, `BUDGET_DB` and `RUN_AUDIT_DB` are bound and at least one provider secret is set ([T-004](../tasks/T-004-infrastructure.md)); index embedding makes calls once its bindings are set ([production-release.md](production-release.md)). The staging drill is owed. So an incident that involves a provider you no longer trust has two halves: stop the flow, and record what had already left. §12.4's clearance matrix and §18.2 ("Client data reaches an uncleared provider") decide how seriously the second half is treated, and the answer to "what did we send, when, to whom" comes from the audit trail — [T-313](../tasks/T-313-budgets-run-audit.md) — not from memory. The durable store is on `main` (`20261223071000_run_audit_store.sql`, [#717](https://github.com/TerraOI/TerraOI/pull/717)), and chat writes to it as `toi_run_audit` once `RUN_AUDIT_DB` is bound ([#831](https://github.com/TerraOI/TerraOI/issues/831)); until then it holds no rows. If the question cannot be answered, say so in the register.

## First five minutes · `OWNER` decides, `AGENT` measures

1. Name the symptom in one line, with the time and the environment (`staging` or `production`). Write it in the register before anything else.
2. Is a tenant reading another tenant's data? If yes, that is the top-severity case: the isolation guard is pgTAP `010`/`020`/`025`, and the answer to "did a restore or a route change cause it" comes from [restore-rehearsal.md](restore-rehearsal.md)'s assertion list and the preflight output — `node scripts/check-release-preflight.mjs --env <env>` (and again with `--config workers/wrangler.jsonc` for the extraction Worker) is a two-second check that has a real chance of explaining a wrong-host deploy.
3. Is a provider call going somewhere it should not? Record the provider as `off` (kill switch, below): the gateway reads it before routing every call and skips that provider, so the flip lands on the next call, not on one already in flight. This works only if the deployed build contains [#597](https://github.com/TerraOI/TerraOI/pull/597). If calls continue after the flip, stop the flow another way: suspend the affected tenant (`suspend_tenant_v1`), switch off the affected expert, or roll back ([rollback.md](rollback.md)) to a version that does not make those calls. Then read the audit trail for what already went out.
4. Is the local box involved (offline, slow, or returning garbage)? §13's contract is that it degrades rather than blocks; the drill that proves detection within one check interval is [T-314](../tasks/T-314-external-adapters-health.md)'s owed staging evidence ([box-offline-drill.md](box-offline-drill.md)).
5. Decide rollback or forward-fix, using [rollback.md](rollback.md) step 3 — the schema-compatibility check, not the reflex.

## Kill switches are T-304's, not this runbook's

The switches themselves are [T-304](../tasks/T-304-kill-switch-provisioning.md) (`20261120214000_lifecycle_switches.sql`). On `main`, `set_lifecycle_switch_v1` stores only `expert` and `provider` rows; a tenant is stopped with `suspend_tenant_v1`, and there is no platform switch in M1 (#74 / #199 §4). A provider key must match `ProviderKey` (test 18) and be registered in #143's `public.model_providers` (foreign key, `20261203221000_provider_switch_fk.sql`; tests 34b-34d). An unregistered key is refused, not stored. This file only says how they are used, and what they do **not** do. Test numbers are pgTAP `100_lifecycle_switches`.

| Switch | Stops | Does not undo |
|---|---|---|
| platform | Not in M1: not a storable switch kind (test 16). The migration treats a platform-wide stop as a runbook rollback ([rollback.md](rollback.md)) | — |
| tenant | Not a switch row: `suspend_tenant_v1` / `resume_tenant_v1` (test 15). A suspended tenant resolves no tenant context (`tenant_not_live`), and `set_tenant_scope` grants its admin nothing (test 95) | published sources; rows already written (tests 94-101) |
| expert | Records one expert as `off` (`set_lifecycle_switch_v1`, `lifecycle_switch_state_v1`); the gateway's `load_expert_release_v1` then returns no release for it (test 27d). Chat reads it again just before delivery and withholds an answer that is not out yet ([#811](https://github.com/TerraOI/TerraOI/issues/811)) | anything already delivered |
| provider | Records one provider as `off` (`provider_switch_state_v1`, tests 23, 32). The gateway reads it on every call over `CONFIG_DB` and skips the provider as `switched_off`; if the switches cannot be read, the call is refused (`src/platform/gateway/call.ts`, `route.ts`, `provider-switch.ts`). Production chat does not call the gateway yet; index embedding does once its bindings are set. Chat also reads it just before delivery, and withholds an answer that the provider composed or verified (#811). Staging drill owed | the requests that provider already received |

Every flip, a suspend or resume included, is recorded with its actor and reason in `toi_control.lifecycle_switch_flips` (tests 24-25, 27e, 40); that flip history is T-304's, not the T-313 audit trail. The §15.2 gate item "kill switches verified" is a *drill*, owned by T-304 — rehearsing around it is this packet's job, performing it is not.

## The embedding provider is failing and new documents are not being indexed

Index jobs (T-113) tell these cases apart ([knowledge-and-jobs.md](../contracts/knowledge-and-jobs.md), [#552](https://github.com/TerraOI/TerraOI/issues/552)):

- **`last_error = 'embedding_route_unavailable'`:** the jobs wait and use no attempts. The `embed_unavailable` log event gives the reason. Fix that cause: the key, the account id, a rate limit, an unreadable switch, or an `embedding_indexes` row that does not match. `budget_unavailable` means the ledger cannot be reached over `BUDGET_DB`, and stops everyone ([budget-ledger-hyperdrive.md](budget-ledger-hyperdrive.md)).
- **`last_error = 'embedding_provider_error'`:** the provider failed after the try had booked spend: a `server_error`, a `connection` cut after the request was sent, or any outage part-way through a document. Each such try uses an attempt and the job waits longer: 15 minutes, 1 hour, 4 hours, 12 hours. The fifth ends it as `failed` with `retries_exhausted`, 17 hours 15 minutes after the first ([#703](https://github.com/TerraOI/TerraOI/issues/703) E2). **During a real provider outage every document tried ends this way, so switch the provider off (step 2) within those hours:** while it is off nothing is sent, nothing is booked and no attempt is used. A job that has ended does not start again by itself.
- **`last_error = 'embedding_failed'`:** each try uses an attempt, and after five the job is `failed` with `retries_exhausted`. One such document is that document's problem. **Many at once, with the reason `timeout`, `request_rejected` or `empty_reply`, is an outage the Worker cannot recognize.** The first documents can fail for good after as little as 20 minutes, so act on this one quickly.
- **`last_error = 'embedding_budget_refused'`:** not a provider failure. The budget refuses one organization, and its other index jobs and everyone else's go on. See [A document waits because of the budget](#a-document-waits-because-of-the-budget).
- **`last_error = 'class_raised'`:** not a provider failure. A reviewer raised the data class during embedding, and the job tries again by itself after five minutes ([#941](https://github.com/TerraOI/TerraOI/issues/941)).

1. `AGENT`: read the reasons in the extraction Worker's `embed_unavailable` log events. `ops_metrics.embedding_budget_wait` counts the jobs that wait for the budget. No view shows the other reasons for waiting jobs.
2. `OWNER`: switch the provider off, as a login `IN ROLE toi_control_plane`: `select toi_control.set_lifecycle_switch_v1('provider', null, 'workers_ai', 'off', '<reason>', '<who>');`. While it is off, no index job is leased, so no new attempt is used; a request already sent can still use one. **This switch also stops every other gateway call to Workers AI, chat included.**
3. `OWNER`, **if step 2 fails with `23503`:** nothing was switched off, because `workers_ai` has no row in `public.model_providers`. Stop indexing instead by removing the extraction Worker's secret: `wrangler secret delete TOI_WORKERS_AI_TOKEN --env production --config workers/wrangler.jsonc` (`--env staging` for staging). Without it no index job is leased (`index_embed_unwired` in the log).
4. `OWNER`: when the provider works again, make the call in step 2 with `'on'`, or put the secret back. Waiting jobs continue by themselves.
5. `OWNER` runs, `AGENT` records: list the documents that failed for good from `job_api.reconciler_findings`, where `stage = 'index'` and `last_error = 'retries_exhausted'`. It goes back seven days, and no request role may read it. **Nothing on `main` can put a failed job back in the queue**; replay is T-405's and deferred ([#99](https://github.com/TerraOI/TerraOI/issues/99)). Record them in the register as owed. Do not edit `ingestion_jobs` by hand.

## A document waits because of the budget

The alert `document_waiting_for_budget` fired, or `ops_metrics.embedding_budget_wait` shows a `waiting_count` above 0 ([#819](https://github.com/TerraOI/TerraOI/issues/819)). The view gives the organization, the number of documents and the age of the oldest, and no document name. The uploader sees "in progress". The job tries again every hour, uses no attempt and never fails by itself.

A document is reserved whole before anything is sent, so one that does not fit costs nothing. The causes:

- **The document needs more than the daily or the monthly limit.** It can never fit, so it waits until the limit is raised.
- **The monthly budget is used up.** It waits for the next month, or for a higher limit.
- **Too many runs at once.** The next tries normally get through.
- **The organization is suspended.** It waits until the organization is active again.
- **The organization has no budget account.** None of its documents is indexed until it has one.

1. `OWNER` runs, `AGENT` records: read the organization's status and its row in `public.budget_accounts`, and name the cause from the list.
2. `OWNER`: raise the limit, or create the account. **Do nothing to the job:** it continues by itself within the hour. Indexing and chat share the limit, so a large document can use budget that chat needs that day.

## An extract job ended as `content_hash_mismatch`

The stored file is not the file that was checked at upload, so it was not parsed ([ADR-0011](../decisions/0011-object-bytes-for-the-extraction-workers.md), [#613](https://github.com/TerraOI/TerraOI/issues/613)). `content_hash_mismatch` is the job's `last_error`. `bytes_hash_mismatch` is the log event of the same moment, with the job id only. **It may be tampering, so do not treat it as a bad document.**

1. `OWNER`, first: leave the stored object as it is. It is the evidence, so do not delete, replace or open it.
2. `OWNER` runs, `AGENT` records: list the affected jobs from `job_api.reconciler_findings`, where `finding = 'recent_failure'` and `detail ->> 'last_error' = 'content_hash_mismatch'`. It goes back seven days, and no request role may read it.
3. `OWNER`: compare when the stored object last changed with when its version was created, and find out who or what could write to it. More than one job, or a write nobody can explain, goes to Escalation below.
4. Nothing retries the job. The person who added the document has to add the genuine file again. Until [#643](https://github.com/TerraOI/TerraOI/issues/643) is on `main`, the same file lands on the same dead version.

## What to record, in one table in the week's register

| Field | Why |
|---|---|
| Symptom, environment, first-observed time | the sequence is the evidence |
| What the preflight said, verbatim line | it distinguishes a config leak from a code bug, in seconds |
| Artifact pair before and after (tag + `wrangler` version id + index generation) | §17.2: a rollback without the pair is a story |
| Migrations applied during the window (`scripts/check-migrations.mjs` output) | decides whether a rollback is even legal |
| Which switch was flipped, when, by whom, with what reason | and that it did not recall earlier calls |
| Data that left the platform, if any: provider, time range, clearance class | §12.4 and §18.2 make this the part with consequences |
| Every step that could not be performed, and the human step that would have allowed it | §6a: owed, never waived |

## Escalation, staffing and thresholds — all `<owner-set>`

Who is paged, in which hours, who may flip a switch, and what number of stale jobs or failed verifications counts as an incident: none of those is a builder's decision, and §17.1 leaves them owner-set. Until they are named, this section stays a placeholder on purpose — a runbook that invents an escalation path is worse than one that admits there is none.

## Post-incident, while it is still true

- File a `question` or `needs-supervisor` issue for anything the runbook could not answer, then propose a [BACKLOG.md](../BACKLOG.md) row that points at it (every row links its issue) — the issue and the row are what make it survive to the next session.
- If the incident was caused by a check that exists but does not gate anything, that is the §100 / [#180](https://github.com/TerraOI/TerraOI/issues/180) class of defect: a step that cannot fail is not evidence. Report it as such.
- Add the missing assertion to the runbook **in the same PR** as the fix, so the next person inherits the lesson rather than the scar.
