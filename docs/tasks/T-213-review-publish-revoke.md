# T-213 Review queue, publication policy, revoke and derived-output invalidation

Lane: 2 · Week: 2 · Protected: yes (`supabase/migrations/`, `src/app/api/knowledge/`) · Depends on: T-104, T-111, T-112, T-113, T-114 · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; #318, #351 (review route wiring), #352, #361, #373, #378, #400, #839, #857 (full text for reviewers, #848), #933 (a capture that meets a raise, #672), #937 (a raise covers the open jobs, #536), #942 (revoke's lock order, #688) and #961 (a raise skips revoked versions, #943) merged; staging evidence owed (T-004 §20.8); work before the wyu610 period also by wyuinline) — **PR-1** [#267](https://github.com/TerraOI/TerraOI/pull/267) SQL + `050`; **PR-2** [#268](https://github.com/TerraOI/TerraOI/pull/268) review API; **PR-3** [#271](https://github.com/TerraOI/TerraOI/pull/271) `review_reclass_v1` (#21); **PR-4** [#280](https://github.com/TerraOI/TerraOI/pull/280) reclass HTTP + `withTenantRpc` client (no derived-output invalidation; T-104's #178 has merged); **PR-5** the [#555](https://github.com/TerraOI/TerraOI/issues/555) read-time withhold of the whole answer
Plan refs: §7.2 steps 7–9, §7.5 (revocation within 60 s), §6.2, §16 (tenant/source ACL row); F13, F14, F27

