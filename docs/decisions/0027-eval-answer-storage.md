# ADR-0027 Eval answers are stored for the lead who marks them

Status: **proposed**, waiting for the supervisor's ruling on [#1009](https://github.com/TerraOI/TerraOI/issues/1009). It is built on option 1 and on the assumptions written there · Date: 2026-12-26 · Deciders: the supervisor; Lane 2 (implementation, T-312)
Plan refs: §6.2, §12.1, §14.1; F35, F36
Related: [ADR-0016](0016-eval-case-source-readability.md) (who may read an eval case), [ADR-0018](0018-eval-case-evidence-binding.md) (attached evidence), [#555](https://github.com/TerraOI/TerraOI/issues/555) and [#938](https://github.com/TerraOI/TerraOI/issues/938) (stored chat answers)

## Context

§14.1 asks a lead to say whether each eval answer is correct and how many of its normative claims are unsupported. An eval run stored scores only, so there was no answer to read. An answer can hold text of any source that the person who ran the eval may open, and other leads may not open all of them.

## Decision

1. `record_eval_run_v1` stores the verified answer of each result of a `pipeline` run in `eval_answers`, in the same transaction. A smoke test has none, and one that sends an answer is refused. A case that ended in an outage has none.
2. The table has RLS on, no policy and no grant. The only way to read an answer is `get_eval_answer_v1`, with the reader's own token.
3. An answer is returned only to an active member with `evals.review` at `write`, who may read the case (ADR-0016) and may read **every source version the answer was composed from** at that moment, by chat's own predicate (`source_version_is_readable`, #555). It is also hidden when one of those sources now has a higher class than the answer was stored with, as an approved note is (#938).
4. **Composed from, not only cited.** The verifier keeps a claim or a summary that is only partly supported, so either can hold text of a passage that nothing cites. A refusal for lack of support, and a note such as "used 8 of 12 retrieved chunks", also say something about passages that nothing cites. The other notes are fixed platform sentences. So the ids of all source versions in the composer's input are stored for the check. They are never returned, and no text, passage id or rank of an uncited passage is stored with the answer.
5. An answer that may not be read gives the same result as one that does not exist: no row.
6. `record_eval_mark_v1` refuses a mark from someone who cannot read the answer at that moment, with the refusal an unknown case gets. The check comes after the function has locked the release, so a publication or withdrawal that commits while the mark waits is seen.
7. An answer is kept until its release is published or withdrawn, or for 90 days, whichever is first. One function says so for the write, the read and the daily clean-up, so an expired answer is refused before the clean-up has run. Results and marks stay.
8. The text of an answer is never logged and never put in an error.

## Consequences

- The person who ran the eval can read all of its answers while their access lasts. A lead outside one of the projects cannot mark every answer, so that run cannot publish until someone who can does.
- **Nobody can check a mark against its answer after publication.** #1009 gave later checking as a reason to store answers, and it also proposed deleting them at publication. The two do not fit together. This follows the deletion rule: the marks stay as the record, the text goes. Keeping answers for the full 90 days instead is one condition in `eval_answer_is_kept`.
- The rule covers every run of the release, so a run of a release that is already published stores no answers and cannot be marked.
- Revoking a source, or raising its class, during marking ends the marking of the affected answers. The run must be repeated.
- The ids of the composer's inputs are what the eval runner states, as `asker` is. A cited source is always added to them. Someone with `evals.review` at `write` who calls the function by hand could leave out an uncited one, but could only write text they already have.
- The quotes of a revoked source stay in the table, unreadable, until the clean-up, as they do in chat.

## Alternatives considered

- **Check the cited sources only.** Simpler, and closer to the words of #1009, but text of an uncited source could reach a lead who may not open it (decision 4).
- **Store only the claims.** The lead would not see what a chat user sees, and a partly supported claim has the same problem.
- **Raise the stored class when a source is raised, as chat does.** The lead's access to the source is checked anyway, so this adds a change to `review_reclass_v1` for no gain.
- **Ask again at marking time** (#1009, option 2). A new answer is not the one that was scored.
