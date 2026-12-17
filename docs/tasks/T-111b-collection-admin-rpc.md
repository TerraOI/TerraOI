# T-111b Collection admin RPC (`create_collection_v1`, `update_collection_v1`)

Lane: 2 · Week: 2 · Protected: yes (`supabase/migrations/`) · Depends on: T-111 · Status: done — merged as [PR #157](https://github.com/TerraOI/TerraOI/pull/157) (2026-11-13), pins completed by [#499](https://github.com/TerraOI/TerraOI/pull/499) (2026-12-16); every acceptance box below is ticked against `main` at `cac9482`, CI `database` job of run [49933489718](https://github.com/TerraOI/TerraOI/actions/runs/49933489718) (`Files=40, Tests=2324`, `Result: PASS`, `025_collection_admin.test.sql ... ok`).
Plan refs: §6.1, §6.2; FAQ-0004; decided in [#41](https://github.com/TerraOI/TerraOI/issues/41)

## Supervisor rulings to apply (2026-11-11)
These supersede anything below that disagrees.
- **Tenant scope** ([#163](https://github.com/TerraOI/TerraOI/issues/163), FAQ-0011): both RPCs take `p_organisation_id uuid` **first** and begin with `perform public.set_tenant_scope(p_organisation_id);`, so they are `volatile`: `create_collection_v1(p_organisation_id, p_key, p_name, p_service, p_project_id, p_data_class)` and `update_collection_v1(p_organisation_id, p_collection_id, p_name)`. `025` pins those signatures, and `001`'s allow-list carries them.

## Goal
Tenant admins create collections and rename them through one scoped write path, so T-202's collection
page never writes a knowledge table (FAQ-0004). The RPC enforces the tenant, project and data-class
rules in one place. It never changes a collection's class: raising a class is T-213's
`review_reclass_v1` ([#21](https://github.com/TerraOI/TerraOI/issues/21)), the one place that cascades.

## Owns (may edit)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_collection_admin.sql`
- `supabase/tests/database/025_collection_admin.test.sql` (slot claimed in [COORDINATION.md §6b](../COORDINATION.md))
- the regenerated `src/contracts/database.types.ts` (CI artifact, FAQ-0009)

## Must not edit
Merged migrations; `src/app/` and `src/components/` (the page is [T-202](./T-202-tenant-admin.md));
`src/contracts/` beyond the generated types.

## Contract
- `create_collection_v1(p_organisation_id, p_key, p_name, p_service, p_project_id, p_data_class)` and
  `update_collection_v1(p_organisation_id, p_collection_id, p_name)`: `security definer` with a pinned `search_path`
  ([#156](https://github.com/TerraOI/TerraOI/issues/156)); tenant from `current_organisation_id()`, caller from `auth.uid()`, never an argument;
  caller holds `knowledge.admin` at `admin`, checked inside. The update finds its row by id **and**
  `organisation_id` in one predicate, so another tenant's id is refused like a missing one.
- No project membership is required to create or rename ([#153](https://github.com/TerraOI/TerraOI/issues/153)); the read path still requires it,
  and `025` asserts a non-member admin reads zero rows of the collection it created. The RPC returns the id only.
- `update_collection_v1` changes **the name only** ([#154](https://github.com/TerraOI/TerraOI/issues/154): no `description` column exists); it cannot touch `data_class`,
  `project_id` or `organisation_id`.
- One safe error code per refusal.

## Acceptance tests (write first)
All six are ticked, each with the `025_collection_admin.test.sql` assertions that prove it (the
number is the leading number of each pgTAP description; `:N` is its line in the file on `main`).
They run only in CI's `database` job: there is no Docker on this machine (FAQ-0009), so no local
`pnpm db:test` number exists for them.

- [x] positive: an admin creates a collection; the key is unique per tenant — 15 (`:305`, a
      project-scoped `internal` collection) and 16 (`:307`, a tenant-wide `public` one) answer `ok`;
      17 (`:309`) refuses the same key twice in one tenant with `23505`; 58 (`:604`) pins the unique
      constraint on `(organisation_id, key)` and 59 (`:613`) that no unique index exists on `key`
      alone, so the key is unique per tenant and not globally.
- [x] negative: a member and a `contributor` ([#39](https://github.com/TerraOI/TerraOI/issues/39)) are refused
      — 28 (`:382`) member create and 29 (`:385`) member rename answer `42501` at the
      `knowledge.admin` gate; 30 (`:388`) the refused rename left the seeded name; 31 (`:400`) the
      seeded contributor (`knowledge.write`) is refused with `42501` too.
- [x] negative: another tenant's project is refused (composite FK) — 22 (`:337`) a company1 admin
      binding a company2 project gets the RPC's `42501`, not a raw `23503`; 23 (`:341`) nothing was
      written. The rename half: 37 (`:444`) a company2 collection id is refused with `42501` and 38
      (`:449`) company2's row is untouched.
- [x] negative: a tenant-wide `client_confidential` collection is refused (merged CHECK,
      `20261105070000_knowledge_core.sql:104-106`); `restricted` is refused (`isIngestibleInM1`) — 24
      (`:360`) `23514` from `knowledge_collections_confidential_requires_project`; 25 (`:363`)
      `23514` from `data_class_is_ingestible_in_m1`.
- [x] negative: `update_collection_v1` cannot change the class, the project or the tenant — 2
      (`:211`) pins the signature `p_organisation_id uuid, p_collection_id uuid, p_name text` (no
      class or project parameter; the tenant argument only selects the scope); after a rename, 35
      (`:437`) the class and 36 (`:441`) the project are unchanged; 37-38 (`:444`, `:449`) the
      rename cannot reach another tenant's row.
- [x] privileges ([#60](https://github.com/TerraOI/TerraOI/issues/60)): `EXECUTE` revoked from `public`,
      `anon` and `authenticated` by name, then granted to `authenticated` only, with
      `has_function_privilege` assertions — the revoke and grant by full signature are
      `20261110120000_collection_admin.sql:247-255`; 8 (`:239`) and 9 (`:243`) `anon` cannot
      execute either RPC (and, `anon` being a member of PUBLIC, the PUBLIC default is gone); 10
      (`:246`) and 11 (`:250`) `authenticated` can; both signatures are rows of
      `001_function_privileges.test.sql`'s rule-32 allow-list (`:189-190`).

## Done evidence
`pnpm verify`; the CI `database` job green with `025_collection_admin.test.sql` passing.

## Out of scope
Class changes (T-213); the admin page (T-202); collection deletion.
