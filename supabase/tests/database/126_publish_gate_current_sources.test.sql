-- #817 part 1 (T-312): the publication gate counts a case only while eval_case_sources_current holds for it.
-- Migration: 20261223221000_publish_gate_current_synthetic_sources.sql. Written first.
-- Fixture: a synthetic expert whose 40 approved cases each name a published version of one of this file's
-- own sources. a2 is company1's reviewer. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(22);

-- ---------------------------------------------------------------- helpers
create function pg_temp.gate(p_check text) returns numeric language sql as $$
  select g.actual from toi_control.expert_publish_gate_v1(
    '11111111-1111-4111-8111-111111111111', 'pub126-expert', '1.0.0',
    'd1260000-0000-4000-8000-000000000001') g
   where g.check_id = p_check;
$$;

-- Applies one change, reads the gate, and undoes the change. Returns 'approved_count/evidence_complete'.
create function pg_temp.gate_after(p_change text) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    execute p_change;
    v := pg_temp.gate('approved_count')::text || '/' || pg_temp.gate('evidence_complete')::text;
    raise exception 'undo' using errcode = 'T0126';
  exception when sqlstate 'T0126' then
    null;
  end;
  return v;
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

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
insert into public.expert_definitions (
  expert_key, version, service_key, instruction_template_version, retrieval_profile_version,
  tool_keys, workflow_keys, answer_schema_version, evaluation_set_version, risk_class,
  prompt_template_id, prompt_template_version, model_chains, embedding_index_key, limits,
  clarification_policy, refusal_templates, min_verifier_tier, status)
