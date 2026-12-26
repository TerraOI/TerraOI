-- T-312 (#548 part 2, provisional on #1009): the lead's marks, and the publication gate that reads them.
-- Migration: 20261226110000_eval_marks.sql. Slot 180. Written first.
-- a1 (Site A, evals.review admin) and a2 (outside Site A, write) mark; a4 has no evals.review; a3 is suspended;
-- b1 is company2's reviewer. Fixture: a synthetic expert with 40 approved cases. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(49);

-- RACE BEGIN
-- ---------------------------------------------------------------- 1-6 a mark and a publication at the same moment
-- First in the file: the clean-up takes a lock on expert_publications that the later tests would hold.
-- dblink sessions and helpers as in 139. The links commit one release, case, run, mark and publication record,
-- and delete them again. ctl stands for the publication: it holds the lock publish_expert_release_v1 takes first.
create temporary table t_obs (k text primary key, v text) on commit drop;

create function pg_temp.obs(p_key text) returns text
language sql as $$ select v from pg_temp.t_obs where k = p_key $$;

create function pg_temp.link_open(p_conn text) returns text
language plpgsql as $$
declare
  v_tail text := format(' dbname=%s user=%s password=postgres connect_timeout=10', current_database(), current_user);
  v_port text := coalesce(inet_server_port()::text, current_setting('port'));
  v_tries text[] := array[
    case when inet_server_addr() is not null
         then format('host=%s port=%s', host(inet_server_addr()), v_port) || v_tail end,
    format('host=127.0.0.1 port=%s', v_port) || v_tail
  ];
  v_try text;
  v_errors text := '';
begin
  foreach v_try in array v_tries loop
    continue when v_try is null;
    begin
      perform extensions.dblink_connect(p_conn, v_try);
      return 'ok';
    exception when others then
      v_errors := v_errors || ' [' || sqlstate || ' ' || sqlerrm || ']';
    end;
  end loop;
  return 'no link:' || v_errors;
end;
$$;

create function pg_temp.link_exec(p_conn text, p_sql text) returns text
language plpgsql as $$
begin
  return extensions.dblink_exec(p_conn, p_sql, true);
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_text(p_conn text, p_sql text) returns text
language plpgsql as $$
declare
  v text;
begin
  select r into v from extensions.dblink(p_conn, p_sql, true) as t(r text);
  return coalesce(v, 'no row');
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_send(p_conn text, p_sql text) returns text
language plpgsql as $$
begin
  return case extensions.dblink_send_query(p_conn, p_sql) when 1 then 'sent' else 'not sent' end;
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_result(p_conn text) returns text
language plpgsql as $$
declare
  v text;
begin
  select r into v from extensions.dblink_get_result(p_conn, true) as t(r text);
  perform 1 from extensions.dblink_get_result(p_conn, true) as t(r text);
  return coalesce(v, 'no result');
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.pid(p_conn text) returns integer
language sql as $$
  select case when v ~ '^[0-9]+$' then v::integer else -1 end from pg_temp.t_obs where k = 'pid-' || p_conn
$$;

-- Waits until w1 is blocked by ctl.
create function pg_temp.wait_blocked() returns text
language plpgsql as $$
declare
  v_deadline timestamptz := clock_timestamp() + interval '20 seconds';
begin
  loop
    if pg_temp.pid('ctl') = any (pg_blocking_pids(pg_temp.pid('w1'))) then
      return 'waiting';
    end if;
    if clock_timestamp() > v_deadline then
      return 'timeout';
    end if;
    perform pg_sleep(0.05);
  end loop;
end;
$$;

create function pg_temp.clean() returns text
language sql as $$
  select pg_temp.link_exec('ctl', $q$
    do $d$
    begin
      alter table toi_control.expert_publications disable trigger expert_publications_no_change;
      delete from toi_control.expert_publications where expert_key = 'race180-expert';
      alter table toi_control.expert_publications enable trigger expert_publications_no_change;
      delete from public.eval_runs where expert_key = 'race180-expert';
      delete from public.eval_cases where expert_key = 'race180-expert';
      delete from public.expert_definitions where expert_key = 'race180-expert';
    end
    $d$
  $q$)
$$;

insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c) from unnest(array['ctl', 'w1']) as c;
insert into t_obs
  select 'setup-' || c, pg_temp.link_exec(c, 'set statement_timeout = ''60s''') from unnest(array['ctl', 'w1']) as c;
insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text') from unnest(array['ctl', 'w1']) as c;
insert into t_obs select 'preclean', pg_temp.clean();
insert into t_obs select 'release', pg_temp.link_exec('ctl', $q$
  insert into public.expert_definitions (
    expert_key, version, service_key, instruction_template_version, retrieval_profile_version,
    tool_keys, workflow_keys, answer_schema_version, evaluation_set_version, risk_class,
    prompt_template_id, prompt_template_version, model_chains, embedding_index_key, limits,
    clarification_policy, refusal_templates, min_verifier_tier, status)
  select 'race180-expert', '1.0.0', d.service_key, d.instruction_template_version, d.retrieval_profile_version,
         d.tool_keys, d.workflow_keys, d.answer_schema_version, d.evaluation_set_version, d.risk_class,
         d.prompt_template_id, d.prompt_template_version, d.model_chains, d.embedding_index_key, d.limits,
         d.clarification_policy, d.refusal_templates, d.min_verifier_tier, 'registered'
    from public.expert_definitions d where d.expert_key = 'uav-expert' and d.version = '1.0.0'
$q$);
insert into t_obs select 'case', pg_temp.link_exec('ctl', $q$
  insert into public.eval_cases (id, organisation_id, case_key, expert_key, status, origin, case_type, question,
    data_class, payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
  values ('c1800000-0000-4000-8000-0000000000f1', '11111111-1111-4111-8111-111111111111', 'R180-1', 'race180-expert',
    'approved', 'expert_written', 'must_refuse', 'Synthetic race question.', 'public', '{"isolationBait": false}',
    '00000000-0000-4000-8000-0000000000a1', 'builder-agent', '2026-12-26', '00000000-0000-4000-8000-0000000000a2', now())
$q$);
insert into t_obs select 'run', pg_temp.link_exec('ctl', $q$
  insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation, status, finished_at, asker)
  values ('d1800000-0000-4000-8000-0000000000f1', '11111111-1111-4111-8111-111111111111', 'race180-expert', '1.0.0',
          'synth-corpus-180', 'completed', now(), 'pipeline')
$q$);
insert into t_obs select 'result', pg_temp.link_exec('ctl', $q$
  insert into public.eval_results (organisation_id, run_id, case_id, score) values
    ('11111111-1111-4111-8111-111111111111', 'd1800000-0000-4000-8000-0000000000f1', 'c1800000-0000-4000-8000-0000000000f1', 1)
$q$);
-- 20261226130000 (#1009): a mark needs an answer that the lead can read. Runs f2 and f3 are for 5a and 5b.
insert into t_obs select 'answers', pg_temp.link_exec('ctl', $q$
  do $d$
  begin
    insert into public.expert_definitions
      select (jsonb_populate_record(d, '{"version": "1.0.1"}')).* from public.expert_definitions d where d.expert_key = 'race180-expert';
    insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation, status, finished_at, asker)
    select v.id::uuid, r.organisation_id, r.expert_key, v.version, r.corpus_generation, r.status, r.finished_at, r.asker
      from public.eval_runs r
     cross join (values ('d1800000-0000-4000-8000-0000000000f2', '1.0.0'),
                        ('d1800000-0000-4000-8000-0000000000f3', '1.0.1')) as v(id, version)
     where r.expert_key = 'race180-expert';
    insert into public.eval_results (organisation_id, run_id, case_id, score)
    select r.organisation_id, r.id, 'c1800000-0000-4000-8000-0000000000f1', 1
      from public.eval_runs r
     where r.id in ('d1800000-0000-4000-8000-0000000000f2', 'd1800000-0000-4000-8000-0000000000f3');
    insert into public.eval_answers (result_id, organisation_id, answer, data_class, input_version_ids)
    select res.id, res.organisation_id, '{"summary": "Synthetic answer."}', 'public', '{}'
      from public.eval_results res join public.eval_runs r on r.id = res.run_id
     where r.expert_key = 'race180-expert';
  end
  $d$
$q$);
insert into t_obs
  select 'lead-' || c, pg_temp.link_text(c,
           $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', false)$q$)
    from unnest(array['ctl', 'w1']) as c;
select is(concat_ws(' ', pg_temp.obs('open'), pg_temp.obs('release'), pg_temp.obs('case'), pg_temp.obs('run'), pg_temp.obs('result')),
  'ok ok INSERT 0 1 INSERT 0 1 INSERT 0 1 INSERT 0 1', '1 two sessions are open, and one run waits for its mark');

-- The mark is first: a publication waits for it, so its gate reads it.
insert into t_obs select 'begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'mark', pg_temp.link_text('ctl', $q$
  select 'marked' || public.record_eval_mark_v1('11111111-1111-4111-8111-111111111111',
    'd1800000-0000-4000-8000-0000000000f1', 'c1800000-0000-4000-8000-0000000000f1', null, 0)::text $q$);
