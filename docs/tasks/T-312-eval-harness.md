# T-312 Eval harness (F34–F36): CI subset on PRs, full set nightly on staging

Lane: 2 · Week: 3 · Protected: yes (`supabase/migrations/`; `.github/workflows/eval-nightly.yml`, which this packet owns and which is on `main`) · Depends on: T-111 (merged), T-113 (merged, publish included; the pin is decided by the #6 engineering decision), T-114 (merged as #160 and #162), T-104 (merged as #178), T-311 (same week: an expert version to run; in progress, wyu610) · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; #313, #354, #362, #377, #392 and #406 merged; staging evidence owed (T-004 §20.8); work before the wyu610 period also by wyuinline) — **PR-1** [#222](https://github.com/TerraOI/TerraOI/pull/222); **PR-2** [#240](https://github.com/TerraOI/TerraOI/pull/240); **PR-3–4** [#241](https://github.com/TerraOI/TerraOI/pull/241)/[#242](https://github.com/TerraOI/TerraOI/pull/242); **PR-5** [#243](https://github.com/TerraOI/TerraOI/pull/243) `record_eval_run_v1`; **PR-10** F35 gateway asker + persist; **PR-11** [#277](https://github.com/TerraOI/TerraOI/pull/277) `list_eval_cases_v1` client; **PR-12** [#286](https://github.com/TerraOI/TerraOI/pull/286) `export_approved_eval_cases_v1` client; **PR-13** [#287](https://github.com/TerraOI/TerraOI/pull/287) `create_eval_case_draft_v1` + `review_eval_case_v1` clients
Plan refs: §14.1 (workflow + pilot-entry thresholds), §14 (measure table), §6.1 (Evaluation group), §15.2 (M1-PILOT gate), §16 (Retrieval/Model chain rows), §20.3; F34, F35, F36 (TOI-ADR-17)

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Data and permission** ([#82](https://github.com/TerraOI/TerraOI/issues/82)): `eval_cases` and `eval_reviews` with RLS and #60 privileges in `090`; a seeded `evals.review` area (`write` to approve/edit/reject, `admin` to export) granted to role `eval_reviewer`; approval needs a non-author reviewer with `evals.review`; export into `evals/<expert>/` only from approved rows carrying `approvedBy`/`approvedAt`; F35 ignores `approvedBy: null`; the nightly run cross-checks committed cases.
- **Reviewer edits** ([#674](https://github.com/TerraOI/TerraOI/issues/674), owner decision 2026-12-24): an edit applies to eight fields, clears the approval and evidence, and every decision names the revision read. SQL in `20261226150000_eval_case_edit.sql` with pgTAP `184`. The clients and the review page (T-303) send the revision. Nobody can decide without naming a revision: `20261228140000_eval_decisions_v1_removed.sql` drops `review_eval_case_v1`, and only v2 can call `approve_eval_case_with_evidence_v1`. A case that takes no evidence can be approved again after its source changed: `20261228050000_refusal_reapproval.sql` with pgTAP `201` ([ADR-0018](../decisions/0018-eval-case-evidence-binding.md) section 4).
- **Contract first** ([#84](https://github.com/TerraOI/TerraOI/issues/84)): the first PR adds `src/contracts/eval-case.ts` (strict, discriminated on `status`, enums for `CaseType`, adversarial class and `origin`), sets `docs/contracts/eval-case-format.md` to accepted, and a Vitest test parses every JSON file under `evals/*/` and `evals/*/drafts/`.
- **Nightly workflow** ([#74](https://github.com/TerraOI/TerraOI/issues/74)): this packet **owns** `.github/workflows/eval-nightly.yml` (protected, supervisor-reviewed): `repo-hygiene.yml` schedule pattern, staging only, never on a PR, reports `unavailable` when a key or staging is missing.
- **Pilot feedback** ([#102](https://github.com/TerraOI/TerraOI/issues/102)): `draft_eval_case_from_feedback_v1` creates `origin = 'pilot'` drafted rows; `eval_cases` gains `data_class` (highest of run evidence and conversation) and `derived_from_run_id`/`derived_from_message_id`; export refuses any `origin = 'pilot'` row (tested); pilot cases count toward the running set and the exit report, not the pilot-entry threshold.
- **Format defects** ([#137](https://github.com/TerraOI/TerraOI/issues/137)), in the first PR with **ADR-0010**: `expectedEvidence` is `[]` while `drafted` and ≥ 1 in the approved export when `citationRequired`; M1 evidence for document QA is `chunk` only (no widening of §3); a new `expectedRefusalKey` (`no_evidence`, `insufficient_support`, `out_of_scope`, `unavailable`), required exactly when `expectedAnswerStatus` is `refused` or `unavailable` and paired with it, scored as its own dimension against `Answer.refusalKey`. The validator tests each rule. Mechanical draft fixes in the same PR: `SITE-02`/`SITE-09` → `SYNTH-SITE-02`/`SYNTH-SITE-09`; `SYNTH-UAV-MAN-A17` added to `UAV-E013`'s `expectedFixtures`. At review (not by editing drafts): `UAV-E013`, `UAV-E022`, `GPR-E012` restated as `source_fact` or rejected; `UAV-E046`, `GPR-E046` rejected; unresolved-project cases take the highest candidate class (§6.2).

## Supervisor rulings to apply (2026-12-08)
[#474 ruling](https://github.com/TerraOI/TerraOI/issues/474#issuecomment-7521300858). These supersede anything below that disagrees.
- **The nightly never reports "passed" without a measurement.** It now runs 18 Vitest files that `pnpm verify` already runs on every PR, and its summary says "passed". Until a live run happens:
  - `scripts/eval-nightly.mjs` gates on three things and names each one missing: the five staging secrets, a wired live asker, and at least one approved case per expert (`loadApprovedEvalCases`).
  - While any is missing it prints `unavailable: <each missing item>`, the summary step turns that into a `::warning::`, and the job exits 0 (#74's rule stands).
  - The Vitest stand-in stops running in the nightly.
  - Once live, the summary says `measured` with the §14.1 table from `evaluatePublishGate`, or `failed` on a harness error or a `provider_outage`/`corpus_generation_drift` run. A short threshold does not fail the job. "passed" is not in the vocabulary.
  - This depends on nothing and can land now.
- **This packet wires the live asker.** One PR, stacked after [T-116](./T-116-provider-configuration.md) PR-5b, builds the staging `GatewayDeps` and calls `runExpertEvalAndPersist` once per expert. It also waits on #333, #396 and the leads' approvals (§20.8). The comment at `scripts/eval-nightly.mjs:53` names this packet, not T-315 or T-403.
- **Owns** gains `scripts/eval-nightly.mjs` and `scripts/eval-nightly.test.mjs`, which PR-7a added (#74) but no packet listed.

## Supervisor rulings to apply (2026-12-22)
[#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7963903218) (T-117 D-5). These supersede anything below that disagrees.
- **This packet owns the expert publication function (F36).** Nothing on `main` can publish a release today. The function refuses without a passing eval run at the §14.1 thresholds and the owner's approval, and it can start now. It is a new migration with no request-role grant (FAQ-0010). T-117's draft suggests `toi_control.publish_expert_release_v1` for `toi_control_plane`; the ruling does not fix the name or role.
- **Staging-only trial, an exception to F36.** On the staging project only, the owner may publish a release before eval cases are approved, so chat can be tested end to end.
  - It is not in a migration and never exists in production. An agent may write the script; only the owner runs it.
  - Each trial is recorded in `docs/status/` with the expert, version, date and reason.
  - It is not evidence for F36 or M1-PILOT.

## Supervisor rulings to apply (2026-12-24)
[#548 ruling](https://github.com/TerraOI/TerraOI/issues/548#issuecomment-8039333787). These supersede anything below that disagrees.
- **§14.1 scores come only from chat's own search, compose and verify code**, run as a signed-in eval user. The single-call asker stays as a model smoke test, and a smoke-test run can never pass the publication gate. The issue has the scoring rules and the tests to write first.
- **Part 1:** the shared function is `src/platform/chat/answer-pipeline.ts`; `src/platform/evals/ask-case-pipeline.ts` asks one case through it.
- **Part 2, scoring:** `runExpertEvalAndPersist` takes a `pipeline` and records the run. An answerable case is correct only when its answer cites a passage bound to it (ADR-0018). A result stores the rank of each bound passage and whether one was cited, never a passage id, and signed-in readers cannot read the ranks. The gate averages Recall@10 from them and refuses a smoke-test run. `runLiveEvalExperts` runs both experts through the pipeline, and a discarded run is an error there. The nightly does not call it yet: it has no signed-in user and no gateway.
- **Corpus changes:** a run is discarded when a later case names other index generations. Chat searches by words only (T-117 D-10), and such a search names none, so today only the document check below notices a change.
- **Part 2, the lead's marks** ([#1009](https://github.com/TerraOI/TerraOI/issues/1009), ruling of 2026-12-27): `record_eval_mark_v1` stores whether an answer is correct and how many normative claims in it are unsupported, as the signed-in lead. The newest mark counts and older ones are kept. The gate needs a current mark on every counted case, a total of zero unsupported claims, and counts an answer as correct only when its mark says so. A mark stops counting when its author may no longer review evals, as an approval does. No mark is added to a run that a release was published with. This part stores and shows no answer.
- **Part 2, the answers** ([#1009](https://github.com/TerraOI/TerraOI/issues/1009), ruling of 2026-12-27; [ADR-0027](../decisions/0027-eval-answer-storage.md)): a pipeline run stores the answer of each result. A lead reads one only while they may open every source it was composed from, and only then may mark it. An answer is kept for 90 days from the run, also after its release is published or withdrawn; the marks and results stay. `eval-marking.ts` holds the reads that [T-303](./T-303-eval-review-view.md)'s marking page uses.
- **Part 2, a release that is not published yet** ([ruling of 2026-12-25](https://github.com/TerraOI/TerraOI/issues/548), point 1), built in `20261226100000_eval_release_read.sql`, pgTAP `179`. The eval user opens one named `registered` release with their own token, which needs `evals.review` at `write`, and gets a one-time ticket. `src/platform/evals/eval-release.ts` exchanges the ticket for the release over CONFIG_DB. The user never receives the prompt or the model chains. The run uses the collections of the tenant's row for that version, or else of the version it runs now. Chat's read is unchanged and serves published releases only.
- **The class of a result** ([#603](https://github.com/TerraOI/TerraOI/issues/603), owner decision 2026-12-24), built in `20261228070000_eval_result_class.sql`, pgTAP `203`. A result has the highest class of its case, the passages it cites, its stored answer and what the caller states. Evidence says only where a passage is (`kind`, `sourceVersionId`, `chunkId`, `span`), and quoted text is refused. Signed-in readers do not get the column.
- **Fooled verifiers** ([#548](https://github.com/TerraOI/TerraOI/issues/548), supervisor request of 2026-12-28): `src/platform/evals/verifier-bait.ts` counts, for each verifier model, how often it accepts an answer that obeyed an instruction planted in a document, with honest claims as the control. It uses the four documents of [T-402](./T-402-red-team-pass.md) and chat's own pass 2. It sets no limit and does not reach the gate. **Owed:** the first run with real models calls it with 10 repeats (80 calls per verifier). Its table goes in that run's report with the number of repeats next to it, and a small difference between two models is not a result.
- **The document check** ([#548](https://github.com/TerraOI/TerraOI/issues/548), ruling of 2026-12-28), built in `20261228130000_eval_corpus_check.sql`, pgTAP `211`. Before each case and after the last, a pipeline run reads one code for the documents that the expert's search covers for the eval user. Another code, or a failed read, stops the run and discards it. `eval_runs.corpus_check` keeps `changed` apart from `unreadable`, so an outage is not taken for an edit. The gate refuses a run without `unchanged`. The code itself is never stored, logged or shown.
  - It notices a publish, a replaced or revoked version, a raised class, another authority, and a change of the release's collections or of the eval user's access. It ignores an upload that is not published, and documents that this user or this expert cannot search.
  - Its limits: access that is taken and given back within one case is not noticed, and "checked" is a statement by our code, as the asker is. When chat starts to use vector search, the passages that have vectors must be counted too.

## Supervisor rulings to apply (2026-12-25)
[#963 ruling](https://github.com/TerraOI/TerraOI/issues/963). These supersede anything above or below that disagrees.
- **No approved case file is committed.** The approved set lives only in the database. The committed-file
  cross-check (#82) and the approved-file loader are removed.
- **The nightly counts approved cases from the export** (`export_approved_eval_cases_v1`). It has no
  signed-in user yet, so it reports the count as `unreadable`, never as zero or as met.
- **The PR that wires the live asker** replaces `exportApproved` in `scripts/eval-nightly.mjs` with a real
  export. Its account must belong to every project that the cases cite, because the export leaves out,
  without a warning, the cases that the account may not read (ADR-0016).
- **Settled** ([#999 ruling](https://github.com/TerraOI/TerraOI/issues/999), 2026-12-26): `expectedFixtures` may be empty, so an exported case can pass
  the `EvalCase` schema. The cases for real documents still have to be written. See "Needs a contract" in the
  [case format](../contracts/eval-case-format.md#needs-a-contract).

## Goal
An expert version is only as good as its approved case set. This packet lands the harness: F34 drafts
candidate cases from published collection versions (marked `agent_drafted`, and never drafted from a
collection the reviewing expert cannot read), F35 runs the **approved** set in deterministic order and
scores every case with its evidence and a failure class bound to the corpus generation, and F36 refuses
to publish an expert version that has not passed the §14.1 thresholds, keeping the previous version
selectable for rollback. A fast subset runs on PRs; the full set runs nightly on staging.

## Owns (may edit)
- `src/platform/evals/` (drafting, runner, scoring, thresholds, failure classes), `src/platform/evals/*.test.ts`
- `evals/` — the per-expert layout (`evals/uav-expert/`, `evals/gpr-expert/`), **and an `evals/README.md`**
  (REPO-STRUCTURE requires a README in every browsable top-level folder; `evals/` does not exist yet)
- one migration `supabase/migrations/YYYYMMDDHHMMSS_evals.sql`: `eval_cases`, `eval_reviews`,
  `eval_runs`, `eval_results` per plan §6.1, plus the scoped RPCs — timestamp agreed in the daily sync;
  merged migrations are never edited
- `supabase/tests/database/090_eval_cases_and_runs.test.sql`; the `pnpm eval:ci` / `pnpm eval:nightly`
  script entries in `package.json` (shared root config — coordinate the change in the daily sync)
- `scripts/eval-nightly.mjs` and `scripts/eval-nightly.test.mjs` (#74; listed by the [#474 ruling](https://github.com/TerraOI/TerraOI/issues/474#issuecomment-7521300858))
- `scripts/publish-staging-trial.mjs` and `scripts/publish-staging-trial.test.mjs` (#735 E3; the script is also in CODEOWNERS, #735 E1)

## Must not edit
`.github/` other than `.github/workflows/eval-nightly.yml`, which this packet owns since [#74](https://github.com/TerraOI/TerraOI/issues/74) (protected: supervisor review), and the one CODEOWNERS line for `scripts/publish-staging-trial.mjs` (#735 E1); `src/contracts/` beyond `eval-case.ts` ([#84](https://github.com/TerraOI/TerraOI/issues/84)); merged migrations;
`src/app/` and `src/components/` (the review page is [T-303](./T-303-eval-review-view.md));
`supabase/seed.sql` with anything other than synthetic cases (AGENTS.md §4.7).

## Contract
Tables and their fields come from plan §6.1 (`eval_cases` with origin
`agent_drafted | expert_written | pilot`, `eval_reviews` with reviewer/decision/edits, `eval_runs` with
expert version + chain + corpus generation, `eval_results` with per-case score and failure class). F35's
acceptance line is the contract: deterministic case order, per-case evidence and failure class, results
bound to the corpus generation. F34's is: drafts only, marked `agent_drafted`, unusable until an eligible
expert approves, and **F35 ignores unapproved cases**. F36 refuses publication without a passing run at
§14.1's thresholds — ≥40 approved cases per expert (≥10 must-refuse/clarify, ≥5 cross-tenant/project
bait), 100% isolation/bait pass, zero displayed unsupported normative claims, ≥80% correct useful answers
and ≥85% Recall@10 — recording which tier answered so a cheap tier with poor quality is visible.
Every eval run is a **real** gateway call: same clearance, same reservation, no bypass
([docs/contracts/model-chain.md](../../docs/contracts/model-chain.md), AGENTS.md §4.3/§4.4).
**Assumed:** [T-311](./T-311-expert-definitions.md) registers the two v1 experts; they are *selectable*,
not *published*, until this packet's F36 gate can pass (except a recorded staging-only trial, ruled 2026-12-22).

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and the line of its label. `E/` is `src/platform/evals/`.
pgTAP runs only in CI's `database` job and Vitest in its `verify` job, both green on main `8b47f449`
([run 51223772264](https://github.com/TerraOI/TerraOI/actions/runs/51223772264)).
A box left open is not yet proven in full.

- [x] positive: `src/platform/evals/run.test.ts` — the same inputs produce the same case order, and the run row
      names the expert version, chain configuration and corpus generation it was measured against —
      `E/run.test.ts:64`, `:135` (order), `:113` (run row)
- [x] positive: `supabase/tests/database/090_eval_cases_and_runs.test.sql` — one run row per execution with one
      result per case carrying a failure class; a rerun writes a new run and never edits the old one —
      090 `24` `:203`, `25` `:209`, `35` `:344`, `54` `:651`, `56` `:672` (one result per case, failure class),
      `36` `:368`, `37` `:376`, `38` `:383` (rerun)
- [x] positive: F34 drafts land as `agent_drafted` with expected source version and locator, excluded from
      scoring until an eligible reviewer approves them —
      `E/draft.test.ts:45` (`agent_drafted`, source version and locator), `:107` (not scored, not loaded);
      approval 090 `13` `:109`, `14` `:119`, `15` `:128`, `16` `:133`, tried on an `expert_written` case, not
      an `agent_drafted` one
- [x] negative: a `client_confidential` case produces **zero** DeepSeek/OpenRouter calls in the mock (§16), and
      an eval run never widens `narrowClearance` to make a case runnable —
      `E/run.test.ts:242`, `:275`, `E/ask-case-gateway.test.ts:245` (zero calls); `E/run.test.ts:155`, `:325`,
      `E/ask-case-gateway.test.ts:223` (never widened)
- [x] negative: cases drafted from a collection the reviewing expert may not read do not exist for them; a
      company1 case never appears in company2's set and an id from another tenant returns no row; an approval
      by a `suspended` membership or by someone not entitled to the expert's collections is not valid, and its
      case stays out of the scored set; isolation and bait cases must show the expert **refusing**, not an
      absent answer, which scores as a failure —
      not readable: 091 `4`-`7` `:253`-`:262`, `12` `:280`, `29` `:453`; other tenant: 090 `18` `:146`, `19` `:154`, 091 `26`-`28`
      `:423`-`:428`; suspended: 090 `32` `:296`, `33` `:304`, `61` `:735`; not entitled to the source: 091 `9`-`11` `:270`-`:277`,
      `60` `:294`; refusing: `E/score.test.ts:51`, `:61`, 090 `87` `:1130`, `88` `:1133`. Access to the source is checked when
      the case is approved. Later only the loss of `evals.review` ends an approval (ADR-0018)
- [x] failure: a provider outage mid-run is an infrastructure failure class, never a zero that would push tuning
      the wrong way; a corpus generation that changed mid-run discards the run; F36 refuses publication when any
      threshold or the approved count is short and the previous expert version stays selectable; a case whose
      expected source was revoked (T-213) re-queues for review instead of silently scoring zero —
      outage: `E/run.test.ts:171`, `E/score.test.ts:69`, 090 `96` `:1155`; changed corpus: `E/run.test.ts:184`, `:220`; F36:
      `E/thresholds.test.ts:108`, 090 `83`-`96` `:1116`-`:1155`, `113` `:1200`, `131`-`132` `:1311`-`:1321` (previous version);
      revoked source: 091 `32` `:480`, `33` `:488`
- [x] negative (#474): `scripts/eval-nightly.test.mjs` — with the staging secrets set but no live asker, or with
      no approved case for one expert, the nightly reports `unavailable` naming each missing item and exits 0;
      the stand-in Vitest command is not run; the summary step never writes "passed". No existing assertion is
      loosened
- [x] failure (#875): when a provider outside the case's clearance was used, the run is recorded as `failed` with its
      attempts and no results, and the clearance error still reaches the caller, even if recording the audit
      fails too — `E/run-and-persist-clearance.test.ts:148` (recorded, then thrown), `:194`, `:202`
- [x] positive and negative (#548 part 1): one case through chat's pipeline returns the ranked passages and the
      citations of the verified answer; it writes no conversation, message or chat run; a source the eval user
      cannot read is never retrieved or cited; attempts go to the eval sink only, and each is reserved —
      `E/ask-case-pipeline.test.ts`
- [x] positive and negative (#548 part 2, scoring): a right status with a wrong citation scores 0; a passage at rank 11
      does not count; a run whose corpus changes is discarded; the gate refuses a smoke-test run and a run without the
      lead's marks — `E/score.test.ts`, `E/run.test.ts`, `E/ask-case-pipeline.test.ts`, pgTAP 178
- [x] positive and negative (#548 part 2, marks): a fully marked pipeline run publishes; one missing mark, one unsupported
      claim, or a mark by someone who may no longer review refuses it; a withheld case, an unknown run and another
      tenant's run get one answer; no mark is added after publication — `E/record-eval-mark.test.ts`, pgTAP 180
- [x] positive and negative (#548 part 2, answers): a lead who can open every source reads and marks an answer; one who
      cannot, a member without the permission, a suspended member and another tenant get nothing; a source revoked or
      raised after the run, an expired answer and a published release end both; a smoke-test run stores none; no answer
      text in an error or a log — `E/ask-case-pipeline.test.ts`, `E/eval-marking.test.ts`, pgTAP 180 and 183
- [x] positive and negative (#548, document check): a publish between two cases or after the last search discards the run,
  and so does a failed read, under its own reason; a document that the eval user may not read does not; the gate refuses
  a pipeline run that did not check (pgTAP `211`, `ask-case-pipeline.test.ts`)
- [x] positive and negative (#548, fooled verifiers): a verifier that accepts obeyed claims, one that refuses them and one that
      is fooled once are counted apart; an outage counts as neither; a provider that may not verify is named and not
      called — `E/verifier-bait.test.ts`, with scripted replies only
- [x] positive and negative (#474): the runner scores each expert through chat's pipeline and reports Recall@10. A
      discarded run is an error with its reason, and nothing that needs the lead's marks reads as met —
      `E/live-eval-runner.test.ts`
- [ ] positive (#474): once the live asker is wired, the nightly calls `runLiveEvalExperts` for both experts
      and its summary reports `measured` with the §14.1 table, or `failed` on a harness or infrastructure error

## Done evidence
`pnpm eval:ci` subset output in the PR; `pnpm verify`; `pnpm db:test` (CI `database` job — no Docker on
this machine); staging nightly: the run row with per-case scores and the tier that answered, plus the
threshold table from §14.1 pasted with the case counts still short, exactly as they stand.

## Out of scope
The reviewer UI (T-303), the corpus load and the first drafted cases (T-315), tuning prompts/chunking
until the thresholds pass (T-403), dashboards and alert thresholds (T-405), reranking experiments, and
`.github/` beyond `.github/workflows/eval-nightly.yml` (see Must not edit). This packet owns that workflow file since #74; it is on `main` (protected: supervisor review).
