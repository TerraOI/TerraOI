-- #1036, T-314: gateway_config.providers_reported_down_v1. Slot 200.
-- Migration: supabase/migrations/20261228040000_reported_down_providers.sql. The writer: 105.
begin;
create extension if not exists pgtap with schema extensions;

select plan(9);

-- Providers of this suite only, one for each case.
insert into public.model_providers (provider_key, capability_tier, cost_rank, max_cleared_class, clearance_revision, enabled)
select 'probe_200_' || k, 'small', 900 + n, 'public', 1, true
  from unnest(array['down', 'recovered', 'relapsed', 'stale', 'passive', 'unknown', 'unreachable', 'never']) with ordinality t(k, n);

insert into public.provider_health (provider_key, checked_at, status, observed_by)
select 'probe_200_' || k, now() - make_interval(secs => age), status, observed_by
  from (values ('down', 40, 'down', 'scheduled'), ('down', 100, 'healthy', 'scheduled'),
               ('recovered', 40, 'healthy', 'scheduled'), ('recovered', 100, 'down', 'scheduled'),
               ('relapsed', 140, 'down', 'scheduled'), ('relapsed', 20, 'healthy', 'passive'),
               ('stale', 160, 'down', 'scheduled'),
               ('passive', 10, 'down', 'passive'),
               ('unknown', 10, 'unknown', 'scheduled'),
               ('unreachable', 10, 'unreachable', 'scheduled')) r(k, age, status, observed_by);

-- 100's idiom: SET ROLE only works for roles the session is a member of.
grant toi_gateway_config to postgres;

create function pg_temp.reported(p_key text) returns boolean
language plpgsql as $fn$
declare v_result boolean;
begin
  set local role toi_gateway_config;
  select exists (select 1 from gateway_config.providers_reported_down_v1() d where d.provider_key = 'probe_200_' || p_key)
    into v_result;
  reset role;
  return v_result;
end;
$fn$;

select ok(pg_temp.reported('down'), '1 a provider whose newest check says down is reported');
select ok(not pg_temp.reported('recovered'), '2 one that answered the check after that is not');
select ok(pg_temp.reported('relapsed'), '3 a call that worked in one isolate does not change what the check found');
select ok(not pg_temp.reported('stale'), '4 a check older than the window says nothing');
select ok(not pg_temp.reported('passive'), '5 failed calls alone do not report a provider to every isolate');
select ok(not pg_temp.reported('unknown') and not pg_temp.reported('never'), '6 a provider that cannot be checked, or never was, is not reported');
select ok(pg_temp.reported('unreachable'), '7 unreachable counts as down');
select is(
  (select string_agg(r || ':' || has_function_privilege(r, 'gateway_config.providers_reported_down_v1()', 'execute'), ' ' order by r)
     from unnest(array['anon', 'authenticated', 'service_role', 'toi_gateway_config']) r),
  'anon:false authenticated:false service_role:false toi_gateway_config:true', '8 only the gateway''s role may ask');
select ok(not has_table_privilege('toi_gateway_config', 'public.provider_health', 'select'), '9 …and it still cannot read the table');

select * from finish();
rollback;