insert into t_obs select 'send', pg_temp.link_send('w1', $q$
  select d.status from public.expert_definitions d
   where d.expert_key = 'race180-expert' and d.version = '1.0.0' for update $q$);
insert into t_obs select 'wait', pg_temp.wait_blocked();
insert into t_obs select 'commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'locked', pg_temp.link_result('w1');
select is(concat_ws(' ', pg_temp.obs('mark'), pg_temp.obs('send'), pg_temp.obs('wait')),
  'marked sent waiting', '2 the lock that a publication takes first waits for a mark that is not committed');
select is(concat_ws(' ', pg_temp.obs('commit'), pg_temp.obs('locked'),
                    (select count(*)::text from public.eval_marks where run_id = 'd1800000-0000-4000-8000-0000000000f1')),
  'COMMIT registered 1', '3 it goes on once the mark is stored');

-- The publication is first: the mark waits, and is then refused.
insert into t_obs select 'begin-2', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'publish-2', pg_temp.link_text('ctl', $q$
  select d.status from public.expert_definitions d
   where d.expert_key = 'race180-expert' and d.version = '1.0.0' for update $q$);
insert into t_obs select 'record-2', pg_temp.link_exec('ctl', $q$
  insert into toi_control.expert_publications (expert_key, expert_version, evidence_organisation_id, eval_run_id,
    corpus_generation, checks, approved_by, approval_reference, actor_role)
  values ('race180-expert', '1.0.0', '11111111-1111-4111-8111-111111111111', 'd1800000-0000-4000-8000-0000000000f1',
    'synth-corpus-180', '[]', 'Synthetic Owner', 'https://example.test/approvals/180', 'synthetic') $q$);
insert into t_obs select 'send-2', pg_temp.link_send('w1', $q$
  select 'marked' || public.record_eval_mark_v1('11111111-1111-4111-8111-111111111111',
    'd1800000-0000-4000-8000-0000000000f1', 'c1800000-0000-4000-8000-0000000000f1', null, 1)::text $q$);
insert into t_obs select 'wait-2', pg_temp.wait_blocked();
insert into t_obs select 'commit-2', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'result-2', pg_temp.link_result('w1');
select is(concat_ws(' ', pg_temp.obs('publish-2'), pg_temp.obs('record-2'), pg_temp.obs('send-2'), pg_temp.obs('wait-2')),
  'registered INSERT 0 1 sent waiting', '4 a mark waits for a publication that is not committed');
select is(pg_temp.obs('commit-2') || ' ' || pg_temp.obs('result-2') || ' '
          || (select count(*)::text from public.eval_marks where run_id = 'd1800000-0000-4000-8000-0000000000f1'),
  'COMMIT error 23514 a release was published with this eval run 1',
  '5 and is then refused: the run keeps the marks it was published with');

-- #1009: the answer is checked after the wait, so a release that was published or withdrawn meanwhile counts.
create function pg_temp.mark_after_wait(p_run text, p_version text, p_status text) returns text language plpgsql as $$
declare
  v_mark text := format($q$
    select 'marked' || public.record_eval_mark_v1('11111111-1111-4111-8111-111111111111',
      %L, 'c1800000-0000-4000-8000-0000000000f1', null, 0)::text $q$, 'd1800000-0000-4000-8000-0000000000' || p_run);
  v text;
begin
  -- A refused mark leaves the end of its result on the link, and it must be read before the next query.
  perform pg_temp.link_result('w1');
  v := pg_temp.link_text('w1', v_mark) || ' ' || pg_temp.link_exec('ctl', 'begin') || ' '
    || pg_temp.link_exec('ctl', format($q$ update public.expert_definitions set status = %L
         where expert_key = 'race180-expert' and version = %L $q$, p_status, p_version));
  v := v || ' ' || pg_temp.link_send('w1', v_mark) || ' ' || pg_temp.wait_blocked();
  return v || ' ' || pg_temp.link_exec('ctl', 'commit') || ' ' || pg_temp.link_result('w1');
