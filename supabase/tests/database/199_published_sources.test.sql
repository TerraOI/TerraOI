-- #708, T-217 PR-4: the published documents whose authority a reviewer may change. Slot 199.
-- Migrations: 20261228030000_published_sources.sql, and 20261228060000_published_sources_v2.sql (#865), which adds
-- the document's id for a revoke. The rows are read through v2, which calls v1. The write: 193. The choices: 198.
begin;
create extension if not exists pgtap with schema extensions;

select plan(21);

-- ---------------------------------------------------------------- helpers
-- One call as one signed-in person: 'true' or 'false' (did the value change), or SQLSTATE and DETAIL.
create function pg_temp.set_as(p_user text, p_version uuid, p_authority text,
  p_organisation_id uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $fn$
declare
  v_detail text;
  v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    v_result := public.set_source_authority_v1(p_organisation_id, p_version, p_authority)::text;
  exception when others then
    get stacked diagnostics v_detail = pg_exception_detail;
    v_result := btrim(sqlstate || ' ' || coalesce(v_detail, ''));
  end;
  reset role;
  return v_result;
end;
$fn$;

-- Source 61…<n> and its awaiting version 71…<n>, with one passage.
create function pg_temp.mk(p_n text, p_collection text, p_kind text, p_uploader text, p_class text) returns void
language plpgsql as $fn$
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  values (('61000000-0000-4000-8000-0000000199' || p_n)::uuid, '11111111-1111-4111-8111-111111111111',
          p_collection::uuid, p_kind, case when p_kind = 'note' then null else 'synthetic-199-' || p_n end,
          ('00000000-0000-4000-8000-0000000000' || p_uploader)::uuid);
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
    data_class, content_hash, object_ref, state, parser_generation, body_text, payload)
  values (('71000000-0000-4000-8000-0000000199' || p_n)::uuid, '11111111-1111-4111-8111-111111111111',
          ('61000000-0000-4000-8000-0000000199' || p_n)::uuid, p_collection::uuid, 1,
          ('00000000-0000-4000-8000-0000000000' || p_uploader)::uuid, p_class,
          md5('t217c-' || p_n) || md5('t217c-tail-' || p_n),
          'knowledge/11111111-1111-4111-8111-111111111111/t217c-' || p_n || '/v1.pdf',
          'awaiting_review', 'v1', 'Synthetic authority fixture ' || p_n,
          case when p_kind = 'upload' then jsonb_build_object('filename', 'synthetic-' || p_n || '.pdf') else '{}' end);
  insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count)
  values ('11111111-1111-4111-8111-111111111111', ('71000000-0000-4000-8000-0000000199' || p_n)::uuid, 0,
          '{"page": 1}', 'Synthetic authority passage ' || p_n, p_class, 5);
end;
$fn$;



create function pg_temp.vid(p_n text) returns uuid
language sql immutable as $fn$ select ('71000000-0000-4000-8000-0000000199' || p_n)::uuid $fn$;

