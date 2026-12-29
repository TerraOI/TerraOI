# T-301 TerraOI forms: two seeded templates, submissions become knowledge

Lane: 1 · Week: 3 · Protected: yes (`supabase/migrations/`) · Depends on: T-111 (merged), T-112 (a and b merged as #32/#54), T-102 (code halves a–d merged as #30/#50/#52/#57; staging evidence owed), T-103 (the brand validation half merged as #119; brand rows #150 and the shell #173 merged), T-113 (the chunker and embedding gate merged as #80; publish is not on `main`) · Status: in progress (wyuinline, handed back from wyu610 by the owner on 2026-12-22; wyu610 held it from 2026-12-03; the [#640](https://github.com/TerraOI/TerraOI/issues/640) fix, a named draft submitted only when it matches the post, merged as [#662](https://github.com/TerraOI/TerraOI/pull/662); #320 merged; work before the wyu610 period also by wyuinline) — PR-1 #197 (SQL slice) merged on main; PR-2 #220 (Forms UI and `seeded-templates.test.ts`) code complete; draft reopening and correction prefill (#220 N1, N2) merged as #419 (migration `20261204110000_forms_draft_read.sql`), with the draft-id pin and pgTAP 138's company2 row added for #471; staging evidence owed (T-004 §20.8); [#686](https://github.com/TerraOI/TerraOI/issues/686) (the database refuses every template that the app refuses) with migration `20261226000000_form_template_guard.sql` and pgTAP 170. [#1037](https://github.com/TerraOI/TerraOI/issues/1037) (`order` and `maxLength` mean the same in the app and the database) with migration `20261227110000_form_template_numbers.sql`.
Gated by decisions: all three closed with rulings, checked 2026-11-17 — [#51](https://github.com/TerraOI/TerraOI/issues/51) option 1 (extracted `body_text` is written at capture for text-like payloads, which is what this packet already assumes), [#39](https://github.com/TerraOI/TerraOI/issues/39) the merged capture predicate stands and a seeded `contributor` role is wanted (still absent from `supabase/seed.sql`, so a form submitter with `knowledge.write` is built in-transaction in pgTAP), [#64](https://github.com/TerraOI/TerraOI/issues/64) option 2 — the app sends email, transport owned by T-105 (open as #139), so no notification ships in this SQL slice.
Plan refs: §7.6, §6.1 (Forms group), §6.2, §16 (Forms/OCR row), §15.0 ("2–3 seeded forms"), §20.3; F33 over [T-112](./T-112-uploads-extract.md)/[T-113](./T-113-chunk-embed-publish.md)'s capture and publish path

## Rulings
[#677 ruling](https://github.com/TerraOI/TerraOI/issues/677) (owner decision, 2026-12-24), built in `20261226140000_form_draft_update.sql`, 080 tests 181 to 201.
- **A draft is updated in place.** Its author may change the values. The template, version, author and correction link stay fixed. A submitted row never changes.
- **Every save raises the revision by one.** Saving and submitting name the revision the author had open, and SQL checks it under the row lock. On a mismatch nothing changes, and the author sees "This draft was changed somewhere else. Open it again to see the latest version."
- **Submitting with edits** saves them over the draft and then submits it. If the submit fails, the draft keeps the edits.
- **A first submit saves its draft first,** as its own request, and then submits that draft by name. If the answer is lost, a retry is refused, so the form is captured once.
- **The request limit follows the form limit.** A form may hold 100,000 characters in any script, so the body cap is three bytes for each, plus 1 KiB.
- **To drop later:** `submit_form_v1` and `list_form_drafts_v1`, once no deployed app calls them.

## Goal
An employee opens a **platform-seeded form** in the tenant shell — a UAV pre-flight checklist and a GPR
field log at minimum — fills it against one exact template version, and submitting creates an immutable
`form_submission` plus a `source_version` in the knowledge pipeline: structured values with a rendered
text representation, field values citable as `form_field` evidence, publication under the collection's
review policy, corrections linked as new versions. Forms reuse the knowledge pipeline (TOI-ADR-16).

## Owns (may edit)
- `src/platform/forms/` (template resolution, validation against the exact version, submission, rendered
  text, correction linking), `src/app/(tenant)/forms/`, `src/components/forms/`
- one migration `supabase/migrations/YYYYMMDDHHMMSS_forms.sql`: `form_templates`, `form_submissions` and
  the scoped RPCs (`save_form_draft_v1`, `submit_form_v1`) — timestamp agreed in the daily sync
- `supabase/tests/database/080_forms.test.sql`, `src/platform/forms/*.test.ts`, and the 2–3 synthetic
  platform templates added to `supabase/seed.sql` in the same PR as that migration

## Must not edit
`src/contracts/` — [`FormTemplate`](../../src/contracts/form-template.ts) is merged from T-002 and any
change needs an ADR ([COORDINATION.md §2](../../docs/COORDINATION.md)); merged migrations;
`src/platform/knowledge/` and `src/app/api/knowledge/` (Lane 2 owns knowledge writes and its route folders,
[FAQ-0004](../../docs/FAQ.md), [FAQ-0005](../../docs/FAQ.md)) — this packet calls the capture RPCs, never a
knowledge table; `src/platform/chat/`; `brand/`.

## Contract
F33 `submitForm` implements the merged
[`FormTemplate`](../../src/contracts/form-template.ts): `scope platform|tenant`, a JSON Schema object at
the root, whitelisted `FormFieldUiHint` keys, `containsUnsafeFormContent` rejecting scripts, CSS and remote
URLs, and `isIngestibleInM1` on the class (§12.4: `restricted` is never ingested). A submission yields the
`form_field` variant of [`EvidenceRef`](../../src/contracts/answer.ts) — `submissionId`, `fieldPath`,
`templateVersion` — which is why the validated version is stored on the row and never re-resolved from the
newest one. Class comes from the template's default collection and never goes down (§6.2), and publish
permission is the merged `user_may_publish_into(uuid)` predicate
([`20261106100000_knowledge_uploads.sql:167`](../../supabase/migrations/20261106100000_knowledge_uploads.sql)).
Rules: [docs/contracts/knowledge-and-jobs.md](../../docs/contracts/knowledge-and-jobs.md).
**Assumed, decision owed:** a submission writes `body_text` at capture, which is #51's option 1
(write-once at capture for text-like payloads); if the supervisor rules otherwise, the rendered-text step,
its RPC and its grants change before this packet is claimed.

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and the line of its label.
pgTAP runs only in CI's `database` job and Vitest in its `verify` job, both green on main `8b47f449`
([run 51223772264](https://github.com/TerraOI/TerraOI/actions/runs/51223772264)).
A box left open is not yet proven in full.

- [x] positive: `supabase/tests/database/080_forms.test.sql` — `submit_form_v1` writes exactly one
      submission, one `source_version` with structured values plus rendered text, and one outbox event in one
      transaction, and the stored template version is the one validated
      — 080: 171-176 (`:321`-`:334`, one of each), 41, 42 (values and text), 45, 106 (version), 204-205 (a failure
      at the last insert leaves nothing)
- [x] positive: `src/platform/forms/seeded-templates.test.ts` — at least two templates parse, one per seeded
      service key (`uav-compliance`, `gpr`) as §7.6 requires, each bound to a publishable collection
      — `seeded-templates.test.ts:22`; the seeded rows themselves 080: 178-180 (`:1361`-`:1384`) and 170
- [x] positive: drafts are private to their author, and a correction creates a linked new submission instead
      of an in-place edit (§7.6 step 4) —
      080 `50` `:396`, `51` `:401`, `139` `:1023` (private), `55` `:441`, `56` `:455`, `58` `:460`, `59` `:465`,
      `60` `:469` (correction)
- [x] negative: same pgTAP file — a company1 submission naming a company2 template or collection is refused
      by the composite FK (`23503`) and a company2 member sees no company1 row; a `client_confidential` Site A
      template refuses a submitter outside Site A (T-214's predicate), and a `suspended` membership creates no
      draft and no submission
      — 080: 32, 207 (template, both ways round), 155, 158-160 (collection), 34, 153 (no row seen), 48, 87 (outside
      Site A), 202-203 (left Site A after drafting), 53, 163-164 (suspended)
- [x] negative: a template with a script key, a `data:`/`https:` value, a CSS key or a `$ref` is refused at
      write; unknown or oversized values fail validation and create no source version
      — 080: 62-66 (`:650`-`:666`); 170 and `template-guard.test.ts:40` run one shared list of refused templates;
      values 080: 23, 24, 208 (no draft, source or version written)
- [x] failure: the template is retired mid-draft → refusal naming the version validated; re-versioned
      mid-draft while that version is still published → accepted against the draft's own pinned version.
      Never a silent re-validation against the new one (§16 Forms/OCR row; owner ruling 2026-12-03,
      [FAQ-0017](../FAQ.md)). A replayed submit is one
      submission; a collection whose policy requires review lands in `awaiting_review`, never published
      — 080: 61, 200; the refusal names the version `forms-service.test.ts:805`; pinned version 103-107; replay 46,
      177; review 160: 9, 10

## Done evidence
`pnpm verify`; `pnpm db:test` (CI `database` job — no Docker here); staging: `field2@company1.test` fills
the UAV pre-flight template, a chat answer cites one field, a correction creates a linked version, and the
same template id on the company2 host creates nothing.

## Out of scope
Form-designer UI and tenant-authored template flows (§15.0 defers the designer), conditional logic beyond
JSON Schema, TOI-07/TOI-10 operational truth (§7.6: a submission is not operational truth until those
modules define authority), printed forms and exports (§20.5 excludes them from M1), publish notifications
(F27, and #64 owns the transport). Draft reopening after reload (PR #220 Round-1 N1) and prefilling
submitted values on linked corrections (N2) are no longer out of scope: both shipped in #419.
