-- T-312 (#548 part 2, #1009, ADR-0027): the answers of a pipeline run, and who may read one.
-- Migration: 20261227080000_eval_answers.sql. Slot 183. Written first.
-- a1 is in Site A and a2 is not; both hold evals.review. a3 is suspended, a4 is in Site A without
-- evals.review, b1 is company2's reviewer. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(44);

-- ---------------------------------------------------------------- helpers
create function pg_temp.as_user(p_sub text) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_sub, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;
create function pg_temp.k(p_case integer) returns uuid language sql immutable as $$
  select ('c1830000-0000-4000-8000-' || lpad(p_case::text, 12, '0'))::uuid;
$$;
-- The tenant-wide source of this file, and the seed's Site A note.
create function pg_temp.open_version() returns text language sql immutable as $$ select '71830000-0000-4000-8000-000000000001' $$;
create function pg_temp.site_version() returns text language sql immutable as $$ select '71000000-0000-4000-8000-000000000002' $$;

create function pg_temp.answer(p_cited text, p_more jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select jsonb_build_object(
    'status', case when p_cited is null then 'refused' else 'partial' end, 'dataClass', 'public',
    'summary', 'SYNTHMARK183 summary.', 'unknowns', '[]'::jsonb,
    'claims', case when p_cited is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object(
      'id', 'claim-1', 'type', 'source_fact', 'text', 'SYNTHMARK183 claim.',
      'evidence', jsonb_build_array(jsonb_build_object('kind', 'chunk', 'sourceVersionId', p_cited,
        'chunkId', '81830000-0000-4000-8000-000000000001', 'quotedText', 'SYNTHMARK183 claim.')))) end) || p_more;
$$;
create function pg_temp.result(p_case integer, p_answer jsonb, p_inputs jsonb) returns jsonb language sql as $$
  select jsonb_build_object('case_id', pg_temp.k(p_case), 'score', 1, 'answer', p_answer, 'answer_input_version_ids', p_inputs);
$$;
-- Records one run as the signed-in user. Returns its id, or everything the caller can see of the error.
create function pg_temp.record(p_results jsonb, p_run jsonb default '{}'::jsonb) returns text language plpgsql as $$
declare
  v_message text; v_detail text; v_hint text;
begin
  return public.record_eval_run_v1('11111111-1111-4111-8111-111111111111', jsonb_build_object(
    'expert_key', 'pub183-expert', 'expert_version', '1.0.0', 'corpus_generation', 'synth-corpus-183',
    'status', 'completed', 'asker', 'pipeline') || p_run, p_results)::text;
exception when others then
  get stacked diagnostics v_message = message_text, v_detail = pg_exception_detail, v_hint = pg_exception_hint;
  return concat_ws('|', sqlstate, v_message, nullif(v_detail, ''), nullif(v_hint, ''));
end;
$$;
create function pg_temp.refused(p_answer jsonb, p_inputs jsonb default '[]') returns text language sql as $$
  select pg_temp.record(jsonb_build_array(pg_temp.result(1, p_answer, p_inputs)));
$$;

-- The cases whose answer this user reads in a run, or the SQLSTATE.
create function pg_temp.reads(p_sub text, p_run uuid, p_org uuid default '11111111-1111-4111-8111-111111111111')
returns text language plpgsql as $$
declare
  v text := '';
begin
  perform pg_temp.as_user(p_sub);
  begin
    for i in 1..9 loop
      if exists (select 1 from public.get_eval_answer_v1(p_org, p_run, pg_temp.k(i))) then v := v || i; end if;
    end loop;
  exception when others then v := sqlstate;
  end;
  perform set_config('role', 'postgres', true);
  return v;
end;
$$;
-- One value read after a change, which is made as the owner with a1's identity and then undone.
create function pg_temp.value_after(p_change text, p_value text) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    perform pg_temp.as_user('a1');
    perform set_config('role', 'postgres', true);
    execute p_change;
    execute 'select (' || p_value || ')::text' into v;
    raise exception 'undo' using errcode = 'T0183';
  exception when sqlstate 'T0183' then null;
  end;
  return v;
end;
$$;

create function pg_temp.reads_after(p_change text, p_sub text, p_run uuid) returns text language sql as $$
  select pg_temp.value_after(p_change, format('pg_temp.reads(%L, %L)', p_sub, p_run));
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
insert into public.expert_definitions (
  expert_key, version, service_key, instruction_template_version, retrieval_profile_version,
  tool_keys, workflow_keys, answer_schema_version, evaluation_set_version, risk_class,
  prompt_template_id, prompt_template_version, model_chains, embedding_index_key, limits,
  clarification_policy, refusal_templates, min_verifier_tier, status)
select 'pub183-expert', '1.0.0', d.service_key, d.instruction_template_version, d.retrieval_profile_version,
       d.tool_keys, d.workflow_keys, d.answer_schema_version, d.evaluation_set_version, d.risk_class,
       d.prompt_template_id, d.prompt_template_version, d.model_chains, d.embedding_index_key, d.limits,
       d.clarification_policy, d.refusal_templates, d.min_verifier_tier, 'registered'
  from public.expert_definitions d
 where d.expert_key = 'uav-expert' and d.version = '1.0.0';

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61830000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-183-1', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at) values
  ('71830000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '61830000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1831', 16), 'knowledge/synthetic-183/1', 'published', 'v1', now());

-- Cases 1 to 6 name no source, so every reviewer may read them. Case 7 names the Site A note (ADR-0016).
insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
select pg_temp.k(i), '11111111-1111-4111-8111-111111111111', 'T183-' || i, 'pub183-expert', 'approved', 'expert_written',
       'answerable', 'Synthetic question ' || i || '.', case when i = 7 then 'client_confidential' else 'public' end,
       case when i = 7 then jsonb_build_object('expectedSource', 'sourceVersionId:' || pg_temp.site_version()) else '{}'::jsonb end,
       '00000000-0000-4000-8000-0000000000a2', 'builder-agent', '2026-12-26',
       '00000000-0000-4000-8000-0000000000a1', now()
  from generate_series(1, 7) as i;

-- ---------------------------------------------------------------- 1-12 what a run stores
select pg_temp.as_user('a1');
create temporary table t_run on commit drop as select pg_temp.record(jsonb_build_array(
  -- 1 is composed from the open source alone. 2 cites it too, but the model was also given the Site A note.
  pg_temp.result(1, pg_temp.answer(pg_temp.open_version()), jsonb_build_array(pg_temp.open_version())),
  pg_temp.result(2, pg_temp.answer(pg_temp.open_version()), jsonb_build_array(pg_temp.open_version(), pg_temp.site_version())),
  pg_temp.result(3, pg_temp.answer(pg_temp.site_version()), jsonb_build_array(pg_temp.site_version())),
  -- 4 found nothing. 5 was refused after the model had read the Site A note.
  pg_temp.result(4, pg_temp.answer(null), '[]'),
  pg_temp.result(5, pg_temp.answer(null), jsonb_build_array(pg_temp.site_version())),
  jsonb_build_object('case_id', pg_temp.k(6), 'score', null, 'failure_class', 'provider_outage'),
  pg_temp.result(7, pg_temp.answer(pg_temp.open_version()), jsonb_build_array(pg_temp.open_version()))
)) as id;
create temporary table t_smoke on commit drop as select pg_temp.record(
  jsonb_build_array(jsonb_build_object('case_id', pg_temp.k(1), 'score', 1)), '{"asker": "smoke_test"}') as id;
reset role;
create function pg_temp.run() returns uuid language sql as $$ select id::uuid from t_run $$;
create function pg_temp.stored(p_case integer) returns text language sql as $$
  select a.data_class || '|' || (a.answer ->> 'dataClass') || '|' || cardinality(a.input_version_ids)
    from public.eval_answers a join public.eval_results r on r.id = a.result_id
   where r.run_id = pg_temp.run() and r.case_id = pg_temp.k(p_case);
$$;

select is((select count(*)::int from public.eval_answers a join public.eval_results r on r.id = a.result_id
            where r.run_id = pg_temp.run()), 6, '1 a pipeline run stores one answer for each result that has one');
select is(pg_temp.stored(1), 'public|public|1', '2 an answer keeps its class and the sources it was composed from');
select is(pg_temp.stored(2), 'client_confidential|client_confidential|2',
  '3 the class is the highest among the inputs, whatever the caller declared (§6.2)');
select is(pg_temp.stored(7), 'client_confidential|client_confidential|1', '4 and never below the class of the case');
select is((select count(*)::int from public.eval_answers a join public.eval_results r on r.id = a.result_id
            where r.run_id = (select id::uuid from t_smoke)), 0, '5 a smoke-test run stores none');

select pg_temp.as_user('a1');
select is(pg_temp.record(jsonb_build_array(pg_temp.result(1, pg_temp.answer(null), '[]')), '{"asker": "smoke_test"}'),
  '22023|a smoke-test eval result carries no answer', '6 a smoke-test run that carries an answer is refused');
create temporary table t_refusals on commit drop as select n, pg_temp.refused(answer, inputs) as error from (values
  (1, '"SYNTHMARK183"'::jsonb, '[]'::jsonb),
  (2, pg_temp.answer(null, '{"status": "SYNTHMARK183"}'), '[]'),
  (3, pg_temp.answer(null, '{"dataClass": "SYNTHMARK183"}'), '[]'),
  (4, pg_temp.answer(null, '{"claims": "SYNTHMARK183"}'), '[]'),
  (5, pg_temp.answer(null, '{"claims": ["SYNTHMARK183"]}'), '[]'),
  (6, pg_temp.answer(null, '{"claims": [{"evidence": [{"kind": "record", "recordId": "SYNTHMARK183"}]}]}'), '[]'),
  (7, pg_temp.answer(null, '{"claims": [{"evidence": [{"kind": "chunk", "sourceVersionId": "SYNTHMARK183"}]}]}'), '[]'),
  (8, pg_temp.answer(null), 'null'),
  (9, pg_temp.answer(null), '["SYNTHMARK183"]'),
  (10, pg_temp.answer(null, jsonb_build_object('summary', repeat('SYNTHMARK183', 30000))), '[]')
) as v(n, answer, inputs);
select is((select count(*)::int from t_refusals where error = '22023|eval result answer is malformed'), 10,
  '7 an answer of another shape, a citation that is not a chunk, missing inputs and an oversized answer are refused');
reset role;
select is((select count(*)::int from t_refusals where error like '%SYNTHMARK%'), 0, '8 no refusal repeats what the answer holds');
select is((select count(*)::int from public.eval_answers), 6, '9 and none of them left an answer behind');
select pg_temp.as_user('a1');
select isnt(pg_temp.record(jsonb_build_array(jsonb_build_object('case_id', pg_temp.k(1), 'score', 1))), null,
  '10 a pipeline run without answers is still recorded, as the deployed app sends it');
create temporary table t_union on commit drop as
  select pg_temp.record(jsonb_build_array(pg_temp.result(1, pg_temp.answer(pg_temp.site_version()), '[]'))) as id;
reset role;
select is(pg_temp.reads('a1', (select id::uuid from t_union)) || ':' || pg_temp.reads('a2', (select id::uuid from t_union)),
  '1:', '11 a cited source counts for the check even when the caller left it out of the inputs');
select is(
  pg_temp.value_after('select pg_temp.refused(pg_temp.answer(null))', '(select count(*) from public.eval_answers)') || ':' ||
  pg_temp.value_after($$ update public.expert_definitions set status = 'published' where expert_key = 'pub183-expert';
    select pg_temp.refused(pg_temp.answer(null)) $$,
    '(select count(*) from public.eval_answers) || (select max(expert_key) from public.eval_runs where created_at = now())'),
  '8:8pub183-expert', '12 a run of a release that is already published is recorded with its answers too');

-- ---------------------------------------------------------------- 13-24 who reads one
select is(pg_temp.reads('a1', pg_temp.run()), '123457', '13 a lead who may open every source reads each stored answer');
select is(pg_temp.reads('a2', pg_temp.run()), '14',
  '14 a lead outside Site A reads neither an answer that cites its note, nor one composed or refused from it, nor its case');
select pg_temp.as_user('a1');
select is((select (g.answer ->> 'summary') || '|' || g.data_class
             from public.get_eval_answer_v1('11111111-1111-4111-8111-111111111111', pg_temp.run(), pg_temp.k(1)) g),
  'SYNTHMARK183 summary.|public', '15 the read returns the answer and its class');
reset role;
select is(pg_temp.reads('a4', pg_temp.run()), '', '16 a member without evals.review gets nothing');
select is(pg_temp.reads('a3', pg_temp.run()), '28000', '17 a suspended member gets nothing');
select is(pg_temp.reads('b1', pg_temp.run(), '22222222-2222-4222-8222-222222222222') || pg_temp.reads('b1', pg_temp.run()),
  '28000', '18 another tenant gets nothing, in its own scope or in this one');
select is(pg_temp.reads_after($$ update public.role_permissions set level = 'read' where area = 'evals.review' $$, 'a1', pg_temp.run()),
  '', '19 evals.review at read is not enough');
select is(pg_temp.reads_after($$ select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
    '61830000-0000-4000-8000-000000000001', 'Synthetic revoke.') $$, 'a1', pg_temp.run()),
  '345', '20 a source revoked after the run hides every answer composed from it');
select is(pg_temp.reads_after($$ select public.review_reclass_v1('11111111-1111-4111-8111-111111111111',
    '51000000-0000-4000-8000-000000000001', 'internal') $$, 'a1', pg_temp.run()),
  '23457', '21 a source raised above the stored class hides the answer');
select is(pg_temp.reads_after($$ delete from public.project_memberships
    where user_id = '00000000-0000-4000-8000-0000000000a1' and project_id = '41000000-0000-4000-8000-000000000001' $$, 'a1', pg_temp.run()),
  '14', '22 a lead who loses one source loses every answer composed from it, also beside a source they keep (2)');
select is(pg_temp.reads('a1', (select id::uuid from t_smoke)) || pg_temp.reads('a1', gen_random_uuid()), '',
  '23 a smoke-test run and an unknown run give nothing');
select is(pg_temp.reads_after($$ update public.eval_answers set input_version_ids = array[gen_random_uuid()] $$, 'a1', pg_temp.run()),
  '', '24 an answer composed from a version that does not exist is withheld');

-- ---------------------------------------------------------------- 25-33 who marks one, and what is left to mark
create function pg_temp.mark(p_sub text, p_case integer, p_claims integer default 0) returns text language plpgsql as $$
declare
  v text := 'marked';
begin
  perform pg_temp.as_user(p_sub);
  begin
    perform public.record_eval_mark_v1('11111111-1111-4111-8111-111111111111', pg_temp.run(), pg_temp.k(p_case), true, p_claims);
  exception when others then v := sqlstate || ' ' || sqlerrm;
  end;
  perform set_config('role', 'postgres', true);
  return v;
end;
$$;
-- 'cases of the run/how many have no mark', then each case with its mark as this user sees it.
create function pg_temp.left_to_mark(p_sub text, p_org uuid default '11111111-1111-4111-8111-111111111111') returns text language plpgsql as $$
declare
  v text;
begin
  perform pg_temp.as_user(p_sub);
  begin
    select coalesce((select l.case_count || '/' || l.unmarked_count from public.list_eval_marking_runs_v1(p_org) l
                      where l.run_id = pg_temp.run()), 'no run')
           || coalesce(' ' || string_agg(right(c.case_key, 1) || ':' || coalesce(
                c.marked_correct::text || ',' || c.unsupported_claims || ',' || c.marked_by_caller::text, '-'), ' ' order by c.case_key), '')
      into v from public.list_eval_marking_cases_v1(p_org, pg_temp.run()) c;
  exception when others then v := sqlstate;
  end;
  perform set_config('role', 'postgres', true);
  return v;
end;
$$;
select is(pg_temp.mark('a2', 1) || ' ' || pg_temp.mark('a1', 2, 3), 'marked marked', '25 a lead marks an answer they can read');
select is(array[pg_temp.mark('a2', 2), pg_temp.mark('a2', 3), pg_temp.mark('a2', 5), pg_temp.mark('a2', 6), pg_temp.mark('a2', 7), pg_temp.mark('a2', 9)],
  array_fill('42501 not permitted to record eval marks'::text, array[6]),
  '26 an answer they cannot read, one that was never stored, a withheld case and an unknown one are refused alike');
select is(array[
    pg_temp.value_after($$ select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
      '61830000-0000-4000-8000-000000000001', 'Synthetic revoke.') $$, $$ pg_temp.mark('a1', 1) $$),
    pg_temp.value_after($$ select public.review_reclass_v1('11111111-1111-4111-8111-111111111111',
      '51000000-0000-4000-8000-000000000001', 'internal') $$, $$ pg_temp.mark('a1', 1) $$)],
  array_fill('42501 not permitted to record eval marks'::text, array[2]), '27 a source revoked or raised after the run ends the marking too');
