# T-303 Eval review view for the UAV and GPR leads (plan §14.1 step 3)

Lane: 1 · Week: 3 · Protected: no · Depends on: T-102 (code halves a–d merged as #30/#50/#52/#57; staging evidence owed), T-103 (the brand validation half merged as #119; brand rows #150 and the shell #173 merged), T-312 (same week: the eval tables, `eval_cases`/`eval_reviews` and the F34 drafts must merge first; in progress, wyu610) · Status: in progress (wyuinline, handed over from wyu610 by the owner on 2026-12-22) — slice: props-driven case review component (#321, merged); slice: list and detail pages and `POST /evals/decide` on the review read of [ADR-0016](../decisions/0016-eval-case-source-readability.md) (accepted, #306); staging evidence owed
Plan refs: §14.1 (steps 1 and 3), §6.1 (Evaluation group), §15.0 ("Eval review view for UAV/GPR leads"), §18.3 (named reviewers still open), §16; F34/F35 boundary (harness is [T-312](./T-312-eval-harness.md))

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Permission and data** ([#82](https://github.com/TerraOI/TerraOI/issues/82)): build against T-312's `eval_cases`/`eval_reviews` routes and the `evals.review` permission; define no permission of your own.
- **Pilot drafts** ([#102](https://github.com/TerraOI/TerraOI/issues/102)): show `origin = 'pilot'` drafts with their data class, readable only to `evals.review` holders in the tenant.

## Page slice: what it does not close
- **Edit stays unticked.** `review_eval_case_v1` records an edit and changes nothing ([#674](https://github.com/TerraOI/TerraOI/issues/674)), so the page offers no edit, says so, and the handler refuses one.
- **Evidence is not bound at approval.** The [format contract](../contracts/eval-case-format.md) (§3) binds `expectedEvidence` when the lead approves, and an approved case that requires a citation is invalid without it. Nothing can attach evidence yet ([#674](https://github.com/TerraOI/TerraOI/issues/674)), so the page and the handler refuse to approve such a case. They ask the `EvalCase` contract about the approved form of the case, so any other case it would reject is refused too. The refusal covers ordinary F34 answerable drafts, so approving one waits on that ruling. A pilot draft is never exported and is exempt (owner's ruling, 2026-12-22, confirmed [on #674](https://github.com/TerraOI/TerraOI/issues/674#issuecomment-7998560430)): it can be approved without evidence, and without saying whether it needs a citation, if nothing else blocks it.
- **The export keeps the quote.** `exportedCaseToEvalCaseJson` copies `quotedText` from stored evidence into the case file, and `EvalCase` rejects it there. It matters once evidence can be bound; it is Lane 2's to fix, with #674. The approval check here leaves the quote out.
- **Second decision.** The handler refuses a decision on any case that already has one, except a case whose source was revoked or superseded, or whose evidence no longer holds: that one can be rejected unless its latest review is already a rejection, and the page shows the latest review as history (owner's ruling, 2026-12-22). Two decisions sent at the same moment can still both be recorded, and the later one wins: only SQL can close that (#674).
- **Revoked or superseded source.** ADR-0016 returns such a case to reviewers in its source's audience. The list and the case page show the source state, and the page and the handler refuse approval; it can only be rejected. A case whose stored evidence no longer holds (`evidence_outdated`, [ADR-0018](../decisions/0018-eval-case-evidence-binding.md)) is treated the same way here, except that the page advises leaving it for now: once the page can approve with evidence, that is the way back. A withheld case still looks absent, so the page gives it the same answer as an unknown id. That includes a pilot draft whose rated answer cited a source that was later revoked.
- **Evidence can be chosen, not attached.** `/evals/<case id>/evidence` ([ADR-0018](../decisions/0018-eval-case-evidence-binding.md) slice 4) finds a passage, opens its document and keeps up to ten quotes while the page is open. No page links to it until slice 5 sends the quotes with the approval.
- **No nav entry yet.** Nothing in the app reads whether a member holds `evals.review`; the page is reached at `/evals`. How the shell learns it is part of [#658](https://github.com/TerraOI/TerraOI/issues/658).

## Marking slice (#548, [#1009](https://github.com/TerraOI/TerraOI/issues/1009))
`/evals/marking` lists the finished pipeline runs, then the cases of one run, then one answer beside its question and expected points, with the mark: correct or not for an answerable case, and the number of unsupported normative claims for every case. `POST /evals/mark` records it. The reads and the rules are [T-312](./T-312-eval-harness.md)'s, in [ADR-0027](../decisions/0027-eval-answer-storage.md).
- **An answer the lead cannot read** is one fixed sentence without a reason, and has no form. SQL refuses the mark too.
- **After publication** an answer can still be read for the rest of its 90 days. A mark on the run that the release was published with is refused with a sentence that says why.
- **A case that was edited or approved again after the run** ([#674](https://github.com/TerraOI/TerraOI/issues/674)) is neither listed nor counted: its question is no longer the one that was answered, and the gate ignores that result. The page reads the list last, so a change while it loads is noticed too.
- **The numbers count what this lead may read.** A case that is withheld from them (ADR-0016) still needs a mark by someone else.

## Goal
The Company1 UAV lead and GPR lead sign in on their tenant host and see **only the candidate eval
cases their own authorization allows them to see**, each with its question, expected answer points,
expected source version and locator, and case type. They approve, edit or reject; the reviewer and the
time are recorded server-side, and nothing unapproved can enter a scored run. This is the human half of
TOI-ADR-17: agents draft, domain experts approve, and the pilot entry thresholds depend on it.

## Owns (may edit)
- `src/app/(tenant)/evals/`, `src/components/evals/` (case list, case detail, approve/edit/reject
  controls, the "why this case" panel showing the cited source locator)
- `src/components/tenant-shell/` (one nav entry, visible only to a member holding the review permission)
- `src/components/evals/*.test.tsx`
- no migration: the tables and the scoped RPCs are [T-312](./T-312-eval-harness.md)'s protected work

## Must not edit
`src/platform/evals/` and `evals/` (Lane 2 owns the harness and the approved fixture export),
`src/contracts/`, merged migrations, `supabase/seed.sql` (the review permission area is a decision, not a
data change this packet may make — see Contract); nothing in Lane 2 paths
([COORDINATION.md §2](../../docs/COORDINATION.md)).

## Contract
Reads and decides through the Lane 2 RPCs over `eval_cases` and `eval_reviews` as named in plan §6.1
(org, expert, question, expected answer points, expected source versions, origin
`agent_drafted | expert_written | pilot`; reviewer, decision, edits). The reviewer identity comes from
`TenantContext` ([`tenant-context.ts`](../../src/contracts/tenant-context.ts)), never from the page body
(AGENTS.md §4.1). A case is listed only when its expected source version passes the same read predicate
as retrieval, because §14.1 step 1 drafts only from collections the reviewing expert may see;
[docs/contracts/knowledge-and-jobs.md](../../docs/contracts/knowledge-and-jobs.md) governs that source's
state, and a revoked source makes its case invalid. §14.1 step 3 is the rule the UI must enforce:
approve, edit or reject, with reviewer and time recorded.
**Decision owed before claiming:** no packet owns who counts as an eligible reviewer. `seed.sql` seeds
only `chat.ask`, `knowledge.read`, `projects.read`, `knowledge.admin`, `members.admin` and
`projects.admin` permission areas, so an `evals.review` area is a scope decision for the supervisor, and
plan §18.3 still lists "Named UAV and GPR evaluation reviewers" as open (§20.8 makes that a human step).
This packet assumes a permission area named by the supervisor and adds no grant of its own.

## Acceptance tests (write first)
- [ ] positive: `src/components/evals/case-review.test.tsx` — a lead sees a drafted case with question,
      expected answer points, expected source version and locator, and case type, and approving records
      the reviewer and the time from the session
- [ ] positive: an **edit** returns the case to a pending decision rather than approving the old text, and
      the approved set is what Lane 2's export returns (no approved case is committed, #963)
- [ ] negative: a company1 lead never sees a company2 case, and a case id from another tenant returns no row
      and no existence signal
- [ ] negative: a case whose expected source is a Site A `client_confidential` version is hidden from a
      reviewer outside Site A and shown to a member of it; approving can never attach a source version the
      reviewer may not read
- [ ] negative: a `suspended` membership (`left@company1.test`) sees and decides nothing, a member without the
      review permission gets no nav entry and a refusal from the RPC, only `agent_drafted` cases appear as
      drafts, and a case drafted from a collection the reviewer cannot see is not listed even for a guessed id
- [ ] failure: approving a case whose expected source has been revoked (T-213) is refused; a second decision on
      the same case is refused or recorded as a conflict, never silently overwritten; a decision posted with a
      forged reviewer, an unknown case type or an answer-point list that names no source is a validation error
      and leaves the case in its previous state

- [x] positive and negative (marking, #548): a lead reads an answer with its citations and marks it, and the saved mark
      shows after a reload; an answer that cannot be read shows one fixed sentence and no form; a forged tenant or lead,
      a missing CSRF token, another origin and a broken body are refused — `marking/page.test.tsx`, `marking-http.test.ts`

## Done evidence
`pnpm verify`; staging: as the seeded Company1 lead, approve 10 drafted cases and reject 2, edit one and
show it back in pending, then show the same case ids on the company2 host return nothing and that
the export returns only approved cases. The **count** evidence for §14.1's pilot-entry thresholds
(≥40 approved per expert, ≥10 must-refuse/clarify, ≥5 cross-tenant/project bait) is T-315's row.

## Out of scope
The harness, scoring and the CI/nightly runs (T-312), drafting cases (F34, Lane 2, and T-315's staging
run), authoring cases from domain knowledge in the browser beyond approve/edit/reject, dashboards and
alerting (T-405), naming the reviewers and granting their accounts (plan §20.8 human-only), and any
cross-expert coordinator (deferred after M1, §15.0).
