-- T-405 (plan §17.1): the server-only read path for the ops metrics defined in scripts/ops-metrics.mjs.
--
-- Rulings applied: S6 (2026-11-18) and the 2026-12-06 packet ruling. Fleet metrics span tenants and
-- plan §3.2 gives a platform admin no automatic customer access, so nothing here is granted to a
-- request role and there is no `ops.read` area. One NOLOGIN role, toi_ops_metrics, reads the schema
-- (one role per server path, #134). Its login is the owner's step on T-004.
--
-- Shape (ADR-0002 / ADR-0012): a non-exposed schema, USAGE on it, and a named grant per object. The
-- reader holds no privilege on any source table. The views run as their owner, which is how they read
-- across tenants. Seven objects are SECURITY DEFINER functions with a pinned search_path instead:
--   * five need a value only the owner sets (a window, an allowance, the paid-provider list). The value
--     is a required argument and a missing one is refused (22023); no default is invented here.
--   * two use the job_api bounds. A view would check EXECUTE on job_api functions as the reader, and
--     the reader is granted nothing outside this schema.
--
-- Reading a result: object and column names are the metric ids and `columns` of scripts/ops-metrics.mjs.
--   * no row: the source holds nothing for that tenant, which is not a 0;
--   * a count of 0: the source was read and none matched;
--   * a null age: the source was read and nothing is waiting, or the age is unknown.
-- A metric with no object here has no reading; scripts/ops-metrics.mjs reports it as not_available.
--
-- Content rule (§17.1): ids, registry keys, closed-vocabulary states, counts, ages and ratios only.
-- Acceptance tests: supabase/tests/database/111_ops_metrics.test.sql.

begin;

create schema if not exists ops_metrics;
revoke all on schema ops_metrics from public, anon, authenticated, service_role;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'toi_ops_metrics') then
    create role toi_ops_metrics nologin;
  end if;
end
$$;

comment on role toi_ops_metrics is
  'NOLOGIN reader for the ops dashboard server path (T-405, S6). USAGE on ops_metrics, SELECT on its views and EXECUTE on its functions only; no privilege on any source table. The login user that is IN ROLE it and its binding are owner steps (T-004 §20.8).';
comment on schema ops_metrics is
  'Aggregate, content-free ops metrics (T-405, plan §17.1). Not exposed through the Data API. Read only as toi_ops_metrics; no request role holds any privilege here (S6).';

grant usage on schema ops_metrics to toi_ops_metrics;

-- ---------------------------------------------------------------- ingestion queue (ingestion_jobs)
create view ops_metrics.ingestion_queue_depth as
  select j.organisation_id,
         j.stage,
         j.executor,
         count(*) filter (where j.status in ('queued', 'leased', 'running')) as waiting_count
    from public.ingestion_jobs j
   group by j.organisation_id, j.stage, j.executor;

create view ops_metrics.ingestion_queue_oldest_age as
  select j.organisation_id,
         j.stage,
         max(extract(epoch from now() - j.updated_at)) filter (where j.status = 'queued') as oldest_wait_seconds
    from public.ingestion_jobs j
   group by j.organisation_id, j.stage;

create view ops_metrics.ingestion_lease_expired_count as
  select j.organisation_id,
         j.stage,
         count(*) filter (where j.status in ('leased', 'running') and j.lease_expires_at < now()) as expired_lease_count
    from public.ingestion_jobs j
   group by j.organisation_id, j.stage;

