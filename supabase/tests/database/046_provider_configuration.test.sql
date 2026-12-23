-- T-116 provider and clearance configuration: the four §6.1 tables, the narrow-only guard, the
-- one-revision matrix guard (deferred + ceiling/enabled bump), and the privilege closure (#60).
-- Plan §6.1, §12.4, §17.1; F37/F38/F40. Slot 046 (COORDINATION §6b: T-116 claims its slot in the
-- daily sync; 045 is T-211, 050 is T-213).
--
-- RLS negatives use the seed users via `set local role authenticated` and
-- `set local request.jwt.claim.sub` (010:147-148). After #143 round-4 B8 there is no SELECT grant
-- and no policy on `tenant_provider_policy`, so an active member, another tenant, and a suspended
-- member are all refused with 42501 — matching the three platform tables.
begin;
create extension if not exists pgtap with schema extensions;

select plan(126);

-- Helpers report an error as its SQLSTATE instead of aborting the test transaction (010/040 idiom).
create function pg_temp.try_insert_provider(
  p_key text, p_tier text, p_rank int, p_class text, p_revision bigint,
  p_verifier_model text default null, p_verifier_version text default null
) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  begin
    insert into public.model_providers
      (provider_key, capability_tier, cost_rank, max_cleared_class, clearance_revision,
       verifier_model, verifier_eval_set_version)
      values (p_key, p_tier, p_rank, p_class, p_revision, p_verifier_model, p_verifier_version);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- Disabling is a matrix change: bump every row's revision in the same statement so the deferred
-- one-revision check stays satisfied (#143 B7).
create function pg_temp.try_disable_provider(p_key text) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  update public.model_providers
     set enabled = case when provider_key = p_key then false else enabled end,
         clearance_revision = clearance_revision + 1;
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.try_bump_all_revisions() returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  update public.model_providers set clearance_revision = clearance_revision + 1;
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.try_ceiling_without_bump(p_key text, p_class text) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  update public.model_providers
     set max_cleared_class = p_class
   where provider_key = p_key;
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.try_bump_one_revision(p_key text, p_revision bigint) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  update public.model_providers
     set clearance_revision = p_revision
   where provider_key = p_key;
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

-- B7: defer the one-revision check, leave a mixed table, then force the check (supervisor: under
-- `set constraints … immediate`). The raise must land inside this subtransaction.
create function pg_temp.try_mixed_revision_then_immediate(p_key text, p_revision bigint) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  execute 'set constraints model_providers_one_revision deferred';
  update public.model_providers
     set clearance_revision = p_revision
   where provider_key = p_key;
  execute 'set constraints model_providers_one_revision immediate';
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.try_route(p_task text, p_provider text, p_position int) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  begin
    insert into public.provider_routes (task_class, provider_key, route_position)
      values (p_task, p_provider, p_position);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_tenant_policy(p_org uuid, p_class text, p_provider text) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  begin
    insert into public.tenant_provider_policy (organisation_id, data_class, provider_key)
      values (p_org, p_class, p_provider);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_health(p_provider text, p_status text, p_latency int) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  begin
    insert into public.provider_health (provider_key, status, latency_ms, checked_at)
      values (p_provider, p_status, p_latency, now());
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_read_tenant_policy() returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  begin
    perform 1 from public.tenant_provider_policy limit 1;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- ── 1. shape ────────────────────────────────────────────────────────────────────────────────
select has_table('public', 'model_providers', 'T-116: model_providers exists (§6.1)');
select has_table('public', 'provider_routes', 'T-116: provider_routes exists (§6.1)');
select has_table('public', 'tenant_provider_policy', 'T-116: tenant_provider_policy exists (§6.1)');
select has_table('public', 'provider_health', 'T-116: provider_health exists (§6.1)');

select has_column('public', 'model_providers', 'max_cleared_class',
  'the provider ceiling from which the §12.4 clearance matrix is derived');
select has_column('public', 'model_providers', 'clearance_revision',
  'F40 records the matrix revision used by every route decision');
select has_column('public', 'provider_routes', 'route_position',
  'the chain order F38 walks, per task class');
select has_column('public', 'tenant_provider_policy', 'organisation_id',
  'the tenant scope column RLS and the read path key on');
select has_column('public', 'provider_health', 'quota_window_reset_at',
  'the quota-window signal T-313 and F37 read');
select has_column('public', 'provider_health', 'observed_by',
  'scheduled probe vs passive error-rate signal (plan §17.1)');

-- ── 2. the configuration is recorded by the owner, never by a request role (#60) ────────────
select is(has_table_privilege('anon', 'public.model_providers', 'select'), false,
  'anon may not read the platform provider registry');
select is(has_table_privilege('anon', 'public.provider_routes', 'select'), false,
  'anon may not read the platform chain of record');
select is(has_table_privilege('anon', 'public.provider_health', 'select'), false,
  'anon may not read provider health (run-audit content, §9.3)');
select is(has_table_privilege('anon', 'public.tenant_provider_policy', 'select'), false,
  'anon may not read a tenant provider policy');

select is(has_table_privilege('authenticated', 'public.model_providers', 'insert'), false,
  'a request role may not write the provider registry');
select is(has_table_privilege('authenticated', 'public.model_providers', 'update'), false,
  'a request role may not update the provider registry');
select is(has_table_privilege('authenticated', 'public.model_providers', 'delete'), false,
  'a request role may not delete a provider');
select is(has_table_privilege('authenticated', 'public.provider_routes', 'insert'), false,
  'a request role may not write the chain of record');
select is(has_table_privilege('authenticated', 'public.provider_routes', 'update'), false,
  'a request role may not reorder the chain of record');
select is(has_table_privilege('authenticated', 'public.provider_routes', 'delete'), false,
  'a request role may not delete a chain position');
select is(has_table_privilege('authenticated', 'public.provider_health', 'insert'), false,
  'health rows come from the T-314 server path, not from a request role');
select is(has_table_privilege('authenticated', 'public.provider_health', 'update'), false,
  'a request role may not rewrite provider health');
select is(has_table_privilege('authenticated', 'public.provider_health', 'delete'), false,
  'a request role may not erase provider health');
select is(has_table_privilege('authenticated', 'public.tenant_provider_policy', 'insert'), false,
  'the tenant admin write path is a scoped RPC (T-202), not a raw grant');
select is(has_table_privilege('authenticated', 'public.tenant_provider_policy', 'update'), false,
  'no raw update on the tenant policy table');
select is(has_table_privilege('authenticated', 'public.tenant_provider_policy', 'delete'), false,
  'no raw delete on the tenant policy table');

-- B8: no SELECT grant; gateway uses CONFIG_DB and admin read is T-202.
select is(has_table_privilege('authenticated', 'public.tenant_provider_policy', 'select'), false,
  'authenticated may not read tenant_provider_policy directly (§9.3; #143 B8)');
select is(has_function_privilege('authenticated', 'public.model_providers_one_revision()', 'execute'), false,
  'the matrix-revision guard is a trigger function, not a callable');
select is(has_function_privilege('authenticated', 'public.model_providers_revision_on_matrix_change()', 'execute'), false,
  'the ceiling/enabled bump guard is a trigger function, not a callable');
select is(has_function_privilege('authenticated', 'public.tenant_provider_policy_narrows_platform()', 'execute'), false,
  'the narrow-only guard is a trigger function, not a callable');
-- Catalog form of the same rule for every trigger function this migration adds: no request-role
-- EXECUTE survives (round-1 finding 1 / B5 shape, applied to the three guards that remain after N6).
select is_empty($$
  select coalesce(r.rolname, 'PUBLIC') || ' holds EXECUTE on ' || p.proname as grantee
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    left join pg_roles r on r.oid = a.grantee
   where n.nspname = 'public'
     and p.proname in (
       'model_providers_one_revision',
       'model_providers_revision_on_matrix_change',
       'tenant_provider_policy_narrows_platform'
     )
     and a.privilege_type = 'EXECUTE'
     and (a.grantee = 0
          or a.grantee = (select oid from pg_roles where rolname = 'anon')
          or a.grantee = (select oid from pg_roles where rolname = 'authenticated')
          or a.grantee = (select oid from pg_roles where rolname = 'service_role'))
$$, 'no role a request can arrive as holds EXECUTE on any T-116 trigger function');

-- ── 3. RLS is on, and tenant_provider_policy has zero policies (B8) ──────────────────────────
select is_empty($$
  select 1 from pg_class where relname = 'tenant_provider_policy' and not relrowsecurity
$$, 'RLS is enabled on tenant_provider_policy (AGENTS.md §4.2)');
select is_empty($$
  select 1 from pg_class where relname = 'model_providers' and not relrowsecurity
$$, 'RLS is enabled on model_providers too, so a future broad grant still exposes no row');
select is_empty($$
  select 1 from pg_class where relname = 'provider_health' and not relrowsecurity
$$, 'RLS is enabled on provider_health too, as run-audit content (§9.3)');
select is((
  select count(*) from pg_policies
   where schemaname = 'public' and tablename = 'tenant_provider_policy'
), 0::bigint, 'tenant_provider_policy has no RLS policies: closed like the three platform tables (#143 B8)');

-- ── 4. seeding the reviewed platform configuration (as the migration owner) ────────────────
-- Why the five seed rows below are assertions and not bare selects: a bare
-- `select try_insert_provider(...)` prints the text `ok` on its own line, and pg_prove reads that
-- as a TAP result. That is what desynced the count on CI run 42726035516 (71 results against
-- plan(66), "Found (37) but expected (42)"), and it hid five unasserted writes.
-- Values mirror the reviewed defaults in src/contracts/provider-route.ts: the chain order is the
-- cost order, and the ceiling per provider is what PLATFORM_DEFAULT_CLEARANCE implies. The session
-- already runs as the role that applied the migrations (040's idiom: switch only when a case needs
-- a request role, and "reset role" afterwards).
select is(pg_temp.try_insert_provider('local_box', 'medium', 1, 'restricted', 1), 'ok', 'local_box records at its reviewed ceiling');
select is(pg_temp.try_insert_provider('workers_ai', 'large', 2, 'internal', 1), 'ok', 'workers_ai records at its reviewed ceiling');
select is(pg_temp.try_insert_provider('claude', 'large', 3, 'client_confidential', 1), 'ok', 'claude records at its reviewed ceiling');
select is(pg_temp.try_insert_provider('deepseek', 'large', 4, 'public', 1), 'ok', 'deepseek records at its reviewed ceiling');
select is(pg_temp.try_insert_provider('openrouter', 'medium', 5, 'public', 1), 'ok', 'openrouter records at its reviewed ceiling');
select is((select count(*) from public.model_providers), 5::bigint, 'the reviewed platform registry holds exactly the five providers of the §12.4 cost order');

-- ── 5. the guards that make the configuration replayable (F40; #143 B7) ─────────────────────
select is(pg_temp.try_insert_provider('second_local_box', 'medium', 6, 'restricted', 2), '23514', 'two rows with different clearance_revision are refused: a half-swapped matrix cannot be replayed');
select is(pg_temp.try_bump_all_revisions(), 'ok',
  'B7: a one-statement bump of every provider row succeeds under the deferrable one-revision constraint');
select is(pg_temp.try_ceiling_without_bump('openrouter', 'restricted'), '23514',
  'B7: changing max_cleared_class without increasing clearance_revision is refused');
select is(pg_temp.try_mixed_revision_then_immediate('local_box', 99), '23514',
  'B7: a mixed clearance_revision under set constraints … immediate is refused');
-- Restore the session default after the mixed-revision subtransaction (INITIALLY IMMEDIATE).
set constraints model_providers_one_revision immediate;

select is(pg_temp.try_insert_provider('claude', 'large', 7, 'restricted', 1), '23505', 'duplicate provider_key is refused by the primary key');
select is(pg_temp.try_insert_provider('box2', 'large', 3, 'public', 1), '23505', 'cost_rank is unique: two providers cannot claim the same place in the cost order');
select is(pg_temp.try_insert_provider('bad key', 'large', 8, 'public', 1), '23514', 'provider_key must match the contract key shape (keys.ts ProviderKey)');
select is(pg_temp.try_insert_provider('box3', 'enormous', 9, 'public', 1), '23514', 'capability_tier is the contract enum');
select is(pg_temp.try_insert_provider('box4', 'large', 10, 'secret_class', 1), '23514', 'max_cleared_class must be a real data class (data_class_is_valid)');
-- After the successful all-row bump above, every row is at revision 2; inserts must match.
select is(pg_temp.try_insert_provider('box5', 'large', 11, 'public', 2, 'verifier-only-model', null), '23514', 'a verifier model without the eval set that proved it adequate is a pair violation (#9, config.ts:28-39)');

select is(pg_temp.try_route('compose', 'local_box', 1), 'ok', 'compose chain position 1 records');
select is(pg_temp.try_route('compose', 'workers_ai', 2), 'ok', 'compose chain position 2 records');
select is(pg_temp.try_route('compose', 'claude', 2), '23505', 'two providers may not hold the same position in one task chain');
select is(pg_temp.try_route('compose', 'local_box', 3), '23505', 'one provider may not appear twice in one task chain');
select is(pg_temp.try_route('translate', 'claude', 5), '23514', 'task_class is the contract enum (route/condense/compose/verify)');
select is(pg_temp.try_route('compose', 'no_such_provider', 6), '23503', 'a chain may not name a provider the registry does not have (F31 eligibility starts in the data)');

-- ── 6. a tenant may narrow, never widen (§12.4, provider-route.ts narrowClearance) ─────────
select ok(exists(select 1 from public.organisations),
  'a synthetic tenant exists from supabase/seed.sql for the policy fixtures (finding 4: isnt() passed on NULL)');
select is(pg_temp.try_tenant_policy(
  '11111111-1111-4111-8111-111111111111'::uuid, 'client_confidential', 'claude'), 'ok', 'a narrowing the platform already cleared is accepted');
select is(pg_temp.try_tenant_policy(
  '11111111-1111-4111-8111-111111111111'::uuid, 'internal', 'workers_ai'), 'ok', 'a narrowing at internal is accepted (workers_ai''s ceiling is internal)');
select is(pg_temp.try_tenant_policy(
  '22222222-2222-4222-8222-222222222222'::uuid, 'public', 'deepseek'), 'ok',
  'company2 also records a narrowing so B9 has a cross-tenant row to fail against');
select is(pg_temp.try_tenant_policy(
  '11111111-1111-4111-8111-111111111111'::uuid, 'client_confidential', 'workers_ai'), '23514', 'workers_ai may not be allowed for client_confidential: the tenant cannot widen the platform matrix');
select is(pg_temp.try_tenant_policy(
  '11111111-1111-4111-8111-111111111111'::uuid, 'restricted', 'openrouter'), '23514', 'no tenant may open restricted content to a hosted provider (TOI-ADR-12)');
select is(pg_temp.try_tenant_policy(
  '11111111-1111-4111-8111-111111111111'::uuid, 'public', 'no_such_provider'), '23514',
  'a policy naming a provider outside the registry is refused by the narrow-only BEFORE-row guard, '
  || 'which runs before the foreign key (B1: CI run 42726035516 returned 23514, not 23503)');
select is(pg_temp.try_tenant_policy(
  '11111111-1111-4111-8111-111111111111'::uuid, 'secret_class', 'claude'), '23514', 'the policy class must be a real data class');
select is(pg_temp.try_disable_provider('claude'), 'ok', 'a provider can be taken offline by the owner (revision bumps with it)');
select is(pg_temp.try_tenant_policy(
  '11111111-1111-4111-8111-111111111111'::uuid, 'public', 'claude'), '23514', 'a policy row naming a disabled provider is refused: enabling is configuration, not a side effect of a tenant write');

-- ── 7. health rows and request-role closure ────────────────────────────────────────────────
select is(pg_temp.try_health('workers_ai', 'healthy', 240), 'ok', 'a scheduled probe row records');
select is(pg_temp.try_health('workers_ai', 'on_fire', 240), '23514', 'status is the F37 vocabulary, not free text');
select is(pg_temp.try_health('workers_ai', 'degraded', -5), '23514', 'latency cannot be negative');
select is(pg_temp.try_health('workers_ai', 'down', 99999999), '23514', 'latency is bounded, so a broken probe cannot poison the route window');

-- ── 8. cross-tenant / deactivated-member negatives (#143 B9; 010 JWT pattern) ───────────────
-- Rows for both orgs exist above. Capture under each seed user, assert as the migration owner.
-- Temp result tables must be created by authenticated (010/040/041 idiom): a table made as the
-- migration owner answers `permission denied for table` when authenticated tries to INSERT.
set local role authenticated;
create temp table t_policy_read (case_name text, result text);
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_policy_read values ('a1_member', pg_temp.try_read_tenant_policy());
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_policy_read values ('b1_other_tenant', pg_temp.try_read_tenant_policy());
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_policy_read values ('a3_suspended', pg_temp.try_read_tenant_policy());
reset role;

select is((select result from t_policy_read where case_name = 'a1_member'), '42501',
  'B9: company1 owner cannot SELECT tenant_provider_policy (no grant, no policy; #143 B8)');
select is((select result from t_policy_read where case_name = 'b1_other_tenant'), '42501',
  'B9: company2 member cannot read any tenant_provider_policy row, including company1''s');
select is((select result from t_policy_read where case_name = 'a3_suspended'), '42501',
  'B9: a suspended company1 member reads nothing from tenant_provider_policy');

set local role authenticated;
select is(pg_temp.try_health('workers_ai', 'healthy', 100), '42501', 'authenticated cannot write provider_health even through a helper: the revoke is real');
reset role;

-- ── 9. PR-4a: the server-path reads (T-117 D-1, D-8; 20261223031000_gateway_config_reads.sql) ─
-- Every probe runs its setup in a subtransaction that is always rolled back (075's idiom), so probes
-- cannot leak into each other; the last assertion of this section checks that.
-- SET ROLE only works for roles the session is a member of (105's idiom).
grant toi_gateway_config to postgres;

-- Runs p_setup as postgres, then p_query as toi_gateway_config, and rolls both back by raising. An
-- error comes back as `ERR:<sqlstate>:<message>`, so a test names the check that must have fired.
create function pg_temp.as_gateway(p_setup text, p_query text)
returns text language plpgsql security invoker as $fn$
declare
  v text;
begin
  begin
    if p_setup is not null then
      execute p_setup;
    end if;
    execute 'set local role toi_gateway_config';
    execute p_query into v;
    raise exception using errcode = 'P0001', message = 'RESULT:' || coalesce(v, '<null>');
  exception when others then
    if sqlstate = 'P0001' and sqlerrm like 'RESULT:%' then
      return substr(sqlerrm, 8);
    end if;
    return 'ERR:' || sqlstate || ':' || sqlerrm;
  end;
end;
$fn$;

-- Runs p_query as a request role after granting it schema USAGE (rolled back), so a 42501 proves the
-- function's own EXECUTE revoke and not only the closed schema.
create function pg_temp.call_as(p_role text, p_query text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    execute format('grant usage on schema gateway_config to %I', p_role);
    execute format('set local role %I', p_role);
    execute p_query;
    raise exception using errcode = 'P0001', message = 'CALLED';
  exception when others then
    if sqlstate = 'P0001' and sqlerrm = 'CALLED' then
      return 'ok';
    end if;
    return sqlstate::text;
  end;
end;
$fn$;

-- 9a. shape and privileges
select has_function('gateway_config', 'load_gateway_configuration_v1', array[]::text[],
  'PR-4a: gateway_config.load_gateway_configuration_v1() exists');
select has_function('gateway_config', 'load_tenant_provider_policy_v1', array['uuid'],
  'PR-4a: gateway_config.load_tenant_provider_policy_v1(uuid) exists');
select is(
  (select string_agg(p.proname || ':' || p.prosecdef::text || ':' || p.provolatile::text || ':'
                     || replace(array_to_string(p.proconfig, ','), ' ', ''), ' ' order by p.proname::text)
     from pg_proc p
    where p.oid in ('gateway_config.load_gateway_configuration_v1()'::regprocedure,
                    'gateway_config.load_tenant_provider_policy_v1(uuid)'::regprocedure)),
  'load_gateway_configuration_v1:true:s:search_path=pg_catalog,pg_temp '
  || 'load_tenant_provider_policy_v1:true:s:search_path=pg_catalog,pg_temp',
  'both reads are SECURITY DEFINER and STABLE with search_path pinned to pg_catalog, pg_temp');
select is(
  pg_get_function_result('gateway_config.load_gateway_configuration_v1()'::regprocedure),
  'TABLE(providers jsonb, endpoints jsonb, clearance jsonb, "matrixRevision" integer, circuit jsonb)',
  'the configuration read declares exactly the GatewayConfiguration keys, with these types');
select is(
  pg_get_function_result('gateway_config.load_tenant_provider_policy_v1(uuid)'::regprocedure),
  'TABLE(organisation_id uuid, policy_recorded boolean, policy jsonb)',
  'the policy read declares the stored organisation, the recorded flag and the policy');
-- Exact grantee list, so PUBLIC, anon, authenticated, service_role and any later role all fail it.
select is(
  (select string_agg(p.proname || '=' || coalesce(r.rolname::text, 'PUBLIC'), ' '
                     order by p.proname::text, r.rolname::text)
     from pg_proc p
     cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     left join pg_roles r on r.oid = a.grantee
    where p.oid in ('gateway_config.load_gateway_configuration_v1()'::regprocedure,
                    'gateway_config.load_tenant_provider_policy_v1(uuid)'::regprocedure)
      and a.privilege_type = 'EXECUTE'
      and a.grantee <> p.proowner),
  'load_gateway_configuration_v1=toi_gateway_config load_tenant_provider_policy_v1=toi_gateway_config',
  'besides the owner, only toi_gateway_config holds EXECUTE: not PUBLIC, anon, authenticated or service_role (FAQ-0010)');
select is(
  (select string_agg(r.role || '=' || has_function_privilege(r.role, f.sig, 'execute')::text, ' '
                     order by r.ord, f.ord)
     from unnest(array['anon', 'authenticated', 'service_role', 'toi_gateway_config']) with ordinality as r(role, ord)
     cross join unnest(array['gateway_config.load_gateway_configuration_v1()',
                             'gateway_config.load_tenant_provider_policy_v1(uuid)']) with ordinality as f(sig, ord)),
  'anon=false anon=false authenticated=false authenticated=false service_role=false service_role=false '
  || 'toi_gateway_config=true toi_gateway_config=true',
  'the effective EXECUTE privilege, inherited grants included, says the same');

select is(pg_temp.call_as('anon', 'select * from gateway_config.load_gateway_configuration_v1()'), '42501',
  'anon calling the configuration read gets 42501 even with schema USAGE');
select is(pg_temp.call_as('authenticated', 'select * from gateway_config.load_gateway_configuration_v1()'), '42501',
  'authenticated calling the configuration read gets 42501 even with schema USAGE');
select is(pg_temp.call_as('service_role', 'select * from gateway_config.load_gateway_configuration_v1()'), '42501',
  'service_role calling the configuration read gets 42501 even with schema USAGE');
select is(pg_temp.call_as('anon',
  $q$ select * from gateway_config.load_tenant_provider_policy_v1('11111111-1111-4111-8111-111111111111') $q$), '42501',
  'anon calling the policy read gets 42501 even with schema USAGE');
select is(pg_temp.call_as('authenticated',
  $q$ select * from gateway_config.load_tenant_provider_policy_v1('11111111-1111-4111-8111-111111111111') $q$), '42501',
  'authenticated calling the policy read gets 42501 even with schema USAGE');
select is(pg_temp.call_as('service_role',
  $q$ select * from gateway_config.load_tenant_provider_policy_v1('11111111-1111-4111-8111-111111111111') $q$), '42501',
  'service_role calling the policy read gets 42501 even with schema USAGE');

select is(
  (select bool_or(has_any_column_privilege('toi_gateway_config', t.rel, 'select, insert, update')
                  or has_table_privilege('toi_gateway_config', t.rel, 'delete, truncate'))
     from unnest(array['public.model_providers', 'public.provider_routes', 'public.tenant_provider_policy',
                       'public.provider_health', 'public.organisations']) as t(rel)),
  false,
  'toi_gateway_config has no table or column privilege on any table these reads touch');
select is(pg_temp.as_gateway(null, 'select count(*)::text from public.tenant_provider_policy'),
  'ERR:42501:permission denied for table tenant_provider_policy',
  'toi_gateway_config selecting the policy table directly is refused');

-- 9b. a complete configuration. Section 5 left all five providers with no model and two compose
-- routes; section 6 left claude disabled.
select is(pg_temp.as_gateway(null, 'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: malformed provider row: local_box, workers_ai, deepseek, openrouter',
  'failure: a registry whose models were never recorded raises, naming every enabled provider');

update public.model_providers
   set model = provider_key || '-model-1',
       enabled = true,
       supports_structured_output = provider_key in ('claude', 'workers_ai'),
       context_window_units = case when provider_key = 'claude' then 200000 end,
       verifier_model = case when provider_key = 'claude' then 'claude-verifier-1' end,
       verifier_eval_set_version = case when provider_key = 'claude' then 'eval-2026.12' end,
       clearance_revision = 9;
insert into public.provider_routes (task_class, provider_key, route_position) values
  ('compose', 'claude', 3), ('compose', 'deepseek', 4), ('compose', 'openrouter', 5),
  ('route', 'local_box', 1), ('route', 'workers_ai', 2), ('route', 'deepseek', 3), ('route', 'openrouter', 4),
  ('condense', 'local_box', 1), ('condense', 'workers_ai', 2), ('condense', 'deepseek', 3), ('condense', 'openrouter', 4),
  ('verify', 'local_box', 1), ('verify', 'claude', 2), ('verify', 'workers_ai', 3), ('verify', 'deepseek', 4),
  ('verify', 'openrouter', 5);

-- The $providers$, $endpoints$, $clearance$, $policy$ and $deny_all$ blocks below are also the fixture
-- of src/platform/gateway/config.test.ts, which passes them to parseGatewayConfiguration.
select is(pg_temp.as_gateway(null, 'select providers::text from gateway_config.load_gateway_configuration_v1()'),
  ($providers$[
    {"providerKey": "local_box", "capabilityTier": "medium", "costRank": 1, "maxClearedClass": "restricted",
     "taskClasses": ["route", "condense", "compose", "verify"], "supportsStructuredOutput": false},
    {"providerKey": "workers_ai", "capabilityTier": "large", "costRank": 2, "maxClearedClass": "internal",
     "taskClasses": ["route", "condense", "compose", "verify"], "supportsStructuredOutput": true},
    {"providerKey": "claude", "capabilityTier": "large", "costRank": 3, "maxClearedClass": "client_confidential",
     "taskClasses": ["compose", "verify"], "supportsStructuredOutput": true},
    {"providerKey": "deepseek", "capabilityTier": "large", "costRank": 4, "maxClearedClass": "public",
     "taskClasses": ["route", "condense", "compose", "verify"], "supportsStructuredOutput": false},
    {"providerKey": "openrouter", "capabilityTier": "medium", "costRank": 5, "maxClearedClass": "public",
     "taskClasses": ["route", "condense", "compose", "verify"], "supportsStructuredOutput": false}
  ]$providers$)::jsonb::text,
  'positive: providers come back in cost order with the tasks provider_routes gives them');
select is(pg_temp.as_gateway(null, 'select endpoints::text from gateway_config.load_gateway_configuration_v1()'),
  ($endpoints$[
    {"providerKey": "local_box", "model": "local_box-model-1"},
    {"providerKey": "workers_ai", "model": "workers_ai-model-1"},
    {"providerKey": "claude", "model": "claude-model-1", "contextWindowUnits": 200000,
     "verifierModel": {"model": "claude-verifier-1", "evalSetVersion": "eval-2026.12"}},
    {"providerKey": "deepseek", "model": "deepseek-model-1"},
    {"providerKey": "openrouter", "model": "openrouter-model-1"}
  ]$endpoints$)::jsonb::text,
  'positive: endpoints carry the recorded models, and an unset optional field is absent, not null');
select is(pg_temp.as_gateway(null, 'select clearance::text from gateway_config.load_gateway_configuration_v1()'),
  ($clearance${
    "public": ["local_box", "workers_ai", "claude", "deepseek", "openrouter"],
    "internal": ["local_box", "workers_ai", "claude"],
    "client_confidential": ["local_box", "claude"],
    "restricted": ["local_box"]
  }$clearance$)::jsonb::text,
  'positive: the matrix derived from max_cleared_class is the reviewed §12.4 default');
select is(pg_temp.as_gateway(null,
    $q$ select count(*) over () || '|' || "matrixRevision" || '|' || circuit::text || '|'
               || concat_ws(',', pg_typeof(providers), pg_typeof(endpoints), pg_typeof(clearance),
                            pg_typeof("matrixRevision"), pg_typeof(circuit))
          from gateway_config.load_gateway_configuration_v1() $q$),
  '1|9|{}|jsonb,jsonb,jsonb,integer,jsonb',
  'positive: toi_gateway_config gets one row of the declared types, with the recorded matrix revision');
select is(pg_temp.as_gateway(
    $s$ update public.model_providers
           set enabled = provider_key <> 'openrouter',
               model = case when provider_key <> 'openrouter' then model end,
               clearance_revision = 10 $s$,
    $q$ select jsonb_array_length(providers) || '|' || jsonb_array_length(endpoints) || '|'
               || (clearance -> 'public')::text || '|' || (providers::text || endpoints::text like '%openrouter%')::text
          from gateway_config.load_gateway_configuration_v1() $q$),
  '4|4|["local_box", "workers_ai", "claude", "deepseek"]|false',
  'a disabled provider, configured or not, is in none of the three lists');

-- 9c. missing or malformed configuration raises; there is never a partial row
select is(pg_temp.as_gateway(
    $s$ update public.model_providers set model = null where provider_key = 'claude' $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: malformed provider row: claude',
  'failure: one enabled provider without a model fails the whole read');
select is(pg_temp.as_gateway(
    $s$ alter table public.model_providers drop constraint model_providers_verifier_pair;
        update public.model_providers set verifier_eval_set_version = null where provider_key = 'claude' $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: malformed provider row: claude',
  'failure: a verifier model without its eval set raises even if the table CHECK is gone');
select is(pg_temp.as_gateway(
    $s$ alter table public.model_providers drop constraint model_providers_class_valid;
        update public.model_providers
           set max_cleared_class = case when provider_key = 'deepseek' then 'secret_class' else max_cleared_class end,
               clearance_revision = 10 $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: malformed provider row: deepseek',
  'failure: an unknown data class raises instead of dropping the provider from the matrix');
select is(pg_temp.as_gateway(
    $s$ delete from public.provider_routes where provider_key = 'deepseek' $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: enabled provider without a route: deepseek',
  'failure: an enabled provider with no route row raises');
select is(pg_temp.as_gateway(
    $s$ delete from public.provider_routes where task_class = 'verify' $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: task without a recorded chain: verify',
  'failure: a task with no chain row raises');
select is(pg_temp.as_gateway(
    $s$ delete from public.provider_routes where task_class = 'verify' and provider_key <> 'claude';
        update public.model_providers set enabled = provider_key <> 'claude', clearance_revision = 10 $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: task without a recorded chain: verify',
  'failure: a task whose only chain rows belong to disabled providers raises (#706 N1)');
select is(pg_temp.as_gateway(
    $s$ set constraints public.model_providers_one_revision deferred;
        update public.model_providers set clearance_revision = 10 where provider_key = 'claude' $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: more than one clearance_revision is recorded',
  'failure: a half-swapped matrix raises inside the transaction that is swapping it');
select is(pg_temp.as_gateway(
    $s$ update public.model_providers set enabled = false, clearance_revision = 10 $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: no enabled provider is recorded',
  'failure: a registry with every provider disabled raises');
select is(pg_temp.as_gateway(
    $s$ delete from public.tenant_provider_policy;
        delete from public.provider_routes;
        delete from public.model_providers $s$,
    'select * from gateway_config.load_gateway_configuration_v1()'),
  'ERR:55000:gateway configuration: no enabled provider is recorded',
  'failure: an empty registry raises; it is never an empty configuration');

-- 9d. tenant policy. Section 6 recorded company1: client_confidential claude, internal workers_ai;
-- company2: public deepseek.
select is(pg_temp.as_gateway(null,
    $q$ select count(*) over () || '|' || organisation_id || '|' || policy_recorded || '|' || policy::text
          from gateway_config.load_tenant_provider_policy_v1('11111111-1111-4111-8111-111111111111') $q$),
  '1|11111111-1111-4111-8111-111111111111|true|'
  || ($policy${"internal": ["workers_ai"], "client_confidential": ["claude"]}$policy$)::jsonb::text,
  'positive: company1 gets one row with its stored id and exactly the classes it recorded');
select is(pg_temp.as_gateway(null,
    $q$ select organisation_id || '|' || policy_recorded || '|' || policy::text
          from gateway_config.load_tenant_provider_policy_v1('22222222-2222-4222-8222-222222222222') $q$),
  '22222222-2222-4222-8222-222222222222|true|{"public": ["deepseek"]}',
  'other tenant: company2 gets its own policy and nothing of company1''s');
select is(pg_temp.as_gateway(
    $s$ insert into public.tenant_provider_policy (organisation_id, data_class, provider_key)
        values ('11111111-1111-4111-8111-111111111111', 'internal', 'claude');
        update public.model_providers set enabled = provider_key <> 'claude', clearance_revision = 10 $s$,
    $q$ select policy::text
          from gateway_config.load_tenant_provider_policy_v1('11111111-1111-4111-8111-111111111111') $q$),
  '{"internal": ["claude", "workers_ai"], "client_confidential": ["claude"]}',
  'a provider disabled later stays in the recorded lists, so client_confidential keeps its narrowing');
select is(pg_temp.as_gateway(
    $s$ delete from public.tenant_provider_policy
         where organisation_id = '11111111-1111-4111-8111-111111111111' $s$,
    $q$ select count(*) over () || '|' || organisation_id || '|' || policy_recorded || '|' || policy::text
          from gateway_config.load_tenant_provider_policy_v1('11111111-1111-4111-8111-111111111111') $q$),
  '1|11111111-1111-4111-8111-111111111111|false|'
  || ($deny_all${"public": [], "internal": [], "client_confidential": [], "restricted": []}$deny_all$)::jsonb::text,
  'no policy row: flagged as not recorded and deny-all, never permissive and never company2''s row (D-8)');
select is(pg_temp.as_gateway(null, 'select * from gateway_config.load_tenant_provider_policy_v1(null)'),
  'ERR:22023:tenant provider policy: organisation is required',
  'failure: a null organisation raises, so it cannot be read as "no policy"');
select is(pg_temp.as_gateway(null,
    $q$ select * from gateway_config.load_tenant_provider_policy_v1('99999999-9999-4999-8999-999999999999') $q$),
  'ERR:P0002:tenant provider policy: no active organisation',
  'failure: an unknown organisation raises, so it cannot be read as "no policy"');
select is(pg_temp.as_gateway(
    $s$ update public.organisations set status = 'suspended'
         where id = '11111111-1111-4111-8111-111111111111' $s$,
    $q$ select * from gateway_config.load_tenant_provider_policy_v1('11111111-1111-4111-8111-111111111111') $q$),
  'ERR:P0002:tenant provider policy: no active organisation',
  'failure: a suspended organisation raises although its policy rows exist');

select is(
  (select count(*) || '|' || count(*) filter (where enabled and model is not null) || '|' || max(clearance_revision)
     from public.model_providers)
  || '|' || (select count(*) from public.provider_routes)
  || '|' || (select count(*) from public.tenant_provider_policy),
  '5|5|9|18|3',
  'no probe above leaked its setup');

-- ── 10. #803: load_gateway_configuration_v2 returns route_position ─────────────────────────
select has_function('gateway_config', 'load_gateway_configuration_v2', array[]::text[],
  '#803: gateway_config.load_gateway_configuration_v2() exists');
select is(
  (select p.prosecdef::text || ':' || p.provolatile::text || ':' || replace(array_to_string(p.proconfig, ','), ' ', '')
     from pg_proc p
    where p.oid = to_regprocedure('gateway_config.load_gateway_configuration_v2()')),
  'true:s:search_path=pg_catalog,pg_temp',
  '#803: v2 is SECURITY DEFINER and STABLE with search_path pinned to pg_catalog, pg_temp');
select is(
  pg_get_function_result(to_regprocedure('gateway_config.load_gateway_configuration_v2()')),
  'TABLE(providers jsonb, endpoints jsonb, clearance jsonb, "matrixRevision" integer, circuit jsonb, "routePositions" jsonb)',
  '#803: v2 declares the GatewayConfiguration keys and routePositions');
select is(
  (select string_agg(coalesce(r.rolname::text, 'PUBLIC'), ' ' order by r.rolname::text)
     from pg_proc p
     cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     left join pg_roles r on r.oid = a.grantee
    where p.oid = to_regprocedure('gateway_config.load_gateway_configuration_v2()')
      and a.privilege_type = 'EXECUTE'
      and a.grantee <> p.proowner),
  'toi_gateway_config',
  '#803: besides the owner, only toi_gateway_config holds EXECUTE on v2 (FAQ-0010)');
select is(
  (select string_agg(r.role || '=' || has_function_privilege(r.role, to_regprocedure('gateway_config.load_gateway_configuration_v2()'), 'execute')::text, ' '
                     order by r.ord)
     from unnest(array['anon', 'authenticated', 'service_role', 'toi_gateway_config']) with ordinality as r(role, ord)),
  'anon=false authenticated=false service_role=false toi_gateway_config=true',
  '#803: the effective EXECUTE privilege on v2 says the same');
select is(pg_temp.call_as('anon', 'select * from gateway_config.load_gateway_configuration_v2()'), '42501',
  '#803: anon calling v2 gets 42501 even with schema USAGE');
select is(pg_temp.call_as('authenticated', 'select * from gateway_config.load_gateway_configuration_v2()'), '42501',
  '#803: authenticated calling v2 gets 42501 even with schema USAGE');
select is(pg_temp.call_as('service_role', 'select * from gateway_config.load_gateway_configuration_v2()'), '42501',
  '#803: service_role calling v2 gets 42501 even with schema USAGE');
select is(pg_temp.as_gateway(null,
    $q$ select count(*) over () || '|' || (v.providers = o.providers)::text || '|' || (v.endpoints = o.endpoints)::text || '|'
               || (v.clearance = o.clearance)::text || '|' || (v."matrixRevision" = o."matrixRevision")::text || '|'
               || (v.circuit = o.circuit)::text
          from gateway_config.load_gateway_configuration_v2() v, gateway_config.load_gateway_configuration_v1() o $q$),
  '1|true|true|true|true|true',
  '#803: v2 returns v1''s one configuration row unchanged');
select is(pg_temp.as_gateway(null, 'select "routePositions"::text from gateway_config.load_gateway_configuration_v2()'),
  ($route_positions$[
    {"taskClass": "route", "providerKey": "local_box", "routePosition": 1},
    {"taskClass": "route", "providerKey": "workers_ai", "routePosition": 2},
    {"taskClass": "route", "providerKey": "deepseek", "routePosition": 3},
    {"taskClass": "route", "providerKey": "openrouter", "routePosition": 4},
    {"taskClass": "condense", "providerKey": "local_box", "routePosition": 1},
    {"taskClass": "condense", "providerKey": "workers_ai", "routePosition": 2},
    {"taskClass": "condense", "providerKey": "deepseek", "routePosition": 3},
    {"taskClass": "condense", "providerKey": "openrouter", "routePosition": 4},
    {"taskClass": "compose", "providerKey": "local_box", "routePosition": 1},
    {"taskClass": "compose", "providerKey": "workers_ai", "routePosition": 2},
    {"taskClass": "compose", "providerKey": "claude", "routePosition": 3},
    {"taskClass": "compose", "providerKey": "deepseek", "routePosition": 4},
    {"taskClass": "compose", "providerKey": "openrouter", "routePosition": 5},
    {"taskClass": "verify", "providerKey": "local_box", "routePosition": 1},
    {"taskClass": "verify", "providerKey": "claude", "routePosition": 2},
    {"taskClass": "verify", "providerKey": "workers_ai", "routePosition": 3},
    {"taskClass": "verify", "providerKey": "deepseek", "routePosition": 4},
    {"taskClass": "verify", "providerKey": "openrouter", "routePosition": 5}
  ]$route_positions$)::jsonb::text,
  '#803: routePositions carries every provider_routes row with its route_position, in chain order');
select is(pg_temp.as_gateway(
    $s$ update public.provider_routes set route_position = 100 where task_class = 'verify' and provider_key = 'claude';
        update public.provider_routes set route_position = 2 where task_class = 'verify' and provider_key = 'workers_ai';
        update public.provider_routes set route_position = 3 where task_class = 'verify' and provider_key = 'claude' $s$,
    $q$ select string_agg(e.value ->> 'providerKey', ',' order by (e.value ->> 'routePosition')::integer)
          from gateway_config.load_gateway_configuration_v2() v, jsonb_array_elements(v."routePositions") e
         where e.value ->> 'taskClass' = 'verify' $q$),
  'local_box,workers_ai,claude,deepseek,openrouter',
  '#803: a verify chain stored in another order comes back in that stored order, for the loader to refuse');
select is(pg_temp.as_gateway(
    $s$ update public.model_providers set enabled = provider_key <> 'openrouter', clearance_revision = 10 $s$,
    $q$ select (count(*) filter (where e.value ->> 'providerKey' = 'openrouter'))::text
          from gateway_config.load_gateway_configuration_v2() v, jsonb_array_elements(v."routePositions") e $q$),
  '4',
  '#803: a disabled provider''s route positions are still returned');
select is(pg_temp.as_gateway(
    $s$ update public.model_providers set model = null where provider_key = 'claude' $s$,
    'select * from gateway_config.load_gateway_configuration_v2()'),
  'ERR:55000:gateway configuration: malformed provider row: claude',
  '#803: v2 keeps v1''s fail-closed refusal of a malformed row');
select is(pg_temp.as_gateway(null, 'select count(*)::text from public.provider_routes'),
  'ERR:42501:permission denied for table provider_routes',
  '#803: toi_gateway_config still cannot read provider_routes directly');
select is((select count(*)::text from public.provider_routes), '18',
  '#803: no probe above leaked its setup');

select * from finish();
rollback;
