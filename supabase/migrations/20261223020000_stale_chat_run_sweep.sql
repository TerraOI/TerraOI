-- T-104 (#562 ruling, 2026-12-22): pg_cron closes chat runs left `running`.
--
-- A run whose answer was withheld, or whose Worker died, stays `running` for ever: nothing else ends
-- it. This migration adds an owner-only sweep, schedules it hourly, and keeps swept runs out of the
-- latency metric.
--
-- No answer is invented: answer_json and answer_status stay null and no messages row is written, so
-- `unavailable` with a null answer_status marks a swept run (chat_complete_run_v1 always sets both).
-- A completion that arrives later is refused by chat_complete_run_v1 (42501), as any second one is.
--
-- The function has a schema of its own, as intake.prune_pilot_inquiries() does, because `public` is
-- exposed through the Data API and nothing but pg_cron calls this.
-- Acceptance tests: 035 tests 80-88 and 111 tests 53-55.

begin;

create schema if not exists chat_maintenance;
revoke all on schema chat_maintenance from public, anon, authenticated, service_role;
comment on schema chat_maintenance is
  'Owner-only chat upkeep run by pg_cron (T-104, #562). Not exposed through the Data API; no request role holds any privilege here.';

-- One hour is far above today's 30 s stage deadline. A release with much longer stages must revisit it.
create function chat_maintenance.close_stale_chat_runs() returns integer
language sql
security definer
set search_path = pg_catalog, pg_temp
as $$
  with closed as (
    update public.agent_runs
       set status = 'unavailable',
           completed_at = now()
     where status = 'running'
       and started_at < now() - interval '1 hour'
    returning 1
  )
  select count(*)::integer from closed;
$$;

comment on function chat_maintenance.close_stale_chat_runs() is
  'Closes agent_runs rows still running after 1 hour as unavailable, with no answer and no message, across tenants; returns how many. Owner only; pg_cron runs it hourly (#562).';

revoke execute on function chat_maintenance.close_stale_chat_runs()
  from public, anon, authenticated, service_role;

create extension if not exists pg_cron;
select cron.schedule('close-stale-chat-runs', '41 * * * *', 'select chat_maintenance.close_stale_chat_runs()');

-- From 20261217224000_ops_metrics.sql, unchanged except for the swept-run condition: a swept run would
-- read as an answer that took over an hour. `create or replace` keeps the owner and the grants.
create or replace function ops_metrics.interactive_latency_p95(p_window interval)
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
       and not (r.status = 'unavailable' and r.answer_status is null)
       and r.started_at >= now() - p_window
     group by r.organisation_id, r.expert_key;
end;
$fn$;

commit;
