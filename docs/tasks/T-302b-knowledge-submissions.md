# T-302b Knowledge submissions: table, routes and promotion (F15 data path)

Lane: 2 · Week: 3 · Protected: yes (`supabase/migrations/`, `src/app/api/knowledge/`, `src/contracts/`) · Depends on: T-213 · Status: done — merged as **PR-1** [#269](https://github.com/TerraOI/TerraOI/pull/269) SQL + `087`, **PR-2** [#270](https://github.com/TerraOI/TerraOI/pull/270) routes + payload contract (ADR-0013) and **PR-3** [#289](https://github.com/TerraOI/TerraOI/pull/289) production wiring (all 2026-11-26); every acceptance box below is ticked. Follow-up in progress (wyuinline): the list read T-302 asked for in [#307](https://github.com/TerraOI/TerraOI/issues/307), decided in [ADR-0017](../decisions/0017-knowledge-submission-list-read.md); the submission retry id [#835](https://github.com/TerraOI/TerraOI/issues/835), decided in [ADR-0020](../decisions/0020-knowledge-submission-retry-id.md); the names read for [#824](https://github.com/TerraOI/TerraOI/issues/824), [ADR-0021](../decisions/0021-submission-names-read.md); the citation limit [#953](https://github.com/TerraOI/TerraOI/issues/953), in `20261225220000_citation_limit.sql` with pgTAP `167`; the slow review queue [#983](https://github.com/TerraOI/TerraOI/issues/983) (options 1 and 2), in `20261226065000_review_queue_reads.sql` with pgTAP `174`. A limit on open notes per person (option 3) waits for a number from real use.
Plan refs: §6.1 (line 329), §6.2, §7.4, §9 route table, §11 F15; FAQ-0005; decided in [#73](https://github.com/TerraOI/TerraOI/issues/73)

## Supervisor rulings to apply (2026-12-23)
Built together in `20261224130000_approved_note_class.sql` ([ADR-0017](../decisions/0017-knowledge-submission-list-read.md) decision 7), pgTAP `138` and `139`.
- **Class of an approved note** ([#537](https://github.com/TerraOI/TerraOI/issues/537)): the new version takes its collection's class, read `for share`. `source_versions` refuses an insert below the class of the collection.
- **Cited sources at review time** ([#673](https://github.com/TerraOI/TerraOI/issues/673)): approve works out the note's class again from its cited versions. A note is hidden from a reviewer who cannot read every version it cites. An unknown id, an unreadable collection and a hidden note all give `P0002`.
- **Duplicate note** ([#683](https://github.com/TerraOI/TerraOI/issues/683)): approving a note whose text is already live in the collection gives its own reason, and a dead copy does not block it. Built in `20261225230000_duplicate_note.sql`, pgTAP `169`.
- **Earlier copy** ([#683](https://github.com/TerraOI/TerraOI/issues/683)): the submission queue says that an identical note or document was rejected or revoked before, when, and in which collection, if the reviewer can read that copy. Built in `20261226020000_note_earlier_copy.sql`, pgTAP `171`.
- **Not in this change:** what happens when a source is raised or revoked after the approval ([#938](https://github.com/TerraOI/TerraOI/issues/938)).

## Supervisor rulings to apply (2026-12-05)
Follow-up work after this packet's merged PRs:
- **Which runs can be rated** ([#446 ruling](https://github.com/TerraOI/TerraOI/issues/446), [FAQ-0030](../FAQ.md)): one forward migration, timestamped after every migration on `main` and in the open queue, in which `rate_answer_v1` accepts `answered`, `partial` and `refused` runs and refuses `running` and `unavailable`. Built in `20261217220000_rate_refused_runs.sql`, as a list of accepted statuses, so a status added later is refused. pgTAP in `085` tests 41-47: `unavailable` refused, `refused` accepted.
- **Whitespace-only text** ([#443](https://github.com/TerraOI/TerraOI/issues/443)): the same migration may trim all whitespace, not only spaces, in the not-empty checks of `submit_employee_knowledge_v1` and `rate_answer_v1`, with `085` cases for tab-only and newline-only input.

## Goal
"Save as knowledge" creates a **submission**, never a source. A reviewer who is not the author
approves or rejects it, and an approved submission is promoted through the normal source pipeline, so
there is one write path into the corpus. [T-302](./T-302-feedback-save-knowledge.md) (Lane 1) builds
the screens and calls these routes.

## Owns (may edit)
- one migration for `knowledge_submissions`
- `src/app/api/knowledge/submissions/` (`POST /api/knowledge/submissions`,
  `POST /api/knowledge/submissions/:id/review`)
- the submission payload contract in `src/contracts/`, with its ADR
- `supabase/tests/database/087_knowledge_submissions.test.sql` ([COORDINATION.md §6b](../COORDINATION.md)),
  except its FAQ-0018 audience-containment cases, which [T-302](./T-302-feedback-save-knowledge.md) owns
  together with the containment migration (owner ruling 2026-12-03, [FAQ-0024](../FAQ.md))
- note: in `src/platform/knowledge/`, T-302 owns the audience-read client, the `audience_refused`
  classifier and status mapping, `submission-audience.test.ts` and those cases in the handler and
  loopback tests ([FAQ-0026](../FAQ.md)); this packet keeps the rest of those files

## Must not edit
`src/components/`, `src/app/` outside `api/knowledge/submissions/`; merged migrations; T-213's
review functions (call them).

## Contract
- `knowledge_submissions`: proposed text, provenance (the run and the cited source versions),
  audience, author, reviewer, expiry/review date, state `submitted → approved | rejected | withdrawn`,
  and `data_class`.
- **Data class** is the highest among its inputs: the answer's cited sources and the conversation
  context (§6.2; AGENTS.md §4.4). It can be raised, never lowered, and the target collection must
  clear it.
- **Who may submit:** an active member who can read the target collection (a proposal; it does not
  need `knowledge.write`, [#39](https://github.com/TerraOI/TerraOI/issues/39)).
- **Who may approve:** an eligible reviewer for that collection who is **not the author**
  (separation of duties; [#8](https://github.com/TerraOI/TerraOI/issues/8)).
- **On approval:** a `knowledge_sources` row of kind `note` plus a source version, which then follows
  the normal pipeline and publication policy (T-213). A promoted answer is never counted as independent
  corroboration of the sources it cited (§7.4).

## Acceptance tests (write first)
- [x] positive: a member submits; a non-author reviewer approves; a `note` source version is created
      and enters the pipeline (**PR-1** / `087`)
- [x] negative: RLS — another tenant, another project, a deactivated member (**PR-1** / `087`)
- [x] negative: the author cannot approve their own submission (**PR-1** / `087`)
- [x] negative: a submission's class is never lower than its inputs, and a collection that does not
      clear it is refused (**PR-1** / `087`)
- [x] privileges ([#60](https://github.com/TerraOI/TerraOI/issues/60)): functions revoked and granted
      by name (**PR-1** / `001` allow-list)
- [x] failure: a duplicate review request does not create a second source (**PR-1** / `087`)
- [x] positive: HTTP routes + loopback (PR-2) — `submission-rpc*.test.ts`, `submission-handlers.test.ts`
- [x] contract ADR for submission payload (PR-2) — ADR-0013 + `src/contracts/knowledge-submission.ts`

## Done evidence
`pnpm verify`; the CI `database` job green with `087_knowledge_submissions.test.sql`; loopback route
tests (COORDINATION.md §6a).

## Out of scope
The screens (T-302); ratings (T-302); eval drafts from feedback (T-312, [#102](https://github.com/TerraOI/TerraOI/issues/102)).
