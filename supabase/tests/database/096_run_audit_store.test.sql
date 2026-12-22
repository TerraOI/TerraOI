-- T-313: the durable F22 run audit (#297 D-9, F40, #98). Slot 096.
-- The functions run here as their owner: no role is granted yet (#134 names none for this path), and
-- tests 10-14 pin exactly that, so the migration that grants one has to change them.
begin;
create extension if not exists pgtap with schema extensions;

select plan(82);

-- ---------------------------------------------------------------- 1-14 shape and privileges
select has_schema('run_audit', '1 run_audit schema exists');
select has_table('public', 'run_audit_attempts', '2 attempts table exists');
select has_table('public', 'run_audit_commits', '3 commits table exists');
select has_table('public', 'run_audit_outcomes', '4 outcomes table exists');
select is((select count(*)::integer from pg_class c
            where c.oid in ('public.run_audit_attempts'::regclass, 'public.run_audit_commits'::regclass,
                            'public.run_audit_outcomes'::regclass) and c.relrowsecurity),
  3, '5 all three tables have RLS on');
select is((select count(*)::integer from pg_policies
            where schemaname = 'public' and tablename like 'run_audit_%'),
  0, '6 no policy opens them: the functions are the only way in');
select is((select count(*)::integer from pg_attribute a
            where a.attrelid in ('public.run_audit_attempts'::regclass, 'public.run_audit_commits'::regclass,
                                 'public.run_audit_outcomes'::regclass)
              and a.attname = 'organisation_id' and a.attnotnull),
  3, '7 all three carry a required organisation_id');
select is_empty($$
  select r.role_name || ' ' || t.table_name || ' ' || p.privilege
    from unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)
   cross join unnest(array['public.run_audit_attempts', 'public.run_audit_commits',
                           'public.run_audit_outcomes']) as t(table_name)
   cross join unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger'])
              as p(privilege)
   where has_table_privilege(r.role_name, t.table_name, p.privilege)
$$, '8 anon, authenticated and service_role hold no privilege on the tables');
select is_empty($$
  select c.relname::text || ' ' || a.privilege_type
    from pg_class c
   cross join lateral aclexplode(c.relacl) a
   where c.relname in ('run_audit_attempts', 'run_audit_commits', 'run_audit_outcomes')
     and a.grantee <> c.relowner
$$, '9 no grantee but the owner is on the tables, PUBLIC included');
select is((select count(*)::integer from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'run_audit'),
  9, '10 the schema holds nine functions, so 11-14 match live objects');
select is_empty($$
  select r.role_name || ' ' || p.oid::regprocedure::text
    from unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)
   cross join pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'run_audit' and has_function_privilege(r.role_name, p.oid, 'execute')
$$, '11 anon, authenticated and service_role can execute none of them');
select is_empty($$
  select p.oid::regprocedure::text
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
   where n.nspname = 'run_audit' and a.grantee <> p.proowner
$$, '12 no grantee but the owner holds execute, PUBLIC and toi_budget_ledger included');
select is_empty($$
  select r.role_name
    from unnest(array['anon', 'authenticated', 'service_role', 'toi_budget_ledger']) as r(role_name)
   where has_schema_privilege(r.role_name, 'run_audit', 'usage')
$$, '13 no request role, and no other server path''s role, has usage on the schema');
select is_empty($$
  select p.oid::regprocedure::text
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'run_audit'
     and (not ('search_path=""' = any (coalesce(p.proconfig, '{}'::text[])))
          or (not p.prosecdef and p.proname not in ('skips_are_valid_v1', 'route_is_valid_v1')))
$$, '14 every function pins an empty search_path, and all but the two pure checks are SECURITY DEFINER');

-- ---------------------------------------------------------------- fixtures
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('96a00000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-doc-expert'),
  ('96a00000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000b1', 'uav-doc-expert');
