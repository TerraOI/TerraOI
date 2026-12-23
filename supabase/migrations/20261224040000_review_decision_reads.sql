-- T-213 / #602: review decisions are readable only with their version, and members cannot read
-- outbox_events.
--
-- knowledge_review_decisions_scoped_read gains source_version_is_readable(source_version_id), so a
-- member no longer sees a review decision of a project they cannot read, or of a revoked version.
-- outbox_events is the pipeline's queue: authenticated loses SELECT and its scoped read policy.

drop policy knowledge_review_decisions_scoped_read on public.knowledge_review_decisions;
create policy knowledge_review_decisions_scoped_read on public.knowledge_review_decisions
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.source_version_is_readable(source_version_id)
  );

drop policy outbox_events_scoped_read on public.outbox_events;
revoke select on public.outbox_events from authenticated;
