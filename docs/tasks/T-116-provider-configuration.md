# T-116 Provider and clearance configuration

Lane: 2 (shared path) · Week: 3 · Protected: yes (`supabase/migrations/`, `src/platform/gateway/` chain and clearance) · Depends on: T-003, T-115 (must be merged before claiming)
Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; open: draft [#825](https://github.com/TerraOI/TerraOI/pull/825) (PR-5b, the production gateway bundle); work before the wyu610 period also by wyuinline) — [#143](https://github.com/TerraOI/TerraOI/pull/143) merged at `10a3499` with Round-4 CHANGES_REQUESTED still open, so the merged migration stays untouched (AGENTS.md §6). Follow-up migration `20261120210000_provider_configuration_round4.sql` applies B7 (deferrable INITIALLY IMMEDIATE one-revision constraint + BEFORE bump on ceiling/enabled; mixed-revision path uses SET CONSTRAINTS DEFERRED then IMMEDIATE inside try_*), B8 (drop member SELECT grant and policy), B9 (JWT seed-user negatives in `046`), N6 (drop unused `tenant_provider_policy_v1()`), N8 (`route_position` column comment). PR-4a ([#706](https://github.com/TerraOI/TerraOI/pull/706), `046` now `plan(113)`) merged 2026-12-22 and PR-5a, the typed repository ([#791](https://github.com/TerraOI/TerraOI/pull/791)), 2026-12-23. CI `database` (`046` and `supabase db lint`) is green on main `450c0a6c`. Running against a real CONFIG_DB still waits on T-004 §20.8.
Plan refs: §6.1, §12.4, §20.3 week 3, F37, F38; decision [#45](https://github.com/TerraOI/TerraOI/issues/45)

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Server path** ([#134](https://github.com/TerraOI/TerraOI/issues/134)): the gateway reads provider configuration through `security definer` read functions (pinned `search_path`) in a **non-exposed** schema, executed by its own `NOLOGIN` role `toi_gateway_config` over a `CONFIG_DB` Hyperdrive binding, with **no table grants**. T-314's health writes go through one named function on the same role. One role per server path, never shared with `toi_job_api`. The human steps are in T-004.
- **Function privileges** ([#142](https://github.com/TerraOI/TerraOI/issues/142), FAQ-0010): any function this packet leaves in `public` (the trigger functions) is revoked from `public, anon, authenticated` by full signature in the creating transaction; a request-role grant is added to `001`'s allow-list in the same PR.

- **Production gateway bundle** ([#178 ruling](https://github.com/TerraOI/TerraOI/pull/178#issuecomment-6985784215), [#199](https://github.com/TerraOI/TerraOI/issues/199), 2026-11-18): this packet also owns the one production builder of `GatewayDeps` (`call.ts`), which no packet owned. It lives in `src/platform/gateway/` (the only place the provider factories may be named, per `provider-boundary.test.ts`) and assembles the parsed configuration from this packet's repository, the provider adapters from Worker bindings, the health reader/writer over `provider_health`, and the meter. Consumers (T-104's `chatGatewayBundle()` today) receive it through injection and never build one. If any part is missing or fails to load (binding absent, configuration malformed, read error), the builder returns no bundle and the caller answers `unavailable`, never a default chain (AGENTS.md §4.3). The Owns and Acceptance entries below carry it.
- **T-117 composition, D-1** ([#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735), 2026-12-03; FAQ-0020): this packet keeps the production `GatewayDeps` builder (T-117 PR-5b), the CONFIG_DB configuration repository (PR-5a), and the platform-configuration and tenant-policy reads (PR-4a: `load_gateway_configuration_v1` and the tenant-policy read in the non-exposed `gateway_config` schema, organisation only from `TenantContext`, pgTAP extends `046`). Expert definitions and prompt bodies are **not** this packet's: `load_expert_release_v1` is T-311's (FAQ-0021). PR-5b's acceptance is the union of this packet's acceptance and T-117's fail-closed list (null meter, failed tenant-policy read, no durable `RunAuditStore` → no bundle). The owner handed this packet over to wyu610 on 2026-12-03.

## Supervisor rulings to apply (2026-12-22)
[#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7963903218) (T-117 D-7, D-8, D-12). These supersede anything above or below that disagrees.
- **PR-4a is ready.** PR-5a follows it. PR-5b follows PR-5a and [T-313](./T-313-budgets-run-audit.md)'s durable `RunAuditStore`.
- **Per request (D-12):** platform configuration and tenant policy are read on each request, behind chat's async `gatewayFor(context)`. No shared per-isolate promise. Only the in-memory `CircuitBook` is a module singleton.
- **Fail closed (D-8):** a null meter, or a failed or absent tenant-policy read, gives no bundle. The meter gets a per-request `userIdForRun`, so the per-user burst limit applies.
- **Missing provider secret (D-7):** that adapter is not registered, and the release preflight reports the secret as missing. PR-5b fixes the binding names. The Workers AI token is scoped to Workers AI on one account, and the Access pair goes only to the box.
- **Order:** PR-5b may merge before T-117 PR-6a, which wires the bundle into chat together with the pass-2 verifier ([#458 note](https://github.com/TerraOI/TerraOI/issues/458#issuecomment-7963903874)).

## Goal
The model-chain configuration that the gateway receives today as reviewed, injected configuration (`parseGatewayConfiguration`) can be loaded from Postgres: `model_providers`, `provider_routes`, `tenant_provider_policy` and `provider_health` (§6.1). The gateway's chain and clearance behaviour does not change. Only the source of its configuration does, behind the existing injection seam.

## Owns (may edit)
- One new migration in `supabase/migrations/` (timestamp later than every merged one) and its pgTAP file in `supabase/tests/database/`
- A typed repository in `src/platform/gateway/` that produces the same parsed configuration type the gateway already consumes
- The production `GatewayDeps` builder in `src/platform/gateway/` and its test (#178 ruling)
- `src/contracts/database.types.ts` only through `pnpm db:types`

## Must not edit
- The chain-walking and clearance logic in `src/platform/gateway/route.ts` and `call.ts`, except to accept the repository through the existing seam
- Admin UI (T-202, T-313)

## Contract
- `tenant_provider_policy` is tenant-scoped: RLS on, reads through a scoped RPC, organisation from `TenantContext` only (AGENTS.md §4.1, §4.2).
- `model_providers` and `provider_routes` are platform tables: no `anon`/`authenticated` write; reads by the gateway's server path only, documented with the privilege used.
- Per-function `revoke execute … from public, anon` for every new function (#60 precedent).
- `provider_health` is written by T-314's passive health checks. This packet owns the table, not the writer.

## Acceptance tests (write first)
Evidence added 2026-12-23: `file:line` of the test, under `src/platform/gateway/` (CI's `verify` job).
`046` is `supabase/tests/database/046_provider_configuration.test.sql`, then the pgTAP test number and
its line (CI's `database` job). Both green on main `450c0a6c` ([run
51401715312](https://github.com/TerraOI/TerraOI/actions/runs/51401715312)).
An open box names what is still unproven.

- [x] positive: a seeded configuration loads into the same parsed type, and the existing gateway tests pass against it unchanged
      — `config-repository.test.ts:90`: the loaded value equals `testConfiguration()`, the configuration the
      existing gateway tests run on, and those tests are unchanged and green. The row shape is the database's:
      046: 92-95 (`:497`-`:529`), parsed in `config.test.ts:135`
- [x] negative: company2 cannot read company1's `tenant_provider_policy`; a deactivated member reads nothing
      — 046: 73 (`:345`, company2), 74 (`:347`, a suspended member), both `42501`; the server-path read gives
      company2 only its own policy 107 (`:610`)
- [x] negative: `authenticated` cannot insert or update any of the four tables; `has_function_privilege` is false for `anon` on every new function
      — 046: insert and update on the four tables 15-16 (`:178`, `:180`), 18-19 (`:184`, `:186`), 21-22 (`:190`,
      `:192`), 24-25 (`:196`, `:198`); `anon` holds no EXECUTE on the three trigger functions 31 (`:214`) or the
      two reads 82 (`:437`)
- [x] negative: a policy row permitting a data class the platform route does not clear is refused (the tenant can narrow, never widen, §12.4)
      — 046: 62-63 (`:300`, `:302`), both `23514`; a policy that stays inside the platform matrix is accepted
      59-60 (`:293`, `:295`)
- [ ] failure: a malformed or missing configuration row makes the gateway fail closed (no provider selected), never fall back to a default chain
      — not ticked: waits on PR-5b ([#825](https://github.com/TerraOI/TerraOI/pull/825), draft). Proven so far:
      the database read raises 046: 91 (`:476`), 97-105 (`:548`-`:594`), and the repository gives no
      configuration `config-repository.test.ts:203`, `:229`, `:246`. Nothing on `main` hands that result to the
      gateway yet, so "no provider selected" is not shown
- [ ] positive: in a configured environment the builder yields a `GatewayDeps` the existing gateway tests accept
      — not ticked: the builder is PR-5b ([#825](https://github.com/TerraOI/TerraOI/pull/825), draft)
- [ ] failure: a missing binding, a malformed configuration or a failed read each make the builder yield no bundle, and the consumer answers `unavailable`
      — not ticked: the builder is PR-5b ([#825](https://github.com/TerraOI/TerraOI/pull/825), draft)

## Done evidence
CI `database` job output (assertion count), `pnpm verify` output, `supabase db lint --level error`.

## Out of scope
- Admin approval UI (T-202, T-313)
- Health probing and circuit breakers (T-314)
- Billing reconciliation
