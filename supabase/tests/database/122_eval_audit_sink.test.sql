-- T-312 (#832 option 1, #475): the eval run's own audit sink, and the tier that answered each eval case.
-- Migration: 20261223170000_eval_audit_sink.sql. Slot 122.
-- a1 is in Site A with evals.review admin; a2 is a reviewer outside Site A; a3 is suspended; b1 is
-- company2's reviewer. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(35);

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

create function pg_temp.attempt(p_case uuid, p_id text, p_extra jsonb default '{}'::jsonb) returns jsonb
language sql as $$
  select jsonb_build_object(
    'case_id', p_case,
    'attempt_id', p_id,
    'chain_position', 1,
    'capability_tier', 'medium',
    'outcome', 'answered',
    'data_class', 'public',
    'matrix_revision', '7',
    'reserved_input_units', 40,
    'reserved_output_units', 600,
    'reconciled', 'settled',
    'recorded_at', '2026-12-23T17:00:00Z'
  ) || p_extra;
$$;

create function pg_temp.record(p_run jsonb, p_results jsonb,
                               p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $$
declare
  v_id uuid;
begin
  v_id := public.record_eval_run_v1(p_org, p_run, p_results);
  return v_id::text;
exception when others then
  return sqlstate;
end;
$$;

create function pg_temp.run_body(p_audit jsonb) returns jsonb language sql as $$
  select jsonb_build_object(
    'expert_key', 'uav-expert',
    'expert_version', '1.0.0-test',
    'chain_config', jsonb_build_object('compose', jsonb_build_array('local_box', 'workers_ai')),
    'corpus_generation', 'synth-corpus-122',
    'status', 'completed',
    'audit_attempts', p_audit
  );
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
values
  ('e8320000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'T122-01', 'uav-expert',
   'approved', 'expert_written', 'answerable', 'Synthetic eval audit question 1.', 'internal',
   '{}'::jsonb, '00000000-0000-4000-8000-0000000000a1', 'builder-agent', '2026-12-23',
   '00000000-0000-4000-8000-0000000000a2', now()),
  ('e8320000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'T122-02', 'uav-expert',
   'approved', 'expert_written', 'answerable', 'Synthetic eval audit question 2.', 'client_confidential',
   '{"expectedSource": "SYNTH-UAV-0002 page:1 sourceVersionId:71000000-0000-4000-8000-000000000002"}'::jsonb,
   '00000000-0000-4000-8000-0000000000a1', 'builder-agent', '2026-12-23',
   '00000000-0000-4000-8000-0000000000a2', now()),
  ('e8320000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'T122-03', 'gpr-expert',
   'approved', 'expert_written', 'answerable', 'Synthetic eval audit question 3.', 'internal',
   '{}'::jsonb, '00000000-0000-4000-8000-0000000000a1', 'builder-agent', '2026-12-23',
   '00000000-0000-4000-8000-0000000000a2', now()),
  ('e8320000-0000-4000-8000-0000000000b1', '22222222-2222-4222-8222-222222222222', 'T122-B1', 'uav-expert',
   'approved', 'expert_written', 'answerable', 'Synthetic eval audit question b1.', 'internal',
   '{}'::jsonb, '00000000-0000-4000-8000-0000000000b1', 'builder-agent', '2026-12-23',
   '00000000-0000-4000-8000-0000000000b1', now());

create temporary table t_before on commit drop as
  select (select count(*) from public.agent_runs) as runs,
         (select count(*) from public.run_audit_attempts) as audit;

-- ---------------------------------------------------------------- 1-6 shape
select has_table('public', 'eval_audit_attempts', '1 public.eval_audit_attempts exists (#832)');
select ok(
  (select relrowsecurity from pg_class where oid = 'public.eval_audit_attempts'::regclass),
  '2 eval_audit_attempts has RLS enabled');
select has_column('public', 'eval_results', 'answered_chain_position',
  '3 eval_results records the chain position that answered (#475)');
select has_column('public', 'eval_results', 'answered_capability_tier',
  '4 eval_results records the tier label that answered (#475)');
select is_empty(
  $$ select a.attname::text from pg_attribute a
      where a.attrelid in ('public.eval_results'::regclass, 'public.eval_audit_attempts'::regclass)
        and a.attnum > 0 and not a.attisdropped
        and a.attname in ('provider_key', 'provider', 'provider_name', 'model', 'model_name') $$,
  '5 neither eval_results nor eval_audit_attempts stores a provider or model name (§9.3, #475)');
select is_empty(
  $$ select c.conname::text from pg_constraint c
      where c.conrelid = 'public.eval_audit_attempts'::regclass
        and c.contype = 'f'
        and c.confrelid = 'public.agent_runs'::regclass $$,
  '6 eval audit attempts are bound to eval_runs, never to agent_runs (#832)');

-- ---------------------------------------------------------------- 7-12 recording with the eval run
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
create temporary table t_run on commit drop as
  select pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122:1:compose:case:T122-01',
        jsonb_build_object('outcome', 'timeout', 'reconciled', 'released')),
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122:2:compose:case:T122-01',
        jsonb_build_object('chain_position', 2, 'capability_tier', 'large')),
      pg_temp.attempt('e8320000-0000-4000-8000-000000000002', 'r122:1:compose:case:T122-02',
        jsonb_build_object('data_class', 'public'))
    )),
    jsonb_build_array(
      jsonb_build_object('case_id', 'e8320000-0000-4000-8000-000000000001', 'score', 1, 'evidence', '[]'::jsonb,
        'answered_chain_position', 2, 'answered_capability_tier', 'large'),
      jsonb_build_object('case_id', 'e8320000-0000-4000-8000-000000000002', 'score', null,
        'failure_class', 'provider_outage', 'evidence', '[]'::jsonb)
    )
  ) as run_id;

