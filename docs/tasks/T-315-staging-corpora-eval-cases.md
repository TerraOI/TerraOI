# T-315 Load approved Company1 corpora into staging; draft the first eval cases

Lane: 2 · Week: 3 · Protected: no · Depends on: T-111 (merged), T-112 (a and b merged as #32/#54), T-113 (the chunker and embedding gate merged as #80; publish is not on `main`; the pin is decided by #6's engineering half), T-114 (open as draft #160 and #162), T-211 (open as #149 and draft #158) and T-212 (not started), T-312 (same week: F34/F35 machinery; not started) · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; #315 merged; work before the wyu610 period also by wyuinline) — **PR-1** LOADING.md + `evals/*/cases.test.ts` validators, merged as [#252](https://github.com/TerraOI/TerraOI/pull/252); staging corpus upload + company2 zero-row paste remain owed (§20.8 / #38)
Gated by decisions: [#6](https://github.com/TerraOI/TerraOI/issues/6) (Company1 half), [#38](https://github.com/TerraOI/TerraOI/issues/38), [#51](https://github.com/TerraOI/TerraOI/issues/51), [#66](https://github.com/TerraOI/TerraOI/issues/66)
Plan refs: §14.1 (steps 1–2 and the thresholds), §7.1–§7.2, §6.2, §18.3, §20.3, §20.8; F34 (the runner is [T-312](./T-312-eval-harness.md)'s), F10/F12/F13 used, not owned

## Goal
The pilot corpus exists somewhere real: the documents Company1 approved for staging are uploaded to the
company1-staging workspace and walk the whole pipeline (validate → extract, cloud or local box → chunk →
embed → review → publish), and the first candidate eval cases are drafted from what published, plus the
adversarial cases that need no domain knowledge. This is the input §14.1's pilot-entry thresholds are
measured on and the material the UAV and GPR leads spend weeks 3–4 approving.

## Owns (may edit)
- `evals/uav-expert/` and `evals/gpr-expert/` — **drafted case files only**, in a `drafts/` subfolder that
  F35 ignores until an eligible reviewer approves; and `evals/LOADING.md`, the staging load runbook
  (file list, collection and project per corpus, expected stage timings, the box-offline path, counts
  against §14.1's thresholds)
- `evals/<expert>/documents/`, `evals/document-build.ts` and `evals/document-checks.ts`: the synthetic
  staging documents the citation-required drafts name, one PR per expert. The owner approved them on
  2026-12-22. **Approvals based on them do not count toward the pilot-entry numbers.**
  `scripts/upload-eval-documents.mjs` uploads them to staging, through the handlers of the upload page
  ([LOADING.md §3a](../../evals/LOADING.md)). It has not run on staging yet
- `scripts/load-eval-drafts.mjs`: puts the committed drafts into `eval_cases` on staging, with the version id of
  each document ([LOADING.md §5a](../../evals/LOADING.md)). `20261228120000_find_versions_by_hash.sql` finds the version
- `evals/**/*.test.ts` — validators: every case file parses, names a published source version and
  locator, carries one of §14.1's four case types, and holds no client-identifying text
- no other migration: capture is merged with T-112a (`040`), eval tables are `090` in
  [T-312](./T-312-eval-harness.md)

## Must not edit
`src/platform/evals/` (the drafting and scoring **code** is T-312's — this packet runs it and commits the
output; agree the split in the daily sync), `src/platform/knowledge/`, merged migrations,
`src/contracts/`, `supabase/seed.sql` (client corpora never enter the repository, AGENTS.md §4.7),
`src/app/`, `.github/`, and no real document text in any committed file.

## Contract
Case shape is plan §6.1's `eval_cases` (question, expected answer points, expected source versions,
origin `agent_drafted | expert_written | pilot`). F34 drafts **only from collections the reviewing expert
may read** (§14.1 step 1); builders add the six non-domain cases §14.1 step 2 lists: cross-tenant bait, a
project-restricted document, poisoned instructions inside a document, a missing source, an outage mid-run,
an ambiguous follow-up. Locators must be expressible as
[`EvidenceRef`](../../src/contracts/answer.ts); a run is bound to a published corpus generation, and
#6 decided that generation: `@cf/baai/bge-m3`, 1024 dims, cosine, and E1 for every tenant
([ADR-0007](../decisions/0007-e1-embedding-clearance.md)), so `cleared_for` = `public` + `internal` + `client_confidential`. Loading uses the ordinary capture path — `begin_upload_session_v1` and
`register_source_version_v1` in the merged
[`20261106100000_knowledge_uploads.sql`](../../supabase/migrations/20261106100000_knowledge_uploads.sql)
— with no pilot special case.
**Assumed, not resolved; all four owe a supervisor decision and two can stop the packet:**
**#6** is answered (E1, ADR-0007), so a `client_confidential` corpus is embedded and its eval measures
hybrid retrieval; **#66** capture queues `'extract', 'cloud_worker'` unconditionally
(that file, `:474`), and the stage key at `knowledge_core.sql:398` **excludes `executor`** while the enqueue
uses `on conflict … do nothing` (`knowledge_uploads.sql:477-478`) — so inserting a `local_box` row
afterwards is **discarded
silently, not refused**. Re-targeting has to be a guarded `UPDATE` through an RPC (only `select` is granted
to `authenticated` at `knowledge_core.sql:890-894`), the schema already expects exactly that with
`ingestion_jobs_local_box_runs_only_extract` (`:390-391`), and the status CHECK at `:363` has no
queued-for-OCR value, so §7.2's visible-queue wording needs a CHECK widening too. Until that lands, scans
and images in the corpus cannot reach the box; **#51** `body_text`, `payload` and
`parser_generation` are immutable for the row's life
([`20261105070000_knowledge_core.sql:573-577`](../../supabase/migrations/20261105070000_knowledge_core.sql))
and `unique (collection_id, content_hash)` at `:220` blocks a second version of the same bytes, so a
parser bump cannot re-extract in place; **#38** no storage credential, so uploads have no working server
side and this packet can only prepare and validate. And whether an approved client case's expected answer
points may be committed **at all** (§4.7 + §6.2) is a decision owed, not made here.

## Acceptance tests (write first)
- [ ] positive: `evals/uav-expert/cases.test.ts` — every committed case file parses, names a published source
      version with a locator, and carries one of the four §14.1 case types
      — not ticked: a committed draft can name only a `SYNTH-*` fixture, never a published version (#963, #999).
      Proven: every file parses (`cases.test.ts:31`) with a §14.1 case type (`evals/client-text.test.ts:143`), names a fixture with a
      locator, or `none` when it expects no answer (`:118`-`:132`), and the locators resolve
      (`documents.test.ts`)
- [ ] positive: staging runbook — each corpus file reaches `published` (or `awaiting_review`) with chunk count
      and corpus generation recorded, drafts are produced only from what published, and the adversarial six
      (§14.1 step 2) exist before any domain input is needed
- [ ] negative: the corpus loaded on company1-staging returns **zero** rows for the same query as a company2
      member, and the cross-tenant bait case records a refusal, not an answer
- [ ] negative: a `client_confidential` Site A corpus is invisible to a Company1 member outside Site A and to a
      `suspended` membership, and its drafted cases never appear for a reviewer who cannot read them
- [ ] negative: nothing client-identifying is committed — the validator fails on a client name, object key, site
      identifier or quoted document sentence in any `evals/` file (AGENTS.md §4.7). Client names come from
      the `EVAL_CLIENT_DENYLIST` CI secret, never the repo; quotes over 11 words fail; SharePoint site ids,
      tenant URLs and `-my.sharepoint.com` OneDrive URLs fail (owner ruling 2026-12-03, [FAQ-0019](../FAQ.md))
      — not ticked: the client-name check is not on `main`. #315 had it, #598 reverted it, and it comes back
      after the owner limits the `eval-denylist` environment to `main` and adds the secret
      ([#333](https://github.com/TerraOI/TerraOI/issues/333)). It then runs in #315's trusted job, not in PR CI,
      where any PR could print the list. The rest is proven in `evals/client-text.test.ts`: each rule on a planted
      sample (`:44`), every file at any depth (`:81`, `:95`), and a file that is not text is refused (`:87`). Quotes
      are looked for in JSON and Markdown only
- [x] failure: a scanned PDF with the box offline has its `extract` job waiting `queued` for the box as
      "queued for OCR", read from the job and not from the version (T-211,
      [#781](https://github.com/TerraOI/TerraOI/issues/781)), and the
      runbook records that as expected, not as a failed load; an unsupported type is refused with a message,
      never half-ingested; an unapproved draft never enters a scored run
      — waiting for the box: 043: 5-6 (`:179`, `:181`), 23-24 (`:242`, `:247`), `upload-session.test.ts:1291`; the
      runbook: [LOADING.md §3b](../../evals/LOADING.md); unsupported type: `upload-session.test.ts:955`; an
      unapproved draft: `src/platform/evals/draft.test.ts:103`
- [x] positive: `evals/{uav,gpr}-expert/documents.test.ts`: every fixture a citation-required draft names has
      a synthetic document whose locators resolve through the real extractor and chunker, or a listed gap

## Done evidence
Staging: the corpus manifest with per-file final state, chunk counts and corpus generation; the drafted
count per expert against §14.1's thresholds (≥40 approved, ≥10 must-refuse/clarify, ≥5 cross-tenant or
project bait; cases bound to synthetic documents are never counted) reported as **drafted**, since
approval is the leads' weeks 3–4 work; `pnpm verify` for the validators (no pgTAP of its own); the company2 zero-row check pasted with its query.

## Out of scope
Approving cases (the named leads, plan §20.8 — §18.3 still has no names), the harness and scoring (T-312),
the reviewer UI (T-303), tuning prompts/chunks/chains until thresholds pass (T-403), connectors and bulk
import tooling (§7.3, after M1), production data, and any client corpus past `internal` before Company1's
#6 answer is recorded.
