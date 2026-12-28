-- T-216 / #1075: the search text of a follow-up question is stored with its run. Slot 207.
-- a2 has one conversation in company1. Its first answer cites a document, the later questions follow up on it.
begin;
create extension if not exists pgtap with schema extensions;

select plan(29);

-- ---------------------------------------------------------------- fixtures
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id) values
  ('20700000-0000-4000-8000-0000000000a1', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
    content_hash, object_ref, state, parser_generation, payload, published_at) values
  ('20700000-0000-4000-8000-0000000000b1', '11111111-1111-4111-8111-111111111111', '20700000-0000-4000-8000-0000000000a1', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('d7', 32), 'knowledge/synthetic/207.pdf', 'published', 'v1', '{"media_type":"application/pdf"}', now());
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('20700000-0000-4000-8000-0000000000c1', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-doc-expert'),
  ('20700000-0000-4000-8000-0000000000c2', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-doc-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key, status, data_class, policy_revision, answer_status, answer_json, completed_at) values
  ('20700000-0000-4000-8000-0000000000f0', '11111111-1111-4111-8111-111111111111', '20700000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000a2', 'idem-207-0', 'uav-doc-expert', 'answered', 'public', 1, 'answered', '{"dataClass":"public","summary":"cites the document"}', now());
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id, quoted_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', '20700000-0000-4000-8000-0000000000f0', 'c1', 'chunk', '20700000-0000-4000-8000-0000000000b1', 'chunk-1', 'a quote', 'public');
-- f1 to f6 are running, f6 in the other conversation.
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key, status, data_class, policy_revision)
select ('20700000-0000-4000-8000-0000000000f' || n)::uuid, '11111111-1111-4111-8111-111111111111',
       case when n = 6 then '20700000-0000-4000-8000-0000000000c2' else '20700000-0000-4000-8000-0000000000c1' end::uuid,
       '00000000-0000-4000-8000-0000000000a2', 'idem-207-' || n, 'uav-doc-expert', 'running', 'internal', 1
  from generate_series(1, 6) n;

-- With no audit commit only a claim-free unavailable answer is stored (#628), which is enough here.
create function pg_temp.complete(p_n int, p_text text, p_class text, p_origin text,
                                 p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql security invoker as $$
begin
  return public.chat_complete_run_v2(p_org, ('20700000-0000-4000-8000-0000000000f' || p_n)::uuid,
    '{"status":"unavailable","dataClass":"internal","summary":"Not available.","claims":[],"unknowns":["x"]}',
    p_text, p_class, p_origin) ->> 'status';
exception when others then
  return 'error:' || sqlstate;
end;
$$;
create function pg_temp.stored(p_n int) returns text language sql security definer as $$
  select r.status || ' ' || coalesce(r.search_text || '|' || r.search_text_data_class || '|' || r.search_text_origin, '-')
    from public.agent_runs r where r.id = ('20700000-0000-4000-8000-0000000000f' || p_n)::uuid
$$;

-- ---------------------------------------------------------------- 1-7 who may read and call
select is((select string_agg(r.role || ':' || c.col, ' ')
             from unnest(array['anon', 'authenticated']) r(role)
            cross join unnest(array['search_text', 'search_text_data_class', 'search_text_origin']) c(col)
            where has_column_privilege(r.role, 'public.agent_runs', c.col, 'select, insert, update')), null,
  '1 no request role has any right on the three columns');
select is((select string_agg(r.role, ' ' order by r.role) from unnest(array['anon', 'authenticated', 'service_role', 'public']) r(role)
            where has_function_privilege(r.role, 'public.chat_complete_run_v2(uuid, uuid, jsonb, text, text, text)', 'execute')),
  'authenticated', '2 only a signed-in member may complete a run');
select is((select string_agg(r.role, ' ') from unnest(array['anon', 'authenticated', 'service_role', 'public']) r(role)
            where has_function_privilege(r.role, 'public.chat_conversation_cites_erased(uuid, uuid)', 'execute')),
  null, '3 no role may call the helper');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.complete(1, 'another member''s words', 'internal', 'condensed'), 'error:42501', '4 a colleague cannot complete the run');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.complete(1, 'another company''s words', 'internal', 'condensed'), 'error:28000', '5 nor can another company');
select is(pg_temp.complete(1, 'another company''s words', 'internal', 'condensed', '22222222-2222-4222-8222-222222222222'), 'error:42501',
  '6 also not under its own organization');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.stored(1), 'running -', '7 the refused calls left nothing');