-- …01 the main run; …02 makes no attempt; …03 is confidential; …04 is for refusals; …05 is company2's;
-- …06 and …07 are completed before any commit.
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key,
                               expert_key, status, data_class, policy_revision) values
  ('96b00000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '96a00000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2', 'idem-96-1', 'uav-doc-expert', 'running', 'internal', 3),
  ('96b00000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', '96a00000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2', 'idem-96-2', 'uav-doc-expert', 'running', 'internal', 3),
  ('96b00000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', '96a00000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2', 'idem-96-3', 'uav-doc-expert', 'running', 'client_confidential', 3),
  ('96b00000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111', '96a00000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2', 'idem-96-4', 'uav-doc-expert', 'running', 'internal', 3),
  ('96b00000-0000-4000-8000-000000000005', '22222222-2222-4222-8222-222222222222', '96a00000-0000-4000-8000-000000000002',
   '00000000-0000-4000-8000-0000000000b1', 'idem-96-5', 'uav-doc-expert', 'running', 'internal', 3),
  ('96b00000-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111111', '96a00000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2', 'idem-96-6', 'uav-doc-expert', 'running', 'internal', 3),
  ('96b00000-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111111', '96a00000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2', 'idem-96-7', 'uav-doc-expert', 'running', 'internal', 3);

-- Each helper answers 'ok' or the function's result, or the SQLSTATE it raised.
create function pg_temp.append(
  p_run uuid, p_attempt text,
  p_org uuid default '11111111-1111-4111-8111-111111111111',
  p_provider text default 'local_box', p_position integer default 1, p_tier text default 'small',
  p_outcome text default 'answered', p_model text default 'open-weights-alpha',
  p_matrix text default '7', p_in bigint default 40, p_out bigint default 60,
  p_reconciled text default 'settled', p_at timestamptz default '2026-12-22T16:00:00Z'
) returns text language plpgsql as $$
begin
  perform run_audit.append_attempt_v1(p_org, p_run, p_attempt, p_provider, p_position, p_tier,
    p_outcome, p_model, p_matrix, p_in, p_out, p_reconciled, p_at);
  return 'ok';
exception when others then
  return sqlstate;
end;
$$;
create function pg_temp.commit_run(
  p_run uuid,
  p_org uuid default '11111111-1111-4111-8111-111111111111',
  p_status text default 'answered', p_marker text default null, p_ids text[] default '{}',
  p_class text default 'internal', p_matrix text default '7',
  p_skips jsonb default null, p_route jsonb default null,
  p_conversation uuid default null, p_expert text default 'uav-doc-expert',
  p_versions text[] default array['uav-doc-expert@1'], p_generations integer[] default array[2],
  p_fingerprint text default 'fp:10:abc', p_delivered bigint default 4
) returns text language plpgsql as $$
declare
  v_result text;
begin
  select c.result into v_result
    from run_audit.commit_run_v1(p_org, p_run, p_conversation, p_expert, p_versions, p_generations,
      p_delivered, p_class, p_status, p_fingerprint, p_matrix, p_marker, p_skips, p_route, p_ids) c;
  return v_result;
exception when others then
  return sqlstate;
end;
$$;
create function pg_temp.outcome(
  p_run uuid, p_outcome text, p_org uuid default '11111111-1111-4111-8111-111111111111'
) returns text language plpgsql as $$
declare
  v_result text;
begin
  select o.result into v_result from run_audit.record_outcome_v1(p_org, p_run, p_outcome) o;
  return v_result;
exception when others then
  return sqlstate;
end;
$$;

-- ---------------------------------------------------------------- 15-31 attempts
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'r1:1:compose', p_outcome => 'timeout',
                         p_model => null, p_reconciled => 'ambiguous'),
  'ok', '15 an ambiguous attempt is recorded before any commit');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'r1:2:compose', p_provider => 'claude',
                         p_position => 2, p_tier => 'large'),
  'ok', '16 the answering attempt is recorded');
select is((select string_agg(concat_ws('|', a.attempt_id, a.provider_key, a.chain_position, a.capability_tier,
                                       a.outcome, coalesce(a.model, '-'), a.matrix_revision,
                                       a.reserved_input_units, a.reserved_output_units, a.reconciled), ' ')
             from run_audit.list_attempts_v1('11111111-1111-4111-8111-111111111111',
                                             '96b00000-0000-4000-8000-000000000001') a),
  'r1:1:compose|local_box|1|small|timeout|-|7|40|60|ambiguous '
  || 'r1:2:compose|claude|2|large|answered|open-weights-alpha|7|40|60|settled',
  '17 both come back in order, with chain position and tier (F40, #475)');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'r1:2:compose', p_provider => 'claude',
                         p_position => 2, p_tier => 'large', p_at => '2026-12-22T17:00:00Z'),
  'ok', '18 the same attempt again is accepted, even at a later clock');
