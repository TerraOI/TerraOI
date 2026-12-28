# T-205 Document pages: upload and review

Lane: 1 · Week: 4 · Protected: no · Depends on: T-112, T-211, T-213 (the merged upload and review routes, and the list reads of [ADR-0019](../decisions/0019-document-page-reads.md))
Status: in progress (wyuinline)
Plan refs: §7.2 steps 1 and 7–8, §9.1, §17; F09, F10, F13

## Goal
A member with upload permission adds a document from the browser and sees where it is. A reviewer sees
what is waiting, reads the start of the text, and approves, rejects or publishes it. Packet opened for
[#554](https://github.com/TerraOI/TerraOI/issues/554).

## Owns (may edit)
- `src/app/(tenant)/knowledge/upload/`, `src/app/(tenant)/knowledge/review/`
- `src/components/knowledge/document-*`
- two links on `src/app/(tenant)/admin/page.tsx`

## Must not edit
`src/platform/knowledge/` and `src/app/api/knowledge/` (except the review file's route, `review-file.ts` and
`stored-file.ts`, #848; and the read of the published documents, #865), `src/contracts/` (except its generated types), merged migrations, the submission
components of T-302, the tenant shell's navigation (#658)

## Contract
Reads: `listUploadCollections`, `listReviewQueue`. Writes: `POST /api/knowledge/uploads`, a `PUT` of the
file to the signed address it returns, `POST …/uploads/:id/complete`, `GET …/uploads/:id`,
`POST /api/knowledge/review/decision`, `POST /api/knowledge/review/publish` and `POST /api/knowledge/review/revoke`.

## Acceptance tests (write first)
- [x] positive: a chosen file is checked, sent to the signed address with its checksum, and its state shown
- [x] positive: approving a version publishes it; one already approved offers only Publish
- [x] positive: a version with the low-confidence flag says so
- [x] negative: a member with no upload permission sees no form; one who may not review sees no queue
- [x] negative: the uploader in an independent collection cannot decide
- [x] failure: a refused file keeps its reason; a retry repeats no finished step; a failed publish after an
      approval says the document is approved and not published
- [x] file names and extracted text render as plain text
- [x] positive: a reviewer reads all of a waiting document's extracted text, page by page, before deciding (#848)
- [x] positive: the full-text reader names the pages that had low OCR confidence (#848)
- [x] negative: a refused read of the full text says so (#848)
- [x] positive: a reviewer opens the uploaded file of a waiting document in a new tab; other kinds of documents offer no
      file (#848, [ADR-0028](../decisions/0028-reviewer-opens-the-uploaded-file.md))
- [x] negative: everybody who may not open the file gets one answer, and the key is in no response or log line (#848)
- [x] positive and negative: the full-text reader says that text is missing, or may be, and where; for an uncut
      document it says nothing (#876)
- [x] positive: a reviewer revokes a published document after a confirmation that says what happens (#865)
- [x] negative: one click without the confirmation revokes nothing; a refused revoke leaves the document listed and
      says so (#865)

## Done evidence
Test output, and a browser check of both pages at phone and desktop width. On staging: upload one synthetic
PDF, approve it, ask about it and open its citation (waits on #396).

## Out of scope
Navigation links in the tenant shell (#658), opening the file before it is published, replacing
a document from the page ([#865](https://github.com/TerraOI/TerraOI/issues/865), option 2), reclassification