-- ---------------------------------------------------------------- 8-20 what is stored
select is(pg_temp.complete(1, 'the 120 m baseline', 'client_confidential', 'condensed'), 'unavailable', '8 a follow-up completes');
select is(pg_temp.stored(1), 'unavailable the 120 m baseline|client_confidential|condensed', '9 with its text, the class of its inputs and how it was made');
select is(pg_temp.complete(1, 'a second text', 'restricted', 'empty'), 'error:42501', '10 a second completion is refused');
select is(pg_temp.stored(1), 'unavailable the 120 m baseline|client_confidential|condensed', '11 and changes nothing');
select is(pg_temp.complete(2, null, null, null), 'unavailable', '12 a first question completes');
select is(pg_temp.stored(2), 'unavailable -', '13 and stores no text');
select is(pg_temp.complete(3, 'too low', 'public', 'unavailable'), 'unavailable', '14 a class below the run''s own is accepted');
select is(pg_temp.stored(3), 'unavailable too low|internal|unavailable', '15 and stored as the run''s own');
select is(pg_temp.complete(4, 'no class', null, 'condensed') || ' ' || pg_temp.complete(4, 'bad class', 'secret', 'condensed') || ' '
          || pg_temp.complete(4, repeat('x', 2001), 'internal', 'condensed') || ' ' || pg_temp.complete(4, '', 'internal', 'condensed') || ' '
          || pg_temp.complete(4, 'free text', 'internal', 'Some words'),
  'error:23514 error:23514 error:23514 error:23514 error:23514', '16 a part that is missing, unknown, too long, empty or free text is refused');
select is(pg_temp.stored(4), 'running -', '17 and the run is not completed');
select throws_ok($$select search_text from public.agent_runs$$, '42501', null, '18 the member cannot select the text');
select is((select position('120 m baseline' in public.chat_get_run_v1('11111111-1111-4111-8111-111111111111', '20700000-0000-4000-8000-0000000000f1')::text
                        || public.chat_load_conversation_v1('11111111-1111-4111-8111-111111111111', '20700000-0000-4000-8000-0000000000c1')::text)),
  0, '19 and no chat read returns it');
select is(pg_temp.complete(6, 'the other conversation', 'internal', 'condensed'), 'unavailable', '20 the other conversation stores one too');
reset role;

-- ---------------------------------------------------------------- 21-22 a completed run
select throws_ok($$update public.agent_runs set search_text = 'changed' where id = '20700000-0000-4000-8000-0000000000f1'$$, '23514', null,
  '21 the text of a completed run cannot be changed, also not by the owner');
select throws_ok($$update public.agent_runs set search_text = null, search_text_data_class = null, search_text_origin = null
                    where id = '20700000-0000-4000-8000-0000000000f1'$$, '23514', null, '22 or removed while its document is there');

-- ---------------------------------------------------------------- 23-29 erasing
select lives_ok($$select * from toi_control.erase_document_v1('11111111-1111-4111-8111-111111111111', '20700000-0000-4000-8000-0000000000a1', 'tenant', 'synthetic operator')$$,
  '23 the owner erases the cited document');
select is(pg_temp.stored(1) || ' ' || pg_temp.stored(3), 'unavailable - unavailable -', '24 the conversation keeps no search text');
select is(pg_temp.stored(6), 'unavailable the other conversation|internal|condensed', '25 a conversation that did not cite it keeps its own');
set local role authenticated;
select is(pg_temp.complete(5, 'read before the erasure', 'internal', 'condensed'), 'unavailable', '26 a run that was going on still completes');
reset role;
select is(pg_temp.stored(5), 'unavailable -', '27 without the text, which may quote the erased document');
select throws_ok($$update public.agent_runs set search_text = 'x', search_text_data_class = 'internal', search_text_origin = 'condensed'
                    where id = '20700000-0000-4000-8000-0000000000f5'$$, '23514', null, '28 and none can be added afterwards');
do $$ begin perform toi_control.erase_conversation_v1('11111111-1111-4111-8111-111111111111', '20700000-0000-4000-8000-0000000000c2', 'person', 'synthetic operator'); end $$;
select is((select count(*)::integer from public.agent_runs where search_text is not null), 0, '29 erasing a conversation removes its text with the run');

select * from finish();
rollback;
