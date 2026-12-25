-- T-302 / #537, #673: the class an approved note takes, and notes whose cited sources the reviewer cannot
-- read. Slot 138 (COORDINATION.md §6b). An approval that meets a class raise is in 139, with two sessions.
-- Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(32);

create temporary table fx (name text primary key, id uuid not null) on commit drop;
grant select, insert on fx to authenticated;

create function pg_temp.fx(p_name text) returns uuid
language sql stable as $$ select id from pg_temp.fx where name = p_name $$;

-- The review as `ok`, or its sqlstate and message, so two refusals can be compared in full.
create function pg_temp.review(p_submission_id uuid, p_decision text) returns text
language plpgsql security invoker as $fn$
begin
  perform public.review_knowledge_submission_v1(
    '11111111-1111-4111-8111-111111111111', p_submission_id, p_decision, 'Synthetic 537 reason.');
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$fn$;

create function pg_temp.withdraw(p_submission_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  perform public.withdraw_knowledge_submission_v1('11111111-1111-4111-8111-111111111111', p_submission_id);
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$fn$;

-- The names of the fixture notes the caller gets from the list, from the names read and from the table.
create function pg_temp.listed(p_scope text) returns text
language sql volatile security invoker as $$
  select coalesce(string_agg(f.name, ',' order by f.name), '')
    from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', p_scope) l
    join pg_temp.fx f on f.id = l.id
$$;
create function pg_temp.selected() returns text
language sql volatile security invoker as $$
  select coalesce(string_agg(f.name, ',' order by f.name), '')
    from public.knowledge_submissions s
    join pg_temp.fx f on f.id = s.id
   where s.proposed_text like 'Synthetic 537 %'
$$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- Seed people: a1 tenant admin (may review), in Site A. a2 contributor, not in Site A, made a reviewer
-- here. a4 plain member, in Site A: the author. 51..01 is tenant-wide public, 51..02 is Site A's
-- client_confidential collection.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000537', '11111111-1111-4111-8111-111111111111', 'reviewer-537', 'Knowledge reviewer 537');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000537', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000537'
  from public.organisation_memberships m
 where m.user_id = '00000000-0000-4000-8000-0000000000a2'
   and m.organisation_id = '11111111-1111-4111-8111-111111111111';

-- One tenant-wide collection whose class is raised below, one internal target, and one for the other sources.
insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class) values
  ('e5370000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'raised-537',
   'uav-compliance', null, 'Raised later 537 (synthetic)', 'public'),
  ('e5370000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'internal-537',
   'uav-compliance', null, 'Internal target 537 (synthetic)', 'internal'),
  ('e5370000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'sources-537',
   'uav-compliance', null, 'Sources 537 (synthetic)', 'public');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id)
select ('e5370000-0000-4000-8000-00000000001' || n)::uuid, '11111111-1111-4111-8111-111111111111',
       case when n = 1 then 'e5370000-0000-4000-8000-000000000001'::uuid
            else 'e5370000-0000-4000-8000-000000000003'::uuid end,
       'note', '00000000-0000-4000-8000-0000000000a1'
  from generate_series(1, 5) as n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, body_text)
select ('e5370000-0000-4000-8000-00000000002' || n)::uuid, s.organisation_id, s.id, s.collection_id, 1,
       '00000000-0000-4000-8000-0000000000a1', 'public', repeat('537' || n, 16),
       'knowledge/' || s.organisation_id || '/' || s.id || '/v1.json', 'published', 'v1',
       'Synthetic 537 source ' || n || '.'
  from generate_series(1, 4) as n
  join public.knowledge_sources s on s.id = ('e5370000-0000-4000-8000-00000000001' || n)::uuid;

-- Notes by a4. The name says what happens to the note's source after the submit.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into fx (name, id)
select n.name, public.submit_employee_knowledge_v1(
         '11111111-1111-4111-8111-111111111111', n.collection_id, 'note', 'Synthetic 537 ' || n.name || '.',
         'public', n.cited, null, null)
  from (values
    ('confidential-target', '51000000-0000-4000-8000-000000000002'::uuid, '{}'::uuid[]),
    ('raised-above', '51000000-0000-4000-8000-000000000001', array['e5370000-0000-4000-8000-000000000021'::uuid]),
    ('raised-within', 'e5370000-0000-4000-8000-000000000002', array['e5370000-0000-4000-8000-000000000021'::uuid]),
    ('revoked', '51000000-0000-4000-8000-000000000001', array['e5370000-0000-4000-8000-000000000021'::uuid,
                                                             'e5370000-0000-4000-8000-000000000022'::uuid]),
    ('revoked-decided', '51000000-0000-4000-8000-000000000001', array['e5370000-0000-4000-8000-000000000022'::uuid]),
    ('site-a-source', '51000000-0000-4000-8000-000000000001', array['e5370000-0000-4000-8000-000000000023'::uuid]),
    ('superseded', '51000000-0000-4000-8000-000000000001', array['e5370000-0000-4000-8000-000000000024'::uuid])
  ) as n(name, collection_id, cited);
