-- #675 (T-212; ADR-0005 §10b): the local box gets its own five attempts.
--
-- job_api.retarget_extract_job_v1 kept the attempts the cloud worker had used. A job handed over on its
-- fifth cloud lease was queued over the cap: no box could lease it, and nothing failed it, because the
-- reclaim reads leased and running rows only.
--
-- 1. The hand-over sets attempt = 1. It is one-way, so a job gets at most ten leases in total. That is
--    the only change to the function (20261120212000); its signature and grants stay.
-- 2. job_api.repair_starved_box_jobs_v1 takes back the jobs already stuck. It is called once here, and
--    is a function so that pgTAP can run the same statement. No role is granted it.
-- pgTAP: 045 (189-194).

begin;

create or replace function job_api.retarget_extract_job_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint,
  p_reason_code text
) returns table (o_outcome text, o_executor text, o_status text, o_fence bigint)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  if p_reason_code is null or not (p_reason_code = any (job_api.retarget_reasons())) then
    raise exception 'reason must be a named retarget code' using errcode = '22023';
  end if;

  update public.ingestion_jobs j
     set executor = 'local_box',
         status = 'queued',
         lease_token = null,
         lease_expires_at = null,
         lease_fence = j.lease_fence + 1,
         -- #675: max_attempts counts per executor. The fence above, not this count, locks the old holder out.
         attempt = 1,
         last_error = p_reason_code
   where j.id = p_job_id
     and j.stage = 'extract'
     and j.executor = 'cloud_worker'
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = 'cloud_worker'
                    and j.organisation_id = any (c.organisations))
   returning j.executor, j.status, j.lease_fence into o_executor, o_status, o_fence;

  if not found then
    o_outcome := 'refused';
    return next;
    return;
  end if;
  o_outcome := 'retargeted';
  return next;
end;
$fn$;

create function job_api.repair_starved_box_jobs_v1() returns integer
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_repaired integer;
begin
  update public.ingestion_jobs
     set attempt = 1
   where stage = 'extract'
     and executor = 'local_box'
     and status = 'queued'
     and attempt > job_api.max_attempts();
  get diagnostics v_repaired = row_count;
  return v_repaired;
end;
$fn$;
comment on function job_api.repair_starved_box_jobs_v1() is
  'Give a queued local-box extract job that is over the attempt cap its own attempts back (#675). Returns how many changed. Run once by its migration; no role is granted EXECUTE.';

revoke all on function job_api.repair_starved_box_jobs_v1()
  from public, anon, authenticated, service_role, toi_job_api;

revoke all on function job_api.retarget_extract_job_v1(text, uuid, text, bigint, text)
  from public, anon, authenticated, service_role;
grant execute on function job_api.retarget_extract_job_v1(text, uuid, text, bigint, text)
  to toi_job_api;

do $$
begin
  raise notice '#675: % stuck local-box jobs repaired', job_api.repair_starved_box_jobs_v1();
end;
$$;

commit;
