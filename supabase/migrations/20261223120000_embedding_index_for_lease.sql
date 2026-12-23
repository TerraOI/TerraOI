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
-- A try that left spend booked and then failed for a reason that is not the document's, a provider 5xx
-- above all (`embedding_provider_error`), uses up its attempt as well and is held longer each time: 15
-- minutes, 1 hour, 4 hours, 12 hours, and the fifth such try ends the job (owner, 2026-12-22, #703 E2).
-- Retried every five minutes without limit, one such document could use up its organisation's budget.
--
-- `lease_parse_job_v1` is re-created with one line changed, its order, so that jobs released again and
-- again cannot keep a healthy one waiting.
--
-- Timestamp: after `main`'s newest, `20261223110000`. One migration in this PR; no table or policy
-- changes.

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
-- so a released job is not leased during its hold; afterwards it queues from the end of the hold (below).
-- Its token is random and returned to nobody, and every holder call also needs status leased or running,
-- so no one holds this job.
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
  v_booked boolean := p_reason_code = 'embedding_provider_error';
  -- Null for an outage, which no attempt count ends.
  v_limit integer := case when v_outage then null else job_api.max_attempts() end;
  v_status text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  if p_reason_code is null
     or p_reason_code not in ('embedding_route_unavailable', 'embedding_failed', 'embedding_provider_error') then
    raise exception 'reason must be a named release code' using errcode = '22023';
  end if;

  update public.ingestion_jobs j
     set status = case when j.attempt > v_limit then 'failed' else 'queued' end,
         lease_token = case when j.attempt > v_limit then null
                            else encode(extensions.gen_random_bytes(24), 'base64') end,
         -- A fresh row has attempt 1 and each lease adds one, so `attempt - 1` is the number of tries
         -- that used an attempt, this one included.
         lease_expires_at = case
           when j.attempt > v_limit then null
           when v_booked then now() + case j.attempt - 1
             when 1 then interval '15 minutes'
             when 2 then interval '1 hour'
             when 3 then interval '4 hours'
             else interval '12 hours' end
           else now() + interval '5 minutes' end,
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
  'Return a leased index job that could not be embedded to the queue (#552): held through the lease pair, fence bumped, last_error set. embedding_route_unavailable gives the attempt back and holds five minutes. embedding_failed uses the attempt up and holds five minutes. embedding_provider_error (a try that left spend booked, #703 E2) uses it up and holds 15 minutes, 1 hour, 4 hours, then 12 hours. Past max_attempts either ends the job as failed / retries_exhausted (o_outcome = failed). A zero-row match is o_outcome = refused.';

-- `lease_parse_job_v1` from `20261126200000_publish_stage_lease.sql`, unchanged but for `order by`: when
-- the job became available, not when it was created. A queued row carries a lease expiry only after a
-- release, where it is the end of the hold; the reclaim above the select, retarget and every new row leave
-- it null, so a stage in which nothing was released keeps its order. `id` settles ties. By creation time,
-- a few old jobs released every five minutes were always first, and newer ones were never leased.
create or replace function job_api.lease_parse_job_v1(
  p_token_hash text,
  p_stage text,
  p_lease_seconds integer
) returns table (
  o_found boolean, o_job_id uuid, o_organisation_id uuid, o_source_version_id uuid,
  o_stage text, o_executor text, o_parser_generation text, o_index_generation integer,
  o_data_class text, o_lease_token text, o_fence bigint, o_attempt integer
)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_job public.ingestion_jobs;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  -- Extract stays open for both executors; index and publish are cloud_worker only
  -- (ingestion_jobs CHECK already pins local_box to extract).
  if p_stage is null or p_stage not in ('extract', 'index', 'publish') then
    raise exception 'this job API leases extract, index, and publish only'
      using errcode = '22023';
  end if;
  if p_lease_seconds is null or p_lease_seconds not between 60 and job_api.max_lease_seconds() then
    raise exception 'lease seconds must be between 60 and %', job_api.max_lease_seconds()
      using errcode = '22023';
  end if;

  -- Reclaim first (#99), scoped to the stage being leased.
  update public.ingestion_jobs j
     set status = case when j.attempt > job_api.max_attempts() then 'failed' else 'queued' end,
         lease_token = null,
         lease_expires_at = null,
         lease_fence = j.lease_fence + 1,
         last_error = case when j.attempt > job_api.max_attempts()
                           then 'retries_exhausted' else j.last_error end
   where j.stage = p_stage
     and j.status in ('leased', 'running')
     and j.lease_expires_at is not null
     and j.lease_expires_at <= now()
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = j.executor
                    and j.organisation_id = any (c.organisations));

  select * into v_job from public.ingestion_jobs j
   where j.stage = p_stage
     and j.status in ('queued', 'leased', 'running')
     and (j.lease_token is null or j.lease_expires_at <= now())
     and j.attempt <= job_api.max_attempts()
     and (p_stage = 'extract' or j.executor = 'cloud_worker')
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = j.executor
                    and j.organisation_id = any (c.organisations))
   order by coalesce(j.lease_expires_at, j.created_at), j.id
   limit 1
   for update skip locked;

  if not found then
    o_found := false;
    return next;
    return;
  end if;

  update public.ingestion_jobs
     set status = 'leased',
         lease_token = encode(extensions.gen_random_bytes(24), 'base64'),
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         lease_fence = lease_fence + 1,
         attempt = attempt + 1
   where id = v_job.id
   returning lease_token, lease_fence, attempt into o_lease_token, o_fence, o_attempt;

  o_found := true;
  o_job_id := v_job.id;
  o_organisation_id := v_job.organisation_id;
  o_source_version_id := v_job.source_version_id;
  o_stage := v_job.stage;
  o_executor := v_job.executor;
  o_parser_generation := v_job.parser_generation;
  o_index_generation := v_job.index_generation;
  o_data_class := v_job.data_class;
  return next;
end;
$fn$;

revoke all on function job_api.lease_parse_job_v1(text, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function job_api.lease_parse_job_v1(text, text, integer)
  to toi_job_api;

commit;
