# T-313 Budgets and rate limits (F19) and the run audit (F22)

Lane: 2 · Week: 3 · Protected: yes (`supabase/migrations/`, `src/platform/gateway/` reservation seam) · Depends on: T-115 (a–d merged as #31/#53/#56/#58; b carries the F19 metering), T-104 (merged as #178; its migration `20261120216000_chat_persistence.sql` creates `agent_runs`), T-215 (in progress, wyuinline), T-111 (merged) · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; the [#922](https://github.com/TerraOI/TerraOI/issues/922) marker for a partial run merged as [#956](https://github.com/TerraOI/TerraOI/pull/956); #317, #357 and #364 merged; staging evidence owed (T-004 §20.8); work before the wyu610 period also by wyuinline) — **PR-1–8** #255–#263; **PR-9** [#264](https://github.com/TerraOI/TerraOI/pull/264) `createMeterPortFromBudgetDb`; **PR-10** [#278](https://github.com/TerraOI/TerraOI/pull/278) `BUDGET_DB` → `MeterPort` seam; the durable F22 `RunAuditStore` is built in [#717](https://github.com/TerraOI/TerraOI/pull/717) but not usable in production: its database role and Hyperdrive binding are not ruled ([#134](https://github.com/TerraOI/TerraOI/issues/134)), so no role is granted; OWNER Hyperdrive still owed
Decided (rulings below): [#45](https://github.com/TerraOI/TerraOI/issues/45), [#68](https://github.com/TerraOI/TerraOI/issues/68) (the stage idempotency key the contract names does not exist), [#46](https://github.com/TerraOI/TerraOI/issues/46) (no `verify` adapter, so verify spend is unreachable today)
Plan refs: §12.3 (budget authority and M1 scope), §17.1 (audit, chain observability), §16 (Budget/provider row), §14 ("no admitted budget reservations exceeding the ceiling"), §9.4, §15.0, §18.3; F19, F22 (callers F20 = F31 + F38)

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **F40 is in the plan** ([#70](https://github.com/TerraOI/TerraOI/issues/70)): §11 now has the F40 row; the note below about the missing label no longer applies.
- **Revisions** ([#98](https://github.com/TerraOI/TerraOI/issues/98)): stamp the run with the `policy_revision` it started under and the one it was delivered under.

## Supervisor rulings to apply (2026-12-22)
[#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7963903218) (T-117 D-9). These supersede anything below that disagrees.
- **This packet owns the durable SQL `RunAuditStore`**, and it can start now. T-117 PR-5b and PR-7 wait for it. It is a new migration; writes go through a server role, never the employee's token.
- **Idempotent on `attemptId`**, like the in-memory store. Failed and ambiguous attempts are recorded before the commit.
- **Commit once per run.** Chat commits after verification and before `chat_complete_run_v1`, through a commit-only helper in `src/platform/audit/` that this packet provides.
- **Outcome record.** An append-only `delivered` or `withheld` record follows the completion attempt. Without it the audit could say `answered` when the employee saw `unavailable`.
- **Zero-attempt runs** are committed with a refusal marker, so `commitRunResult` no longer refuses an empty attempt list that carries one.
- **F40:** `composeSkipped` and `verifierRoute` are stored with the run audit.

[#605 ruling](https://github.com/TerraOI/TerraOI/issues/605#issuecomment-7964387238), parts (a) 4 and (b) 1. Ready to build, as **one new migration that replaces `reserve_v1`** with pgTAP in `095`, separate from the `RunAuditStore` migration. It merges before [T-117](./T-117-chat-composition.md) PR-6a.
- **A closed attempt is never reused.** `reserve_v1` refuses a known `attempt_id` whose row is no longer `reserved`. A replay of a row still `reserved` returns its id, as today, including for a suspended tenant.
- **Stale rows are settled inside `reserve_v1`; there is no scheduled sweep.** After the period rollover and before the ceiling, cap and burst checks, it settles that tenant's `reserved` rows older than **10 minutes** as `ambiguous`, at full `max_units`.
  - Only the counters of the period the row was booked in change, as in `reconcile_v1`.
  - Rows are taken with `for update skip locked`: `reconcile_v1` locks the reservation before the account, and `reserve_v1` holds the account first.
  - A late reconcile of a settled row stays a no-op. A release with a stage deadline above today's 30 s must revisit the 10 minutes.
- **Tests first:** stale rows stop counting toward the run cap and the burst limit; a row under 10 minutes still counts; another tenant's rows are untouched; a stale row from a past day changes no current-day counter; a replayed settled attempt is refused.
- **Embedding spend** ([#703](https://github.com/TerraOI/TerraOI/issues/703#issuecomment-7969514346), decided by the owner). Every index-time embedding request is reserved under task `ingest`, with the ingestion job as the run, and closed after it. The extraction Worker gets its own `BUDGET_DB` binding. A company over its budget waits without using an attempt; an unreachable ledger stops all sending. The gateway half is in `src/platform/gateway/embed.ts` (T-115); [#694](https://github.com/TerraOI/TerraOI/pull/694) wires the Worker.

## Goal
Spend becomes enforced and auditable instead of estimated. Before **every** billable phase — compose, each
verify, condense, route, ingestion — the gateway takes an atomic reservation for the conservative maximum
against the tenant account; a per-user burst limit and a per-tenant concurrent-run cap protect the
endpoint; free tiers are metered in units so allowance exhaustion is predicted, not discovered by a 429.
Every run's audit row is persisted **before** the answer is delivered.

## Owns (may edit)
- `src/platform/budgets/` (accounts, reservations, reconciliation, admission) and `src/platform/audit/`
  (append-only run/attempt ledger writers and the read guard), with `*.test.ts` beside each
- `src/platform/gateway/` **only** at the reservation seam T-115a opened; anything deeper goes through
  [COORDINATION.md §2](../../docs/COORDINATION.md)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_budgets_audit.sql` (budget accounts, reservations,
  usage entries, run/attempt audit tables) and
  `supabase/tests/database/095_budgets_and_run_audit.test.sql` — timestamp agreed in the daily sync

## Must not edit
`src/contracts/`, merged migrations, `src/platform/chat/` (delivery decides what the employee sees and the
audit-before-deliver order is asserted there), `src/app/` and `src/components/` (any spend view is Lane 1),
`workers/`, `localbox/`. KV or cache counters are an admission optimization, never the authority for a
hard ceiling (§12.3).

## Contract
F19 `reserveBudget`: org/run/attempt + maximum liability → atomic reservation; concurrency- and retry-safe;
**fail closed** when the reservation authority is unavailable; covering ingestion, verifier and fallback
cost, not only chat. Release only when no in-flight liability remains, and an ambiguous timeout counts as
potentially billed. M1 scope is exactly §12.3's: per-tenant daily and monthly ceilings, an atomic
reservation per chain attempt, a per-user burst limit, a per-tenant concurrent-run cap, free tiers metered
in units with the next paid tier reserved before it is called. F22 `commitRunResult` persists audit and
result before delivering content and reconciles ambiguous spend; §17.1 lists the traced fields, and
provider/model identity and the matrix revision used go to the audit and **never** into
[`Answer`](../../src/contracts/answer.ts) or a progress event
([`chat.ts`](../../src/contracts/chat.ts) keeps a closed enum for that reason). Rules:
[docs/contracts/model-chain.md](../../docs/contracts/model-chain.md) ("Cost control (F19)").
**Owed, not decided:** #45 — a per-tenant budget account and the unowned provider-configuration tables are
one question, and the quota-window decision depends on it; the ceiling **numbers** are a Company1 input
(§18.3, §20.8). **[#70](https://github.com/TerraOI/TerraOI/issues/70)** records, rather than fixes, a doc defect: that audit
requirement is labelled **F40** in
[model-chain.md:62](../../docs/contracts/model-chain.md) and in
[`provider-route.ts`](../../src/contracts/provider-route.ts), while plan §11 stops at F38. And on PR #53
`attemptIdOf` (`call.ts:178-181`) collides for per-claim verify and the compose retry, so an attempt key of
`(run, task)` would double- or under-book — the key here must be (run, task, claim or pass, attempt).

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and the line of its label. `G/` is `src/platform/gateway/`, `B/` is `src/platform/budgets/`.
pgTAP runs only in CI's `database` job and Vitest in its `verify` job, both green on main `8b47f449`
([run 51223772264](https://github.com/TerraOI/TerraOI/actions/runs/51223772264)).
A box left open is not yet proven in full.

- [x] positive: `supabase/tests/database/095_budgets_and_run_audit.test.sql` — the reservation for the
      conservative maximum (input + output + retry + fallback) precedes the call, usage reconciles against
      it, and the unused amount is released only when no in-flight liability remains —
      095 `11` `:127`, `12` `:133` (reserved before reconcile), `14` `:163`, `15` `:169` (released), `20` `:245`,
      `21` `:247` (usage settles), `22` `:255`, `23` `:257` (ambiguous stays billed at the full maximum). The
      maximum is input plus output per attempt, and each retry or fallback attempt takes its own reservation
      before its call: `G/call.test.ts:504`, `:533`, `B/meter.test.ts:12`, `:128`. No reservation, no call:
      `G/call.test.ts:722`
- [x] positive: the audit row is written **before** the final frame — asserted through
      [T-104](./T-104-chat-skeleton.md)'s stream test, not internals — with the expert version, corpus
      generation, chain positions, tier answered and the matrix revision. The expert version is also the record of
      the prompt version ([#1078](https://github.com/TerraOI/TerraOI/issues/1078) ruling, 2026-12-28). To look the
      prompt up: `expert_versions` holds `<expert_key>@<version>`; that row of `expert_definitions` names
      `prompt_template_id` and `prompt_template_version`, and that row of `prompt_templates` holds the text.
      Neither can be edited after it is published (075: 42, 45)
      — order: `run-chat.test.ts:867`, 035: 98-104; the other fields: `run-chat-pass2-audit.test.ts:102`
- [x] positive: free tiers are metered in units at zero cash cost, and exhausting an allowance reserves the next
      paid tier **before** calling it —
      `B/free-allowance.test.ts:10` (units, zero cash cost), `:26`, `:45`; `G/call.test.ts:641` (paid tier
      reserved, free providers not called), `:722` (no reservation, no call)
- [x] negative: N concurrent runs at the ceiling admit exactly the allowed number and no admitted reservation
      exceeds it (§14); tenant A's exhaustion never books, blocks or reads tenant B's account; another tenant or
      a `suspended` membership reads no budget or audit row
      — 097: 5-8, 11-15 (real parallel sessions); 095: 17, 18, 25, 27, 66 (other tenant), 43-51
      (budget rows); 096: 6, 102 (audit rows)
- [x] negative: a retry after an ambiguous timeout keeps the first reservation billed and books the retry as its
      own attempt, and duplicate outbox events do not double-book — the live stage key is `ingestion_jobs`'
      unique key at [`20261105070000_knowledge_core.sql:398`](../../supabase/migrations/20261105070000_knowledge_core.sql),
      not the `ingestion_stage_runs` constraint [#68](https://github.com/TerraOI/TerraOI/issues/68) cites.
      That key is **unnamed**, so a pgTAP assertion matches `unique_violation` with its column list, or writes
      `on conflict (organisation_id, source_version_id, stage, parser_generation, index_generation)` — the
      form the merged enqueue uses at `20261106100000_knowledge_uploads.sql:477` — and never a constraint name.
      Retry and lease state already live on the job row: `attempt` (`:373`), `lease_token` (`:374`),
      `lease_expires_at` (`:375`) and the `ingestion_jobs_lease_pair` CHECK (`:392-393`), so attempt
      accounting reads those instead of opening a second place for the same fact —
      095 `31` `:326`, `32` `:356` (first attempt billed, retry its own attempt), `33` `:382`, `34` `:389`
      (duplicate reserve books nothing), `35` `:417` (`unique_violation` matched by column list);
      `B/meter.test.ts:128`
- [x] failure: no reservation authority → `unavailable`, fail closed; a failed audit write after a provider call
      retains the reservation, recovers the run and delivers nothing unaudited; a crashed worker's reservation
      expires per the documented rule
      — `call.test.ts:788`, `run-chat.test.ts:1108`; `run-chat.test.ts:916` (reservation kept, nothing delivered),
      `duplicate-submit-and-revocation.loopback.test.ts:723`; the hourly sweep closes the run 035: 82, 85, 89; an
      old reservation expires 095: 52-61

## Done evidence
`pnpm verify`; `pnpm db:test` (CI `database` job — no Docker here); staging: one question as
`owner1@company1.test` with its audit row, reservations and tier sequence pasted, then that tenant at its
ceiling refusing a new run while the company2 host still runs, and no provider name in the employee UI.

## Out of scope
A tenant's spend view. No packet builds one yet. The packet that does takes over this acceptance line
([#1078](https://github.com/TerraOI/TerraOI/issues/1078) ruling, 2026-12-28): the view shows amounts, chain positions
and failure classes, but never prompt bodies, document text or signed URLs (§6.2).

The full ledger reconciliation UI (§15.0 defers it), provider-account dashboards and alerts (T-405),
ingestion fair scheduling beyond the caps named in M1, invoice-level currency and timezone reconciliation,
and the ceiling values themselves (a Company1 input, plan §20.8).
