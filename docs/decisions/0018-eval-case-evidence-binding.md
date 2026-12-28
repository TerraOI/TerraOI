# ADR-0018 Evidence is attached to an eval case at the moment of approval

Status: **accepted** — the owner confirmed eight rulings [on #674](https://github.com/TerraOI/TerraOI/issues/674#issuecomment-7998560430), 2026-12-23 (see [What the owner decided](#what-the-owner-decided)) · Date: 2026-12-22 · Deciders: repository owner; Lane 2 (T-312, proposal), Lane 1 (T-303, pages)
Plan refs: §6.1, §6.2, §8.2, §14.1 (steps 1 and 3), §16; F14, F21, F34, F35, F36; TOI-ADR-17
Related: [#674](https://github.com/TerraOI/TerraOI/issues/674), [ADR-0008](0008-citation-span-unit-and-origin.md) (spans), [ADR-0010](0010-eval-case-format.md) (case format), [ADR-0016](0016-eval-case-source-readability.md) (who may read a case), [eval-case-format.md](../contracts/eval-case-format.md) §3 and §4

## Context

An approved case with `citationRequired: true` must carry at least one `expectedEvidence` entry: a published source version, a chunk and a character span. Nothing can attach one. 58 of the 114 committed drafts require a citation, so none of those 58 can be validly approved.

Already ruled by the owner on 2026-12-22:

- Evidence attachment is built next, under #674.
- Pilot feedback drafts are exempt from the evidence rule. They are never exported.
- A case whose source was revoked or superseded returns for review. Only people with access to that source's project see it. It cannot be approved or exported as it stands. Built on [#732](https://github.com/TerraOI/TerraOI/pull/732): `eval_case_source_state` answers `none`, `current`, `superseded` or `revoked`, or null when the case is withheld (ADR-0016).

Not decided here: which fields a reviewer may edit, and what a conflicting second decision does. Both were ruled on 2026-12-24. See [Where this touches #674](#where-this-touches-674).

What the code does today:

- `review_eval_case_v1` approves any readable case whose source is current (since #732) and never looks at evidence. Only the T-303 page and handler refuse.
- `create_eval_case_draft_v1` stores `payload` as given. A drafter can put unchecked `expectedEvidence` in it.
- `exportedCaseToEvalCaseJson` copies the payload, so a stored `quotedText` reaches the case file, where `EvalCase` rejects it.

## Options

**How evidence is bound**

- **A. One call that checks the evidence, stores it and approves (recommended).** The case is never half bound. A revocation cannot slip between two steps.
- **B. Attach first, approve later.** It needs a stored state between "drafted" and "approved". `EvalCase` forbids evidence on a draft (ADR-0010), and the evidence must be checked again at approval anyway.

**Where evidence is stored**

- **C. In `eval_cases.payload.expectedEvidence`, as locators only, with no copy of the quote (recommended).** `eval_case_source_state`, the review read, the export and the nightly cross-check already read this field. A chunk's text never changes, so version, chunk and span always give the quote back.
- **D. The same, plus `quotedText`, as contract §3 asks today.** This puts source text in a second table. It would stay readable there after a revocation, because a revoked case is still visible for review (F14). Every read and the export would have to remove it.
- **E. A new `eval_case_evidence` table.** Foreign keys are cleaner. It adds a second home for the same fact, new RLS and a join in every reader. It can follow later without changing the call.

**Who computes the span**

- **F. The database, from the exact quote (recommended).** The caller sends a chunk and a quote. SQL finds the quote and derives the span.
- **G. The Worker computes it and SQL checks it.** SQL needs the same UTF-16 arithmetic to check, so this only adds a value that can be wrong.

## Decision

A, C and F.

### 1. Finding the right chunk

A committed draft says, for example, `SYNTH-UAV-MAN-A17 page:12 section:3.2.1`. That id is in no corpus. The reviewer finds the real passage:

1. **Search.** `exact_lookup_v1` finds a phrase in a chunk or a file name. `search_corpus_v1` without a query vector finds chunks that hold all the words typed. Both run as the reviewer, and return only published chunks of active sources they may read. Their clients exist in `src/platform/retrieval/`. **They suffice for finding a passage.**
2. **Open the document at that chunk, or at a page.** They do not suffice for this. A hit carries no document name, a file-name match returns only the first chunk, and neither can turn a page.
3. **Pick the quote** in the chunk's text, and approve.

So one new read is needed: `read_eval_source_chunks_v1(p_organisation_id, p_source_version_id, p_page, p_from_index, p_chunk_id, p_limit)`. It returns the file name when there is one, the version number, and at most 25 consecutive chunks with id, index, locator, text and class. A page also stops before it passes 12,000 characters of text and locator; one chunk over that comes alone and whole. Each row names the index of the chunk after it, and only the document's last chunk names none, so a short page is not taken for the end (`20261227020000_eval_source_page_size.sql`). It starts at one of three places: an index; a page, or the next one that has a chunk when none starts on it; or a chunk id. It is `security invoker`, needs `evals.review` read, and returns nothing unless the version is published and its source is readable, nor for a chunk id that is unknown or not in that version. Every one of those gives the same empty answer. Bad arguments, such as a page and an index together, are refused with `22023` before the version is looked at. The page also uses it to show the quote of evidence already bound, which is why it can start at a chunk: a stored locator holds the chunk's id and not its index.

There is no vector search here. It would need a model call for each search, and the reviewer already knows the words.

The search is narrowed to the expert's service on the server. That is a convenience, not a check: whether a reviewer must be entitled to the expert's collections is still open (D-20, eval-case-format.md Blank 2).

### 2. Approving with evidence

`approve_eval_case_with_evidence_v1(p_organisation_id uuid, p_case_id uuid, p_evidence jsonb) returns void`

`p_evidence` is a list of 1 to 10 entries. Each has exactly `sourceVersionId`, `chunkId` and `quotedText`; an unknown key is refused.

**The browser may never assert** the organisation, the reviewer, the time, a span, a data class, a project scope, a status, a document name, or that a quote was checked. Sending one is an error, not something to ignore.

**The database checks, in one transaction:**

| # | Check | If it fails |
|---|---|---|
| 1 | Tenant scope, active member, `evals.review` write | `28000` / `42501`, as today |
| 2 | The case is in this organisation and the reviewer may see it. The row is locked | `42501`, the unknown-case answer |
| 3 | The reviewer did not draft it (`42501`); it is not a pilot, must-refuse or out-of-scope case, and expects no refusal or outage (`22023`) | `42501` / `22023` |
| 4 | The case is open for this decision ([below](#where-this-touches-674)), then: no source it names was revoked | `22023`, then `23514`, the code and message the old path uses |
| 5 | For each entry: the chunk exists in this organisation and belongs to the version named; the version is `published`; its source passes `source_is_readable` for the approver | one `42501` and one message for every reason, so nothing can be probed |
| 6 | The quote is 1 to 4,000 UTF-16 units, not blank, and found exactly in the chunk's text | `22023`, only after check 5 passed |
| 7 | Every source the case already names, in a `sourceVersionId:` marker or in earlier evidence, is covered by an entry from the same source | `22023` |
| 8 | All entries come from at most one project. A tenant-wide source limited by `source_acl_bindings` (T-214) counts as the bound projects the reviewer is in | `22023` |
| 9 | If the case is above `internal`, at least one bound source has the case's class or higher | `22023` |

The shape of `p_evidence` is checked before the case is looked up, so it reveals nothing. Before check 5 it locks the collection rows, then the source rows, then the version rows, `for share` and in id order. Publish and revoke lock the source first, and `review_reclass_v1` locks the collection first, so neither can deadlock with it. A revocation or a raised class at the same moment therefore either finishes first and is seen, or waits and then makes the case stale. It locks nothing the reviewer may not read, so a wait reveals nothing.

Check 7 stops a case written from a Site A document from being bound to a public manual and so shown to everyone. Check 9 closes, for this path, the gap ADR-0016 lists about a confidential case that names only a public source.

**The database then writes:**

- `expectedEvidence`: `kind`, `sourceVersionId`, `chunkId` and `span`, replacing whatever the draft held.
- `span`: UTF-16 code units, first occurrence, as ADR-0008 defines them.
- `data_class`, in the column and the payload: the highest of the case, its bound versions and its bound chunks. It never goes down.
- `projectScope`: the one project all entries share (the lowest id if several do), or `null` when every entry is tenant-wide.
- Version ids inside `expectedSource` markers: moved to the bound version of the same source.
- `status`, `approved_by` and `approved_at`, from the session and the clock.
- One `eval_reviews` row. Its `edits` records the new locators, and what the approval replaced: the old locators, the version ids the case no longer names, its class, and its scope when that was a project id. Text a drafter wrote is not copied there. No quote from the approval is stored anywhere. The row is timed when the decision is made, under the case lock, so that a later edit always sorts later.

**This amends ADR-0008 rule 4** ("SQL returns text, never offsets") for this one function. PostgreSQL counts characters and JavaScript counts UTF-16 units, so the length is the character count plus one for each character above U+FFFF. pgTAP pins it with an emoji before the quote and one inside it. The matching comment on `EvidenceSpan` in `answer.ts` says "SQL never computes one"; slice 1 corrects that sentence and changes no schema.

### 3. The old path

`review_eval_case_v1` keeps its signature. Existing callers and tests keep working. Its body changes in one way: `approve` is refused with `22023` for a non-pilot case when

- `citationRequired` is present and is anything but `false`, even if the draft already holds evidence, because nobody checked that evidence; or
- the draft holds any `expectedEvidence`.

Pilot cases still approve through it, without evidence. Reject is unchanged. A case whose source is not current still gets `23514` first (#732).

A table constraint backs this up on every path, present and future: a non-pilot row cannot be `approved` without evidence when `citationRequired` is present and is anything but `false`, the same test as above. It also checks the rows already there, so the migration fails if a database holds such an approved row. Count them before a deploy, and reject any that exist.

**One gap stays open.** A payload that does not say whether a citation is required is still approvable by a direct call, because pgTAP `090` test 15 and `091` test 31 approve such cases. The page refuses them, and the export mapper will refuse to write them.

### 4. A bound source that is later revoked or superseded

Nothing rewrites the case at that moment. Whether it is current is worked out from the bound versions each time, so there is no job that could fail. The row stays `approved`, and the two review reads report it as `drafted` with its `source_state` (ADR-0016). Rejecting it clears the stored approval.

`eval_case_source_state` answers this for a signed-in reader. `eval_case_sources_current(case id)` is a new internal helper for what that function cannot answer: it has no caller identity, and it looks at the evidence. It is true when every version named is still published and its source is active, and the case's class is no lower than its evidence's class now. For a citation-required case each chunk must also belong to its version. A collection's class can be raised after an approval, and the case would otherwise go to a provider under the old class.

`eval_case_source_state` uses this helper too. When every source is current but the helper says no, it answers `evidence_outdated`. In practice the class was raised; it also marks a draft whose unchecked evidence does not hold. That includes a pilot, must-refuse or out-of-scope draft holding evidence above its class: the new function takes no evidence for those, so it can only be rejected. No normal writer makes one. Everything that accepts only `none` or `current` follows without further change: the reads report such a case as `drafted`, the export leaves it out, its `eval_results` are hidden, and `review_eval_case_v1` answers `23514`. The new function refuses only `revoked`.

| What happened | What the reviewer sees | What they can do |
|---|---|---|
| Superseded by a new version | The case, marked `superseded`, if they may read the source's project. No quote | Bind the same source's current version. This is a new approval with a new approver and time. A case that takes no evidence has its own way (below) |
| Class raised above the case's | The case, marked `evidence_outdated` | Approve again. The class is recomputed |
| Revoked | The case, marked `revoked` | Reject it, and draft a new case under a new key. Check 4 refuses it, so a case from a revoked document is never bound to something else |
| The approver left or lost `evals.review` | An approved case. The export already leaves it out | Another reviewer approves it again |

**A case that takes no evidence** (check 3: a pilot, must-refuse or out-of-scope case, or one that expects no answer) names its source in `expectedSource` alone. By the owner's decision [on #778](https://github.com/TerraOI/TerraOI/pull/778#issuecomment-7998575754), 2026-12-23, `20261228050000_refusal_reapproval.sql` does two things for it:

- **It goes back for review when its source's class is raised.** `eval_case_sources_current` compares the class of every version named, not only of stored evidence.
- **It can be approved again.** `list_eval_case_current_sources_v1` gives the reviewer the versions published now. `approve_eval_case_again_v1` takes the ids of the versions they read, moves the case to them and raises its class. If others are published by then, the approval is refused as `stale_case`. The case's revision alone cannot show that, because replacing a source does not change it. A case whose source was revoked still has no way back.

### 5. Exports

- **Valid.** Stored evidence is already the contract's shape, so the `quotedText` fault cannot arise from this path. The mapper still copies only the four allowed keys, and passes its result through `EvalCase`. A row that fails is reported by case key and never written.
- **No source text from evidence.** An entry holds two ids, two numbers and a constant.
- **What this cannot guarantee.** A person can type a document's sentence into the question, the answer points or `expectedSource`. As a backstop, the server refuses an approval when 12 or more words in a row from a bound chunk appear in the case's text, which follows [FAQ-0019](../FAQ.md)'s limit of 11. It will not catch a paraphrase, and a direct RPC call skips it.
- **Nothing writes case files today**, and this design adds nothing that does. Whether a case bound to a real company document may be committed at all is question 2.

### 6. The 58 committed drafts

**None can be bound today.** What is missing:

1. **The documents.** The 58 name 25 `SYNTH-` ids (13 UAV, 12 GPR). No such documents exist in the repository, only their ids and locators. The two company1 sources in `seed.sql` are not among them. [LOADING.md](../../evals/LOADING.md) plans to load real, owner-approved files and map them to these ids.
2. **A working staging.** It is down ([#396](https://github.com/TerraOI/TerraOI/issues/396)). A synthetic set could then be loaded by the ordinary upload, review and publish path, once index embedding is wired ([#552](https://github.com/TerraOI/TerraOI/issues/552)).
3. **The rows.** Nothing loads the committed drafts into `eval_cases`. The account that loads them cannot approve them.
4. **Source markers on 16 of them.** Those are `client_confidential` and name no version, so ADR-0016 hides them from everyone. The loader must add the real version id to `expectedSource`.
5. **Named reviewers** (plan §18.3).

Three (`UAV-E013`, `UAV-E022`, `GPR-E012`) must be restated or rejected (ADR-0010), so they wait for #674's edit ruling. At most 55 can be bound without editing. 18 name two fixtures and may need evidence from both.

## Where this touches #674

- **Edits.** The function changes no text a reviewer wrote or read: not the question, answer points, claim types or case type. What it writes is derived from the sources. The edit of #674 clears the approval and the evidence, and an approval names the revision the reviewer read.
- **A second decision** (as built here; the ruling of 2026-12-24 replaced it, see the end of this ADR). The function refuses a case that already has any decision, as the T-303 handler does now. The one exception is an approved case whose approval no longer counts: its sources are not current, or its approver may no longer review, which the export already treats as needing a new approval. An edit or reject made after that approval closes it again. So a rejected stale case cannot be bound; it is drafted again under a new key. A draft with no decision whose source was superseded is open, and is bound to the current version. This sits in one small helper, `eval_case_open_for_evidence`, so the ruling can replace it alone. The case lock means two approvals sent together cannot both succeed here. It does not fix the old path.

## Effect on the publication gate ([#709](https://github.com/TerraOI/TerraOI/pull/709))

| Field the gate reads | Changed by this design? |
|---|---|
| `status` | Same meaning: someone approved it. It does **not** mean the source is still current |
| `origin`, `case_type`, `payload.isolationBait` | Never written |
| `approved_by`, `approved_at` | Same meaning. Both move forward when a stale case is approved again |
| `eval_results.score`, `failure_class` | Never written. Since [#548](https://github.com/TerraOI/TerraOI/issues/548), an answerable case scores 1 only when the answer also cites a passage bound here |

**A case can change after approval in two ways.** Since #674 an edit returns it to `drafted`, so it leaves the count until someone approves it. The other is a new approval of a case whose approval no longer counts, because its sources are not current or its approver may no longer review. Its evidence, class, scope, approver and time then change together. The gate already ignores a result older than `approved_at`, so earlier runs stop proving that case and a new run is needed. That is the right outcome.

**One gap was open, tracked in [#817](https://github.com/TerraOI/TerraOI/issues/817).** #709 merged on 2026-12-22 without it. From the moment a case's source is revoked or superseded, or its evidence no longer holds, until someone approves or rejects the case, the row is still `approved`. The gate (`toi_control.expert_publish_gate_v1`) kept counting it, with its old result. Example: 40 cases pass, then the source behind 5 of them is revoked. The gate still counted 40, when 35 held.

- **Closed** by `20261223221000_publish_gate_current_synthetic_sources.sql`, before any release could be published. Since the lead's marks ([#548](https://github.com/TerraOI/TerraOI/issues/548)), a fully marked run can publish one.
- **The fix:** the gate counts a case only while `eval_case_sources_current` is true for it. A stale case's result then counts as dropped, and the run must be repeated, as for a case that is no longer approved. The gate runs without a signed-in user, so it cannot use `eval_case_source_state`.

**Recall@10.** Bound evidence can supply the expected half: the chunk ids a correct answer to that case needs, which is what `recall.ts` takes as `expectedChunkIds`. Since [#548](https://github.com/TerraOI/TerraOI/issues/548), a run stores the rank of each bound chunk, and the gate averages those. Limits:

- A run stores no other chunk it retrieved.
- Two answerable drafts require no citation, so they may have no expected chunk. Such a case leaves the whole run's recall unproven.
- A reviewer binds a passage that is enough, not every passage that would do. Recall measured this way can read low.

The gate refuses a run that does not record a rank for every bound chunk.

## Consequences

- A lead can approve an answerable case in one step, and the database proves the source behind it.
- Republishing a document sends its cases back for review. A large re-upload means a lot of re-approval.
- `eval-case-format.md` §3 changes: the row records the locator, and the quote is read from the chunk. §5 gains the table in section 4.
- An approver who binds a confidential source raises the case's class and narrows who can see it. The page should say so before they confirm.
- `record_eval_run_v1` refuses a case withheld from the caller, as ADR-0016 notes ([#834](https://github.com/TerraOI/TerraOI/issues/834)). It still accepts an approved case the caller may see whose sources or evidence are no longer current. The result stays hidden while the case is not current.

## What the owner decided

Ruled 2026-12-22 and confirmed [on #674](https://github.com/TerraOI/TerraOI/issues/674#issuecomment-7998560430) on 2026-12-23:

| # | Subject | Ruling |
|---|---|---|
| 1 | What is stored | Only where a passage is, never its text |
| 2 | Real company documents | No case tied to one is committed to this repository. This settles Blank 4 of the [case format](../contracts/eval-case-format.md) |
| 3 | Synthetic documents | The 25 for staging may be written ([#773](https://github.com/TerraOI/TerraOI/pull/773) to [#775](https://github.com/TerraOI/TerraOI/pull/775)). Approvals based on them do not count toward the pilot-entry numbers |
| 4 | [ADR-0008](0008-citation-span-unit-and-origin.md) | Amended, so that this one SQL function may work out a text position (section 2) |
| 5 | The approver left or lost review rights | Another eligible reviewer may approve the case again |
| 6 | A company-wide source limited to certain projects | Counts as belonging to those projects, for the one-project rule and for the stored `projectScope` |
| 7 | Pilot drafts | Exempt from the evidence rule ([#756](https://github.com/TerraOI/TerraOI/pull/756)) |
| 8 | `GPR-E051` | The edit in [#775](https://github.com/TerraOI/TerraOI/pull/775) is approved |

**Amended 2026-12-25** (owner's ruling on [#963](https://github.com/TerraOI/TerraOI/issues/963)). Ruling 2 now covers every approved case, those bound to synthetic documents included. No approved case file is committed.

**Ruled later, on 2026-12-24 ([#674](https://github.com/TerraOI/TerraOI/issues/674)):** which fields a reviewer may edit, and what a second, conflicting decision does. `20261226150000_eval_case_edit.sql` applies it and replaces the strict stopgap described here: see [the case format, section 5](../contracts/eval-case-format.md#what-a-reviewer-may-edit).

Rulings 1 to 3 answer these questions, kept as they were asked:

1. **Keep only the locator, not the quote (option C)?** The accepted contract says the case "must record the quote it expects". Recommended: yes. If no, option D is needed, and the quote must be hidden once the source is revoked.
2. **May a case bound to a real company document be committed to this public repository, even with no quote in it?** This is Blank 4 of the contract. Recommended: no. Commit only cases bound to synthetic documents, and let the nightly read the others from the database, which is a later slice. Nothing writes case files today.
3. **Shall we write the 25 synthetic documents for staging?** Recommended: yes. They make the 58 drafts bindable and safe to commit. Approvals on them test the platform. Whether they count toward the pilot-entry numbers for real company documents is part of this question; recommended: no.

## Build plan

Slices 1 to 5 need question 1 and the ADR-0016 change on #732. They do not need questions 2 or 3. Sizes exclude migrations and generated types.

| Slice | Lane | Files | Tests | Size |
|---|---|---|---|---|
| **0. Pilot exemption** (may already be under way on [#756](https://github.com/TerraOI/TerraOI/pull/756)) | 1, T-303 | `src/app/(tenant)/evals/review-view.ts` | `review-view.test.ts`, `review-http.test.ts` | ~60 |
| **1. Approve with evidence** | 2, T-312 (protected) | `20261223220000_eval_evidence_binding.sql`: UTF-16 length, both helpers, the new function, the old path's refusal, the constraint. `eval-case-format.md` §3 and §5, the `answer.ts` comment, COORDINATION §6b slot row | pgTAP `092_eval_evidence_binding`: each check in section 2; another tenant, another project, a suspended member; emoji spans; the old path; pilots exempt. `001` allow-list | ~400 |
| **2. Read and export** | 2, T-312 (protected) | `20261223230000_eval_evidence_reads.sql`: `read_eval_source_chunks_v1`, and `evidence_outdated` in `eval_case_source_state`, which the export follows. The review client and page must know that value first, because they parse it strictly | pgTAP `093_eval_evidence_reads`: superseded, revoked, raised class; nothing returned across tenants or projects. `001` allow-list | ~250 |
| **Refusal cases** (owner, [on #778](https://github.com/TerraOI/TerraOI/pull/778#issuecomment-7998575754)) | 2, T-312 (protected) | A new migration: a way to approve a refusal case again, then a raised class returns a case that names a source and stores no evidence | pgTAP for both, a refusal case approved again included | not sized |
| **3. Clients** | 2, T-312 | `src/platform/evals/approve-with-evidence.ts`, `source-chunks.ts`, `shared-text.ts` (the 12-word check), `export-approved-cases.ts` | Vitest beside each; export output parses as `EvalCase`; a stored quote never comes through | ~350 |
| **4. Find and pick** | 1, T-303 | `src/app/(tenant)/evals/[caseId]/evidence/`, `src/components/evals/evidence-picker.tsx`. The size limit on one page of passages is in (section 1) | Component and page tests: no result, no access, paging, keyboard use | ~400 |
| **5. Approve from the page** | 1, T-303 | `review-http.ts`, `review-view.ts`, `case-decision.tsx` | Handler tests: a forged span, class or reviewer is a 422; quote not found; stale case approved again | ~300 |
| **6. Synthetic documents and draft loader** (needs question 3) | 2, T-315 | Generated documents under `evals/`, one PR per expert, and a loader that adds source markers | Every fixture id has a document, and every locator resolves | 3 PRs, each ≤ 400 |

`092` stays separate from `090`, which #709 extended. `withTenantRpc` reports every `22023` as one generic failure. So `approveEvalCaseWithEvidence` (slice 3) first reads each quoted passage as the reviewer and checks the quote and the copied text, and can say "this text is not in the passage"; the database check still decides.

## Alternatives considered

- **Add an evidence argument to `review_eval_case_v1`.** Rejected: a new signature means dropping the old function and changing every caller and test, and one call would then mean four different things.
- **Set stale cases back to `drafted` when a source is revoked.** Rejected: revoke and publish would have to write eval rows, and the record of who approved would be lost from the case.
- **Bind to a source and page instead of a chunk.** Rejected: contract §3 allows only a chunk, and a page cannot be checked against text.
