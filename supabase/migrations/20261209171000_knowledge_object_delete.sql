-- T-112 follow-up, #40 item 5: a quarantined or failed capture's object is not kept.
--
-- The capture path (`handleCompleteUpload`) deletes the refused object under the caller's own token
-- *before* it records the refusal (`record_upload_outcome_v1`). A sweep was not chosen: it would need
-- a service-role key, which this path never holds (#38). Expired-session cleanup is out of scope here.
--
-- The delete policy reuses the insert/select predicate of `20261121180000_knowledge_storage_and_find_
-- session.sql` unchanged: an `awaiting_upload`, unexpired session created by the caller, whose
-- `object_ref` is exactly this path, with publish permission still held. So a member deletes only the
-- object of their own open session, and nothing once the session is quarantined, failed, completed or
-- expired. No new function is created, so `001`'s allow-list is untouched (FAQ-0010).
--
-- New migration, never an edit of the merged one (AGENTS.md §6). pgTAP: `042_knowledge_storage`.

drop policy if exists knowledge_objects_delete on storage.objects;

create policy knowledge_objects_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'knowledge'
    and public.user_may_access_knowledge_object(name)
  );
