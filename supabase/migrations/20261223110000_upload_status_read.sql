-- T-211 failure box, the readable half: a scan that waits for the local box is shown as "queued for OCR"
-- (plan §7.2, F12, F32). Until now nothing told an uploader where a completed upload was.
--
-- One read-only RPC. It writes nothing, and changes no table, policy or existing function.
--
-- Audience: the active member who began the upload session, while the captured version is still readable
-- to them. Every reason to withhold is the same empty result: unknown id, another member's upload,
-- another tenant's, a session that never completed, a version or source since revoked, or a project the
-- caller has left (#13(2)). A caller who is not an active member of the named organisation is refused by
-- set_tenant_scope with 28000 before any upload is looked at, as in every scoped RPC.
--
-- SECURITY INVOKER: the caller's own RLS on the three tables is the ceiling. The columns read are ones
-- `authenticated` already holds, and lease_token is not among them (FAQ-0028).
--
-- Waiting is read from the job, not from `state = 'extracting'`: no function on main moves a version from
-- `received` to `extracting`, so a retargeted scan can be waiting in either. The state arm only stops a
-- leftover job from describing a version that has moved past extraction.

create or replace function public.knowledge_upload_status_v1(
  p_organisation_id uuid,
  p_upload_session_id uuid
) returns table (o_version_state text, o_waiting_for_box boolean)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);

  return query
    select v.state,
           v.state in ('received', 'validating', 'extracting')
           and exists (
             select 1
               from public.ingestion_jobs j
              where j.source_version_id = v.id
                and j.organisation_id = v.organisation_id
                and j.stage = 'extract'
                and j.parser_generation = v.parser_generation
                and j.executor = 'local_box'
                and j.status = 'queued'
           )
      from public.knowledge_upload_sessions s
      join public.source_versions v
        on v.id = s.source_version_id and v.organisation_id = s.organisation_id
     where s.id = p_upload_session_id
       and s.organisation_id = p_organisation_id
       and s.created_by = auth.uid()
       and public.source_version_is_readable(v.id);
end;
$$;

comment on function public.knowledge_upload_status_v1(uuid, uuid) is
  'Status of the caller''s own completed upload (T-211, plan §7.2): the version state, and whether its extract job for the current parser generation is queued for the local box. It does not say whether the box is running. p_organisation_id first; scope via set_tenant_scope (FAQ-0011). No row for an unknown, unfinished, foreign or no-longer-readable upload: no existence signal (#13(2)).';

revoke execute on function public.knowledge_upload_status_v1(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.knowledge_upload_status_v1(uuid, uuid) to authenticated;