-- The dead letter is `failed` with last_error = 'retries_exhausted' (ADR-0005 §10b, #99). last_error is
-- compared and never returned: it can hold free text.
create view ops_metrics.ingestion_failed_not_replayed as
  select j.organisation_id,
         j.stage,
         count(*) filter (where j.status = 'failed' and j.last_error = 'retries_exhausted') as dead_letter_count,
         max(extract(epoch from now() - j.updated_at))
           filter (where j.status = 'failed' and j.last_error = 'retries_exhausted') as oldest_dead_letter_seconds
    from public.ingestion_jobs j
   group by j.organisation_id, j.stage;

create view ops_metrics.ingestion_failed_other as
  select j.organisation_id,
         j.stage,
         count(*) filter (where j.status = 'failed' and j.last_error is distinct from 'retries_exhausted') as other_failed_count
    from public.ingestion_jobs j
   group by j.organisation_id, j.stage;

-- max_attempt is the highest attempt among the jobs still waiting.
create function ops_metrics.ingestion_attempt_pressure()
returns table (organisation_id uuid, stage text, high_attempt_count bigint, max_attempt integer)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
  select j.organisation_id,
         j.stage,
         count(*) filter (where j.status in ('queued', 'leased', 'running')
                            and j.attempt >= job_api.max_attempts() - 1),
         max(j.attempt) filter (where j.status in ('queued', 'leased', 'running'))
    from public.ingestion_jobs j
   group by j.organisation_id, j.stage;
$fn$;

-- T-211's reconciler view lists job and version ids; only its counts cross into this schema.
create function ops_metrics.reconciler_findings()
returns table (organisation_id uuid, finding text, stage text, finding_count bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
  select f.organisation_id, f.finding, f.stage, count(*)
    from job_api.reconciler_findings f
   group by f.organisation_id, f.finding, f.stage;
$fn$;

-- ---------------------------------------------------------------- extraction and index
create view ops_metrics.extract_stage_age_local_box as
  select j.organisation_id,
         max(extract(epoch from now() - j.updated_at))
           filter (where j.status in ('queued', 'leased', 'running')) as oldest_extract_seconds,
         count(*) filter (where j.status in ('queued', 'leased', 'running')) as waiting_count
    from public.ingestion_jobs j
   where j.stage = 'extract' and j.executor = 'local_box'
   group by j.organisation_id;

create view ops_metrics.extract_stage_age_cloud_worker as
  select j.organisation_id,
         max(extract(epoch from now() - j.updated_at))
           filter (where j.status in ('queued', 'leased', 'running')) as oldest_extract_seconds,
         count(*) filter (where j.status in ('queued', 'leased', 'running')) as waiting_count
    from public.ingestion_jobs j
   where j.stage = 'extract' and j.executor = 'cloud_worker'
   group by j.organisation_id;

create view ops_metrics.index_generation_publish_lag as
  select i.organisation_id,
         i.generation,
         max(extract(epoch from now() - i.created_at)) filter (where i.status = 'building') as build_age_seconds
    from public.embedding_indexes i
   group by i.organisation_id, i.generation;

create view ops_metrics.published_generation_pinned as
  select i.organisation_id,
         i.index_key,
         max(i.generation) filter (where i.status = 'active') as pinned_generation,
         count(*) filter (where i.status = 'active') as active_generation_count
    from public.embedding_indexes i
   group by i.organisation_id, i.index_key;

-- ---------------------------------------------------------------- review and outbox
create view ops_metrics.quarantined_sources_count as
  select v.organisation_id,
         count(*) filter (where v.state = 'quarantined') as quarantined_count
    from public.source_versions v
   group by v.organisation_id;

-- updated_at stands in for time-in-state: there is no per-state timestamp.
create view ops_metrics.review_backlog_age as
  select v.organisation_id,
         v.collection_id,
         max(extract(epoch from now() - v.updated_at)) filter (where v.state = 'awaiting_review') as oldest_pending_seconds,
         count(*) filter (where v.state = 'awaiting_review') as pending_count
    from public.source_versions v
   group by v.organisation_id, v.collection_id;

create view ops_metrics.outbox_unprocessed_depth as
  select o.organisation_id,
         o.aggregate_type,
         count(*) filter (where o.processed_at is null) as unprocessed_count
    from public.outbox_events o
   group by o.organisation_id, o.aggregate_type;

create view ops_metrics.outbox_oldest_lag as
  select o.organisation_id,
         max(extract(epoch from now() - o.created_at)) filter (where o.processed_at is null) as oldest_event_seconds
    from public.outbox_events o
   group by o.organisation_id;

-- ---------------------------------------------------------------- runs and budget
create function ops_metrics.interactive_latency_p95(p_window interval)
returns table (organisation_id uuid, expert_key text, p95_seconds double precision, run_count bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_window is null or p_window <= interval '0' then
    raise exception 'the window is owner-set: pass a positive interval' using errcode = '22023';
  end if;
  return query
    select r.organisation_id,
           r.expert_key,
           percentile_cont(0.95) within group (
             order by extract(epoch from r.completed_at - r.started_at)::double precision),
           count(*)
      from public.agent_runs r
     where r.status <> 'running'
       and r.started_at >= now() - p_window
     group by r.organisation_id, r.expert_key;
end;
$fn$;

create function ops_metrics.budget_reservation_failure(p_window interval)
returns table (organisation_id uuid, ambiguous_count bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_window is null or p_window <= interval '0' then
    raise exception 'the window is owner-set: pass a positive interval' using errcode = '22023';
  end if;
  return query
    select b.organisation_id,
           count(*) filter (where b.state = 'ambiguous' and b.created_at >= now() - p_window)
      from public.budget_reservations b
     group by b.organisation_id;
end;
$fn$;

-- In the ledger's units; a currency rate is the owner's.
create view ops_metrics.cost_per_answered_question as
  select b.organisation_id,
         sum(b.used_units) / count(distinct r.id) as units_per_answer,
         count(distinct r.id) as answered_count
    from public.budget_reservations b
    join public.agent_runs r on r.id = b.run_id and r.organisation_id = b.organisation_id
   where b.state = 'settled' and r.status = 'answered'
   group by b.organisation_id;

-- Platform rows: one provider's units summed over every tenant, with no tenant column.
-- allowance_basis repeats the allowance the ratio was divided by, so a stored row explains itself.
create function ops_metrics.free_allowance_burn(p_provider_key text, p_allowance_units bigint)
returns table (provider_key text, period text, burn_ratio numeric, allowance_basis bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_provider_key is null or p_allowance_units is null or p_allowance_units <= 0 then
    raise exception 'the allowance is owner-set: pass a provider key and a positive number of units'
      using errcode = '22023';
  end if;
  return query
    select b.provider_key,
           b.month_key,
           sum(b.used_units) / p_allowance_units,
           p_allowance_units
      from public.budget_reservations b
     where b.provider_key = p_provider_key
       and b.state in ('settled', 'ambiguous')
     group by b.provider_key, b.month_key;
end;
$fn$;

create function ops_metrics.paid_tier_share(p_paid_provider_keys text[])
returns table (organisation_id uuid, paid_share_ratio numeric, run_count bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_paid_provider_keys is null or array_position(p_paid_provider_keys, null) is not null then
    raise exception 'which providers count as paid is owner-set: pass the list of provider keys'
      using errcode = '22023';
  end if;
  return query
    select b.organisation_id,
           (count(distinct b.run_id) filter (where b.provider_key = any (p_paid_provider_keys)))::numeric
             / count(distinct b.run_id),
           count(distinct b.run_id)
      from public.budget_reservations b
     where b.task = 'compose' and b.state = 'settled'
     group by b.organisation_id;
end;
$fn$;

-- ---------------------------------------------------------------- providers and switches (platform rows)
create function ops_metrics.provider_availability(p_window interval)
returns table (provider_key text, availability_ratio numeric, check_count bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_window is null or p_window <= interval '0' then
    raise exception 'the window is owner-set: pass a positive interval' using errcode = '22023';
  end if;
  return query
    select h.provider_key,
           (count(*) filter (where h.status = 'healthy'))::numeric / count(*),
           count(*)
      from public.provider_health h
     where h.checked_at >= now() - p_window
     group by h.provider_key;
end;
$fn$;

-- 0 while the newest check is healthy; otherwise the time since the last healthy check, and null when
-- no check was ever healthy.
create view ops_metrics.local_box_uptime as
  select h.provider_key,
         case when (array_agg(h.status order by h.checked_at desc))[1] = 'healthy' then 0
              else extract(epoch from now() - max(h.checked_at) filter (where h.status = 'healthy'))
         end as offline_seconds
    from public.provider_health h
   where h.provider_key = 'local_box'
   group by h.provider_key;

create view ops_metrics.switch_state_age as
  select s.scope_kind,
         s.scope_key,
         s.state,
         extract(epoch from now() - s.flipped_at) as state_age_seconds
    from toi_control.lifecycle_switches s;

-- ---------------------------------------------------------------- evals
-- chain_config is JSON a reviewer supplies, so compose_chain is returned only when it is an array whose
-- every entry is a key in the provider registry; anything else reads null.
create view ops_metrics.eval_score_by_tier as
  select r.organisation_id,
         case when chain.registered then r.chain_config -> 'compose' end as compose_chain,
         r.id as eval_run_id,
         avg(e.score) as mean_score,
         count(*) as case_count
    from public.eval_runs r
    join public.eval_results e on e.run_id = r.id and e.organisation_id = r.organisation_id
   cross join lateral (
      select jsonb_typeof(r.chain_config -> 'compose') = 'array'
             and not exists (
               select 1
                 from jsonb_array_elements(
                        case when jsonb_typeof(r.chain_config -> 'compose') = 'array'
                             then r.chain_config -> 'compose' else '[]'::jsonb end) as k(entry)
                where jsonb_typeof(k.entry) <> 'string'
                   or not exists (select 1 from public.model_providers p
                                   where p.provider_key = (k.entry #>> '{}'))
             ) as registered
   ) as chain
   where r.status = 'completed'
   group by r.organisation_id, r.id, chain.registered;

create view ops_metrics.expert_usefulness as
  select r.organisation_id,
         r.expert_key,
         avg(e.score) as mean_score,
         count(*) filter (where e.failure_class is not null) as failed_case_count,
         count(*) as case_count
    from public.eval_runs r
    join public.eval_results e on e.run_id = r.id and e.organisation_id = r.organisation_id
   where r.status = 'completed'
   group by r.organisation_id, r.expert_key;

-- ---------------------------------------------------------------- privileges, by name (FAQ-0010)
revoke all on
  ops_metrics.ingestion_queue_depth,
  ops_metrics.ingestion_queue_oldest_age,
  ops_metrics.ingestion_lease_expired_count,
  ops_metrics.ingestion_failed_not_replayed,
  ops_metrics.ingestion_failed_other,
  ops_metrics.extract_stage_age_local_box,
  ops_metrics.extract_stage_age_cloud_worker,
  ops_metrics.index_generation_publish_lag,
  ops_metrics.published_generation_pinned,
  ops_metrics.quarantined_sources_count,
  ops_metrics.review_backlog_age,
  ops_metrics.outbox_unprocessed_depth,
  ops_metrics.outbox_oldest_lag,
  ops_metrics.cost_per_answered_question,
  ops_metrics.local_box_uptime,
  ops_metrics.switch_state_age,
  ops_metrics.eval_score_by_tier,
  ops_metrics.expert_usefulness
  from public, anon, authenticated, service_role;

revoke all on function
  ops_metrics.ingestion_attempt_pressure(),
  ops_metrics.reconciler_findings(),
  ops_metrics.interactive_latency_p95(interval),
  ops_metrics.budget_reservation_failure(interval),
  ops_metrics.free_allowance_burn(text, bigint),
  ops_metrics.paid_tier_share(text[]),
  ops_metrics.provider_availability(interval)
  from public, anon, authenticated, service_role;

grant select on
  ops_metrics.ingestion_queue_depth,
  ops_metrics.ingestion_queue_oldest_age,
  ops_metrics.ingestion_lease_expired_count,
  ops_metrics.ingestion_failed_not_replayed,
  ops_metrics.ingestion_failed_other,
  ops_metrics.extract_stage_age_local_box,
  ops_metrics.extract_stage_age_cloud_worker,
  ops_metrics.index_generation_publish_lag,
  ops_metrics.published_generation_pinned,
  ops_metrics.quarantined_sources_count,
  ops_metrics.review_backlog_age,
  ops_metrics.outbox_unprocessed_depth,
  ops_metrics.outbox_oldest_lag,
  ops_metrics.cost_per_answered_question,
  ops_metrics.local_box_uptime,
  ops_metrics.switch_state_age,
  ops_metrics.eval_score_by_tier,
  ops_metrics.expert_usefulness
  to toi_ops_metrics;

grant execute on function
  ops_metrics.ingestion_attempt_pressure(),
  ops_metrics.reconciler_findings(),
  ops_metrics.interactive_latency_p95(interval),
  ops_metrics.budget_reservation_failure(interval),
  ops_metrics.free_allowance_burn(text, bigint),
  ops_metrics.paid_tier_share(text[]),
  ops_metrics.provider_availability(interval)
  to toi_ops_metrics;

commit;
