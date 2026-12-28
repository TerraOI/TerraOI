-- T-114: Recall@10 of the word search, measured on a real database (plan §8.3).
-- GENERATED from evals/retrieval/recall-suite.template.sql. Do not edit it in supabase/tests/database/.
--
-- What it measures: for each answerable draft question, the share of the passages it must cite that
-- search_corpus_v1 returns among its first ten. Same rule as src/platform/retrieval/recall.ts.
-- What it does not measure:
--   * Vector search. No embedding model is called here, so this is the `lexical_only` lane alone.
--   * Real documents. Every document is invented, and the questions were drafted beside them, so they share
--     words. The corpus is small: 183 passages, of which 106 are blank pages, so ten results are about a
--     quarter of the text of one expert. Read the number as a floor that must not drop, not as proof that a
--     real corpus reaches 85%.
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

create temp table recall_document (name text primary key, service text, data_class text, project text, passages jsonb);
create temp table recall_question (case_id text primary key, service text, question text, expected text[]);

insert into recall_document values
-- @documents
;

insert into recall_question values
-- @questions
;

-- ---------------------------------------------------------------- the corpus, readable by company1's owner
create function pg_temp.recall_id(p_name text) returns uuid
language sql immutable as $$ select md5('recall:' || p_name)::uuid $$;
-- The search breaks ties by passage id. Cited passages get the ids that sort last, so they lose every tie to
-- another passage: the figures are the worst case and do not depend on luck.
create function pg_temp.passage_id(p_name text) returns uuid
language sql stable as $$
  select overlay(md5('recall:' || p_name)
                 placing case when exists (select 1 from recall_question where p_name = any (expected)) then 'f' else '0' end
                 from 1 for 1)::uuid
$$;

insert into public.projects (id, organisation_id, key, name, visibility)
select distinct pg_temp.recall_id(project), '11111111-1111-4111-8111-111111111111'::uuid, project, project, 'project'
  from recall_document where project is not null;
insert into public.project_memberships (organisation_id, project_id, user_id)
select distinct '11111111-1111-4111-8111-111111111111'::uuid, pg_temp.recall_id(project), '00000000-0000-4000-8000-0000000000a1'::uuid
  from recall_document where project is not null;
insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class)
select pg_temp.recall_id('collection ' || name), '11111111-1111-4111-8111-111111111111', lower(name), service,
       case when project is not null then pg_temp.recall_id(project) end, name, data_class
  from recall_document;
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
select pg_temp.recall_id('source ' || name), '11111111-1111-4111-8111-111111111111', pg_temp.recall_id('collection ' || name),
       'upload', name, '00000000-0000-4000-8000-0000000000a1'
  from recall_document;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, body_text, published_at)
select pg_temp.recall_id('version ' || name), '11111111-1111-4111-8111-111111111111', pg_temp.recall_id('source ' || name),
       pg_temp.recall_id('collection ' || name), 1, '00000000-0000-4000-8000-0000000000a1', data_class,
       md5(name) || md5(name || ' tail'),
       'knowledge/11111111-1111-4111-8111-111111111111/' || pg_temp.recall_id('source ' || name) || '/v1.pdf',
       'published', 'v1', 'synthetic', now()
  from recall_document;
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select pg_temp.passage_id(d.name || '#' || (p.ordinality - 1)), '11111111-1111-4111-8111-111111111111', pg_temp.recall_id('version ' || d.name),
       p.ordinality::int - 1, '{}', p.value, d.data_class
  from recall_document d cross join jsonb_array_elements_text(d.passages) with ordinality p(value, ordinality);

-- ---------------------------------------------------------------- ask every question as that person
grant select on recall_document, recall_question to authenticated;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
set local role authenticated;

create temp table recall_found as
select q.case_id, q.service, r.o_chunk_id as chunk_id, r.o_rank as found_rank, r.o_service_key as found_service, r.o_lane as lane
  from recall_question q
 cross join lateral public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[q.service], null, null,
                                            q.question, null, null, null, null, 10) r
 where r.o_chunk_id is not null;

create temp table recall_score as
select q.case_id, q.service,
       (select count(*) from unnest(q.expected) e
         where exists (select 1 from recall_found f where f.case_id = q.case_id and f.chunk_id = pg_temp.passage_id(e)))::numeric
         / cardinality(q.expected) as recall,
       exists (select 1 from recall_found f join unnest(q.expected) e on f.chunk_id = pg_temp.passage_id(e)
                where f.case_id = q.case_id and f.found_rank = 1) as first_is_right
  from recall_question q;

-- ---------------------------------------------------------------- the measurement
select is(
  (select count(*)::int from public.knowledge_chunks c
    where c.id in (select pg_temp.passage_id(d.name || '#' || k) from recall_document d cross join generate_series(0, jsonb_array_length(d.passages) - 1) k)),
  (select count(*)::int from recall_document d cross join generate_series(0, jsonb_array_length(d.passages) - 1) k),
  '1 the asker can read every passage, so a miss below is a miss of the search');

-- The baseline itself. A better or worse search fails here and prints its new figures: put them in this
-- line and in docs/tasks/T-114-search-corpus.md, with the reason.
select is(
  (select string_agg(service || ': ' || n || ' questions, recall ' || recall || ', first result right ' || first_right, '; ' order by service)
     from (select service, count(*) as n, round(avg(recall), 4) as recall, count(*) filter (where first_is_right) as first_right from recall_score group by service) s),
  'gpr: 27 questions, recall 0.9259, first result right 26; uav-compliance: 26 questions, recall 0.9808, first result right 23',
  '2 Recall@10 of the word search per expert is the recorded baseline');

select is_empty(
  $$ select service, round(avg(recall), 4) from recall_score group by service having avg(recall) < 0.85 $$,
  '3 each expert is at or over the 85% of plan §14.1 on this synthetic corpus');

select is(
  (select string_agg(case_id, ' ' order by case_id) from recall_score where recall < 1),
  'GPR-E005 GPR-E020 GPR-E027 UAV-E021',
  '4 the questions that miss a passage are the known ones');

-- A measurement that cannot fail proves nothing: with the answers of another question, recall must collapse.
select ok(
  (with shifted as (
     select case_id, lead(expected, 9, null) over w as later, first_value(expected) over w as first_one
       from recall_question window w as (partition by service order by case_id
                                         rows between unbounded preceding and unbounded following))
   select avg((select count(*) from unnest(coalesce(s.later, s.first_one)) e
                where exists (select 1 from recall_found f where f.case_id = s.case_id and f.chunk_id = pg_temp.passage_id(e)))::numeric
              / cardinality(coalesce(s.later, s.first_one))) from shifted s) < 0.5,
  '5 scored against the answers of other questions, recall is under one half');

select is_empty(
  $$ select case_id, found_service, lane from recall_found where found_service <> service or lane <> 'lexical' $$,
  '6 every result is from the expert''s own service, and from the word search alone');

-- ---------------------------------------------------------------- the same questions from another tenant
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select set_config('app.organisation_id', '', true);
set local role authenticated;
select is_empty(
  $$ select q.case_id from recall_question q
      cross join lateral public.search_corpus_v1('22222222-2222-4222-8222-222222222222', array[q.service], null, null,
                                                 q.question, null, null, null, null, 10) r
      where r.o_chunk_id in (select pg_temp.passage_id(d.name || '#' || k)
                               from recall_document d cross join generate_series(0, jsonb_array_length(d.passages) - 1) k) $$,
  '7 company2 gets none of these passages for the same questions');

select * from finish();
rollback;
