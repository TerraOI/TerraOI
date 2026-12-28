# ADR-0014 Reader access to cited objects

Status: **accepted** — the owner's decision, given in chat on 2026-12-22 and recorded on [#568](https://github.com/TerraOI/TerraOI/pull/568#issuecomment-7963399607), including the two risks in Consequences: a signed URL can outlive the access, and direct Storage reads are not bound to the request organisation · Date: 2026-12-17 · Deciders: supervisor ([#296](https://github.com/TerraOI/TerraOI/issues/296) ruling, 2026-12-05; acceptance 2026-12-22), Lane 2 (implementation)
Plan refs: §3.1, §4.1, §4.4, §6.2, §11 (F24); F08, F14, F24; [FAQ-0031](../FAQ.md)
Related: [ADR-0011](0011-object-bytes-for-the-extraction-workers.md) (object bytes for the extraction workers; unchanged by this record)

## Context

A reader who opens a citation needs the cited file. F24 asks the server to reauthorize on each open and to hold no durable signed URL. Until now `storage.objects` had policies for one person only: the uploader, for the object of their own open upload session. Nobody could read a published object.

ADR-0011 gives the extraction workers a service-role key and one signing module, and `workers/import-boundary.test.ts` keeps both out of `src/`. That path belongs to machines holding a job lease. A reader has a session of their own.

## Decision

1. **Authorize and stream on every click.** The server calls `cite_source_object_v1(p_organisation_id, p_chunk_id)`, then streams the object from Storage with the reader's own token. The server creates no URL and uses no service-role key. A stream that is reauthorized per click meets the "short-lived URLs" wording of plan §3.1 and §4.4.
2. **One access rule.** `source_audience_allows(p_organisation_id, p_source_id)` is the only copy of the project-audience rule. The Storage policy needs the organisation as an argument because Storage runs without a tenant scope. `source_is_readable`, the Storage reader policy and `cite_source_object_v1` all reach this function, so retrieval, citation and Storage give one answer (F08). Bindings only narrow.
3. **Published versions only.** An object is readable while a published version of an active source holds its key and the caller may read that source. A superseded or revoked version returns no row. The citation then shows its quote and locators with "this version was replaced", not the file.
   - *Added 2026-12-28 ([#1078](https://github.com/TerraOI/TerraOI/issues/1078)):* the page shows one sentence for a replaced version, a removed source and lost access. A separate "was replaced" message would tell somebody without access that the document exists.
4. **One empty answer.** An unknown chunk and a withheld one both return no row, so the call is not an existence oracle.
5. **The key stays on the server.** `o_object_ref` never reaches a browser, an answer row or a log.
6. **A null media type means there is no file.** Form submissions and approved knowledge submissions carry a synthetic, server-issued key (`knowledge/forms/…`, `knowledge/submissions/…`) with no object behind it. Once such a version is published, `cite_source_object_v1` returns its row with a null `o_media_type`. The T-203 route must then show the quote and locators, and must not ask Storage for the key. The row is kept because "you may read this, and it has no file" is a different answer from "withheld". The test is exact: `register_source_version_v1` refuses an upload without a media type, and no other capture path writes one. No member can store an object under a synthetic key, because the insert policy admits only the caller's own open upload session. pgTAP `038` pins the null for both kinds and that refusal.
7. **Each granted open is recorded** (added 2026-12-26; owner decision of 2026-12-24 on [#556](https://github.com/TerraOI/TerraOI/issues/556)). `cite_source_object_v1` writes one row to the append-only table `source_opens` in the same transaction, before it returns the key. If the row cannot be written, the file does not open. The row holds the organization, reader, source version, passage, time and kind of open, and no quote, file name, object key or question. It means that access was granted, not that the file was read to the end. A refused open and a source with no file write no row. No tenant role can read or change the table in M1; retention and erasure follow [#687](https://github.com/TerraOI/TerraOI/issues/687). To write the row the function now runs with its owner's rights, so it calls the same readability rule as the passage policy (`source_version_content_is_readable`) as well as the Storage predicate. pgTAP `187`.

## Consequences

- A member can read the same objects straight from Storage with their own token, under the same predicate. The supervisor accepted this in the #296 ruling, sub-ruling (b): the route adds the audit record, not the authority. **Such a read leaves no row in `source_opens`** (accepted on #556).
- **The direct path does not check the request's organisation.** Storage has no tenant scope, so its policy has no "request organisation matches" term from §6.2. It checks that the caller is an active member of the *version's* organisation. Someone who belongs to two tenants can therefore read an object of the first while their request is for the second. They gain nothing they could not read by switching tenant. The RPC does check it: under the second tenant, the first tenant's chunk returns no row. Sub-ruling (b) implies this; pgTAP `038` pins both halves.
- **A signed URL can outlive the access.** Supabase's sign endpoint needs only `select` on the object, and Storage does not apply RLS again when the URL is used. A member who holds their own access token could therefore mint a URL while they may read the object, and that URL would work until it expires, even after a revocation. The caller chooses the lifetime and this design sets no limit on it. What bounds the residual:
  - TerraOI never signs for a reader (Decision 1), and ADR-0003 keeps the access token on the server, so the browser has nothing to sign with. The case needs a token obtained some other way.
  - The URL opens one object, which that member could already have downloaded and kept. It gives them no new content, but it can be passed on.
- Apart from such a URL, access ends on the next request when the member leaves the project or tenant, the project is archived, the source is revoked or the version is superseded. pgTAP `038` pins each case.
- Uploader access is unchanged: the insert, select and delete policies from #38 and #40 are not edited.
- The route `GET /api/evidence/[id]` (T-203) is a separate PR. It counts refused opens in the Worker log with a reason code and no ids (#556).

## Alternatives considered

- **A short-lived signed URL from the route.** Rejected: it breaks ADR-0011's one-signer boundary, and the browser would hold a URL that works until it expires.
- **The ADR-0011 signer, called for readers.** Rejected: it puts the service-role key behind a path any reader can trigger.
- **Refuse signing in the policy.** Storage names the operation it is running (`storage.object.sign`), so the policy could admit downloads only. Not adopted now: CI runs without `storage-api`, so no test here would show that it works or that downloads still do. It can be added in a later migration, once checked on staging.
- **Return no row when there is no file.** Rejected: the route could not tell a form answer from a withheld source.
- **#291's `citation_open` migration.** Rejected: it copied the predicate instead of reusing it, and let a member of any bound project in.
