-- T-113 with T-405, #819: a document that the budget refuses says so, and the operator can see it wait.
--
-- A refused index job went back to the queue as `embedding_route_unavailable`, the word for an outage, every
-- five minutes and without limit. Nothing but a log line told the two apart. Owner decision, 2026-12-24:
--
--  * the release takes a reason of its own, `embedding_budget_refused`. It uses no attempt, so the job never
--    fails by itself, and it holds the job for one hour;
--  * `ingestion_jobs.budget_refused_since` is when the budget first refused the job without a paid try in
--    between. `updated_at` moves with every try, so it cannot say how long the job has waited;
--  * `ops_metrics.embedding_budget_wait` counts the waiting jobs per organisation with the age of the oldest.
--
-- release_index_job_v1 is the body of 20261224220000_raise_releases_index.sql with those changes. The reasons
-- it took before act as before, so a Worker deployed earlier keeps working. A job that is already waiting
-- gets the new reason at its next try.
--
-- Members cannot read the new column: ingestion_jobs is granted to them by column (20261217210000).
-- Acceptance tests: supabase/tests/database/052_embedding_index_for_lease.test.sql (66-78), 111 (68-71).

begin;

alter table public.ingestion_jobs add column budget_refused_since timestamptz;

comment on column public.ingestion_jobs.budget_refused_since is
  'When the budget first refused this index job, kept over an outage and cleared when a try gets past the budget (#819). Meaningful only while last_error is embedding_budget_refused.';

create or replace function job_api.release_index_job_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint,
  p_reason_code text
) returns table (o_outcome text)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_over_budget boolean := p_reason_code = 'embedding_budget_refused';
  v_unpaid boolean := v_over_budget or p_reason_code = 'embedding_route_unavailable';
  v_booked boolean := p_reason_code = 'embedding_provider_error';
  -- Null for an outage and for a budget refusal, which no attempt count ends.
  v_limit integer := case when v_unpaid then null else job_api.max_attempts() end;
  v_status text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  if p_reason_code is null
     or p_reason_code not in ('embedding_route_unavailable', 'embedding_budget_refused', 'embedding_failed',
                               'embedding_provider_error', 'class_raised') then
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
           -- Each try reserves the whole document first, so it holds shared budget while it asks (#819).
           when v_over_budget then now() + interval '1 hour'
           else now() + interval '5 minutes' end,
         lease_fence = j.lease_fence + 1,
         -- The lease counted an attempt; neither an outage nor the budget is the document's failure, so give it back.
         attempt = case when v_unpaid then greatest(j.attempt - 1, 1) else j.attempt end,
         last_error = case when j.attempt > v_limit then 'retries_exhausted' else p_reason_code end,
         -- An outage says nothing about the budget, so it keeps the time. Any other release means that the
         -- budget let the try through.
         budget_refused_since = case
           when v_over_budget then coalesce(j.budget_refused_since, now())
           when v_unpaid then j.budget_refused_since end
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

comment on function job_api.release_index_job_v1(text, uuid, text, bigint, text) is
  'Return a leased index job that could not be embedded or written to the queue (#552): held through the lease pair, fence bumped, last_error set. embedding_route_unavailable gives the attempt back and holds five minutes. embedding_budget_refused (#819: the organisation may not spend now) gives it back too, holds one hour, and keeps the time of the first refusal in budget_refused_since. embedding_failed, and class_raised (#941: the data class was raised during embedding), use the attempt up and hold five minutes. embedding_provider_error (a try that left spend booked, #703 E2) uses it up and holds 15 minutes, 1 hour, 4 hours, then 12 hours. Past max_attempts each of these three ends the job as failed / retries_exhausted (o_outcome = failed). A zero-row match is o_outcome = refused.';

revoke all on function job_api.release_index_job_v1(text, uuid, text, bigint, text)
  from public, anon, authenticated, service_role;
grant execute on function job_api.release_index_job_v1(text, uuid, text, bigint, text) to toi_job_api;

-- A job on lease for its hourly try is still waiting, so the count does not drop for that minute.
create view ops_metrics.embedding_budget_wait as
  select j.organisation_id,
         count(*) filter (where j.status in ('queued', 'leased', 'running')
                            and j.last_error = 'embedding_budget_refused') as waiting_count,
         max(extract(epoch from now() - j.budget_refused_since))
           filter (where j.status in ('queued', 'leased', 'running')
                     and j.last_error = 'embedding_budget_refused') as oldest_wait_seconds
    from public.ingestion_jobs j
   group by j.organisation_id;

revoke all on ops_metrics.embedding_budget_wait from public, anon, authenticated, service_role;
grant select on ops_metrics.embedding_budget_wait to toi_ops_metrics;

commit;
