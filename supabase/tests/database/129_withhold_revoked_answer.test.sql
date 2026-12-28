-- T-213 / T-203 (#555 owner decision, 2026-12-23): when a source an answer cites is revoked, or the
-- reader loses access to that source, the whole answer is withheld at read time.
-- pgTAP slot 129 (docs/COORDINATION.md §6b). Migration: 20261224020000_withhold_revoked_answer.sql.
--
-- The four reads that still returned the stored answer, or part of it, before that migration:
--   1. a member's direct SELECT of agent_runs.answer_json (FAQ-0028 column privileges);
--   2. a member's direct SELECT of the assistant row's messages.body_text (messages policy);
--   3. chat_load_conversation_v1's bodyText;
--   4. a member's direct SELECT of agent_run_evidence, whose quoted_text is the text of a source fact.
-- Each is asserted as the member who lost access, once after a project membership is removed and once
-- after revoke_source_v1. Controls before the loss show the same reads return the answer while the
-- sources are still readable, so a refusal afterwards is the withhold and not a broken fixture.
--
-- Fixtures are synthetic seed rows (AGENTS.md §4.7):
--   company1 11111111-1111-4111-8111-111111111111
--   a1 …a1 company1 admin (knowledge.admin, may revoke) · a2 …a2 company1 member, not in Site A ·
--   a4 …a4 company1 member in Site A
--   source version 7100…001 tenant-wide public · 7100…002 Site A client_confidential
--   chunks 8100…001 of 7100…001 · 8100…004 of 7100…002
begin;
create extension if not exists pgtap with schema extensions;

select plan(31);

-- A statement run as the current role; 'error:<sqlstate>' on a refusal. Never returns the bare word
-- `ok`, which pg_prove would read as a test point (COORDINATION §6b).
create function pg_temp.try_sql(p_sql text) returns text
language plpgsql security invoker as $fn$
declare v_out text;
begin
  begin
    execute p_sql into v_out;
    return coalesce(v_out, '(null)');
  exception when others then
    return 'error:' || sqlstate;
  end;
end;
$fn$;

create function pg_temp.try_scope(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.set_tenant_scope(p_organisation_id);
    return 'scoped';
  exception when others then
    return 'error:' || sqlstate;
  end;
end;
$fn$;

create function pg_temp.try_clear_scope() returns text
language plpgsql security invoker as $fn$
begin
  perform public.clear_tenant_scope();
  return 'scoped';
exception when others then
  return 'error:' || sqlstate;
end;
$fn$;

-- The history as the caller loads it: role:bodyText for each message, in seq order. A JSON null
-- bodyText is `null`; a missing key is `(absent)`.
create function pg_temp.history(p_conversation_id uuid) returns text
language plpgsql security invoker as $fn$
declare v_payload jsonb;
begin
  begin
    v_payload := public.chat_load_conversation_v1('11111111-1111-4111-8111-111111111111', p_conversation_id);
    return coalesce((
      select string_agg(
               (m.value ->> 'role') || ':' ||
               case
                 when not (m.value ? 'bodyText') then '(absent)'
                 when (m.value -> 'bodyText') = 'null'::jsonb then 'null'
                 else m.value ->> 'bodyText'
               end || ':' ||
               coalesce(m.value -> 'run' ->> 'withheld', '-'),
               ',' order by (m.value ->> 'seq')::bigint)
        from jsonb_array_elements(v_payload -> 'messages') as m(value)
    ), '(empty)');
  exception when others then
    return 'error:' || sqlstate;
  end;
end;
$fn$;

-- The plain SELECT of messages under the caller's RLS.
create function pg_temp.direct_messages(p_conversation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    return coalesce((
      select string_agg(m.role || ':' || m.body_text, ',' order by m.seq)
        from public.messages m
       where m.conversation_id = p_conversation_id
    ), '(empty)');
  exception when others then
    return 'error:' || sqlstate;
  end;
end;
$fn$;

create function pg_temp.answer(p_summary text, p_version uuid, p_chunk text) returns jsonb
language sql immutable as $fn$
  select jsonb_build_object(
    'status', 'answered',
    'expertVersions', '["synthetic-expert-v1"]'::jsonb,
    'corpusGenerations', '[1]'::jsonb,
    'asOf', '2026-11-13T00:00:00Z',
    'summary', p_summary,
    'dataClass', 'internal',
    'claims', jsonb_build_array(jsonb_build_object(
      'id', 'claim-1',
      'text', 'Synthetic claim supported by the cited version.',
      'type', 'source_fact',
      'authority', 'company_procedure',
      'verificationStatus', 'supported',
      'limitations', '[]'::jsonb,
      'evidence', jsonb_build_array(jsonb_build_object(
        'kind', 'chunk',
        'sourceVersionId', p_version,
        'chunkId', p_chunk,
        'span', jsonb_build_object('startChar', 0, 'endChar', 24),
        'quotedText', 'Synthetic sample manual, section one'
      ))
    )),
    'unknowns', '[]'::jsonb,
    'conflicts', '[]'::jsonb,
    'truncation', '[]'::jsonb
  );
$fn$;

-- The run's evidence rows under the caller's RLS: kind and quote.
create function pg_temp.evidence(p_run_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    return coalesce((
      select string_agg(e.evidence_kind || ':' || coalesce(e.quoted_text, '-'), ',' order by e.claim_id, e.evidence_kind)
        from public.agent_run_evidence e
       where e.run_id = p_run_id
    ), '(none)');
  exception when others then
    return 'error:' || sqlstate;
  end;
end;
$fn$;

create function pg_temp.try_revoke(p_source uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.revoke_source_v1('11111111-1111-4111-8111-111111111111', p_source, 'synthetic revoke');
    return 'revoked';
  exception when others then
    return 'error:' || sqlstate;
  end;
end;
$fn$;

-- The server's audit commit, then the member's completion of the same answer (#628). The commit is made
-- by a SECURITY DEFINER helper, because a member cannot make it.
create function pg_temp.commit_answer(p_run uuid, p_answer jsonb) returns void
language plpgsql security definer set search_path = '' as $fn$
begin
  perform run_audit.append_attempt_v1('11111111-1111-4111-8111-111111111111', p_run, p_run::text || ':1:compose',
    'local_box', 1, 'small', 'answered', 'open-weights-alpha', '7', 40, 60, 'settled', now());
  perform run_audit.commit_run_v1('11111111-1111-4111-8111-111111111111', p_run, null, 'uav-doc-expert',
    array['synthetic-expert-v1'], array[1], 1, p_answer ->> 'dataClass', p_answer ->> 'status', p_answer, '7',
    null, null, null, '{}');
end;
$fn$;
create function pg_temp.complete_audited(p_run uuid, p_answer jsonb) returns text
language plpgsql security invoker as $fn$
begin
  perform pg_temp.commit_answer(p_run, p_answer);
  return public.chat_complete_run_v2('11111111-1111-4111-8111-111111111111', p_run, p_answer, null, null, null) ->> 'status';
end;
$fn$;

-- One conversation of a4's in company1, with two answered runs:
--   run …001 cites the Site A client_confidential version 7100…002
--   run …002 cites the tenant-wide public version 7100…001
create temp table t_setup (step text primary key, result text);
grant insert, select on t_setup to authenticated;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select pg_temp.try_clear_scope();

insert into t_setup values ('conversation', pg_temp.try_sql($q$
  select public.chat_ensure_conversation_v2('11111111-1111-4111-8111-111111111111',
    '129a0000-0000-4000-8000-000000000001', 'uav-doc-expert', null) ->> 'id' $q$));
insert into t_setup values ('q1', pg_temp.try_sql($q$
  select public.chat_append_user_message_v1('11111111-1111-4111-8111-111111111111',
    '129a0000-0000-4000-8000-000000000001', 'c129-q1', 'Synthetic Site A question.', 'internal')::text $q$));
insert into t_setup values ('r1', pg_temp.try_sql(format($q$
  select public.chat_start_run_v1('11111111-1111-4111-8111-111111111111',
    '129b0000-0000-4000-8000-000000000001', '129a0000-0000-4000-8000-000000000001', 'idem-129-1',
    'uav-doc-expert', %L::uuid, 'internal')::text $q$, (select result from t_setup where step = 'q1'))));
insert into t_setup values ('a1', pg_temp.try_sql(format($q$
  select pg_temp.complete_audited('129b0000-0000-4000-8000-000000000001', %L::jsonb) $q$,
  pg_temp.answer('SYNTHETIC-SITE-A-SUMMARY', '71000000-0000-4000-8000-000000000002',
                 '81000000-0000-4000-8000-000000000004'))));
insert into t_setup values ('q2', pg_temp.try_sql($q$
  select public.chat_append_user_message_v1('11111111-1111-4111-8111-111111111111',
    '129a0000-0000-4000-8000-000000000001', 'c129-q2', 'Synthetic public question.', 'internal')::text $q$));
insert into t_setup values ('r2', pg_temp.try_sql(format($q$
  select public.chat_start_run_v1('11111111-1111-4111-8111-111111111111',
    '129b0000-0000-4000-8000-000000000002', '129a0000-0000-4000-8000-000000000001', 'idem-129-2',
    'uav-doc-expert', %L::uuid, 'internal')::text $q$, (select result from t_setup where step = 'q2'))));
insert into t_setup values ('a2', pg_temp.try_sql(format($q$
  select pg_temp.complete_audited('129b0000-0000-4000-8000-000000000002', %L::jsonb) $q$,
  pg_temp.answer('SYNTHETIC-PUBLIC-SUMMARY', '71000000-0000-4000-8000-000000000001',
                 '81000000-0000-4000-8000-000000000001'))));

select is((select string_agg(case when result like 'error:%' then step || '=' || result else 'accepted' end, ','
                             order by step)
             from t_setup),
  'accepted,accepted,accepted,accepted,accepted,accepted,accepted',
  '1 fixture: a4 opens a conversation and completes two answers, one citing Site A and one citing the '
  || 'tenant-wide public source');

-- A second conversation, so the histories below stay as they are. Its answer cites both sources. A
-- record citation, which has no source version, is added below as the owner: chat_complete_run_v1 refuses
-- that kind (#629), and the read rule must still hide such a row.
create temp table t_mixed (step text primary key, result text);
insert into t_mixed values ('conversation', pg_temp.try_sql($q$
  select public.chat_ensure_conversation_v2('11111111-1111-4111-8111-111111111111',
    '129a0000-0000-4000-8000-000000000002', 'uav-doc-expert', null) ->> 'id' $q$));
insert into t_mixed values ('q3', pg_temp.try_sql($q$
  select public.chat_append_user_message_v1('11111111-1111-4111-8111-111111111111',
    '129a0000-0000-4000-8000-000000000002', 'c129-q3', 'Synthetic mixed question.', 'internal')::text $q$));
insert into t_mixed values ('r3', pg_temp.try_sql(format($q$
  select public.chat_start_run_v1('11111111-1111-4111-8111-111111111111',
    '129b0000-0000-4000-8000-000000000003', '129a0000-0000-4000-8000-000000000002', 'idem-129-3',
    'uav-doc-expert', %L::uuid, 'internal')::text $q$, (select result from t_mixed where step = 'q3'))));
insert into t_mixed values ('a3', pg_temp.try_sql(format($q$
  select pg_temp.complete_audited('129b0000-0000-4000-8000-000000000003', %L::jsonb) $q$,
  (select jsonb_set(pub.a, '{claims}', jsonb_build_array(
            jsonb_set(site.a #> '{claims,0}', '{evidence,0,quotedText}', '"SITE-A-QUOTE"'),
            jsonb_set(jsonb_set(pub.a #> '{claims,0}', '{id}', '"claim-2"'),
                      '{evidence,0,quotedText}', '"PUBLIC-QUOTE"')))
     from (select pg_temp.answer('SYNTHETIC-MIXED-SUMMARY', '71000000-0000-4000-8000-000000000001',
                                 '81000000-0000-4000-8000-000000000001') as a) pub,
          (select pg_temp.answer('-', '71000000-0000-4000-8000-000000000002',
                                 '81000000-0000-4000-8000-000000000004') as a) site))));

select is((select string_agg(case when result like 'error:%' then step || '=' || result else 'accepted' end, ','
                             order by step)
             from t_mixed),
  'accepted,accepted,accepted,accepted',
  '1a fixture: a4 completes a third answer that cites Site A and the public source');
reset role;
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, tool_call_id,
                                       record_type, record_id, record_version, observed_at, data_class)
  values ('11111111-1111-4111-8111-111111111111', '129b0000-0000-4000-8000-000000000003', 'claim-3', 'record',
          'call-1', 'form', 'rec-1', 1, '2026-11-13T00:00:00Z', 'internal');

-- ================================================================ 2-4 column privileges (FAQ-0028)
reset role;
select is(
  has_column_privilege('authenticated', 'public.agent_runs', 'answer_json', 'SELECT')::text || '/'
  || has_column_privilege('anon', 'public.agent_runs', 'answer_json', 'SELECT')::text || '/'
  || has_table_privilege('authenticated', 'public.agent_runs', 'SELECT')::text,
  'false/false/false',
  '2 neither authenticated nor anon can select agent_runs.answer_json, and authenticated holds no '
  || 'table-level SELECT that would cover it (#555, FAQ-0028)');

select set_eq($cols$
  select a.attname::text
    from pg_attribute a
   where a.attrelid = 'public.agent_runs'::regclass
     and a.attnum > 0 and not a.attisdropped
     and has_column_privilege('authenticated', a.attrelid, a.attnum, 'SELECT')
$cols$, $want$
  values ('id'::text), ('organisation_id'), ('conversation_id'), ('requested_by'), ('user_message_id'),
         ('idempotency_key'), ('expert_key'), ('status'), ('data_class'), ('policy_revision'),
         ('expert_versions'), ('corpus_generations'), ('as_of'), ('answer_status'), ('refusal_reason'),
         ('started_at'), ('completed_at')
$want$,
  '3 authenticated reads exactly the other seventeen agent_runs columns by name (FAQ-0028)');

select is(
  has_function_privilege('authenticated', 'public.chat_run_answer_withheld(uuid)', 'EXECUTE')::text || '/'
  || has_function_privilege('anon', 'public.chat_run_answer_withheld(uuid)', 'EXECUTE')::text,
  'true/false',
  '4 the withhold helper is executable by authenticated, because the messages policy evaluates it as '
  || 'the querying role, and not by anon (FAQ-0010)');

-- ================================================================ 5-7 before any loss of access
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select pg_temp.try_scope('11111111-1111-4111-8111-111111111111');

select is(pg_temp.direct_messages('129a0000-0000-4000-8000-000000000001'),
  'user:Synthetic Site A question.,assistant:SYNTHETIC-SITE-A-SUMMARY,'
  || 'user:Synthetic public question.,assistant:SYNTHETIC-PUBLIC-SUMMARY',
  '5 before: while both sources are readable, a4''s direct SELECT of messages returns both assistant rows');

select is(pg_temp.history('129a0000-0000-4000-8000-000000000001'),
  'user:Synthetic Site A question.:-,assistant:SYNTHETIC-SITE-A-SUMMARY:false,'
  || 'user:Synthetic public question.:-,assistant:SYNTHETIC-PUBLIC-SUMMARY:false',
  '6 before: chat_load_conversation_v1 returns bodyText for both answers');

select is(pg_temp.try_sql($q$
  select count(*)::text || ':' || string_agg(status, ',' order by idempotency_key)
    from public.agent_runs
   where id in ('129b0000-0000-4000-8000-000000000001', '129b0000-0000-4000-8000-000000000002') $q$),
  '2:answered,answered',
  '7 before: a4 still reads the granted columns of their own runs');

select is(pg_temp.evidence('129b0000-0000-4000-8000-000000000003'),
  'chunk:SITE-A-QUOTE,chunk:PUBLIC-QUOTE,record:-',
  '7a before: a4 reads all three evidence rows of the answer that cites two sources and a record');

-- ================================================================ 8-13 a member who lost project access
reset role;
delete from public.project_memberships
 where organisation_id = '11111111-1111-4111-8111-111111111111'
   and project_id = '41000000-0000-4000-8000-000000000001'
   and user_id = '00000000-0000-4000-8000-0000000000a4';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select pg_temp.try_scope('11111111-1111-4111-8111-111111111111');

select is(pg_temp.try_sql($q$
  select answer_json::text from public.agent_runs where id = '129b0000-0000-4000-8000-000000000001' $q$),
  'error:42501',
  '8 after a4 loses Site A, a direct SELECT of agent_runs.answer_json is refused (42501), so the '
  || 'withheld answer cannot be read from the run row (#555, FAQ-0028)');

select is(pg_temp.try_sql($q$
  select r::text from public.agent_runs r where r.id = '129b0000-0000-4000-8000-000000000001' $q$),
  'error:42501',
  '9 …and neither can a whole-row read of the run');

select is(pg_temp.try_sql($q$
  select status || ':' || data_class from public.agent_runs where id = '129b0000-0000-4000-8000-000000000001' $q$),
  'answered:client_confidential',
  '10 …while the run''s other columns stay readable to the member who requested it');

select is(pg_temp.direct_messages('129a0000-0000-4000-8000-000000000001'),
  'user:Synthetic Site A question.,user:Synthetic public question.,assistant:SYNTHETIC-PUBLIC-SUMMARY',
  '11 after a4 loses Site A, the messages policy hides the assistant row whose answer is withheld; '
  || 'both questions and the answer whose source is still readable remain (#555)');

select is(pg_temp.history('129a0000-0000-4000-8000-000000000001'),
  'user:Synthetic Site A question.:-,assistant:null:true,'
  || 'user:Synthetic public question.:-,assistant:SYNTHETIC-PUBLIC-SUMMARY:false',
  '12 after a4 loses Site A, chat_load_conversation_v1 returns a null bodyText for the withheld answer '
  || 'and the stored bodyText for the answer that is still readable (#555)');

select is(pg_temp.try_sql($q$
  select public.chat_run_answer_withheld('129b0000-0000-4000-8000-000000000001')::text || ','
      || public.chat_run_answer_withheld('129b0000-0000-4000-8000-000000000002')::text $q$),
  'true,false',
  '13 the helper answers a4 about a4''s own runs: withheld for the Site A answer, not for the public one');

select is(pg_temp.evidence('129b0000-0000-4000-8000-000000000003'),
  '(none)',
  '13a after a4 loses Site A, a direct SELECT returns no evidence row of the answer that cited it: not the '
  || 'quote of the public source a4 can still read, and not the record row, because the whole answer is '
  || 'withheld (#555)');

select is(pg_temp.evidence('129b0000-0000-4000-8000-000000000002'),
  'chunk:Synthetic sample manual, section one',
  '13b …while the evidence of the answer that is not withheld stays readable');

-- ================================================================ 14-15 the helper answers only its requester
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select pg_temp.try_clear_scope();
select pg_temp.try_scope('11111111-1111-4111-8111-111111111111');

select is(pg_temp.try_sql($q$
  select public.chat_run_answer_withheld('129b0000-0000-4000-8000-000000000002')::text $q$),
  'true',
  '14 a co-worker asking the helper about a4''s readable run is told withheld, so the grant does not '
  || 'become a probe of another member''s run');

select is(pg_temp.direct_messages('129a0000-0000-4000-8000-000000000001'),
  '(empty)',
  '15 …and the co-worker still reads none of a4''s messages');

-- ================================================================ 15a-15b a cited version that was replaced (T-203)
-- A newer version is not a loss of access, so the answer and its quote stay. 038: 32-33 refuse the old file.
reset role;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, parser_generation, body_text)
select '129d0000-0000-4000-8000-000000000001', v.organisation_id, v.source_id, v.collection_id, v.version_number + 1,
       v.uploaded_by, v.data_class, md5('129-v2') || md5('129-v2-tail'), v.object_ref || '-v2', 'awaiting_review',
       v.parser_generation, 'Synthetic replacement.'
  from public.source_versions v where v.id = '71000000-0000-4000-8000-000000000001';
update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select pg_temp.try_clear_scope();
select pg_temp.try_scope('11111111-1111-4111-8111-111111111111');
select is(pg_temp.history('129a0000-0000-4000-8000-000000000001'),
  'user:Synthetic Site A question.:-,assistant:null:true,'
  || 'user:Synthetic public question.:-,assistant:SYNTHETIC-PUBLIC-SUMMARY:false',
  '15a an answer whose cited version was replaced is not withheld');
select is(pg_temp.evidence('129b0000-0000-4000-8000-000000000002'), 'chunk:Synthetic sample manual, section one',
  '15b …and its quote stays readable');

-- ================================================================ 16-19 after the source is revoked
reset role;
-- The class on every stored row of the three answers, read as the owner (T-213: a revoke never lowers it).
create function pg_temp.stored_classes() returns text language sql as $fn$
  select string_agg(kind || ' ' || run || '=' || class, ', ' order by kind, run)
    from (select 'answer' as kind, right(m.run_id::text, 1) as run, m.data_class as class
            from public.messages m where m.role = 'assistant' and m.run_id::text like '129b0000-%'
          union all
          select 'run', right(r.id::text, 1), r.data_class
            from public.agent_runs r where r.id::text like '129b0000-%'
          union all
          select 'quote', right(e.run_id::text, 1) || '/' || e.claim_id, e.data_class
            from public.agent_run_evidence e where e.run_id::text like '129b0000-%') x;
$fn$;
select is(pg_temp.stored_classes(),
  'answer 1=client_confidential, answer 2=internal, answer 3=client_confidential, '
  || 'quote 1/claim-1=client_confidential, quote 2/claim-1=public, quote 3/claim-1=client_confidential, '
  || 'quote 3/claim-2=public, quote 3/claim-3=internal, '
  || 'run 1=client_confidential, run 2=internal, run 3=client_confidential',
  '15c control: each answer took the highest class among its sources, above the class it was asked under');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select pg_temp.try_clear_scope();
insert into t_setup values ('revoke', pg_temp.try_revoke('61000000-0000-4000-8000-000000000001'));

select is((select result from t_setup where step = 'revoke'), 'revoked',
  '16 a1 revokes the tenant-wide public source through revoke_source_v1');

reset role;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select pg_temp.try_clear_scope();
select pg_temp.try_scope('11111111-1111-4111-8111-111111111111');

select is(pg_temp.try_sql($q$
  select answer_json::text from public.agent_runs where id = '129b0000-0000-4000-8000-000000000002' $q$),
  'error:42501',
  '17 after the cited source is revoked, a4 cannot select agent_runs.answer_json of that run (#555)');

select is(pg_temp.evidence('129b0000-0000-4000-8000-000000000002'),
  '(none)',
  '17a after the cited source is revoked, the evidence rows of that answer are hidden as well');

select is(pg_temp.direct_messages('129a0000-0000-4000-8000-000000000001'),
  'user:Synthetic Site A question.,user:Synthetic public question.',
  '18 after the cited source is revoked, the messages policy hides that assistant row too; a4 still '
  || 'reads both of their own questions (#555)');

select is(pg_temp.history('129a0000-0000-4000-8000-000000000001'),
  'user:Synthetic Site A question.:-,assistant:null:true,'
  || 'user:Synthetic public question.:-,assistant:null:true',
  '19 after the cited source is revoked, chat_load_conversation_v1 returns no bodyText for either '
  || 'withheld answer (#555)');

reset role;
select is((select string_agg(m.body_text, ',' order by m.seq)
             from public.messages m
            where m.conversation_id = '129a0000-0000-4000-8000-000000000001'
              and m.role = 'assistant'),
  'SYNTHETIC-SITE-A-SUMMARY,SYNTHETIC-PUBLIC-SUMMARY',
  '20 the stored assistant text is still on the rows: withholding is at read time, and revoking wrote '
  || 'no mark on the derived rows (#555)');

-- Site A holds the highest class of answers 1 and 3. Without it, nothing they cite is above internal.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select pg_temp.try_clear_scope();
insert into t_setup values ('revoke-site-a', pg_temp.try_revoke('61000000-0000-4000-8000-000000000002'));
reset role;
select is((select result from t_setup where step = 'revoke-site-a') || ': ' || pg_temp.stored_classes(),
  'revoked: answer 1=client_confidential, answer 2=internal, answer 3=client_confidential, '
  || 'quote 1/claim-1=client_confidential, quote 2/claim-1=public, quote 3/claim-1=client_confidential, '
  || 'quote 3/claim-2=public, quote 3/claim-3=internal, '
  || 'run 1=client_confidential, run 2=internal, run 3=client_confidential',
  '20a with every cited source revoked, each stored answer, run and quote keeps the class it had (T-213)');

-- ================================================================ 21-22 the helper is not an oracle
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select pg_temp.try_clear_scope();
select pg_temp.try_scope('11111111-1111-4111-8111-111111111111');

select is(pg_temp.try_sql($q$
  select public.chat_run_answer_withheld('129b0000-0000-4000-8000-0000000000ff')::text $q$),
  'true',
  '21 a run id that does not exist answers withheld, the same as another member''s run');

reset role;
select is((select count(*)::int from pg_policies
            where schemaname = 'public' and tablename = 'messages'
              and permissive = 'RESTRICTIVE'
              and cmd = 'SELECT'
              and roles @> array['authenticated']::name[]
              and position('chat_run_answer_withheld' in qual) > 0),
  1,
  '22 the messages withhold is a restrictive SELECT policy that calls chat_run_answer_withheld, so no '
  || 'permissive policy can widen it');

select * from finish();
rollback;
