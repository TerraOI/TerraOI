-- T-405, #636: count the model calls a provider refused as malformed, so that one can raise an alert.
--
-- The gateway stops the chain on such a call (`invalid_request`) and the employee sees `unavailable`.
-- The audit used to record it as `provider_unavailable`, the same word as an outage, so no query could
-- find it. Both audit ledgers now take `invalid_request` as an outcome of its own. Every value they
-- took before is still accepted, and no stored row changes.
--
-- misconfigured_call_count follows the shape of 20261223121000_ops_metrics_run_audit.sql: SECURITY
-- DEFINER, a pinned search_path, a required owner-set window (22023), EXECUTE for toi_ops_metrics only.
-- A tenant with no attempt at all has no row; one with attempts and no malformed call reads a real 0.
--
-- Not counted: a call the gateway refused before it asked any provider. It leaves no attempt row.
-- Acceptance tests: supabase/tests/database/111_ops_metrics.test.sql (61-63), 122 (35).

begin;

alter table public.run_audit_attempts
  drop constraint run_audit_attempts_outcome_check,
  add constraint run_audit_attempts_outcome_check check (outcome in (
    'answered', 'connection', 'timeout', 'rate_limited', 'server_error', 'invalid_output',
    'context_overflow', 'provider_unavailable', 'invalid_request', 'skipped_quota', 'skipped_circuit',
    'skipped_clearance'));

alter table public.eval_audit_attempts
  drop constraint eval_audit_attempts_outcome_check,
  add constraint eval_audit_attempts_outcome_check check (outcome in (
    'answered', 'connection', 'timeout', 'rate_limited', 'server_error', 'invalid_output',
    'context_overflow', 'provider_unavailable', 'invalid_request', 'skipped_quota', 'skipped_circuit',
    'skipped_clearance'));

create function ops_metrics.misconfigured_call_count(p_window interval)
returns table (organisation_id uuid, misconfigured_count bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_window is null or p_window <= interval '0' then
    raise exception 'the window is owner-set: pass a positive interval' using errcode = '22023';
  end if;
  return query
    select a.organisation_id,
           count(*) filter (where a.outcome = 'invalid_request'
                              and a.created_at >= now() - p_window)
      from public.run_audit_attempts a
     group by a.organisation_id;
end;
$fn$;

revoke all on function ops_metrics.misconfigured_call_count(interval)
  from public, anon, authenticated, service_role;
grant execute on function ops_metrics.misconfigured_call_count(interval) to toi_ops_metrics;

commit;
