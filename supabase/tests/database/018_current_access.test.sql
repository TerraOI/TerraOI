-- T-102 D-4 (#297 ruling, 2026-12-03; FAQ-0022): `current_access_v1` is the one read that fills
-- `TenantContext.permittedServiceKeys` and `permittedProjectIds`, and it returns the policy revision
-- from the same statement. Pinned here:
--   * privileges and shape (FAQ-0010, FAQ-0011): authenticated only, SECURITY INVOKER, pinned
--     search_path, the organisation as its only argument, the scope live for the work;
--   * the lists: enabled tenant_services only, the caller's memberships in active projects only
--     (parity with T-214's collection_is_readable), nothing from another tenant;
--   * negatives per AGENTS.md §4.2: another tenant, a deactivated member, a suspended tenant, an
--     anonymous caller — each refused, never answered with empty lists;
--   * an entitlement change moves the revision and empties the list without turning into an error.
begin;
create extension if not exists pgtap with schema extensions;

select plan(26);

-- ---------------------------------------------------------------- fixtures (this transaction only)
-- Company1: uav-compliance enabled, gpr entitled but disabled. Company2: gpr enabled. The seed holds no
-- tenant_services rows (075 makes its own), so these are the whole picture.
insert into public.tenant_services (organisation_id, service_key, enabled) values
  ('11111111-1111-4111-8111-111111111111', 'uav-compliance', true),
  ('11111111-1111-4111-8111-111111111111', 'gpr', false),
  ('22222222-2222-4222-8222-222222222222', 'gpr', true)
on conflict (organisation_id, service_key) do update set enabled = excluded.enabled;

-- An archived Company1 project the owner is still a member of: archiving must remove it from the list,
-- exactly as it stops collection visibility in T-214 (20261124140000_project_acl.sql:50-70).
insert into public.projects (id, organisation_id, key, name, visibility, status) values
  ('41000000-0000-4000-8000-000000000018', '11111111-1111-4111-8111-111111111111', 'd4-archived',
   'Archived project (synthetic)', 'project', 'archived')
on conflict (id) do nothing;
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000018', '00000000-0000-4000-8000-0000000000a1')
on conflict (project_id, user_id) do nothing;

-- The member of two tenants also holds a Company2 project membership, so a Company1 read has something
-- from the other tenant it must leave out.
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('22222222-2222-4222-8222-222222222222', '42000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4')
on conflict (project_id, user_id) do nothing;

-- Capture tables are created by the migration owner and filled by the role under test (the 075
-- pattern); refusals are reported as their SQLSTATE instead of aborting the test transaction (010).
create temp table t_access (case_name text primary key, service_keys text[], project_ids uuid[], policy_revision bigint);
grant select, insert on t_access to authenticated;
create temp table t_probe (case_name text primary key, result text not null);
grant insert on t_probe to authenticated, anon;

create function pg_temp.try_access(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from public.current_access_v1(p_organisation_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- ---------------------------------------------------------------- 1-8 privileges and shape (FAQ-0010)
select is(has_function_privilege('anon', 'public.current_access_v1(uuid)', 'execute'), false,
  '1 anon cannot execute current_access_v1: it is keyed to auth.uid()');
select is(has_function_privilege('public', 'public.current_access_v1(uuid)', 'execute'), false,
  '2 PUBLIC holds no EXECUTE: the creating migration revoked the default by full signature');
select is(has_function_privilege('service_role', 'public.current_access_v1(uuid)', 'execute'), false,
  '3 service_role holds no grant: nothing reads tenancy through a privileged path');
select ok(has_function_privilege('authenticated', 'public.current_access_v1(uuid)', 'execute'),
  '4 authenticated can execute current_access_v1');
select is(
  pg_get_function_identity_arguments('public.current_access_v1(uuid)'::regprocedure),
  'p_organisation_id uuid',
  '5 the only argument is the organisation: no argument can name another user (FAQ-0011)');
select is(
  (select p.prosecdef from pg_proc p where p.oid = 'public.current_access_v1(uuid)'::regprocedure),
  false,
  '6 SECURITY INVOKER: a definer version would see rows the caller''s RLS forbids');
select ok(
  exists (select 1
            from pg_proc p, unnest(coalesce(p.proconfig, '{}'::text[])) cfg
           where p.oid = 'public.current_access_v1(uuid)'::regprocedure
             and cfg like 'search_path=%'),
  '7 search_path is pinned');
select is(
  pg_get_function_result('public.current_access_v1(uuid)'::regprocedure),
  'TABLE(service_keys text[], project_ids uuid[], policy_revision bigint)',
  '8 the return shape the sign-in adapter parses: two lists and the revision, one row');

-- ---------------------------------------------------------------- the owner of Company1
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_access
  select 'a1_org1', a.* from public.current_access_v1('11111111-1111-4111-8111-111111111111') a;
insert into t_probe values
  ('a1_rows', (select count(*)::text from t_access where case_name = 'a1_org1')),
  ('a1_scope', coalesce(public.current_organisation_id()::text, 'none'));
reset role;

insert into t_probe values
  ('org1_revision_now', (select policy_revision::text from public.organisations
                          where id = '11111111-1111-4111-8111-111111111111'));

select is((select result from t_probe where case_name = 'a1_rows'), '1',
  '9 an active member gets exactly one row');
select is(
  (select array_to_string(service_keys, ',') from t_access where case_name = 'a1_org1'),
  'uav-compliance',
  '10 the service list is the organisation''s enabled tenant_services keys');
select ok(
  not (select 'gpr' = any(service_keys) from t_access where case_name = 'a1_org1'),
  '11 a disabled tenant_service is not listed, though its row exists');
select is(
  (select array_to_string(project_ids, ',') from t_access where case_name = 'a1_org1'),
  '41000000-0000-4000-8000-000000000001',
  '12 the project list is the caller''s membership in an active project (site-a)');
select ok(
  not (select '41000000-0000-4000-8000-000000000018'::uuid = any(project_ids) from t_access where case_name = 'a1_org1'),
  '13 an archived project is not listed, though the caller is still its member (T-214 parity)');
select ok(
  not (select '41000000-0000-4000-8000-000000000002'::uuid = any(project_ids) from t_access where case_name = 'a1_org1'),
  '14 a tenant-wide project the caller can see but is not a member of is not listed');
select is(
  (select policy_revision::text from t_access where case_name = 'a1_org1'),
  (select result from t_probe where case_name = 'org1_revision_now'),
  '15 the revision is organisations.policy_revision of that tenant, from the same read');
select is((select result from t_probe where case_name = 'a1_scope'), '11111111-1111-4111-8111-111111111111',
  '16 the read holds the tenant scope in its own transaction (FAQ-0011)');

-- ---------------------------------------------------------------- an active member with no projects
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_access
  select 'a2_org1', a.* from public.current_access_v1('11111111-1111-4111-8111-111111111111') a;
reset role;

select is(
  (select array_to_string(service_keys, ',') || '|' || cardinality(project_ids)::text
     from t_access where case_name = 'a2_org1'),
  'uav-compliance|0',
  '17 no project membership is an empty list in a returned row, not a refusal');

-- ---------------------------------------------------------------- the member of two tenants
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_access
  select 'a4_org1', a.* from public.current_access_v1('11111111-1111-4111-8111-111111111111') a;
insert into t_access
  select 'a4_org2', a.* from public.current_access_v1('22222222-2222-4222-8222-222222222222') a;
reset role;

select is(
  (select array_to_string(service_keys, ',') || '|' || array_to_string(project_ids, ',')
     from t_access where case_name = 'a4_org1'),
  'uav-compliance|41000000-0000-4000-8000-000000000001',
  '18 a Company1 read lists no Company2 service or project for a member of both (§4.3)');
select is(
  (select array_to_string(service_keys, ',') || '|' || array_to_string(project_ids, ',')
     from t_access where case_name = 'a4_org2'),
  'gpr|42000000-0000-4000-8000-000000000001',
  '19 the same person reading Company2 gets only Company2''s lists');

-- ---------------------------------------------------------------- refusals (AGENTS.md §4.2)
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_probe values ('b1_org1', pg_temp.try_access('11111111-1111-4111-8111-111111111111'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_probe values ('a1_org2', pg_temp.try_access('22222222-2222-4222-8222-222222222222'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_probe values ('a3_org1', pg_temp.try_access('11111111-1111-4111-8111-111111111111'));
reset role;

set local role anon;
insert into t_probe values ('anon_org1', pg_temp.try_access('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_probe where case_name = 'b1_org1'), '28000',
  '20 another tenant''s member is refused outright, never answered with empty lists');
select is((select result from t_probe where case_name = 'a1_org2'), '28000',
  '21 a Company1 owner asking for Company2 is refused: not a member there');
select is((select result from t_probe where case_name = 'a3_org1'), '28000',
  '22 a deactivated (suspended) member is refused: a suspended membership grants nothing');
select is((select result from t_probe where case_name = 'anon_org1'), '42501',
  '23 an anonymous caller cannot execute it at all');

-- ---------------------------------------------------------------- an entitlement change mid-session
-- Disabling the only enabled service bumps the revision (#98 trigger on tenant_services), so a run
-- stamped with the earlier revision fails its pre-delivery recheck; the read itself still answers.
update public.tenant_services set enabled = false
 where organisation_id = '11111111-1111-4111-8111-111111111111' and service_key = 'uav-compliance';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_access
  select 'a1_org1_after', a.* from public.current_access_v1('11111111-1111-4111-8111-111111111111') a;
reset role;

select is(
  (select cardinality(service_keys) from t_access where case_name = 'a1_org1_after'),
  0,
  '24 with no enabled service the list is empty in a returned row; refusing the turn is the caller''s job');
select cmp_ok(
  (select policy_revision from t_access where case_name = 'a1_org1_after'),
  '>',
  (select policy_revision from t_access where case_name = 'a1_org1'),
  '25 the revision returned after the change is later than the one stamped before it');

-- ---------------------------------------------------------------- a suspended tenant
-- Suspending Company2 (organisations.status, the column suspend_tenant_v1 moves; 026 sets it the same
-- way) refuses its member even though the membership row itself stays active: is_active_member also
-- reads the organisation's status, so set_tenant_scope answers 28000 before any list is read.
update public.organisations set status = 'suspended' where id = '22222222-2222-4222-8222-222222222222';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_probe values ('a4_org2_suspended', pg_temp.try_access('22222222-2222-4222-8222-222222222222'));
reset role;

select is((select result from t_probe where case_name = 'a4_org2_suspended'), '28000',
  '26 a member of a suspended tenant is refused, never answered with empty lists');

select * from finish();
rollback;
