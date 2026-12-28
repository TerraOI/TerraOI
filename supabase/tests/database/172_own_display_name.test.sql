-- #878: own_display_name_v1 and set_own_display_name_v1. Slot 172 (COORDINATION.md §6b).
-- Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(41);

-- One call as `authenticated`, as a person: the answer, or the sqlstate of a refusal.
create function pg_temp.act_as(p_user uuid) returns void language sql as $fn$
  select set_config('request.jwt.claims',
                    case when p_user is null then '' else json_build_object('sub', p_user, 'role', 'authenticated')::text end,
                    true),
         set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true);
$fn$;

create function pg_temp.save(p_organisation_id uuid, p_name text) returns text
language plpgsql security invoker as $fn$
begin
  return coalesce(public.set_own_display_name_v1(p_organisation_id, p_name), 'null');
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.own(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  return coalesce(public.own_display_name_v1(p_organisation_id), '-');
exception when others then
  return sqlstate::text;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- a1 tenant admin of company1, a2 member of company1, a3 suspended there, a4 member of both companies,
-- b1 admin of company2.
create temporary table names_before as select id, display_name, email, is_platform_admin from public.profiles;
grant select on names_before to authenticated;
-- a2 joined by invitation: a profile with no name.
update public.profiles set display_name = null where id = '00000000-0000-4000-8000-0000000000a2';

insert into public.knowledge_submissions (
  id, organisation_id, collection_id, project_id, author_user_id, kind, proposed_text, data_class,
  cited_source_version_ids, state
) values
  ('d8780000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a2', 'note',
   'Synthetic 878 open note.', 'public', '{}', 'submitted');

-- ---------------------------------------------------------------- 1-9 shape and grants
select has_function('public', 'set_own_display_name_v1', array['uuid', 'text'],
  '1 the write takes the organisation first (FAQ-0011) and a name, and no user id');
select has_function('public', 'own_display_name_v1', array['uuid'], '2 the read takes the organisation only');
select is((select prosecdef from pg_proc where oid = 'public.own_display_name_v1(uuid)'::regprocedure), false,
  '3 the read is SECURITY INVOKER: profiles_read_own still decides');
select is(has_function_privilege('authenticated', 'public.set_own_display_name_v1(uuid,text)', 'execute'), true,
  '4 authenticated may save');
select is(has_function_privilege('authenticated', 'public.own_display_name_v1(uuid)', 'execute'), true,
  '5 authenticated may read');
select is(has_function_privilege('anon', 'public.set_own_display_name_v1(uuid,text)', 'execute'), false,
  '6 anon may not save');
select is(has_function_privilege('anon', 'public.own_display_name_v1(uuid)', 'execute'), false,
  '7 anon may not read');
select is(has_function_privilege('service_role', 'public.set_own_display_name_v1(uuid,text)', 'execute'), false,
  '8 service_role may not save');
select is(has_table_privilege('authenticated', 'public.profiles', 'update')
          or has_any_column_privilege('authenticated', 'public.profiles', 'update'), false,
  '9 profiles itself stays closed to direct updates');

set local role authenticated;

-- ---------------------------------------------------------------- 10-15 a member saves their own name
select pg_temp.act_as('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.own('11111111-1111-4111-8111-111111111111'), 'Company1 Owner', '10 a member reads their own name');
select is((select n.author_name from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') n
            where n.submission_id = 'd8780000-0000-4000-8000-000000000001'), null,
  '11 before: the review queue has no name to show');

select pg_temp.act_as('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.own('11111111-1111-4111-8111-111111111111'), '-', '12 a member without a name reads null');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', '  Ana Şahin-李  '), 'saved', '13 a member saves their name');
select is(pg_temp.own('11111111-1111-4111-8111-111111111111'), 'Ana Şahin-李', '14 it is stored without the outer spaces');

select pg_temp.act_as('00000000-0000-4000-8000-0000000000a1');
select is((select n.author_name from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') n
            where n.submission_id = 'd8780000-0000-4000-8000-000000000001'), 'Ana Şahin-李',
  '15 the review queue then shows the name');

-- ---------------------------------------------------------------- 16-18 correcting it, and only it
select pg_temp.act_as('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', 'Ana Sahin'), 'saved', '16 a member corrects their name');
select is(pg_temp.own('11111111-1111-4111-8111-111111111111'), 'Ana Sahin', '17 the correction is stored');
reset role;
select results_eq(
  $$select p.id, p.display_name, p.email, p.is_platform_admin from public.profiles p order by p.id$$,
  $$select b.id, case when b.id = '00000000-0000-4000-8000-0000000000a2' then 'Ana Sahin' else b.display_name end,
           b.email, b.is_platform_admin from names_before b order by b.id$$,
  '18 no other person''s profile changed, and nothing but the name changed in this one');
