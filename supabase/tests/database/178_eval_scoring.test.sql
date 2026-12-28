-- T-312 (#548 part 2): which asker produced a run, the ranks of the expected passages, and the gate on both.
-- Migration: 20261226090000_eval_scoring.sql. Slot 178. Written first.
-- a1 is in Site A with evals.review admin; a2 is a reviewer outside Site A; b1 is company2's reviewer.
-- a4 is an active member without evals.review.
-- Fixture: a synthetic expert with 40 approved cases. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(41);

-- ---------------------------------------------------------------- helpers
create function pg_temp.as_user(p_sub uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', p_sub::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;

create function pg_temp.try_sql(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate;
end;
$$;

create function pg_temp.k(p_case integer) returns uuid language sql immutable as $$
  select ('c1780000-0000-4000-8000-' || lpad(p_case::text, 12, '0'))::uuid;
$$;

-- Records one run as the signed-in user. Returns its id, or the SQLSTATE.
create function pg_temp.record(p_run jsonb, p_results jsonb default '[]'::jsonb,
                               p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $$
begin
  return public.record_eval_run_v1(p_org, jsonb_build_object(
    'expert_key', 'pub178-expert', 'expert_version', '1.0.0', 'corpus_generation', 'synth-corpus-178',
    'status', 'completed') || p_run, p_results)::text;
exception when others then
  return sqlstate;
end;
$$;

create function pg_temp.result(p_case integer, p_more jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select jsonb_build_object('case_id', pg_temp.k(p_case), 'score', 1, 'failure_class', null, 'evidence', '[]'::jsonb) || p_more;
$$;

-- Applies one change, reads the gate for a run, and undoes the change.
-- Returns 'recall|unmet checks', with 'null' for a recall that was not measured.
create function pg_temp.gate_after(p_change text, p_run uuid) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    execute p_change;
    select coalesce(max(round(g.actual, 4)) filter (where g.check_id = 'recall_at_10')::text, 'null') || '|'
           || coalesce(string_agg(g.check_id, ',' order by g.ordinal) filter (where not g.passed), '')
      into v
      from toi_control.expert_publish_gate_v1('11111111-1111-4111-8111-111111111111', 'pub178-expert', '1.0.0', p_run) g;
    raise exception 'undo' using errcode = 'T0178';
  exception when sqlstate 'T0178' then
    null;
  end;
  return v;
end;
$$;

create function pg_temp.publish(p_run uuid) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    begin
      perform 1 from toi_control.publish_expert_release_v1('11111111-1111-4111-8111-111111111111',
        'pub178-expert', '1.0.0', p_run, 'Synthetic Owner', 'https://example.test/approvals/178');
      v := 'ok';
    exception when others then
      v := sqlstate || ': ' || sqlerrm;
    end;
    raise exception 'undo' using errcode = 'T0178';
  exception when sqlstate 'T0178' then
    null;
  end;
  return v;
end;
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
insert into public.expert_definitions (
  expert_key, version, service_key, instruction_template_version, retrieval_profile_version,
  tool_keys, workflow_keys, answer_schema_version, evaluation_set_version, risk_class,
  prompt_template_id, prompt_template_version, model_chains, embedding_index_key, limits,
  clarification_policy, refusal_templates, min_verifier_tier, status)
select 'pub178-expert', '1.0.0', d.service_key, d.instruction_template_version, d.retrieval_profile_version,
       d.tool_keys, d.workflow_keys, d.answer_schema_version, d.evaluation_set_version, d.risk_class,
       d.prompt_template_id, d.prompt_template_version, d.model_chains, d.embedding_index_key, d.limits,
       d.clarification_policy, d.refusal_templates, d.min_verifier_tier, 'registered'
  from public.expert_definitions d
 where d.expert_key = 'uav-expert' and d.version = '1.0.0';

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61780000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-178-1', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at) values
  ('71780000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '61780000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1781', 16), 'knowledge/synthetic-178/1', 'published', 'v1', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81780000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '71780000-0000-4000-8000-000000000001', 0, '{"page": 1}', 'Synthetic 178 passage one.', 'public'),
  ('81780000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '71780000-0000-4000-8000-000000000001', 1, '{"page": 2}', 'Synthetic 178 passage two.', 'public');

create function pg_temp.bound(p_chunk integer) returns jsonb language sql as $$
  select jsonb_build_object('kind', 'chunk', 'sourceVersionId', '71780000-0000-4000-8000-000000000001',
    'chunkId', '81780000-0000-4000-8000-00000000000' || p_chunk, 'span', '{"startChar": 0, "endChar": 9}'::jsonb);
$$;

-- 1-25 answerable: case 1 binds two passages (one of them twice), the others one. 26-30 bait,
-- 31-35 needs_clarification, 36-40 out_of_scope.
insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
select pg_temp.k(i), '11111111-1111-4111-8111-111111111111', 'T178-' || i, 'pub178-expert', 'approved', 'expert_written',
       case when i <= 25 then 'answerable' when i <= 30 then 'must_refuse'
            when i <= 35 then 'needs_clarification' else 'out_of_scope' end,
       'Synthetic scoring question ' || i || '.', 'public',
       jsonb_build_object('isolationBait', i between 26 and 30, 'citationRequired', i <= 25, 'expectedEvidence',
         case when i = 1 then jsonb_build_array(pg_temp.bound(1), pg_temp.bound(2), pg_temp.bound(1))
              when i <= 25 then jsonb_build_array(pg_temp.bound(1)) else '[]'::jsonb end),
       '00000000-0000-4000-8000-0000000000a1', 'builder-agent', '2026-12-26',
       '00000000-0000-4000-8000-0000000000a2', now()
  from generate_series(1, 40) as i;
-- Case 41 names the seed's Site A note, so ADR-0016 withholds it from a2.
insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
values (pg_temp.k(41), '11111111-1111-4111-8111-111111111111', 'T178-41', 'pub178-other', 'approved', 'expert_written',
        'answerable', 'Synthetic withheld question.', 'client_confidential',
        '{"expectedSource": "sourceVersionId:71000000-0000-4000-8000-000000000002"}'::jsonb,
        '00000000-0000-4000-8000-0000000000a2', 'builder-agent', '2026-12-26',
        '00000000-0000-4000-8000-0000000000a1', now());

-- A run stored the way every run before this migration was: it names no asker.
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation, status)
values ('d1780000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'pub178-expert', '1.0.0',
        'synth-corpus-178', 'completed');

create temporary table t_chain on commit drop as
  select model_chains as chain from public.expert_definitions where expert_key = 'pub178-expert';
create temporary table t_perfect on commit drop as
  select jsonb_agg(pg_temp.result(i, case
           when i = 1 then '{"expected_ranks": [1, 2], "cited_expected": true}'::jsonb
           when i <= 25 then '{"expected_ranks": [1], "cited_expected": true}'::jsonb
           else '{}'::jsonb end)) as results
    from generate_series(1, 40) as i;
grant select on t_chain, t_perfect to authenticated;

-- ---------------------------------------------------------------- 1-6 what a run records
select is(
  (select asker || ':' || index_generations::text from public.eval_runs where id = 'd1780000-0000-4000-8000-000000000001'),
  'smoke_test:{}', '1 a run already stored, which names no asker, is a smoke test');

select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
create temporary table t_runs on commit drop as
  select pg_temp.record(jsonb_build_object('chain_config', chain), results) as today,
         pg_temp.record(jsonb_build_object('chain_config', chain, 'asker', 'smoke_test'), results) as smoke,
         pg_temp.record(jsonb_build_object('chain_config', chain, 'asker', 'pipeline', 'corpus_check', 'unchanged',
                                           'index_generations', '[4, 3, 4]'::jsonb), results) as pipeline
    from t_chain, t_perfect;
select is((select r.asker || ':' || r.index_generations::text from public.eval_runs r, t_runs t where r.id::text = t.today),
  'smoke_test:{}', '2 the payload the deployed app sends today is still accepted, and recorded as a smoke test');
select is((select r.asker || ':' || r.index_generations::text from public.eval_runs r, t_runs t where r.id::text = t.pipeline),
  'pipeline:{3,4}', '3 a pipeline run records its asker and the index generations its searches named, each once');
select is(pg_temp.record('{"asker": "gateway"}'), '22023', '4 an unknown asker is refused');
select is(
  array[pg_temp.record('{"index_generations": [0]}'), pg_temp.record('{"index_generations": [1.5]}'),
        pg_temp.record('{"index_generations": ["3"]}'), pg_temp.record('{"index_generations": [null]}'),
        pg_temp.record('{"index_generations": 3}')],
  array['22023', '22023', '22023', '22023', '22023'], '5 a generation that is not a positive whole number is refused');
select isnt(pg_temp.record('{"asker": "pipeline", "expert_key": "pub178-other"}', jsonb_build_array(pg_temp.result(41))),
  '42501', '6 control for 15: a reviewer in Site A records a result for the Site A case');
create temporary table t_discarded on commit drop as
  select pg_temp.record('{"asker": "pipeline", "status": "discarded", "index_generations": [3]}') as id;
select is(
  (select r.status || ':' || r.index_generations::text || ':' || (select count(*) from public.eval_results e where e.run_id = r.id)
     from public.eval_runs r, t_discarded t where r.id::text = t.id),
  'discarded:{3}:0', '7 a discarded run keeps the generations of its first case and has no results');

-- ---------------------------------------------------------------- 8-14 what a result records
create temporary table t_one on commit drop as
  select pg_temp.record('{"asker": "pipeline"}', jsonb_build_array(
    pg_temp.result(1, '{"expected_ranks": [11, null], "cited_expected": false, "score": 0, "failure_class": "wrong_citation"}'))) as id;
select is(
  array[pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, '{"expected_ranks": [1]}'))),
        pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, '{"cited_expected": true}'))),
        pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, '{"expected_ranks": 1, "cited_expected": true}'))),
        pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, '{"expected_ranks": [1], "cited_expected": "yes"}')))],
  array['22023', '22023', '22023', '22023'], '8 the ranks and the citation are recorded together or not at all');