select is(pg_temp.value_after($$ update public.eval_answers set created_at = now() - interval '90 days' $$, $$ pg_temp.mark('a1', 1) $$),
  '42501 not permitted to record eval marks', '28 so does the end of the answer''s time');
select is((select count(*)::int from public.eval_marks where run_id = pg_temp.run()), 2, '29 and no refusal left a mark');
select is(pg_temp.left_to_mark('a1'), '7/5 1:true,0,false 2:true,3,true 3:- 4:- 5:- 6:- 7:-',
  '30 the lists show the cases of a run, the current marks, whose they are, and how many are missing');
select is(pg_temp.left_to_mark('a2'), '6/4 1:true,0,true 2:true,3,false 3:- 4:- 5:- 6:-',
  '31 a case withheld from the lead is neither listed nor counted (ADR-0016)');
select is(array[pg_temp.left_to_mark('a4'), pg_temp.left_to_mark('a3'), pg_temp.left_to_mark('b1'),
                pg_temp.left_to_mark('b1', '22222222-2222-4222-8222-222222222222'),
                pg_temp.value_after($$ update public.role_permissions set level = 'read' where area = 'evals.review' $$, $$ pg_temp.left_to_mark('a1') $$)],
  array['no run', '28000', '28000', 'no run', 'no run'],
  '32 no permission, a suspended member, another tenant and evals.review at read get no list');
