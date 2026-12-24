# ADR-0022 A reviewer's read of a waiting document's full extracted text

Status: **accepted** by the owner ([decision on #857](https://github.com/TerraOI/TerraOI/pull/857#issuecomment-8013726017), 2026-12-23) · Date: 2026-12-23 · Deciders: the repository owner; Lane 2 (T-213)
Plan refs: §4.3, §6.2, §7.2 steps 7–8, §17; F12, F13; [FAQ-0010](../FAQ.md), FAQ-0011, FAQ-0015, FAQ-0029
Related: [#848](https://github.com/TerraOI/TerraOI/issues/848), [ADR-0019](0019-document-page-reads.md), [ADR-0014](0014-reader-access-to-cited-objects.md)

## Context

ADR-0019 decision 6 shows a reviewer at most the first 4,000 characters of a waiting document. #848 requires that a reviewer can read all of the extracted text before deciding. Whether a reviewer may also open the uploaded file is undecided and is not decided here.

## Decision

1. **Add one read-only function,** `read_knowledge_review_text_v1(p_organisation_id uuid, p_source_version_id uuid, p_reading_page integer)`, in `20261223180000_knowledge_review_text.sql`, with a typed client in `src/platform/knowledge/review-text.ts` and the route `POST /api/knowledge/review/text`.

2. **Only a reviewer of that document reads it.** The function is `SECURITY DEFINER` and applies the review queue's own checks: active membership, `user_may_review_knowledge`, a version in `awaiting_review`, `source_version_is_readable` and `collection_is_readable`. `extraction_artifacts` stays closed to request roles. The uploader who may not decide in an independent collection may still read, as the queue already shows that person the start of the text.

3. **The text is the extracted text.** The current extract set of `extraction_artifacts` is read. With no extract artifacts, the passages are read; with no passages, the version's own `body_text`. Nothing is truncated. The uploaded file is not offered.

4. **The text is read page by page.** Consecutive units of one document page form one reading page. A new document page, or a reading page that already holds 12 units or would pass 12,000 characters, starts the next. A longer unit is returned whole.

5. **Low OCR confidence is per page.** A unit is low when its artifact, or any artifact of the version on the same page, carries `ocr_low_confidence` (#445). Every reading page returns the list of low-confidence reading pages. A flagged artifact of another set that names no page of the text shown is listed as unlocated.

6. **The returned text carries the highest data class** among the version and the units read.

## Consequences

- A reviewer can walk the whole extracted text before deciding.
- Opening the uploaded file remains undecided (#848).

## Alternatives considered

- **Widen the Storage read policy.** Not taken: undecided on #848.
- **Return every unit in one response.** Rejected: an artifact set may hold 2,000 units and 2,000,000 characters.
