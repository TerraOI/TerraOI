# T-114 `search_corpus_v1`: hybrid retrieval under RLS

Lane: 2 (shared path) · Week: 1 · Protected: yes (`supabase/migrations/`) · Depends on: T-111, T-113 · Status: in progress (wyuinline) — **code complete; staging evidence owed** (COORDINATION §6a; [#396](https://github.com/TerraOI/TerraOI/issues/396)). On `main`: SQL [#160](https://github.com/TerraOI/TerraOI/pull/160), typed client [#162](https://github.com/TerraOI/TerraOI/pull/162), Recall@10 scorer harness [#209](https://github.com/TerraOI/TerraOI/pull/209); R-1 ([#298](https://github.com/TerraOI/TerraOI/issues/298)) closed by [#496](https://github.com/TerraOI/TerraOI/pull/496), merged 2026-12-16. Conflicting authorities [#495](https://github.com/TerraOI/TerraOI/pull/495) ([#455](https://github.com/TerraOI/TerraOI/issues/455)), merged 2026-12-18. No open PR. Owed: a **real-database** Recall@10 baseline (seeded corpus + `search_corpus_v1` for both lanes; owner a T-114 follow-up or T-403, see Out of scope / N2) and staging cross-tenant query evidence (T-004 §20.8). No acceptance box naming a measurement or staging run is ticked.
Plan refs: §8.1–§8.3, §6.2; F16, F08

## Supervisor rulings to apply (2026-12-24)
- **Word search** ([#899](https://github.com/TerraOI/TerraOI/issues/899)): the text lane drops common words (PostgreSQL's English stop-word list) and keeps the `simple` configuration, with no stemming. A passage matches with at least one remaining word. It ranks by how many different question words it contains, then `ts_rank`, then the older tie-breaks. An identifier is a word with both letters and digits (`SQ-118`, `A17`), matched as a whole. When the question names any, a passage must contain at least one. A question of only common words finds nothing in the text lane. The filters do not change. Built in `20261224070000_word_search_partial_match.sql`; 037: 96-117.
- **Joined models** ([#919](https://github.com/TerraOI/TerraOI/issues/919)): a passage that writes `M300/M350` is stored with `m300` and `m350` beside the whole, so a question about one model finds it. Only parts with both letters and digits are added; versions, decimals, web addresses, host names and e-mail addresses stay as they were. The question side does not change. Built in `20261225170000_joined_identifier_search.sql`; 162.

## Supervisor rulings to apply (2026-12-05)
- **R-1, provider identity** ([#298 ruling](https://github.com/TerraOI/TerraOI/issues/298), [FAQ-0028](../FAQ.md)): one migration, timestamped after every migration on `main` and in the open queue, that closes `embedding_indexes.provider_key` and `model` to `authenticated` (table `select` revoked, other columns re-granted by name, explicit column revoke; T-111's grant, taken under FAQ-0007) **and** redefines `search_corpus_v1` with an explicit column list in place of `select * into v_index` (same signature, grants re-asserted). Without the rewrite every vector-lane search fails with `42501`. pgTAP: `has_column_privilege` false for both columns, and a `037` case proving a vector-lane call still works as `authenticated`.

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Spans** ([#95](https://github.com/TerraOI/TerraOI/issues/95), ADR-0008): `search_corpus_v1` returns text, never a `startChar`/`endChar`; spans are UTF-16 offsets into `knowledge_chunks.body_text`, computed only in the Worker.
- **Slot and role** ([#136](https://github.com/TerraOI/TerraOI/issues/136)): the pgTAP file is `supabase/tests/database/037_search_corpus.test.sql` (`030` is T-130's, merged). This packet is a reader only: `search_corpus_v1` is security invoker, `EXECUTE` granted to `authenticated` by full signature and added to `001_function_privileges.test.sql`'s allow-list in the same PR ([#142](https://github.com/TerraOI/TerraOI/issues/142)); it creates no write path (T-113 owns chunk writes and the publish switch).
- **Filters with no column yet** ([#161](https://github.com/TerraOI/TerraOI/issues/161)): `p_authority_filters` stays in the signature; `NULL` or `'{}'` means no filter, a non-empty array raises `22023`, and `authority_filters_applied` is always `false`. `p_effective_on` compares `published_at < ((p_effective_on + 1)::timestamp at time zone 'UTC')` (the UTC calendar day), sets `historical_gap` when later readable versions exist, and returns `coverage_unknown` when nothing qualifies. `037` asserts the day boundary. The PR that first stores an authority value or an effective interval replaces these interims in a new migration.
- **Tenant scope** ([#163](https://github.com/TerraOI/TerraOI/issues/163), FAQ-0011): `search_corpus_v1` begins with `perform public.set_tenant_scope(p_organisation_id);`, refuses a pre-existing scope for a different organisation, and is `volatile`. The client half calls through `withTenantRpc` (T-101c).

## Goal
One security-invoker RPC answers a scoped question with authorized, ranked evidence rows and
bounded coverage diagnostics — full-text plus vector, combined by rank fusion, never wider than the
caller may see.

## Owns (may edit)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_search_corpus.sql` (timestamp from the daily
  sync), indexes and partial indexes it proves necessary
- `supabase/tests/database/037_search_corpus.test.sql`, `src/platform/retrieval/` (client wrapper)
- `evals/retrieval/` synthetic query/recall fixtures

## Must not edit
`supabase/migrations/20261105060000_tenancy_core.sql`, `src/contracts/`, `src/platform/gateway/`

## Contract
Signature and diagnostics in [docs/contracts/model-chain.md](../../docs/contracts/model-chain.md)
and plan §8.2: `p_organisation_id` (host-derived), `p_service_keys`, `p_project_id`,
`p_collection_ids` (narrowing only), `p_query_text`, `p_query_embedding`, `p_embedding_index_id`,
`p_effective_on`, `p_authority_filters`, `p_limit`. Error taxonomy: `no_accessible_evidence`,
`coverage_unknown`, `historical_gap`, `index_unavailable`, `backend_failure`. Evidence rows feed
[`EvidenceRef`](../../src/contracts/answer.ts).

## Acceptance tests (write first, pgTAP + unit)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and its line. pgTAP runs only in CI's `database` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)), and on main `cd88eae0` ([run
51413050687](https://github.com/TerraOI/TerraOI/actions/runs/51413050687)). All are in 037. An open box names what is still unproven.

- [x] positive: an exact equipment model / provision number query returns the right chunk with its
      page locator, ranked ahead of every vector-lane result ([#818](https://github.com/TerraOI/TerraOI/issues/818))
      — the provision number `SQ-118` 037: 8-11 (`:266`-`:281`) (first, from the text lane alone, ahead of
      the vector lane's first, with page 18); the equipment model `ZQX-4820K` 88-91 (`:1057`-`:1072`,
      [#821](https://github.com/TerraOI/TerraOI/pull/821)) (first, from the text lane alone, ahead of the
      vector lane's first, with page 42), with the mutation proof 95 (`:1116`)
- [x] negative: the same question from another tenant returns zero rows; a project-restricted
      source is absent for a non-member and present for a member
      — 037: 20-22 (`:341`-`:349`); project audience 25-26 (`:394`, `:398`)
- [x] negative: a missing organisation, or one the caller does not belong to, is refused rather than
      searched ([#818](https://github.com/TerraOI/TerraOI/issues/818))
      — 037: a missing organisation is `22023` 31 (`:428`); a foreign one is `28000` 32 (`:431`), 74
      (`:804`). Under the [#163](https://github.com/TerraOI/TerraOI/issues/163) ruling the RPC scopes itself
      and reads only that tenant 30 (`:425`), 73 (`:801`); a different scope already in force is refused 76
      (`:829`)
- [x] negative: passing a `p_collection_ids` value the user may not read narrows to nothing — it
      never widens, and an invalid `p_project_id` is an error, not a silently dropped filter
      — 037: 29 (`:409`), 24 (`:356`); project ids 35-37 (`:493`-`:499`, `42501`)
- [x] negative: an index id that does not match the pinned model/dimension/metric is rejected
      — 037: 40 (`:508`, dimensions), 41 (`:511`, a vector with no index), 42 (`:514`, another tenant's
      index), 43 (`:517`, a retired generation), with 39 (`:505`) as the accepted control. Model and
      metric belong to the index row, so the call can differ from them only through the index id or the
      dimensions
- [x] failure: embedding route unavailable → `lexical_only` results labeled as degraded, still
      fully authorized; a database error is distinguishable from a legitimate empty result
      — 037: 15-18 (`:295`-`:308`); error against empty 60 (`:671`), 21 (`:345`)
- [x] revoked source stops returning results immediately (no re-index needed)
      — 037: 46-48 (`:559`-`:568`)
- [ ] recall on the synthetic fixture set is measured and printed (Recall@10 baseline, plan §8.3)
      — measured for the word search alone, by suite 206 in the `database` job. Not ticked: vector search is not
      measured, because no embedding model can be called there.

      | Expert | Questions | Recall@10 | First result is a cited passage |
      |---|---|---|---|
      | UAV | 26 | 98.1% | 23 of 26 |
      | GPR | 27 | 92.6% | 26 of 27 |

      Both are over the 85% of plan §14.1, but **this does not show that a real corpus will be**. The documents are
      invented, and the questions were drafted beside them. The corpus has 183 passages, 106 of them blank pages, so
      ten results are about a quarter of one expert's text. Scored against the answers of other questions, recall
      is about 25%.

      Four questions miss a passage:
      - UAV-E021 names a site. The search then returns only passages that name it, so the general bird procedure is
        never found. This is the identifier rule of #899.
      - GPR-E005 and GPR-E020 find the first passage they cite but not the second.
      - GPR-E027 is on a tie. The search breaks ties by passage id, and the suite lets cited passages lose them.

      `evals/retrieval/recall-queries.json` has questions and passage ids but no passages, so it cannot be loaded.
      It still tests the scorer.

## Done evidence
`pnpm db:test`; `pnpm verify`; staging: the same query on company1 returns evidence rows and on
company2 returns zero, with the diagnostics JSON pasted in the PR.

## Out of scope
Query condensation and exact-lookup routing in the pipeline (T-216), reranking, citations/preview
(T-203), connector freshness, index-generation switching runbook.
