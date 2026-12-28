-- T-312 (#603, owner decision 2026-12-24): every eval result carries a data class.
-- Migration: 20261228070000_eval_result_class.sql. Slot 203. Written first.
-- a1 is in Site A and a2 is not; both hold evals.review. b1 is company2's reviewer. All text is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(24);

-- ---------------------------------------------------------------- helpers
create function pg_temp.k(p_case integer) returns uuid language sql immutable as $$
  select ('c2030000-0000-4000-8000-' || lpad(p_case::text, 12, '0'))::uuid;
$$;
create function pg_temp.cite(p_version integer, p_chunk integer, p_more jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select jsonb_build_object('kind', 'chunk',
    'sourceVersionId', '72030000-0000-4000-8000-00000000000' || p_version,
    'chunkId', '82030000-0000-4000-8000-00000000000' || p_chunk,
    'span', '{"startChar": 0, "endChar": 9}'::jsonb) || p_more;
$$;
-- Records one result as this user. Returns the class it was stored with, or everything the caller sees of the error.
create function pg_temp.class_of(p_more jsonb, p_case integer default 1, p_user text default 'a1', p_run jsonb default '{}'::jsonb)
returns text language plpgsql as $$
declare
  v_run uuid; v text; v_message text; v_detail text; v_hint text;
begin
  begin
    perform set_config('role', 'authenticated', true);
    perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
    perform set_config('request.jwt.claim.role', 'authenticated', true);
    v_run := public.record_eval_run_v1('11111111-1111-4111-8111-111111111111', jsonb_build_object(
      'expert_key', 'pub203-expert', 'expert_version', '1.0.0', 'corpus_generation', 'synth-corpus-203',
      'status', 'completed') || p_run,
      jsonb_build_array(jsonb_build_object('case_id', pg_temp.k(p_case), 'score', 1) || p_more));
    perform set_config('role', 'postgres', true);
    select r.data_class into v from public.eval_results r where r.run_id = v_run;
  exception when others then
    get stacked diagnostics v_message = message_text, v_detail = pg_exception_detail, v_hint = pg_exception_hint;
    v := concat_ws('|', sqlstate, v_message, nullif(v_detail, ''), nullif(v_hint, ''));
  end;
  perform set_config('role', 'postgres', true);
  return v;
end;
$$;
create function pg_temp.cites(p_evidence jsonb, p_user text default 'a1') returns text language sql as $$
  select pg_temp.class_of(jsonb_build_object('evidence', jsonb_build_array(p_evidence)), 1, p_user);
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
-- Version 1: public, with a public passage 1 and an internal passage 2. Version 2 and its
-- passage 3 are internal. Version 3 is confidential and in Site A, with passage 4. Version 4 is company2's, with passage 5.
insert into public.knowledge_collections (id, organisation_id, key, name, service_key, project_id, data_class)
select '52030000-0000-4000-8000-000000000002', organisation_id, 'synthetic-203', 'Synthetic 203 company2', service_key, null, data_class
  from public.knowledge_collections where organisation_id = '22222222-2222-4222-8222-222222222222' limit 1;
create temporary table t_source (n integer, org uuid, collection uuid, class text) on commit drop;
insert into t_source values
  (1, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'public'),
  (2, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'internal'),
  (3, '11111111-1111-4111-8111-111111111111',
   (select collection_id from public.source_versions where id = '71000000-0000-4000-8000-000000000002'), 'client_confidential'),
  (4, '22222222-2222-4222-8222-222222222222', '52030000-0000-4000-8000-000000000002', 'internal');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
select ('62030000-0000-4000-8000-00000000000' || n)::uuid, org, collection, 'upload', 'synthetic-203-' || n,
       '00000000-0000-4000-8000-0000000000a1' from t_source;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at)
select ('72030000-0000-4000-8000-00000000000' || n)::uuid, org, ('62030000-0000-4000-8000-00000000000' || n)::uuid,
       collection, 1, '00000000-0000-4000-8000-0000000000a1', class, repeat('203' || n, 16),
       'knowledge/synthetic-203/' || n, 'published', 'v1', now() from t_source;
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select ('82030000-0000-4000-8000-00000000000' || c.n)::uuid, s.org, ('72030000-0000-4000-8000-00000000000' || c.version)::uuid,
       c.n, '{"page": 1}', 'Synthetic 203 passage.', c.class
  from (values (1, 1, 'public'), (2, 1, 'internal'), (3, 2, 'internal'), (4, 3, 'client_confidential'), (5, 4, 'internal'))
       as c(n, version, class)
  join t_source s on s.n = c.version;

insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
select pg_temp.k(i), '11111111-1111-4111-8111-111111111111', 'T203-' || i, 'pub203-expert', 'approved', 'expert_written',
       'needs_clarification', 'Synthetic class question ' || i || '.', case i when 1 then 'public' else 'internal' end,
       '{"citationRequired": false, "expectedEvidence": []}', '00000000-0000-4000-8000-0000000000a1', 'builder-agent',
       '2026-12-28', '00000000-0000-4000-8000-0000000000a2', now()
  from generate_series(1, 2) as i;

-- ---------------------------------------------------------------- 1-5 the case and the caller
select is(
  (select a.attnotnull from pg_attribute a where a.attrelid = 'public.eval_results'::regclass and a.attname = 'data_class'),
  true, '1 every result has a class');
select is(array[pg_temp.class_of('{}', 1), pg_temp.class_of('{}', 2)], array['public', 'internal'],
  '2 a result takes the class of its case');
select is(pg_temp.class_of('{"data_class": "public"}', 2), 'internal', '3 a lower stated class is ignored');
select is(pg_temp.class_of('{"data_class": "client_confidential"}', 2), 'client_confidential', '4 a higher stated class counts');
select is(pg_temp.class_of('{"data_class": "secret"}'), '22023|eval result data_class is not a data class',
  '5 a stated class that is none is refused');

-- ---------------------------------------------------------------- 6-10 the passages cited
select is(pg_temp.cites(pg_temp.cite(1, 1)), 'public', '6 evidence of the same class changes nothing');
select is(pg_temp.cites(pg_temp.cite(1, 2)), 'internal', '7 a passage of a higher class raises the result');
update public.source_versions set data_class = 'client_confidential' where id = '72030000-0000-4000-8000-000000000002';
select is(pg_temp.cites(pg_temp.cite(2, 3)), 'client_confidential', '8 so does a version raised above its passage');
select is(pg_temp.class_of(jsonb_build_object('evidence', jsonb_build_array(pg_temp.cite(3, 4), pg_temp.cite(1, 1)))),
  'client_confidential', '9 the highest of several counts, wherever it stands');
select is(pg_temp.class_of(jsonb_build_object('data_class', 'public', 'evidence', jsonb_build_array(pg_temp.cite(1, 2)))),
  'internal', '10 a stated class cannot lower the class of the evidence');

-- ---------------------------------------------------------------- 11-17 what evidence may hold
select is(pg_temp.cites(pg_temp.cite(1, 1, '{"quotedText": "SYNTHMARK203"}')),
  '22023|eval result evidence must say only where a passage is', '11 quoted text is refused, and not repeated');
select is(
  array(select pg_temp.cites(e) from unnest(array[
    '"SYNTHMARK203"'::jsonb, 'null', '{}', pg_temp.cite(1, 1) - 'span', pg_temp.cite(1, 1, '{"kind": "record"}'),
    pg_temp.cite(1, 1, '{"chunkId": "SYNTHMARK203"}'), pg_temp.cite(1, 1, '{"sourceVersionId": 7}'),
    pg_temp.cite(1, 1, '{"span": "SYNTHMARK203"}'), pg_temp.cite(1, 1, '{"span": {"startChar": 0}}'),
    pg_temp.cite(1, 1, '{"span": {"startChar": 0, "endChar": "9"}}'), pg_temp.cite(1, 1, '{"span": {"startChar": 9, "endChar": 0}}'),
    pg_temp.cite(1, 1, '{"span": {"startChar": 0, "endChar": 9, "text": "SYNTHMARK203"}}')]) as e),
  array_fill('22023|eval result evidence must say only where a passage is'::text, array[12]),
  '12 so is every other shape');
select is(pg_temp.cites(pg_temp.cite(1, 9)), '22023|eval result evidence names an unknown passage', '13 an unknown passage is refused');
select is(pg_temp.cites(pg_temp.cite(2, 1)), '22023|eval result evidence names an unknown passage',
  '14 a passage of another version is unknown');
select is(pg_temp.cites(pg_temp.cite(4, 5)), '22023|eval result evidence names an unknown passage',
  '15 another tenant''s passage is unknown');
select is(array[pg_temp.cites(pg_temp.cite(3, 4), 'a2'), pg_temp.cites(pg_temp.cite(3, 4), 'a1')],
  array['22023|eval result evidence names an unknown passage', 'client_confidential'],
  '16 a passage of a project the caller is not in is unknown to them');
update public.source_versions set state = 'superseded' where id = '72030000-0000-4000-8000-000000000002';
select is(pg_temp.cites(pg_temp.cite(2, 3)), 'client_confidential', '17 a source replaced during the run does not lose the run (#834)');

-- ---------------------------------------------------------------- 18-19 a pipeline run names no passage, but its answer has a class
create function pg_temp.pipeline(p_answer_class text, p_inputs jsonb) returns text language sql as $$
  select pg_temp.class_of(jsonb_build_object('answer_input_version_ids', p_inputs, 'answer', jsonb_build_object(
    'status', 'refused', 'dataClass', p_answer_class, 'summary', 'Synthetic.', 'unknowns', '[]'::jsonb, 'claims', '[]'::jsonb)),
    2, 'a1', '{"asker": "pipeline"}');
$$;
select is(pg_temp.pipeline('public', '["72030000-0000-4000-8000-000000000003"]'), 'client_confidential',
  '18 a result is never below its stored answer');
select is(pg_temp.pipeline('public', '[]'), 'internal', '19 and an answer below the case changes nothing');

-- ---------------------------------------------------------------- 20-22 the table keeps the rule for every writer
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation, status) values
  ('d2030000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'pub203-expert', '1.0.0', 'synth-corpus-203', 'completed'),
  ('d2030000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'pub203-expert', '1.0.0', 'synth-corpus-203', 'completed');
insert into public.eval_results (organisation_id, run_id, case_id, score, data_class) values
  ('11111111-1111-4111-8111-111111111111', 'd2030000-0000-4000-8000-000000000001', pg_temp.k(1), 1, null),
  ('11111111-1111-4111-8111-111111111111', 'd2030000-0000-4000-8000-000000000001', pg_temp.k(2), 1, 'public'),
  ('11111111-1111-4111-8111-111111111111', 'd2030000-0000-4000-8000-000000000002', pg_temp.k(2), 1, 'restricted');
select is(
  (select string_agg(r.data_class, ',' order by r.run_id, r.case_id) from public.eval_results r
    where r.run_id in ('d2030000-0000-4000-8000-000000000001', 'd2030000-0000-4000-8000-000000000002')),
  'public,internal,restricted', '20 a row written without a class, or below its case, gets the case''s class');
select throws_ok($$ insert into public.eval_results (organisation_id, run_id, case_id, score, data_class) values
  ('11111111-1111-4111-8111-111111111111', 'd2030000-0000-4000-8000-000000000002', pg_temp.k(1), 1, 'secret') $$,
  '23514', null, '21 a class that is none is refused by the table');
select throws_ok($$ update public.eval_results set data_class = null $$, '23502', null, '22 and a class cannot be removed');

-- ---------------------------------------------------------------- 23-24 no new right
select is(has_column_privilege('authenticated', 'public.eval_results', 'data_class', 'select'), false,
  '23 signed-in readers do not get the column: it can say that a passage they cannot read was used');
select is(
  (select string_agg(p.proname || ':' || r || ':' || has_function_privilege(r, p.oid, 'execute'), ' ' order by p.proname, r)
     from pg_proc p, unnest(array['anon', 'authenticated', 'service_role']) as r
    where p.pronamespace = 'public'::regnamespace and p.proname in ('eval_result_passage_class', 'eval_results_keep_case_class')),
  'eval_result_passage_class:anon:false eval_result_passage_class:authenticated:false eval_result_passage_class:service_role:false '
  || 'eval_results_keep_case_class:anon:false eval_results_keep_case_class:authenticated:false eval_results_keep_case_class:service_role:false',
  '24 nobody may call the two helpers');

select * from finish();
rollback;
