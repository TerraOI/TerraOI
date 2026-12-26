-- T-213 / #938 (b): a class raise also raises the stored answers that cite the raised documents. pgTAP slot `165`.
-- An answer that is completed while a raise runs is `166`.
--
-- Collection 1 is public and is raised to internal. It holds documents 1 and 2, and 2 is revoked first.
-- Document 3 is in collection 2, which is not raised. The answers, all of member a4:
--   1 cites 1 · 2 cites 1 and is client_confidential already · 3 cites 3 · 4 cites 2 · 5 cites 1 and 2 ·
--   6 cites 1 twice and 3 · 7 is still running
begin;
create extension if not exists pgtap with schema extensions;

select plan(15);

create temporary table t_out (k text primary key, v text) on commit drop;
grant select, insert on t_out to authenticated;

create function pg_temp.id(p_prefix text, p_n integer) returns uuid
language sql immutable as $$ select (p_prefix || '380000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;

create function pg_temp.try_run_update(p_n integer, p_set text) returns text
language plpgsql as $$
begin
  execute format('update public.agent_runs set %s where id = %L', p_set, pg_temp.id('a7', p_n));
  return 'updated';
exception when others then
  return 'error ' || sqlstate;
end;
$$;

-- For each answer: the class of the run, in its answer, and of its row in the history.
create function pg_temp.classes() returns text
language sql as $$
  select string_agg(r.idempotency_key || ' ' || r.data_class || ' ' || coalesce(r.answer_json ->> 'dataClass', '-') || ' '
                    || coalesce((select m.data_class from public.messages m where m.run_id = r.id), '-'), ', ' order by r.id)
    from public.agent_runs r
   where r.conversation_id = pg_temp.id('a5', 1)
$$;

insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class)
  select pg_temp.id('51', n), '11111111-1111-4111-8111-111111111111', 'raise-answers-' || n, 'uav-compliance',
         'Raise answers ' || n || ' (synthetic)', 'public'
    from generate_series(1, 2) n;
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  select pg_temp.id('61', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('51', (n + 1) / 2), 'upload',
         'syn-938b-' || n, '00000000-0000-4000-8000-0000000000a1'
    from generate_series(1, 3) n;
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation)
  select pg_temp.id('71', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('61', n),
         pg_temp.id('51', (n + 1) / 2), 1, '00000000-0000-4000-8000-0000000000a1', 'public',
         md5('938b-' || n) || md5('938b-tail-' || n), 'knowledge/syn-938b/' || n || '.pdf', 'published', 'v1'
    from generate_series(1, 3) n;

create temporary table t_answer (n integer primary key, class text, cites integer[]) on commit drop;
insert into t_answer values
  (1, 'public', '{1}'), (2, 'client_confidential', '{1}'), (3, 'public', '{3}'), (4, 'public', '{2}'),
  (5, 'public', '{1,2}'), (6, 'public', '{1,1,3}'), (7, 'public', null);
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  (pg_temp.id('a5', 1), '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a4', 'uav-doc-expert');
insert into public.messages (id, organisation_id, conversation_id, role, body_text, data_class)
  select pg_temp.id('a6', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('a5', 1), 'user',
         'Synthetic question ' || n, 'public'
    from t_answer order by n;
insert into public.agent_runs (
  id, organisation_id, conversation_id, requested_by, user_message_id, idempotency_key, expert_key, status, data_class,
  policy_revision, answer_json, answer_status, as_of, completed_at)
  select pg_temp.id('a7', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('a5', 1),
         '00000000-0000-4000-8000-0000000000a4', pg_temp.id('a6', n), 'answer-' || n, 'uav-doc-expert',
         case when cites is null then 'running' else 'answered' end, class, 1,
         case when cites is not null then
           jsonb_build_object('status', 'answered', 'summary', 'Synthetic answer ' || n, 'dataClass', class) end,
         case when cites is not null then 'answered' end, now(), case when cites is not null then now() end
    from t_answer;
insert into public.messages (id, organisation_id, conversation_id, role, body_text, data_class, run_id)
  select pg_temp.id('a8', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('a5', 1), 'assistant',
         'Synthetic answer ' || n, class, pg_temp.id('a7', n)
    from t_answer where cites is not null order by n;
insert into public.agent_run_evidence (
  organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id, quoted_text, data_class)
  select '11111111-1111-4111-8111-111111111111', pg_temp.id('a7', a.n), 'claim-' || c.i, 'chunk',
         pg_temp.id('71', c.doc), 'chunk-' || c.doc, 'Synthetic quote.', 'public'
    from t_answer a cross join lateral unnest(a.cites) with ordinality as c(doc, i);

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
insert into t_out
  select 'revoke', 'revoked' || public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
                                                         pg_temp.id('61', 2), 'synthetic revoke')::text;
reset role;

-- Everything that a raise must leave alone, as it was before.
create temporary table t_before on commit drop as
  select r.id, to_jsonb(r) - array['data_class', 'answer_json'] as run, r.answer_json - 'dataClass' as answer
    from public.agent_runs r where r.conversation_id = pg_temp.id('a5', 1);
create temporary table t_messages on commit drop as
  select m.id, to_jsonb(m) - 'data_class' as message from public.messages m where m.conversation_id = pg_temp.id('a5', 1);
create temporary table t_evidence on commit drop as
  select e.* from public.agent_run_evidence e join t_before b on b.id = e.run_id;

-- ---------------------------------------------------------------- 1-3 the raise
select is(pg_temp.classes(),
  'answer-1 public public public, answer-2 client_confidential client_confidential client_confidential, '
  || 'answer-3 public public public, answer-4 public public public, answer-5 public public public, '
  || 'answer-6 public public public, answer-7 public - -',
  '1 six stored answers and a running one, before the raise');
set local role authenticated;
insert into t_out
  select 'raise', public.review_reclass_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('51', 1), 'internal')::text;
reset role;
select is(pg_temp.classes(),
  'answer-1 internal internal internal, answer-2 client_confidential client_confidential client_confidential, '
  || 'answer-3 public public public, answer-4 public public public, answer-5 internal internal internal, '
  || 'answer-6 internal internal internal, answer-7 public - -',
  '2 the answers that cite a raised document take the new class in the run, the answer and the history; a higher '
  || 'class stays, and so do an answer from another collection and one that cites only a revoked document');
select is((select a.answers_raised from public.knowledge_reclass_audits a
            where a.id = (select v::uuid from t_out where k = 'raise')),
  3, '3 the audit row counts the three raised answers');

-- ---------------------------------------------------------------- 4-7 nothing else changes
select results_eq(
  $$select r.id, to_jsonb(r) - array['data_class', 'answer_json'], r.answer_json - 'dataClass'
      from public.agent_runs r where r.conversation_id = pg_temp.id('a5', 1) order by r.id$$,
  $$select id, run, answer from t_before order by id$$,
  '4 the rest of each run and of its answer is the same as before');
select results_eq(
  $$select m.id, to_jsonb(m) - 'data_class' from public.messages m
     where m.conversation_id = pg_temp.id('a5', 1) order by m.id$$,
  $$select id, message from t_messages order by id$$,
  '5 so is the text of the history');
select is((select string_agg(distinct m.data_class, ',') from public.messages m
            where m.conversation_id = pg_temp.id('a5', 1) and m.role = 'user'),
  'public', '6 a question keeps its own class');
select results_eq(
  $$select e.* from public.agent_run_evidence e join t_before b on b.id = e.run_id order by e.id$$,
  $$select * from t_evidence order by id$$,
  '7 the evidence rows keep the class each source had at delivery');

-- ---------------------------------------------------------------- 8 what the reader gets
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
set local role authenticated;
insert into t_out
  select 'read', string_agg(concat_ws(' ', right(m ->> 'runId', 1), m ->> 'dataClass', m #>> '{run,dataClass}',
                                      coalesce(m #>> '{run,answer,dataClass}', '-'), m #>> '{run,withheld}'),
                            ', ' order by m ->> 'runId')
    from jsonb_array_elements(public.chat_load_conversation_v1('11111111-1111-4111-8111-111111111111',
                                pg_temp.id('a5', 1)) -> 'messages') as x(m)
   where m ->> 'role' = 'assistant';
reset role;
select is((select v from t_out where k = 'read'),
  '1 internal internal internal false, 2 client_confidential client_confidential client_confidential false, '
  || '3 public public public false, 4 public public - true, 5 internal internal - true, 6 internal internal internal false',
  '8 the author reads each answer with its new class, and the two that cite a revoked document stay withheld');

-- ---------------------------------------------------------------- 9-15 a completed run accepts nothing else
select is(pg_temp.try_run_update(1, $$data_class = 'public', answer_json = jsonb_set(answer_json, '{dataClass}', '"public"')$$),
  'error 23514', '9 the class of a stored answer cannot be lowered');
select is(pg_temp.try_run_update(1, $$answer_json = jsonb_set(answer_json, '{summary}', '"Changed."')$$),
  'error 23514', '10 its text cannot be changed');
select is(pg_temp.try_run_update(1, $$data_class = 'restricted',
    answer_json = answer_json || '{"dataClass": "restricted", "summary": "Changed."}'$$),
  'error 23514', '11 nor can it be changed together with a raise');
select is(pg_temp.try_run_update(1, $$data_class = 'restricted'$$),
  'error 23514', '12 the run cannot be raised without its answer');
select is(pg_temp.try_run_update(1, $$answer_json = jsonb_set(answer_json, '{dataClass}', '"restricted"')$$),
  'error 23514', '13 nor the answer without its run');
select is(pg_temp.try_run_update(1, $$data_class = 'restricted', status = 'partial',
    answer_json = jsonb_set(answer_json, '{dataClass}', '"restricted"')$$),
  'error 23514', '14 another column cannot change together with a raise');
select is(pg_temp.try_run_update(1, $$data_class = 'restricted',
    answer_json = jsonb_set(answer_json, '{dataClass}', '"restricted"')$$),
  'updated', '15 the same raise with nothing else is accepted');

select * from finish();
rollback;
