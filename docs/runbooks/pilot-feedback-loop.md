# Pilot feedback → eval cases (plan §14.1 step 5, #102)

**Status of this runbook: prepared; the loop has not been rehearsed on staging (#396).** On `main`: `rate_answer_v1` (`20261203224000_chat_feedback.sql`, latest body `20261217220000_rate_refused_runs.sql`; [T-302](../tasks/T-302-feedback-save-knowledge.md) PR-1 [#305](https://github.com/TerraOI/TerraOI/pull/305)), the controls and `POST /chat/feedback` ([#309](https://github.com/TerraOI/TerraOI/pull/309)) and `draft_eval_case_from_feedback_v1` (`20261126170000_draft_eval_case_from_feedback.sql`, latest body `20261222160000_feedback_draft_run_question.sql`). Still missing: a chat answer to rate (`rate_answer_v1` rates a delivered answer, pgTAP `085_chat_feedback` test 5; production chat is on `main` since [#910](https://github.com/TerraOI/TerraOI/pull/910), and staging does not run it yet, [#396](https://github.com/TerraOI/TerraOI/issues/396)); named UAV/GPR reviewers (plan §18.3 "Still open"). The knowledge-submission reviewer queue ([T-302b](../tasks/T-302b-knowledge-submissions.md), [#307](https://github.com/TerraOI/TerraOI/issues/307)) and the eval review page ([T-303](../tasks/T-303-eval-review-view.md), [#306](https://github.com/TerraOI/TerraOI/issues/306)) are on `main`. This file states the loop so week 4 does not invent a second one.

**Data rule:** `expectedEvidence` is a **locator**, never quoted client text. Precedent: [#114](https://github.com/TerraOI/TerraOI/pull/114) removed two quoted payloads from drafted eval cases and raised understated data classes. The same rule applies to every draft this loop produces (AGENTS §4.7; §6.2 propagation).

## The loop, as steps

| # | Step | Who | Packet / ruling |
|---|---|---|---|
| 1 | Employee marks an answer **Incorrect** or **Suggest correction** | Employee | [T-302](../tasks/T-302-feedback-save-knowledge.md) — chat text never becomes company fact automatically (F15) |
| 2 | `rate_answer_v1` writes a `chat_feedback` rating row, not a published source (a knowledge submission is a separate, explicit save) | `AGENT` (the path T-302/T-302b owns) | [T-302b](../tasks/T-302b-knowledge-submissions.md) |
| 3 | The feedback client (`src/platform/chat/feedback.ts`) then drafts a `pilot` case with `draft_eval_case_from_feedback_v1`: the run's own question, the rated run and message ids, and any correction text. It writes **no** `expectedEvidence` locator | `AGENT` | [#102](https://github.com/TerraOI/TerraOI/issues/102): pilot cases count toward the **exit** report, not the §14.1 entry threshold |
| 4 | Eligible reviewer approves or rejects | `OWNER`-named UAV/GPR reviewer (plan §18.3) | [T-303](../tasks/T-303-eval-review-view.md); approval is a domain-expert act (§14.1, §20.8) |
| 5 | Approved pilot cases go to the **exit** report, not to F35 | `AGENT` (T-312 harness) | [T-312](../tasks/T-312-eval-harness.md); on `main`, `export_approved_eval_cases_v1` omits `origin='pilot'` cases even after approval (pgTAP `090_eval_cases_and_runs` tests 20-21; `export-approved-cases.test.ts` "refuses origin === pilot even if a row is present (#102)"), so F35 never scores them (#102) |

## What "done" looks like for one rehearsal cycle

1. One "Suggest correction" on a **synthetic** staging tenant produces a `draft` case.
2. The case carries a locator (collection / source version / chunk id shape as the contract requires, in `expectedEvidence`; the only UUID allowed in `expectedSource` is a source version id) and **zero** quoted client sentences. The draft function writes no locator (step 3), so the reviewer adds it before approval (ruling on [#1097](https://github.com/TerraOI/TerraOI/pull/1097), 2026-12-28). It stores the question and correction text as typed, so the rehearsal uses synthetic text only.
3. The next F35 run's result set does not contain that case, before or after an eligible reviewer sets `approvedBy` / `approvedAt` (pilot cases are omitted from export, #102).
4. The register row cites the run ids and labels the cycle Observed or Planned with the named blocker.

## Entry vs exit (do not collapse these)

| Gate | What pilot feedback counts for |
|---|---|
| §14.1 **entry** (≥40 approved, bait quotas) | **Not** these drafts — #102 |
| §14 **exit** (≥30 completed pilot cases / expert over ≥2 weeks) | Yes — clock starts **after** M1-PILOT (§14), not during week-4 rehearsal |

## Owner-step table

| Owner step | Blocker | Notes |
|---|---|---|
| Name UAV/GPR reviewers | plan §18.3 "Still open"; packet "The split" row 2 | Without names, step 4 is not runnable |
| Confirm pilot drafts stay out of entry threshold | #102 (recorded) | Do not re-litigate into entry counts |
| Real employees in the loop only after M1-PILOT | packet ruling S8; plan §15.2 | Rehearsal stays synthetic |

## Stop conditions

- A draft case would need to embed document prose to be useful → **stop**; store a locator and file a `needs-contract` if the locator shape is missing.
- Chat feedback is being written straight into a published collection → **stop**; that skips T-302b and F15.
- Scoring includes `draft` rows → **stop**; fix T-312 / the scorer, do not "make the number look better".