select is(array[pg_temp.value_after($$ update public.eval_runs set asker = 'smoke_test' where id = pg_temp.run() $$, $$ pg_temp.left_to_mark('a1') $$),
                pg_temp.value_after($$ update public.eval_runs set status = 'failed' where id = pg_temp.run() $$, $$ pg_temp.left_to_mark('a1') $$)],
  array['no run', 'no run'], '33 a smoke-test run and one that did not complete are not listed');

select is(pg_temp.value_after($$ update public.eval_cases set approved_at = now() + interval '1 second' where id = pg_temp.k(1);
    update public.eval_cases set status = 'drafted', approved_by = null, approved_at = null where id = pg_temp.k(2) $$,
    $$ pg_temp.left_to_mark('a1') $$), '5/5 3:- 4:- 5:- 6:- 7:-',
  '33a nor is a case that was edited or approved again after the run: the gate no longer counts its result (#674)');

-- ---------------------------------------------------------------- 34-38 how long
select is(pg_temp.reads_after($$ update public.eval_answers set created_at = now() - interval '90 days' $$, 'a1', pg_temp.run()),
  '', '34 an answer 90 days old is not returned, before any clean-up');
select is(pg_temp.reads_after($$ update public.eval_answers set created_at = now() - interval '89 days' $$, 'a1', pg_temp.run()),
  '123457', '35 one a day younger is');
