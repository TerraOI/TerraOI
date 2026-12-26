-- #971 / ADR-0022: the review queue says that text of a document is missing, by the full-text reader's rule.
-- Migration: supabase/migrations/20261226040000_review_missing_text.sql. The rule's own cases: 149. Rows and
-- order of the queue: 053 and 151.
--
-- Seed people: a1 tenant admin (knowledge.admin). a2 contributor. a3 suspended. Every fixture row is
-- synthetic. Version ids are 71…1730NN.
begin;
create extension if not exists pgtap with schema extensions;

select plan(17);

create function pg_temp.vid(n int) returns uuid
language sql immutable as $fn$ select ('71000000-0000-4000-8000-0000001730' || lpad(n::text, 2, '0'))::uuid $fn$;

create function pg_temp.mk(n int, p_kind text default 'upload') returns void
language plpgsql as $fn$
declare
  v_source uuid := ('61000000-0000-4000-8000-0000001730' || lpad(n::text, 2, '0'))::uuid;
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
    values (v_source, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', p_kind,
            'synthetic-173-' || n, '00000000-0000-4000-8000-0000000000a2');
  insert into public.source_versions (
    id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
    object_ref, state, parser_generation, payload, created_at
  )
  select pg_temp.vid(n), c.organisation_id, v_source, c.id, 1, '00000000-0000-4000-8000-0000000000a2', c.data_class,
         md5('173-' || n) || md5('173-tail-' || n), 'knowledge/' || c.organisation_id || '/fixtures/173-' || n,
         'awaiting_review', 'v1', jsonb_build_object('filename', 'synthetic-' || n),
         '2026-01-01T00:00:00Z'::timestamptz + make_interval(mins => n)
    from public.knowledge_collections c where c.id = '51000000-0000-4000-8000-000000000001';
end;
$fn$;

create function pg_temp.art(n int, p_index int, p_body text, p_notes jsonb default '[]', p_generation text default 'v1')
returns void language sql as $fn$
  insert into public.extraction_artifacts (
    organisation_id, source_version_id, stage, parser_generation, index_generation, artifact_index,
    locator, body_text, notes, producer, data_class, fence
  )
  select v.organisation_id, v.id, 'extract', p_generation, 1, p_index, jsonb_build_object('page', p_index + 1), p_body,
         p_notes, 'cloud_worker', v.data_class, 1
    from public.source_versions v where v.id = pg_temp.vid(n);
$fn$;

-- 'text_missing/content_may_be_missing' for version n in the caller's queue, 'absent', or the SQLSTATE.
create function pg_temp.card(n int) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select coalesce(q.text_missing, 'no') || '/' || q.content_may_be_missing into v_answer
    from public.list_knowledge_review_queue_v3('11111111-1111-4111-8111-111111111111') q
   where q.source_version_id = pg_temp.vid(n);
  return coalesce(v_answer, 'absent');
exception when others then
  return sqlstate::text;
end;
$fn$;

-- What the full-text reader says of the same version, in the card's words.
create function pg_temp.reader(n int) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_cuts jsonb;
begin
  perform public.clear_tenant_scope();
  select r.text_cuts into v_cuts
    from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111', pg_temp.vid(n), 0) r limit 1;
  return case when v_cuts @> '[{"certain": true}]' then 'certain' when v_cuts <> '[]' then 'possible' else 'no' end;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
select pg_temp.mk(n) from generate_series(1, 9) n;
-- 1: complete, with notes that lose nothing.
select pg_temp.art(1, 0, 'Page 1.', '["hidden_sheet_extracted_as_data", "ocr_low_confidence", "header_truncated"]');
-- 2: page 2 was cut, and page 3 is as long as the limit with no note.
select pg_temp.art(2, 0, 'Page 1.');
select pg_temp.art(2, 1, repeat('x', 100000), '["body_text_truncated"]');
select pg_temp.art(2, 2, repeat('x', 100000));
-- 3: lost text with no page. 4: at the limit with no note. 5: not read to its end.
select pg_temp.art(3, 0, 'Page 1.', '["text_budget_exceeded"]');
select pg_temp.art(4, 0, repeat('x', 100000));
select pg_temp.art(5, 0, 'Cell.', '["scan_cap_reached"]');
-- 6: complete; an older parser's set lost text and left content out.
select pg_temp.art(6, 0, 'Page 1.');
select pg_temp.art(6, 0, 'Older.', '["text_budget_exceeded", "sheet_part_refused"]', 'v0');
-- 7: an uploaded file with passages only.
insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select v.organisation_id, v.id, 0, '{}', 'Passage.', v.data_class from public.source_versions v where v.id = pg_temp.vid(7);
-- 8: cut, and content was left out too. 9: 99,998 characters of two bytes each are not at the limit.
select pg_temp.art(8, 0, 'Cell.', '["cell_cap_reached", "chartsheet_skipped"]');
select pg_temp.art(9, 0, repeat('é', 99998));