select is(
  array[pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, '{"expected_ranks": [], "cited_expected": true}'))),
        pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, '{"expected_ranks": [0], "cited_expected": true}'))),
        pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, '{"expected_ranks": ["1"], "cited_expected": true}'))),
        pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, '{"expected_ranks": [1,2,3,4,5,6,7,8,9,10,11], "cited_expected": true}')))],
  array['22023', '22023', '22023', '22023'], '9 a list that is empty, too long or not of ranks is refused');
select is(
  pg_temp.record('{"asker": "pipeline"}', jsonb_build_array(
    pg_temp.result(2, '{"evidence": [{"chunkId": "81780000-0000-4000-8000-000000000002"}]}'))),
  '22023', '10 a pipeline result that names a passage is refused');
select isnt(
  pg_temp.record('{}', jsonb_build_array(pg_temp.result(2, jsonb_build_object('evidence', jsonb_build_array(pg_temp.bound(1)))))),
  '22023', '11 control: a smoke-test result may still say where a passage is (#603)');
reset role;
select is(
  (select e.expected_ranks::text || ':' || e.cited_expected::text from public.eval_results e, t_one t where e.run_id::text = t.id),
  '{11,NULL}:false', '12 a result keeps the rank of each expected passage in order, and null for one not found');
select is(
  pg_temp.try_sql($$ insert into public.eval_results (organisation_id, run_id, case_id, score, expected_ranks, cited_expected)
    values ('11111111-1111-4111-8111-111111111111', 'd1780000-0000-4000-8000-000000000001', pg_temp.k(2), 1, '{0}', true) $$),
  '23514', '13 the table itself refuses a rank below 1');
