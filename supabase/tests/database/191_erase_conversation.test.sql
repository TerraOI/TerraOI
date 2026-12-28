-- T-407 (#687): the owner erases one conversation. Slot 191.
-- Every erasable text below carries ERASE-191. pg_temp.tables_with() reads every table of every schema of
-- ours, so a table added later that keeps such text fails test 14 without anyone listing it here.
begin;
create extension if not exists pgtap with schema extensions;

select plan(54);

-- ---------------------------------------------------------------- fixtures
create function pg_temp.tables_with(p_mark text) returns text language plpgsql as $$
declare
  v_table regclass;
  v_hit boolean;
  v_found text[] := '{}';
begin
  for v_table in
    select c.oid::regclass from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname in ('public', 'toi_control', 'toi_identity', 'intake', 'job_api')
     order by n.nspname::text, c.relname::text
  loop
    execute format('select exists (select 1 from %s t where t::text like %L)', v_table, '%' || p_mark || '%')
      into v_hit;
    if v_hit then v_found := v_found || v_table::text; end if;
  end loop;
  return array_to_string(v_found, ' ');
end;
$$;

-- c…01 is erased. c…02 is the same person's other conversation. c…03 belongs to company2.
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('19100000-0000-4000-8000-0000000000c1', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-doc-expert'),
  ('19100000-0000-4000-8000-0000000000c2', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-doc-expert'),
  ('19100000-0000-4000-8000-0000000000c3', '22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000b1', 'uav-doc-expert');
insert into public.messages (id, organisation_id, conversation_id, role, body_text, data_class) values
  ('19100000-0000-4000-8000-0000000000d1', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c1', 'user', 'ERASE-191 first question', 'internal'),
  ('19100000-0000-4000-8000-0000000000d2', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c1', 'user', 'ERASE-191 second question', 'internal'),
  ('19100000-0000-4000-8000-0000000000d3', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c2', 'user', 'KEEP-191 same person', 'internal'),
  ('19100000-0000-4000-8000-0000000000d4', '22222222-2222-4222-8222-222222222222', '19100000-0000-4000-8000-0000000000c3', 'user', 'KEEP-191 other company', 'internal');
-- r…01 is completed, cited and audited. r…02 is still running. r…03 is the kept conversation's.
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, user_message_id, idempotency_key,
                               expert_key, status, data_class, policy_revision) values
  ('19100000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c1',
   '00000000-0000-4000-8000-0000000000a2', '19100000-0000-4000-8000-0000000000d1', 'idem-191-1', 'uav-doc-expert', 'running', 'internal', 1),
  ('19100000-0000-4000-8000-0000000000e2', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c1',
   '00000000-0000-4000-8000-0000000000a2', '19100000-0000-4000-8000-0000000000d2', 'idem-191-2', 'uav-doc-expert', 'running', 'internal', 1),
  ('19100000-0000-4000-8000-0000000000e3', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c2',
   '00000000-0000-4000-8000-0000000000a2', '19100000-0000-4000-8000-0000000000d3', 'idem-191-3', 'uav-doc-expert', 'running', 'internal', 1);

create temp table t_answer as select jsonb_build_object('status', 'answered', 'dataClass', 'internal',
  'summary', 'ERASE-191 answer', 'claims', '[]'::jsonb) as body;
select run_audit.append_attempt_v1('11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000e1',
  'e1:1:compose', 'local_box', 1, 'small', 'answered', 'open-weights-alpha', '7', 40, 60, 'settled', now());
select run_audit.commit_run_v1('11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000e1', null,
  'uav-doc-expert', array['uav-doc-expert@1'], array[1], 1, 'internal', 'answered', (select body from t_answer), '7',
  null, null, null, '{}');
select run_audit.record_outcome_v1('11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000e1', 'delivered');
update public.agent_runs
   set status = 'answered', answer_status = 'answered', completed_at = now(), answer_json = (select body from t_answer)
 where id = '19100000-0000-4000-8000-0000000000e1';
insert into public.messages (id, organisation_id, conversation_id, role, body_text, data_class, run_id) values
  ('19100000-0000-4000-8000-0000000000d5', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c1',
   'assistant', 'ERASE-191 answer', 'internal', '19100000-0000-4000-8000-0000000000e1');
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id,
                                       quoted_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000e1', 'c1', 'chunk',
   '71000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000001', 'ERASE-191 quote', 'internal'),
  ('11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000e3', 'c1', 'chunk',
   '71000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000001', 'KEEP-191 quote', 'internal');
insert into public.chat_feedback (organisation_id, run_id, user_id, data_class, kind, correction_text)
select '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000e1',
       '00000000-0000-4000-8000-0000000000a2', 'internal', 'suggest_correction', 'ERASE-191 correction';

-- Rating an answer copies its question into eval_cases (#642), and a reviewer's edit can hold it again.
insert into public.eval_cases (id, organisation_id, case_key, expert_key, status, origin, case_type, question,
    data_class, payload, created_by, drafted_by, drafted_on, approved_by, approved_at,
    derived_from_run_id, derived_from_message_id) values
  ('19100000-0000-4000-8000-0000000000f1', '11111111-1111-4111-8111-111111111111', 'PILOT-191-1', 'uav-doc-expert',
   'approved', 'pilot', 'must_refuse', 'ERASE-191 first question', 'internal', '{"note":"ERASE-191 note"}',
   '00000000-0000-4000-8000-0000000000a2', 'pilot-feedback', current_date,
   '00000000-0000-4000-8000-0000000000a1', now(),
   '19100000-0000-4000-8000-0000000000e1', '19100000-0000-4000-8000-0000000000d5'),
  ('19100000-0000-4000-8000-0000000000f2', '11111111-1111-4111-8111-111111111111', 'PILOT-191-2', 'uav-doc-expert',
   'drafted', 'pilot', 'must_refuse', 'KEEP-191 same person', 'internal', '{}',
   '00000000-0000-4000-8000-0000000000a2', 'pilot-feedback', current_date, null, null,
   '19100000-0000-4000-8000-0000000000e3', null);
insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits) values
  ('11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000f1',
   '00000000-0000-4000-8000-0000000000a1', 'edit', '{"question":"ERASE-191 edited"}');
-- Two stored eval answers (#1016): one for the copied case, one for the case that stays.
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation, asker) values
  ('19100000-0000-4000-8000-000000000031', '11111111-1111-4111-8111-111111111111', 'uav-doc-expert', '1.0.0', 'synthetic-191', 'pipeline');
insert into public.eval_results (id, organisation_id, run_id, case_id, score) values
  ('19100000-0000-4000-8000-000000000032', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-000000000031', '19100000-0000-4000-8000-0000000000f1', 1),
  ('19100000-0000-4000-8000-000000000033', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-000000000031', '19100000-0000-4000-8000-0000000000f2', 1);
insert into public.eval_answers (result_id, organisation_id, answer, data_class, input_version_ids) values
  ('19100000-0000-4000-8000-000000000032', '11111111-1111-4111-8111-111111111111', '{"summary":"ERASE-191 eval answer"}', 'internal', '{}'),
  ('19100000-0000-4000-8000-000000000033', '11111111-1111-4111-8111-111111111111', '{"summary":"KEEP-191 eval answer"}', 'internal', '{}');
-- A note that the person saved from the answer: company knowledge with its own review and its own erasure.
insert into public.knowledge_submissions (id, organisation_id, collection_id, author_user_id, kind, proposed_text,
                                          data_class, agent_run_id)
select '19100000-0000-4000-8000-0000000000a9', c.organisation_id, c.id, '00000000-0000-4000-8000-0000000000a2',
       'answer', 'KEEP-191 saved note', c.data_class, '19100000-0000-4000-8000-0000000000e1'
  from public.knowledge_collections c
 where c.organisation_id = '11111111-1111-4111-8111-111111111111' and c.project_id is null
 order by c.id limit 1;

create temp table t_audit_before as
select (select jsonb_agg(to_jsonb(a) order by a.id) from public.run_audit_attempts a) as attempts,
       (select jsonb_agg(to_jsonb(c) order by c.id) from public.run_audit_commits c) as commits,
       (select jsonb_agg(to_jsonb(o) order by o.id) from public.run_audit_outcomes o) as outcomes;

-- ---------------------------------------------------------------- 1-7 before: a direct delete is refused
select is(pg_temp.tables_with('ERASE-191'),
  'agent_run_evidence agent_runs chat_feedback eval_answers eval_cases eval_reviews messages',
  '1 control: seven tables hold the text');
select throws_ok($$delete from public.conversations where id = '19100000-0000-4000-8000-0000000000c1'$$, '23514', null,
  '2 the owner cannot delete a conversation directly');
select throws_ok($$delete from public.messages where id = '19100000-0000-4000-8000-0000000000d2'$$, '23514', null,
  '3 or a message');
select throws_ok($$delete from public.agent_runs where id = '19100000-0000-4000-8000-0000000000e2'$$, '23514', null,
  '4 or a run without evidence or audit');
select throws_ok($$delete from public.agent_run_evidence where run_id = '19100000-0000-4000-8000-0000000000e1'$$, '23514', null,
  '5 or evidence');
select throws_ok('truncate public.conversations cascade', '23514', null, '6 or empty the tables');
select is_empty($$
  select r.name || ' ' || t.name || ' ' || p.name
    from unnest(array['anon', 'authenticated', 'service_role']) r(name)
   cross join unnest(array['public.conversations', 'public.messages', 'public.agent_runs', 'public.agent_run_evidence']) t(name)
   cross join unnest(array['delete', 'truncate']) p(name)
   where has_table_privilege(r.name, t.name, p.name)$$,
  '7 and no request role has the privilege');

-- ---------------------------------------------------------------- 8-13 refused calls change nothing
select throws_ok($$select toi_control.erase_conversation_v1('22222222-2222-4222-8222-222222222222',
  '19100000-0000-4000-8000-0000000000c1', 'person', 'synthetic operator')$$, 'P0002', null,
  '8 another organization''s id does not reach the conversation');
select throws_ok($$select toi_control.erase_conversation_v1('11111111-1111-4111-8111-111111111111',
  '19100000-0000-4000-8000-0000000000ff', 'person', 'synthetic operator')$$, 'P0002', null, '9 an unknown conversation');
select throws_ok($$select toi_control.erase_conversation_v1('11111111-1111-4111-8111-111111111111',
  '19100000-0000-4000-8000-0000000000c1', 'they asked about ERASE-191', 'synthetic operator')$$, '22023', null,
  '10 the reason is one of four words, so no content can enter the record');
select throws_ok($$select toi_control.erase_conversation_v1('11111111-1111-4111-8111-111111111111',
  '19100000-0000-4000-8000-0000000000c1', 'person', '  ')$$, '22023', null, '11 the operator must be named');
select throws_ok($$select toi_control.erase_conversation_v1(null, null, 'person', 'synthetic operator')$$, '22023', null,
  '12 both ids are required');
select is((select count(*)::integer from toi_control.erasures), 0, '13 no refused call left a record');

-- ---------------------------------------------------------------- 14-31 the erasure
create temp table t_done as
select toi_control.erase_conversation_v1('11111111-1111-4111-8111-111111111111',
  '19100000-0000-4000-8000-0000000000c1', 'person', 'synthetic operator') as id;

select is(pg_temp.tables_with('ERASE-191'), '', '14 no table holds the text any more');
select is(pg_temp.tables_with('KEEP-191'), 'agent_run_evidence eval_answers eval_cases knowledge_submissions messages',
  '15 the other conversation, the other company and the saved note keep theirs');
select is((select count(*)::integer from public.conversations where id = '19100000-0000-4000-8000-0000000000c1'), 0,
  '16 the conversation is gone');
select is((select count(*)::integer from public.messages where conversation_id = '19100000-0000-4000-8000-0000000000c1'), 0,
  '17 with its messages');
select is((select count(*)::integer from public.agent_runs where conversation_id = '19100000-0000-4000-8000-0000000000c1'), 0,
  '18 its runs, the running one included');
select is((select count(*)::integer from public.agent_run_evidence where run_id = '19100000-0000-4000-8000-0000000000e1'), 0,
  '19 its evidence');
select is((select count(*)::integer from public.chat_feedback where run_id = '19100000-0000-4000-8000-0000000000e1'), 0,
  '20 and its feedback');
select is((select count(*)::integer from public.conversations
            where id in ('19100000-0000-4000-8000-0000000000c2', '19100000-0000-4000-8000-0000000000c3')), 2,
  '21 the other two conversations are there');
select is((select question || '|' || status || '|' || payload::text || '|' || coalesce(approved_by::text, 'none')
             from public.eval_cases where id = '19100000-0000-4000-8000-0000000000f1'),
  'Erased with its conversation.|drafted|{}|none', '22 the copied test question is blanked and no longer approved');
select is((select edits::text from public.eval_reviews where case_id = '19100000-0000-4000-8000-0000000000f1'), '{}',
  '23 and so is the reviewer''s edit');
select is((select question || '|' || status from public.eval_cases where id = '19100000-0000-4000-8000-0000000000f2'),
  'KEEP-191 same person|drafted', '24 a case from another conversation is untouched');
select is((select jsonb_agg(to_jsonb(a) order by a.id) from public.run_audit_attempts a),
  (select attempts from t_audit_before), '25 the attempts of the run audit are unchanged');
select is((select jsonb_agg(to_jsonb(c) order by c.id) from public.run_audit_commits c),
  (select commits from t_audit_before), '26 and its commits');
select is((select jsonb_agg(to_jsonb(o) order by o.id) from public.run_audit_outcomes o),
  (select outcomes from t_audit_before), '27 and its outcomes');
select throws_ok($$select run_audit.append_attempt_v1('11111111-1111-4111-8111-111111111111',
  '19100000-0000-4000-8000-0000000000e2', 'e2:1:compose', 'local_box', 1, 'small', 'answered', 'open-weights-alpha',
  '7', 40, 60, 'settled', now())$$, 'P0002', null, '28 the run that was going on cannot write its audit any more');
select throws_ok($$insert into public.messages (organisation_id, conversation_id, role, body_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c1', 'user', 'late', 'internal')$$,
  '23503', null, '29 and nothing can be added to the conversation');
select throws_ok($$delete from public.conversations where id = '19100000-0000-4000-8000-0000000000c2'$$, '23514', null,
  '30 in the same transaction, another conversation is still protected');
select throws_ok($$delete from public.agent_run_evidence where run_id = '19100000-0000-4000-8000-0000000000e3'$$, '23514', null,
  '31 and so is its evidence');

-- ---------------------------------------------------------------- 32-40 the record
select is((select count(*)::integer from toi_control.erasures), 1, '32 one record');
select is((select kind || '|' || organisation_id::text || '|' || subject_id::text || '|' || reason || '|' || requested_by
             from toi_control.erasures where id = (select id from t_done)),
  'conversation|11111111-1111-4111-8111-111111111111|19100000-0000-4000-8000-0000000000c1|person|synthetic operator',
  '33 it says what, whose, why and who');
select is((select counts from toi_control.erasures where id = (select id from t_done)),
  '{"messages":3,"runs":2,"evidence":1,"feedback":1,"evalCases":1,"savedNotesKept":1}'::jsonb,
  '34 with the numbers, and the saved note that stays');
select is((select actor_role from toi_control.erasures where id = (select id from t_done)), session_user::text,
  '35 and the login that did it');
select throws_ok('update toi_control.erasures set reason = ''legal''', '23514', null, '36 the record cannot be changed');
select throws_ok('delete from toi_control.erasures', '23514', null, '37 or deleted');
select throws_ok('truncate toi_control.erasures', '23514', null, '38 or emptied');
select is(toi_control.erase_conversation_v1('11111111-1111-4111-8111-111111111111',
  '19100000-0000-4000-8000-0000000000c1', 'person', 'synthetic operator'), (select id from t_done),
  '39 a repeated call answers with the first record');
select is((select count(*)::integer from toi_control.erasures), 1, '40 and adds none');

-- ---------------------------------------------------------------- 41-47 who may, and the key
select is_empty($$
  select r.name from unnest(array['anon', 'authenticated', 'service_role', 'toi_control_plane', 'toi_run_audit',
                                  'toi_gateway_config']) r(name)
   where has_function_privilege(r.name, 'toi_control.erase_conversation_v1(uuid, uuid, text, text)', 'execute')$$,
  '41 only the database owner may erase; the provisioning login may not');
select is_empty($$
  select r.name from unnest(array['anon', 'authenticated', 'service_role', 'toi_control_plane']) r(name)
   where has_table_privilege(r.name, 'toi_control.erasures', 'select')
      or has_table_privilege(r.name, 'toi_control.erasures', 'insert')$$, '42 nobody else reads or writes the records');
select is((select relrowsecurity from pg_class where oid = 'toi_control.erasures'::regclass), true, '43 with RLS on');
select is_empty($$
  select p.oid::regprocedure::text from pg_proc p
   cross join unnest(array['anon', 'authenticated', 'service_role']) r(name)
   where p.proname in ('conversation_erasure_open_v1', 'chat_refuse_direct_delete', 'erasures_append_only',
                       'eval_case_locks_its_run')
     and has_function_privilege(r.name, p.oid, 'execute')$$, '44 no request role executes a helper');
select is((select pg_get_constraintdef(oid) from pg_constraint where conname = 'agent_runs_user_message_fk'),
  'FOREIGN KEY (user_message_id, organisation_id) REFERENCES messages(id, organisation_id) ON DELETE SET NULL (user_message_id)',
  '45 the key empties only its own column, never organisation_id (#687)');
select is_empty($$select conname from pg_constraint
   where contype = 'f' and conrelid in ('public.run_audit_attempts'::regclass, 'public.run_audit_commits'::regclass)
     and confrelid = 'public.agent_runs'::regclass$$, '46 the audit no longer holds the run in place');
select is_empty($$select conname from pg_constraint where contype = 'f' and conrelid = 'toi_control.erasures'::regclass$$,
  '47 the record has no key, so it outlives its organization');
select throws_ok($$insert into public.eval_cases (organisation_id, case_key, expert_key, origin, case_type, question,
    data_class, created_by, drafted_by, drafted_on, derived_from_run_id) values
  ('11111111-1111-4111-8111-111111111111', 'PILOT-191-3', 'uav-doc-expert', 'pilot', 'must_refuse', 'late copy',
   'internal', '00000000-0000-4000-8000-0000000000a2', 'pilot-feedback', current_date,
   '19100000-0000-4000-8000-0000000000e1')$$, '23503', null, '48 a late rating cannot copy a question of an erased run');

-- ---------------------------------------------------------------- 49-52 the guards, each on its own
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('19100000-0000-4000-8000-0000000000c4', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-doc-expert');
select throws_ok($$delete from public.conversations where id = '19100000-0000-4000-8000-0000000000c4'$$, '23514', null,
  '49 an empty conversation is protected too');
insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts, transaction_id)
values ('conversation', '11111111-1111-4111-8111-111111111111', '19100000-0000-4000-8000-0000000000c4', 'person',
        'synthetic operator', 'synthetic', '{}', '3');
select throws_ok($$delete from public.conversations where id = '19100000-0000-4000-8000-0000000000c4'$$, '23514', null,
  '50 a record of an earlier transaction opens nothing');
select is((select string_agg(tgrelid::regclass::text || '.' || tgname, ' ' order by tgrelid::regclass::text, tgname::text)
             from pg_trigger where tgfoid = 'public.chat_refuse_direct_delete()'::regprocedure),
  'agent_runs.agent_runs_no_truncate agent_runs.agent_runs_refuse_delete '
  || 'conversations.conversations_no_truncate conversations.conversations_refuse_delete '
  || 'messages.messages_no_truncate messages.messages_refuse_delete', '51 both guards are on all three tables');
select is((select count(*)::integer from public.conversations where id = '19100000-0000-4000-8000-0000000000c4'), 1,
  '52 and the empty conversation is still there');

-- ---------------------------------------------------------------- 53-54 the eval answers (#1016)
select is((select string_agg(result_id::text, ' ') from public.eval_answers where organisation_id = '11111111-1111-4111-8111-111111111111'),
  '19100000-0000-4000-8000-000000000033', '53 the answer of the copied case is gone, the other one stays');
select is((select count(*)::integer from public.eval_results where run_id = '19100000-0000-4000-8000-000000000031'), 2,
  '54 and both results keep their scores');

select * from finish();
rollback;