select is((select count(*)::text || ' ' || max(recorded_at at time zone 'UTC')::text
             from public.run_audit_attempts
            where run_id = '96b00000-0000-4000-8000-000000000001' and attempt_id = 'r1:2:compose'),
  '1 2026-12-22 16:00:00', '19 and stays one row with its first time');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'r1:2:compose', p_provider => 'claude',
                         p_position => 2, p_tier => 'large', p_outcome => 'timeout'),
  '23505', '20 a replay with another outcome is a conflict');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'r1:2:compose', p_provider => 'claude',
                         p_position => 2, p_tier => 'large', p_model => null),
  '23505', '21 a replay that drops the model is a conflict (null is compared, not skipped)');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'r1:2:compose', p_provider => 'claude',
                         p_position => 2, p_tier => 'large', p_in => 41),
  '23505', '22 a replay with another reservation is a conflict');
select is((select outcome || '|' || model || '|' || reserved_input_units from public.run_audit_attempts
            where run_id = '96b00000-0000-4000-8000-000000000001' and attempt_id = 'r1:2:compose'),
  'answered|open-weights-alpha|40', '23 and none of them changed the first record');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'x', p_org => '22222222-2222-4222-8222-222222222222'),
  'P0002', '24 company2 cannot write to company1''s run');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000005', 'x'),
  'P0002', '25 nor company1 to company2''s: the pair must match the stored run');
select is(pg_temp.append('96e00000-0000-4000-8000-000000000001', 'x'),
  'P0002', '26 a run with no agent_runs row (an eval run) is refused, not stored unchecked');
select is(pg_temp.append(null, 'x'), 'P0002', '27 a null run is refused');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000004', 'x', p_model => 'https://x.test/o.pdf'),
  '23514', '28 a URL is not a model');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000004', 'x', p_model => 'text of a document'),
  '23514', '29 nor is prose');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000004', 'x', p_outcome => 'fine'),
  '23514', '30 the outcome set is closed');
select is((select count(*)::integer from run_audit.list_attempts_v1(
             '22222222-2222-4222-8222-222222222222', '96b00000-0000-4000-8000-000000000001')),
  0, '31 company2 lists nothing of company1''s run');

-- ---------------------------------------------------------------- 32-46 commit refusals
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000001', 'withheld'),
  'not_committed', '32 no outcome before the commit');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001', p_org => '22222222-2222-4222-8222-222222222222'),
  'P0002', '33 company2 cannot commit company1''s run');
select is(pg_temp.commit_run('96e00000-0000-4000-8000-000000000001', p_status => 'refused', p_marker => 'no_evidence'),
  'P0002', '34 a run with no agent_runs row cannot be committed, marker or not');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001', p_expert => 'gpr-doc-expert'),
  '22023', '35 the expert must be the stored run''s');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001',
                             p_conversation => '96a00000-0000-4000-8000-000000000002'),
  '22023', '36 the conversation must be the stored run''s');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001', p_ids => array['r1:1:compose', 'r1:9:compose']),
  'missing_attempts', '37 an attempt the ledger does not hold stops the commit');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000002'),
  'missing_attempts', '38 a run with no attempt needs a refusal marker');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000002', p_marker => 'no_evidence'),
  '23514', '39 a marker does not excuse an answered run');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000002', p_status => 'refused', p_marker => 'because'),
  '23514', '40 the marker set is closed');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001', p_fingerprint => 'The altitude is 120 m.'),
  '23514', '41 answer text is not a fingerprint');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001', p_versions => array['https://x.test/signed']),
  '22023', '42 a URL is not an expert version');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001', p_class => 'secret'),
  '22023', '43 the data class is one of the four');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001',
            p_skips => '[{"providerKey":"claude","reason":"switched_off","prompt":"text"}]'),
  '22023', '44 a skip with an extra key is refused');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001',
            p_route => '{"eligible":[],"skipped":[],"matrixRevision":7,"task":"verify","dataClass":"internal","text":"x"}'),
  '22023', '45 a route with an extra key is refused');
