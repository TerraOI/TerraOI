# T-216 Query condensation (F30) and deterministic exact lookup before hybrid search

Lane: 2 · Week: 2 · Protected: no (the lookup RPC migration is protected) · Depends on: T-104, T-111, T-114, T-115 · Status: done — merged as **PR-1** [#247](https://github.com/TerraOI/TerraOI/pull/247) `exact_lookup_v1` SQL, **PR-2** [#258](https://github.com/TerraOI/TerraOI/pull/258) query-plan and **PR-3** [#266](https://github.com/TerraOI/TerraOI/pull/266) F30 `condenseQuery` (all 2026-11-26); every acceptance box below is ticked. **One follow-up PR is in review:** the 2026-12-22 ruling below, claimed by [#794](https://github.com/TerraOI/TerraOI/pull/794).
Plan refs: §8.1 steps 4–5, §8.2, §12.4 (per-task chains), §16 (retrieval row); F16, F17, F30

## Supervisor rulings to apply (2026-12-24)
[#639 answer](https://github.com/TerraOI/TerraOI/issues/639) (owner decision): a full page of exact hits goes on to hybrid search.
- When the exact lookup returns as many hits as the limit, hybrid runs and the plan records `exact_page_full`. Fewer hits answer alone.
- A file-name match still answers alone.
- If hybrid then finds nothing or fails, the exact hits are used. A refusal of the caller (tenancy, scope, session) still stops the search.

## Supervisor rulings to apply (2026-12-22)
[#616 ruling](https://github.com/TerraOI/TerraOI/issues/616#issuecomment-7966290246), part 1. These supersede anything below that disagrees. It merges before any packet wires `condenseQuery` into chat; it does not block T-117.
- **History turns carry their class.** `AuthorizedHistoryTurn` gains a required `dataClass`, the stored message's class.
- **The call uses the highest class.** `condenseQuery` calls the gateway with `maxDataClass` of the follow-up's class and every history turn's class.
- **Every result returns the class of `searchedQuery`:** that maximum when `condensed`; the maximum of the follow-up and the previous user turn when that turn is the fallback; the follow-up's class when it is searched alone (including `unauthorized_history`).
- **Accepted:** after a `client_confidential` answer, only the local box is cleared by default (Workers AI is a tenant decision); after a `restricted` one, only the local box, with no tenant choice. If no cleared provider is available, the existing fallback query is used.
- **Tests first:** a `restricted` assistant turn sends zero requests to a provider cleared only for `internal`; with no cleared provider the result is `skipped` / `unavailable` with the fallback query; each result reports the class above.
- **For the packet that wires `condenseQuery` into chat** ([#794](https://github.com/TerraOI/TerraOI/pull/794) N2, [#808](https://github.com/TerraOI/TerraOI/pull/808) N1): fill each history turn's `dataClass` from the stored message, and pass `searchedQueryDataClass` to query embedding as the data class of the text it embeds. `condenseQuery` passes no `runAuditMeta` today, so once `runAudit` is bound the gateway refuses its call as `misconfigured_call` and every follow-up uses the fallback query: add the run's `runAuditMeta` to `CondenseInput` and the call.
- **Also for that packet** ([#681 ruling](https://github.com/TerraOI/TerraOI/issues/681#issuecomment-8039000759), 2026-12-24): the search text must fit `MAX_QUERY_CHARS` (2,000). If the earlier question makes it too long, search with the new question alone. `searchedQueryDataClass` is then the new question's class.
- **Built: chat calls `condenseQuery`** for a question that has earlier messages (`runAnswerPipeline`, `src/platform/chat/follow-up.ts`).
  - It reads the last six messages before the question. A withheld answer has no text and is left out.
  - The rewrite is only searched. The answer is composed from the question as asked.
  - The call has 10 seconds and 500 output tokens at most. Every attempt is in the run audit, also when it failed.
  - A question that is exactly a document's file name finds that document, whatever the rewrite made of it (plan §8.1 step 4).
  - If the conversation cannot be read, the new question is searched alone.
  - Chat sends no query vector (D-10), so nothing embeds the text yet. The packet that adds one passes `searchedQueryDataClass`.
  - **The search text is stored on the run** ([#1075](https://github.com/TerraOI/TerraOI/issues/1075) ruling): `agent_runs.search_text`, its data class and how it was made, written by `chat_complete_run_v2` with the completion (suite 207). All three are null when the question was searched as asked.
    - No role can read the columns and no function returns them. A reader added later needs the access check of the earlier answers. It must also work out the class again, because a class raise does not reach this text.
    - Erasing the conversation removes it. Erasing a document empties it in every conversation with an answer that cited the document, and such a conversation stores none afterwards.
    - The run log still holds only how it was made (`searchRewrite`), never the words (#909).
  - Signed-in users can no longer call `chat_complete_run_v1` (`20261228150000_drop_old_chat_functions.sql`, pgTAP `035` 120).

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Spans** ([#95](https://github.com/TerraOI/TerraOI/issues/95), ADR-0008): `exact_lookup_v1` returns text, never offsets.
- **Scale note** (supervisor, #247 round 1): `strpos(lower(body_text), …)` scans the tenant's whole published corpus on every call. That's fine at M1 volume. Once a tenant passes about 10⁵ chunks, add a `pg_trgm` GIN index on `lower(body_text)`. A version whose filename *and* first-chunk body both match is labelled `body_phrase`; filename-first labelling must not collapse the other body hits of that version, so change it only with a test.
- **Tenant scope** ([#163](https://github.com/TerraOI/TerraOI/issues/163), FAQ-0011): every tenant-scoped RPC this packet adds takes `p_organisation_id uuid` **first** and begins with `perform public.set_tenant_scope(p_organisation_id);`, so it is `volatile`. Its TypeScript caller goes through `withTenantRpc` (T-101c). pgTAP pins the signature, the volatility, and a refusal for an organisation the caller is not a member of.

## Goal
Follow-up turns search well and obvious identifiers resolve immediately: a follow-up is rewritten into a
standalone query using only the authorized conversation history, exact record ids, provision numbers,
document titles and equipment models are matched deterministically **before** any vector search, and
both the original question and the condensed query are recorded for audit and evaluation.

## Owns (may edit)
- `src/platform/agents/condense.ts` (the F30 call over the `condense` chain), `src/platform/retrieval/`
  (query planning: exact lookup first, then hybrid when it misses or fills its page
  ([#639](https://github.com/TerraOI/TerraOI/issues/639)), except that a query with an `effectiveOn` date
  goes to hybrid only, [#638](https://github.com/TerraOI/TerraOI/issues/638); both variants recorded)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_exact_lookup.sql` if the deterministic matcher is a
  security-invoker RPC (`exact_lookup_v1`) — timestamp agreed in the daily sync; migrations are
  protected and merged migrations are never edited
- `supabase/tests/database/070_exact_lookup.test.sql`, `src/platform/retrieval/*.test.ts`,
  `src/platform/agents/*.test.ts`, `evals/retrieval/` condensation and identifier fixtures

## Must not edit
`src/contracts/`, `src/platform/chat/` (history loading F17 is Lane 1's call), `src/platform/gateway/`
(ask for a chain route through [COORDINATION.md §2](../../docs/COORDINATION.md)), `src/app/`,
merged migrations

## Contract
F30 `condenseQuery(authorizedHistory, followUp) -> standalone query`, fed **only** by F17 output and run
through the cheapest cleared entry of
[`ExpertDefinition.modelChains.condense`](../../src/contracts/expert-definition.ts);
[`ProgressEvent.searching.retrievalMode`](../../src/contracts/chat.ts) labels `hybrid` vs `lexical_only`;
the searched scope stays whatever [`ChatRequest`](../../src/contracts/chat.ts) and `TenantContext` allow,
and the plan passes it unchanged to `search_corpus_v1` from [T-114](./T-114-search-corpus.md).
Condensation is a **search rewrite**, never a source of facts and never an input to composition (plan
§8.1 step 5 keeps the original question for that).

## Acceptance tests (write first)
- [x] positive: `src/platform/agents/condense.test.ts` — "and the 120 m one?" becomes a standalone
      query naming the previous subject, and both query strings are persisted on the plan result (**PR-3**)
- [x] positive: `supabase/tests/database/070_exact_lookup.test.sql` — a provision number, equipment model
      or exact document title returns its chunk with locator before any vector search runs
      (**PR-1**; Recall@10 regression stays with the hybrid harness)
- [x] negative: condensation may use only history the caller is authorized to see — a turn from another
      user or a withheld source cannot enter the rewrite, and the rewrite cannot introduce a project or
      collection outside `TenantContext.permittedProjectIds` (**PR-3**)
- [x] negative: an identifier belonging to another tenant matches nothing at all (no row, no existence
      signal), and exact lookup runs under the same RLS and publication filters as hybrid search
      (**PR-1**)
- [x] failure: the `condense` chain is unavailable or times out → search proceeds with the raw question
      plus the last user turn, and the run records that condensation was skipped (**PR-3**)
- [x] failure: condensed output that is empty, oversized, or adds an entity absent from the history is
      discarded in favor of the raw question; no exact match falls through to hybrid, not a dead end (**PR-3**)

## Done evidence
`pnpm db:test` when the lookup RPC lands, `pnpm verify`; staging: in one conversation ask a question and
then anaphoric follow-ups, show both query strings and the chosen lane in the run diagnostics, and show
a provision number resolving to the right page while the same id on company2 returns nothing.

## Out of scope
Reranking, Auto multi-expert routing and `routeExpert` (T-311), live tools for current operational state
(TOI-07/TOI-10, deferred), query-cache layers (need an ADR, FAQ-0002), embedding-model changes or
shadow re-indexing (§8.3).
