-- #1133: the review card says that text may be missing when a number format's text, or the text of a merged Word
-- cell, was left out. Migration: supabase/migrations/20261229010000_number_format_text_note.sql. The other notes:
-- 173 and 214.
--
-- Seed people: a1 tenant admin (knowledge.admin). a2 contributor. Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(5);

create function pg_temp.vid(n int) returns uuid
language sql immutable as $fn$ select ('71000000-0000-4000-8000-0000002160' || lpad(n::text, 2, '0'))::uuid $fn$;

create function pg_temp.mk(n int, p_notes jsonb) returns void
language plpgsql as $fn$
declare
  v_source uuid := ('61000000-0000-4000-8000-0000002160' || lpad(n::text, 2, '0'))::uuid;
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
    values (v_source, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload',
            'synthetic-216-' || n, '00000000-0000-4000-8000-0000000000a2');
  insert into public.source_versions (
    id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
    object_ref, state, parser_generation, payload
  )
  select pg_temp.vid(n), c.organisation_id, v_source, c.id, 1, '00000000-0000-4000-8000-0000000000a2', c.data_class,
         md5('216-' || n) || md5('216-tail-' || n), 'knowledge/' || c.organisation_id || '/fixtures/216-' || n,
         'awaiting_review', 'v1', jsonb_build_object('filename', 'synthetic-' || n)
    from public.knowledge_collections c where c.id = '51000000-0000-4000-8000-000000000001';
  insert into public.extraction_artifacts (
    organisation_id, source_version_id, stage, parser_generation, index_generation, artifact_index,
    locator, body_text, notes, producer, data_class, fence
  )
  select v.organisation_id, v.id, 'extract', 'v1', 1, 0, '{"section": "1"}', 'synthetic text', p_notes, 'cloud_worker', v.data_class, 1
    from public.source_versions v where v.id = pg_temp.vid(n);
end;
$fn$;

select pg_temp.mk(1, '["number_format_unresolved"]');
select pg_temp.mk(2, '["number_format_text_dropped"]');
select pg_temp.mk(3, '["merged_cell_text_dropped"]');
select pg_temp.mk(4, '["equation_dropped"]');

create temporary table t_card (n int primary key, missing boolean, text_missing text) on commit drop;
grant all on t_card to authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
set local role authenticated;
insert into t_card
  select n, q.content_may_be_missing, q.text_missing
    from generate_series(1, 4) n
    join public.list_knowledge_review_queue_v5('11111111-1111-4111-8111-111111111111') q on q.source_version_id = pg_temp.vid(n);
reset role;

select is((select missing from t_card where n = 1), false, '1 control: a note that loses no text says nothing');
select is((select missing from t_card where n = 2), true, '2 a unit that was left out shows on the card');
select is((select missing from t_card where n = 3), true, '3 so does the text of a merged cell');
select is((select missing from t_card where n = 4), true, '4 control: an older note still does');
select is((select count(*)::int from t_card where text_missing is not null), 0,
  '5 neither is reported as cut text: the reader would show no cut');

select * from finish();
rollback;