select is((select count(*)::integer from public.run_audit_commits),
  0, '46 none of the refusals left a commit');

-- ---------------------------------------------------------------- 47-59 commits
select is(run_audit.is_committed_v1('11111111-1111-4111-8111-111111111111', '96b00000-0000-4000-8000-000000000001'),
  false, '47 not committed yet');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001',
            p_ids => array['r1:1:compose', 'r1:2:compose'],
            p_conversation => '96a00000-0000-4000-8000-000000000001',
            p_skips => '[{"providerKey":"workers_ai","reason":"switched_off"}]',
            p_route => '{"eligible":[{"providerKey":"claude","chainPosition":2,"capabilityTier":"large","costRank":3,"model":"m-1"}],"skipped":[{"providerKey":"local_box","reason":"composed_the_answer"}],"matrixRevision":7,"task":"verify","dataClass":"internal"}'),
  'committed', '48 the run commits over its recorded attempts');
select is((select concat_ws('|', expert_key, attempt_count, policy_revision_started, policy_revision_delivered,
                            data_class, answer_status, coalesce(refusal_marker, '-'))
             from public.run_audit_commits where run_id = '96b00000-0000-4000-8000-000000000001'),
  'uav-doc-expert|2|3|4|internal|answered|-',
  '49 with the stored run''s start revision, the delivery revision and the attempt count (#98)');
select is((select compose_skipped #>> '{0,reason}' || '|' || (verifier_route #>> '{eligible,0,model}')
             from public.run_audit_commits where run_id = '96b00000-0000-4000-8000-000000000001'),
  'switched_off|m-1', '50 composeSkipped and verifierRoute are stored (F40)');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001', p_status => 'refused'),
  'already_committed', '51 a second commit is refused');
select is((select count(*)::text || ' ' || min(answer_status) from public.run_audit_commits
            where run_id = '96b00000-0000-4000-8000-000000000001'),
  '1 answered', '52 and changes nothing');
select is(run_audit.is_committed_v1('11111111-1111-4111-8111-111111111111', '96b00000-0000-4000-8000-000000000001'),
  true, '53 the run reads as committed');
select is(run_audit.is_committed_v1('22222222-2222-4222-8222-222222222222', '96b00000-0000-4000-8000-000000000001'),
  false, '54 but not to company2');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'r1:3:compose'),
  '55000', '55 no new attempt after the commit');
select is(pg_temp.append('96b00000-0000-4000-8000-000000000001', 'r1:2:compose', p_provider => 'claude',
                         p_position => 2, p_tier => 'large'),
  'ok', '56 an identical replay after it is still a no-op');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000002', p_status => 'refused',
                             p_marker => 'no_evidence', p_matrix => null),
  'committed', '57 a zero-attempt run commits with a refusal marker');
select is((select concat_ws('|', attempt_count, refusal_marker, coalesce(matrix_revision, '-'),
                            compose_skipped is null, verifier_route is null)
             from public.run_audit_commits where run_id = '96b00000-0000-4000-8000-000000000002'),
  '0|no_evidence|-|t|t', '58 and says so, with no invented matrix or route');
do $$
begin
  perform pg_temp.append('96b00000-0000-4000-8000-000000000003', 'r3:1:compose');
  perform pg_temp.commit_run('96b00000-0000-4000-8000-000000000003', p_class => 'public');
end;
$$;
select is((select data_class from public.run_audit_commits where run_id = '96b00000-0000-4000-8000-000000000003'),
  'client_confidential', '59 the audit never carries a lower class than the run it describes (plan §6.2)');

-- ---------------------------------------------------------------- 60-69 outcomes
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000001', 'delivered'),
  'run_not_completed', '60 delivered is refused while the stored run has no answer');