end;
$$;
select is(pg_temp.mark_after_wait('f2', '1.0.0', 'published'),
  'marked BEGIN UPDATE 1 sent waiting COMMIT error 42501 not permitted to record eval marks',
  '5a a run takes a mark, and none once a publication with another run commits while the mark waits');
select is(pg_temp.mark_after_wait('f3', '1.0.1', 'withdrawn'),
  'marked BEGIN UPDATE 1 sent waiting COMMIT error 42501 not permitted to record eval marks',
  '5b nor once a withdrawal does');

insert into t_obs select 'clean', pg_temp.clean();
insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c) from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.eval_runs where expert_key = 'race180-expert')
          || (select count(*)::text from toi_control.expert_publications where expert_key = 'race180-expert'),
  'DO 00', '6 the committed rows are deleted again');
-- RACE END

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
  select ('c1800000-0000-4000-8000-' || lpad(p_case::text, 12, '0'))::uuid;
$$;
create function pg_temp.run(p_run integer) returns uuid language sql immutable as $$
  select ('d1800000-0000-4000-8000-' || lpad(p_run::text, 12, '0'))::uuid;
$$;

-- Records one mark as the signed-in user. Returns 'ok', or the SQLSTATE and message.
create function pg_temp.mark(p_run integer, p_case integer, p_correct boolean, p_claims integer,
                             p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $$
begin
  perform public.record_eval_mark_v1(p_org, pg_temp.run(p_run), pg_temp.k(p_case), p_correct, p_claims);
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end;
$$;

-- Applies one change, reads the claim count and the unmet checks for run 1, and undoes the change.
create function pg_temp.gate_after(p_change text) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    execute p_change;
    select coalesce(toi_control.eval_run_unsupported_claims_v1('11111111-1111-4111-8111-111111111111', pg_temp.run(1))::text, 'null')
           || '|' || coalesce(string_agg(g.check_id, ',' order by g.ordinal) filter (where not g.passed), '')
      into v
      from toi_control.expert_publish_gate_v1('11111111-1111-4111-8111-111111111111', 'pub180-expert', '1.0.0', pg_temp.run(1)) g;
    raise exception 'undo' using errcode = 'T0180';
  exception when sqlstate 'T0180' then
    null;
  end;
  return v;
end;
$$;

-- Stores marks for run 1 directly, for the gate tests.
create function pg_temp.store(p_from integer, p_to integer, p_correct boolean, p_claims integer,
                              p_by uuid default '00000000-0000-4000-8000-0000000000a2') returns void language sql as $$
  insert into public.eval_marks (organisation_id, run_id, case_id, correct, unsupported_claims, marked_by)
  select '11111111-1111-4111-8111-111111111111', pg_temp.run(1), pg_temp.k(i),
         case when i <= 25 then p_correct end, p_claims, p_by
    from generate_series(p_from, p_to) as i;
$$;

-- Adds case 42, a copy of case 36.
create function pg_temp.add_case(p_origin text) returns void language sql as $$
  insert into public.eval_cases (id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
    payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
  select pg_temp.k(42), organisation_id, 'T180-42', expert_key, status, p_origin, case_type, question, data_class,
         payload, created_by, drafted_by, drafted_on, approved_by, approved_at
    from public.eval_cases where id = pg_temp.k(36);
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
insert into public.expert_definitions (
  expert_key, version, service_key, instruction_template_version, retrieval_profile_version,
  tool_keys, workflow_keys, answer_schema_version, evaluation_set_version, risk_class,
  prompt_template_id, prompt_template_version, model_chains, embedding_index_key, limits,
  clarification_policy, refusal_templates, min_verifier_tier, status)
select 'pub180-expert', '1.0.0', d.service_key, d.instruction_template_version, d.retrieval_profile_version,
       d.tool_keys, d.workflow_keys, d.answer_schema_version, d.evaluation_set_version, d.risk_class,
       d.prompt_template_id, d.prompt_template_version, d.model_chains, d.embedding_index_key, d.limits,
       d.clarification_policy, d.refusal_templates, d.min_verifier_tier, 'registered'
  from public.expert_definitions d
 where d.expert_key = 'uav-expert' and d.version = '1.0.0';

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61800000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-180-1', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at) values
  ('71800000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '61800000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1801', 16), 'knowledge/synthetic-180/1', 'published', 'v1', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81800000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '71800000-0000-4000-8000-000000000001', 0, '{"page": 1}', 'Synthetic 180 passage one.', 'public');

-- 1-25 answerable, 26-30 bait, 31-35 needs_clarification, 36-40 out_of_scope.
insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
select pg_temp.k(i), '11111111-1111-4111-8111-111111111111', 'T180-' || i, 'pub180-expert', 'approved', 'expert_written',
       case when i <= 25 then 'answerable' when i <= 30 then 'must_refuse'
            when i <= 35 then 'needs_clarification' else 'out_of_scope' end,
       'Synthetic marks question ' || i || '.', 'public',
       jsonb_build_object('isolationBait', i between 26 and 30, 'citationRequired', i <= 25, 'expectedEvidence',
         case when i <= 25 then '[{"kind": "chunk", "sourceVersionId": "71800000-0000-4000-8000-000000000001",
           "chunkId": "81800000-0000-4000-8000-000000000001", "span": {"startChar": 0, "endChar": 9}}]'::jsonb
              else '[]'::jsonb end),
       '00000000-0000-4000-8000-0000000000a1', 'builder-agent', '2026-12-26',
       '00000000-0000-4000-8000-0000000000a2', now()
  from generate_series(1, 40) as i;
-- Case 41 names the seed's Site A note, so ADR-0016 withholds it from a2. Case 51 is company2's.
insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
values (pg_temp.k(41), '11111111-1111-4111-8111-111111111111', 'T180-41', 'pub180-other', 'approved', 'expert_written',
        'answerable', 'Synthetic withheld question.', 'client_confidential',
        '{"expectedSource": "sourceVersionId:71000000-0000-4000-8000-000000000002"}'::jsonb,
        '00000000-0000-4000-8000-0000000000a2', 'builder-agent', '2026-12-26',
        '00000000-0000-4000-8000-0000000000a1', now()),
       (pg_temp.k(51), '22222222-2222-4222-8222-222222222222', 'T180-51', 'pub180-expert', 'drafted', 'expert_written',
        'answerable', 'Synthetic company2 question.', 'public', '{}'::jsonb,
        '00000000-0000-4000-8000-0000000000b1', 'builder-agent', '2026-12-26', null, null);

-- Run 1 is perfect and publishes. 2 smoke test, 3 discarded, 4 failed, 5 still running, 6 a release nobody
-- registered, 7 a second good run, 8 the run with the Site A case, 9 company2's.
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, chain_config, corpus_generation,
                              status, finished_at, asker)
