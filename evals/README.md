# `evals/` — evaluation cases per expert

Lane 2 owns this folder ([`docs/REPO-STRUCTURE.md`](../docs/REPO-STRUCTURE.md), top-level table). The file
format, the field list, the locator rule and the provenance rule are in
[`docs/contracts/eval-case-format.md`](../docs/contracts/eval-case-format.md). Plan §14.1 owns the
workflow; TOI-ADR-17 owns the principle: **build agents draft, Company1 domain experts approve.**

## What is here

| Path | Contents |
|---|---|
| `uav-expert/drafts/`, `gpr-expert/drafts/` | F34-style candidate cases (`agent_drafted`), one JSON file per case — **56 UAV and 58 GPR** in this batch |
| `uav-expert/`, `gpr-expert/` | approved fixtures only. Empty today: no case has been approved |
| `uav-expert/documents/`, `gpr-expert/documents/` | invented documents the drafts cite, for staging only ([LOADING.md §3a](LOADING.md)); approvals based on them do not count toward pilot entry |

A **draft** is a question with expected answer points, a synthetic source reference and an expected answer
status, written before any lead has looked at it. **F35 ignores drafts** — the runner reads only
`evals/<expert-key>/*.json`, never a `drafts/` folder (plan §14.1 step 3). Placement in this tree *is* the
approval state, so a draft cannot be scored by accident.

## How a draft becomes an approved fixture

1. A UAV or GPR lead opens the case in the tenant-side review view (the week-3 packet T-303) — a lead only
   ever sees a case whose expected source they are authorized to read. Only part of that view is on `main`:
   the props-driven case-review component
   ([#321](https://github.com/TerraOI/TerraOI/pull/321),
   [`src/components/evals/case-review.tsx`](../src/components/evals/case-review.tsx)). The review read it
   needs ([#306](https://github.com/TerraOI/TerraOI/issues/306)), its route and its nav entry are still
   open, so no lead can use the view yet.
2. The lead **approves**, **edits** (returns to pending with their text; the old text is not approved) or
   **rejects** it. Reviewer identity and time are recorded server-side from `TenantContext`.
3. The approval is exported: the case is written to `evals/<expert-key>/<case_id>.json` with
   `"status": "approved"`, `approvedBy`, `approvedAt`, and `expectedEvidence` bound to a published
   `sourceVersionId` + `chunkId` + character span. A hand-moved file with no recorded reviewer is not an
   approval.

Nothing in `drafts/` here is approved, and none of it can be approved as-is: every `expected_source` names
a `SYNTH-*` fixture that is loaded in no corpus yet. For a case to count toward pilot entry, a lead binds it
to an approved company document.

## Assumptions stated plainly

- **Folder names.** `uav-expert` / `gpr-expert` are the expert keys, settled by
  [#83](https://github.com/TerraOI/TerraOI/issues/83) and seeded by T-311's migration
  ([`20261120218000_experts_and_prompts.sql:956`](../supabase/migrations/20261120218000_experts_and_prompts.sql)
  and `:986`). `uav-compliance` / `gpr` are the service keys those experts link to through
  `expert_definitions.service_key`; they never name a folder or an `expertKey`. See Blank 1 in
  [`docs/contracts/eval-case-format.md`](../docs/contracts/eval-case-format.md).
- **Validators (T-315).** `uav-expert/cases.test.ts` and `gpr-expert/cases.test.ts` parse every case
  file, require SYNTH fixtures + a §14.1 case type, refuse client-identifying patterns, and assert the
  six adversarial classes are present. They run under `pnpm test` / `pnpm eval:ci`.
- **Counts are drafted, not approved.** §14.1's pilot-entry thresholds (≥ 40 approved per expert,
  ≥ 10 must-refuse/clarify, ≥ 5 cross-tenant/project bait) are measured on **approved** cases, so this
  batch contributes material for the leads' weeks 3–4 and passes no threshold.
- `evals/LOADING.md` is the staging load runbook (T-315). `evals/retrieval/` and `evals/verification/`
  belong to T-114 / T-212 / T-215 / T-216.

## Data rule

Everything in `drafts/` is synthetic: `SYNTH-*` fixture ids, `synth-*` project keys, invented figures and
dates. No client document, client identifier, quoted document sentence or secret may be committed here
(AGENTS.md §4.6, §4.7, §4.8). Fixtures are machine-generated from the human-review workbook the leads
annotate, so the two stay in sync.