-- Its own class is above the class of the source it cites.
insert into fx (name, id)
select 'own-class-higher', public.submit_employee_knowledge_v1(
         '11111111-1111-4111-8111-111111111111', 'e5370000-0000-4000-8000-000000000002', 'note',
         'Synthetic 537 own-class-higher.', 'internal',
         array['e5370000-0000-4000-8000-000000000024'::uuid], null, null);
reset role;

-- ---------------------------------------------------------------- 1-5 the class of an approved note (#537)
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is((select string_agg(pg_temp.review(f.id, 'approve'), ',') from fx f where f.name = 'confidential-target'),
  'ok', '1 a public note is approved into a client_confidential collection');
reset role;
select is((select v.data_class from public.knowledge_submissions s
             join public.source_versions v on v.id = s.source_version_id
            where s.id = pg_temp.fx('confidential-target')),
  'client_confidential', '2 it is stored at the class of the collection, not at its own');

create function pg_temp.insert_version(p_collection_id uuid, p_class text) returns text
language plpgsql as $fn$
declare
  v_source uuid := gen_random_uuid();
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
  values (v_source, '11111111-1111-4111-8111-111111111111', p_collection_id, 'note');
  insert into public.source_versions (organisation_id, source_id, collection_id, version_number, uploaded_by,
                                      data_class, content_hash, object_ref, state, parser_generation, body_text)
  values ('11111111-1111-4111-8111-111111111111', v_source, p_collection_id, 1,
          '00000000-0000-4000-8000-0000000000a1', p_class,
          encode(extensions.digest(v_source::text, 'sha256'), 'hex'), 'knowledge/537/' || v_source || '.json',
          'received', 'v1', 'Synthetic 537 direct insert.');
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$fn$;
select is(pg_temp.insert_version('e5370000-0000-4000-8000-000000000002', 'public'),
  '23514 source version class public is below its collection class internal (§6.2)',
  '3 a direct insert below the class of the collection is refused');
select is(pg_temp.insert_version('e5370000-0000-4000-8000-000000000002', 'internal'), 'ok',
  '4 a version at the class of the collection is accepted');
select is(pg_temp.insert_version('e5370000-0000-4000-8000-000000000003', 'internal'), 'ok',
  '5 a version above the class of the collection is accepted');

-- ---------------------------------------------------------------- 6-9 a source raised after the submit (#673)
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select isnt(public.review_reclass_v1('11111111-1111-4111-8111-111111111111',
  'e5370000-0000-4000-8000-000000000001', 'internal'), null, '6 a cited source is raised to internal after the submit');
select is(pg_temp.review(pg_temp.fx('raised-above'), 'approve'),
  '23514 collection does not clear the submission data class',
  '7 a public collection then refuses the note that cites it');
select is(pg_temp.review(pg_temp.fx('raised-within'), 'approve'), 'ok',
  '8 an internal collection still accepts the note that cites it');
reset role;
select is((select string_agg(concat_ws(' ', f.name, s.state, s.data_class, coalesce(v.data_class, '-')), ', ' order by f.name)
             from public.knowledge_submissions s
             join fx f on f.id = s.id
             left join public.source_versions v on v.id = s.source_version_id
            where f.name in ('raised-above', 'raised-within')),
  'raised-above submitted public -, raised-within approved internal internal',
  '9 the refused note stays open with no source; the approved one carries the raised class');

-- The note's own class counts too, not only the classes of its sources now.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.review(pg_temp.fx('own-class-higher'), 'approve'), 'ok',
  '9a an internal note that cites a public source is approved into an internal collection');
reset role;
select is((select s.data_class from public.knowledge_submissions s where s.id = pg_temp.fx('own-class-higher')),
  'internal', '9b it keeps its own class, which is above the class of its source');

-- ---------------------------------------------------------------- 10-19 a source revoked after the submit
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.review(pg_temp.fx('revoked-decided'), 'reject'), 'ok',
  '10 a note is decided while its source is readable');