select ok(
  (select run_id from t_run) ~ '^[0-9a-f-]{36}$',
  '7 record_eval_run_v1 records an eval run with its audit attempts');
select is(
  (select count(*)::int from public.eval_audit_attempts where run_id::text = (select run_id from t_run)),
  3,
  '8 the eval run''s audit attempts are recorded with the eval run (#832)');
select is(
  (select answered_chain_position || ':' || answered_capability_tier from public.eval_results
    where run_id::text = (select run_id from t_run) and case_id = 'e8320000-0000-4000-8000-000000000001'),
  '2:large',
  '9 the result records the chain position and tier label that answered (#475)');
select is(
  (select count(*)::int from public.eval_results
    where run_id::text = (select run_id from t_run) and case_id = 'e8320000-0000-4000-8000-000000000002'
      and answered_chain_position is null and answered_capability_tier is null),
  1,
  '10 a case no tier answered records no tier');
select is(
  (select data_class from public.eval_audit_attempts
    where run_id::text = (select run_id from t_run) and attempt_id = 'r122:1:compose:case:T122-01'),
  'internal',
  '11 an audit attempt is never classed below its case (§6.2)');
select is(
  (select data_class from public.eval_audit_attempts
    where run_id::text = (select run_id from t_run) and attempt_id = 'r122:1:compose:case:T122-02'),
  'client_confidential',
  '12 a stated lower class does not lower the case''s class (§6.2)');

-- ---------------------------------------------------------------- 13-20 refusals
select is(
  pg_temp.record(
    pg_temp.run_body('[]'::jsonb),
    jsonb_build_array(jsonb_build_object('case_id', 'e8320000-0000-4000-8000-000000000001', 'score', 1,
      'answered_chain_position', 1, 'answered_capability_tier', 'Claude Opus'))),
  '22023',
  '13 a provider display name is refused as a tier label (#475)');
select is(
  pg_temp.record(
    pg_temp.run_body('[]'::jsonb),
    jsonb_build_array(jsonb_build_object('case_id', 'e8320000-0000-4000-8000-000000000001', 'score', 1,
      'answered_chain_position', 1))),
  '22023',
  '14 a chain position without its tier label is refused');
select is(
  pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122-x1',
        jsonb_build_object('provider_key', 'local_box')))),
    '[]'::jsonb),
  '22023',
  '15 an audit attempt carrying a provider key is refused');
select is(
  pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122-x2',
        jsonb_build_object('capability_tier', 'Claude Opus')))),
    '[]'::jsonb),
  '22023',
  '16 an audit attempt with a provider display name as its tier is refused');
select is(
  pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-0000000000b1', 'r122-x3'))),
    '[]'::jsonb),
  '42501',
  '17 an audit attempt for another tenant''s case is refused');
select is(
  pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-000000000003', 'r122-x4'))),
    '[]'::jsonb),
  '42501',
  '18 an audit attempt for another expert''s case is refused');
