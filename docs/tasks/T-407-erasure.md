# T-407 Erasure: one document, one conversation, one person, one organization

Lane: shared · Week: 4 · Protected: yes (`supabase/migrations/`) · Depends on: T-104, T-213, T-313 (merged)
Status: in progress (wyuinline): all four cases are built ([#687](https://github.com/TerraOI/TerraOI/issues/687)); the staging runs are open
Plan refs: §7.5, §9.4; F14, F22

## Goal
The owner can erase stored data for good, with a record of each erasure and no way around it. The owner ruled on [#687](https://github.com/TerraOI/TerraOI/issues/687) (2026-12-24) that this must be merged before any real customer data is loaded.

## Owns (may edit)
- one migration for each case, and their pgTAP suites (`191_erase_conversation`, `192_erase_document`, `194_erase_person`, `196_erase_organisation`)
- `docs/runbooks/erasure.md`, `docs/decisions/0029-erasure.md`

## Must not edit
- merged migrations; read policies; the review and publication functions, except the guards named in ADR-0029

## Contract
[ADR-0029](../decisions/0029-erasure.md). `toi_control.erase_conversation_v1(p_organisation_id uuid, p_conversation_id uuid, p_reason text, p_requested_by text) returns uuid`, and `toi_control.erase_document_v1(p_organisation_id uuid, p_source_id uuid, p_reason text, p_requested_by text) returns table (o_erasure_id uuid, o_state text, o_files_to_delete text[])`, and `toi_control.erase_person_v1(p_organisation_id uuid, p_user_id uuid, p_reason text, p_requested_by text) returns table (o_erasure_id uuid, o_sign_in_erased boolean)`, and `toi_control.erase_organisation_v1(p_organisation_id uuid, p_slug text, p_reason text, p_requested_by text) returns table (o_erasure_id uuid, o_state text, o_files_to_delete text[])`. The database owner only.

## Acceptance tests (write first)
Conversation (suite 191):
- [x] positive: a conversation with a completed, cited and audited run is erased, and no table holds its text
- [x] negative: a direct `delete` stays refused, before and after; another conversation and another organization are untouched; no role but the owner may call it
- [x] failure: an unknown id, a wrong reason or a missing operator changes nothing; a repeated call adds no second record

Document: an upload, an approved note or a submitted form (suite 192):
- [x] the text, chunks, vectors and artifacts are gone; the version row stays, without content, in state `deleted`
- [x] it works with a completed upload, artifacts and cited evidence, and removes the quotes that past answers hold
- [x] the search text of a follow-up question goes too, in every conversation that cited the document, also when a run ends during the erasure (suite 207, [#1075](https://github.com/TerraOI/TerraOI/issues/1075))
- [x] the other four foreign keys of #687 empty only their own column
- [x] a note or a form loses its text in the submission too
- [x] it ends as `deleted` only when none of its files is left in Storage
- [ ] on staging: the files are deleted in Storage, and the second call answers `deleted`

Person (suite 194):
- [x] their notes that were never approved and their form drafts are gone
- [x] their conversations, name, address and sign-in are gone; what they reviewed or uploaded for the company stays, without naming them
- [x] a person of two organizations keeps the sign-in and the other organization's data; the last admin is refused
- [ ] on staging: a real sign-in is erased, and an open session of that person stops working

Organization (suite 196):
- [x] with a row in every table that has an `organisation_id`, all of them are gone; only the run audit and the erasure records stay
- [x] no table names the organization, its host or an address of its people
- [x] another organization is exactly as it was, and so are the sign-ins of its members and of TerraOI's operators
- [x] an organization in use, a wrong slug and a direct delete are refused
- [ ] on staging: the files are deleted in Storage, and the second call answers `deleted`

After a restore ([#1073](https://github.com/TerraOI/TerraOI/issues/1073)):
- [x] what was erased after the backup is erased again in the restored copy (suite 208)
- [ ] **before the first real customer data:** a daily copy of the same list outside the database, so that a lost database is covered too (supervisor ruling, [#1073](https://github.com/TerraOI/TerraOI/issues/1073)). Where it is kept is the owner's decision

## Done evidence
The suite numbers in each PR. The owner runs each case once on staging with synthetic data.

## Out of scope
- How long each kind of data is kept: a separate owner decision with the privacy advice in [#782](https://github.com/TerraOI/TerraOI/issues/782)
- A button for users or tenant admins
