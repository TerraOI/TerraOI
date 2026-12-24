-- T-116 (#831 option 1, #134): the dedicated server-path role for the durable run audit.
--
-- `toi_run_audit` is a NOLOGIN group role, like `toi_budget_ledger` and `toi_gateway_config`. It gets
-- USAGE on the non-exposed `run_audit` schema and EXECUTE on the five store functions of
-- 20261223071000_run_audit_store.sql only. The four internals (refuse_change_v1, lock_run_v1,
-- skips_are_valid_v1, route_is_valid_v1) stay owner-only: the store functions are SECURITY DEFINER
-- and call them as their owner. No table or sequence grant. No login and no password are created
-- here; the owner creates a login IN ROLE toi_run_audit and the RUN_AUDIT_DB Hyperdrive binding
-- (T-004). Until that login and binding exist, production chat stays refused.
--
-- Timestamp: reserved for this PR; later than main's newest (20261223121000_ops_metrics_run_audit.sql).
-- pgTAP: `096_run_audit_store`.

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'toi_run_audit') then
    create role toi_run_audit nologin;
  end if;
end
$$;
alter role toi_run_audit nologin;

comment on role toi_run_audit is
  'NOLOGIN group role for the durable run audit (#831, #134). USAGE on run_audit and EXECUTE on its five store functions only; no table grants. The login IN ROLE it and the RUN_AUDIT_DB Hyperdrive binding are owner steps (T-004).';
comment on schema run_audit is
  'F22 run audit writers and readers (T-313, #297 D-9). Not Data-API exposed. Reached only as toi_run_audit over the RUN_AUDIT_DB Hyperdrive binding (#831, #134).';

revoke all on schema run_audit from public, anon, authenticated, service_role;
grant usage on schema run_audit to toi_run_audit;

revoke all on function run_audit.refuse_change_v1() from public, anon, authenticated, service_role, toi_run_audit;
revoke all on function run_audit.lock_run_v1(uuid, uuid) from public, anon, authenticated, service_role, toi_run_audit;
revoke all on function run_audit.skips_are_valid_v1(jsonb) from public, anon, authenticated, service_role, toi_run_audit;
revoke all on function run_audit.route_is_valid_v1(jsonb) from public, anon, authenticated, service_role, toi_run_audit;

revoke all on function run_audit.append_attempt_v1(uuid, uuid, text, text, integer, text, text, text, text, bigint, bigint, text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function run_audit.commit_run_v1(uuid, uuid, uuid, text, text[], integer[], bigint, text, text, text, text, text, jsonb, jsonb, text[])
  from public, anon, authenticated, service_role;
revoke all on function run_audit.record_outcome_v1(uuid, uuid, text)
  from public, anon, authenticated, service_role;
revoke all on function run_audit.list_attempts_v1(uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function run_audit.is_committed_v1(uuid, uuid)
  from public, anon, authenticated, service_role;

grant execute on function run_audit.append_attempt_v1(uuid, uuid, text, text, integer, text, text, text, text, bigint, bigint, text, timestamptz)
  to toi_run_audit;
grant execute on function run_audit.commit_run_v1(uuid, uuid, uuid, text, text[], integer[], bigint, text, text, text, text, text, jsonb, jsonb, text[])
  to toi_run_audit;
grant execute on function run_audit.record_outcome_v1(uuid, uuid, text)
  to toi_run_audit;
grant execute on function run_audit.list_attempts_v1(uuid, uuid)
  to toi_run_audit;
grant execute on function run_audit.is_committed_v1(uuid, uuid)
  to toi_run_audit;

-- No table grants, restated so a default privilege cannot open the audit tables to this role.
revoke all on table public.run_audit_attempts from toi_run_audit;
revoke all on table public.run_audit_commits from toi_run_audit;
revoke all on table public.run_audit_outcomes from toi_run_audit;

commit;
