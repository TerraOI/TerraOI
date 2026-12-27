# ADR-0021 Knowledge submission names read

Status: **accepted** by the owner ([answer on #855](https://github.com/TerraOI/TerraOI/issues/855#issuecomment-8016777944), 2026-12-23) · Date: 2026-12-23 · Deciders: the repository owner; Lane 2 (implementation, T-302b)
Plan refs: §4.3, §6.2, §7.4, §11 F15, F24; [FAQ-0010](../FAQ.md), FAQ-0011, FAQ-0015, FAQ-0031
Related: [ADR-0017](0017-knowledge-submission-list-read.md) (list read; unchanged), [ADR-0014](0014-reader-access-to-cited-objects.md) (reader access to cited objects; unchanged)

## Context

The submissions page shows raw ids for the author, the project and the cited source versions ([#824](https://github.com/TerraOI/TerraOI/issues/824)). `list_knowledge_submissions_v1` returns those ids. A page that looked names up itself could reveal a source the reader may not see.

`profiles_read_own` lets a member read only their own profile. No existing read returns another member's name to a reviewer. `source_versions.payload->>'filename'` is the stored label of an upload, and a form submission stores its template name in `payload->>'name'`. Notes store no title.

There is no `GET /api/evidence/[id]` route. Where the audit record for opening a cited source is kept is open in [#556](https://github.com/TerraOI/TerraOI/issues/556).

## Decision

1. **Add `knowledge_submission_names_v1(p_organisation_id, p_scope)`** in `20261223190000_submission_names.sql`, with a strict client in `src/platform/knowledge/submission-names.ts`. It is `SECURITY INVOKER`. Its rows are the rows `list_knowledge_submissions_v1` returns for the same caller and scope. `list_knowledge_submissions_v1` is unchanged.

2. **Author name.** A reviewer who may review an open submission by someone else receives that author's `profiles.display_name`. The value comes from `submission_author_name(uuid)`, a `SECURITY DEFINER` helper, because `profiles_read_own` admits only the caller's own profile. The helper returns null unless the caller may review that open submission in the scoped organisation and the author is an active member of it. It never returns an email. Since [#983](https://github.com/TerraOI/TerraOI/issues/983) the names read calls `submission_author_names()`, which gives the same names as one set. The `own` scope names no author. `profiles` itself stays closed.

   This is a new disclosure of a co-worker's display name. #824 asks the review queue to show the author's name. The helper is limited to authors of submissions the caller may already review. The owner confirmed it in [#855](https://github.com/TerraOI/TerraOI/issues/855). When there is no name to show, the page keeps the user id.

   People type their own display name, and it is optional ([#878](https://github.com/TerraOI/TerraOI/issues/878), owner decisions of 2026-12-24 and 2026-12-25). Someone who joins by invitation is asked for it once and can skip it. A member can add or correct it at `/account`. `set_own_display_name_v1` (`20261226030000_own_display_name.sql`) takes no user id, so nobody can write another person's name. Until a member saves a name, theirs is null and the page shows the user id. A person has one profile, so a member of two tenants shows the same name in both.

3. **Project name.** The project's `name`, read under `projects_scoped_read`. A project the caller may not read returns null.

4. **Cited source title.** A cited version's title is returned only when `source_version_is_readable` allows that version. The title is the stored `filename`, or a form submission's template `name`. A readable note with no stored title returns its kind and no title. An unreadable cited version returns its id only: no title, kind or version number. The id was already in the list.

   The title follows the version's existing read rule. A superseded version that the caller may still read keeps its title. A revoked version does not.

5. **No citation-open route.** Opening a cited source waits for `GET /api/evidence/[id]` and for the audit record in #556. This read does not open a file and does not decide where that audit record is kept. A reviewer who cannot read a cited source does not see the note at all ([#673](https://github.com/TerraOI/TerraOI/issues/673), ADR-0017 decision 7), and the author helper of decision 2 returns null for it. The id-only form of decision 4 is therefore for an author reading their own submissions.

## Consequences

- The submissions page can show names without looking anything up itself.
- A reviewer learns the display name of authors of submissions they may review. That is the one new disclosure.
- `src/contracts/database.types.ts` needs regenerating from CI (FAQ-0009).
- A cited version cannot be opened from the page until the citation route exists.

## Alternatives considered

- **Add columns to `list_knowledge_submissions_v1`.** Not chosen: it changes the return type of a merged function and the strict client that reads it.
- **A new RLS policy on `profiles`.** Rejected: it would let members read co-worker profiles directly, including email.
- **Return the author's email when no display name is stored.** Rejected: email is contact data, and #824 asks for a name.
- **A citation-open route on this page.** Not built: #556 has not decided the audit record.