## Supervisor rulings to apply (2026-12-23, reads)
[#601 ruling](https://github.com/TerraOI/TerraOI/issues/601#issuecomment-8005896403): ordinary members may not read knowledge that is not published.
- Members read `published` and `superseded` versions only. People with `knowledge.review` or `knowledge.admin` also read what waits for review or was rejected.
- `source_version_is_readable` stays unchanged, because chat citations depend on it.
- An uploader still sees the status of their own upload.

[#602 rulings](https://github.com/TerraOI/TerraOI/issues/602) (2026-12-23 and [2026-12-24](https://github.com/TerraOI/TerraOI/pull/894)): review decisions follow their version, and the outbox is closed.
- A member reads a review decision only when they may read the content of its version. Decisions of projects they cannot read stay hidden.
- **Ordinary members may not read why a document was rejected.** Only people who may review it see its decision and reason. The reason is also in `source_versions.failure_note`, so no request role can select that column. The uploader still sees that the upload failed.
- Members may not read `outbox_events` at all.

## Supervisor rulings to apply (2026-12-23)
[#555 ruling](https://github.com/TerraOI/TerraOI/issues/555). It supersedes anything below that disagrees.
- **The whole answer is withheld** when a source it cites is revoked, or when the reader loses access to that source.
- **"Marked for revalidation" is met at read time for M1.** Revoking a source writes no mark on derived rows; that can follow later. The withhold therefore has to cover every way to read the answer: `agent_runs.answer_json`, the `messages` policy, every `agent_run_evidence` row of the answer and `bodyText` in `chat_load_conversation_v1`.
- **Deploy order of `20261224020000_withhold_revoked_answer.sql`** ([#890](https://github.com/TerraOI/TerraOI/pull/890)): the pipeline applies the migration first and deploys the Workers after it. The header of that file says the opposite, and a merged migration cannot be edited. Until the Workers are deployed, the old reader refuses to load any conversation that holds a withheld answer. It fails closed and shows no withheld text; the supervisor accepted this gap in the #890 review (N1).

[#672 ruling](https://github.com/TerraOI/TerraOI/issues/672) (2026-12-23): `register_source_version_v1` and `submit_form_v1` read the collection `for share`, so a capture that meets `review_reclass_v1` waits and then stores the raised class. Approved notes take their collection's class ([#537](https://github.com/TerraOI/TerraOI/issues/537), see [T-302b](./T-302b-knowledge-submissions.md)).

[#536 ruling](https://github.com/TerraOI/TerraOI/issues/536) (2026-12-23), with [T-211](T-211-ocr-worker.md): a raise covers the open jobs too.
- `review_reclass_v1` raises queued, leased and running jobs, and locks them before the versions. It aborts none: `cancelled` is final.
- `complete_parse_job_v1`, `dispatch_outbox_v1` and `lease_parse_job_v1` use the higher class of the job and its version.

[#941 ruling](https://github.com/TerraOI/TerraOI/issues/941) (2026-12-25), with [T-211](T-211-ocr-worker.md) and [T-113](T-113-chunk-embed-publish.md): a raise during embedding sends the index job back instead of cancelling it.
- `write_chunks_v1` refuses this one case with `TR001`. Every other refusal of the chunks still ends as `quality_failed`.
- The worker releases the job as `class_raised`, which uses up the attempt. The next try reads the new class.

[#631 ruling](https://github.com/TerraOI/TerraOI/issues/631) (2026-12-23): a reviewer cannot approve or publish a version that is not newer than the current one.
- The reviewer sees "A newer version is already published." and can still reject it. The older version is not marked `superseded`.
- A reviewer publish writes `knowledge.source_version.published` with `policy: "reviewer_publish"`. Publishing the current version again writes none.

[#688 ruling](https://github.com/TerraOI/TerraOI/issues/688) (2026-12-23): `revoke_source_v1` takes its locks in the workers' order.
- It checks the permission and the project audience without a lock. Then it locks the open jobs in id order, the source and the versions, and checks the source's state and the audience again.
- The request path runs a revoke once more on `40P01` only. If the retry fails too, the reviewer is told that the source was not revoked.

[#943 ruling](https://github.com/TerraOI/TerraOI/issues/943) (2026-12-25): a raise leaves revoked versions as they are.
- `review_reclass_v1` skips a revoked version and its jobs, chunks, artifacts and vectors. Every other version is raised, one in `deleting` or `deleted` included.
- `source_versions_no_resurrection` does not change.

[#938 ruling](https://github.com/TerraOI/TerraOI/issues/938) (2026-12-25), part (b): a raise also raises the stored answers that cite a raised version.
- `review_reclass_v1` raises the run, `dataClass` in its answer and its row in `messages`, in the same transaction. It never lowers one. `answers_raised` in the audit row counts them.
- A revoked version raises no answer. An answer that cites one stays withheld (#555).
- `chat_complete_run_v1` reads the cited collections `for share`, so an answer that meets a raise is stored with the new class.
- Not changed: the class on `agent_run_evidence` and in the run audit, which record the delivery, and answers from raises made before `20261225180000`.

## Supervisor rulings to apply (2026-12-05)
- **Low OCR confidence** ([#445 ruling](https://github.com/TerraOI/TerraOI/issues/445), [FAQ-0029](../FAQ.md)): (a) the review queue shows "low OCR confidence" on a version with any `ocr_low_confidence` artifact; (b) such a version **never auto-publishes**, whatever the collection policy: it waits for a human reviewer. (b) is one migration in the review-publish path, timestamped after every migration on `main` and in the open queue, with pgTAP: a low-confidence version is held for review, and the same version without the note still auto-publishes where policy allows (plan §17, low-confidence publication tests).

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Reclass** ([#21](https://github.com/TerraOI/TerraOI/issues/21)): `review_reclass_v1` raises a collection and every descendant below the new class in one transaction with one audit row; pgTAP for the cascade, never-below-collection, refused `restricted` and tenant-wide `client_confidential` raises, another tenant refused, and E2 vector removal.
- **`policy_revision`** ([#98](https://github.com/TerraOI/TerraOI/issues/98)): attach T-202's `bump_policy_revision()` to publish and revoke; assert the move in `050`.
- **Tenant scope** ([#163](https://github.com/TerraOI/TerraOI/issues/163), FAQ-0011): every tenant-scoped RPC this packet adds takes `p_organisation_id uuid` **first** and begins with `perform public.set_tenant_scope(p_organisation_id);`, so it is `volatile`. Its TypeScript caller goes through `withTenantRpc` (T-101c). pgTAP pins the signature, the volatility, and a refusal for an organisation the caller is not a member of.

## Goal
Knowledge becomes publishable under policy instead of automatically: versions that need a human wait in
a review queue, an independent reviewer can be required and checked against who actually uploaded the
source, publication activates a complete version atomically, and a revoke stops new retrieval within
60 seconds and marks every derived answer, summary and cache entry for revalidation.

## Owns (may edit)
- `src/platform/knowledge/` (publication policy, review queue, publish, revoke, invalidation)
- `src/app/api/knowledge/review/` — Lane 2 owns this route folder ([FAQ-0005](../../docs/FAQ.md)), so
  this is ordinary Lane 2 work; the queue **page** is Lane 1 (`src/components/knowledge/`, [T-205](T-205-document-pages.md))
- one migration `supabase/migrations/YYYYMMDDHHMMSS_review_publish.sql`: collection publication-policy
  columns including `review_independent`, and the review-queue table — timestamp agreed in the daily
  sync; migrations are protected, merged migrations are never edited
- `supabase/tests/database/050_review_publish.test.sql`, `src/platform/knowledge/*.test.ts`
- [#848](https://github.com/TerraOI/TerraOI/issues/848): a reviewer reads a waiting document's full extracted text. Migration `20261223180000_knowledge_review_text.sql`, pgTAP slot `124`, ADR-0022. The page is [T-205](T-205-document-pages.md) / [#862](https://github.com/TerraOI/TerraOI/pull/862). A reviewer also opens the uploaded file: `20261227000000_review_file_open.sql`, slot `189`, [ADR-0028](../decisions/0028-reviewer-opens-the-uploaded-file.md). The route and the button follow in T-205.

## Must not edit
`src/contracts/`, merged migrations, `src/platform/chat/` and the chat tables created by
[T-104](./T-104-chat-skeleton.md) (Lane 1 consumes the events this packet emits), the search SQL of
T-114 beyond the state filters this migration owns

## Contract
F13 `publishKnowledgeVersion` → `publish_knowledge_version_v1`; F14 `revokeSource` → `revoke_source_v1`;
`review_decision_v1` (approve or reject, actor and reason). The state set is fixed in
[docs/contracts/knowledge-and-jobs.md](../../docs/contracts/knowledge-and-jobs.md):
`awaiting_review → published`, plus `superseded / revoked → deleting → deleted`.
**Independence, per #8:** `review_independent` defaults to on for `client_confidential` collections and
for requirement/authority sources, and the RPC compares the reviewer against the **server-set
`uploaded_by`** written by `register_source_version_v1` (#13(1)), never a client-supplied author.
**PR-1 implements the collection half only.** `knowledge_sources.kind` has no requirement/authority
value today (`upload | note | form_submission | connector`), so there is nothing to key the
source half on. It moves to the authority-taxonomy slice that adds that marker (a follow-up named in
the box below); until then, mark a collection `review_independent` to cover such sources.
**Who reviews** (owner ruling on #267, [FAQ-0015](../FAQ.md)): `knowledge.review` at write or above, or
`knowledge.admin` at admin, for review, publish and revoke alike; `knowledge.write` is capture only
(FAQ-0006). Every caller must also be in the collection's audience (project member when it is
project-bound). Concurrent publishes serialize on the source row (`FOR UPDATE`, the same lock the
worker switch in `chunk_publish` takes). A partial unique index on published versions is **not** used:
that switch marks the target before the prior in one statement, and a non-deferrable index would
reject it mid-statement.
Derived-output invalidation reads the `data_class` and source-version dependency ids T-104 stores
([`maxDataClass`](../../src/contracts/data-class.ts)), keeping each derived row at its inherited class.

## Acceptance tests (write first)
- [x] positive: `supabase/tests/database/050_review_publish.test.sql` — an approving reviewer switches
      the active pointer in one transaction, the prior version becomes `superseded`, and the
      published+active retrieval predicate excludes revoked rows (**PR-1**)
- [x] positive: a low-risk internal note auto-publishes where the collection policy allows (**PR-1**;
      requirement/authority SOP path stays for a later authority-taxonomy slice)
- [x] negative: with `review_independent` on, the uploader's own `review_decision_v1` is refused, and so
      is a company2 actor, a `knowledge.write`-only contributor, or a reviewer outside the project (**PR-1**)
- [x] negative: requirement/authority sources default to independent review
      ([T-217](./T-217-source-authority.md) PR-1, #708: `193_source_authority.test.sql`)
- [x] negative: after `revoke_source_v1` the published+active predicate returns zero for that version;
      in-flight jobs are failed closed (**PR-1**)
- [x] negative: each affected derived row (T-104's messages/answers and their dependency ids) is marked
      for revalidation and keeps the **highest** data class it inherited before the revoke
      — the mark is made at read time (#555 ruling above): 129: 17-20 (`:447`-`:470`); every stored answer, run and quote
      keeps its class after all its sources are revoked 129: 15c (`:429`), 20a (`:484`)
- [x] failure: a duplicate review decision is a no-op; publishing a version whose embedding is incomplete
      is refused (**PR-1**)
- [x] positive: `src/platform/knowledge/review-rpc*.test.ts` + `review-handlers.test.ts` — `withTenantRpc`
      carries the context org only; loopback proves the user bearer and no privileged canary; handlers
      refuse origin mismatch / missing session and never take org from the body (**PR-2**)
- [x] positive: `051_review_reclass.test.sql` — cascade raises collection, versions and chunks; audit
      row records counts; E2 index without the new class loses its vectors (**PR-3** / #21)
- [x] negative: raise to `restricted` and tenant-wide raise to `client_confidential` refused; another
      tenant refused; lowering refused (**PR-3** / #21)
- [x] positive: reclass HTTP client + handlers — `reclassCollection` / `review_reclass_v1` through
      `withTenantRpc`; restricted refused at the client with the SQL message; handlers refuse origin
      mismatch / missing session and never take org from the body (**PR-4**)
- [x] positive: `135_capture_class_race.test.sql`: with two database sessions, an upload and a form that meet a
      raise wait for it and store the raised class, and the upload's job carries it (#672, [#933](https://github.com/TerraOI/TerraOI/pull/933))
- [x] positive: `136_open_job_class.test.sql`: after a raise, a queued extract job, a leased extract job and a queued
      index job complete at the new class; `137_open_job_class_race.test.sql`: with two database sessions, a raise
      beside a dispatch, a chunk write and a lease call misses no job and causes no deadlock (#536, [#937](https://github.com/TerraOI/TerraOI/pull/937))
- [x] positive: `140_revoke_lock_order.test.sql`: with two database sessions, a revoke beside a chunk write, a publish and
      a raise causes no deadlock and the source ends revoked; a reviewer outside the project waits for no lock (#688,
      [#942](https://github.com/TerraOI/TerraOI/pull/942))
- [x] positive and negative: `165_raise_stored_answers.test.sql`: a raise lifts the answers that cite a raised document and no others,
      never lowers one, and changes nothing else in them; `166_raise_during_answer.test.sql`: with two database
      sessions, an answer that meets a raise is stored with the raised class ([#938](https://github.com/TerraOI/TerraOI/issues/938))
- [x] positive and negative: `141_same_file_race.test.sql`: when two people upload the same file at once, the second gets
      the first one's version as already uploaded, and is refused with `42501` if it may not read the collection
      ([#940](https://github.com/TerraOI/TerraOI/issues/940), [#944](https://github.com/TerraOI/TerraOI/pull/944))
- [x] positive: `144_raise_skips_revoked.test.sql`: a collection with a revoked document is raised, and only that document
      keeps its class; `145_raise_during_revoke.test.sql`: with two database sessions, a revoke commits while the raise
      waits, and the raise succeeds (#943, [#961](https://github.com/TerraOI/TerraOI/pull/961))
- [x] positive and negative: `146_raise_releases_index.test.sql` and `workers/index-pull.test.ts`: after a raise during
      embedding, the next try indexes the document at the new class, a class that may not be embedded stores no vectors,
      attempts stay limited, and other refusals keep their code; `147_raise_during_index_write.test.sql`: with two
      database sessions, a write that waits for the raise gets the same answer ([#941](https://github.com/TerraOI/TerraOI/issues/941))
- [x] positive: a reviewer reads a waiting document's full extracted text, page by page ([#848](https://github.com/TerraOI/TerraOI/issues/848), [#857](https://github.com/TerraOI/TerraOI/pull/857), slot `124`)
      — 124: 13-15 (`:220`-`:225`, every page, in order), 28-29 (`:263`, `:266`, nothing cut); refused to everyone
      else 124: 6-12 (`:198`-`:216`)
- [x] positive and negative: `189_review_file_open.test.sql`: a reviewer opens a waiting file and leaves one record; another
      tenant, another project, a suspended member and a member without review permission get nothing; it ends after a
      rejection; an ordinary member still cannot read a waiting file ([#848](https://github.com/TerraOI/TerraOI/issues/848))
- [x] positive and negative: `149_review_text_cuts.test.sql`: the full-text read names where text was cut or may have
      been, names nothing for an uncut document, and is refused to the same people as before ([#876](https://github.com/TerraOI/TerraOI/issues/876))
- [x] positive and negative: `173_review_missing_text.test.sql`: the review queue says that text or other content is or may
      be missing, agrees with the full-text read on every document, says nothing for a complete one, and is refused to
      the same people as before ([#971](https://github.com/TerraOI/TerraOI/issues/971))

## Done evidence
`pnpm db:test` (CI `database` job where the machine has no Docker), `pnpm verify`; staging: publish one
synthetic Company1 PDF through the queue, ask the expert and get a cited answer, revoke it, then re-run
the search **and** re-open the old citation within 60 seconds and show both refused. Since #351 the four review
routes are bound through `reviewDepsForRequest`; they answer 503 only while `SUPABASE_URL`, `SESSION_DB` or
the session token cipher is unbound.

## Out of scope
Reviewer UI polish ([T-205](T-205-document-pages.md)), retention and legal hold, export purge (no exports in M1, §20.5),
connector deletion handling, revalidation **jobs** for saved answers (plan §15.0 "Deferred after M1").
