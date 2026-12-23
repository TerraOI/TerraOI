-- T-003 tenancy core: RLS, membership, project audience and the transaction-local tenant scope.
-- Plan §4.1–§4.3, §6.2; F01–F03. Negative cases per AGENTS.md §4.2 and plan §20.4 item 5:
-- another tenant, another project, a deactivated member.
-- Fixtures are the synthetic ones in supabase/seed.sql, applied by `supabase db reset`.
begin;
create extension if not exists pgtap with schema extensions;

select plan(66);

-- Helpers report an error as its SQLSTATE instead of aborting the test transaction.
-- SECURITY INVOKER on purpose: they run with the privileges of the role under test.
create function pg_temp.try_scope(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.set_tenant_scope(p_organisation_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_host(p_host text) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from public.resolve_tenant_host(p_host);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_domain(p_organisation_id uuid, p_host text) returns text
language plpgsql security invoker as $fn$
begin
  begin
    insert into public.tenant_domains (organisation_id, host) values (p_organisation_id, p_host);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_project_membership(p_organisation_id uuid, p_project_id uuid, p_user_id uuid)
returns text language plpgsql security invoker as $fn$
begin
  begin
    insert into public.project_memberships (organisation_id, project_id, user_id)
      values (p_organisation_id, p_project_id, p_user_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.call_clear_scope() returns text
language plpgsql security invoker as $fn$
begin
  perform public.clear_tenant_scope();
  return 'ok';
end;
$fn$;

-- Capture tables are created by the role that fills them, so grants and RLS apply to the reads
-- that populate them; the assertions then run as the migration owner.
set local role authenticated;
create temp table t_orgs (case_name text, id uuid);
create temp table t_projects (case_name text, id uuid);
create temp table t_domains (case_name text, host text);
create temp table t_profiles (case_name text, id uuid);
create temp table t_scoped (case_name text, org uuid);
create temp table t_meta (case_name text, kind text, organisation_id uuid);
create temp table t_out (case_name text, result text);
reset role;

-- ---------------------------------------------------------------- guardrails and grants
select is((select count(*)::int
             from pg_class c
             join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity),
  0::int, '1 every public table still has RLS enabled (guardrail 000)');

select is(has_table_privilege('anon', 'public.tenant_domains', 'select'), false,
  '2 an anonymous caller cannot enumerate tenants through the API');

select is(has_table_privilege('authenticated', 'public.organisations', 'insert'), false,
  '3 tenancy writes are not a member privilege: they go through a scoped RPC or a privileged path');

-- ---------------------------------------------------------------- F01 host resolution
set local role anon;
create temp table t_anon_hosts (case_name text, organisation_id uuid);
insert into t_anon_hosts select 'known', organisation_id from public.resolve_tenant_host('company1.terraoi.app');
insert into t_anon_hosts select 'staging', organisation_id from public.resolve_tenant_host('company1-staging.terraoi.app');
insert into t_anon_hosts select 'unknown', organisation_id from public.resolve_tenant_host('company3.terraoi.app');
insert into t_anon_hosts select 'lookalike', organisation_id from public.resolve_tenant_host('evil.terraoi.app');
reset role;

-- The resolver's normalization guard, checked by the owner (anon has no write access anywhere).
insert into t_out values
  ('host_upper', pg_temp.try_host('Company1.TerraOI.App')),
  ('host_port', pg_temp.try_host('company1.terraoi.app:8443'));

select is((select count(*)::int from t_anon_hosts where case_name = 'known'), 1::int,
  '4 an exact active host resolves to exactly one tenant row');
select is((select organisation_id from t_anon_hosts where case_name = 'known'),
  '11111111-1111-4111-8111-111111111111'::uuid,
  '5 the resolved host maps to the registered organization');
select is((select count(*)::int from t_anon_hosts where case_name = 'unknown'), 0::int,
  '6 an unregistered host resolves to nothing, never to a default tenant');
select is((select count(*)::int from t_anon_hosts where case_name = 'lookalike'), 0::int,
  '7 a look-alike host resolves to nothing: no suffix matching (§4.1 step 2)');
select is((select count(*)::int from t_anon_hosts where case_name = 'staging'), 1::int,
  '8 the staging origin is its own explicit host row, not an alias of production');
select is((select result from t_out where case_name = 'host_upper'), '22023',
  '9 the resolver refuses a host that is not normalized instead of guessing');
select is((select result from t_out where case_name = 'host_port'), '22023',
  '10 the resolver refuses a host carrying a port');

-- ---------------------------------------------------------------- tenant_domains constraints
insert into t_out values
  ('domain_upper', pg_temp.try_domain('11111111-1111-4111-8111-111111111111', 'Company1.TerraOI.App')),
  ('domain_port', pg_temp.try_domain('11111111-1111-4111-8111-111111111111', 'company1.terraoi.app:8443')),
  ('domain_deep', pg_temp.try_domain('11111111-1111-4111-8111-111111111111', 'deep.sub.company1.terraoi.app')),
  ('domain_dup', pg_temp.try_domain('22222222-2222-4222-8222-222222222222', 'company1.terraoi.app')),
  ('project_xtenant', pg_temp.try_project_membership(
      '11111111-1111-4111-8111-111111111111',
      '42000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-0000000000a1'));

select is((select result from t_out where case_name = 'domain_upper'), '23514',
  '11 a mixed-case host is rejected by the column check, not silently normalized somewhere else');
select is((select result from t_out where case_name = 'domain_port'), '23514',
  '12 a host with a port cannot be registered');
select is((select result from t_out where case_name = 'domain_deep'), '23514',
  '13 an extra subdomain level cannot be registered (§4.1 step 1)');
select is((select result from t_out where case_name = 'domain_dup'), '23505',
  '14 one host cannot be claimed by a second tenant (unique host)');
select is((select result from t_out where case_name = 'project_xtenant'), '23503',
  '15 the composite (project_id, organisation_id) FK makes a cross-tenant project reference impossible');

-- ---------------------------------------------------------------- F02/F03: company1 member
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('scope_c1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('scope_c2_forged', pg_temp.try_scope('22222222-2222-4222-8222-222222222222'));
insert into t_scoped select 'owner1', public.current_organisation_id();
insert into t_orgs select 'owner1', id from public.organisations;
insert into t_projects select 'owner1_scoped', id from public.projects;
insert into t_domains select 'owner1', host from public.tenant_domains;
insert into t_profiles select 'owner1', id from public.profiles;
reset role;

select is((select result from t_out where case_name = 'scope_c1'), 'ok',
  '16 an active member can set the tenant scope for their own tenant');
select is((select result from t_out where case_name = 'scope_c2_forged'), '28000',
  '17 a forged organization id argument grants nothing: membership decides, not the argument');
select is((select org from t_scoped where case_name = 'owner1'),
  '11111111-1111-4111-8111-111111111111'::uuid,
  '18 the rejected attempt set no scope, so the earlier one still stands');
select is((select count(*)::int from t_orgs where case_name = 'owner1'), 1::int,
  '19 a member sees their own organization row and no other tenant''s');
select is((select count(*)::int from t_projects where case_name = 'owner1_scoped'), 2::int,
  '20 scoped reads return only company1 projects: Site A (member) plus the tenant-visible one');
select is((select count(*)::int from t_domains where case_name = 'owner1'), 2::int,
  '21 a member sees only their own tenant''s hosts');
select is((select count(*)::int from t_profiles where case_name = 'owner1'), 1::int,
  '22 a member reads their own identity record only');

-- ---------------------------------------------------------------- project audience
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('scope_a2', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_projects select 'field2_scoped', id from public.projects;
reset role;

select is((select result from t_out where case_name = 'scope_a2'), 'ok',
  '23 a second company1 member can scope to the same tenant');
select is((select count(*)::int from t_projects where case_name = 'field2_scoped'), 1::int,
  '24 a member outside Site A sees only the tenant-visible project (project audience enforced)');

-- ---------------------------------------------------------------- deactivated membership
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values ('scope_left', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_orgs select 'left', id from public.organisations;
insert into t_profiles select 'left', id from public.profiles;
reset role;

select is((select result from t_out where case_name = 'scope_left'), '28000',
  '25 a suspended membership cannot scope, even holding the right organization id');
select is((select count(*)::int from t_orgs where case_name = 'left'), 0::int,
  '26 the deactivated member sees no tenant rows at all');
select is((select count(*)::int from t_profiles where case_name = 'left'), 1::int,
  '27 they keep their own identity record, which grants no tenant data');

-- ---------------------------------------------------------------- two memberships, one session
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values ('multi_c1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_orgs select 'multi', id from public.organisations;
insert into t_projects select 'multi_c1', id from public.projects;
insert into t_out values ('multi_c2', pg_temp.try_scope('22222222-2222-4222-8222-222222222222'));
insert into t_projects select 'multi_c2', id from public.projects;
reset role;

select is((select result from t_out where case_name = 'multi_c1'), 'ok',
  '28 a member of two tenants can scope to the first');
select is((select result from t_out where case_name = 'multi_c2'), 'ok',
  '29 and re-scope to the second');
select is((select count(*)::int from t_orgs where case_name = 'multi'), 2::int,
  '30 they see exactly the two tenants they belong to, and no third');
select is((select count(*)::int from t_projects where case_name = 'multi_c1'), 2::int,
  '31 under the company1 scope they see company1 projects');
select is((select count(*)::int from t_projects where case_name = 'multi_c2'), 1::int,
  '32 after re-scoping they see company2 only: the first scope did not leak into the second read');

-- ---------------------------------------------------------------- scope hygiene
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('cleared', pg_temp.call_clear_scope());
insert into t_scoped select 'unscoped', public.current_organisation_id();
insert into t_projects select 'unscoped', id from public.projects;
reset role;

select ok((select org from t_scoped where case_name = 'unscoped') is null,
  '33 clearing the scope leaves no tenant context behind');
select is((select count(*)::int from t_projects where case_name = 'unscoped'), 0::int,
  '34 tenant reads without a scope return nothing (fail closed, §4.3)');

savepoint sp_scope_demo;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_scoped select 'in_txn', public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
insert into t_projects select 'in_txn', id from public.projects;
reset role;

select is((select org from t_scoped where case_name = 'in_txn'),
  '11111111-1111-4111-8111-111111111111'::uuid,
  '35 the scope holds for the rest of this transaction, so one RPC can scope then read (§4.3)');
select is((select count(*)::int from t_projects where case_name = 'in_txn'), 2::int,
  '36 and that same transaction sees the scoped tenant''s projects');

rollback to savepoint sp_scope_demo;

select ok(public.current_organisation_id() is null,
  '37 the scope is transaction-local, never session state a pooled connection could hand to the next request');

-- ---------------------------------------------------------------- #17 B1: tenant configuration is scoped, not only membership-filtered
-- The dual-membership user `…a4` belongs to company1 and company2. Under the company1 scope they
-- must see their own company1 domains, roles, permissions and role assignments and nothing of
-- company2's; with no scope those four tables are empty for them. Reads of their own tenants and
-- memberships (tests 19, 30) stay unscoped by design: that is how a client picks a scope at all.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values ('meta_scope_c1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_meta select 'multi_c1', 'domain',          organisation_id from public.tenant_domains;
insert into t_meta select 'multi_c1', 'role',            organisation_id from public.organisation_roles;
insert into t_meta select 'multi_c1', 'role_permission', organisation_id from public.role_permissions;
insert into t_meta select 'multi_c1', 'membership_role', organisation_id from public.membership_roles;
reset role;

select is((select result from t_out where case_name = 'meta_scope_c1'), 'ok',
  '38 the dual-membership user can scope to company1 for this check');
select is((select count(*)::int from t_meta
            where case_name = 'multi_c1' and kind = 'domain'
              and organisation_id = '22222222-2222-4222-8222-222222222222'), 0::int,
  '39 under the company1 scope no company2 host is readable, including staging hosts (§4.1 step 4)');
select is((select count(*)::int from t_meta
            where case_name = 'multi_c1' and kind = 'role'
              and organisation_id = '22222222-2222-4222-8222-222222222222'), 0::int,
  '40 under the company1 scope no company2 role definition is readable');
select is((select count(*)::int from t_meta
            where case_name = 'multi_c1' and kind = 'role_permission'
              and organisation_id = '22222222-2222-4222-8222-222222222222'), 0::int,
  '41 under the company1 scope no company2 permission matrix row is readable');
select is((select count(*)::int from t_meta
            where case_name = 'multi_c1' and kind = 'membership_role'
              and organisation_id = '22222222-2222-4222-8222-222222222222'), 0::int,
  '42 under the company1 scope no company2 role assignment is readable');
select is((select count(*)::int from t_meta
            where case_name = 'multi_c1' and kind = 'domain'
              and organisation_id = '11111111-1111-4111-8111-111111111111'), 2::int,
  '43 the scoping did not over-filter: their own two company1 hosts are still readable');
select is((select count(*)::int from t_meta
            where case_name = 'multi_c1' and kind = 'role'
              and organisation_id = '11111111-1111-4111-8111-111111111111'), 4::int,
  -- Re-pin authorized by #179 / FAQ-0007 for the #39 contributor seed (2 → 3), then T-312 / #82
  -- eval_reviewer (3 → 4).
  '44 and all four company1 role definitions');
select is((select count(*)::int from t_meta
            where case_name = 'multi_c1' and kind in ('role_permission', 'membership_role')
              and organisation_id = '11111111-1111-4111-8111-111111111111'), 16::int,
  -- Re-pin authorized by #179 / FAQ-0007 for the #39 contributor seed (10 → 12), then T-312 / #82:
  -- evals.review on admin + eval_reviewer (+2 permission rows) and a1/a2 eval_reviewer (+2 assignments).
  '45 and the nine company1 permission rows plus seven company1 role assignments');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values ('meta_clear', pg_temp.call_clear_scope());
insert into t_meta select 'multi_noscope', 'domain',          organisation_id from public.tenant_domains;
insert into t_meta select 'multi_noscope', 'role',            organisation_id from public.organisation_roles;
insert into t_meta select 'multi_noscope', 'role_permission', organisation_id from public.role_permissions;
insert into t_meta select 'multi_noscope', 'membership_role', organisation_id from public.membership_roles;
reset role;

select is((select count(*)::int from t_meta where case_name = 'multi_noscope'), 0::int,
  '46 with no scope all four tenant-configuration tables read empty even for a member of both tenants (fail closed, §4.3)');

-- ---------------------------------------------------------------- the membership half of each policy, on its own
-- set_tenant_scope refuses a non-member, so the tests above stop them at the setter and never reach
-- `is_active_member` in these six policies. Here the scope is forced straight into the setting, as a
-- stale or forged value would be, and the policy is the only thing left to refuse.
create function pg_temp.visible_tenant_rows() returns table (kind text, organisation_id uuid)
language sql security invoker as $fn$
  select 'domain', d.organisation_id from public.tenant_domains d
  union all select 'role', r.organisation_id from public.organisation_roles r
  union all select 'role_permission', p.organisation_id from public.role_permissions p
  union all select 'membership_role', a.organisation_id from public.membership_roles a
  union all select 'project', j.organisation_id from public.projects j
  union all select 'project_membership', m.organisation_id from public.project_memberships m;
$fn$;

-- Site A rows for the suspended member and the company2 member. Without them the audience clause of
-- project_memberships_scoped_read would return 0 rows by itself and hide a missing membership check.
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a3'),
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000b1');

-- As the table owner, whom RLS does not filter: what there is to leak.
insert into t_meta select 'forced_base', kind, organisation_id from pg_temp.visible_tenant_rows();

set local app.organisation_id = '11111111-1111-4111-8111-111111111111';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_scoped select 'forced_owner1', public.current_organisation_id();
insert into t_meta select 'forced_owner1', kind, organisation_id from pg_temp.visible_tenant_rows();
insert into t_out select 'forced_owner1_site_a', count(*)::text from public.project_memberships
  where project_id = '41000000-0000-4000-8000-000000000001'
    and user_id = '00000000-0000-4000-8000-0000000000a1';

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_scoped select 'forced_field2', public.current_organisation_id();
insert into t_out select 'forced_field2_site_a', count(*)::text from public.project_memberships
  where project_id = '41000000-0000-4000-8000-000000000001';

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_scoped select 'forced_left', public.current_organisation_id();
insert into t_meta select 'forced_left', kind, organisation_id from pg_temp.visible_tenant_rows();

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_scoped select 'forced_owner2', public.current_organisation_id();
insert into t_meta select 'forced_owner2', kind, organisation_id from pg_temp.visible_tenant_rows();
reset role;

select is((select string_agg(distinct kind, ',' order by kind) from t_meta
            where case_name = 'forced_base'
              and organisation_id = '11111111-1111-4111-8111-111111111111'),
  'domain,membership_role,project,project_membership,role,role_permission',
  '47 all six tables hold company1 rows, so no zero below is an empty table');
select is((select string_agg(case_name, ',' order by case_name) from t_scoped
            where case_name like 'forced%' and org = '11111111-1111-4111-8111-111111111111'),
  'forced_field2,forced_left,forced_owner1,forced_owner2',
  '48 the forced company1 scope was in force for all four callers, so no zero below is the missing-scope rule');
select is((select string_agg(distinct kind, ',' order by kind) from t_meta where case_name = 'forced_owner1'),
  'domain,membership_role,project,project_membership,role,role_permission',
  '49 control: an active member under the same forced scope reads all six tables');

select is((select count(*)::int from t_meta where case_name = 'forced_left' and kind = 'domain'), 0::int,
  '50 a deactivated member reads no tenant_domains row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_left' and kind = 'role'), 0::int,
  '51 a deactivated member reads no organisation_roles row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_left' and kind = 'role_permission'), 0::int,
  '52 a deactivated member reads no role_permissions row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_left' and kind = 'membership_role'), 0::int,
  '53 a deactivated member reads no membership_roles row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_left' and kind = 'project'), 0::int,
  '54 a deactivated member reads no projects row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_left' and kind = 'project_membership'), 0::int,
  '55 a deactivated member reads no project_memberships row under a forced company1 scope');

select is((select count(*)::int from t_meta where case_name = 'forced_owner2' and kind = 'domain'), 0::int,
  '56 a member of another tenant reads no tenant_domains row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_owner2' and kind = 'role'), 0::int,
  '57 a member of another tenant reads no organisation_roles row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_owner2' and kind = 'role_permission'), 0::int,
  '58 a member of another tenant reads no role_permissions row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_owner2' and kind = 'membership_role'), 0::int,
  '59 a member of another tenant reads no membership_roles row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_owner2' and kind = 'project'), 0::int,
  '60 a member of another tenant reads no projects row under a forced company1 scope');