select 'pub126-expert', '1.0.0', d.service_key, d.instruction_template_version, d.retrieval_profile_version,
       d.tool_keys, d.workflow_keys, d.answer_schema_version, d.evaluation_set_version, d.risk_class,
       d.prompt_template_id, d.prompt_template_version, d.model_chains, d.embedding_index_key, d.limits,
       d.clarification_policy, d.refusal_templates, d.min_verifier_tier, 'registered'
  from public.expert_definitions d
 where d.expert_key = 'uav-expert' and d.version = '1.0.0';

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61260000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-126-1', '00000000-0000-4000-8000-0000000000a1'),
  ('61260000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-126-2', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at) values
  ('71260000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '61260000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1261', 16), 'knowledge/synthetic-126/1', 'published', 'v1', now()),
  ('71260000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '61260000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1262', 16), 'knowledge/synthetic-126/2', 'published', 'v1', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81260000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '71260000-0000-4000-8000-000000000001', 0, '{"page": 1}', 'Synthetic 126 passage one.', 'public'),
  ('81260000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '71260000-0000-4000-8000-000000000002', 0, '{"page": 1}', 'Synthetic 126 passage two.', 'public');

-- Cases 1-5 name source 1 in evidence; 6-10 name source 1 in expectedSource; 11-40 name source 2 in evidence.
insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
select ('c1260000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
       '11111111-1111-4111-8111-111111111111', 'PG126-' || i, 'pub126-expert', 'approved', 'expert_written',
       case when i <= 25 then 'answerable' when i <= 30 then 'must_refuse'
            when i <= 35 then 'needs_clarification' else 'out_of_scope' end,
       'Synthetic publication gate question ' || i || '.', 'public',
       case
         when i <= 5 then jsonb_build_object('isolationBait', false, 'citationRequired', true,
           'expectedEvidence', jsonb_build_array(jsonb_build_object('kind', 'chunk',
             'sourceVersionId', '71260000-0000-4000-8000-000000000001',
             'chunkId', '81260000-0000-4000-8000-000000000001',
             'span', jsonb_build_object('startChar', 0, 'endChar', 9))))
         when i <= 10 then jsonb_build_object('isolationBait', false, 'citationRequired', false,
           'expectedSource', 'DOC-126 sourceVersionId:71260000-0000-4000-8000-000000000001')
         else jsonb_build_object('isolationBait', i between 26 and 30, 'citationRequired', false,
           'expectedSource', 'DOC-126 sourceVersionId:71260000-0000-4000-8000-000000000002',
           'expectedEvidence', jsonb_build_array(jsonb_build_object('kind', 'chunk',
             'sourceVersionId', '71260000-0000-4000-8000-000000000002',
             'chunkId', '81260000-0000-4000-8000-000000000002',
             'span', jsonb_build_object('startChar', 0, 'endChar', 9))))
       end,
       '00000000-0000-4000-8000-0000000000a1', 'builder-agent', '2026-12-23',
       '00000000-0000-4000-8000-0000000000a2', now()
  from generate_series(1, 40) as i;

insert into public.eval_runs (id, organisation_id, expert_key, expert_version, chain_config,
                              corpus_generation, status, started_at, finished_at, asker, corpus_check)
select 'd1260000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'pub126-expert', '1.0.0',
       d.model_chains, 'synth-corpus-126', 'completed', now(), now(), 'pipeline', 'unchanged'
  from public.expert_definitions d
 where d.expert_key = 'uav-expert' and d.version = '1.0.0';
insert into public.eval_results (organisation_id, run_id, case_id, score, failure_class, expected_ranks, cited_expected)
select '11111111-1111-4111-8111-111111111111', 'd1260000-0000-4000-8000-000000000001', c.id, 1, null,
       case when c.case_type = 'answerable' then '{1}'::integer[] end, case when c.case_type = 'answerable' then true end
  from public.eval_cases c
 where c.expert_key = 'pub126-expert';
-- The lead's marks (#548): nothing unsupported, and every answer correct.
insert into public.eval_marks (organisation_id, run_id, case_id, correct, unsupported_claims, marked_by)
select c.organisation_id, 'd1260000-0000-4000-8000-000000000001', c.id, case when c.case_type = 'answerable' then true end, 0,
       '00000000-0000-4000-8000-0000000000a2'
  from public.eval_cases c
 where c.expert_key = 'pub126-expert';

-- ---------------------------------------------------------------- 1-2 the gate and its unchanged inputs
select is(pg_temp.gate_after('select 1'), '40/0',
  '1 control: 40 approved cases on current sources are counted, and no result is dropped');
select is(
  (select string_agg(check_id, ',' order by ordinal) from toi_control.expert_publish_gate_v1(
     '11111111-1111-4111-8111-111111111111', 'pub126-expert', '1.0.0', 'd1260000-0000-4000-8000-000000000001')
    where actual is null),
  'recall_at_10',
  '2 the recall stays null: cases 6-10 bind no passage (#548)');

-- ---------------------------------------------------------------- 3-12 stale sources
select is(pg_temp.gate_after($$ update public.source_versions set state = 'revoked', revoked_at = now()
    where id = '71260000-0000-4000-8000-000000000001' $$),
  '30/10', '3 a revoked source version: its 10 cases are not counted and their results are dropped');
select is(pg_temp.gate_after($$ update public.source_versions set state = 'superseded'
    where id = '71260000-0000-4000-8000-000000000001' $$),
  '30/10', '4 a replaced (superseded) source version: its cases are not counted and their results are dropped');
select is(pg_temp.gate_after($$ update public.knowledge_sources set lifecycle_state = 'revoked', revoked_at = now()
    where id = '61260000-0000-4000-8000-000000000001' $$),
  '30/10', '5 a revoked source: its cases are not counted and their results are dropped');
select is(pg_temp.gate_after($$ update public.source_versions set data_class = 'internal'
    where id = '71260000-0000-4000-8000-000000000001' $$),
  '30/10', '6 a version now above the cases'' class: the 5 with evidence and the 5 that only name it are dropped (owner, on #778)');
select is(pg_temp.gate_after($$ update public.knowledge_chunks set data_class = 'internal'
    where id = '81260000-0000-4000-8000-000000000001' $$),
  '35/5', '7 stored evidence whose chunk is now above the case''s class is dropped');
select is(pg_temp.gate_after($$ update public.eval_cases
     set payload = jsonb_set(payload, '{expectedEvidence,0,chunkId}', '"81260000-0000-4000-8000-000000000002"')
   where case_key = 'PG126-1' and expert_key = 'pub126-expert' $$),
  '39/1', '8 stored evidence that no longer belongs to the version named is dropped');
select is(pg_temp.gate_after($$ update public.source_versions set state = 'revoked', revoked_at = now()
    where id = '71260000-0000-4000-8000-000000000002' $$),
  '10/30', '9 the other source revoked: its 30 cases are dropped');

-- A failed result of a stale case is dropped too, so the run must be repeated.
select is(pg_temp.gate_after($$
    update public.eval_results set score = 0, failure_class = 'wrong_answer_status'
     where case_id = 'c1260000-0000-4000-8000-000000000001';
    update public.source_versions set state = 'revoked', revoked_at = now()
     where id = '71260000-0000-4000-8000-000000000001' $$),
  '30/10', '10 a failed result of a stale case is dropped as well');

select is(pg_temp.gate_after($$ update public.eval_cases
     set payload = jsonb_set(payload, '{expectedSource}', '"DOC-126 sourceVersionId:71260000-0000-4000-8000-0000000000ff"')
   where expert_key = 'pub126-expert' and case_key = 'PG126-6' $$),
  '39/1', '11 a case naming a version that does not exist is not counted');

select is(pg_temp.gate_after($$ update public.eval_cases
     set payload = jsonb_set(payload, '{expectedSource}', '"DOC-126 sourceVersionId:unknown"')
   where expert_key = 'pub126-expert' and case_key = 'PG126-6' $$),
  '39/1', '12 a malformed source reference is not counted');

-- ---------------------------------------------------------------- 13-15 the gate still refuses, and no role executes it
select is(
  (select string_agg(check_id, ',' order by ordinal) from toi_control.expert_publish_gate_v1(
     '11111111-1111-4111-8111-111111111111', 'pub126-expert', '1.0.0', 'd1260000-0000-4000-8000-000000000001')
    where not passed),
  'recall_at_10',
  '13 with every source current, only that unmeasured fact refuses');
select is_empty(
  $$ select p.proname || ':' || a.grantee::text
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where n.nspname = 'toi_control'
        and p.proname in ('publish_expert_release_v1', 'expert_publish_gate_v1',
                          'eval_run_recall_at_10_v1', 'eval_run_unsupported_claims_v1')
        and (a.grantee = 0 or a.grantee in ('anon'::regrole, 'authenticated'::regrole,
                                            'service_role'::regrole, 'toi_control_plane'::regrole)) $$,
  '14 no role is granted execute on the gate or its readers');
select ok(
  (select bool_and(public.eval_case_sources_current(c.id))
     from public.eval_cases c where c.expert_key = 'pub126-expert'),
  '15 control: every fixture case is current before any change');

-- ---------------------------------------------------------------- 16-19 publication refuses a stale case
grant toi_control_plane to postgres;
create or replace function toi_control.eval_run_recall_at_10_v1(p_organisation_id uuid, p_run_id uuid)
returns numeric language sql stable as $$ select 0.9::numeric $$;

create function pg_temp.publish_after(p_change text) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    if p_change is not null then
      execute p_change;
    end if;
    begin
      perform 1 from toi_control.publish_expert_release_v1(
        '11111111-1111-4111-8111-111111111111', 'pub126-expert', '1.0.0',
        'd1260000-0000-4000-8000-000000000001', 'Synthetic Owner', 'https://example.test/approvals/126');
      v := 'ok';
    exception when others then
      v := sqlstate || ': ' || sqlerrm;
    end;
    raise exception 'undo' using errcode = 'T0126';
  exception when sqlstate 'T0126' then
    null;
  end;
  return v;
end;
$$;

select is(pg_temp.publish_after(null), 'ok', '16 control: with a stand-in for the recall only, a current, marked run publishes');
select is(pg_temp.publish_after($$ update public.source_versions set state = 'revoked', revoked_at = now()
    where id = '71260000-0000-4000-8000-000000000001' $$),
  '23514: expert release not published, unmet: approved_count, evidence_complete',
  '17 publication refuses once a source version is revoked');
select is(pg_temp.publish_after($$ update public.source_versions set state = 'superseded'
    where id = '71260000-0000-4000-8000-000000000001' $$),
  '23514: expert release not published, unmet: approved_count, evidence_complete',
  '18 publication refuses once a source version is replaced');
select is(pg_temp.publish_after($$ update public.source_versions set data_class = 'internal'
    where id = '71260000-0000-4000-8000-000000000001' $$),
  '23514: expert release not published, unmet: approved_count, evidence_complete',
  '19 publication refuses once stored evidence no longer holds');

-- ---------------------------------------------------------------- 20-22 the gate itself calls the current-sources check
select ok(
  (select p.prosrc ~ 'public\.eval_case_sources_current\('
     from pg_proc p
    where p.oid = 'toi_control.expert_publish_gate_v1(uuid, text, text, uuid)'::regprocedure),
  '20 the gate asks eval_case_sources_current');
select is(pg_temp.gate_after($$ update public.source_versions set state = 'revoked', revoked_at = now()
    where id in ('71260000-0000-4000-8000-000000000001', '71260000-0000-4000-8000-000000000002') $$),
  '0/40', '21 with every source revoked, no case is counted');
select is(
  (select count(*)::int from public.eval_cases
    where expert_key = 'pub126-expert' and status = 'approved'),
  40, '22 the stored approvals are unchanged: the gate leaves stale cases out without rewriting them');

select * from finish();
rollback;
