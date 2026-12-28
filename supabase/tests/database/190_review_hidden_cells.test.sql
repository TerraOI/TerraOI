-- #463 / ADR-0022: the review page says which text includes hidden spreadsheet cells. Slot 190.
-- Migration: supabase/migrations/20261227010000_review_hidden_cells.sql. The reader's text and paging: 124.
-- The queue's rows and order: 053 and 151.
--
-- Seed people: a1 tenant admin (knowledge.admin). a2 contributor. a3 suspended. b1 a reviewer of the other tenant.
-- Every fixture row is synthetic. Version ids are 71…1900NN.
begin;
create extension if not exists pgtap with schema extensions;

select plan(20);

create function pg_temp.vid(n int) returns uuid
language sql immutable as $fn$ select ('71000000-0000-4000-8000-0000001900' || lpad(n::text, 2, '0'))::uuid $fn$;

create function pg_temp.mk(n int) returns void
language plpgsql as $fn$
declare
  v_source uuid := ('61000000-0000-4000-8000-0000001900' || lpad(n::text, 2, '0'))::uuid;
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
    values (v_source, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload',
            'synthetic-190-' || n, '00000000-0000-4000-8000-0000000000a2');
  insert into public.source_versions (
    id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
    object_ref, state, parser_generation, payload, body_text, created_at
  )
  select pg_temp.vid(n), c.organisation_id, v_source, c.id, 1, '00000000-0000-4000-8000-0000000000a2', c.data_class,
         md5('190-' || n) || md5('190-tail-' || n), 'knowledge/' || c.organisation_id || '/fixtures/190-' || n,
         'awaiting_review', 'v1', jsonb_build_object('filename', 'synthetic-' || n),
         case when n = 6 then 'Stored with the version.' end,
         '2026-01-01T00:00:00Z'::timestamptz + make_interval(mins => n)
    from public.knowledge_collections c where c.id = '51000000-0000-4000-8000-000000000001';
end;
$fn$;

create function pg_temp.art(n int, p_index int, p_locator jsonb, p_generation text default 'v1',
  p_index_generation int default 1, p_stage text default 'extract')
returns void language sql as $fn$
  insert into public.extraction_artifacts (
    organisation_id, source_version_id, stage, parser_generation, index_generation, artifact_index,
    locator, body_text, notes, producer, data_class, fence
  )
  select v.organisation_id, v.id, p_stage, p_generation, p_index_generation, p_index, p_locator, 'Unit ' || p_index, '[]',
         'cloud_worker', v.data_class, 1
    from public.source_versions v where v.id = pg_temp.vid(n);
$fn$;

create function pg_temp.passage(n int, p_index int, p_locator jsonb) returns void language sql as $fn$
  insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select v.organisation_id, v.id, p_index, p_locator, 'Passage ' || p_index, v.data_class
    from public.source_versions v where v.id = pg_temp.vid(n);
$fn$;

-- includes_hidden for version n in the caller's queue, 'absent', or the SQLSTATE.
create function pg_temp.card(n int) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select q.includes_hidden::text into v_answer
    from public.list_knowledge_review_queue_v4('11111111-1111-4111-8111-111111111111') q
   where q.source_version_id = pg_temp.vid(n);
  return coalesce(v_answer, 'absent');
exception when others then
  return sqlstate::text;
end;
$fn$;

-- The unit indexes the reader marks on one reading page, 'none', 'absent', or the SQLSTATE.
create function pg_temp.marked(n int, p_page int default 0) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select case when count(*) = 0 then 'absent'
              else coalesce(string_agg(r.unit_index::text, ',' order by r.unit_index) filter (where r.includes_hidden), 'none') end
    into v_answer
    from public.read_knowledge_review_text_v2('11111111-1111-4111-8111-111111111111', pg_temp.vid(n), p_page) r;
  return v_answer;
exception when others then
  return sqlstate::text;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
