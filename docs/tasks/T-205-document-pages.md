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
`src/platform/knowledge/`, `src/app/api/knowledge/`, `src/contracts/`, merged migrations, the submission
components of T-302, the tenant shell's navigation (#658)

## Contract
Reads: `listUploadCollections`, `listReviewQueue`. Writes: `POST /api/knowledge/uploads`, a `PUT` of the
file to the signed address it returns, `POST …/uploads/:id/complete`, `GET …/uploads/:id`,
`POST /api/knowledge/review/decision` and `POST /api/knowledge/review/publish`.

## Acceptance tests (write first)
- [ ] positive: a chosen file is checked, sent to the signed address with its checksum, and its state shown
- [ ] positive: approving a version publishes it; one already approved offers only Publish
- [ ] positive: a version with the low-confidence flag says so
- [ ] negative: a member with no upload permission sees no form; one who may not review sees no queue
- [ ] negative: the uploader in an independent collection cannot decide
- [ ] failure: a refused file keeps its reason; a retry repeats no finished step; a failed publish after an
      approval says the document is approved and not published
- [ ] file names and extracted text render as plain text

## Done evidence
Test output, and a browser check of both pages at phone and desktop width. On staging: upload one synthetic
PDF, approve it, ask about it and open its citation (waits on #396).

## Out of scope
Navigation links in the tenant shell (#658), opening the file before it is published, replacing or revoking
a document from the page, reclassification