select is(pg_temp.listed('review'), 'raised-above,revoked,site-a-source,superseded',
  '11 the reviewer sees the open notes while their sources are readable');
reset role;
update public.source_versions set state = 'revoked' where id = 'e5370000-0000-4000-8000-000000000022';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.listed('review'), 'raised-above,site-a-source,superseded',
  '12 the list hides a note as soon as one of its sources is revoked');
select is(pg_temp.selected(), 'raised-above,site-a-source,superseded',
  '13 a direct select does not return its text either');
select is(public.submission_author_name(pg_temp.fx('revoked')), null,
  '14 its author is not named');
select is(pg_temp.review(pg_temp.fx('revoked'), 'approve'), 'P0002 no such submission',
  '15 it cannot be approved');
select is(pg_temp.review(pg_temp.fx('revoked'), 'reject'), 'P0002 no such submission',
  '16 it cannot be rejected');
select is(pg_temp.review(pg_temp.fx('revoked-decided'), 'approve'), 'P0002 no such submission',
  '17 the answer comes before the state: a decided note with a revoked source is not there either');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select ok(pg_temp.listed('own') like '%,revoked,%' and pg_temp.selected() like '%,revoked,%',
  '18 its author still sees it, in the list and directly');
select is(pg_temp.withdraw(pg_temp.fx('revoked')), 'ok', '19 its author can still withdraw it');
reset role;

-- ---------------------------------------------------------------- 20-28 a reviewer outside the source's project
update public.profiles set display_name = 'Synthetic Author 537' where id = '00000000-0000-4000-8000-0000000000a4';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.listed('review'), 'raised-above,site-a-source,superseded',
  '20 a reviewer outside Site A sees the note while its source is tenant-wide');
reset role;
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', 'e5370000-0000-4000-8000-000000000013',
   '41000000-0000-4000-8000-000000000001');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.listed('review'), 'raised-above,superseded',
  '21 the list hides it once its source is limited to Site A');
select is(pg_temp.selected(), 'raised-above,superseded',
  '22 a direct select does not return its text either');
select is(coalesce(public.submission_author_name(pg_temp.fx('site-a-source')), '-') || ','
          || coalesce(public.submission_author_name(pg_temp.fx('superseded')), '-'),
  '-,Synthetic Author 537', '23 the author is named for a visible note only');
select is(pg_temp.review(pg_temp.fx('site-a-source'), 'approve') || '|' || pg_temp.review(pg_temp.fx('site-a-source'), 'reject'),
  'P0002 no such submission|P0002 no such submission', '24 the note can be neither approved nor rejected');
select is(pg_temp.review('e5370000-0000-4000-8000-0000000000ff', 'approve') || '|'
          || pg_temp.review('e5370000-0000-4000-8000-0000000000ff', 'reject'),
  'P0002 no such submission|P0002 no such submission', '25 an unknown id gives the same answers');
select is(pg_temp.review(pg_temp.fx('confidential-target'), 'approve') || '|'
          || pg_temp.review(pg_temp.fx('confidential-target'), 'reject'),
  'P0002 no such submission|P0002 no such submission',
  '26 a note in a collection the reviewer cannot read gives the same answers, although it is decided');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.review(pg_temp.fx('site-a-source'), 'approve'), 'ok',
  '27 a reviewer in Site A can read the source and approve the note');
reset role;

-- ---------------------------------------------------------------- 28-29 a superseded source
update public.source_versions set state = 'superseded' where id = 'e5370000-0000-4000-8000-000000000024';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.listed('review'), 'raised-above,superseded', '28 a superseded source does not hide the note');
select is(pg_temp.review(pg_temp.fx('superseded'), 'approve'), 'ok', '29 it does not block the approval');
reset role;

-- ---------------------------------------------------------------- 30 a repeated citation
-- The reviewer policy runs this check on every open note, and a note may repeat one source thousands of
-- times. The readability function is replaced by one that counts its calls, until the rollback.
create temporary sequence readable_calls;
create or replace function public.source_version_is_readable(p_source_version_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select nextval('pg_temp.readable_calls') > 0
$$;
select is(public.cited_sources_are_readable(
            array_fill('e5370000-0000-4000-8000-000000000023'::uuid, array[50])
            || array_fill('e5370000-0000-4000-8000-000000000024'::uuid, array[50]))::text
          || ' ' || (select last_value from readable_calls),
  'true 2', '30 two sources cited fifty times each are checked once each');

select * from finish();
rollback;