select pg_temp.mk(n) from generate_series(1, 11) n;
-- 1: hidden and visible units. Artifact indexes have a gap, so unit_index is not artifact_index.
select pg_temp.art(1, 0, '{"table": "S!A2"}'), pg_temp.art(1, 4, '{"table": "S!A3:B3", "hidden": true}'),
       pg_temp.art(1, 5, '{"table": "S!A4"}'), pg_temp.art(1, 9, '{"hidden": true}');
-- 2: nothing hidden.
select pg_temp.art(2, 0, '{"table": "S!A2"}'), pg_temp.art(2, 1, '{"table": "S!A3", "hidden": false}');
-- 3: only an older parser's set was marked.
select pg_temp.art(3, 0, '{"table": "S!A2"}'), pg_temp.art(3, 0, '{"table": "S!A2", "hidden": true}', 'v0');
-- 4: passages only. 5: the extracted units are what is shown, so a mark on a passage does not count.
select pg_temp.passage(4, 0, '{}'), pg_temp.passage(4, 1, '{"hidden": true}');
select pg_temp.art(5, 0, '{}'), pg_temp.passage(5, 0, '{"hidden": true}');
-- 6: the version's own text. 7: no text at all.
-- 8: the hidden unit is on the second reading page.
select pg_temp.art(8, i, case when i = 13 then '{"hidden": true}' else '{}' end::jsonb) from generate_series(0, 14) i;
-- 9: a mark that is not a boolean still counts.
select pg_temp.art(9, 0, '{"hidden": "yes"}');
-- 10: extracted twice. Only the later set is shown, and its marks differ from the earlier set's.
select pg_temp.art(10, 0, '{"hidden": true}'), pg_temp.art(10, 1, '{}'),
       pg_temp.art(10, 0, '{}', 'v1', 2), pg_temp.art(10, 1, '{"hidden": true}', 'v1', 2);
-- 11: another stage's marks do not count.
select pg_temp.art(11, 0, '{}'), pg_temp.art(11, 0, '{"hidden": true}', 'v1', 1, 'index');