select pg_temp.run(v.n), v.org::uuid, 'pub180-expert', v.version, d.model_chains, 'synth-corpus-180', v.status, now(), v.asker
  from public.expert_definitions d
 cross join (values
   (1, '11111111-1111-4111-8111-111111111111', '1.0.0', 'completed', 'pipeline'),
   (2, '11111111-1111-4111-8111-111111111111', '1.0.0', 'completed', 'smoke_test'),
   (3, '11111111-1111-4111-8111-111111111111', '1.0.0', 'discarded', 'pipeline'),
   (4, '11111111-1111-4111-8111-111111111111', '1.0.0', 'failed', 'pipeline'),
   (5, '11111111-1111-4111-8111-111111111111', '1.0.0', 'running', 'pipeline'),
   (6, '11111111-1111-4111-8111-111111111111', '9.9.9', 'completed', 'pipeline'),
   (7, '11111111-1111-4111-8111-111111111111', '1.0.0', 'completed', 'pipeline'),
   (8, '11111111-1111-4111-8111-111111111111', '1.0.0', 'completed', 'pipeline'),
   (9, '22222222-2222-4222-8222-222222222222', '1.0.0', 'completed', 'pipeline')) as v(n, org, version, status, asker)
 where d.expert_key = 'uav-expert' and d.version = '1.0.0';
insert into public.eval_results (organisation_id, run_id, case_id, score, expected_ranks, cited_expected)
select '11111111-1111-4111-8111-111111111111', pg_temp.run(n), pg_temp.k(i), 1,
       case when i <= 25 then '{1}'::integer[] end, case when i <= 25 then true end
  from generate_series(1, 7) as n cross join generate_series(1, 40) as i;
