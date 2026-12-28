# T-113 Chunk, embed with the pinned model, and auto-publish for the skeleton

Lane: 2 · Week: 1 · Protected: yes (`src/platform/gateway/` route config) · Depends on: T-111, T-112, T-115, T-211 (its `job_api` migration) · Status: in progress (wyuinline) — **code complete; staging evidence owed** (COORDINATION §6a; [#396](https://github.com/TerraOI/TerraOI/issues/396); rulings [#38](https://github.com/TerraOI/TerraOI/issues/38) and [#6](https://github.com/TerraOI/TerraOI/issues/6) are closed). On `main`: chunker and embedding gate [#80](https://github.com/TerraOI/TerraOI/pull/80); write/publish RPCs [#219](https://github.com/TerraOI/TerraOI/pull/219) (`20261120217000_chunk_publish.sql`); index-stage consumer [#282](https://github.com/TerraOI/TerraOI/pull/282) (`20261126190000_index_stage_lease.sql`); publish handoff [#285](https://github.com/TerraOI/TerraOI/pull/285) (`20261126200000_publish_stage_lease.sql`); chunk locator fidelity [#507](https://github.com/TerraOI/TerraOI/pull/507), merged 2026-12-16; index-time embedding [#694](https://github.com/TerraOI/TerraOI/pull/694) ([#552](https://github.com/TerraOI/TerraOI/issues/552)), merged 2026-12-23. No open PR. T-213 owns review/revoke policy.
Plan refs: §7.2 steps 4–8, §12.4 (pinned embeddings and embedding clearance), §8.3; F12, F13

## Supervisor rulings to apply (2026-12-23)
[#535](https://github.com/TerraOI/TerraOI/issues/535), decided by the owner: **forms first.** The outbox dispatch queues one `index` job for a submitted form, at the active `corpus` generation; with no active index its event waits. An upload's capture event is marked processed with no new job. The index job reads the form's stored text as one artifact. Built in `20261225160000_form_ingestion.sql`, tests in `160`.
- **Then approved notes.** Their conditions ([#537](https://github.com/TerraOI/TerraOI/issues/537), [#673](https://github.com/TerraOI/TerraOI/issues/673), [#938](https://github.com/TerraOI/TerraOI/issues/938)) are merged, so a note takes the same path. The publication policy did not change: the approval of a submission is not a review of the document. Built in `20261228010000_note_ingestion.sql`, tests in `197`.

## Supervisor rulings to apply (2026-12-24)
[#720](https://github.com/TerraOI/TerraOI/issues/720), decided by the owner. **M1 ships without a way to switch the active index generation back.** Chat uses word search only ([#297](https://github.com/TerraOI/TerraOI/issues/297) D-10), so the active generation affects no answer, and nothing on `main` builds a second one.
- **Condition:** this packet builds the switch and the switch-back before chat sends query vectors, or before any tenant gets a second generation, whichever comes first.
- **The operation:** one transaction, which refuses a generation that lacks vectors for any published passage. It is rehearsed on staging. Its tests come with it.

[#652](https://github.com/TerraOI/TerraOI/issues/652) and [#865](https://github.com/TerraOI/TerraOI/issues/865) item 2, headings, decided by the owner:
- **Length:** each title in a chunk's heading trail is cut to 256 UTF-16 units, never through a surrogate pair, by the function DOCX section paths use. The heading's own line stays whole in the text.
- **Markdown only:** `chunkExtractedText` reads `#` headings only in text marked as markdown. The default is off, and no extractor sets it today.

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Database side** ([#136](https://github.com/TerraOI/TerraOI/issues/136)): this packet also owns one migration `supabase/migrations/YYYYMMDDHHMMSS_chunk_publish.sql` (timestamp from the daily sync, landing after T-211's) and `supabase/tests/database/036_chunk_publish.test.sql` ([COORDINATION.md §6b](../COORDINATION.md)).
- **Write path is the job API, not a member RPC** ([#134](https://github.com/TerraOI/TerraOI/issues/134), [#136](https://github.com/TerraOI/TerraOI/issues/136)): `job_api.write_chunks_v1` writes chunks and vectors only for the version of the job the caller has leased (credential hash, lease token and fence checked as in T-211; tenant and version from the job row), and `job_api.publish_version_v1` switches the pointer in one statement, a re-run of the same stage key being a no-op. `EXECUTE` to `toi_job_api` only; nothing in `public` ([#142](https://github.com/TerraOI/TerraOI/issues/142)).
- **Embedding route down** (changed by the owner on 2026-12-22, [#552](https://github.com/TerraOI/TerraOI/issues/552)): the worker returns the `index` job to the queue with a closed reason (`job_api.release_index_job_v1`), held for five minutes and without using up an attempt (a failure that may be the document's own does use one up, so it ends as `retries_exhausted`; so does a try that left spend booked, held 15 minutes to 12 hours, [#703](https://github.com/TerraOI/TerraOI/issues/703) E2); it was an abort under [#99](https://github.com/TerraOI/TerraOI/issues/99), which is final; the `index` job waits `queued` with that reason, read from the job and not from the version ([#781](https://github.com/TerraOI/TerraOI/issues/781)), and no pointer moves. pgTAP proves no publication; the TypeScript test proves no provider call after a refusal.
- **The budget refuses the document** ([#819](https://github.com/TerraOI/TerraOI/issues/819), 2026-12-24): the job goes back with its own reason, `embedding_budget_refused`, uses no attempt, waits one hour between tries and is never failed automatically. The uploader keeps seeing "in progress". Splitting one document's embedding over several days is not planned.
- **Class raised during embedding** ([#941](https://github.com/TerraOI/TerraOI/issues/941), 2026-12-25): `write_chunks_v1` answers `TR001` and the worker returns the job with `class_raised`, which uses up the attempt; see [T-213](T-213-review-publish-revoke.md).
- **Struck:** "metadata-only ACL change flips visibility" is a read-path property, asserted in T-214 (`060`) and T-114, not here.
- **This packet is the only writer** of chunk and vector rows and of the publish pointer; T-114 reads.

## Goal
Extracted text becomes stable, located chunks, embedded into exactly one index generation, and
for the skeleton the version publishes automatically under a policy that will later be replaced by
the review queue.

## Owns (may edit)
- `src/platform/knowledge/` (chunker, embedder, publisher), `src/platform/retrieval/embeddings.ts`
- `src/platform/knowledge/*.test.ts`, `src/platform/retrieval/*.test.ts`

## Must not edit
`src/contracts/` (the pin contract exists), the merged migrations, `src/platform/gateway/`
chain-selection code (ask for a route through
[COORDINATION.md §2](../../docs/COORDINATION.md) if a change is needed)

## Contract
[`EmbeddingIndex`](../../src/contracts/provider-route.ts): one provider, model, dimension, metric
and generation, **no fallback field**, and a `clearedFor` list that must cover the class of every
chunk written to that index; `isIngestibleInM1`; `maxDataClass` for derived rows;
`IngestionJobPayload` stages `index` then `publish`.

The M1 pin is `@cf/baai/bge-m3` (1024 dimensions, cosine), still to be verified against Company1
documents in TOI-04. E1 is decided for every tenant (#6, [ADR-0007](../decisions/0007-e1-embedding-clearance.md)): each index is
`cleared_for = {public, internal, client_confidential}`, so `client_confidential` chunks are embedded
rather than taking the `lexical_only` lane. `restricted` is never embedded.

**All-lexical write path (`p_embedding_index_id = null` in `job_api.write_chunks_v1`):** legitimate
only when the tenant has no active embedding index cleared for any chunk of the version (for example
an E2/public-only index policy where `planEmbeddings` refuses every chunk for
`class_not_cleared_for_index`, or a deliberately lexical-only tenant configuration). When an active
index is cleared for any chunk of the version and the pinned embedding route is unavailable, the
worker must **not** omit `p_embedding_index_id` to skip embedding; it must return the `index` job to
the queue with `embedding_route_unavailable` ([#99](https://github.com/TerraOI/TerraOI/issues/99),
[#136](https://github.com/TerraOI/TerraOI/issues/136)) so the `index` job waits `queued` with that
reason, read from the job and not from the version
([#781](https://github.com/TerraOI/TerraOI/issues/781)), with no pointer movement.

## Acceptance tests (write first)
Evidence added 2026-12-23: `file:line` of the test (CI's `verify` job). `NNN` is
`supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number and its line; pgTAP runs only in
CI's `database` job. Both green on main `450c0a6c` ([run
51401715312](https://github.com/TerraOI/TerraOI/actions/runs/51401715312)).
An open box names what is still unproven.

- [x] positive: chunking keeps headings and table headers with the rows, and a chunk id is stable
      for the same (source version, parser generation)
      — `src/platform/knowledge/chunker.test.ts:31`, `:41` (every piece of a split section keeps its heading),
      `:50` (the table header is in every continuation chunk), `:105` (stable ids), `:113`, `:120` (a new parser
      generation or source version gives new ids). Bound: a table header over half the packing target stays
      once, with the first rows, and is not repeated (`:66`, `:76`)
- [x] negative: an embedding call for an index whose pinned model/dimension does not match the
      configured route is refused before any provider call (incomparable vectors)
      — `src/platform/gateway/embed.test.ts:152` (model, dimensions or metric differs: `index_route_mismatch`,
      and nothing is sent); `src/platform/retrieval/embeddings.test.ts:47`, `:56`
- [x] negative: a vector insert is refused when the chunk's `data_class` is **not** in that index's
      `cleared_for` — the chunk stays unembedded with a visible reason, and the class is never
      lowered to fit the index (#13(4))
      — the insert is refused: 036: 17 (`:565`), 23 (`:715`);
      the chunk stays unembedded: 036: 71 (`:1218`), `workers/index-embed.test.ts:75`; the class is not lowered:
      036: 26 (`:745`), `embeddings.test.ts:116`; the reason is in the Worker's log, with nothing sent and the class unchanged
      `workers/index-pull.test.ts:1186`. No page shows it to the uploader
- [x] negative: every chunk carries the **highest** data class among its inputs; a chunk derived
      from a `client_confidential` source can never be labeled `internal`
      — `chunker.test.ts:188`, `:196`, `:204`; in the database 036: 16 (`:556`), 23 (`:715`, a lowered class is
      `23514`), 26 (`:745`), 65 (`:1125`)
- [x] negative: chunks are written only for the tenant that owns the source; a cross-tenant
      version id is rejected by the FK
      — 036: 15 (`:547`, `23503`), 20 (`:664`, another tenant's credential is refused), 29 (`:785`); 020: 59
      (`:733`)
- [x] failure: the pinned embedding route is down → its `index` job waits `queued` with a visible
      reason, read from the job and not from the version ([#781](https://github.com/TerraOI/TerraOI/issues/781)),
      and search falls back to the labeled lexical-only lane; **no** partial publication
      — the job is queued with its reason 052: 29-30 (`:195`, `:197`), and nothing is written
      `workers/index-pull.test.ts:423`. The lexical lane is labelled 037: 15-17 (`:294`-`:301`). No partial
      publication: 036: 35 (`:859`), 40-41 (`:873`, `:877`), 70 (`:1213`), 72 (`:1253`). The version keeps the
      state it had: only `write_chunks_v1` sets `indexing` (`20261120217000_chunk_publish.sql:381`), which
      this path never calls
- [x] publish is atomic: an interrupted embed leaves the previous published version active; the
      pointer switch is one transaction; a re-run of the same stage is a no-op
      ([#818](https://github.com/TerraOI/TerraOI/issues/818))
      — an interrupted embed leaves the previous version active 036: 35 (`:859`),
      40-41 (`:873`, `:877`), 70 (`:1213`), 72 (`:1253`); one call switches the pointer and both states 47-52
      (`:960`-`:976`); re-runs are no-ops 33 (`:828`), 55-56 (`:1016`, `:1019`), 58 (`:1026`)
- [x] metadata-only ACL change flips visibility immediately without re-embedding
      — a read-path property (2026-11-09 ruling above), proven in T-214: a removed project member finds nothing
      060: 43 (`:202`); archiving the project and undoing it hides and returns the passages of the vector search,
      with both embeddings in place throughout 060: 49-54 (`:526`-`:555`)

## Done evidence
`pnpm verify`; staging: publish one synthetic Company1 `public` PDF, then in the company2 workspace
confirm the chunk is not retrievable; show the index generation id and the chunk count from the
database (CI `database` job for pgTAP where the machine has no Docker).

## Out of scope
Review queue and publication policy (T-213), revoke and derived-output invalidation (T-213),
shadow re-index runbook (§8.3, later), OCR inputs (T-211/T-212).

**Pipeline wiring status:**
- Outbox `extract_succeeded` → index enqueue and `workers/` / `JOB_DB` extract pull: **T-211 PR-3**
  (landed).
- Index lease + cloud index consumer (`write_chunks_v1`): **T-113 follow-up** [#282](https://github.com/TerraOI/TerraOI/pull/282).
- Publish lease + `index_succeeded` → publish enqueue + cloud publish consumer
  (`publish_version_v1`): **this T-113 follow-up** (skeleton auto-publish; review/revoke policy
  moves to **T-213** ([T-213](./T-213-review-publish-revoke.md))).
- Index-time embedding ([#552](https://github.com/TerraOI/TerraOI/issues/552) ruling): the gateway's `embedPinned` (T-115), and `workers/index-embed.ts` over `job_api.embedding_indexes_for_lease_v1` and `job_api.release_index_job_v1`. It stays idle until the owner binds `CONFIG_DB`, `BUDGET_DB` ([#703](https://github.com/TerraOI/TerraOI/issues/703)), `TOI_WORKERS_AI_ACCOUNT_ID` and `TOI_WORKERS_AI_TOKEN` on the extraction Worker.
- Still owed for end-to-end: those three bindings on staging, and evidence on [#38](https://github.com/TerraOI/TerraOI/issues/38) / [#6](https://github.com/TerraOI/TerraOI/issues/6).