-- 10: a note, which is never extracted.
select pg_temp.mk(10, 'note');
insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select v.organisation_id, v.id, 0, '{}', 'Passage.', v.data_class from public.source_versions v where v.id = pg_temp.vid(10);

-- 21 on: one document for each other note that can mean content was left out, on its second unit.
create temp table t_note as
  select 20 + o::int as n, note from unnest(array[
    'text_outside_paragraph_dropped', 'alternate_content_text_differs', 'cdata_cap_reached', 'unclosed_element',
    'unreadable_cell_ref', 'shared_string_missing', 'formula_error_cell', 'sheet_part_refused', 'sheet_part_missing',
    'chartsheet_skipped', 'dialogsheet_skipped', 'non_worksheet_sheet_skipped'
  ]) with ordinality as u(note, o);
select pg_temp.mk(n), pg_temp.art(n, 0, 'Unit 1.'), pg_temp.art(n, 1, 'Unit 2.', jsonb_build_array(note)) from t_note;

create temp table t_out (case_name text, result text);
grant select on t_note to authenticated;
grant insert, select on t_out to authenticated;

set local request.jwt.claim.role = 'authenticated';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out select 'card_' || n, pg_temp.card(n) from generate_series(1, 10) n;
insert into t_out select 'note_' || note, pg_temp.card(n) from t_note;
insert into t_out select 'reader_' || n, pg_temp.reader(n) from generate_series(1, 10) n;
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'v2', md5(string_agg(to_jsonb(q)::text, '~' order by q.ordinality))
  from public.list_knowledge_review_queue_v2('11111111-1111-4111-8111-111111111111') with ordinality q;
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'v3', md5(string_agg((to_jsonb(q) - 'text_missing' - 'content_may_be_missing')::text, '~' order by q.ordinality))
  from public.list_knowledge_review_queue_v3('11111111-1111-4111-8111-111111111111') with ordinality q;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('a2', pg_temp.card(2));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values ('a3', pg_temp.card(2));
reset role;

create function pg_temp.got(p_case text) returns text
language sql as $fn$ select result from t_out where case_name = p_case $fn$;

select is(pg_temp.got('card_1'), 'no/false', '1 a complete document says nothing, whatever harmless notes it has');
select is(pg_temp.got('card_2'), 'certain/false', '2 a page that was cut: text is missing, also when another page is only in doubt');
select is(pg_temp.got('card_3'), 'certain/false', '3 text lost with no page recorded is missing too');
select is(pg_temp.got('card_4'), 'possible/false', '4 a unit at the storage limit with no note may be cut');
select is(pg_temp.got('card_5'), 'possible/false', '5 a workbook that was not read to its end may be cut');
select is(pg_temp.got('card_6'), 'no/false', '6 the notes of an older extract set do not count');
select is(pg_temp.got('card_7'), 'possible/false', '7 a file whose extracted units are gone may be cut');
select is(pg_temp.got('card_8'), 'certain/true', '8 both are reported when both happened');
select is(pg_temp.got('card_9'), 'no/false', '9 the limit counts characters, not bytes');
select is(pg_temp.got('card_10'), 'no/false', '10 a note was never extracted, so nothing was cut');
select is(
  (select string_agg(o.case_name || '=' || o.result, ' ') from t_out o where o.case_name like 'note\_%' and o.result <> 'no/true'),
  null, '11 every other note that can mean lost content gives the general flag, and not the text flag');
select is((select count(*)::int from t_out where case_name like 'note\_%'), 12, '12 (control) twelve notes were asked about');
select is(
  (select string_agg(n || ': card ' || split_part(pg_temp.got('card_' || n), '/', 1) || ', reader ' || pg_temp.got('reader_' || n), '; ')
     from generate_series(1, 10) n where split_part(pg_temp.got('card_' || n), '/', 1) <> pg_temp.got('reader_' || n)),
  null, '13 the card and the full-text reader agree on every document');
select is(pg_temp.got('v3'), pg_temp.got('v2'), '14 the rows, their order and every other column are those of v2');
select is(pg_temp.got('a2') || ' ' || pg_temp.got('a3'), '42501 28000',
  '15 a member who may not review and a suspended one are refused, as before');
select is(
  (select string_agg(r || ':' || has_function_privilege(r, 'public.list_knowledge_review_queue_v3(uuid)', 'execute'), ' ' order by r)
     from unnest(array['anon', 'authenticated', 'service_role']) r),
  'anon:false authenticated:true service_role:false', '16 only signed-in people can ask');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r,
          unnest(array['public.review_text_source(uuid, uuid)', 'public.review_text_cuts(uuid, uuid)']) f
    where has_function_privilege(r, f, 'execute')),
  0, '17 nobody can call the two helpers directly: they check no permission');

select * from finish();
rollback;