insert into public.eval_results (organisation_id, run_id, case_id, score) values
  ('11111111-1111-4111-8111-111111111111', pg_temp.run(8), pg_temp.k(41), 1),
  ('22222222-2222-4222-8222-222222222222', pg_temp.run(9), pg_temp.k(51), 1);

-- 20261226130000 (#1009): a mark needs an answer that the lead can read. These were composed from no source.
insert into public.eval_answers (result_id, organisation_id, answer, data_class, input_version_ids)
select res.id, res.organisation_id, '{"summary": "Synthetic answer."}', 'public', '{}'
  from public.eval_results res join public.eval_runs r on r.id = res.run_id
 where r.asker = 'pipeline' and r.id in (select pg_temp.run(n) from generate_series(1, 9) as n);

-- ---------------------------------------------------------------- 7-18 who may mark what
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(
  array[pg_temp.mark(1, 1, true, 0), pg_temp.mark(1, 1, false, 2), pg_temp.mark(1, 26, null, 0)],
  array['ok', 'ok', 'ok'], '7 a lead marks an answer, marks it again, and marks a refusal with a claim count only');
select is(
  array[pg_temp.mark(1, 2, null, 0), pg_temp.mark(1, 26, true, 0), pg_temp.mark(1, 31, false, 0), pg_temp.mark(1, 36, true, 0)],
  array_fill('22023: an answerable case is marked correct or not, and no other case is'::text, array[4]),
  '8 an answerable case needs correct or not correct, and no other case carries it');
select is(
  array[pg_temp.mark(1, 2, true, null), pg_temp.mark(1, 2, true, -1)],
  array_fill('22023: the number of unsupported claims must be 0 or more'::text, array[2]),
  '9 the claim count is required and never negative');
select is(
  array[pg_temp.mark(2, 1, true, 0), pg_temp.mark(3, 1, true, 0), pg_temp.mark(4, 1, true, 0), pg_temp.mark(5, 1, true, 0)],
  array_fill('23514: only a completed run of the real pipeline can be marked'::text, array[4]),
  '10 a smoke-test, discarded, failed or unfinished run takes no mark');
select is(pg_temp.mark(6, 1, true, 0), '42501: not permitted to record eval marks',
  '11 nor does a run of a release that is not registered, and the refusal does not say that no such version exists (#1009)');
select is(
  array[pg_temp.mark(8, 41, true, 0), pg_temp.mark(99, 1, true, 0), pg_temp.mark(1, 99, true, 0),
        pg_temp.mark(1, 41, true, 0), pg_temp.mark(9, 51, true, 0)],
  array_fill('42501: not permitted to record eval marks'::text, array[5]),
  '12 a withheld case, an unknown run, an unknown case, a case the run did not ask and another tenant''s run get one answer');
select is(pg_temp.mark(9, 51, true, 0, '22222222-2222-4222-8222-222222222222'),
  pg_temp.mark(99, 1, true, 0, '22222222-2222-4222-8222-222222222222'),
  '13 naming another tenant gives one answer, whether the run exists or not');
select ok(pg_temp.mark(9, 51, true, 0, '22222222-2222-4222-8222-222222222222') like '28000:%', '14 and that answer is 28000');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.mark(8, 41, true, 0), 'ok', '15 control for 12: a reviewer in Site A marks the Site A case');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a4');
select is(pg_temp.mark(1, 2, true, 0), '42501: not permitted to record eval marks', '16 a member without evals.review cannot mark');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a3');
select ok(pg_temp.mark(1, 2, true, 0) like '28000:%', '17 a suspended member cannot mark');
reset role;
update public.role_permissions set level = 'read'
 where role_id = '31000000-0000-4000-8000-000000000005' and area = 'evals.review';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.mark(1, 2, true, 0), '42501: not permitted to record eval marks', '18 evals.review at read is not enough to mark');

-- ---------------------------------------------------------------- 19-26 what is stored, and who reads it
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is(
  (select string_agg(coalesce(m.correct::text, 'null') || ':' || m.unsupported_claims || ':' || right(m.marked_by::text, 2)
                     || ':' || (m.marked_at is not null)::text, ' ' order by m.id) from public.eval_marks m),
  'true:0:a2:true false:2:a2:true null:0:a2:true',
  '19 every mark is kept with its person and time; evals.review at read sees them, but not the mark on the withheld case');
