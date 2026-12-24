-- #614 / ADR-0026: capture refuses a Word or Excel file with more than 16 MiB of XML and relationship
-- parts, with its own reason code, text_too_large.
--
-- The closed list of reason codes is written in two places, and this migration adds the one code to both:
--   * the CHECK on public.knowledge_upload_sessions.reason_code (20261106100000_knowledge_uploads.sql);
--   * public.record_upload_outcome_v1, copied from its latest definition
--     (20261116213000_capture_scope.sql). Only the list changes: same signature, security mode,
--     search_path and body. `create or replace` keeps the owner, the grants and the comment, so 001's
--     allow-list is unchanged.
-- The CHECK was declared inline on its column, so Postgres named it. Dropping it by that name fails
-- loudly if the name is ever different. Existing rows hold only the old codes, so they pass the new CHECK.
--
-- pgTAP: supabase/tests/database/041_knowledge_uploads_guard.test.sql, assertions 58-62.

begin;

alter table public.knowledge_upload_sessions
  drop constraint knowledge_upload_sessions_reason_code_check,
  add constraint knowledge_upload_sessions_reason_code_check check (
    reason_code is null or reason_code in (
      'object_missing', 'empty_object', 'size_exceeded', 'hash_mismatch', 'signature_mismatch',
      'unsupported_type', 'malformed_pdf', 'encrypted_pdf', 'decompression_bomb', 'scan_truncated',
      'session_expired', 'text_too_large'
    )
  );

create or replace function public.record_upload_outcome_v1(
  p_organisation_id uuid,
  p_upload_session_id uuid,
  p_state text,
  p_reason_code text
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_session public.knowledge_upload_sessions;
begin
  -- #163 rule 2, first statement.
  perform public.set_tenant_scope(p_organisation_id);

  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null then
    raise exception 'no authenticated user' using errcode = '28000';
  end if;
  if v_organisation is null then
    raise exception 'tenant scope is required' using errcode = '28000';
  end if;
  if not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if p_state is null or p_state not in ('quarantined', 'failed') then
    raise exception 'an outcome must be quarantined or failed' using errcode = '22023';
  end if;
  if p_reason_code is null or p_reason_code not in (
      'object_missing', 'empty_object', 'size_exceeded', 'hash_mismatch', 'signature_mismatch',
      'unsupported_type', 'malformed_pdf', 'encrypted_pdf', 'decompression_bomb', 'scan_truncated',
      'session_expired', 'text_too_large')
  then
    raise exception 'unknown upload outcome code' using errcode = '22023';
  end if;

  select * into v_session
    from public.knowledge_upload_sessions
   where id = p_upload_session_id
     and organisation_id = v_organisation
     and created_by = v_user
   for update;
  if not found then
    raise exception 'upload session not found in this scope' using errcode = '42501';
  end if;
  if v_session.state = 'completed' then
    raise exception 'a completed capture cannot be re-quarantined (§7.2)' using errcode = '23514';
  end if;
  if v_session.state in ('quarantined', 'failed') then
    -- First refusal wins: the reason an object was kept out of the corpus is audit information, not
    -- something a later retry overwrites. #96 clause 2 makes the guard enforce that for every writer
    -- too; this early return is what keeps a retry a no-op instead of an error for the caller.
    return;
  end if;

  update public.knowledge_upload_sessions
     set state = p_state, reason_code = p_reason_code
   where id = v_session.id and organisation_id = v_organisation;
end;
$$;

commit;
