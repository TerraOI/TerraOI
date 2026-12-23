# T-111 Knowledge schema: collections, sources, versions, chunks, indexes, jobs

Lane: 2 (shared path) · Week: 1 · Protected: yes (`supabase/migrations/`) · Depends on: T-002, T-003 · Status: done — merged as [PR #12](https://github.com/TerraOI/TerraOI/pull/12)
Plan refs: §6.1 (knowledge, retrieval, ingestion groups), §6.2, §7.2; F08, F10, F12

## Goal
The knowledge half of the walking skeleton: data-classed collections, immutable source versions, chunks,
pinned embedding-index generations and the job/outbox state a worker drives — all tenant-scoped.

## Owns (may edit)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_knowledge_core.sql` (timestamp agreed in the
  daily sync; never edit the merged tenancy migration), `supabase/seed.sql` (synthetic collections)
- `supabase/tests/database/020_knowledge*.test.sql`, generated `src/contracts/database.types.ts`
  (regenerate with `pnpm db:types` after rebasing; never hand-edit)

## Must not edit
`src/platform/*` application code, `src/contracts/*.ts` other than the generated types, and merged
migrations (including `20261105060000_tenancy_core.sql`)

## Contract
[`DataClass`](../../src/contracts/data-class.ts) and
[`EmbeddingIndex`](../../src/contracts/provider-route.ts) (pinned model/dimensions/metric/
generation, no fallback), [`IngestionJobPayload`](../../src/contracts/ingestion-job.ts) (stages,
executors, `restricted` never enqueued). Scope comes from `set_tenant_scope` /
`current_organisation_id` in the merged tenancy migration (lands with T-003).

**Grants, per #13(1) and [FAQ-0004](../../docs/FAQ.md):** members hold `select` on the knowledge
tables only — no `insert`, `update` or `delete` for `authenticated`. Writes go through scoped RPCs
(`create_collection_v1`, `register_source_version_v1`, later `review_decision_v1`) that set the tenant,
check role level and apply data-class rules; other lanes call the RPC, never the table.

**Embedding pin, per #6 and [ADR-0007](../decisions/0007-e1-embedding-clearance.md):** the M1 pin is `@cf/baai/bge-m3` (1024 dims, cosine),
and E1 is decided for every tenant, so each index is `cleared_for = {public, internal,
client_confidential}`. The seeded rows carry that value; fixtures stay synthetic.

## Acceptance tests (write first, pgTAP)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and its line. pgTAP runs only in CI's `database` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is still unproven.

- [x] guardrails 000 still pass (RLS everywhere, `search_path` pinned in every SECURITY DEFINER function)
      — 000: both assertions (`:15` RLS on every public table, `:28` every SECURITY DEFINER function in
      `public` pins `search_path`)
- [x] composite `(id, organisation_id)` unique keys everywhere; a chunk pointing at another tenant's
      source version fails with an FK violation (`23503`)
      — 020: 3-4 (`:337`, `:352`, the eight knowledge tables), 59 (`:656`, `23503`)
- [x] negative: `authenticated` has no `insert`, `update` or `delete` on any knowledge table (`42501`),
      while the scoped RPCs succeed for a permitted member (#13(1))
      — 020: privileges on all eight tables 80-81 (`:835`, `:845`), `42501` at run time for insert, update
      and delete on each 84-86 (`:865`-`:871`); the RPCs succeed for an admin 025: 15-16 (`:305`, `:307`),
      33 (`:432`). 80 and up are from #799, green on main `9ca4bfad` ([run 51394894517](https://github.com/TerraOI/TerraOI/actions/runs/51394894517))
- [x] negative: a company1 member cannot select company2 collections/sources/chunks, and a member whose
      membership is suspended sees nothing
      — 020: 18 (`:459`), 20 (`:464`), 22 (`:469`), 37 (`:522`); suspended 43-44 (`:571`, `:573`)
- [x] negative: `data_class = 'restricted'` cannot be created in M1 (check or trigger mirroring
      `isIngestibleInM1`); a `client_confidential` collection without a project is rejected
      — 020: 53-54 (`:644`, `:646`); through the RPC too 025: 24-25 (`:360`, `:363`)
- [x] negative: source version rows are immutable (an UPDATE of payload/hash/text is refused;
      corrections are new versions)
      — 020: payload 87, 89, 90 (`:892`, `:896`, `:898`; #799), text 60 (`:673`), hash 61 (`:675`)
- [x] negative: a vector for a class outside the index's `cleared_for` is refused, and `restricted` is
      never embedded (#6, ADR-0007)
      — 020: a class outside `cleared_for` 72 (`:729`); `restricted` 95-99 (`:928`-`:940`; #799): even under an
      index cleared for it, no chunk or version can hold the class, so there is nothing to embed
- [x] the state set matches `received → validating → extracting → indexing → awaiting_review → published`
      plus `quarantined/failed/superseded/revoked/deleting/deleted`; an out-of-set value is rejected
      — 020: the CHECK holds exactly these twelve 100 (`:954`), the default is `received` 101 (`:961`), an
      out-of-set value is rejected 67 (`:694`), 102 (`:970`; 100-102 from #799)
- [x] outbox: one source version inserts exactly one outbox event; a rolled-back transaction inserts none
      — 020: 45 (`:591`), 48 (`:606`); a later state update adds no second event 47 (`:601`)

## Done evidence
`pnpm db:reset && pnpm db:test` (or the CI `database` job when the machine has no Docker),
`pnpm db:types` committed, `pnpm verify` green, CI `migrations` job green.

## Out of scope
Upload HTTP surface (T-112), embedding calls (T-113), retrieval RPC (T-114), connectors,
employee submissions (T-302), forms (T-301).
