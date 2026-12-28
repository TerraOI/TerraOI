# T-304 Kill-switch settings and the tenant provisioning script (F05)

Lane: 1 · Week: 3 · Protected: yes (`supabase/migrations/`, `src/platform/tenancy/`; `scripts/` is shared) · Depends on: T-003, T-101 (both merged), T-102 (code halves a–d merged as #30/#50/#52/#57; staging evidence owed), T-115 (a–d merged as #31/#53/#56/#58, for the provider switch), T-311 (same week, for the expert switch; in progress, wyu610) · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; open: none; #316, #322, #355, #363, #369, #370, #403 and #408 merged; staging evidence owed (T-004 §20.8); work before the wyu610 period also by wyuinline) — claimed 2026-11-16 by `t-304-lifecycle-switches` / [#193](https://github.com/TerraOI/TerraOI/pull/193). Round 1 B1–B4 + #199 SQL half + N3/N5/N8; E1–E3: ADR-0012 (`docs/decisions/0012-control-plane-role.md`) + `check:structure` refuses `CONTROL_PLANE_DB` in wrangler; E2 one host per call; E3 entitlements were deferred to T-311, then wired by #355 through `toi_control.entitle_tenant_service_v1` (`scripts/provision-tenant.mjs`). Migration `20261120214000_lifecycle_switches.sql` (after `20261120165000` on main). pgTAP slot `100`, now plan(130). N8: #179 may turn the `policy_revision` pin red. Activation slice ([#460](https://github.com/TerraOI/TerraOI/issues/460), claimed 2026-12-23 by `t-304-activate-tenant`): T-304 is proposed as the owner of `toi_control.activate_tenant_v1` ([ADR-0025](../decisions/0025-tenant-activation-and-first-admin.md)); migration `20261224050000_activate_tenant.sql`, pgTAP slot `132`.
Decided (rulings below): [#45](https://github.com/TerraOI/TerraOI/issues/45), [#62](https://github.com/TerraOI/TerraOI/issues/62) (no tenant brand configuration exists), [#67](https://github.com/TerraOI/TerraOI/issues/67) (`organisations.locale` rejected `en-GB`; widened by #356, adopted by provisioning in #369)
Plan refs: §17.1 (kill switches as settings), §15.0 ("Tenant provisioning by script (F05), not an admin UI"; "Kill switches (tenant, expert, provider) as settings"), §15.2 (M1-PILOT: kill switches verified), §16 (Operations row), §13, §4.1–§4.2; F05, F28 (F06 for the expert switch)

## Supervisor rulings to apply (2026-12-23)
- **Activation** ([#460 ruling](https://github.com/TerraOI/TerraOI/issues/460)): one control-plane function, run by the owner, activates a provisioned tenant and writes a *pending* admin invitation for a named address, in one transaction. The person becomes a member only by redeeming it. The platform admin gets no access (F05), nobody runs SQL by hand (plan §13), and `resume_tenant_v1` keeps refusing a tenant in `provisioning`. The accepted rules are in [ADR-0025](../decisions/0025-tenant-activation-and-first-admin.md). The script prints the invitation link once, and a new run replaces it ([#558](https://github.com/TerraOI/TerraOI/issues/558)).

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Kill switches** ([#74](https://github.com/TerraOI/TerraOI/issues/74)): M1 delivers tenant, expert and provider; add an expert-switch acceptance line in `100_lifecycle_switches.test.sql` (a switched-off expert is not selectable and its routes are refused at the gateway).
- **Tenant switch** ([#98](https://github.com/TerraOI/TerraOI/issues/98)): relies on the `organisations.status` trigger from T-202 to move `policy_revision`.
- **Control-plane credential** ([#193 ruling](https://github.com/TerraOI/TerraOI/pull/193#issuecomment-6986200996), E1, 2026-11-18): `toi_control_plane` is recorded in ADR-0012, written in this packet's PR. NOLOGIN; `USAGE` on the non-exposed `toi_control` schema and `EXECUTE` on the lifecycle and provisioning functions only, no table grants. Only the operator-run `scripts/provision-tenant.mjs` connects, from the owner's machine: no Worker binding, no Hyperdrive config, no `wrangler.jsonc` entry and no CI secret, and a check refuses a `CONTROL_PLANE_DB` binding in `wrangler.jsonc`. One login per environment, kept in the owner's password manager, rotated after each provisioning session in the pilot.
- **One host per call** ([#193 ruling](https://github.com/TerraOI/TerraOI/pull/193#issuecomment-6986200996), E2): plan §4.1 (line 212) gives the staging origin its own database, so the script runs once per environment with that environment's host and `kind`; a second host is a second resumable call.
- **Entitlements** ([#193 ruling](https://github.com/TerraOI/TerraOI/pull/193#issuecomment-6986200996), E3): `tenant_services` / `tenant_experts` are T-311's. Until they merge, provisioning creates no entitlement and asserts the absence. A follow-up slice of this packet then calls a T-311 definer function granted to `toi_control_plane`, never writing T-311's tables directly.
- **A switch flipped mid-run** ([#811 ruling](https://github.com/TerraOI/TerraOI/issues/811), owner decision, 2026-12-24): just before the audit commit, chat reads `load_expert_release_v1` again for the run's own version, and the switch of every provider that answered a compose or verify call. No row, `off`, a failed read or no answer within one 5-second limit (shared with the tenant check) withholds the answer as for a tenant switched off. An answer with no claims skips both reads. Delivered answers are not recalled, and a newer expert version is not a reason to withhold. Built in `src/platform/chat/run-chat.ts`; tests in `run-chat-switch-recheck.test.ts`.

## Goal
Two operations surfaces, both as settings rather than UI: a **script** that provisions a tenant —
organization row, exact hosts, default roles, entitlements — resumably, refusing reserved slugs and
granting the platform admin no operational access; and **kill switches** for platform, tenant, expert and
provider that stop new sessions, runs and model calls at once without touching the deterministic record
system. §15.2 makes "kill switches verified" an M1-PILOT gate item, so the evidence is a staging drill.

## Owns (may edit)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_lifecycle_switches.sql`: the switch settings (actor
  and reason per flip), `provision_tenant_v1`, and the suspend/resume RPCs — timestamp agreed in the
  daily sync; merged migrations are never edited
- `src/platform/tenancy/` (lifecycle calls and the switch read the request pipeline uses),
  `scripts/provision-tenant.mjs` — `scripts/` is shared ([scripts/README.md](../../scripts/README.md)),
  so the daily sync confirms no other PR is in it
- `docs/decisions/0012-control-plane-role.md` (new, accepted in the same PR; #193 E1)
- `supabase/migrations/20261224050000_activate_tenant.sql`, `docs/decisions/0025-tenant-activation-and-first-admin.md` and
  `supabase/tests/database/132_activate_tenant.test.sql` (#460)
- `supabase/tests/database/100_lifecycle_switches.test.sql`, `src/platform/tenancy/*.test.ts`,
  `scripts/provision-tenant.test.mjs`

## Must not edit
Merged migrations including
[`20261105060000_tenancy_core.sql`](../../supabase/migrations/20261105060000_tenancy_core.sql);
`src/contracts/`; `src/platform/gateway/` (the provider switch is read by Lane 2's chain selection — ask
through [COORDINATION.md §2](../../docs/COORDINATION.md)); `workers/`, `localbox/`, `.github/`; no secret
in the script, its logs or the repo (AGENTS.md §4.6).

## Contract
F05 `provisionTenant`: authorized control-plane action → org/domain/defaults/entitlements, resumable,
reserved slug rejected, **no operational access granted to a platform admin** (§11). The merged schema
already holds the parts: `organisations.status` (`provisioning | active | suspended | archived |
deleting`), `tenant_domains.status` (`active | reserved | suspended`) and the `slug`/`host` checks, while
`resolve_tenant_host` serves only an `active` domain whose organization is `provisioning` or `active`
(that file, `:234-248`) — a `reserved` row resolves nothing, a `suspended` tenant yields no
`TenantContext` at all (F28,
[docs/contracts/tenancy-and-context.md](../../docs/contracts/tenancy-and-context.md)), and a tenant in
`provisioning` resolves but has no members, so nothing is served. The switch table is the missing setting,
not a new mechanism.
**Answered:** **#45** — T-116 owns the provider registry ([#143](https://github.com/TerraOI/TerraOI/pull/143)); a provider
switch is keyed on `model_providers.key`, with a foreign key once #143 merges ([#199](https://github.com/TerraOI/TerraOI/issues/199)).
(History, 2026-12-04: #143 has merged and the foreign key has landed. The registry key is
`public.model_providers.provider_key` (`20261113074600_provider_configuration.sql:36`); there is no `key`
column. [`20261203221000_provider_switch_fk.sql`](../../supabase/migrations/20261203221000_provider_switch_fk.sql)
adds a generated `lifecycle_switches.provider_key` (null for expert rows) that references it with
`ON DELETE RESTRICT`; pgTAP 100 asserts it at 34b-34i.)
**The expert switch** assumes [T-311](./T-311-expert-definitions.md)'s `tenant_experts`; if that has not
merged, this packet lands platform, tenant and provider switches only and says so.
**#62** — provisioning seeds brand defaults, but no packet owns `tenant_brands` (plan §6.1 names it;
`git grep -i brand` over `supabase/` on `main` is empty), so this packet creates nothing brand-shaped.
**#67** (history; resolved on `main`) — when this packet was written, `organisations.locale` checked
`^[a-z]{2}(-[A-Z][a-z]{2})?$` (that file, `:25`), which rejected `en-GB`, and the adjacent timezone CHECK
(`:26`) allowed at most one slash, so three-level IANA zones such as `America/Argentina/Buenos_Aires` were
rejected while malformed shapes like `en-Gbr` passed. Neither CHECK ran in CI then. Since then:
[`20261203210000_locale_timezone_checks.sql`](../../supabase/migrations/20261203210000_locale_timezone_checks.sql)
(#356) replaced both CHECKs with the ruled regexes (locale `^[a-z]{2,3}(-([A-Z]{2}|[0-9]{3}))?$`; timezone
up to three levels and at most 64 characters), pinned by `supabase/tests/database/015_locale_timezone.test.sql`;
and [`20261204100000_provision_locale_timezone.sql`](../../supabase/migrations/20261204100000_provision_locale_timezone.sql)
(#369) made `provision_tenant_v1`'s input checks and the `scripts/provision-tenant.mjs` RULES mirror exactly
those CHECKs (pgTAP `100` 71-71h; `provision-tenant.test.mjs` 9, 9b, 9c). The script still never works
around a constraint.

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and the line of its label.
pgTAP runs only in CI's `database` job and Vitest in its `verify` job, both green on main `8b47f449`
([run 51223772264](https://github.com/TerraOI/TerraOI/actions/runs/51223772264)).
A box left open is not yet proven in full.

- [x] positive: `supabase/tests/database/100_lifecycle_switches.test.sql` — one provisioning call creates the
      organization, one domain row for the given host and the default roles, and stays `provisioning`
      until the run completes; a second call with another host adds that host to the same organization;
      re-running the same slug **resumes** it — no duplicate rows or domain set — and every switch flip
      records actor and reason. Entitlements join this box in the follow-up slice after T-311 (E3): that half is pgTAP `79`
      (provisioning writes no entitlement) and `79b`–`79i` (provision, then `entitle_tenant_service_v1` as
      `toi_control_plane`, idempotent on replay, tenant stays `provisioning`, no membership) —
      100 `60` `:582`, `61` `:584`, `62` `:590`, `63` `:594` (one call), `76b` `:657`, `76c` `:659`, `76d` `:664`,
      `76e` `:668` (second host), `73` `:642`, `74` `:644`, `76` `:651` (resume), `11` `:305`, `12` `:309`, `25`
      `:343`, `27e` `:417` (actor and reason), `79` `:684`, `79b`–`79i` `:710`–`:744`
- [x] negative: a reserved slug (`admin`, `www`, `terraoi`) and a host already registered to another
      organization are refused, and provisioning as a platform admin creates **no**
      `organisation_memberships` row, so that admin gets no tenant context and reads no tenant data —
      100 `66` `:605`, `67` `:607`, `68` `:611` (reserved slugs), `77` `:672`, `78` `:674` (host taken), `58`
      `:578`, `65` `:603`, `79g` `:733` (no membership). That the admin gets no context and reads no tenant
      data is inferred from the missing row: no cited test tries it signed in as that admin
- [x] negative: same file — another tenant sees no switch or lifecycle row, a `suspended` membership flips
      nothing, and a tenant admin cannot flip a platform or provider switch —
      100 `5` `:284`, `89` `:793`, `90` `:795` (no read), `91` `:808`, `92` `:810`, `93` `:812` (suspended), `8`
      `:299`, `16` `:320`, `49` `:525` (no request role flips)
- [x] negative: with the tenant switch off, `resolve_tenant_host` returns nothing, `set_tenant_scope` grants
      nothing, uploads, downloads and runs refuse — while existing rows stay intact (the deterministic record
      system is never disabled, §17.1) —
      100 `96` `:860`, `95` `:846`, `95b` `:848`, `95c` `:850`, `95d` `:852`, `95e` `:858`, `97` `:864`, `98`
      `:868`
- [x] negative: a provider switched off is absent from the eligible chain for **every** tenant (asserted
      through T-115's route selection, not a page), and an expert switched off is not selectable —
      `src/platform/gateway/provider-switch.test.ts:119`, `:132`, `:178`, `:317`; 100 `20` `:331` (a provider
      switch names no tenant), `32` `:424`; expert 100 `27b`–`27d` `:408`–`:412`, 075 `102`
- [x] failure: the script interrupted mid-run leaves `provisioning` and is resumable — never an `active`
      tenant with a domain but no roles; a switch flipped mid-run is re-checked before delivery
      (`persistFinalAndAuditBeforeDelivery`, §9.4) and the answer is withheld, with the incident note
      recording that already-sent provider data is not erased by cancelling new calls (§17.1) —
      a repeated run adds nothing twice 100 `73`-`76`, `79c`, and leaves the tenant in provisioning `79f`; activation is
      refused without a domain or an admin role 132 `40`, `41`, and leaves nothing behind when it fails halfway `44`;
      a switch flipped before delivery withholds the answer `src/platform/chat/run-chat-switch-recheck.test.ts`;
      the note is the first section of `docs/runbooks/incident-notes.md`

## Done evidence
`pnpm verify`; `pnpm db:test` (CI `database` job — no Docker here); staging drill: provision a third
synthetic tenant by script; suspend `company1-staging` and show sign-in, upload, chat and citation all
refuse within one request; resume it; flip a provider switch and show the chain skipping that provider in
the run audit. DNS, Supabase projects and secrets stay human steps (plan §20.8).

## Out of scope
The control-plane UI at `admin.terraoi.app` (§15.0 deferred), connector kill switches (none in M1),
restore rehearsal and rollback artifacts (T-404), dashboards and alert thresholds (T-405), budget
ceilings as settings (T-313), and any provider-registry migration (#45 decides that).
