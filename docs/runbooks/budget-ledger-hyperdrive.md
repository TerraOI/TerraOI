# Budget ledger Hyperdrive path (T-313 / [#134](https://github.com/TerraOI/TerraOI/issues/134))

**Status: prepared; the live Hyperdrive login and binding are `OWNER` steps (T-004 §20.8) and are not executed from this PR.** Agents must not create database logins, passwords, Hyperdrive configs or `wrangler` secrets (AGENTS.md §4.6 / §6).

F19 reservation authority lives in schema `budget_ledger` as role `toi_budget_ledger` (`NOLOGIN`). Request roles (`anon`, `authenticated`, `service_role`) hold **no** `EXECUTE`. The Worker reaches the ledger the same way `JOB_DB` / `CONFIG_DB` reach their paths: a dedicated login user `IN ROLE toi_budget_ledger` over its own Hyperdrive binding.

## What this path proves

| # | Proof | Who |
|---|---|---|
| 1 | Login user can `EXECUTE` only `budget_ledger.ensure_account_v1` / `reserve_v1` / `reconcile_v1` | Owner smoke + CI pgTAP `095` |
| 2 | Same login cannot `INSERT`/`SELECT` budget tables directly | Owner smoke + CI pgTAP `095` |
| 3 | App Worker binds **`BUDGET_DB`** (name only in repo; id is owner-created) | Owner |
| 4 | No secret, password or connection string is committed | Agents / CI `secrets` job |

## Preconditions

- Migration that creates `toi_budget_ledger` and `budget_ledger.*` is applied on the target database (T-313 PR-1).
- Owner can create a Supabase / Postgres login and a Cloudflare Hyperdrive config for **staging first**.
- `wrangler.jsonc` `env.staging` may declare the binding **name** `BUDGET_DB` once the Hyperdrive id exists — never paste the connection string into the repo or a chat.

## Procedure · `OWNER`

1. **Login user.** In the staging database, create a login role whose only membership is `IN ROLE toi_budget_ledger`. Generate a password; store it only in the password manager. Do not grant table privileges.
2. **Hyperdrive.** Create a Hyperdrive config pointed at that login (SSL required). The config id is not a credential and goes in `wrangler.jsonc` (owner, 2026-12-22); the password stays in the password manager only.
3. **Worker binding.** (For the extraction Worker, see below.) Add to the app Worker's `wrangler.jsonc` `env.staging` (and later production) a Hyperdrive binding named **`BUDGET_DB`** with that config id. Ship the name and the id in one PR. For staging, bind it together with the other four, as [staging-bring-up.md step 4](staging-bring-up.md#step-4-hyperdrive-configs-and-bindings) says.
4. **Smoke (staging).** From a one-off Worker or `wrangler d1`/`psql` session **as that login only**:
   - `select budget_ledger.ensure_account_v1(<synth org>, …)` succeeds for a synthetic ceiling.
   - `select budget_ledger.reserve_v1(…)` returns a reservation id.
   - A direct `select * from public.budget_accounts` as that login fails (no table grant).
5. **Record.** Append one row to the current `docs/status/YYYY-Www.md`: Hyperdrive config created (yes/no), binding name `BUDGET_DB` present (yes/no), smoke pass/fail. **No passwords, no connection strings, no Hyperdrive ids** (the ids belong in `wrangler.jsonc` only).

## Agent half (no owner credentials)

```text
pnpm exec vitest run src/platform/budgets src/platform/audit
# 095 pgTAP: CI database job (FAQ-0009)
```

Unit and pgTAP suites prove the SQL authority and MeterPort / F22 writers. They do not replace the OWNER Hyperdrive smoke.

## Code half (agent)

`src/platform/budgets/ledger-sql.ts` — `createBudgetLedgerExecFromSql({ binding: env.BUDGET_DB })` returns `null` when unbound (fail closed) and dials only `reserve_v1` / `reconcile_v1` when bound. `createMeterPortFromBudgetDb` composes that into a gateway `MeterPort` (also `null` when unbound). Pass `env.BUDGET_DB` into gateway deps once the OWNER binding exists; do not substitute an in-memory ceiling.

## The extraction Worker (index embedding, [#703](https://github.com/TerraOI/TerraOI/issues/703))

The extraction Worker needs its own `BUDGET_DB` binding in `workers/wrangler.jsonc`, to the same role. `src/platform/gateway/embed.ts` reserves every embedding request through it. While it is unbound, index jobs wait and nothing is sent.

Before indexing starts, the `OWNER` creates each organization's account with `ensure_account_v1`. **Choose the numbers first: only the first call counts.** A later call with other numbers succeeds and changes nothing, and no function changes an existing account. Today that takes an owner-run SQL update of `public.budget_accounts`.

- **Indexing and chat share the daily and monthly ceilings.** A document is reserved as a whole before any of it is sent. One that needs more units than either ceiling is never indexed: nothing is sent and it never fails. It is tried again about every five minutes, and may hold the remaining units for a moment each time. Set both ceilings above the largest document.
- **One document that keeps failing at the provider can book at most 15 times its own size.** A try that booked spend and then failed uses one of the job's five attempts, and each batch is sent at most three times in a try ([#703](https://github.com/TerraOI/TerraOI/issues/703) E2). In the usual case, where the first request already fails, that is 15 requests of the first batch (a full batch of 50,000 characters is reserved at 55,000 units at most). As a share of the daily ceiling it is 15 × the document's units ÷ the ceiling, and reservations stop at the ceiling. To keep one failing document under a tenth of the day, set the daily ceiling at 150 times the largest document or more.
- **A connection error to a provider is booked as possibly billed** unless it is certain that no connection was made (a refused connection or a failed DNS lookup). This holds for chat as well as indexing ([#703](https://github.com/TerraOI/TerraOI/issues/703) E3). The Workers runtime does not say which case it was, so in production every connection error keeps its reservation booked.
- **Each document being indexed holds one run slot** (`concurrent_run_cap`), usually briefly and for about 200 seconds at worst. A new pull starts every minute, so if pulls overlap, about four documents of one organization can hold slots at once. Set the cap about four above what chat needs, or its chat can be refused with `concurrent run cap exceeded`.
- **After a crash** the slot and the units stay taken until a later reservation of that organization settles rows older than 10 minutes, at full cost ([#605](https://github.com/TerraOI/TerraOI/issues/605)).

## Out of scope

Company1 ceiling numbers (§20.8); F22 SQL persistence into `agent_runs` (T-104 / #178).