set local role authenticated;

-- ---------------------------------------------------------------- 19-30 names that are refused
select pg_temp.act_as('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', null), 'invalid', '19 null is refused');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', ''), 'invalid', '20 an empty name is refused');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', '   '), 'invalid', '21 spaces only are refused');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', U&'\00A0\200B\3000'), 'invalid',
  '22 a name with nothing to see is refused');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', repeat('n', 121)), 'invalid', '23 121 characters are refused');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', E'Ana\nApproved by the owner'), 'invalid',
  '24 a line break is refused');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', U&'Ana \202Egnp.exe'), 'invalid',
  '25 a character that reverses the text around it is refused');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', U&'Ana \2067x'), 'invalid', '26 a direction isolate is refused');
select is(pg_temp.own('11111111-1111-4111-8111-111111111111'), 'Ana Sahin', '27 a refused name changes nothing');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', repeat('n', 120)), 'saved', '28 120 characters are saved');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', ' ' || repeat('n', 120) || ' '), 'saved',
  '29 the length counts after the outer spaces are gone');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', U&'\0646\0627\0632\200C\0646\06CC\0646'), 'saved',
  '30 a joiner inside a Persian name is allowed');

-- ---------------------------------------------------------------- 31-37 who may not
select is(pg_temp.save('22222222-2222-4222-8222-222222222222', 'Someone'), '28000',
  '31 a member of company1 only is refused for company2');
select is(pg_temp.own('22222222-2222-4222-8222-222222222222'), '28000', '32 and may not read there');
select pg_temp.act_as('00000000-0000-4000-8000-0000000000a3');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', 'Someone'), '28000', '33 a suspended member is refused');
select pg_temp.act_as(null);
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', 'Someone'), '28000', '34 nobody signed in is refused');
select pg_temp.act_as('00000000-0000-4000-8000-0000000000a4');
select is(pg_temp.save(null, 'Someone'), '22023', '35 an organisation is required');
select is(pg_temp.save('22222222-2222-4222-8222-222222222222', 'One Name In Both'), 'saved',
  '36 a member of two tenants saves from either');
select is(pg_temp.own('11111111-1111-4111-8111-111111111111'), 'One Name In Both',
  '37 one person has one name, in every workspace they belong to');


-- ---------------------------------------------------------------- 38-41 characters nobody can see (20261226230000)
select pg_temp.act_as('00000000-0000-4000-8000-0000000000a2');
select is(array[pg_temp.save('11111111-1111-4111-8111-111111111111', U&'\+0E0041'),
                pg_temp.save('11111111-1111-4111-8111-111111111111', U&'Ana\+0E0068\+0E0069'),
                pg_temp.save('11111111-1111-4111-8111-111111111111', U&'\+0E0000Ana'),
                pg_temp.save('11111111-1111-4111-8111-111111111111', U&'Ana\+0E007F')],
  array_fill('invalid'::text, array[4]), '38 a tag character is refused, alone or inside a name, at both ends of the range');
select is(array[pg_temp.save('11111111-1111-4111-8111-111111111111', U&'\FE0F'),
                pg_temp.save('11111111-1111-4111-8111-111111111111', U&'\+0E0100')],
  array_fill('invalid'::text, array[2]), '39 a name of only a variation selector is refused');
select is(pg_temp.own('11111111-1111-4111-8111-111111111111'), U&'\0646\0627\0632\200C\0646\06CC\0646', '40 the refused names changed nothing');
select is(pg_temp.save('11111111-1111-4111-8111-111111111111', U&'\845B\+0E0100\57CE'), 'saved',
  '41 a variation selector inside a Japanese name is allowed');

reset role;
select * from finish();
rollback;
