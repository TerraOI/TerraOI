# ADR-0029 How stored data is erased

Status: **proposed**; the four cases and their limits are the owner's ruling on [#687](https://github.com/TerraOI/TerraOI/issues/687) (2026-12-24), the mechanism below is for the reviewer · Date: 2026-12-27 · Lane: shared (implementation)
Plan refs: §7.5, §9.1, §9.4; F14, F22
Related: [ADR-0012](0012-control-plane-role.md) (the provisioning login), [ADR-0014](0014-reader-access-to-cited-objects.md)

## Context

Nothing can be deleted today. Evidence and run audit rows refuse every delete, and five foreign keys would empty `organisation_id`. The ruling asks for four erasures: one document, one conversation, one person and one organization. Each runs only through a server-owned function, writes a record without the deleted content, and leaves a direct `delete` refused.

## Decision

1. **The record is what allows the delete.** `toi_control.erasures` gets one row first. The delete guards look for a row for this subject, written by the current transaction. So no delete can happen without a record, and a record from an earlier transaction allows nothing. A session setting was rejected, because anyone who can delete can also set it.
2. **Only the database owner can call it.** No role has `EXECUTE`. The provisioning login does not get it, because a leaked one could then destroy data.
3. **The record holds ids, numbers and one of four reasons** (`person`, `tenant`, `retention`, `legal`). There is no free text about the content. It has no foreign key, so it outlives the organization.
4. **The run audit stays.** It holds no text, and spending and incidents are read from it. Its two foreign keys to `agent_runs` are dropped, and a guard on `agent_runs` refuses what they refused.
5. **Copies count.** Rating an answer copies its question into `eval_cases`, and a reviewer's edit can hold it again. Both are blanked. The case row stays, unapproved, because eval results name it.

### One conversation

Deleted: the conversation, its messages, runs, answers, evidence and feedback. A run that is still going on is deleted too, and its answer can no longer be stored.

**Not deleted:** a note that someone saved from an answer. It is company knowledge with its own review. The record counts these notes, and they are erased as documents.

### One uploaded document

SQL cannot delete a file in Storage, so one function is called twice.

1. The first call erases the text of every version, the passages, the vectors and the artifacts, and stops its open jobs. The versions go to `deleting`. It answers with the files to delete, including those of repeated uploads.
2. The owner deletes the files.
3. The next call finds no file, writes a second record and sets the versions to `deleted`. Until then it answers with what is left.

The version rows stay, so uploads and past answers still point at something. Copies are erased too:

- **An answer that cites the document is emptied**, with its message. It was written from the document, and its readers have not seen it since the document was revoked (#555). The question stays. So do the run, and the quotes of its other sources.
- A test case or eval result that names the document is blanked. The case is a draft again, and scores stay.

**Not deleted:** what people wrote themselves, such as a note that cites the document. The record counts these notes.

**Refused for now:** a note or a form. Its text also lives in the submission, which this function does not erase.

## Consequences

- An answer can use a document without citing it, or repeat an earlier answer in the same conversation. No table says so, so such text is not found. Erase the conversation when that matters.
- `source_versions.content_hash` stays. It is a SHA-256 of the file. Someone who has the same file could confirm that it was here.
- The database owner can still delete a document's rows directly when nothing cites them. No other role can.

- An open browser tab can send a new question with the same conversation id. That starts a new conversation with nothing in it but the new question.
- `run_audit_commits.answer_fingerprint` stays. It is a SHA-256 of the answer. The answer cannot be read from it, but someone who guesses the exact answer could confirm the guess.
- Database backups keep the erased rows until they expire. How long that is belongs to the retention decision (#782).
- A later table that copies chat text has to be added to the function. Suite 191 finds a marker in any table, but only if its fixture fills that table.

## Alternatives considered

- **Keep the run row without its text.** The ruling says that runs are deleted.
- **Turn the triggers off during the erasure.** That turns them off for everyone at that moment, and needs a table lock.