select is((select count(*)::int from t_meta where case_name = 'forced_owner2' and kind = 'project_membership'), 0::int,
  '61 a member of another tenant reads no project_memberships row under a forced company1 scope');

select is((select result from t_out where case_name = 'forced_field2_site_a'), '0',
  '62 an active company1 member outside Site A reads none of its project_memberships rows');
select is((select result from t_out where case_name = 'forced_owner1_site_a'), '1',
  '63 control: a Site A member reads their own Site A membership row');

-- ---------------------------------------------------------------- the scope half of project_memberships_scoped_read
-- The dual-membership user is an active member of both tenants and holds a company1 Site A row, so the
-- membership and audience clauses both pass for it. Under the company2 scope only
-- `organisation_id = current_organisation_id()` is left to hide it.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values ('pm_scope_c2', pg_temp.try_scope('22222222-2222-4222-8222-222222222222'));
insert into t_scoped select 'pm_scope_c2', public.current_organisation_id();
insert into t_meta select 'pm_multi_c2', 'project_membership', organisation_id from public.project_memberships;
insert into t_out values ('pm_scope_c1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out select 'pm_multi_c1_own', count(*)::text from public.project_memberships
  where project_id = '41000000-0000-4000-8000-000000000001'
    and user_id = '00000000-0000-4000-8000-0000000000a4';
reset role;

select is((select org from t_scoped where case_name = 'pm_scope_c2'), '22222222-2222-4222-8222-222222222222'::uuid,
  '64 the dual-membership user is scoped to company2, so the zero below is not the missing-scope rule');
select is((select count(*)::int from t_meta
            where case_name = 'pm_multi_c2'
              and organisation_id = '11111111-1111-4111-8111-111111111111'), 0::int,
  '65 under the company2 scope their own company1 project_memberships row is not readable');
select is((select result from t_out where case_name = 'pm_multi_c1_own'), '1',
  '66 control: under the company1 scope the same user reads that row');

select * from finish();
rollback;
