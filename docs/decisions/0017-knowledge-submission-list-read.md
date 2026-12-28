# ADR-0017 Knowledge submission list read (F15)

Status: **accepted** · Date: 2026-12-22, accepted 2026-12-23 · Deciders: the repository owner ([ruling on #307](https://github.com/TerraOI/TerraOI/issues/307#issuecomment-7998559543), [decisions on #746](https://github.com/TerraOI/TerraOI/pull/746#issuecomment-7998573747)); Lane 2 (implementation, T-302b)
Plan refs: §4.3, §6.2, §7.4, §11 F15; [FAQ-0010](../FAQ.md), FAQ-0011, FAQ-0015, FAQ-0018, FAQ-0025
Related: [ADR-0013](0013-knowledge-submission-payload.md) (submission request payload; unchanged)

## Context

T-302b merged the RPCs that submit, review and withdraw a knowledge submission. Nothing lists submissions, so T-302 cannot build its reviewer queue. A page cannot read `knowledge_submissions` directly: PostgREST gives it no tenant scope, so the row policies match nothing (FAQ-0011).

#307 asks for two reads:

1. `list_knowledge_submissions_v1`, for the reviewer queue and a member's own submissions.
2. `list_submission_collections_v1`, for the audience picker in the save form.

## Decision

1. **Add `list_knowledge_submissions_v1(p_organisation_id, p_scope)`** in `20261223131000_list_knowledge_submissions.sql`, with a strict client in `src/platform/knowledge/submission-list.ts`. It is `SECURITY INVOKER`, so the merged row policies stay the ceiling and the function only narrows them. No table, policy or merged function changes.

   | Scope | Rows | Order |
   |---|---|---|
   | `own` | the caller's submissions, in any state | newest first |
   | `review` | open submissions by other people, for a caller who may review (FAQ-0015) | oldest first, so none waits behind newer ones |

   Both scopes also require `collection_is_readable`. The columns are the ones #307 lists, plus `has_more`. `author_user_id` is filled in `review` only.

2. **Refusals and empty lists.** A non-member or suspended member is refused with `28000`, as FAQ-0011 requires. #307 asked for an empty result there. An unknown scope is `22023`. An active member who may not review gets an empty `review` list, as #307 asks.

3. **An author who loses access to the collection stops seeing the submission.** This covers leaving the project and the project being archived. The text can repeat what the project's sources say, and `chat_get_run_v1` already withholds a run from its own requester when its evidence becomes unreadable. This is stricter than two existing texts: the comment on the merged author policy ("Author can always see their own proposals") and #307's "the caller's submissions, any state". The submission is not deleted, and it returns if access returns. `withdraw_knowledge_submission_v1` does not check access, so it still works for an author who has the id.

4. **No per-user data-class filter, because the schema has no per-user clearance.** #307 asks that each row's class be "within the caller's clearance". On `main`, clearance exists for model providers (`model_providers.max_cleared_class`, `tenant_provider_policy`), embedding indexes (`cleared_for`) and extraction executors. No membership, role or permission carries a class. What limits a reader today is the collection: submit refuses a class the collection does not clear, and `knowledge_collections_guard` never lets a collection's class drop. A row's stored class is therefore never above the class of a collection the caller can already read. Adding a clearance for people would be a new access rule and needs its own ruling. The owner confirmed that being able to read the collection is the limit.

5. **A bounded list that says when it is cut.** At most 100 rows and 2 MiB of proposed text, with ties broken by id. One proposal can be 800 KB, so a row limit alone could send 80 MB to a Worker. `has_more` is true on every row when more rows match. There is no paging: a reviewer reaches the rest by deciding what is shown, but an author with a longer history cannot see the oldest rows.

6. **Do not build `list_submission_collections_v1`.** The merged `knowledge_submission_audiences_v1` (FAQ-0018, FAQ-0025) already returns every collection the caller may submit to, using the same `collection_is_readable` test as submit, and it marks which ones the cited sources allow. Site A collections stay hidden from people outside Site A.

   **Part 2 of #307 is therefore only partly met, and #307 stays open for the rest.** The audience read ignores data class and does not return the collection's class (`20261203223000_submission_run_class_floor.sql` says so on purpose). The picker can therefore offer a collection that submit then refuses with `23514`: for example, a `public` library for an answer whose run is `internal`. The refusal is safe, but the employee meets it only after pressing save. The fix belongs in the audience read, which T-302 owns (FAQ-0024), not in a second list that could disagree with it. The owner approved it as a separate change, [#758](https://github.com/TerraOI/TerraOI/pull/758). #307 closes once both #746 and #758 are merged.

7. **A reviewer who cannot open every cited source neither sees nor decides the note** ([ruling on #673](https://github.com/TerraOI/TerraOI/issues/673), 2026-12-23; it replaces the interim decision that let them, [2026-12-23](https://github.com/TerraOI/TerraOI/pull/746#issuecomment-7998573747)). Built in `20261224130000_approved_note_class.sql`, with the class rule of [#537](https://github.com/TerraOI/TerraOI/issues/537).

   - **Hidden.** The reviewer policy on `knowledge_submissions` leaves out a note unless `source_version_is_readable` holds for every version it cites. That covers a revoked source and one limited to a project the reviewer is not in. A superseded source does not hide a note. `list_knowledge_submissions_v1` follows the policy, so a direct select returns no more than the list. The author's name (ADR-0021) follows the same rule. The author still sees the note and can withdraw it. Since `20261226081000_review_queue_reads.sql` ([#983](https://github.com/TerraOI/TerraOI/issues/983)) the policy takes the notes from `reviewable_submission_ids()`, which checks each cited source once per query. Who may read what did not change, and `174_review_queue_reads` compares both rules for each person.
   - **One answer.** For approve and reject, an unknown id, an unreadable collection and a hidden note all give `P0002`, before the state is checked.
   - **Class of the note.** On approve, the note's class is the highest of its stored class and the classes its cited versions have now. If the collection does not clear it, the approval is refused with `23514` and the note stays open.
   - **Class of the approved version.** It takes the class of its collection, read `for share`, so an approval that meets a class raise stores the new class. `source_versions` refuses an insert below the class of the collection.
   - **A duplicate** ([ruling on #683](https://github.com/TerraOI/TerraOI/issues/683), 2026-12-23, built in `20261225230000_duplicate_note.sql`). If a live copy of the same text is in the collection, the approval is refused with `22023` and the DETAIL `identical_note`, and the note stays open. The reviewer sees "An identical note is already in this collection." A dead copy (revoked, being deleted, deleted, failed or quarantined) does not block. If the reviewer cannot read the live copy, they get the general error, which does not mention it.
   - **After the approval:** decision 8.
   - **An earlier copy:** decision 9.

8. **An approved note is read only while its sources are** ([ruling on #938](https://github.com/TerraOI/TerraOI/issues/938), 2026-12-25, part (a)). Built in `20261224190000_note_read_check.sql`.

   - **The rule.** A reader finds, opens or cites a note only while they can read every version it cites, and while the note's class is no lower than theirs. A note that cites a note is checked through to the documents behind it.
   - **Where.** `source_is_readable` calls `approved_note_is_readable` for an approved note, so search, the read policies, citations, stored answers and new submissions follow it. The Storage predicate applies the same condition.
   - **Nothing is rewritten.** The note is found again when its sources are readable again, or when its collection is raised to their class.
   - **Unchanged.** A superseded source hides nothing. The author still sees their own submission. A reviewer can still revoke a hidden note.
   - **No submission, no note.** A source marked as an approved note with no submission row behind it is hidden, because its citations cannot be checked. So is a note that cites it.
   - **Stored answers:** a raise also raises the class of the answers that cite the raised versions, part (b) of the ruling (`20261225180000_raise_stored_answers.sql`).
   - **Not covered:** an eval case that names a note checks the note itself, not the documents behind it, because part (c) of the ruling leaves `eval_case_sources_current` as it is.
   - **Known side effects.** An identical note cannot be approved while a hidden one holds the same text in that collection, and a reviewer who cannot read the hidden one is not told why (decision 7). A hidden version in `awaiting_review` leaves the review queue.

9. **The queue names an earlier identical copy** ([ruling on #683](https://github.com/TerraOI/TerraOI/issues/683), 2026-12-23; for documents see [ADR-0019](0019-document-page-reads.md)). Built in `20261226020000_note_earlier_copy.sql`.

   - **The read.** `list_knowledge_submissions_v2` returns v1's rows with `earlier_outcome` (`rejected` or `revoked`), `earlier_at` and `earlier_collection_name`. The three are null in the `own` scope. v1 stays, because v2 and the names read call it. Deploy the migration before the app.
   - **What counts.** The latest copy with the same SHA-256 as the approval stores, in any collection of the tenant: a rejected submission, or a version that was rejected in review or revoked. The version may come from a document, so the message says "An identical note or document". A withdrawn submission and a version that only failed in processing were judged by nobody and do not count.
   - **Only what the reviewer may read now.** The copy's collection must be readable. For a rejected submission, so must every version it cites (decision 7). For a version, the project audience of its source applies, and decision 8 if it is an approved note. A copy they cannot read is not mentioned. The reason and the names of people are not returned.
   - **v2 is `SECURITY INVOKER`,** because v1 leaves the reader check to the row policies. Only the helper `earlier_decided_copies` is a definer, since no policy shows a decided note to a reviewer. It answers only a caller who may review.

## Consequences

- T-302 can build the reviewer queue and a "my submissions" page. It calls `listKnowledgeSubmissions` from server code, so no new route is needed for the read.
- The page must show when a list is cut, and must render proposed text as untrusted data.
- The review list identifies the author by user id only. Showing a name needs another read.
- `src/contracts/database.types.ts` needs regenerating from CI (FAQ-0009). `src/contracts/` changes in no other way.
- The list makes these visible to reviewers. #673 and #537 are ruled (decision 7); the list does not settle the others:
  - [#673](https://github.com/TerraOI/TerraOI/issues/673): `data_class` is the class stored at submit, until the note is approved. If a cited source was raised since, the list still shows the old class, and approve works out the new one (decision 7).
  - [#683](https://github.com/TerraOI/TerraOI/issues/683): a note whose text is already live in the collection cannot be approved, so it stays in the queue until someone rejects or withdraws it. The reviewer is told so (decision 7). Rejected or revoked copies are named in the queue (decision 9).
  - [#535](https://github.com/TerraOI/TerraOI/issues/535): `approved` in the own list does not mean the note is searchable yet. It is still being processed, or waits as a document under "Review documents".
  - [#537](https://github.com/TerraOI/TerraOI/issues/537): the class shown is the submission's own, which may be lower than its collection's. The approved version takes the collection's class (decision 7).

## Alternatives considered

- **Port the version on `terraoi/build`.** Rejected: it is `SECURITY DEFINER`, lets a reviewer see decided rows and their own rows in one list, and cuts at 200 rows without saying so.
- **Refuse a caller who may not review with `42501`,** as `list_invitations_v1` does. This would let the page tell "not allowed" from "nothing waiting". Not chosen because #307 asks for an empty result.
- **Keep showing an author their own submission after they lose access.** This is what the author policy allows. Rejected, and the owner confirmed it: it keeps project text visible to someone who has left the project.
- **Return a short preview instead of the full text.** Rejected: a reviewer needs the full text to decide, and no other read returns it.
