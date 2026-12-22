-- T-113, #552 (ruled 2026-12-18): the index worker needs the organisation's pinned embedding index
-- before it can embed, and `toi_job_api` holds no table grant. This adds one read under the same lease
-- compare as `artifacts_for_lease_v1` (`20261126190000_index_stage_lease.sql`).
--
-- It also answers the version's class **now** (the higher of version and job, the rule of
-- `write_chunks_v1`): a reviewer may have raised it since the job was queued, and embedding sends the
-- full text to the provider (plan §12.4, ADR-0007).
--
-- The second function returns a job to the queue when it could not be embedded. The owner decided on
-- 2026-12-22 that an outage leaves the job waiting (#552); until now the worker aborted it, `cancelled`
-- is final, and nothing re-queues a cancelled job. This supersedes the abort of #99 / #136 for this one
-- reason. `abort_reasons()` keeps its code, so rows already cancelled stay readable. A failure that may
-- be the document's own (`embedding_failed`) uses up its attempt instead, so it ends like any other job
-- that has used `max_attempts` leases.
--
-- Timestamp: after `main`'s newest, `20261222160000`. One migration in this PR; no table, policy or
-- existing function changes.

begin;

create function job_api.embedding_indexes_for_lease_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint
) returns table (
  o_found boolean,
  o_data_class text,
  o_index_id uuid,
  o_index_key text,
  o_provider_key text,
  o_model text,
  o_dimensions integer,
  o_metric text,
  o_generation integer,
  o_cleared_for text[]
)
language plpgsql stable security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_organisation_id uuid;
  v_executor text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;

  select j.organisation_id,
         j.executor,
         case when public.data_class_rank(v.data_class) >= public.data_class_rank(j.data_class)
              then v.data_class else j.data_class end
    into v_organisation_id, v_executor, o_data_class
    from public.ingestion_jobs j
    join public.source_versions v
      on v.id = j.source_version_id and v.organisation_id = j.organisation_id
   where j.id = p_job_id
     and j.stage = 'index'
     and j.executor = 'cloud_worker'
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and v.state not in ('revoked', 'deleting', 'deleted', 'quarantined')
     and exists (
       select 1
         from job_api.worker_credentials c
        where c.token_hash = p_token_hash
          and c.revoked_at is null
          and c.executor = j.executor
          and j.organisation_id = any (c.organisations)
     );

  -- One answer for a foreign job, a stale fence, an expired lease, a revoked credential or version, and
  -- a class this executor does not clear: no existence signal.
  if not found or not job_api.executor_clears_class(v_executor, o_data_class) then
    o_found := false;
    o_data_class := null;
    return next;
    return;
  end if;

  o_found := true;
  -- Every generation, not only the job's: "an active index at another generation" must wait, while "no
  -- active index" may be written lexical-only, and the worker has to tell the two apart.
  for o_index_id, o_index_key, o_provider_key, o_model, o_dimensions, o_metric, o_generation, o_cleared_for in
    select i.id, i.index_key, i.provider_key, i.model, i.dimensions, i.metric, i.generation, i.cleared_for
      from public.embedding_indexes i
     where i.organisation_id = v_organisation_id
       and i.status = 'active'
     order by i.index_key
  loop
    return next;
  end loop;

  if not found then
    return next; -- a live lease and no active index: one row, index columns null
  end if;
end;
$fn$;

revoke all on function job_api.embedding_indexes_for_lease_v1(text, uuid, text, bigint)
  from public, anon, authenticated, service_role;
grant execute on function job_api.embedding_indexes_for_lease_v1(text, uuid, text, bigint)
  to toi_job_api;

comment on function job_api.embedding_indexes_for_lease_v1(text, uuid, text, bigint) is
  'Active embedding indexes of the leased index job''s organisation, with the version''s current effective data class (T-113, #552). Organisation and version come from the job row; anything but a live lease answers o_found = false with no existence signal. A live lease with no active index answers one row with null index columns.';

-- The hold is the lease pair itself: `lease_parse_job_v1` skips a queued row whose pair has not run out,
-- so a released job waits its turn and cannot block the jobs behind it. Its token is random and returned
-- to nobody, and every holder call also needs status leased or running, so no one holds this job.
-- The last allowed attempt has to end here: the reclaim in `lease_parse_job_v1` fails leased rows only,
-- and a queued row over the limit would never be leased again.
create function job_api.release_index_job_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint,
  p_reason_code text
) returns table (o_outcome text)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_outage boolean := p_reason_code = 'embedding_route_unavailable';
  -- Null for an outage, which no attempt count ends.
  v_limit integer := case when v_outage then null else job_api.max_attempts() end;
  v_status text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  if p_reason_code is null or p_reason_code not in ('embedding_route_unavailable', 'embedding_failed') then
    raise exception 'reason must be a named release code' using errcode = '22023';
  end if;

  update public.ingestion_jobs j
     set status = case when j.attempt > v_limit then 'failed' else 'queued' end,
         lease_token = case when j.attempt > v_limit then null
                            else encode(extensions.gen_random_bytes(24), 'base64') end,
         lease_expires_at = case when j.attempt > v_limit then null else now() + interval '5 minutes' end,
         lease_fence = j.lease_fence + 1,
         -- The lease counted an attempt; an outage is not the document's failure, so give it back.
         attempt = case when v_outage then greatest(j.attempt - 1, 1) else j.attempt end,
         last_error = case when j.attempt > v_limit then 'retries_exhausted' else p_reason_code end
   where j.id = p_job_id
     and j.stage = 'index'
     and j.executor = 'cloud_worker'
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and exists (
       select 1
         from job_api.worker_credentials c
        where c.token_hash = p_token_hash
          and c.revoked_at is null
          and c.executor = j.executor
          and j.organisation_id = any (c.organisations)
     )
  returning j.status into v_status;

  o_outcome := case v_status when 'queued' then 'released' when 'failed' then 'failed' else 'refused' end;
  return next;
end;
$fn$;

revoke all on function job_api.release_index_job_v1(text, uuid, text, bigint, text)
  from public, anon, authenticated, service_role;
grant execute on function job_api.release_index_job_v1(text, uuid, text, bigint, text)
  to toi_job_api;

comment on function job_api.release_index_job_v1(text, uuid, text, bigint, text) is
  'Return a leased index job that could not be embedded to the queue (#552): held for five minutes through the lease pair, fence bumped, last_error set. embedding_route_unavailable gives the attempt back; embedding_failed uses it up, and past max_attempts the job ends as failed / retries_exhausted (o_outcome = failed). A zero-row match is o_outcome = refused.';

commit;