reset role;
update public.role_permissions set level = 'write'
 where role_id = '31000000-0000-4000-8000-000000000005' and area = 'evals.review';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is((select count(*)::int from public.eval_marks), 4, '20 a reviewer in Site A sees the mark on the Site A case too');
select is(
  array[pg_temp.try_sql($$ insert into public.eval_marks (organisation_id, run_id, case_id, correct, unsupported_claims, marked_by)
          values ('11111111-1111-4111-8111-111111111111', pg_temp.run(1), pg_temp.k(2), true, 0, '00000000-0000-4000-8000-0000000000a1') $$),
        pg_temp.try_sql('update public.eval_marks set correct = true'), pg_temp.try_sql('delete from public.eval_marks')],
  array['42501', '42501', '42501'], '21 a signed-in user writes marks only through the function');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a4');
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is((select count(*)::int from public.eval_marks), 0, '22 a member without evals.review sees no mark');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b1');
select public.set_tenant_scope('22222222-2222-4222-8222-222222222222');
select is((select count(*)::int from public.eval_marks), 0, '23 company2 sees none of them');
reset role;
select is(
  (select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',')
     from pg_class c cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    where c.oid = 'public.eval_marks'::regclass and c.relrowsecurity and a.grantee <> c.relowner),
  'authenticated:SELECT', '24 RLS is on, and the only grant is the signed-in reader''s select');
select is(
  array[pg_temp.try_sql('update public.eval_marks set correct = true'), pg_temp.try_sql('delete from public.eval_marks'),
        pg_temp.try_sql('truncate public.eval_marks'),
        pg_temp.try_sql($$ insert into public.eval_marks (organisation_id, run_id, case_id, unsupported_claims, marked_by)
          values ('22222222-2222-4222-8222-222222222222', pg_temp.run(1), pg_temp.k(2), 0, '00000000-0000-4000-8000-0000000000a1') $$),
        pg_temp.try_sql($$ insert into public.eval_marks (organisation_id, run_id, case_id, unsupported_claims, marked_by)
          values ('11111111-1111-4111-8111-111111111111', pg_temp.run(1), pg_temp.k(41), 0, '00000000-0000-4000-8000-0000000000a1') $$)],
  array['23514', '23514', '23514', '23503', '23503'],
  '25 the table itself keeps every mark, and refuses one for another tenant or for a case the run did not ask');
delete from public.eval_runs where id = pg_temp.run(8);
select is((select count(*)::int from public.eval_marks where run_id = pg_temp.run(8)), 0, '26 marks go only with the run they belong to');

-- ---------------------------------------------------------------- 27-43 the gate
grant toi_control_plane to postgres;
select is(pg_temp.gate_after('select 1'), 'null|unsupported_normative_claims,answerable_correct_rate',
  '27 with two of 40 cases marked, the count is empty and the run is refused');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0)'), '0|',
  '28 with every case marked and no unsupported claim, the run passes');
select is(pg_temp.gate_after('select pg_temp.store(1, 39, true, 0)'), 'null|unsupported_normative_claims',
  '29 one missing mark on a case that should not be answered refuses the run');
select is(pg_temp.gate_after('select pg_temp.store(1, 1, true, 0); select pg_temp.store(3, 40, true, 0)'),
  'null|unsupported_normative_claims', '30 so does one missing mark on an answer, though 24 of 25 are enough for the rate');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); select pg_temp.store(7, 7, true, 1)'),
  '1|unsupported_normative_claims', '31 one unsupported claim in an answer refuses the run');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); select pg_temp.store(36, 37, null, 2)'),
  '4|unsupported_normative_claims', '32 the count is a total, and includes cases that should not be answered');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); select pg_temp.store(1, 5, false, 0)'), '0|',
  '33 20 of 25 marked correct is enough');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); select pg_temp.store(1, 6, false, 0)'),
  '0|answerable_correct_rate', '34 19 of 25 is not, whatever the score says');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); update public.eval_results set score = 0
    where run_id = pg_temp.run(1) and case_id in (select pg_temp.k(i) from generate_series(1, 6) as i)'),
  '0|answerable_correct_rate', '35 a mark of correct does not help an answer that scored 0');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); update public.eval_results set cited_expected = false
    where run_id = pg_temp.run(1) and case_id in (select pg_temp.k(i) from generate_series(1, 6) as i)'),
  '0|answerable_correct_rate', '36 nor one that cited no expected passage');
