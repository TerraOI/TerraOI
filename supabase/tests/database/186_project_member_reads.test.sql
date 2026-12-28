-- T-202 (#559, owner decision 2026-12-24): the scoped reads behind the project members page.
-- Migration: 20261226190000_project_member_reads.sql.
-- Seed: a1 is company1's tenant admin and in Site A; a2 is an active member outside Site A; a3 is suspended; a4 is
-- in both companies and in Site A; b1 is company2's owner. All people are synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(24);

create function pg_temp.as_user(p_sub text) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_sub, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;
-- 'ok', or the SQLSTATE and message.
create function pg_temp.try_sql(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end;
$$;
create function pg_temp.person(p_n text) returns uuid language sql as $$
  select ('00000000-0000-4000-8000-0000000000' || p_n)::uuid;
$$;
-- The three reads for one organisation, each as 'ok' or its refusal.
create function pg_temp.reads(p_org uuid, p_project uuid) returns text language sql as $$
  select pg_temp.try_sql(format('select * from public.list_admin_projects_v1(%L)', p_org)) || ' | '
      || pg_temp.try_sql(format('select * from public.list_project_members_v1(%L, %L)', p_org, p_project)) || ' | '
      || pg_temp.try_sql(format('select * from public.list_active_members_v1(%L)', p_org));
$$;
create function pg_temp.members(p_project uuid) returns text language sql as $$
  select string_agg(right(m.user_id::text, 2) || '/' || m.membership_status, ' ' order by m.user_id)
    from public.list_project_members_v1('11111111-1111-4111-8111-111111111111', p_project) m;
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
-- Site C is archived. Site D is active, nobody from this file is in it, and a1 administers projects.
insert into public.projects (id, organisation_id, key, name, visibility, status) values
  ('41860000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'site-c', 'Site C closed', 'project', 'archived'),
  ('41860000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'site-d', 'Site D new', 'project', 'active');

-- ---------------------------------------------------------------- 1-2 who may call what
select ok(
  (select bool_and(has_function_privilege('authenticated', f, 'execute')
                   and not has_function_privilege('anon', f, 'execute')
                   and not has_function_privilege('service_role', f, 'execute'))
     from unnest(array['public.list_admin_projects_v1(uuid)', 'public.list_project_members_v1(uuid, uuid)',
                       'public.list_active_members_v1(uuid)']) as f),
  '1 members may call the three reads; anon and service_role may not');
select ok(not has_function_privilege('authenticated', 'public.require_projects_admin(uuid)', 'execute'),
  '2 the shared check is granted to nobody');

-- ---------------------------------------------------------------- 3-9 what an admin sees
select pg_temp.as_user('a1');
select is(
  (select string_agg(p.key || '/' || p.visibility, ' ' order by p.n)
     from public.list_admin_projects_v1('11111111-1111-4111-8111-111111111111')
          with ordinality as p(id, key, name, visibility, n)),
  'field-notes/organisation site-a/project site-d/project',
  '3 the active projects of this organisation by name, also one the admin is not in; the archived one is left out');
select is(
  (select string_agg(concat_ws('/', m.display_name, m.email, m.membership_status), ' | ' order by m.n)
     from public.list_project_members_v1('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001')
          with ordinality as m(user_id, display_name, email, membership_status, added_at, n)),
  'Company1 Owner/owner1@company1.test/active | Member of Two Tenants/multi@example.test/active',
  '4 the members of a project, with name and email');
select is(pg_temp.members('41860000-0000-4000-8000-000000000002'), null, '5 a project without members has an empty list');
select is(
  (select string_agg(right(m.user_id::text, 2) || '/' || m.email, ' ' order by m.n)
     from public.list_active_members_v1('11111111-1111-4111-8111-111111111111')
          with ordinality as m(user_id, display_name, email, n)),
  'a2/field2@company1.test a1/owner1@company1.test a4/multi@example.test',
  '6 the active members of the organisation by name; the suspended person and company2 are left out');
select is(
  (select string_agg(
            pg_temp.try_sql(format('select * from public.list_project_members_v1(%L, %L)',
                                   '11111111-1111-4111-8111-111111111111', p)), ' | ')
     from unnest(array['41860000-0000-4000-8000-000000000001', '42000000-0000-4000-8000-000000000001',
                       '41860000-0000-4000-8000-0000000000ff', null]) as p),
  '42501: no such project in this organization | 42501: no such project in this organization | '
  || '42501: no such project in this organization | 42501: no such project in this organization',
  '7 an archived project, another organisation''s project and an unknown one get the same answer');
select is((select count(*)::int from public.projects where key = 'site-d'), 0,
  '8 the table itself still hides a project the admin is not in');
select is((select count(*)::int from public.profiles where id <> pg_temp.person('a1')), 0,
  '9 and the profiles of other people');

-- ---------------------------------------------------------------- 10-15 an admin outside a project changes its members
select is(pg_temp.try_sql(format('select public.add_project_member_v1(%L, %L, %L)', '11111111-1111-4111-8111-111111111111',
    '41860000-0000-4000-8000-000000000002', pg_temp.person('a2'))), 'ok', '10 an admin outside Site D adds a2');
select is(pg_temp.members('41860000-0000-4000-8000-000000000002'), 'a2/active', '11 and sees a2 in the list');
select is(pg_temp.try_sql(format('select public.add_project_member_v1(%L, %L, %L)', '11111111-1111-4111-8111-111111111111',
    '41860000-0000-4000-8000-000000000002', pg_temp.person('a3'))), '42501: no such member in this organization',
  '12 a suspended person cannot be added');
select pg_temp.as_user('a2');
select set_config('app.organisation_id', '11111111-1111-4111-8111-111111111111', true);
select is((select string_agg(p.key, ' ' order by p.key) from public.projects p), 'field-notes site-d', '13 a2 now reads Site D');
select pg_temp.as_user('a1');
select is(pg_temp.try_sql(format('select public.remove_project_member_v1(%L, %L, %L)', '11111111-1111-4111-8111-111111111111',
    '41860000-0000-4000-8000-000000000002', pg_temp.person('a2'))), 'ok', '14 the admin removes a2');
select pg_temp.as_user('a2');
select is((select string_agg(p.key, ' ' order by p.key) from public.projects p), 'field-notes',
  '15 and a2 loses the project at once');

-- ---------------------------------------------------------------- 16-17 people who left stay visible, so they can be removed
reset role;
update public.organisation_memberships set status = 'suspended'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = pg_temp.person('a4');
select pg_temp.as_user('a1');
select is(pg_temp.members('41000000-0000-4000-8000-000000000001'), 'a1/active a4/suspended',
  '16 a suspended member of a project is listed as suspended, by their membership here and not in company2');
reset role;
delete from public.organisation_memberships
 where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = pg_temp.person('a4');
select pg_temp.as_user('a1');
select is(pg_temp.members('41000000-0000-4000-8000-000000000001'), 'a1/active a4/removed',
  '17 and someone without any membership here as removed');

-- ---------------------------------------------------------------- 18-24 who gets nothing
select pg_temp.as_user('a2');
select is(pg_temp.reads('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001'),
  '42501: not permitted to administer projects | 42501: not permitted to administer projects | '
  || '42501: not permitted to administer projects', '18 a member without projects.admin gets nothing');
select pg_temp.as_user('a3');
select is(pg_temp.reads('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001'),
  '28000: not an active member of this organization | 28000: not an active member of this organization | '
  || '28000: not an active member of this organization', '19 nor does a suspended person');
select pg_temp.as_user('b1');
select is(pg_temp.reads('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001'),
  '28000: not an active member of this organization | 28000: not an active member of this organization | '
  || '28000: not an active member of this organization', '20 nor someone from another organisation');
select pg_temp.as_user('a1');
select is(pg_temp.reads('22222222-2222-4222-8222-222222222222', '42000000-0000-4000-8000-000000000001'),
  '28000: not an active member of this organization | 28000: not an active member of this organization | '
  || '28000: not an active member of this organization', '21 nor an admin who names another organisation');
select set_config('request.jwt.claim.sub', '', true);
select is(pg_temp.reads('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001'),
  '28000: no authenticated user | 28000: no authenticated user | '
  || '28000: no authenticated user', '22 nor a call without a signed-in person');
reset role;
update public.role_permissions set level = 'write'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and area = 'projects.admin';
select pg_temp.as_user('a1');
select is(pg_temp.reads('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001'),
  '42501: not permitted to administer projects | 42501: not permitted to administer projects | '
  || '42501: not permitted to administer projects', '23 a level below admin is not enough');
reset role;
-- a1 also gets projects.admin through company2's role: a permission there must not count here.
insert into public.organisation_roles (id, organisation_id, key, name)
values ('32860000-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222', 'projects-admin', 'Projects admin');
insert into public.role_permissions (organisation_id, role_id, area, level)
values ('22222222-2222-4222-8222-222222222222', '32860000-0000-4000-8000-000000000001', 'projects.admin', 'admin');
insert into public.organisation_memberships (id, organisation_id, user_id, status, joined_at)
values ('33860000-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222', pg_temp.person('a1'), 'active', now());
insert into public.membership_roles (organisation_id, membership_id, role_id)
values ('22222222-2222-4222-8222-222222222222', '33860000-0000-4000-8000-000000000001', '32860000-0000-4000-8000-000000000001');
select pg_temp.as_user('a1');
select is(
  pg_temp.reads('22222222-2222-4222-8222-222222222222', '42000000-0000-4000-8000-000000000001') || ' || '
  || pg_temp.reads('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001'),
  'ok | ok | ok || 42501: not permitted to administer projects | 42501: not permitted to administer projects | '
  || '42501: not permitted to administer projects', '24 the permission counts only in the organisation that gave it');

select * from finish();
rollback;