select is(
  pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122-x5'),
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122-x5'))),
    '[]'::jsonb),
  '23505',
  '19 the same audit attempt twice in one run is refused');
select is(
  (select count(*)::int from public.eval_runs where corpus_generation = 'synth-corpus-122'),
  1,
  '20 a refused run leaves no run row behind');

-- ---------------------------------------------------------------- 21-23 data class and discarded runs
create temporary table t_raised on commit drop as
  select pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122-r1',
        jsonb_build_object('data_class', 'restricted'))))
      || jsonb_build_object('status', 'discarded'),
    '[]'::jsonb) as run_id;
select is(
  (select data_class from public.eval_audit_attempts
    where run_id::text = (select run_id from t_raised)),
  'restricted',
  '21 a discarded run keeps its audit, at the highest stated class (§6.2)');
select is(
  (select count(*)::int from public.eval_audit_attempts a
    where a.run_id::text = (select run_id from t_raised)),
  1,
  '22 a discarded run''s calls are still recorded with it');
select is(
  pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122-x6',
        jsonb_build_object('data_class', 'secret')))),
    '[]'::jsonb),
  '22023',
  '23 an unknown data class on an audit attempt is refused');

-- ---------------------------------------------------------------- 24-29 isolation
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b1');
select is(
  (select count(*)::int from public.eval_audit_attempts where case_id::text like 'e8320000%'),
  0,
  '24 another tenant''s member reads no eval audit attempt');
select is(
  pg_temp.record(
    pg_temp.run_body(jsonb_build_array(pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122-x7'))),
    '[]'::jsonb,
    '11111111-1111-4111-8111-111111111111'),
  '28000',
  '25 another tenant''s member cannot record an eval run in company1');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a3');
select is(
  (select count(*)::int from public.eval_audit_attempts where case_id::text like 'e8320000%'),
  0,
  '26 a suspended member reads no eval audit attempt');
select is(
  pg_temp.record(
    pg_temp.run_body('[]'::jsonb),
    '[]'::jsonb),
  '28000',
  '27 a suspended member cannot record an eval run');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(
  (select count(*)::int from public.eval_audit_attempts where case_id = 'e8320000-0000-4000-8000-000000000002'),
  0,
  '28 a reviewer outside the case''s project reads no audit attempt of that case (ADR-0016)');
select is(
  (select count(*)::int from public.eval_audit_attempts where case_id = 'e8320000-0000-4000-8000-000000000001'),
  3,
  '29 a reviewer who may read the case reads its audit attempts');

-- ---------------------------------------------------------------- 30-32 append-only and the production store
reset role;
select is(
  pg_temp.try_sql($$ update public.eval_audit_attempts set outcome = 'timeout' where case_id::text like 'e8320000%' $$),
  '23514',
  '30 an eval audit attempt cannot be updated');
select is(
  pg_temp.try_sql($$ delete from public.eval_audit_attempts where case_id::text like 'e8320000%' $$),
  '23514',
  '31 an eval audit attempt cannot be deleted');
select is(
  pg_temp.try_sql($$ truncate public.eval_audit_attempts $$),
  '23514',
  '32 an eval audit attempt cannot be truncated');
select is(
  (select count(*) from public.agent_runs) - (select runs from t_before),
  0::bigint,
  '33 recording eval runs creates no agent_runs row (#832)');
select is(
  pg_temp.try_sql(format(
    $$ select run_audit.append_attempt_v1('11111111-1111-4111-8111-111111111111', %L::uuid, 'r122-prod', 'local_box',
         1, 'medium', 'answered', null, '7', 1, 1, 'settled', now()) $$,
    (select run_id from t_run))),
  'P0002',
  '34 the production run-audit store still refuses an eval run, which has no agent_runs row (#832)');

-- ---------------------------------------------------------------- 35 a call built wrong (#636)
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select ok(
  pg_temp.record(
    pg_temp.run_body(jsonb_build_array(
      pg_temp.attempt('e8320000-0000-4000-8000-000000000001', 'r122-invalid',
        jsonb_build_object('outcome', 'invalid_request', 'reconciled', 'released')))),
    '[]'::jsonb) ~ '^[0-9a-f-]{36}$',
  '35 an eval run with a request refused as malformed is still recorded, under that outcome');
reset role;

select * from finish();
rollback;
