# ADR-0016 Who may read an eval case: the source decides

Status: **accepted** — the owner confirmed all seven rulings [on #306](https://github.com/TerraOI/TerraOI/issues/306#issuecomment-7998558569), 2026-12-23 · Date: 2026-12-22 · Deciders: repository owner (six questions on [#306](https://github.com/TerraOI/TerraOI/issues/306) ruled 2026-12-22, see Rulings; a seventh, on pilot drafts, ruled the same day); Lane 2 (T-312, proposal and implementation)
Plan refs: §4.3, §6.2, §14.1 (steps 1 and 3), §16; F08, F14, F34, F35; TOI-ADR-17
Related: [ADR-0010](0010-eval-case-format.md) (where a case names its source), [ADR-0014](0014-reader-access-to-cited-objects.md) (published versions only, one empty answer)

## Context

T-303 builds the review page on T-312's RPCs. #306 asks for two things `main` does not have:

1. **The reviewed content.** `list_eval_cases_v1` does not return `payload`, where ADR-0010 keeps the answer points, the expected source and the claim types.
2. **A source check.** Any `evals.review` holder reads every case in the tenant, by RPC and by selecting from `eval_cases`. That includes a case written from a Site A `client_confidential` document they may not open.

A case names its source in two places: `expectedEvidence[].sourceVersionId` once approved, and a `sourceVersionId:<uuid>` marker inside `expectedSource` in an F34 draft. Some cases name none.

## Rulings

All six were made by the repository owner on 2026-12-22, in the controlling chat session, and confirmed [on #306](https://github.com/TerraOI/TerraOI/issues/306#issuecomment-7998558569) on 2026-12-23, with the seventh below.

| # | Question | Ruling |
|---|---|---|
| Q1 | How the page reads the content | As built: a new `get_eval_case_review_v1` for one case |
| Q2 | A case whose source was revoked or superseded | **Changed.** It goes back for review, visible only to a reviewer in that source's audience. It cannot be approved or exported while its source is not current |
| Q3 | A case above `internal` that names no source | As built: withheld |
| Q4 | Pilot drafts | As built: they follow the sources the rated answer cited |
| Q5 | The export | As built: filtered by the exporter's own access |
| Q6 | A confidential pilot draft whose answer cited no restricted source | **Changed.** Withheld. The owner approved changing what pgTAP `090` test 52 expects |

Q2 follows T-312's acceptance ([lines 88-89](../tasks/T-312-eval-harness.md)) and the [format contract](../contracts/eval-case-format.md) (§3 and §5), which say such a case "re-queues for review". Neither needs amending.

## Pilot drafts and replaced sources

**Ruled 2026-12-22: option J, leave it as built.** The question and the options are kept below as the record.

**Does the Q2 ruling cover the sources a pilot draft's rated answer cited?** The draft itself names no source, so `source_state` is `none` whatever happened to them. As built:

- **Superseded:** the draft stays readable, shows no warning, and **can be approved**. For example, an answer cites version 1 of a manual, an employee suggests a correction, and version 2 is published. A reviewer can then approve a correction written against version 1.
- **Revoked:** the draft is **hidden from everyone**, the source's own project included. It does not go back for review.

Options:

- **J. Leave it (recommended, built).** Pilot cases are never exported or scored, and the publication gate does not count them. Approved ones do count towards the exit report (#102), so that report can include a correction written against a replaced version. A revoked source keeps its draft hidden, as it hides the answer the draft came from.
- **K. Extend Q2 to the cited sources.** The state would also come from `agent_run_evidence`, so both kinds of draft would go back to the source's audience, marked, and could not be approved. That audience could then read a draft from an answer that chat itself hides after the revocation. pgTAP `091` tests 30 and 39 would change.

## Decision

1. **One function decides.** `eval_case_source_state(case id)` returns null when the case is withheld or does not exist. Otherwise it returns `none` (the case names no source), `current`, `superseded` or `revoked`. [ADR-0018](0018-eval-case-evidence-binding.md) adds `evidence_outdated`: the sources are current, but the stored evidence no longer holds, and the case is treated like a superseded one. The caller must be in the audience of **every** source the case names, by `source_audience_allows`, the T-214 rule retrieval uses. One unreadable, foreign or malformed reference withholds the case. So does a version that was never published or is being deleted.
2. **It applies on every path.** The RLS policies, the list, the detail read, the review and the export all use it. A filter in the RPCs alone would leave the direct table read open.
3. **A revoked or superseded source sends the case back for review.** Both reads return `source_state`, so the page can say why.
   - **An approved case is reported as `drafted`, with no approver**, and the list leaves it out of `approved`. The approval that no longer counts stays in `eval_reviews` and is the latest review in the detail read. It cannot come back by itself: neither a revoked nor a superseded version can be published again.
   - **Approving it is refused** with `23514`, and the export omits it. Rejecting it is allowed, and clears the stored approval.
   - **Nobody outside the audience can tell it from an unknown id.** They get no row, and the same `42501` and message for every decision.
   - **The stored row keeps its old values.** Someone in the audience who selects from `eval_cases` directly still sees `approved` and the approver, so a page must use the two reads.
   - **What stays readable** is the case itself and its reviews. `eval_results` of such a case are hidden. After a revocation that is because their evidence can quote the source. After an ordinary new version it is only so that one rule covers both, and the cost is that reviewers lose sight of that case's past results. The rows are kept.
4. **Cases with no expected source.** `public` and `internal` ones are visible to every reviewer: must-refuse, clarification and missing-source cases belong here. Higher classes are withheld (Q3).
5. **Pilot drafts** name no expected source, but their question and correction come from an answer.
   - A draft is withheld when that answer cited a source the reader may not open, by the rule that withholds the answer itself (`source_version_is_readable`). That includes a revoked source: showing the draft would contradict the rule that hides the answer.
   - Above `internal`, the answer must also have cited at least one source limited to a project, by its collection or by `source_acl_bindings`. Otherwise nothing says who may read an earlier confidential turn that the question or correction repeats. What the draft's own payload names does not count, because any member can write it.
   - **Who can still read such a draft: only the member who drafted it**, if they hold `evals.review`. They already have the question and their correction in their own chat. They cannot approve it, so nobody can.
   - This narrows the [#102](https://github.com/TerraOI/TerraOI/issues/102) ruling, which limits pilot rows to `evals.review` holders in the tenant.
6. **A withheld case looks absent.** `review_eval_case_v1` answers it with the same `42501` and message as an unknown id, for approve, edit and reject. The detail read returns no row.

## Consequences

- **The publication gate ([#709](https://github.com/TerraOI/TerraOI/pull/709)) still counts such a case.** It reads `eval_cases` directly, and this change leaves `status`, `approved_by`, `approved_at` and the payload of the stored row as they were.
  - A run recorded while the source was current keeps counting the case towards the thresholds after the source is revoked or superseded.
  - A later run has no result for it, so `evidence_complete` refuses until a reviewer rejects the case.
  - Nothing can be published today: that gate refuses every release until two missing facts are recorded. Before it can pass, it needs its own check that every named source is current. `eval_case_source_state` cannot serve, because it answers for a signed-in user.
- **`record_eval_run_v1` refuses a withheld case** (owner's ruling on [#834](https://github.com/TerraOI/TerraOI/issues/834), 2026-12-24; this decision first left it unchanged). A result or an audit attempt for one gets the same `42501` and message as an unknown id, and nothing is stored. An approved case the caller may see still receives a result after its source is replaced or revoked, so one document changing during a run does not lose the run. That result stays hidden and never counts towards publication ([#817](https://github.com/TerraOI/TerraOI/issues/817)).
- **Export and nightly.** Both run as a signed-in user, so they cover only cases that user may read. An exporter outside Site A gets a shorter set, and the committed-case cross-check reports the missing ones as `no_approved_row`. A run whose cases are not all listed as approved is not recorded (`case_uuid_unmapped`). Neither passes silently. The nightly's account must therefore belong to every project its cases cite.
  - **Amended 2026-12-25** (owner's ruling on [#963](https://github.com/TerraOI/TerraOI/issues/963)). No approved case is committed, and the committed-case cross-check is removed. Nothing in the nightly now reports the cases missing from a shorter set. The publication gate still refuses a run that never scored an approved case (`evidence_complete`).
- **Republishing a document sends its cases back for review**, and they stay there until they name the new version. `edit` cannot change the sources ([#674](https://github.com/TerraOI/TerraOI/issues/674)). A reviewer can bind a superseded case to the current version by approving it with evidence ([ADR-0018](0018-eval-case-evidence-binding.md)), or reject it.
- **A stored quote survives a revocation.** A bound case may hold `quotedText` from its source, and the people in the source's audience can still read it in the case. No other source text is returned.
- **Committed drafts.** 43 of the 114 files under `evals/*/drafts/` are above `internal` and name only `SYNTH-` fixtures: 17 answerable, 7 clarification, 14 must-refuse and 5 out-of-scope. Loaded as they are, nobody could review them. They need a real version id first. The two `restricted` ones were to be rejected at review anyway (ADR-0010).
- **Eval results** carry a data class of their own since `20261228070000_eval_result_class.sql` (owner's ruling on [#603](https://github.com/TerraOI/TerraOI/issues/603), 2026-12-24). It adds no read rule: this decision still says who may read a result.
- **Accepted: a duplicate `case_key` shows that the key is taken** (same ruling, [#834](https://github.com/TerraOI/TerraOI/issues/834)). `create_eval_case_draft_v1` refuses it even when the existing case is withheld, and case keys are guessable (`UAV-E012`). The caller already needs `evals.review` write, and learns nothing about the question, payload or source. The error is the same whether or not they may see the existing case, and names neither the case nor who can see it.
- **Known gaps, not closed here.**
  - A `client_confidential` case that names only a tenant-wide public version is readable by every reviewer, because the class is not compared with the source. F34 copies the class from the source and cannot produce one, but a hand-made draft can.
  - A confidential pilot draft whose answer cited one project's source is readable by that project's reviewers, even if an earlier turn drew on another project.
  - Q6 covers drafts above `internal` only. An `internal` pilot draft whose answer cited nothing is readable by every reviewer, even if an earlier turn cited an `internal` source limited to a project.
  - A UUID in `expectedSource` that is not a source version, such as a chunk or collection id, withholds the case from everyone, and nothing can repair it (#674). No current writer produces one and no committed draft contains one.
  - A reviewer's `edits` are not checked for sources, so Site A text typed into a review of a public case is returned to every reviewer as the latest review. Since #674 an edit also puts that text into the case. An edit cannot change the data class or the sources, so such text needs a new draft.
- [#548](https://github.com/TerraOI/TerraOI/issues/548) (what the runner measures) is unaffected.

## Alternatives considered

- **Add `payload` to the list** (Q1). Rejected: every list would carry every case's full text.
- **Withhold a case once its source is revoked or superseded, as retrieval does** (Q2; the first version of this proposal). Rejected by the owner: the case would go back to nobody.
- **Store the return to review on the row**, by a trigger on the source version (Q2). Not chosen: a fault in it would block a revocation, which must come first (plan §7.3). It would also have made the publication gate and `record_eval_run_v1` drop the case.
- **Show a sourceless case above `internal` to every reviewer** (Q3). Rejected: the author's data class would be the only warning.
- **Leave pilot drafts visible to every reviewer, as #102 reads** (Q4), or leave only the uncited confidential ones visible (Q6). Rejected: a follow-up that cites nothing would expose an earlier confidential turn to the whole tenant.
- **Check every source cited in the conversation** (Q6). Not chosen: it is a wider rule than the leak needs. It would let some of these drafts be reviewed, and would close the two-project gap above.
- **Withhold only when the rated answer cited nothing** (Q6). Rejected: it misses an answer that cited only a public manual.
- **A separate server path that exports every approved case** (Q5). Rejected; it would need its own ADR (AGENTS.md §4.2).
- **Filter in the RPCs only.** Rejected: `authenticated` can select from `eval_cases` directly.
- **Store the source version ids in a column.** It would be cleaner than reading the payload, but it needs a backfill and changes to both draft writers. It can follow without changing this decision.
- **Port `origin/terraoi/build`'s `decide_eval_case_v1`.** Not ported: its edit rules and conflict check are what #674 asks the supervisor to decide.