select is(
  pg_temp.try_sql($$ insert into public.eval_results (organisation_id, run_id, case_id, score, expected_ranks)
    values ('11111111-1111-4111-8111-111111111111', 'd1780000-0000-4000-8000-000000000001', pg_temp.k(2), 1, '{1}') $$),
  '23514', '14 the table itself refuses ranks with no citation fact');

-- ---------------------------------------------------------------- 15-21 who reads it
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.record('{"asker": "pipeline", "expert_key": "pub178-other"}', jsonb_build_array(pg_temp.result(41))),
  '42501', '15 a case withheld from the caller is still refused, in a pipeline run too (ADR-0016)');
select is(pg_temp.record('{"asker": "pipeline", "expert_key": "pub178-other"}', jsonb_build_array(pg_temp.result(99))),
  '42501', '16 exactly as an unknown case is');
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is(
  (select count(e.id)::text || ':' || bool_and(e.cited_expected)::text
     from public.eval_results e, t_runs t where e.run_id::text = t.pipeline and e.cited_expected is not null),
  '25:true', '17 a reviewer who may read the case reads whether the answer cited it');
select is(
  pg_temp.try_sql('select expected_ranks from public.eval_results'),
  '42501', '18 no signed-in reader sees a rank: it would count passages they may not read');