-- What chat_complete_run_v1 writes: the status, the stored answer and the completion time together.
update public.agent_runs
   set status = 'answered', answer_status = 'answered', completed_at = now(),
       answer_json = '{"summary":"Synthetic answer.","claims":[],"unknowns":[]}'
 where id = '96b00000-0000-4000-8000-000000000001';
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000001', 'delivered'),
  'recorded', '61 and recorded once the completion attempt succeeded');
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000001', 'delivered'),
  'recorded', '62 the same outcome again is idempotent');
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000001', 'withheld'),
  'outcome_conflict', '63 the other one is a conflict');
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000002', 'withheld'),
  'recorded', '64 withheld needs no completed run: the completion attempt failed');
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000003', 'lost'),
  '23514', '65 the outcome set is closed');
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000003', 'withheld', '22222222-2222-4222-8222-222222222222'),
  'P0002', '66 company2 cannot record an outcome for company1''s run');
select is((select string_agg(right(run_id::text, 1) || ':' || outcome, ' ' order by run_id)
             from public.run_audit_outcomes),
  '1:delivered 2:withheld', '67 one record per run, as recorded');

-- A run can be closed without an answer (a sweep of stale runs): completed_at alone is not proof.
do $$
begin
  perform pg_temp.commit_run('96b00000-0000-4000-8000-000000000004', p_status => 'unavailable',
                             p_marker => 'provider_unavailable');
end;
$$;
update public.agent_runs set status = 'unavailable', completed_at = now()
 where id = '96b00000-0000-4000-8000-000000000004';
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000004', 'delivered'),
  'run_not_completed', '68 delivered is refused for a run closed with no stored answer');
select is(pg_temp.outcome('96b00000-0000-4000-8000-000000000004', 'withheld'),
  'recorded', '69 and withheld is recorded for it');

-- ---------------------------------------------------------------- 70-73 audit first, then complete (D-9)
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000001'),
  'already_committed', '70 a repeat commit after completion still answers already_committed');
do $$
begin
  perform pg_temp.append('96b00000-0000-4000-8000-000000000006', 'r6:1:compose');
end;
$$;
update public.agent_runs
   set status = 'answered', answer_status = 'answered', completed_at = now(),
       answer_json = '{"summary":"Synthetic answer.","claims":[],"unknowns":[]}'
 where id = '96b00000-0000-4000-8000-000000000006';
update public.agent_runs set status = 'unavailable', completed_at = now()
 where id = '96b00000-0000-4000-8000-000000000007';
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000006', p_ids => array['r6:1:compose']),
  '55000', '71 a first commit is refused once the answer is stored');
select is(pg_temp.commit_run('96b00000-0000-4000-8000-000000000007', p_status => 'unavailable',
                             p_marker => 'provider_unavailable'),
  '55000', '72 and once the run was closed with no answer');
select is((select count(*)::integer from public.run_audit_commits
            where run_id in ('96b00000-0000-4000-8000-000000000006', '96b00000-0000-4000-8000-000000000007')),
  0, '73 neither refusal left a commit');

-- ---------------------------------------------------------------- 74-82 append-only, even for the owner
select throws_ok('update public.run_audit_attempts set outcome = ''answered''', '23514', null,
  '74 attempts cannot be updated');
select throws_ok('delete from public.run_audit_attempts', '23514', null, '75 or deleted');
select throws_ok('update public.run_audit_commits set answer_status = ''refused''', '23514', null,
  '76 commits cannot be updated');
select throws_ok('delete from public.run_audit_commits where attempt_count = 0', '23514', null, '77 or deleted');
select throws_ok('update public.run_audit_outcomes set outcome = ''delivered''', '23514', null,
  '78 outcomes cannot be updated');
select throws_ok('delete from public.run_audit_outcomes', '23514', null, '79 or deleted');
select throws_ok('truncate public.run_audit_attempts', '23514', null, '80 truncate is refused too');
select throws_ok(
  'delete from public.agent_runs where id = ''96b00000-0000-4000-8000-000000000003''', '23503', null,
  '81 an audited run cannot be deleted from under its audit');
select is((select count(*)::integer from public.run_audit_attempts)
          + (select count(*)::integer from public.run_audit_commits)
          + (select count(*)::integer from public.run_audit_outcomes),
  11, '82 every row is still there: 4 attempts, 4 commits, 3 outcomes');

select * from finish();
rollback;