-- b1 may review in their own tenant, so nothing but the tenant keeps them out.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('32000000-0000-4000-8000-000000000190', '22222222-2222-4222-8222-222222222222', 'reviewer_190', 'Knowledge reviewer (190)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000190', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '32000000-0000-4000-8000-000000000190'
  from public.organisation_memberships m
 where m.organisation_id = '22222222-2222-4222-8222-222222222222'
   and m.user_id = '00000000-0000-4000-8000-0000000000b1';

create temp table t_out (case_name text, result text);
grant insert, select on t_out to authenticated;

set local request.jwt.claim.role = 'authenticated';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out select 'card_' || n, pg_temp.card(n) from generate_series(1, 11) n;
insert into t_out select 'text_' || n, pg_temp.marked(n) from generate_series(1, 11) n;
insert into t_out values ('text_8_next', pg_temp.marked(8, 1)), ('past_the_end', pg_temp.marked(1, 5));
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'v3', md5(string_agg(to_jsonb(q)::text, '~' order by q.ordinality))
  from public.list_knowledge_review_queue_v3('11111111-1111-4111-8111-111111111111') with ordinality q;
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'v4', md5(string_agg((to_jsonb(q) - 'includes_hidden')::text, '~' order by q.ordinality))
  from public.list_knowledge_review_queue_v4('11111111-1111-4111-8111-111111111111') with ordinality q;
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'read_v1', string_agg(md5(to_jsonb(r)::text), '~' order by n, r.ordinality)
  from generate_series(1, 11) n,
       public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111', pg_temp.vid(n), 0) with ordinality r;
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'read_v2', string_agg(md5((to_jsonb(r) - 'includes_hidden')::text), '~' order by n, r.ordinality)
  from generate_series(1, 11) n,
       public.read_knowledge_review_text_v2('11111111-1111-4111-8111-111111111111', pg_temp.vid(n), 0) with ordinality r;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('a2', pg_temp.card(1) || ' ' || pg_temp.marked(1));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values ('a3', pg_temp.card(1) || ' ' || pg_temp.marked(1));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values ('b1', pg_temp.card(1) || ' ' || pg_temp.marked(1));
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'b1_own', count(*)::text
  from public.read_knowledge_review_text_v2('22222222-2222-4222-8222-222222222222', pg_temp.vid(1), 0);
reset role;

create function pg_temp.got(p_case text) returns text
language sql as $fn$ select result from t_out where case_name = p_case $fn$;

select is(pg_temp.got('text_1'), '1,3', '1 each unit that includes a hidden cell is marked by its place in the text, and no other');
select is(pg_temp.got('card_1'), 'true', '2 the card of that document says so');
select is(pg_temp.got('text_2') || ' ' || pg_temp.got('card_2'), 'none false', '3 a document with no hidden cell is not marked');
select is(pg_temp.got('text_3') || ' ' || pg_temp.got('card_3'), 'none false', '4 the marks of an older extract set do not count');
select is(pg_temp.got('text_4') || ' ' || pg_temp.got('card_4'), '1 true', '5 passages are read when there is no extract set, with their marks');
select is(pg_temp.got('text_5') || ' ' || pg_temp.got('card_5'), 'none false', '6 the marks of passages do not count when there is an extract set');
select is(pg_temp.got('text_6') || ' ' || pg_temp.got('card_6'), 'none false', '7 the version''s own text has no cells');
select is(pg_temp.got('text_7') || ' ' || pg_temp.got('card_7'), 'none false', '8 a document with no text answers one unmarked row');
select is(pg_temp.got('text_8') || ' ' || pg_temp.got('text_8_next') || ' ' || pg_temp.got('card_8'), 'none 13 true',
  '9 the mark is on the reading page that has the cell, and the card counts every page');
select is(pg_temp.got('text_9') || ' ' || pg_temp.got('card_9'), '0 true', '10 a mark of an unexpected type is shown, not dropped');
select is(pg_temp.got('v4'), pg_temp.got('v3'), '11 the queue''s rows, their order and every other column are those of v3');
select is(pg_temp.got('read_v2'), pg_temp.got('read_v1'), '12 the reader''s rows, their order and every other column are those of v1');
select is(pg_temp.got('past_the_end'), '22023', '13 a reading page past the end is refused, as in v1');
select is(pg_temp.got('a2') || ' / ' || pg_temp.got('a3'), '42501 42501 / 28000 28000',
  '14 a member who may not review and a suspended one are refused by both');
select is(pg_temp.got('b1') || ' / ' || pg_temp.got('b1_own'), '28000 28000 / 0',
  '15 a reviewer of another tenant is refused, and finds nothing under their own');
select is(
  (select string_agg(r || ':' || has_function_privilege(r, f, 'execute'), ' ' order by f, r)
     from unnest(array['anon', 'authenticated', 'service_role']) r,
          unnest(array['public.list_knowledge_review_queue_v4(uuid)', 'public.read_knowledge_review_text_v2(uuid, uuid, integer)']) f),
  'anon:false authenticated:true service_role:false anon:false authenticated:true service_role:false',
  '16 only signed-in people can ask');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, 'public.review_hidden_units(uuid, uuid)', 'execute')),
  0, '17 nobody can call the helper directly: it checks no permission');
select is(
  (select string_agg(p.proname || ':' || p.prosecdef || ':' || array_to_string(p.proconfig, ','), ' ' order by p.proname)
     from pg_proc p where p.pronamespace = 'public'::regnamespace
      and p.proname in ('list_knowledge_review_queue_v4', 'read_knowledge_review_text_v2', 'review_hidden_units')),
  'list_knowledge_review_queue_v4:true:search_path=public, pg_temp read_knowledge_review_text_v2:true:search_path=public, pg_temp review_hidden_units:false:search_path=public, pg_temp',
  '18 the two reads run as their owner with a fixed search_path; the helper does not');

select is(pg_temp.got('text_10') || ' ' || pg_temp.got('card_10'), '1 true', '19 a document extracted twice shows the marks of the later set, in their own places');
select is(pg_temp.got('text_11') || ' ' || pg_temp.got('card_11'), 'none false', '20 the marks of another stage do not count');

select * from finish();
rollback;