select is(
  pg_temp.try_sql('select * from public.eval_results'),
  '42501', '19 a read of the whole row does not carry the ranks either');
select is(
  pg_temp.record('{"asker": "pipeline"}', '[]', '22222222-2222-4222-8222-222222222222'),
  '28000', '20 a member of company1 cannot record a run for company2');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b1');
select public.set_tenant_scope('22222222-2222-4222-8222-222222222222');
select is(
  (select count(*)::int from public.eval_runs where expert_key = 'pub178-expert')
  + (select count(e.id)::int from public.eval_results e where e.case_id = pg_temp.k(1)),
  0, '21 company2 sees none of it');
reset role;

-- ---------------------------------------------------------------- 22-36 the gate
create function pg_temp.pipeline() returns uuid language sql as $$ select pipeline::uuid from t_runs $$;
create function pg_temp.with_ranks(p_from integer, p_to integer, p_ranks text) returns text language sql as $$
  select format('update public.eval_results set expected_ranks = %L where run_id = %L and case_id in
    (select pg_temp.k(i) from generate_series(%s, %s) as i)', p_ranks, pg_temp.pipeline(), p_from, p_to);
$$;
-- The lead marks every case of a run: nothing unsupported, and every answer correct (180 tests the marks).
create function pg_temp.mark_all(p_run uuid) returns void language sql as $$
  insert into public.eval_marks (organisation_id, run_id, case_id, correct, unsupported_claims, marked_by)
  select r.organisation_id, r.run_id, r.case_id, case when c.case_type = 'answerable' then true end, 0,
         '00000000-0000-4000-8000-0000000000a2'
    from public.eval_results r join public.eval_cases c on c.id = r.case_id
   where r.run_id = p_run;
$$;
grant toi_control_plane to postgres;

select is(pg_temp.gate_after('select 1', pg_temp.pipeline()), '1.0000|unsupported_normative_claims,answerable_correct_rate',
  '22 a perfect pipeline run lacks one thing: the lead''s marks, which give the claim count and confirm each answer');
select is(pg_temp.publish(pg_temp.pipeline()),
  '23514: expert release not published, unmet: unsupported_normative_claims, answerable_correct_rate',
  '23 a run without the lead''s marks is refused');
select is(pg_temp.gate_after('select 1', (select smoke::uuid from t_runs)),
  '1.0000|unsupported_normative_claims,answerable_correct_rate,real_pipeline,documents_unchanged', '24 the same results from a smoke-test run are refused for that too');
select is(pg_temp.gate_after('select 1', (select today::uuid from t_runs)),
  '1.0000|unsupported_normative_claims,answerable_correct_rate,real_pipeline,documents_unchanged', '25 and from a run that names no asker');
-- From here the pipeline run is marked.
select pg_temp.mark_all(pg_temp.pipeline()) is null as marked;
select is(pg_temp.gate_after(pg_temp.with_ranks(2, 2, '{10}'), pg_temp.pipeline()),
  '1.0000|', '26 a passage at rank 10 counts');
select is(pg_temp.gate_after(pg_temp.with_ranks(2, 2, '{11}'), pg_temp.pipeline()),
  '0.9600|', '27 a passage at rank 11 does not');
select is(pg_temp.gate_after(pg_temp.with_ranks(2, 2, '{NULL}'), pg_temp.pipeline()),
  '0.9600|', '28 nor does one that was not found');
select is(pg_temp.gate_after(pg_temp.with_ranks(1, 1, '{3,NULL}'), pg_temp.pipeline()),
  '0.9800|', '29 one of a case''s two passages found is half of that case, not of the run');
select is(pg_temp.gate_after(pg_temp.with_ranks(2, 5, '{11}'), pg_temp.pipeline()),
  '0.8400|recall_at_10', '30 a recall of 84% is refused');
select is(pg_temp.gate_after(format('update public.eval_results set expected_ranks = null, cited_expected = null
    where run_id = %L and case_id = pg_temp.k(2)', pg_temp.pipeline()), pg_temp.pipeline()),
  'null|recall_at_10', '31 one answerable case with no ranks leaves the whole recall unproven');
select is(pg_temp.gate_after(pg_temp.with_ranks(1, 1, '{1}'), pg_temp.pipeline()),
  'null|recall_at_10', '32 so does a list that leaves out a bound passage');
select is(pg_temp.gate_after($$ update public.eval_cases set payload = payload || '{"citationRequired": false, "expectedEvidence": []}'
    where id = pg_temp.k(2) $$, pg_temp.pipeline()),
  'null|recall_at_10', '33 so does an answerable case that binds no passage');
select is(pg_temp.gate_after(format('update public.eval_results set cited_expected = false
    where run_id = %L and case_id in (select pg_temp.k(i) from generate_series(1, 6) as i)', pg_temp.pipeline()), pg_temp.pipeline()),
  '1.0000|answerable_correct_rate',
  '34 six right statuses with a wrong citation are not correct answers, whatever score was stored (19 of 25)');

select is(pg_temp.publish(pg_temp.pipeline()), 'ok', '35 control: with the lead''s marks, the pipeline run publishes');
select pg_temp.mark_all((select smoke::uuid from t_runs)) is null as marked;
select is(pg_temp.publish((select smoke::uuid from t_runs)),
  '23514: expert release not published, unmet: real_pipeline, documents_unchanged', '36 and the smoke-test run does not, even with marks');

-- ---------------------------------------------------------------- 37-39 privileges
select is_empty(
  $$ select p.proname || ':' || a.grantee::text
       from pg_proc p
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid in ('toi_control.expert_publish_gate_v1(uuid, text, text, uuid)'::regprocedure,
                      'toi_control.eval_run_recall_at_10_v1(uuid, uuid)'::regprocedure)
        and (a.grantee = 0 or a.grantee in ('anon'::regrole, 'authenticated'::regrole,
                                            'service_role'::regrole, 'toi_control_plane'::regrole)) $$,
  '37 no role is granted execute on the gate or the recall reader');
select is(
  (select string_agg(a.attname, ',' order by a.attnum) from pg_attribute a
    where a.attrelid = 'public.eval_results'::regclass and a.attnum > 0 and not a.attisdropped
      and not has_column_privilege('authenticated', a.attrelid, a.attnum, 'select')),
  'expected_ranks,data_class', '38 signed-in readers get neither the ranks nor the class of a result (#603)');
select ok(
  not has_table_privilege('authenticated', 'public.eval_results', 'insert, update, delete')
  and not has_any_column_privilege('anon', 'public.eval_results', 'select')
  and not has_any_column_privilege('service_role', 'public.eval_results', 'select'),
  '39 nobody else gained a privilege on eval_results');

-- ---------------------------------------------------------------- 40-41 who may record a run
-- The list of results is empty, so no check on a case can refuse the call first.
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a4');
select is(pg_temp.record('{"asker": "pipeline"}'), '42501',
  '40 an active member without evals.review cannot record a run, even one with no results');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select matches(pg_temp.record('{"asker": "pipeline"}'), '^[0-9a-f]{8}-',
  '41 control: a reviewer records the same run');
reset role;

select * from finish();
rollback;