create function pg_temp.reads_on_day(p_day integer, p_status text) returns text language sql as $$
  select pg_temp.reads_after(format($q$
    update public.eval_answers set created_at = now() - %s * interval '1 day';
    update public.expert_definitions set status = %L where expert_key = 'pub183-expert' $q$, p_day, p_status), 'a1', pg_temp.run());
$$;
select is(array[pg_temp.reads_on_day(89, 'published'), pg_temp.reads_on_day(89, 'withdrawn')],
  array['123457', '123457'], '36 an answer of a published or withdrawn release is still read on day 89 (#1009)');
select is(array[pg_temp.reads_on_day(91, 'published'), pg_temp.reads_on_day(91, 'withdrawn')],
  array['', ''], '36a and not on day 91');
select is(pg_temp.value_after($$
    update public.expert_definitions set status = 'published' where expert_key = 'pub183-expert';
    insert into toi_control.expert_publications (expert_key, expert_version, evidence_organisation_id, eval_run_id,
      corpus_generation, checks, approved_by, approval_reference, actor_role)
    values ('pub183-expert', '1.0.0', '11111111-1111-4111-8111-111111111111', pg_temp.run(),
      'synth-corpus-183', '[]', 'Synthetic Owner', 'https://example.test/approvals/183', 'postgres') $$,
    $$ pg_temp.mark('a1', 1) || '|' || pg_temp.reads('a1', pg_temp.run()) $$),
  '23514 a release was published with this eval run|123457',
  '36b the run a release was published with takes no mark, while its answers can still be read');
