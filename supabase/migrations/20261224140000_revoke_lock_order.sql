-- T-213 / #688 (owner decision, 2026-12-23): a revoke takes its locks in the workers' order.
--
-- revoke_source_v1 locked the source, then its versions, then its jobs. The workers lock their job first, so
-- a revoke that met a chunk write or a publish could end in a deadlock (40P01). If Postgres then rolled the
-- revoke back, the document stayed live. Since 20261224120000 a class raise locks jobs before versions too.
-- Now a revoke:
--   1. reads the source without a lock and checks the reviewer's permission and project audience;
--   2. locks the source's open jobs in id order, then the source, then its versions;
--   3. checks the source's state and the audience again, once the source is locked;
--   4. updates the versions, the source and the jobs, as before.
-- The body is the latest one on main (20261124130000) with only the changes marked #688. The signature,
-- search_path and privileges do not change.
--
-- Known cases that can still deadlock (review-rpc.ts runs a revoke once more on 40P01, and only then):
--   * a worker that leases a job queued after step 2 began. The last update wants that job, and the worker
--     wants the source or its version;
--   * a class raise, when the source has several live versions and no open job. The raise locks the
--     versions in no fixed order;
--   * a dispatch that adds jobs to two versions of the source. Each new job holds a share lock on its version.

begin;

create or replace function public.revoke_source_v1(
  p_organisation_id uuid,
  p_source_id uuid,
  p_reason text default null
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_source public.knowledge_sources%rowtype;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to revoke knowledge' using errcode = '42501';
  end if;

  -- #688: read without a lock first, so a reviewer who may not revoke this source never holds one.
  select * into v_source
    from public.knowledge_sources
   where id = p_source_id
     and organisation_id = v_organisation;
  -- #267 B2: the same audience rule as review and publish. A permitted user outside a project
  -- cannot revoke that project's sources.
  if not found or not public.user_in_collection_audience(v_source.collection_id) then
    raise exception 'not permitted to revoke knowledge' using errcode = '42501';
  end if;

  -- #688: the open jobs first, which is the workers' order.
  perform 1
     from public.ingestion_jobs j
    where j.organisation_id = v_organisation
      and j.status in ('queued', 'leased', 'running')
      and j.source_version_id in (select v.id from public.source_versions v
                                   where v.organisation_id = v_organisation
                                     and v.source_id = p_source_id)
    order by j.id
      for update;

  -- #688: then the source. The state and the audience may have changed during the wait.
  select * into v_source
    from public.knowledge_sources
   where id = p_source_id
     and organisation_id = v_organisation
     for update;
  if not found or not public.user_in_collection_audience(v_source.collection_id) then
    raise exception 'not permitted to revoke knowledge' using errcode = '42501';
  end if;
  if v_source.lifecycle_state = 'revoked' then
    return; -- idempotent
  end if;
  if v_source.lifecycle_state = 'deleted' then
    raise exception 'source is deleted' using errcode = '22023';
  end if;

  -- #688: then the versions. `for update` also waits for a dispatch that is adding a job to one of them,
  -- so the job update at the end sees that job.
  perform 1
     from public.source_versions v
    where v.organisation_id = v_organisation
      and v.source_id = p_source_id
    order by v.version_number
      for update;

  update public.source_versions
     set state = case when state in ('published', 'awaiting_review', 'indexing', 'extracting', 'validating', 'received')
                      then 'revoked' else state end,
         revoked_at = coalesce(revoked_at, now()),
         failure_note = coalesce(failure_note, nullif(btrim(coalesce(p_reason, '')), ''), 'revoked'),
         updated_at = now()
   where organisation_id = v_organisation
     and source_id = p_source_id
     and state not in ('revoked', 'deleting', 'deleted', 'superseded');

  update public.knowledge_sources
     set lifecycle_state = 'revoked',
         revoked_at = coalesce(revoked_at, now()),
         current_version_id = null,
         updated_at = now()
   where id = p_source_id
     and organisation_id = v_organisation;

  -- Abort in-flight jobs for this source's versions (cannot republish). This is a new read, so it also
  -- finds a job that was queued after the locks above.
  update public.ingestion_jobs j
     set status = 'failed',
         last_error = 'source_revoked',
         lease_token = null,
         lease_expires_at = null,
         updated_at = now()
   where j.organisation_id = v_organisation
     and j.source_version_id in (
       select v.id from public.source_versions v
        where v.source_id = p_source_id and v.organisation_id = v_organisation
     )
     and j.status in ('queued', 'leased', 'running');
end;
$$;

comment on function public.revoke_source_v1(uuid, uuid, text) is
  'F14: revoke a source — retrieval blocked by lifecycle/state; in-flight jobs fail closed.';

revoke all on function public.revoke_source_v1(uuid, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.revoke_source_v1(uuid, uuid, text) to authenticated;

commit;
