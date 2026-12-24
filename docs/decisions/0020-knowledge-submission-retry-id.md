# ADR-0020 Knowledge submission retry id (F15, #835)

Status: **accepted** by the owner ([decision on #850](https://github.com/TerraOI/TerraOI/pull/850#issuecomment-8013726033), 2026-12-23) · Date: 2026-12-23 · Deciders: the repository owner; Lane 2 (implementation, T-302b)
Plan refs: §4.1, §4.3, §6.2, §7.4, §9 route table, §11 F15; [FAQ-0010](../FAQ.md), FAQ-0011; [#835](https://github.com/TerraOI/TerraOI/issues/835)
Related: [ADR-0013](0013-knowledge-submission-payload.md) (submission request payload), [ADR-0017](0017-knowledge-submission-list-read.md)

## Context

When an employee saves an answer as knowledge and the reply is lost, the submission may already be stored. Saving again created a second submission for the same answer ([#835](https://github.com/TerraOI/TerraOI/issues/835)). The reviewer could then see the same note twice and approve both.

[#835](https://github.com/TerraOI/TerraOI/issues/835) expects a retry of the same save to return the submission already stored, while an employee can still deliberately submit a different note from the same answer. It proposes that the form makes one id per save attempt and sends the same id on a retry, and that the database stores it and returns the existing submission when it sees the id again from the same organisation and author.

## Decision

1. **`CreateKnowledgeSubmissionRequest` gains an optional `retryId` (uuid).** The form makes one `retryId` per save attempt and sends the same one on a retry. `POST /api/knowledge/submissions` forwards it to `submit_employee_knowledge_v1` as `p_retry_id`. The body still carries no organisation id; the tenant comes only from `TenantContext`.
2. **`retryId` stays optional.** A caller that sends none keeps the earlier behaviour: each call stores a new submission. The Lane 1 save form sends one on every save.
3. **The database stores the retry id on the submission.** `knowledge_submissions.retry_id` is unique per `(organisation_id, author_user_id, retry_id)` when it is present. The same retry id from another organisation or another author is that caller's own key, so it never returns someone else's submission.
4. **A retry of the same save returns the stored submission.** After the tenant scope and active membership are established, `submit_employee_knowledge_v1` looks up `(organisation, author, retry id)`. If that row exists and the save is the same, it returns that submission's id. The lookup is before the audience checks, so a retry still returns the stored submission if the audience changed after the first save. Two concurrent saves with the same retry id meet the unique index; the later insert does nothing and returns the row the first committed.
5. **A retry id reused with a different save is refused.** The stored `retry_request_digest` is a SHA-256 of the caller's save arguments: collection, kind, proposed text, context class, the cited ids the caller sent, the run and `reviewBy`. If the same organisation and author send that retry id with a different save, the RPC refuses with SQLSTATE `22023` and DETAIL `retry_id_reused`. It does not overwrite the stored submission and does not create another. [#835](https://github.com/TerraOI/TerraOI/issues/835) does not say what this case should do. The supervisor confirmed this fail-closed refusal ([#851](https://github.com/TerraOI/TerraOI/issues/851)): the check covers only the caller's own organisation and author, so the same id from another tenant or author behaves as unused and the error cannot reveal someone else's submission. The form must not show this as saved; it says that nothing was stored, and it mints a new retry id when the employee changes the save, so a deliberate different note is a new attempt.
6. **A different note from the same answer is still accepted** when it carries a new retry id, or no retry id.
7. **The retry identity is fixed once stored.** A guard trigger refuses an update of `retry_id` or `retry_request_digest`.
8. **One submit signature.** The eight-argument `submit_employee_knowledge_v1` is replaced by one nine-argument function whose new last argument defaults to null, so existing callers still resolve to it.

## Consequences

- `20261223210000_submission_retry.sql` adds the columns, the unique index, the guard and the new submit signature. `128_submission_retry` covers the retry cases.
- The HTTP reply to a retry is the same `201` with the stored `submissionId`.
- A retry returns the stored id even if that submission has since been rejected or withdrawn.
- A mismatch refusal reaches the HTTP client as a 409 with code `retry_id_reused` and a fixed message. The tenant RPC client lets through only that exact DETAIL token, never other database text ([#886](https://github.com/TerraOI/TerraOI/issues/886)). The form then says that nothing was saved, and the next submit carries a new retry id.
- The Lane 1 form keeps one retry id for an unconfirmed save attempt and sends that same id if the employee retries that attempt. A changed save, or a new save after a confirmed one, gets a new retry id.

## Alternatives considered

- **Deduplicate on the answer or on the note text.** Rejected: an employee can still deliberately submit a different note from the same answer, and a deliberate second save of the same note is a new attempt.
- **Return the stored submission when the same retry id comes back with a different save.** Rejected: the caller would be told the new note was saved when the stored note is the earlier one. The supervisor confirmed the refusal ([#851](https://github.com/TerraOI/TerraOI/issues/851)).
- **Overwrite the stored submission when the retry id is reused with a different save.** Rejected: a retry must not silently replace what was stored.
- **A globally unique retry id.** Rejected: another tenant or another author using the same id would collide with, or be able to probe, someone else's submission.
- **Require `retryId`.** Not chosen: existing callers of the submit route omit it, and making it required would break them.
