# ADR-0028 A reviewer opens the uploaded file of a waiting document

Status: **accepted** by the owner ([decision on #848](https://github.com/TerraOI/TerraOI/issues/848), 2026-12-24) · Date: 2026-12-27 · Deciders: the repository owner; Lane 2 (T-213)
Plan refs: §4.3, §6.2, §7.2 steps 7–8; F12, F13; [FAQ-0011](../FAQ.md), FAQ-0031
Related: [ADR-0014](0014-reader-access-to-cited-objects.md) (cited files), [ADR-0022](0022-review-full-text.md) (the full extracted text)

## Context

The review page asks a reviewer to compare a poor scan with the original, and the reviewer could not open the original. ADR-0014 lets people read the files of published versions only.

## Decision

1. **A reviewer may open the uploaded file of a waiting document that they may review.** The checks are those of ADR-0022: an active member, review permission, a version in `awaiting_review`, an active source, and access to its project.
2. **The server asks on every click and streams.** It calls `open_review_file_v1(p_organisation_id, p_source_version_id)` and reads the object from Storage with the reviewer's own token. It creates no link and uses no service-role key. The key stays on the server.
3. **Storage has a policy of its own for this,** `knowledge_objects_reviewer_select`, on `user_may_review_knowledge_object`. The policy for published files does not change.
4. **Access ends with the wait.** After a publication, a rejection or a revocation this rule gives nothing. A published file is then opened by ADR-0014's rule.
5. **One empty answer.** An unknown document, one the caller may not review, one that no longer waits, and one with no file all return no row.
6. **Every granted open is recorded** in `source_opens` with kind `review` and no passage, before the key is returned (#556). If the record cannot be written, the file does not open.

## Consequences

- **The signed-link risk of ADR-0014 applies here too, for reviewers only.** A reviewer who holds their own access token could have Storage sign a link while they may read the file, and that link would work until it expires, even after a rejection. TerraOI never signs one, and the browser never holds the token.
- **A reviewer can also read the file straight from Storage** with their own token, under the same rule. That read is not recorded.
- The direct read does not check which tenant the request is for, as in ADR-0014. It checks review permission in the tenant that owns the document.
- The person who added the document may open it when they may review, also in a collection that needs a second reviewer. They cannot decide there, and they had the file already.
- A file that waits for review has passed the checks at upload, but nobody has approved it. The browser shows only PDF, PNG and JPEG, without scripts, and downloads everything else.

## Alternatives considered

- **Widen the policy for published files.** Rejected by the ruling: one mistake there would open waiting files to every member.
- **Sign a link for the reviewer.** Rejected for the reasons in ADR-0014.
