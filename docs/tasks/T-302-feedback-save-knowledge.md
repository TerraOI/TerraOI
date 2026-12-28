# T-302 Feedback buttons, "Save as knowledge" (F15) and the reviewer queue UI

Lane: 1 · Week: 3 · Protected: yes (`supabase/migrations/` — the feedback rows, plus the FAQ-0024 containment and FAQ-0025 derived-citations migrations; see Owns) · Depends on: T-111, T-104, T-202, T-203, T-213 · Status: in progress (wyuinline, handed over from wyu610 by the owner on 2026-12-22; [#401](https://github.com/TerraOI/TerraOI/pull/401) (feedback bodies are capped) merged; the read check for approved notes ([#938](https://github.com/TerraOI/TerraOI/issues/938) part (a)) merged as [#960](https://github.com/TerraOI/TerraOI/pull/960), and the [#642](https://github.com/TerraOI/TerraOI/issues/642) fix, an eval draft's question is the rated run's own, as [#663](https://github.com/TerraOI/TerraOI/pull/663)) — merged: rating rows (`chat_feedback`, `rate_answer_v1`, `085`, client) [#305](https://github.com/TerraOI/TerraOI/pull/305); the Useful / Incorrect / Suggest correction controls and `POST /chat/feedback` [#309](https://github.com/TerraOI/TerraOI/pull/309); the save form with audience confirm, `SubmissionReview` [#323](https://github.com/TerraOI/TerraOI/pull/323); FAQ-0024 audience containment [#337](https://github.com/TerraOI/TerraOI/pull/337); FAQ-0026 audience client [#340](https://github.com/TerraOI/TerraOI/pull/340); FAQ-0025 server-derived citations [#349](https://github.com/TerraOI/TerraOI/pull/349); by wyuinline, the D-62 run-class floor [#365](https://github.com/TerraOI/TerraOI/pull/365) and the FAQ-0027 publishable key on the feedback RPCs [#386](https://github.com/TerraOI/TerraOI/pull/386); tests pinning `audience_refused` to 409 in the submission handler [#388](https://github.com/TerraOI/TerraOI/pull/388) and the audience read refusing a missing or refused run [#389](https://github.com/TerraOI/TerraOI/pull/389). The **Save as knowledge** control and the save form's wiring are built on branch `t-302-save-as-knowledge`, on the audience read of FAQ-0024 to FAQ-0026 (the audience half of [#307](https://github.com/TerraOI/TerraOI/issues/307)). The reviewer queue screens merged as [#747](https://github.com/TerraOI/TerraOI/pull/747), on the submission list RPC of [#746](https://github.com/TerraOI/TerraOI/pull/746). Remaining: staging evidence (Done evidence)
Decided (rulings below): [#41](https://github.com/TerraOI/TerraOI/issues/41) (`create_collection_v1` has no owner), [#39](https://github.com/TerraOI/TerraOI/issues/39) (who may publish, hence who may approve), [#21](https://github.com/TerraOI/TerraOI/issues/21) (whether a data-class raise cascades to derived rows)
Plan refs: §7.4, §6.1 (Employee knowledge capture), §6.2, §15.0 ("Feedback buttons + Save as knowledge"),
§16 (Tenant/source ACL row); F15 (the review decision itself is [T-213](./T-213-review-publish-revoke.md)'s F13/F14)

## Supervisor rulings to apply (2026-12-05)
- **Which answers can be rated** ([#446 ruling](https://github.com/TerraOI/TerraOI/issues/446), [FAQ-0030](../FAQ.md)): under a `refused` answer, show **Incorrect** and **Suggest correction** only (no Useful, no Save as knowledge); `answered` and `partial` keep all four. `src/platform/chat/feedback.ts` passes `caseType: "answerable"` for Incorrect and Suggest correction, whatever the run status: today it passes none, so every pilot draft lands as `must_refuse`. A test that fails on today's code pins it. The SQL half is T-302b's.

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Split decided** ([#73](https://github.com/TerraOI/TerraOI/issues/73)): this packet owns the four answer controls, the submission form and the reviewer queue screens, and calls [T-302b](./T-302b-knowledge-submissions.md)'s routes; it writes no knowledge table. Gates #41, #39 and #21 are answered.
- **Audience containment** (owner ruling 2026-12-03, [FAQ-0024](../FAQ.md), [#337](https://github.com/TerraOI/TerraOI/pull/337)): this packet owns the server half of [FAQ-0018](../FAQ.md) as well as the screens. That covers the containment re-check in `submit_employee_knowledge_v1` and the `knowledge_submission_audiences_v1` read, in one migration, together with their `087` cases. The rest of the submission table, the RPC and the routes stay [T-302b](./T-302b-knowledge-submissions.md)'s. The amendment to "Writes no knowledge table" is narrow: T-302 writes no table it does not own and adds no route under `src/app/api/knowledge/`.
- **Audience client** (owner ruling 2026-12-03, [FAQ-0026](../FAQ.md), [#340](https://github.com/TerraOI/TerraOI/pull/340)): this packet also owns the TypeScript client for the audience read and the typed `audience_refused` refusal, in the named parts of `src/platform/knowledge/` listed under Owns. T-302b keeps the rest of that folder and the routes.
- **Server-derived citations** (owner ruling 2026-12-03, [FAQ-0025](../FAQ.md)): a follow-up to [#337](https://github.com/TerraOI/TerraOI/pull/337), in this packet's containment migration scope (FAQ-0024). For `answer` and `correction`, the submit and the audience read derive the cited set from the caller's own run's `agent_run_evidence` and refuse client ids outside it. The form sends the run id, not a citation list. It does not block #337.
- **Eval drafts** ([#102](https://github.com/TerraOI/TerraOI/issues/102)): when an `Incorrect` or `Suggest correction` rating is saved, call T-312's `draft_eval_case_from_feedback_v1`; the draft itself is T-312's.

## Goal
Every delivered answer carries **Useful**, **Incorrect**, **Suggest correction** and **Save as
knowledge**. Ratings are evaluation signals and never rewrite the stored answer. A save opens a
submission holding the proposed text, the provenance of the answer it came from, and an audience the
employee confirms; a reviewer approves or rejects it under the collection's policy and it becomes a
normal versioned source. Chat text never becomes company fact by itself (§7.4).

## Owns (may edit)
- `src/components/chat/` (the four controls, their disabled/failed states), `src/components/knowledge/`
  (submission list and the review queue page), `src/app/(tenant)/knowledge/submissions/` (including
  `audiences/`, the `POST` read of the audiences a run allows; the submission itself goes to T-302b's route)
- `src/app/(tenant)/chat/feedback/` (the `POST /chat/feedback` route only; the rest of `src/app/(tenant)/chat/`
  stays T-203's — owner ruling 2026-12-03, [FAQ-0016](../FAQ.md))
- `src/platform/chat/` (feedback read/write calls over [T-104](./T-104-chat-skeleton.md)'s tables)
- one migration `supabase/migrations/20261203224000_chat_feedback.sql` (merged in
  [#305](https://github.com/TerraOI/TerraOI/pull/305); never edited) for the rating rows only —
  `(run_id, user, kind, correction_text?)`, one rating per user per run, under RLS
- one migration `supabase/migrations/20261203216000_submission_audience_containment.sql`
  (FAQ-0018 containment and its read; owner ruling 2026-12-03, [FAQ-0024](../FAQ.md)), plus its two
  functions' rows in `supabase/tests/database/001_function_privileges.test.sql`
- the FAQ-0018 audience-containment cases in `supabase/tests/database/087_knowledge_submissions.test.sql`
  (shared with T-302b, which keeps the file's other cases)
- one migration `supabase/migrations/20261203219000_submission_derived_citations.sql` (merged in
  [#349](https://github.com/TerraOI/TerraOI/pull/349); FAQ-0025), plus its
  `knowledge_submission_audiences_v1(uuid, uuid[], uuid)` row in `001_function_privileges.test.sql`, the
  FAQ-0025 cases it adds to `087`, and its FAQ-0025 edits to T-302b's `087` tests 7, 15 and 21 (#349;
  review N1 calls 15 by its section header, 12). The D-62 migration `20261203223000_submission_run_class_floor.sql`
  ([#365](https://github.com/TerraOI/TerraOI/pull/365)) is wyuinline's and is not claimed here
- one migration `supabase/migrations/20261223132000_audience_read_data_class.sql` (owner approval:
  [#307 ruling](https://github.com/TerraOI/TerraOI/issues/307#issuecomment-7998559543), row 6): the audience read applies the
  submit's data-class rule through the shared `submission_data_class`. It restates
  `submit_employee_knowledge_v1` with only its class block changed. Plus the helper's row in
  `001_function_privileges.test.sql` and `087` tests 94-108
- in `src/platform/knowledge/` ([FAQ-0026](../FAQ.md)), shared with T-302b:
  - the `knowledge_submission_audiences_v1` client and the `audience_refused` DETAIL classifier in
    `submission-rpc.ts`;
  - the `audience_refused` status mapping in `submission-handlers.ts`;
  - `submission-audience.test.ts`, and the cases for these in `submission-handlers.test.ts` and
    `submission-rpc.loopback.test.ts`
- `src/contracts/database.types.ts` regenerated from CI only ([FAQ-0009](../FAQ.md)); no hand edits
- `supabase/tests/database/085_chat_feedback.test.sql`, `src/components/chat/feedback.test.tsx`,
  `src/components/knowledge/submission-review.test.tsx`

## Must not edit
`src/platform/knowledge/` other than the named parts under Owns ([FAQ-0026](../FAQ.md)), and `src/app/api/knowledge/` (Lane 2 owns knowledge writes and its route
folders, [FAQ-0005](../../docs/FAQ.md)); `src/contracts/` other than the CI-generated
`database.types.ts`; merged migrations; the chat tables T-104
creates beyond adding this packet's own feedback table. Ask for anything outside this list through
[COORDINATION.md §2](../../docs/COORDINATION.md) rather than editing it.

## Contract
F15 `submitEmployeeKnowledge` per plan §11: user correction/note + explicit audience and provenance,
submission/review lifecycle, and the rule that chat text never automatically becomes company fact.
`knowledge_submissions` fields come from §6.1; the text inherits the **highest** data class of the
answer it cites ([`maxDataClass`](../../src/contracts/data-class.ts), §6.2) and can be raised by a
reviewer but never lowered. Approval reuses T-213's `review_decision_v1` and the publication rules in
[docs/contracts/knowledge-and-jobs.md](../../docs/contracts/knowledge-and-jobs.md); independence is
compared against the server-set author, never a client-supplied one (#8).
**Split (historical; decided by [#73](https://github.com/TerraOI/TerraOI/issues/73), see the rulings above — the Lane 2 half is [T-302b](./T-302b-knowledge-submissions.md)):** §20.2 assigns F15 to Lane 2 while §20.3 lists T-302 in
the Lane 1 column, and no packet lists `knowledge_submissions` or its RPC in "Owns" — the same class of gap as
[#41](https://github.com/TerraOI/TerraOI/issues/41). This packet assumes Lane 1 owns the pages and the
rating rows and **calls** a Lane 2 `submit_employee_knowledge_v1`, and it needs the supervisor to
confirm that split (and answer #39, who may publish, and #21, whether a class raise cascades). Nothing
here writes a knowledge table. Identity into Postgres is settled: #37 closed with option (b), the opaque
session plus the user's own access token, so a submission is written as the user, under RLS.

## Acceptance tests (write first)
- [x] positive: `src/components/chat/feedback.test.tsx` — a rating on a delivered answer writes one row keyed
      to the `run_id` and never mutates the answer, and "Suggest correction" carries its text into the
      submission draft rather than into the answer
      — `feedback.test.tsx:39`; 085: 5, 7, 9; a completed answer refuses any change 165: 9-14; the correction goes
      to the draft `save-knowledge.test.tsx:601`
- [x] positive: `src/components/knowledge/submission-review.test.tsx` — the save form shows the answer's cited
      sources and requires the employee to confirm the audience before submitting
      — `submission-review.test.tsx:50`, `:56`; `save-knowledge.test.tsx:329`
- [x] positive: `supabase/tests/database/085_chat_feedback.test.sql` — a second rating from the same user for
      the same run updates that one row rather than adding a second signal
      — 085: 6, 7, 9 (`:84`-`:97`)
- [x] negative: same file — another tenant sees no rating or submission row, a company2 user cannot name a
      company1 collection as the audience (composite FK `23503`), and a `suspended` membership
      (`left@company1.test`) can neither rate, save nor review
      — 085: 20 and 087: 16 (no row seen), 085: 24 (`23503`), 085: 18 (rate), 087: 18 (save), 085: 26 with 28
      (review)
- [x] negative: a member of neither project cannot save an answer whose evidence is Site A-only; the reviewer of
      a `client_confidential` submission must belong to the bound project; the author never appears as an
      eligible approver of their own submission; a save cannot widen an audience or lower a class (audiences
      are compared by containment, computed and re-checked on the server: [FAQ-0018](../FAQ.md)), and the
      stored class equals the highest class of the answer's dependencies even when a "public" collection is
      picked
      — 087: 53 with 52 as control; 085: 25, 27, 28; 087: 15 and 088: 7 (own submission); 087: 35-39 (audience), 34,
      82, 85 (class), 20, 21 (a public collection is refused, so nothing of a higher class lands in it)
- [x] failure: saving after the cited source was revoked (T-213) or project membership was removed (T-214) is
      refused with a re-read, not saved with a broken citation; a forged `run_id` from another conversation is
      refused; instruction-shaped correction text is stored as data and never obeyed (§4.8); an empty or
      oversized submission is a validation error with no partial write
      — 087: 109-113 (access lost after the answer was given, by leaving the project and by `revoke_source_v1`); the
      form reads again `save-knowledge.test.tsx:515`; run id 087: 57, 58, 085: 11, 16; stored as data 085: 6, 9; an
      approved note reaches chat as an ordinary passage (197: 7, 11), and instructions in passages are not obeyed
      `document-bait.loopback.test.ts`; empty or oversized 085: 13, 15, 29-33, 087: 89-93

## Done evidence
`pnpm verify`; `pnpm db:test` for the rating table (CI `database` job here); staging: rate one answer
three ways, save it as knowledge into a Site A collection, approve it as a different reviewer, then show
the same submission id requested on the company2 host returns nothing and the author cannot approve it.

## Out of scope
The `knowledge_submissions` table and its RPC unless the supervisor assigns them here (Contract above),
notification subscriptions (F27, later), saved-answer revalidation jobs (plan §15.0 deferred), turning
"Incorrect"/"Suggest correction" into eval cases (T-312/T-315), review-queue polish beyond the list,
and any training use of tenant data (§7.4: none by default).
