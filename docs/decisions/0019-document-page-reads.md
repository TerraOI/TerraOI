# ADR-0019 Scoped reads for the document pages

Status: **accepted** · Date: 2026-12-23, accepted 2026-12-23 · Deciders: the repository owner ([ruling on #554](https://github.com/TerraOI/TerraOI/issues/554#issuecomment-8004799000)); Lane 2 (T-213)
Plan refs: §4.3, §6.2, §7.2 steps 1 and 7, §17; F09, F13; [FAQ-0010](../FAQ.md), FAQ-0011, FAQ-0015, FAQ-0029
Related: [#554](https://github.com/TerraOI/TerraOI/issues/554), [#445](https://github.com/TerraOI/TerraOI/issues/445)

## Context

The upload and review routes exist, and no page calls them. A page cannot be built on them alone: nothing tells it which collections a member may upload into, or which documents wait for review.

#554 asks who builds this. The owner took its option 1 on 2026-12-23 ([ruling on #554](https://github.com/TerraOI/TerraOI/issues/554#issuecomment-8004799000)): a scoped list read under T-213, and the two pages as Lane 1 work ([T-205](../tasks/T-205-document-pages.md)).

## Decision

1. **Add two read-only functions** in `20261223150000_knowledge_page_reads.sql`, with typed clients in `src/platform/knowledge/document-lists.ts`. `src/contracts/` changes only in the generated `database.types.ts`.

   | Function | Rows | Refusal |
   |---|---|---|
   | `list_upload_collections_v1` | collections the caller may upload into and can read | `28000`; empty for a member with no upload permission |
   | `list_knowledge_review_queue_v1` | versions in `awaiting_review` that the caller can read, oldest first, at most 50 | `28000`; `42501` for a member who may not review |

2. **Both are `SECURITY DEFINER`.** They call the merged permission helpers, which no request role may execute, instead of copying their rules. The queue also needs one fact from `extraction_artifacts`, which no request role can read. It returns that as one boolean, so the table stays closed. Because RLS does not filter a definer body, each function checks organisation, membership, permission and audience itself, and `053` tests each check.

3. **The queue shows the low-confidence flag** (#445 part (a)), with the same test that holds such a version back from auto-publishing.

4. **An approved version stays in the queue until it is published.** Approve and publish are two calls, and nothing retries the second. Without this, a failed publish would leave a document approved, unpublished and invisible.

5. **`may_decide` is false for the uploader** in a collection that requires an independent reviewer (#8). `review_decision_v1` still decides; the flag only lets the page say so before the click.

6. **The reviewer reads the start of the extracted text,** at most 4,000 characters from the first five passages, with the total number of passages. Those passages are what retrieval would serve. The uploaded file is not offered: the Storage reader policy (ADR-0014) covers published versions only, and widening it is a separate decision.

## Consequences

- A reviewer of a long document decides on its beginning. The owner accepted that for now; reading the whole text before approval is [#848](https://github.com/TerraOI/TerraOI/issues/848), needed before real customers use the review page. Opening the uploaded file is still a separate decision.
- The uploader is not named, because no read returns a member's name to a reviewer.
- `restricted` cannot appear: M1 does not ingest it.

## Alternatives considered

- **`SECURITY INVOKER` with a read grant on `extraction_artifacts`.** Rejected: it opens every page of extracted text, and OCR scores, to every member who can read the document, to deliver one flag.
- **Reuse `knowledge_submission_audiences_v1` for the upload list.** Rejected: it returns collections the caller can read, so the page would offer destinations that the upload then refuses.
- **Return an empty queue to a member who may not review,** as ADR-0017 does. Rejected here: the page could not tell "nothing waiting" from "not allowed".

## Amendment (2026-12-25, [#643](https://github.com/TerraOI/TerraOI/issues/643)): the queue names an earlier identical file

Owner decision (2026-12-23): a dead copy no longer blocks a new upload, and the reviewer sees that an identical file was revoked or rejected before, and when. `list_knowledge_review_queue_v2` returns v1's rows with `earlier_outcome`, `earlier_at` and `earlier_collection_name`. It reports the latest such file in any collection of the tenant that the reviewer can read. A copy they cannot read is not mentioned, and neither is one that only failed in processing. The reason for the rejection and the reviewer's name are not returned. v1 stays, because v2 calls it.

## Amendment (2026-12-26, [#971](https://github.com/TerraOI/TerraOI/issues/971)): the queue says that text is missing

Owner decision (2026-12-25): the review card says that text is missing, or may be missing, before the approve button. Approval is not blocked. `list_knowledge_review_queue_v3` returns v2's rows with two more columns:

- **`text_missing`** is `certain`, `possible` or null, by the rule of the full-text read ([ADR-0022](0022-review-full-text.md) decision 8).
- **`content_may_be_missing`** is true when the current extract carries another note that can mean content was left out. The card then shows one general line and does not name the note. The notes are `text_outside_paragraph_dropped`, `alternate_content_text_differs` and, since 2026-12-28, `equation_dropped` and `symbol_unreadable` (DOCX; [#1120](https://github.com/TerraOI/TerraOI/issues/1120)), since 2026-12-29 `merged_cell_text_dropped` (DOCX) and `number_format_text_dropped` (XLSX; [#1133](https://github.com/TerraOI/TerraOI/issues/1133)), and `cdata_cap_reached`, `unclosed_element`, `unreadable_cell_ref`, `shared_string_missing`, `formula_error_cell`, `sheet_part_refused`, `sheet_part_missing`, `chartsheet_skipped`, `dialogsheet_skipped` and `non_worksheet_sheet_skipped` (XLSX).

v2 stays, because v3 calls it and the deployed page refuses a column it does not know.

## Amendment (2026-12-27, [#463](https://github.com/TerraOI/TerraOI/issues/463)): the queue says that a document includes hidden cells

Owner decision (2026-12-24): hidden spreadsheet cells are extracted and marked, and the review page shows the mark beside the text. `list_knowledge_review_queue_v4` returns v3's rows with `includes_hidden`, true when any unit of the current text holds a hidden cell. It covers the whole document, not only the start of the text on the card, because a reviewer can approve without opening the full text. The full text shows which units ([ADR-0022](0022-review-full-text.md) decision 9). Approval is not blocked. v3 stays, because v4 calls it.

## Amendment (2026-12-28, [#708](https://github.com/TerraOI/TerraOI/issues/708)): the queue says what kind of source a document is

Owner decision (2026-12-24): a reviewer says how authoritative a source is, when approving it. `list_knowledge_review_queue_v5` returns v4's rows with `authority` and `authority_choices`, the values this reviewer may set, so the page repeats no rule. `set_source_authority_v1` decides again on the write. `may_decide` is now also false for the uploader of a version whose authority needs another reviewer, because `review_decision_v1` refuses that person. v4 stays, because v5 calls it.

`list_published_sources_v1` lists the published versions this reviewer can read, newest first, 50 at a time, with the same two columns, so the value can change later. It is its own page and its own read, so the queue does not get slower. `list_published_sources_v2` adds the document's id, because a reviewer can also revoke a document on that page ([#865](https://github.com/TerraOI/TerraOI/issues/865)) and `revoke_source_v1` takes that id. v1 stays, because v2 calls it.