update public.eval_answers set created_at = now() - interval '91 days'
 where result_id in (select id from public.eval_results where case_id in (pg_temp.k(1), pg_temp.k(2)) and run_id = pg_temp.run());
select is(eval_maintenance.prune_eval_answers() || ':' || pg_temp.reads('a1', pg_temp.run()), '2:3457',
  '37 the clean-up deletes the answers past their time and leaves the others');
update public.expert_definitions set status = 'withdrawn' where expert_key = 'pub183-expert';
create temporary table t_kept on commit drop as select eval_maintenance.prune_eval_answers() as n;
update public.eval_answers set created_at = now() - interval '91 days';
create temporary table t_pruned on commit drop as select eval_maintenance.prune_eval_answers() as n;
select is((select n from t_kept) || ',' || (select n from t_pruned) || ':' || (select count(*) from public.eval_answers) || ':'
          || (select count(*) from public.eval_results where run_id = pg_temp.run()) || ':'
          || (select count(*) from public.eval_marks where run_id = pg_temp.run()), '0,5:0:7:2',
  '38 a withdrawn release keeps its answers until their time, and its results and marks after it');

-- ---------------------------------------------------------------- 39-41 privileges
select is_empty($$ select r || ':' || p from unnest(array['anon', 'authenticated', 'service_role']) r,
    unnest(array['select', 'insert', 'update', 'delete']) p
    where has_table_privilege(r, 'public.eval_answers', p) or has_any_column_privilege(r, 'public.eval_answers', 'select') $$,
  '39 no request role reads or writes the table');
select ok((select relrowsecurity from pg_class where oid = 'public.eval_answers'::regclass)
          and not exists (select 1 from pg_policies where tablename = 'eval_answers'),
  '40 and row level security is on with no policy, so a later grant alone would show no row');
select is((select string_agg(jobname || '|' || schedule || '|' || command, ',') from cron.job where command like '%prune_eval_answers%')
          || '|' || (select bool_or(has_function_privilege(r, 'eval_maintenance.prune_eval_answers()', 'execute'))::text
                       from unnest(array['anon', 'authenticated', 'service_role']) r),
  'prune-eval-answers|29 3 * * *|select eval_maintenance.prune_eval_answers()|false',
  '41 pg_cron runs the clean-up daily, and no request role can');

select * from finish();
rollback;
