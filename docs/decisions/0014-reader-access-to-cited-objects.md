# ADR-0014 Reader access to cited objects

Status: **proposed** · Date: 2026-12-17 · Deciders: supervisor ([#296](https://github.com/TerraOI/TerraOI/issues/296) ruling, 2026-12-05), Lane 2 (implementation)
Plan refs: §3.1, §4.1, §4.4, §6.2, §11 (F24); F08, F14, F24; [FAQ-0031](../FAQ.md)
Related: [ADR-0011](0011-object-bytes-for-the-extraction-workers.md) (object bytes for the extraction workers; unchanged by this record)

## Context

A reader who opens a citation needs the cited file. F24 asks the server to reauthorize on each open and to hold no durable signed URL. Until now `storage.objects` had policies for one person only: the uploader, for the object of their own open upload session. Nobody could read a published object.

ADR-0011 gives the extraction workers a service-role key and one signing module, and `workers/import-boundary.test.ts` keeps both out of `src/`. That path belongs to machines holding a job lease. A reader has a session of their own.

## Decision

1. **Authorize and stream on every click.** The server calls `cite_source_object_v1(p_organisation_id, p_chunk_id)`, then streams the object from Storage with the reader's own token. The server creates no URL and uses no service-role key. A stream that is reauthorized per click meets the "short-lived URLs" wording of plan §3.1 and §4.4.
2. **One access rule.** `source_audience_allows(p_organisation_id, p_source_id)` is the only copy of the project-audience rule. The Storage policy needs the organisation as an argument because Storage runs without a tenant scope. `source_is_readable`, the Storage reader policy and `cite_source_object_v1` all reach this function, so retrieval, citation and Storage give one answer (F08). Bindings only narrow.
3. **Published versions only.** An object is readable while a published version of an active source holds its key and the caller may read that source. A superseded or revoked version returns no row. The citation then shows its quote and locators with "this version was replaced", not the file.
4. **One empty answer.** An unknown chunk and a withheld one both return no row, so the call is not an existence oracle.
5. **The key stays on the server.** `o_object_ref` never reaches a browser, an answer row or a log.

## Consequences

- A member can read the same objects straight from Storage with their own token, under the same predicate. The supervisor accepted this in the #296 ruling, sub-ruling (b): the route adds the audit record, not the authority.
- Access ends on the next request when the member leaves the project or tenant, the project is archived, the source is revoked or the version is superseded. pgTAP `038` pins each case.
- Uploader access is unchanged: the insert, select and delete policies from #38 and #40 are not edited.
- The route `GET /api/evidence/[id]` (T-203) is a separate PR. Where its audit record is kept is open in [#556](https://github.com/TerraOI/TerraOI/issues/556), and this record does not decide it.

## Alternatives considered

- **A short-lived signed URL from the route.** Rejected: it breaks ADR-0011's one-signer boundary, and the browser would hold a URL that works until it expires.
- **The ADR-0011 signer, called for readers.** Rejected: it puts the service-role key behind a path any reader can trigger.
- **#291's `citation_open` migration.** Rejected: it copied the predicate instead of reusing it, and let a member of any bound project in.
