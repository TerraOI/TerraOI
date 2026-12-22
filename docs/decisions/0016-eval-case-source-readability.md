# ADR-0016 Who may read an eval case: the source decides

Status: **proposed** · Date: 2026-12-22 · Deciders: supervisor (ruling owed on [#306](https://github.com/TerraOI/TerraOI/issues/306)); Lane 2 (T-312, proposal and implementation)
Plan refs: §4.3, §6.2, §14.1 (steps 1 and 3), §16; F08, F14, F34, F35; TOI-ADR-17
Related: [ADR-0010](0010-eval-case-format.md) (where a case names its source), [ADR-0014](0014-reader-access-to-cited-objects.md) (published versions only, one empty answer)

## Context

T-303 builds the review page on T-312's RPCs. #306 asks for two things `main` does not have:

1. **The reviewed content.** `list_eval_cases_v1` does not return `payload`, where ADR-0010 keeps the answer points, the expected source and the claim types.
2. **A source check.** Any `evals.review` holder reads every case in the tenant, by RPC and by selecting from `eval_cases`. That includes a case written from a Site A `client_confidential` document they may not open.

A case names its source in two places: `expectedEvidence[].sourceVersionId` once approved, and a `sourceVersionId:<uuid>` marker inside `expectedSource` in an F34 draft. Some cases name none.

## Options

**Reading the content**

- **A. Add `payload` to the list.** One call, but every list carries every case's full text, and the return shape changes for current callers.
- **B. A new `get_eval_case_review_v1` for one case (recommended).** The list keeps its shape. The page opens one case at a time.

**A case whose source was revoked or superseded**

- **C. Withhold it, as retrieval does (recommended, built).** One rule everywhere. Nobody can see the case until a new one names a current version.
- **D. Show it to people in the source's project, marked invalid, and refuse only the approval.** Reviewers can see what needs rework, but text derived from a revoked document stays readable after the revocation (F14).

**A case above `internal` that names no source**

- **E. Withhold it (built, the most restrictive reading).** Nothing says which project it belongs to.
- **F. Show it to every `evals.review` holder, as today.** The author's data class is then the only warning.

## Decision

Proposed: B, C and E.

1. **One predicate.** `eval_case_is_readable(case id)` is true only when every version the case names is published and passes `source_is_readable`, the T-214 rule retrieval uses. One unreadable, foreign or malformed reference withholds the case.
2. **It applies on every path.** The RLS policies on `eval_cases`, `eval_reviews` and `eval_results` use it, and so do the list, the detail read, the review and the export. A filter in the RPCs alone would leave the direct table read open.
3. **Cases with no expected source.** `public` and `internal` ones stay visible to every reviewer: must-refuse, clarification and missing-source cases belong here. Higher classes follow E.
4. **Pilot drafts** name no expected source, but their question and correction come from an answer. They follow the sources that answer cited, by the rule that withholds the answer itself (`source_version_is_readable`). This narrows the [#102](https://github.com/TerraOI/TerraOI/issues/102) ruling, which limits pilot rows to `evals.review` holders in the tenant.
5. **A withheld case looks absent.** `review_eval_case_v1` answers it with the same `42501` and message as an unknown id, for approve, edit and reject. The detail read returns no row.

## Consequences

- **Export and nightly.** Both run as a signed-in user, so they now cover only cases that user may read. An exporter outside Site A gets a shorter set, and the committed-case cross-check reports the missing ones as `no_approved_row`. A run whose cases are not all listed is not recorded (`case_uuid_unmapped`). Neither passes silently. The nightly's account must therefore belong to every project its cases cite.
- **Republishing a document withholds its cases** until they name the new version. No path rebinds a case today, because `edit` changes nothing ([#674](https://github.com/TerraOI/TerraOI/issues/674)).
- **Committed drafts.** 43 of the 114 files under `evals/*/drafts/` are above `internal` and name only `SYNTH-` fixtures: 17 answerable, 7 clarification, 14 must-refuse and 5 out-of-scope. Loaded as they are, nobody could review them. They need a real version id first. The two `restricted` ones were to be rejected at review anyway (ADR-0010).
- **Eval results** of a withheld case are hidden. Results still carry no data class of their own; that is [#603](https://github.com/TerraOI/TerraOI/issues/603) and is not decided here.
- **Known gaps, not closed here.** `record_eval_run_v1` accepts an approved case by id without this check, so a writer who already holds an id can learn that the case exists. `create_eval_case_draft_v1` reports a duplicate `case_key` even when the existing case is withheld. The F36 publish gate in [#709](https://github.com/TerraOI/TerraOI/pull/709) counts approvals without looking at the source.
- [#548](https://github.com/TerraOI/TerraOI/issues/548) (what the runner measures) is unaffected.

## What the supervisor must decide

1. Accept option B, the new detail read.
2. Revoked and superseded sources: C (withhold) or D (show, refuse approval)?
3. Sourceless cases above `internal`: E (withhold) or F (show to every reviewer)?
4. Pilot drafts: follow the rated answer's sources (point 4), or stay visible to every reviewer as #102 reads today?
5. The export: filtered by the exporter's own access (built), or a separate server path that sees every approved case? The second needs its own ADR (AGENTS.md §4.2).

## Alternatives considered

- **Filter in the RPCs only.** Rejected: `authenticated` can select from `eval_cases` directly.
- **Store the source version ids in a column.** It would be cleaner than reading the payload, but it needs a backfill and changes to both draft writers. It can follow without changing this decision.
- **Port `origin/terraoi/build`'s `decide_eval_case_v1`.** Not ported: its edit rules and conflict check are what #674 asks the supervisor to decide.
