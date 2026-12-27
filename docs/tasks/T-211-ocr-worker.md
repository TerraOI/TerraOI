# T-211 Local-box OCR pull worker and job API (F32)

Lane: 2 · Week: 2 · Protected: yes (`workers/`, `localbox/`, `supabase/migrations/`, `src/app/api/jobs/`) · Depends on: T-111 (merged as #12), T-112 (merged as #32 + #54), T-115 (a–d on `main`, see its packet) · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; open: [#398](https://github.com/TerraOI/TerraOI/pull/398), [#399](https://github.com/TerraOI/TerraOI/pull/399), [#400](https://github.com/TerraOI/TerraOI/pull/400), [#402](https://github.com/TerraOI/TerraOI/pull/402); #314, #359, #375, #376 and #381 merged; work before the wyu610 period also by wyuinline) — PR-1 [#149](https://github.com/TerraOI/TerraOI/pull/149) and PR-2 [#158](https://github.com/TerraOI/TerraOI/pull/158) on `main`. **PR-3 Cut A** [#225](https://github.com/TerraOI/TerraOI/pull/225): JOB_DB + `/api/jobs/{lease,renew,complete,abort}`. **PR-3 Cut B** [#228](https://github.com/TerraOI/TerraOI/pull/228): object-url + `ObjectUrlMint`. **PR-3 Cut C** [#230](https://github.com/TerraOI/TerraOI/pull/230): cron `scheduled()` + localbox runbook. **PR-3 Cut D** [#231](https://github.com/TerraOI/TerraOI/pull/231): outbox dispatch. **PR-3 Cut E** [#238](https://github.com/TerraOI/TerraOI/pull/238): `resolveCloudExtractor` → T-212 (stacks on #231, merges #224). **PR-3 Cut F** [#281](https://github.com/TerraOI/TerraOI/pull/281): local-box `BoxExtractorPort` (`localbox/box-extractor.ts`) — unavailable / `OCR_COMMAND` shell adapter / test double. **PR-3 Cut G** [#283](https://github.com/TerraOI/TerraOI/pull/283): `localbox/cli.ts` OWNER entry for the OCR pull loop. Staging evidence owed (T-004 §20.8). Design: [ADR-0005](../decisions/0005-ocr-job-api-and-artifact-home.md), [ADR-0011](../decisions/0011-object-bytes-for-the-extraction-workers.md).
Plan refs: §7.2 (extraction executors), §13 (local box in the topology), §7.5, §16 (Forms/OCR row); F12, F32

## Supervisor rulings to apply (2026-12-24)
- **The extraction Worker's log lines are stored** ([#648](https://github.com/TerraOI/TerraOI/issues/648)): all of them, on
  staging and production. Every cron line names its `stage`, and an idle tick writes none. See
  [observability.md](../runbooks/observability.md). Left for the owner: one check on staging.
- **The box downloads from one origin only** ([#645](https://github.com/TerraOI/TerraOI/issues/645), ADR-0011 amendment
  of 2026-12-25): `TOI_OBJECT_ORIGIN` is required, and the box exits 1 before any request without a valid one. Any
  other address is refused as `object_url_refused`. Merge before the first real box is installed.
- **Two more faults that must not cancel good documents** ([#550](https://github.com/TerraOI/TerraOI/issues/550), second
  answer; ADR-0011 amendment of 2026-12-24). A lease check that throws is temporary: the same generic 503, one closed
  reason in the extraction Worker's log. An engine that exits 0 with empty or unreadable output counts towards #646's
  three failures; the job still ends as `quality_failed`.

## Supervisor rulings to apply (2026-12-23)
- **The file is hashed again before extraction** ([#613](https://github.com/TerraOI/TerraOI/issues/613), ADR-0011 and
  ADR-0005 amendments of 2026-12-25): both executors compare the bytes they read with the recorded hash. A mismatch
  ends the job as `content_hash_mismatch`, and a missing hash is refused. Deploy the box last.
- **Content the database refuses ends a box job at once** ([#615](https://github.com/TerraOI/TerraOI/issues/615), ADR-0005
  amendment of 2026-12-25): `/api/jobs/complete` answers `{ "outcome": "rejected" }`, and the box aborts the job as
  `quality_failed`. It does not count towards #646's three failures.
- **A class raise during embedding releases the index job** ([#941](https://github.com/TerraOI/TerraOI/issues/941), 2026-12-25): see [T-213](T-213-review-publish-revoke.md).
- **A raised data class reaches the open jobs** ([#536](https://github.com/TerraOI/TerraOI/issues/536)): see [T-213](T-213-review-publish-revoke.md).
- **A box without a working OCR engine** ([#646](https://github.com/TerraOI/TerraOI/issues/646)): the box exits 1
  before any lease when `OCR_COMMAND` is empty. A spawn error, exit 126 or 127 off Windows, or the reserved exit 69
  on any system means the engine is unavailable: no abort, an `engine_unavailable` event, exit 2. Any other non-zero
  exit, a timeout or too much output ends the job as `quality_failed`, and three in a row with no success between
  stop the loop with exit 2.
- **A lost lease does not stop the box** ([#676](https://github.com/TerraOI/TerraOI/issues/676)): the loop discards
  that job, waits the normal interval and goes on. It neither counts towards #646's three failures nor resets them.
  `--once` still exits 2.
- **A Storage or database fault that may pass** ([#550](https://github.com/TerraOI/TerraOI/issues/550), ADR-0011
  amendment of 2026-12-23): `/api/jobs/object-url` answers the generic 503, so the box leaves the lease to expire.
  A permanent refusal keeps `{ found: false }`.

## Supervisor rulings to apply (2026-12-05)
- **R-2, lease token** ([#299 ruling](https://github.com/TerraOI/TerraOI/issues/299), [FAQ-0028](../FAQ.md)): port #291's `20261125150000_lease_token_column_privilege.sql` under a **new** timestamp after every migration on `main` and in the open queue, adding an explicit `revoke select (lease_token)`; `lease_fence` stays readable. pgTAP `has_column_privilege` false in `045_ingestion_jobs.test.sql`. The port comes from this packet, never from a T-402 PR.
- **Low OCR confidence** ([#445 ruling](https://github.com/TerraOI/TerraOI/issues/445), [FAQ-0029](../FAQ.md)): 0.6 stays. `localbox/README.md` gains one sentence: the site wrapper maps its engine's score onto 0..1 so that 0.6 means "a reviewer should look". What the note does is T-213's.

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Dead letter and reclaim** ([#99](https://github.com/TerraOI/TerraOI/issues/99), ADR-0005 §12): `max_attempts = 5`; `lease_parse_job_v1` first reclaims expired leases for the tenant and stage (under the cap → `queued`, lease pair cleared, `lease_fence` bumped; at the cap → `failed`, `last_error = 'retries_exhausted'`), then excludes capped rows; the mutating compare keeps the `lease_expires_at > now()` arm too; abort uses a closed reason vocabulary; a service/admin-only reconciler view lists stuck jobs, recent failures and versions with no job; the outbox dispatcher relies on the stage key.
- **Job API shape** ([#134](https://github.com/TerraOI/TerraOI/issues/134)): role `toi_job_api` (`NOLOGIN`, over `JOB_DB`), `USAGE` on `job_api` and `EXECUTE` by name on the five functions, no table grants; every function takes the presented worker token's hash and joins `worker_credentials … and revoked_at is null` in the same compare as tenant, version, stage, lease token and fence. One credential per executor. Ships the reviewed owner script that issues a token and stores only its hash. ADR-0005 moves to **accepted** in this PR, §5 and §6 rewritten to match, with the threat-model paragraph.
- **Retarget is the cloud worker's** ([#134](https://github.com/TerraOI/TerraOI/issues/134)): `retarget_extract_job_v1` is allowed on the caller's own leased `extract` job with a valid fence, `cloud_worker → local_box` only; it moves the job to `queued`, clears the lease pair and bumps `lease_fence`. The box never retargets.
- **Cloud executor** ([#135](https://github.com/TerraOI/TerraOI/issues/135)): the lease guard is `j.executor = <the credential's executor>` (a box never leases a cloud job, nor the reverse); `complete_parse_job_v1` writes `extraction_artifacts` with `producer` = the credential's executor. This packet owns the cloud executor loop in `workers/`: lease, read bytes, call T-212's extractor and mapper, complete or retarget. Bytes are read through the `ObjectStore` port with a fake in tests until [#146](https://github.com/TerraOI/TerraOI/issues/146) is ruled; no credential, key or bucket is chosen in this PR.
- **Object bytes** ([#146](https://github.com/TerraOI/TerraOI/issues/146), ADR-0011 in this PR): a service-role key, held as a `wrangler secret` on the `workers/` deployment only, used for one call: `createSignedUrl(bucket, key, 60)` on the leased job's object. The key comes from a new `job_api.object_ref_for_lease_v1(token_hash, job_id, lease_token, fence)` (same compare as the other job-API functions, `toi_job_api` only), never from request input. The URL is returned once and never stored or logged; it is minted only for an executor the version's class clears (ADR-0005 §8). Tests: an import-boundary test fails if anything outside `workers/` references the signing module; pgTAP `045` shows another tenant's job, an expired lease, a stale fence and a revoked credential return no row. This supersedes the "fake until #146" line above.
- **Byte-path policy** ([#152](https://github.com/TerraOI/TerraOI/issues/152), ADR-0011 amendment): which executor may read object bytes and write artifacts is its own policy, not the §12.4 model matrix. Both `cloud_worker` and `local_box` clear `public`, `internal` and `client_confidential`; `restricted` is never ingested; no third-party OCR route exists in M1. `job_api.executor_clears_class` encodes it, and `045` asserts both executors clear `client_confidential`, neither clears `restricted`, and an unknown executor clears nothing.
- **Deployment** ([#152](https://github.com/TerraOI/TerraOI/issues/152)): `workers/` is a separate Worker deployment with its own wrangler config and the only home of the service-role key. The app Worker's `src/app/api/jobs/` routes (FAQ-0005) reach the signing code only through a Cloudflare service binding; the `workers/` Worker exposes no public signing route.
- **The bound call and the trigger** ([#170](https://github.com/TerraOI/TerraOI/issues/170), to be recorded as a new ADR-0011 Decision in this PR). The `object-url` handler authenticates the box exactly as `lease`/`renew` do, then sends only `{ tokenHash, jobId, leaseToken, fence }` over the binding; the raw credential does not cross. The `workers/` Worker calls `object_ref_for_lease_v1` over its own `JOB_DB`, signs, and returns `{ url }` or one generic refusal. The app Worker never receives, reads or logs `object_ref`, and it records nothing from the URL; its test asserts the response body is the only place the URL appears. There is no shared secret on the binding: the SQL compare is the control. `workers/wrangler.jsonc` sets `workers_dev: false` and declares no `routes`. The binding targets a named `WorkerEntrypoint` RPC method, not `fetch`, and the app Worker is the only config that declares it; adding it anywhere else needs supervisor review. The cloud worker loop runs from a cron trigger (`triggers.crons` + `scheduled()`, bounded by `DEFAULT_MAX_JOBS_PER_INVOCATION`). A Queue consumer would need its own ADR.
- **pgTAP `045` also adds** (#134, #135): `toi_job_api` selects no table and has no privilege in `public`; a revoked credential's renew and complete match zero rows; a box credential cannot lease another tenant's job or a `cloud_worker` job, nor a cloud credential a `local_box` job; retarget works only on the caller's own leased `extract` job; the abandoned holder's renew matches zero rows after reclaim. `001` test 33 extends to "no request role reaches `job_api`".
- **pgTAP `045` adds:** cap → `failed` and the next job leases; expired lease reclaimed and the old worker's completion matches zero rows; abandoned lease refused by the expiry arm; duplicate dispatch creates no job; the reconciler lists a stuck job and a job-less version; no request role reads it.

## Goal
A scanned PDF or image becomes text: the box runs **no inbound listener**, it polls a narrow job API
with a scoped worker credential, leases one job, pulls the object through a short-lived signed URL,
returns an artifact with page and table locators, and releases the lease — while the platform rechecks
tenant, version, stage and lease on every call and stops the job the moment its source is revoked.

## Owns (may edit)
- `workers/` (outbox dispatcher, job API handlers, lease wiring), `localbox/` (pull worker, runbook
  notes, no secrets)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_ocr_job_leases.sql` for the worker-facing RPCs,
  their grants, one monotonic lease-fence column, the `extraction_artifacts` table (#51) and
  `retarget_extract_job_v1` (#66). The lease columns themselves are already merged
  (`20261105070000_knowledge_core.sql:373-375,392-393`). Timestamp agreed in the daily sync;
  migrations are protected and merged migrations are never edited
- `supabase/tests/database/045_ingestion_jobs.test.sql` (`040` is merged as `040_knowledge_uploads`;
  `050` is T-213's), `workers/*.test.ts`, `localbox/*.test.ts`
- `src/app/api/jobs/` — Lane 2 owns these route folders ([FAQ-0005](../../docs/FAQ.md)), so the job API
  is implemented here directly: no re-export from Lane 1 and no `cross-lane` label

## Must not edit
`src/contracts/`, merged migrations, `src/platform/gateway/` (the box's inference endpoint is the
gateway's business, T-115), `src/platform/chat/`, `brand/`

## Contract
[`IngestionJobPayload`, `IngestionStage`, `JobExecutor`](../../src/contracts/ingestion-job.ts) —
`executor: local_box` is valid only for stage `extract`, and `restricted` is never enqueued
(`isIngestibleInM1`). New RPCs `lease_parse_job_v1`, `renew_parse_lease_v1`,
`complete_parse_job_v1`, `abort_parse_job_v1`, each re-reading the authoritative job row and never
trusting a caller-supplied tenant. They cannot use `set_tenant_scope(uuid)`: it requires an employee
session (`20261105060000_tenancy_core.sql:206-216`) and the box has none (plan §13). Their schema,
role and worker-identity mechanism are ADR-0005 §2, §6 and §10-7; the identity question is still
open, so settle it with the supervisor before the migration is written. Rules:
[docs/contracts/knowledge-and-jobs.md](../../docs/contracts/knowledge-and-jobs.md).

Rulings that bind this packet (2026-11-08):
- **[#51](https://github.com/TerraOI/TerraOI/issues/51):** `source_versions.body_text` stays immutable and is
  `null` for PDFs, scans and images. `complete_parse_job_v1` writes extracted text and page locators to
  `extraction_artifacts`, keyed by `(source_version_id, parser_generation)` as ADR-0005 §4 sketches,
  with its own `revoke … from anon, authenticated, service_role`. A re-parse writes a new artifact set,
  never a new version.
- **[#66](https://github.com/TerraOI/TerraOI/issues/66):** this packet adds `retarget_extract_job_v1`. It moves
  only stage `extract`, only `cloud_worker → local_box`, called by the cloud worker on **its own leased** job
  with a valid fence; it moves the job to `queued`, clears the lease pair and bumps `lease_fence`
  ([#134](https://github.com/TerraOI/TerraOI/issues/134)).
  T-212 supplies the routing decision and writes nothing to `ingestion_jobs`; capture keeps queueing
  `extract`/`cloud_worker` by default.

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and its line. pgTAP runs only in CI's `database` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is
still unproven.

- [x] positive: `supabase/tests/database/045_ingestion_jobs.test.sql` — one job is leased at a time with
      `leaseToken` and expiry recorded, and `complete_parse_job_v1` stores the artifact and releases
      the lease exactly once — 045: 23-25 (`:375`-`:380`), 29-30 (`:387`, `:390`), 53-55
      (`:542`-`:547`), released 64-65 (`:587`, `:590`), once 66-68 (`:600`-`:607`)
- [x] positive: `workers/ocr-pull.test.ts` — the worker binds no port, authenticates outbound, and gets
      a **short-lived** object URL from the API rather than a key or token inside the payload —
      `workers/ocr-pull.test.ts:396` (no listener), `:424` (outbound credential), `:433` (no key, URL or
      token in the payload), `:459` (60-second URL); the box `localbox/ocr-pull.test.ts:191`, `:217`,
      `:231`
- [x] negative: a job id belonging to another tenant returns no row (no existence signal), and the
      worker role can select no table other than its own job and artifact views — 045: 33-35
      (`:407`-`:423`), 52 (`:524`), 119 (`:921`); no table or view at all 165 (`:1389`)
- [x] negative: another worker's lease cannot be renewed or completed with a different `leaseToken`, and
      a completion naming the wrong stage or a superseded `indexGeneration` is refused — 045:
      renew 50 (`:519`), complete with a wrong token and the current fence 185 (`:1782`), with a
      right-token control 186 (`:1786`), wrong stage and superseded generation 70 (`:625`)
- [x] failure: lease expiry makes the job claimable again and the old worker's late completion is
      discarded; the same completion delivered twice is a no-op (one artifact set, one outbox event) —
      045: claimable again 74-75 (`:654`, `:656`), late completion 72-73 (`:645`, `:648`) and 77
      (`:669`), duplicate 66-68 (`:600`-`:607`); `workers/ocr-pull.test.ts:567`, `:587`, `:611`
- [ ] failure: the source is revoked mid-job → the next worker call aborts, the queued artifact is
      deleted and no chunk is written; box offline → its `extract` job waits `queued` for the box as
      "queued for OCR", read from the job and not from the version ([#781](https://github.com/TerraOI/TerraOI/issues/781)),
      and is **never** re-routed to a third-party OCR service — not ticked: the drill in
      `docs/runbooks/box-offline-drill.md` is still owed on staging. The artifact of a revoked source is
      hidden, not deleted, as ADR-0005 §10c settles. Proven: "Queued for OCR" shown to the uploader
      `upload-session.test.ts:1226`; 043: waiting in either state 5-6 (`:179`, `:181`), never given to a
      cloud credential and unchanged 23-24 (`:242`, `:247`); abort with no artifact `workers/ocr-pull.test.ts:633`; 045: 145-149 (`:1196`-`:1211`)
- [x] negative (#66, #134): `retarget_extract_job_v1` refuses another tenant's job, a job leased by another
      credential or with a stale fence, a non-`extract` stage and any target other than `local_box` —
      045: a leased non-`extract` job 187 (`:1798`), other tenant
      154 (`:1299`), stale fence and wrong token 152 (`:1281`), box credential 92 (`:753`), and the call
      takes no target, only `local_box` 87 (`:721`)

## Done evidence
`pnpm db:test`, `pnpm verify`; staging through the staging tunnel: upload a synthetic scanned PDF for
company1 and show the lease/complete sequence with artifact locators, then upload on the company2 host
and show its job is invisible to company1's worker credential. Credentials live in `wrangler secret`
and the password manager ([T-004](./T-004-infrastructure.md)), never in this repo.

## Out of scope
Connector sync workers, DOCX/XLSX cloud extraction (T-212), review and publish (T-213), dead-letter and
reconciler dashboards (T-405), ingestion budgets and quotas (T-313).