-- This suite's rows on one page for one person, as 'last two digits:column', or the SQLSTATE.
create function pg_temp.page(p_user text, p_column text, p_before uuid default null,
  p_organisation_id uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $fn$
declare v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    select coalesce(string_agg(right(q.source_version_id::text, 2) || ':' || coalesce(to_jsonb(q) ->> p_column, 'null'), ' ' order by q.ordinality), 'none')
      into v_result
      from public.list_published_sources_v2(p_organisation_id, p_before) with ordinality q
     where q.source_version_id::text like '71000000-0000-4000-8000-0000000199%';
  exception when others then
    v_result := sqlstate;
  end;
  reset role;
  return v_result;
end;
$fn$;

-- A revoke of one version's document by one person, with the id that a reviewer's list gives.
create function pg_temp.revoke_listed(p_user text, p_n text) returns text
language plpgsql as $fn$
declare
  v_source uuid := split_part(pg_temp.page('a1', 'source_id', pg_temp.vid('02')), p_n || ':', 2)::uuid;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    perform public.revoke_source_v1('11111111-1111-4111-8111-111111111111', v_source);
  exception when others then
    reset role;
    return sqlstate;
  end;
  reset role;
  return 'done';
end;
$fn$;

-- ---------------------------------------------------------------- people, collections and versions
-- …a1 is the admin, …a2 a member who may only capture, …a4 a reviewer outside project Site A.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000001991', '11111111-1111-4111-8111-111111111111', 'capture_199', 'Capture only (199)'),
  ('31000000-0000-4000-8000-000000001992', '11111111-1111-4111-8111-111111111111', 'reviewer_199', 'Reviewer (199)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000001991', 'knowledge.write', 'write'),
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000001992', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, r.role_id
  from public.organisation_memberships m
  join (values ('00000000-0000-4000-8000-0000000000a2'::uuid, '31000000-0000-4000-8000-000000001991'::uuid),
               ('00000000-0000-4000-8000-0000000000a4'::uuid, '31000000-0000-4000-8000-000000001992'::uuid)) r(user_id, role_id)
    on r.user_id = m.user_id
 where m.organisation_id = '11111111-1111-4111-8111-111111111111';
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a4';
insert into public.knowledge_collections
  (id, organisation_id, key, service_key, project_id, name, data_class, auto_publish, review_independent) values
  ('51000000-0000-4000-8000-000000001991', '11111111-1111-4111-8111-111111111111', 'uav-199', 'uav-compliance', null, 'UAV 199', 'internal', false, false),
  ('51000000-0000-4000-8000-000000001992', '11111111-1111-4111-8111-111111111111', 'gpr-199', 'gpr', null, 'GPR 199', 'internal', false, false),
  ('51000000-0000-4000-8000-000000001993', '11111111-1111-4111-8111-111111111111', 'indep-199', 'gpr', null, 'Independent 199', 'internal', false, true);



select pg_temp.mk('01', '51000000-0000-4000-8000-000000001991', 'upload', 'a2', 'internal');
select pg_temp.mk('02', '51000000-0000-4000-8000-000000001991', 'upload', 'a4', 'internal');
select pg_temp.mk('03', '51000000-0000-4000-8000-000000001991', 'note', 'a2', 'internal');
select pg_temp.mk('04', '51000000-0000-4000-8000-000000001993', 'upload', 'a4', 'internal');
select pg_temp.mk('05', '51000000-0000-4000-8000-000000000002', 'upload', 'a1', 'client_confidential');
select pg_temp.mk('06', '51000000-0000-4000-8000-000000001991', 'upload', 'a2', 'internal');
select pg_temp.mk('07', '51000000-0000-4000-8000-000000001991', 'upload', 'a2', 'internal');
-- 06 still waits, and the source of 07 is revoked below. 02 and 03 were published in the same moment.
update public.source_versions v
   set state = 'published', published_at = now() + make_interval(mins => p.minute)
  from (values ('01', 1), ('02', 2), ('03', 2), ('04', 4), ('05', 5), ('07', 7)) p(n, minute)
 where v.id = pg_temp.vid(p.n);
update public.knowledge_sources s set current_version_id = v.id
  from public.source_versions v
 where v.source_id = s.id and v.state = 'published' and v.id::text like '71000000-0000-4000-8000-0000000199%';
update public.knowledge_sources set lifecycle_state = 'revoked', revoked_at = now()
 where id = '61000000-0000-4000-8000-000000019907';

-- ---------------------------------------------------------------- 1-6 the rows
select is(pg_temp.page('a1', 'authority'), '05:unclassified 04:unclassified 03:unclassified 02:unclassified 01:unclassified',
  '1 the published versions, newest first, without one that waits or whose source is revoked');
select is(pg_temp.page('a4', 'kind'), '04:upload 03:note 02:upload 01:upload',
  '2 a reviewer outside the project does not see its document');
select is(pg_temp.page('a1', 'filename', pg_temp.vid('02')), '01:synthetic-01.pdf', '3 the next page starts after the version named');
select is(pg_temp.page('a1', 'excerpt', pg_temp.vid('03')), '02:Synthetic authority passage 02 01:Synthetic authority passage 01',
  '4 two versions published in the same moment are neither skipped nor repeated');
select is(pg_temp.page('a1', 'kind', '71000000-0000-4000-8000-0000000199ff'), 'none', '5 an unknown place in the list gives an empty page');
select is(pg_temp.page('a1', 'collection_name', pg_temp.vid('07')),
  '05:' || (select name from public.knowledge_collections where id = '51000000-0000-4000-8000-000000000002') || ' 04:Independent 199 03:UAV 199 02:UAV 199 01:UAV 199',
  '6 a place whose version is no longer listed still works');

-- ---------------------------------------------------------------- 7-9 the choices and the change
select is(pg_temp.page('a4', 'authority_choices'),
  '04:[] 03:["unclassified", "field_note"] 02:["unclassified", "vendor_manual", "field_note"] 01:["unclassified", "company_procedure", "client_specification", "vendor_manual", "field_note", "regulation"]',
  '7 each version offers what this reviewer may set');
select is(pg_temp.set_as('a4', pg_temp.vid('01'), 'regulation') || ' ' || pg_temp.page('a1', 'authority', pg_temp.vid('02')),
  'true 01:regulation', '8 a change shows on the next read');
select is((select count(*)::int from public.source_authority_changes where source_version_id = pg_temp.vid('01')), 1, '9 …and left one record');

-- ---------------------------------------------------------------- 10-12 who may read
select is(pg_temp.page('a2', 'kind') || ' ' || pg_temp.page('a3', 'kind') || ' ' || pg_temp.page('b1', 'kind'), '42501 28000 28000',
  '10 a member who may not review, a suspended one and another tenant''s person are refused');
insert into public.role_permissions (organisation_id, role_id, area, level)
select m.organisation_id, mr.role_id, 'knowledge.review', 'write'
  from public.organisation_memberships m
  join public.membership_roles mr on mr.membership_id = m.id and mr.organisation_id = m.organisation_id
 where m.user_id = '00000000-0000-4000-8000-0000000000b1' and m.organisation_id = '22222222-2222-4222-8222-222222222222'
 limit 1
on conflict do nothing;
select is(pg_temp.page('b1', 'kind', null, '22222222-2222-4222-8222-222222222222'), 'none',
  '11 a reviewer of another tenant finds none of them under their own');
-- Their own document is older than version 04, so using that version's date would list it.
insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class, auto_publish, review_independent)
values ('51000000-0000-4000-8000-000000001994', '22222222-2222-4222-8222-222222222222', 'own-199', 'gpr', null, 'Own 199', 'internal', false, false);
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
values ('61000000-0000-4000-8000-000000019909', '22222222-2222-4222-8222-222222222222', '51000000-0000-4000-8000-000000001994',
        'upload', 'synthetic-199-09', '00000000-0000-4000-8000-0000000000b1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation, body_text, published_at)
values (pg_temp.vid('09'), '22222222-2222-4222-8222-222222222222', '61000000-0000-4000-8000-000000019909',
        '51000000-0000-4000-8000-000000001994', 1, '00000000-0000-4000-8000-0000000000b1', 'internal',
        md5('t217c-09') || md5('t217c-tail-09'), 'knowledge/22222222-2222-4222-8222-222222222222/t217c-09/v1.pdf',
        'published', 'v1', 'Synthetic', now());
update public.knowledge_sources set current_version_id = pg_temp.vid('09') where id = '61000000-0000-4000-8000-000000019909';
select is(pg_temp.page('b1', 'kind', null, '22222222-2222-4222-8222-222222222222') || ' / '
       || pg_temp.page('b1', 'kind', pg_temp.vid('04'), '22222222-2222-4222-8222-222222222222'), '09:upload / none',
  '12 …nor learns anything by naming one as the place in the list: that gives an empty page');

-- ---------------------------------------------------------------- 13-15 the page size
select pg_temp.mk(n::text, '51000000-0000-4000-8000-000000001991', 'upload', 'a2', 'internal') from generate_series(10, 60) n;
update public.source_versions set state = 'published', published_at = now() + interval '1 day' + make_interval(mins => right(id::text, 2)::int)
 where id::text ~ '0000000199[1-6][0-9]$';
update public.knowledge_sources s set current_version_id = v.id
  from public.source_versions v where v.source_id = s.id and v.id::text ~ '0000000199[1-6][0-9]$';
select is(array_length(string_to_array(pg_temp.page('a1', 'has_more'), ' '), 1) || ' ' || split_part(pg_temp.page('a1', 'has_more'), ' ', 50),
  '50 11:true', '13 a page has 50 rows and says that there are more');
select is(split_part(pg_temp.page('a1', 'has_more', pg_temp.vid('11')), ' ', 1), '10:false', '14 the next page starts with the row after it');
select is(array_length(string_to_array(pg_temp.page('a1', 'has_more', pg_temp.vid('11')), ' '), 1), 6, '15 …and holds the rest');

-- ---------------------------------------------------------------- 16-17 privileges
select is(
  (select string_agg(r || ':' || has_function_privilege(r, 'public.list_published_sources_v1(uuid, uuid)', 'execute'), ' ' order by r)
     from unnest(array['anon', 'authenticated', 'service_role']) r),
  'anon:false authenticated:true service_role:false', '16 only signed-in people can ask');
select is(
  (select p.prosecdef || ':' || array_to_string(p.proconfig, ',') from pg_proc p
    where p.oid = 'public.list_published_sources_v1(uuid, uuid)'::regprocedure),
  'true:search_path=public, pg_temp', '17 the read runs as its owner with a fixed search_path');

-- ---------------------------------------------------------------- 18-21 the document's id, and a revoke with it
select is(pg_temp.page('a4', 'source_id', pg_temp.vid('02')), '01:61000000-0000-4000-8000-000000019901', '18 each row names its document');
select is(pg_temp.revoke_listed('a2', '01') || ' ' || pg_temp.page('a1', 'kind', pg_temp.vid('02')), '42501 01:upload',
  '19 a member who may not review cannot revoke it, and it stays listed');
select is(pg_temp.revoke_listed('a4', '01') || ' ' || pg_temp.page('a1', 'kind', pg_temp.vid('02')), 'done none',
  '20 a reviewer revokes a document with the id from the list, and it leaves the list');
select is(
  (select string_agg(has_function_privilege(r, 'public.list_published_sources_v2(uuid, uuid)', 'execute')::text, ' ' order by r)
     from unnest(array['anon', 'authenticated', 'service_role']) r)
  || (select ' ' || p.prosecdef || ' ' || array_to_string(p.proconfig, ',') from pg_proc p
       where p.oid = 'public.list_published_sources_v2(uuid, uuid)'::regprocedure),
  'false true false true search_path=public, pg_temp', '21 v2 has the privileges and the search_path of v1');

select * from finish();
rollback;
