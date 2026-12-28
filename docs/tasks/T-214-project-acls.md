# T-214 Project-scoped ACLs through retrieval, citations and history

Lane: 2 · Week: 2 · Protected: yes (`supabase/migrations/`) · Depends on: T-111, T-114, T-213, T-104 · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; open: none; #322 pre-delivery recheck merged; work before the wyu610 period also by wyuinline) — **PR-1** ([#272](https://github.com/TerraOI/TerraOI/pull/272), merged) `source_acl_bindings` + `authorize_source_access_v1` + pgTAP `060` (citation/history/staging deferred: T-104 / T-203)
Plan refs: §6.2 (read predicate, derived outputs), §8.2, §16 (tenant/source ACL row), §20.4 item 5; F08, F16, F17, F24

## Supervisor rulings to apply (2026-12-05)
- **Citation open, SQL half** ([#296 ruling](https://github.com/TerraOI/TerraOI/issues/296), [FAQ-0031](../FAQ.md)): one migration, timestamped after every migration on `main` and in the open queue. (1) Give the audience check a form that takes the organisation as an explicit parameter, and use that **one** predicate for the Storage policy, `source_is_readable` and the new RPC (FAQ-0022); Storage RLS has no tenant scope setting. (2) A reader `select` policy on `storage.objects` for objects of a readable, published version. (3) A scoped `cite_source_object_v1(p_organisation_id, p_chunk_id)` returning that object or no row, with its `001` allow-list row (FAQ-0010). pgTAP in `042` or the free slot `038`: another tenant, another project, a member who left, a revoked source, a superseded version. ADR-0014 "Reader access to cited objects" lands in the same PR. Do **not** port #291's `20261125140000_citation_open.sql` as is: its `binding_ok OR collection_project_ok` is wider than `source_audience_allows`.

- **Record of opened sources** ([#556](https://github.com/TerraOI/TerraOI/issues/556), owner decision 2026-12-24): `cite_source_object_v1` writes one row to `source_opens` before it returns the object key ([ADR-0014](../decisions/0014-reader-access-to-cited-objects.md) Decision 7; pgTAP `187`). T-203's route counts refused opens in the Worker log.

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **`policy_revision`** ([#98](https://github.com/TerraOI/TerraOI/issues/98)): attach T-202's `bump_policy_revision()` to the project ACL tables; assert the move in `060`.
- **Tenant scope** ([#163](https://github.com/TerraOI/TerraOI/issues/163), FAQ-0011): every tenant-scoped RPC this packet adds takes `p_organisation_id uuid` **first** and begins with `perform public.set_tenant_scope(p_organisation_id);`, so it is `volatile`. Its TypeScript caller goes through `withTenantRpc` (T-101c). pgTAP pins the signature, the volatility, and a refusal for an organisation the caller is not a member of.

- **Bindings only narrow** (supervisor, #272 round 1): a project-bound collection admits only that
  active project's members, whatever its bindings. On a tenant-wide collection, bindings restrict the
  audience to the bound projects. `authorize_source_access_v1` and `search_corpus_v1` therefore always
  agree (F08: one decision). A true union would need `knowledge_collections_scoped_read` widened as well.
- **An archived project is invisible and closed** ([#630](https://github.com/TerraOI/TerraOI/issues/630), owner,
  2026-12-24; replaces the earlier note that its collection rows stay listed). `is_project_member` is true only for
  an active project, and every place that accepts a project open to the whole organization asks for an active one
  itself. Nothing is deleted, and restoring gives the access back. pgTAP `185`. Whoever adds archiving also
  builds the tenant admin's list of archived projects: `projects_scoped_read` hides them from everyone.
- **Binding writes:** no write path exists in PR-1 (insert, update and delete are revoked, and there is no RPC).
  `bind_source_to_project_v1` is not in M1 ([#559](https://github.com/TerraOI/TerraOI/issues/559), owner decision
  2026-12-24). Until it exists, a document for one project goes in that project's collection, and 060's
  owner-side inserts are the only writers.
- **`permittedProjectIds` parity, D-4** ([#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735), 2026-12-03; FAQ-0022): in M1, `TenantContext.permittedProjectIds` means the caller's memberships in **active** projects, not every organisation-visible project. That matches `collection_is_readable` and `source_audience_allows`, so the context filter and retrieval give one answer (F08). Widening it later needs parity in this packet's SQL first. A `projects.status` or `projects.visibility` change bumps `policy_revision` since `20261203217000_projects_policy_revision.sql` (#339, owner ruling on #98).

## Goal
Project is a real information boundary, not a label: one access decision decides what retrieval
returns, what a citation will open and what conversation history may show, so removing someone from a
project (or deactivating them) stops their access to Site A's sources in all three paths at once.

## Owns (may edit)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_project_acl.sql`: `source_acl_bindings`,
  collection/project audience enforcement and the `authorize_source_access_v1` RPC — timestamp agreed
  in the daily sync; migrations are protected and merged migrations are never edited
- `src/platform/retrieval/` (project predicates, the shared decision client), `src/platform/knowledge/acl.ts`
- `supabase/tests/database/060_project_acl.test.sql`, `src/platform/retrieval/*.test.ts`

## Must not edit
`src/contracts/`, merged migrations, `src/platform/chat/` and the Lane 1 half of `src/app/` — Lane 1
calls this packet's decision function, so request a change through
[COORDINATION.md §2](../../docs/COORDINATION.md) rather than editing it here; `src/platform/gateway/`

## Contract
`search_corpus_v1(p_organisation_id, p_service_keys, p_project_id, p_collection_ids, p_query_text,
p_query_embedding, p_embedding_index_id, p_effective_on, p_authority_filters, p_limit)` from
[T-114](./T-114-search-corpus.md), including plan §8.2's rule that an invalid project is an **error**
and never a silently dropped filter that widens the search. F08 `authorizeSourceAccess` is implemented
once as `authorize_source_access_v1(uuid)` and reused by citation access (F24, called from
[T-203](./T-203-chat-ux.md)) and history loading (F17), on top of `set_tenant_scope(uuid)`,
`is_active_member(uuid)` and `is_project_member(uuid)` from the merged tenancy migration
`supabase/migrations/20261105060000_tenancy_core.sql` (lands with T-003).

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and its line. pgTAP runs only in CI's `database` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is
still unproven.

- [x] positive: `supabase/tests/database/060_project_acl.test.sql` — a Site A member retrieves the
      project-restricted chunk; a company1 member outside Site A gets zero rows for the same query —
      060: 5 (`:138`) and 6 (`:140`), the same query
- [x] negative: same file — a company2 member never sees the row whatever ids they pass, and a member
      whose project membership was removed sees it in no lane on their next request — company2 060: 7-9
      (`:150`-`:156`), 037: 22 (`:349`, both lanes) and 24 (`:356`, a company1 collection id); removed
      member 060: 10 (`:186`), 43-47 (`:202`-`:210`); a non-member gets nothing from the vector or exact
      lane 037: 25 (`:394`), 070: 30 (`:294`)
- [x] negative: passing another tenant's or a nonexistent `p_project_id` raises; a `p_collection_ids`
      value the caller may not read narrows to nothing and never widens the search — 037: 35-37
      (`:493`-`:499`, not a member, other tenant, nonexistent), 29 (`:409`), 24 (`:356`)
- [x] negative: a `client_confidential` collection without a project cannot be created or published, and
      a source shared into two projects stays invisible to a member of neither — create 020: 54
      (`:646`), 025: 24 (`:360`); raising a tenant-wide collection into one 051: 5 (`:142`), so none
      exists to publish into; two projects 060: 11 (`:239`)
- [x] negative: citation and history call the same function — evidence for a project the user no longer
      belongs to is withheld from a saved answer instead of the answer being quietly rewritten — 060:
      replacing `source_is_readable` changes cite and both history reads together 59-62 (`:634`-`:644`); cite 45 (`:206`), saved answer withheld 47 (`:210`) and returned again once
      access is back 48 (`:225`); 035: 77-78 (`:1100`, `:1112`)
- [x] failure: archiving a project stops returning its sources; a `policyRevision` bump mid-run
      (membership removed while the run is in flight) re-checks before delivery and withholds; a cached
      or already-embedded result for a de-projected source is refused — vector lane and saved
      answers 060: after an archive 51-53 (`:540`-`:544`), after an unbind 56-58 (`:571`-`:575`), with
      controls before each 49-50 and 54-55 (`:526`-`:557`); archive 060: 13-14 (`:260`, `:266`); mid-run change
      `duplicate-submit-and-revocation.loopback.test.ts:454`, `:466`; project removal moves
      `policyRevision` 013: 111 (`:887`)

## Done evidence
`pnpm db:test`, `pnpm verify`; staging: publish a `client_confidential` Site A document, answer a
question about it as a Site A member, remove that member from Site A, then show retrieval, the open
citation and the saved conversation all refuse within one request.

## Out of scope
Groups and richer ABAC, connector ACL mapping and tombstones (deferred after M1), a per-source ACL
editor UI, export and printed-report leakage (no exports in M1, §20.5), retention and hold policy.
