# T-217 Source authority

Lane: 2 (PR-1, PR-2), 1 and 2 (PR-3, PR-4) · Week: 5 · Protected: yes (`supabase/`) · Depends on: T-114, T-213, T-216
Status: in progress (wyuinline)
Plan refs: §7.1, §7.2

## Goal
An answer can tell a company procedure from a vendor manual or a field note, because a reviewer said which one
the source is. Owner decision of 2026-12-24 on [#708](https://github.com/TerraOI/TerraOI/issues/708).

## Owns (may edit)
- `supabase/migrations/20261227050000_source_authority.sql` and the later migrations of this packet
- `supabase/tests/database/193_source_authority.test.sql`
- PR-2: `supabase/migrations/20261227090000_authority_search.sql`, `supabase/tests/database/195_authority_search.test.sql`,
  `src/platform/retrieval/` and `src/platform/chat/search.ts`, for the value and the filter
- PR-3: `supabase/migrations/20261228020000_review_authority.sql`, `supabase/tests/database/198_review_authority.test.sql`,
  and the review page (T-205) with its reads and routes, for the choice when approving
- PR-4: `supabase/migrations/20261228030000_published_sources.sql`, `supabase/tests/database/199_published_sources.test.sql`,
  `src/app/(tenant)/knowledge/review/published/` and `src/components/knowledge/document-published*`, for changing the
  value of a published document

## Must not edit
- `src/contracts/` without an ADR (generated types excepted). `Claim.authority` already carries the value.
- The ranking of either search function

## Contract
`set_source_authority_v1(organisation, version, authority)` returns true when the value changed.

- **Values:** `company_procedure`, `client_specification`, `vendor_manual`, `field_note`, `unclassified`, and
  `regulation` in the UAV service (`uav-compliance`) only.
- **Who:** anyone who may review the version. The first two values and `regulation` need a reviewer who did not
  upload it. `review_decision_v1` refuses that uploader as well, so such a source always has a second person (#8).
- **Notes and form submissions:** `field_note` or `unclassified`.
- **When:** while the version waits for review, and after it is published. A new version starts `unclassified`.
- **Record:** one `source_authority_changes` row for each change. No request role reads it yet.

The review card offers the values this reviewer may set (`authority_choices`). It sends a changed value to
`POST /api/knowledge/review/authority` before the approval, and an unchanged one not at all.

`search_corpus_v1` and `exact_lookup_v1` return the value as `o_authority`. `p_authority_filters` narrows
`search_corpus_v1`, like its service and collection filters. The planner skips the exact lookup for a filtered
question, because that lookup takes no filter. Nothing in the app sets a filter yet.

| DETAIL | SQLSTATE | Meaning |
|---|---|---|
| `needs_other_reviewer` | 42501 | the caller uploaded this version |
| `not_for_this_kind` | 22023 | a note or form submission cannot have this value |
| `not_for_this_service` | 22023 | `regulation` outside the UAV service |

## Acceptance tests (write first)
- [x] positive: a reviewer sets and later changes a value, with no new version or embedding (**PR-1**)
- [x] negative: a member, another tenant, a reviewer outside the project, and the uploader for a high value (**PR-1**)
- [x] negative: a note cannot become a company procedure; `regulation` is refused outside UAV (**PR-1**)
- [x] positive: an existing version reads `unclassified`; every change leaves a record (**PR-1**)
- [x] positive: a filter returns only matching passages, and an unknown filter value is refused (**PR-2**)
- [x] positive: the value reaches the answer's claim (**PR-2**)
- [x] positive: a reviewer chooses the value when approving (**PR-3**)
- [x] negative: the card offers exactly the values the setter accepts from this reviewer (**PR-3**)
- [x] positive: a reviewer changes the value of a published document (**PR-4**)
- [x] negative: the list shows no document that the reviewer cannot read (**PR-4**)

## Done evidence
Suite 193, and on staging: a document approved as a vendor manual, cited in an answer with that authority.

## Out of scope
Ranking by authority, and one source overriding another because of it. Each needs its own decision.
