# Knowledge lifecycle, jobs and forms

Schemas: [`ingestion-job.ts`](../../src/contracts/ingestion-job.ts),
[`form-template.ts`](../../src/contracts/form-template.ts),
[`answer.ts`](../../src/contracts/answer.ts) ·
Plan §6.2, §7.2, §7.5, §7.6, §13 · Functions F08–F16, F32, F33

## Source version state machine (F10–F14)

```text
received → validating → extracting → indexing → awaiting_review → published
                 ↘ quarantined  ↘ failed            ↘ superseded / revoked → deleting → deleted
```

Nothing writes `validating` or `extracting` today ([#781](https://github.com/TerraOI/TerraOI/issues/781)).
Capture writes `received`, and the version moves from `received` to `indexing` when
`job_api.write_chunks_v1` writes its chunks. The waiting state is read from the job, not from the
version: a scan waiting for the local box is an `extract` job `queued` for `local_box`, and a document
waiting for embeddings is an `index` job returned to `queued` with its reason in `last_error`. The
version's state alone cannot tell "not started" from "being extracted".

A version is moved to `failed` with the reason `processing_failed` when its processing has ended for good
([#643](https://github.com/TerraOI/TerraOI/issues/643), [#882](https://github.com/TerraOI/TerraOI/issues/882)): it has not
reached review, one of its jobs is `failed` or `cancelled`, and none is `queued`, `leased` or `running`. A trigger on
`ingestion_jobs` applies this whichever function ended the job. A collection holds one **live** copy of a file. A
`revoked`, `deleting`, `deleted`, `failed` or `quarantined` copy is dead: uploading the file again makes a new source
and version, and the old one does not change.

The database holds the state; a job message only asks a worker to run one stage. The employee
sees received / processing / needs review / ready / failed — never a claim that an upload
"taught" an agent (plan §7.2).

- **Capture** (F09/F10): server-issued object key, hash verified, immutable version row and the
  outbox event committed in the same transaction. A Word or Excel file with more than 16 MiB of XML and
  relationship parts is refused here as `text_too_large` ([ADR-0026](../decisions/0026-extraction-memory-limits.md)).
- **Extract** (F12/F32): digital PDF text layer, DOCX and XLSX run in the bounded
  cloud worker; scans, images and PDFs that fail the text-layer quality check go to the local-box
  pull worker. Locators (page/section/table/row) and OCR confidence are metadata, and a failed
  parse is visible, not an empty "successful" source.
- **A submitted form or an approved note has no extract job** ([#535](https://github.com/TerraOI/TerraOI/issues/535)): its text is on the version
  since capture. The outbox dispatch queues one `index` job for it, at the active `corpus` generation, and the
  job reads that text as one artifact with an empty locator. It then stops at `awaiting_review` like any
  other version. A note in an `auto_publish` collection, at `public` or `internal` class, is published instead.
- **Index** (§12.4): the pinned `EmbeddingIndex` generation only. Metadata-only ACL changes
  change visibility immediately without re-embedding.
- **Publish** (F13): atomic activation of a complete version once policy and reviewer checks pass.
  **Revoke** (F14): new retrieval is blocked by database state within 60 seconds, and derived
  answers, summaries and caches are marked for revalidation (F27).

## Jobs carry scope, not authority

`IngestionJobPayload` is `.strict()` and never contains object URLs, tokens or keys. The worker
presents its credential **digest** on every call; `job_api.object_ref_for_lease_v2` returns the
object **key** and the recorded `content_hash` of the version the lease points at, under the same
compare as every mutating call. The worker hashes the bytes it reads and aborts with
`content_hash_mismatch` before parsing if they are not the ones that were checked (#613). The
short-lived URL (60 s) is minted by the extraction deployment from that key under
[ADR-0011](../decisions/0011-object-bytes-for-the-extraction-workers.md) (F32). Every worker call
re-reads the job row and re-checks lease, tenant, executor, source version and expected stage, so a
replayed or stale message cannot process another tenant's object or resurrect a revoked source.

- The stage idempotency key is `(org, source, version, stage, parser/index generation)` (§7.5),
  and `attempt` is **not** part of it (issue #16 N3): a fresh key per retry would re-enqueue a
  stage that already ran and defeat the deduplication that at-least-once Cloudflare Queues needs.
  `attempt` is consumer bookkeeping — lease, backoff, observability — and the unique stage key on
  `ingestion_jobs` (`20261105070000_knowledge_core.sql:398`) leaves it out for exactly that reason.
  Attempt history is not modelled as rows in M1. Retries increment `attempt` in place, and lease
  state lives on the job row (#68).
- A lease carries a **fence** (`ingestion_jobs.lease_fence`, bumped by a lease, by an expired-lease
  reclaim and by a retarget). Every mutating statement matches the fence the worker was issued **and**
  the server-side expiry, so neither a re-leased nor an abandoned holder can write (ADR-0005 §3).
- Bounded retries and the reconciler (§7.5): an expired lease is reclaimed inline by the next lease
  call for that tenant and executor; a job that has used its `max_attempts` leases moves to `failed`
  with `last_error = 'retries_exhausted'` — a state, never a deletion — and `job_api.reconciler_findings`
  lists stuck jobs, recent failures and versions with no job row (#99). The cap counts per executor: a
  retarget sets `attempt` back to 1, so the local box gets its own five leases (#675).
- An `index` job whose pinned embedding route is unavailable goes back to `queued` with
  `last_error = 'embedding_route_unavailable'`. It is held for five minutes through its lease pair and
  does not use up an attempt, so an outage never fails or cancels it (#552). An outage is: the provider
  switched off or its switch unreadable, a connection failure, 429, 5xx, 401/403/404, an index row that
  does not match, or a budget ledger that cannot be reached (#703).
  **A budget that refuses this organization is not an outage** (#819): the job goes back with
  `last_error = 'embedding_budget_refused'`, uses no attempt and is held for one hour. It never fails by
  itself. `budget_refused_since` keeps the time of the first refusal, and
  `ops_metrics.embedding_budget_wait` shows the operator how many wait and how long.
  Any other embedding failure may be the document's own: the job is held the same way
  with `last_error = 'embedding_failed'`, uses up the attempt, and ends as `retries_exhausted`.
  **An outage gives the attempt back only when the try left nothing booked in the budget** (#703 E2,
  owner 2026-12-22). A try that left spend booked (a 5xx, a connection cut after the request was sent,
  or any outage after an earlier batch of the document was paid for) goes back with
  `last_error = 'embedding_provider_error'`, uses up the attempt, and is held longer each time: 15
  minutes, 1 hour, 4 hours, 12 hours. The fifth such try ends the job as `retries_exhausted`. One
  document therefore books at most 15 times its own one-time cost (5 tries, each batch sent at most 3
  times), whatever the failures.
  Jobs are leased in the order they became available: creation time, or the end of the hold for a
  released job, so released jobs cannot keep a newer one waiting indefinitely.
- Retargeting an `extract` job from the cloud worker to the box is **the cloud worker's** decision,
  made from a live lease on its own job and with a named reason code; the box never retargets, and
  nothing can move a job back to `cloud_worker` (#66, #134). Extracted text with page/section/table
  locators lands in `extraction_artifacts`, never in a version's `body_text` (#51).
- The member who began an upload can read where it is: `GET /api/knowledge/uploads/:uploadId` over
  `knowledge_upload_status_v1` returns the version state, and the label "Queued for OCR" while the
  current extract job is queued for the box and the version has not moved past extraction. The label
  comes from the job, so it shows whether the version is in `received`, `validating` or `extracting`
  (#781). It says the job is waiting, not whether the box is
  running. Every other caller, and an upload that is unfinished or no longer readable, gets one
  not-found answer. So does a file refused at upload (quarantined or failed before capture), because it
  never became a version: only the `complete` response carries that reason, so an upload page must keep
  it and must not read this 404 as "still processing".
- A reviewer reads what waits through `list_knowledge_review_queue_v5`, which also says when an identical file
  was rejected or revoked before, in a collection they can read (#643), and when text or other content of the
  file is or may be missing (#971), and when its text includes hidden spreadsheet cells (#463), and which authority the version has and may be given
  (#708), and an uploader reads where they
  may upload through `list_upload_collections_v1` ([ADR-0019](../decisions/0019-document-page-reads.md)).
  Approve and publish are two calls: an approved version stays in the queue until it is published.
- A version never replaces an equal or newer one, on the worker path or the reviewer path. The reviewer path
  refuses both the approval and the publish with `22023` and DETAIL `newer_version`; the version can still
  be rejected. Both paths write `knowledge.source_version.published` in the publishing transaction. A
  reviewer's event has `policy: "reviewer_publish"`
  ([#631](https://github.com/TerraOI/TerraOI/issues/631); 050 54-66).
- `executor: local_box` is valid **only** for `extract`: inference and OCR are separate
  processes on the box, and OCR load must not starve chat (§13).
- `dataClass: restricted` cannot be enqueued in M1 (§12.4). Lifting that needs an ADR.
- Raising a collection's class raises its queued, leased and running jobs in the same transaction, and
  aborts none. A lease, a completion and the next stage use the higher class of the job and its version
  (#536).
- A raise while an `index` job is being embedded does not cancel the job (#941). `write_chunks_v1` refuses
  the chunks, whose class is now too low, with SQLSTATE `TR001` and stores nothing. The worker returns the
  job to `queued` with `last_error = 'class_raised'`. It is held for five minutes and the attempt stays
  used, so the job can still end as `retries_exhausted`. The next try reads the new class and embeds again
  only if an active index is cleared for it; otherwise it writes the text without vectors. Every other
  refusal of the chunk set still ends the job as `quality_failed`.
- Workers hold no database credentials and no employee session; they use job-scoped server
  interfaces (§13).

## Forms (F33, TOI-ADR-16)

A `FormTemplate` is a versioned JSON Schema plus whitelisted field hints (`order`, `placeholder`,
`helpText`, `unit`). The schema rejects unknown top-level keys (`customCss`, `stylesheetUrl`,
`onSubmitUrl`) and refuses any template whose schema or hints contain handler keys,
`$ref`, script/style/html markers or remote/data URLs — a template is untrusted content with a
path into retrieval, and its values become citable `form_field` evidence
(`submissionId` + `fieldPath` + `templateVersion`) in an `Answer`.

Submissions are immutable; a correction is a new submission linked to the old one, and
publication follows the collection's review policy (§7.2 step 7). M1 ships two to three
platform-seeded templates, at least one per expert, with no form designer and no conditional
logic beyond JSON Schema (§15.0).
