-- T-405 (plan §17.1): three ops metrics over the durable run audit (T-313,
-- 20261223071000_run_audit_store.sql), added to the server-only read path of
-- 20261217224000_ops_metrics.sql. Same rulings (S6, 2026-12-06) and the same shape: SECURITY DEFINER
-- functions with a pinned search_path, EXECUTE for toi_ops_metrics only, and no privilege for the
-- reader on either audit table. The window is the owner's, so it is a required argument (22023).
--
--   fallback_rate        run_audit_attempts.outcome, per tenant. One row per outcome recorded in the
--                        window, `answered` included: the fallback rate is the sum of outcome_ratio
--                        over the other outcomes, so a tenant whose only row is `answered` at 1 reads
--                        a real 0, and a tenant with no attempt in the window has no row.
--   budget_refused_runs  run_audit_commits.refusal_marker = 'budget_exhausted'.
--   authz_anomaly_count  run_audit_commits.refusal_marker = 'permission_denied'.
--
-- Not here, because no column records the fact (a column is T-313's to add, never this packet's):
-- a breakdown of fallback_rate by task class, provider_latency_p95 (no task and no call duration on
-- an attempt) and verification_pass_rate (a commit holds the verifier's route, not its decision).
--
-- Until the chat path writes the run audit both tables are empty and each function returns no row.
-- scripts/ops-metrics.mjs reports the three metrics as not_available for that reason, not as 0.
--
-- Content rule (§17.1): tenant id, closed-vocabulary outcome or marker, counts and ratios only. The
-- provider key, model, attempt id and answer fingerprint of the audit rows are never returned.
-- Acceptance tests: supabase/tests/database/111_ops_metrics.test.sql (56-60).

begin;

-- created_at is the database's clock; recorded_at is the gateway's.
create function ops_metrics.fallback_rate(p_window interval)
returns table (organisation_id uuid, outcome text, outcome_ratio numeric, outcome_count bigint, attempt_count bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_window is null or p_window <= interval '0' then
    raise exception 'the window is owner-set: pass a positive interval' using errcode = '22023';
  end if;
  return query
    select a.organisation_id,
           a.outcome,
           count(*)::numeric / sum(count(*)) over (partition by a.organisation_id),
           count(*),
           (sum(count(*)) over (partition by a.organisation_id))::bigint
      from public.run_audit_attempts a
     where a.created_at >= now() - p_window
     group by a.organisation_id, a.outcome;
end;
$fn$;

create function ops_metrics.budget_refused_runs(p_window interval)
returns table (organisation_id uuid, refused_count bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_window is null or p_window <= interval '0' then
    raise exception 'the window is owner-set: pass a positive interval' using errcode = '22023';
  end if;
  return query
    select c.organisation_id,
           count(*) filter (where c.refusal_marker = 'budget_exhausted'
                              and c.committed_at >= now() - p_window)
      from public.run_audit_commits c
     group by c.organisation_id;
end;
$fn$;

-- anomaly_class is the refusal marker counted. One class today; gate_dropped and the other markers
-- are not authorization refusals.
create function ops_metrics.authz_anomaly_count(p_window interval)
returns table (organisation_id uuid, anomaly_class text, anomaly_count bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp
as $fn$
begin
  if p_window is null or p_window <= interval '0' then
    raise exception 'the window is owner-set: pass a positive interval' using errcode = '22023';
  end if;
  return query
    select c.organisation_id,
           'permission_denied'::text,
           count(*) filter (where c.refusal_marker = 'permission_denied'
                              and c.committed_at >= now() - p_window)
      from public.run_audit_commits c
     group by c.organisation_id;
end;
$fn$;

-- ---------------------------------------------------------------- privileges, by name (FAQ-0010)
revoke all on function
  ops_metrics.fallback_rate(interval),
  ops_metrics.budget_refused_runs(interval),
  ops_metrics.authz_anomaly_count(interval)
  from public, anon, authenticated, service_role;

grant execute on function
  ops_metrics.fallback_rate(interval),
  ops_metrics.budget_refused_runs(interval),
  ops_metrics.authz_anomaly_count(interval)
  to toi_ops_metrics;

commit;