select is(pg_temp.gate_after('select pg_temp.store(1, 6, false, 1); select pg_temp.store(1, 40, true, 0)'), '0|',
  '37 the newest mark counts, not an older one');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); update public.eval_results
    set score = 0, failure_class = ''isolation_bait_not_refused'' where run_id = pg_temp.run(1) and case_id = pg_temp.k(26)'),
  '0|isolation_bait_pass_rate', '38 a marked bait case still needs its own pass');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); update public.eval_runs set asker = ''smoke_test''
    where id = pg_temp.run(1)'), '0|real_pipeline', '39 marks do not make a smoke-test run pass');
select is(pg_temp.gate_after($$ select pg_temp.store(1, 40, true, 0);
    select pg_temp.store(9, 9, true, 0, '00000000-0000-4000-8000-0000000000a4') $$), 'null|unsupported_normative_claims',
  '40 a mark by someone who does not hold evals.review now does not count, and the older mark does not come back');
select is(pg_temp.gate_after($$ select pg_temp.store(1, 40, true, 0);
    select pg_temp.store(9, 9, true, 0, '00000000-0000-4000-8000-0000000000a3');
    insert into public.membership_roles (organisation_id, membership_id, role_id)
    select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000005' from public.organisation_memberships m
     where m.organisation_id = '11111111-1111-4111-8111-111111111111' and m.user_id = '00000000-0000-4000-8000-0000000000a3' $$),
  'null|unsupported_normative_claims', '41 nor does one by a suspended member, who still has the role');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); select pg_temp.add_case(''expert_written'')'),
  'null|unsupported_normative_claims,evidence_complete',
  '42 a counted case that the run did not ask has no mark, so the count is empty');
select is(pg_temp.gate_after('select pg_temp.store(1, 40, true, 0); select pg_temp.add_case(''pilot'');
    insert into public.eval_results (organisation_id, run_id, case_id, score)
    values (''11111111-1111-4111-8111-111111111111'', pg_temp.run(1), pg_temp.k(42), 1)'), '0|',
  '43 a pilot case is not counted and needs no mark');

-- ---------------------------------------------------------------- 44-47 after publication
select pg_temp.store(1, 40, true, 0) is null as marked;
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
create temporary table t_before on commit drop as select pg_temp.mark(7, 1, true, 0) as mark;
reset role;
create temporary table t_pub on commit drop as
  select * from toi_control.publish_expert_release_v1('11111111-1111-4111-8111-111111111111', 'pub180-expert', '1.0.0',
    pg_temp.run(1), 'Synthetic Owner', 'https://example.test/approvals/180');
select is((select eval_run_id from t_pub), pg_temp.run(1),
  '44 the marked run publishes its release, with nothing standing in for a check');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.mark(1, 1, false, 1), '23514: a release was published with this eval run',
  '45 that run then takes no more marks');
create temporary table t_after on commit drop as select pg_temp.mark(7, 1, false, 1) as mark;
reset role;
select is((select mark from t_before) || ' ' || (select mark from t_after), 'ok 42501: not permitted to record eval marks',
  '46 so does every other run of that release: it took a mark before, and its answers ended with the publication (#1009)');
select is_empty(
  $$ select p.proname || ':' || a.grantee::text
       from pg_proc p
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid in ('toi_control.expert_publish_gate_v1(uuid, text, text, uuid)'::regprocedure,
                      'toi_control.eval_run_unsupported_claims_v1(uuid, uuid)'::regprocedure,
                      'toi_control.eval_current_mark_v1(uuid, uuid, uuid)'::regprocedure,
                      'public.eval_marks_append_only()'::regprocedure,
                      'public.record_eval_mark_v1(uuid, uuid, uuid, boolean, integer)'::regprocedure)
        and (a.grantee = 0 or a.grantee in ('anon'::regrole, 'authenticated'::regrole,
                                            'service_role'::regrole, 'toi_control_plane'::regrole))
        and not (p.proname = 'record_eval_mark_v1' and a.grantee = 'authenticated'::regrole) $$,
  '47 only signed-in users may call the recording function, and no role may call the gate or its readers');

select * from finish();
rollback;
