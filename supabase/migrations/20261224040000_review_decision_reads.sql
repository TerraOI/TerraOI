-- T-213 / #602: review decisions are readable only with their version's content, a rejection reason only by
-- people who may review, and members cannot read outbox_events.
--
-- knowledge_review_decisions_scoped_read gains source_version_content_is_readable(source_version_id)
-- (20261224030000). A member sees no decision about a project they cannot read, about a revoked version, or
-- about a version that waits for review or was rejected. Holders of knowledge.review at write|admin, or
-- knowledge.admin at admin, do (owner decision, 2026-12-24).
--
-- review_decision_v1 also copies the reason of a rejection to source_versions.failure_note, and the uploader
-- of a version may read its row (#601). So failure_note leaves the member's column privileges (FAQ-0028).
-- The uploader still reads the state.
--   FAQ-0028 audit: no code in src/ or workers/ reads source_versions with a member's token, and no SECURITY
--   INVOKER function reads failure_note or a whole source_versions row. A member-token `select=*` on the
--   table now fails with 42501. A column added later is closed until it is granted by name.
--
-- outbox_events is the pipeline's queue: authenticated loses SELECT and its scoped read policy.
-- pgTAP: 131_review_decision_reads.

drop policy knowledge_review_decisions_scoped_read on public.knowledge_review_decisions;
create policy knowledge_review_decisions_scoped_read on public.knowledge_review_decisions
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.source_version_content_is_readable(source_version_id)
  );

revoke select on table public.source_versions from authenticated;
grant select (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash, object_ref,
  state, parser_generation, payload, body_text, published_at, revoked_at, created_at, updated_at
) on public.source_versions to authenticated;
revoke select (failure_note) on public.source_versions from authenticated;

drop policy outbox_events_scoped_read on public.outbox_events;
revoke select on public.outbox_events from authenticated;
