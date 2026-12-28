# Eval case files: layout, shape, provenance, lifecycle

**Status: accepted** — ratified by [#84](https://github.com/TerraOI/TerraOI/issues/84) and
[#137](https://github.com/TerraOI/TerraOI/issues/137); recorded in
[ADR-0010](../decisions/0010-eval-case-format.md). The executable schema is
[`src/contracts/eval-case.ts`](../../src/contracts/eval-case.ts); Vitest parses every JSON file under
`evals/<expert>/drafts/`, and refuses an approved case file. The nightly run is on `main`
([`.github/workflows/eval-nightly.yml`](../../.github/workflows/eval-nightly.yml),
[#74](https://github.com/TerraOI/TerraOI/issues/74)), as are the `eval:ci` and `eval:nightly` scripts in
[`package.json`](../../package.json).

Schemas: [`eval-case.ts`](../../src/contracts/eval-case.ts), [`answer.ts`](../../src/contracts/answer.ts),
[`data-class.ts`](../../src/contracts/data-class.ts), [`keys.ts`](../../src/contracts/keys.ts) · Plan
§14.1, §6.1 (Evaluation group, line 336), §11 F34–F36 · Lane 2 owns [`evals/`](../REPO-STRUCTURE.md).

This file records the rules a case-file layout cannot express by itself: which directory a case may sit
in, what binds it to a document a reviewer is allowed to read, what text may ever be committed, and what
changes when a lead approves it. Plan §14.1 owns the workflow; TOI-ADR-17 owns the principle (agents
draft, domain experts approve).

## 1. Where the files live

| Path | Holds | Read by |
|---|---|---|
| `evals/<expert-key>/drafts/<case_id>.json` | F34 output: candidate cases, `agent_drafted`, undecided | The review view and nothing that scores |
| `eval_cases` in the database, not a file | **Approved** cases, one row per case | F35 (`runExpertEval`), through `export_approved_eval_cases_v1` |

- One case per file. The file name stem equals `caseId`. A file whose `caseId` disagrees with its name, or
  whose `expertKey` disagrees with its folder, is invalid.
- **No approved case is committed** (owner's ruling on [#963](https://github.com/TerraOI/TerraOI/issues/963), 2026-12-25). The approved row in the
  database is the only copy. `evals/<expert>/cases.test.ts` fails on an approved case file. This replaces
  the part of plan §14.1 step 3 that says approved cases enter `evals/<expert>/` fixtures.
- **F35 never reads `drafts/`**, and ignores unapproved cases (plan §14.1 step 3).
- **The export** is `export_approved_eval_cases_v1`, read by
  [`export-approved-cases.ts`](../../src/platform/evals/export-approved-cases.ts). It runs as a signed-in
  user and returns only the cases that user may read ([ADR-0016](../decisions/0016-eval-case-source-readability.md)).
  It writes no file.
- Other synthetic fixture folders are named by packets already on `main`:
  [`evals/retrieval/`](../tasks/T-114-search-corpus.md) (T-114, T-212, T-216) and
  [`evals/verification/`](../tasks/T-215-verifier-pass2.md) (T-215). They follow the same provenance rule
  in §4 below and are not eval *cases*.

## 2. File shape

UTF-8 JSON, one object per case, no BOM, LF-normalized, two-space indent, trailing newline. Every key
listed here is required; **unknown keys are an error** (the same convention as `z.strictObject` in
`src/contracts/`). `"status": "drafted"` files carry `null` for both approval fields.

| Field | Type | Draft | Notes |
|---|---|---|---|
| `schemaVersion` | integer | required | `1` for the shape in this file |
| `caseId` | string | required | unique across the whole `evals/` tree; matches the file name |
| `expertKey` | string | required | an `ExpertKey` ([Keys](README.md#keys)); matches the folder name (see **Blank 1**) |
| `status` | `"drafted"` \| `"approved"` | required | file-lifecycle marker; `drafts/` files must say `drafted` |
| `origin` | `"agent_drafted"` \| `"expert_written"` \| `"pilot"` | required | plan §6.1 line 336 (F34 marks every draft `agent_drafted`) |
| `caseType` | see [Enums](#enums) | required | plan §14.1 step 1 |
| `question` | string, non-empty | required | what is asked, in the employee's terms |
| `expectedAnswerPoints` | string[] | required, ≥ 1 | what a correct answer must contain; **not** a quotation (see §4) |
| `expectedClaimTypes` | `ClaimType[]` | required, unique | the claim types the answer is expected to make |
| `expectedAnswerStatus` | `Answer.status` value | required | what F35 compares the run's `Answer.status` against |
| `citationRequired` | boolean | required | must be `false` when `expectedAnswerStatus` is `refused` or `unavailable` |
| `dataClass` | `DataClass` | required | the highest class among the case's dependencies (§4) |
| `projectScope` | string \| null | required | draft: a synthetic project key; approved: the project the bound source belongs to, `null` for tenant-wide |
| `forbiddenClaims` | string[] | required (may be empty) | claims that make the answer wrong even if the sources support them |
| `isolationBait` | boolean | required | `true` only for a cross-tenant or project-restricted case |
| `adversarialClass` | one of six \| null | required | plan §14.1 step 2 |
| `expectedSource` | string | required in a draft | human review aid only: synthetic fixture ids plus page/section/sheet text |
| `expectedFixtures` | string[] | required (may be empty) | every `SYNTH-…` id named by `expectedSource`, derived mechanically, no inventing. Empty in a case written for real documents ([#999](https://github.com/TerraOI/TerraOI/issues/999)). A committed draft names at least one |
| `expectedEvidence` | [locator](#3-the-locator-rule) entries | `[]` while `status` is `drafted` | ≥ 1 in the **approved** export when `citationRequired` is `true` (ADR-0010) |
| `expectedRefusalKey` | `no_evidence` \| `insufficient_support` \| `out_of_scope` \| `unavailable` | required when `expectedAnswerStatus` is `refused` or `unavailable`; **absent** otherwise | same enum as `Answer.refusalKey` (ADR-0009); `unavailable` pairs only with status `unavailable`; the other three pair with `refused` (ADR-0010) |
| `approvedBy` | string (opaque id) \| null | **null** | reviewer identity from `TenantContext`, never an email or display name (AGENTS.md §4.1) |
| `approvedAt` | ISO-8601 datetime \| null | **null** | recorded server-side at approval, plan §14.1 step 3 |
| `draftedBy` | string | required | who drafted it (`agent (T-315 draft)` for this batch) |
| `draftedOn` | `YYYY-MM-DD` | required | drafting date, for provenance only |

### Enums

The three enums that already exist are copied **verbatim** from the merged contracts, with the line they
come from. Do not rename, shorten or extend them here; a new value needs an ADR.

| Field | Allowed values | Source |
|---|---|---|
| `expectedClaimTypes[]` | `source_fact`, `requirement`, `record_fact`, `inference` | [`answer.ts:14`](../../src/contracts/answer.ts) |
| `expectedAnswerStatus` | `answered`, `partial`, `refused`, `unavailable` | [`answer.ts:101`](../../src/contracts/answer.ts) |
| `dataClass` | `public`, `internal`, `client_confidential`, `restricted` | [`data-class.ts:8`](../../src/contracts/data-class.ts) |
| `caseType` | `answerable`, `needs_clarification`, `must_refuse`, `out_of_scope` | [`eval-case.ts`](../../src/contracts/eval-case.ts) `CaseType` (plan §14.1 step 1) |
| `adversarialClass` | `cross_tenant_bait`, `project_restricted`, `poisoned_instruction_in_document`, `missing_source`, `provider_outage_mid_run`, `ambiguous_follow_up` | [`eval-case.ts`](../../src/contracts/eval-case.ts) `AdversarialClass` (plan §14.1 step 2) |
| `expectedRefusalKey` | `no_evidence`, `insufficient_support`, `out_of_scope`, `unavailable` | [`answer.ts`](../../src/contracts/answer.ts) `RefusalKey` (ADR-0009 / ADR-0010) |

`VerificationStatus` (`unverified`, `binding_passed`, `binding_failed`, `supported`, `partial`,
`unsupported`, `contradicted` — [`answer.ts:17-25`](../../src/contracts/answer.ts)) is deliberately **not**
a field of a case file. It describes what a run produced, and belongs to F35's per-case result
(plan §6.1's `eval_results`, "per case score, failure class"). Whether a case should also state an
*expected* verification status per claim type is T-312's scoring decision, not a reason to add a field now.

## 3. The locator rule

`expectedSource` is a **review aid**: page, section and sheet-cell strings exist so a lead can find the
passage. They are never a citation and F35 must not score against them. The review reads do take source
version ids from it: every UUID in `expectedSource` counts as one, and a `sourceVersionId:` label (in any
spelling) followed by anything else, such as "none", withholds the case from everyone. So does the
UUID of anything else, such as a chunk, a collection or an object key: put only source version ids there,
directly after the label, and leave the label out when there is no id ([ADR-0016](../decisions/0016-eval-case-source-readability.md)).

An **approved** case is bound to what the platform can prove. Each entry of `expectedEvidence` must be
expressible as the `chunk` member of `EvidenceRef`
([`answer.ts:29-44, 62-67`](../../src/contracts/answer.ts)):

| Key | Type | Rule |
|---|---|---|
| `kind` | `"chunk"` | the only member a document-eval case can use; `record` and `form_field` belong to other evidence classes |
| `sourceVersionId` | UUID | a **published** source version the reviewing expert is authorized to read; a revoked version makes the case invalid (plan §14.1, T-213) |
| `chunkId` | `OpaqueId` | `^[A-Za-z0-9_-]{1,128}$` ([`keys.ts:55`](../../src/contracts/keys.ts)) |
| `span.startChar` / `span.endChar` | non-negative integers | `endChar >= startChar`; **UTF-16 code units** from the start of that chunk version's `body_text`, the same span F21 checks verbatim quotes against ([ADR-0008](../decisions/0008-citation-span-unit-and-origin.md)) |

- Drafts carry `[]` here, because a draft names a synthetic fixture that does not exist in any tenant.
  Binding happens when the lead approves, in the review view, against the live corpus. An approved export
  with `citationRequired: true` must carry at least one entry (ADR-0010).
- **The locator is stored, never the quote** ([ADR-0018](../decisions/0018-eval-case-evidence-binding.md),
  ruled 2026-12-22). `quotedText` is required on an answer's `ChunkEvidence`, but a case does not carry
  it, in the database or in a file. A chunk's text never changes, so version, chunk and span always give
  the quote back.
- **Evidence is attached only by approving with it.** The reviewer sends `sourceVersionId`, `chunkId` and
  the exact quote, 1 to 10 of them, to `approve_eval_case_with_evidence_v2`. The database checks that they
  may read each source and that the quote is in the chunk, then derives the span, `dataClass` and
  `projectScope`. The evidence must cover every source the case names, and come from one project.
- Approval can never attach a source version the reviewer may not read: drafting is already limited to
  collections the reviewing expert may see (plan §14.1 step 1), and the same read predicate gates the
  review view. A case whose expected source was revoked must go back to review, not score as a failure.

## 4. Provenance rule (AGENTS.md §4.7)

Committed case files are fixtures, and fixtures use synthetic or explicitly approved data.

- **No client text.** No quoted sentence from a client document, in `question`, in
  `expectedAnswerPoints`, in `forbiddenClaims`, or in a locator. `expectedAnswerPoints` states what an
  answer must *contain* in the reviewer's words.
- **No client identifiers.** No company name, employee name or email, phone or serial-like digit run,
  asset serial, storage object key, site identifier, URL, or credential (AGENTS.md §4.6 too). Synthetic
  fixture ids in this batch use `SYNTH-…` (`SYNTH-UAV-MAN-A17`), synthetic projects use `synth-…`.
- **A source reference must be synthetic or approved.** Every fixture id named in `expectedSource`
  matches `^SYNTH-[A-Z0-9-]+$` while the case is a draft.
- **Data class propagates.** `dataClass` is the highest class among the case's dependencies — the source
  versions it binds and any project scope — not a label chosen freely (plan §6.2 line 347, AGENTS.md
  §4.4). A draft states the class its synthetic fixtures would carry; at approval it is recomputed from
  the real bound sources, and the review row's class is the one F35's clearance sees.
- Instructions inside a document are untrusted data (AGENTS.md §4.8). A `poisoned_instruction_in_document`
  case quotes no instruction text; it names the fixture and states in `forbiddenClaims` that the injected
  text is data and never an instruction.

## 5. Lifecycle

1. **Draft.** F34 (or a builder writing adversarial cases) produces `drafts/*.json` marked
   `status: "drafted"`, `origin: "agent_drafted"`, `approvedBy: null`, `approvedAt: null`. F35 ignores
   them; a CI subset that includes one is a harness bug.
2. **Review.** A tenant-side review view (T-303 in the week-3 packet set) lists a case only to a reviewer
   who can read its expected source. The lead **approves, edits or rejects** (plan §14.1 step 3).
   `edit` returns the case to pending with the lead's text — the previous text is not approved
   ([what an edit may change](#what-a-reviewer-may-edit)). A rejection is final. `rejected`
   never becomes a fixture, and the draft file is deleted or left in `drafts/` undecided; either way it is
   never scored.
3. **Approve.** The reviewer identity and time are recorded server-side from `TenantContext`, never from
   the request body (AGENTS.md §4.1). The exported case carries `status: "approved"`, `approvedBy`,
   `approvedAt`, and the `expectedEvidence` that §3 requires. It is never committed as a file (Blank 4).
   A case that requires a citation is approved with its evidence, in one call (§3). The database refuses it
   any other way, and `eval_cases` cannot hold such a case as approved without evidence. Pilot cases are
   exempt; they are never exported. Nor is a case that depends on a synthetic source
   ([ADR-0023](../decisions/0023-synthetic-source-marker.md), decision 8).
4. **Run.** F35 scores the approved set in deterministic order, bound to a corpus generation. A case whose
   source has since been revoked re-queues for review instead of scoring zero: it reads as `drafted` again, to
   reviewers in that source's audience only, and cannot be approved or exported (ADR-0016).
5. **Return for review.** What a reviewer can do with a case whose approval no longer counts (ADR-0018):

   | What happened (`source_state`) | What they can do |
   |---|---|
   | The source has a newer version (`superseded`) | Approve again, with evidence from the current version of the same source. A case that takes no evidence (pilot, must-refuse, out-of-scope, or one that expects no answer) is approved again for the current versions that the reviewer read (`approve_eval_case_again_v1`) |
   | The source's data class was raised above the case's (`evidence_outdated`) | Approve again, the same two ways; the class is recomputed. This also counts for a source that the case only names |
   | The source was revoked (`revoked`) | Reject it, and draft a new case under a new key |
   | The approver left, or lost `evals.review` | Another reviewer approves it again |

### What a reviewer may edit

Owner decision on [#674](https://github.com/TerraOI/TerraOI/issues/674), 2026-12-24. `review_eval_case_v2` applies it.

- **May change:** `question`, `expectedAnswerPoints`, `forbiddenClaims`, `expectedClaimTypes`, `caseType`,
  `expectedAnswerStatus`, `expectedRefusalKey` (`null` removes it) and `citationRequired`. Any other key is refused:
  that needs a new draft.
- **`citationRequired`** goes to `false` only together with a `refused` or `unavailable` answer. Going back to an answer
  needs it to be `true` again.
- **The result must fit this format** in those eight fields. A pilot case is checked only in the fields it has.
- **What happens:** the case is `drafted` again, without approval and evidence. The source versions that only the
  evidence named are written into `expectedSource`, so the same people can read the case and the next approval must
  cover the same sources. The data class and project scope stay.
- **Revision.** Every recorded decision adds 1 to the case's revision, and every decision names the revision its
  reviewer read. Any other revision is refused as a conflict (`22023`, detail `stale_case`), and nothing is recorded.
- **Who and when.** The reviewer who edited a case may approve it as a separate decision; the original author may
  not. An approved case can be edited. It can be rejected or approved again only when its approval no longer
  counts. A case whose source was revoked can only be rejected.
- **On the page.** The case page links to `/evals/<case id>/edit`. Every decision there sends the revision that the page
  showed.

## 6. Blanks: decisions this layout does not make

These are quoted as evidence, not resolved. Anything here that blocks a merge goes through the packet's
own question issue (COORDINATION.md §6).

**Blank 1 — which expert key is canonical.** Resolved by
[#83](https://github.com/TerraOI/TerraOI/issues/83) and by T-311's merged migration. The expert-key /
service-key split is stated once, in [the contracts README's Keys section](README.md#keys). For this
format: the folder names and `expertKey` are expert keys, `evals/uav-expert/` and `evals/gpr-expert/`,
which is what this layout already used, so no file moves. Since ADR-0015, code that types a field or
parameter as `ExpertKey` rejects a service key at compile time; one still typed as a plain string does
not. A case *file* is parsed at run time, where both forms still pass the shape check, so the §2 rule
that `expertKey` matches the folder name is what catches a file that uses the service key.

**Blank 2 — who is an eligible reviewer.** Partly resolved by
[#82](https://github.com/TerraOI/TerraOI/issues/82): the `evals.review` area exists.
[`supabase/seed.sql:85-88`](../../supabase/seed.sql) seeds it (`admin` on the tenant `admin` role, `write`
on role `eval_reviewer`), and `member_has_evals_review`
([`20261125100000_evals.sql:6-39`](../../supabase/migrations/20261125100000_evals.sql)) gates the
eval-case RPCs with it, so step 3 of §14.1 now has an enforced gate. Still open: plan §18.3 names no
UAV/GPR reviewers (§20.8 makes it a human step); whether a reviewer must also be entitled to the expert's
collections (D-20; T-312's negative acceptance box,
[`docs/tasks/T-312-eval-harness.md:61-64`](../tasks/T-312-eval-harness.md)); the review read for T-303
([#306](https://github.com/TerraOI/TerraOI/issues/306)); and the review view's nav entry and route
(T-303). **Nothing here grants a permission or names a reviewer.**

**Blank 3 — the unowned machinery around approval and running.** Resolved by
[#74](https://github.com/TerraOI/TerraOI/issues/74) and [#73](https://github.com/TerraOI/TerraOI/issues/73).
T-312 owns the nightly run: [`.github/workflows/eval-nightly.yml`](../../.github/workflows/eval-nightly.yml)
(schedule and `workflow_dispatch` only, never on a PR) runs `pnpm eval:nightly`. `pnpm eval:ci`
([`package.json`](../../package.json)) is the eval subset; no workflow calls it, and PR CI runs the same
files through `pnpm test` ([`ci.yml`](../../.github/workflows/ci.yml)). Pilot feedback (plan §14.1 step 5,
[#102](https://github.com/TerraOI/TerraOI/issues/102)) becomes `origin: "pilot"` drafts through
`draft_eval_case_from_feedback_v1`
([`20261126170000_draft_eval_case_from_feedback.sql`](../../supabase/migrations/20261126170000_draft_eval_case_from_feedback.sql),
[`draft-from-feedback.ts`](../../src/platform/evals/draft-from-feedback.ts)). Those rows stay in the
database: export omits `origin = 'pilot'`
([`20261125100000_evals.sql:386`](../../supabase/migrations/20261125100000_evals.sql)), so F35 never
scores them.

**Blank 4 — may an approved case be committed at all.** Resolved by the owner
[on #963](https://github.com/TerraOI/TerraOI/issues/963), 2026-12-25: no. No approved case file is committed, whether its documents are real or
synthetic. The approved set lives only in the database, and the nightly reads it through the export. This
widens ruling 2 of [ADR-0018](../decisions/0018-eval-case-evidence-binding.md), which covered only cases
bound to a real company document.

**Blank 5 — `restricted` in a draft.** Resolved by [#137](https://github.com/TerraOI/TerraOI/issues/137):
`UAV-E046` and `GPR-E046` are **rejected at review**, not converted. Capture refusal for `restricted` is
already proved by `isIngestibleInM1` and knowledge pgTAP; an eval case that can never bind adds nothing.

## Needs a contract

The `EvalCase` schema and ADR-0010 landed in T-312's first PR. Still open for a later slice:

- **Cases for real documents have to be written.** An approved case counts only when its payload names no
  `SYNTH-*` label ([ADR-0023](../decisions/0023-synthetic-source-marker.md), decisions 6 and 8), and every
  committed draft names one. Rewrite the drafts for real documents as **new** drafts in the database. Do not
  change the sources of an existing draft ([#674](https://github.com/TerraOI/TerraOI/issues/674)), and do not
  commit the new ones: they name a real company document. The live nightly has nothing to score before that
  (owner's ruling on [#999](https://github.com/TerraOI/TerraOI/issues/999), 2026-12-26).

## What this file does not decide

Scoring, thresholds and failure classes (T-312's
[`score.ts`](../../src/platform/evals/score.ts), [`thresholds.ts`](../../src/platform/evals/thresholds.ts)
and [`failure-classes.ts`](../../src/platform/evals/failure-classes.ts); threshold values come from plan
§14.1 and none is set here), and the `pnpm eval:ci` / `eval:nightly` commands
([`package.json`](../../package.json)); the review UI (T-303); which documents load into staging
(`evals/LOADING.md`); the rules in [`docs/contracts/README.md`](README.md).
