-- T-114 / #1102 (ADR-0030): both searches say when a passage comes from a saved answer or correction, and an
-- answer that cites one is stored with the mark. pgTAP slot 212. Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(11);

create temporary table fx (name text primary key, id uuid not null) on commit drop;
grant select, insert on fx to authenticated;

-- a2 has one finished chat run that cites the tenant-wide public document 71…001.
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('21200000-0000-4000-8000-0000000000c1', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key, status,
                               data_class, policy_revision, completed_at) values
  ('21200000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111', '21200000-0000-4000-8000-0000000000c1',
   '00000000-0000-4000-8000-0000000000a2', 'idem-212-saved', 'uav-expert', 'answered', 'public', 1, now());
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id,
                                       quoted_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', '21200000-0000-4000-8000-0000000000e1', 'claim-1', 'chunk',
   '71000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000001', 'Synthetic quote.', 'public');

-- a2 submits one text of each kind, through the function the pages use, and a1 approves it.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into fx select k.kind, public.submit_employee_knowledge_v1('11111111-1111-4111-8111-111111111111',
    '51000000-0000-4000-8000-000000000001', k.kind, 'Synthetic rule QX-212 from the ' || k.kind || '.', 'public',
    '{}', case when k.kind = 'note' then null else '21200000-0000-4000-8000-0000000000e1'::uuid end, null)
  from unnest(array['note', 'answer', 'correction']) k(kind);
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.review_knowledge_submission_v1('11111111-1111-4111-8111-111111111111', id, 'approve', null) from fx;
reset role;

-- The worker's part, done by hand: each text becomes one published passage. 197 proves that part itself.
create temporary table passage on commit drop as
  select f.name, s.source_version_id as version_id, gen_random_uuid() as chunk_id
    from fx f join public.knowledge_submissions s on s.id = f.id;
update public.source_versions v set state = 'published', published_at = now() from passage p where v.id = p.version_id;
-- An upload whose payload says the same as a saved answer: only a note can be one.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id) values
  ('21200000-0000-4000-8000-0000000000a1', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
   'upload', '00000000-0000-4000-8000-0000000000a2');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, published_at, body_text, payload) values
  ('21200000-0000-4000-8000-0000000000b1', '11111111-1111-4111-8111-111111111111', '21200000-0000-4000-8000-0000000000a1',
   '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a2', 'public',
   md5('t212') || md5('t212-tail'), 'knowledge/syn-212/upload.pdf', 'published', now(),
   'Synthetic rule QX-212 from the upload.', '{"kind": "answer", "filename": "qx-212.pdf"}');
insert into passage values ('upload', '21200000-0000-4000-8000-0000000000b1', gen_random_uuid());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select p.chunk_id, '11111111-1111-4111-8111-111111111111', p.version_id, 0, '{}',
         'Synthetic rule QX-212 from the ' || p.name || '.', 'public' from passage p;
grant select on passage to authenticated;

-- 'name:mark' of every passage a search returns, by name.
create function pg_temp.found(p_question text default 'QX-212') returns text
language sql as $$
  select string_agg(p.name || ':' || r.o_saved_answer, ' ' order by p.name)
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null, p_question,
           null, null, null, null, 25) r
    join pg_temp.passage p on p.chunk_id = r.o_chunk_id
$$;
create function pg_temp.looked_up(p_identifier text) returns text
language sql as $$
  select string_agg(p.name || ':' || r.o_saved_answer, ' ' order by p.name)
    from public.exact_lookup_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null, p_identifier, 25) r
    join pg_temp.passage p on p.chunk_id = r.o_chunk_id
$$;

-- An answer of run p_run that quotes the saved answer and carries the mark.
create function pg_temp.answer(p_run uuid) returns jsonb language sql stable as $$
  select jsonb_build_object('status', 'answered', 'runId', p_run, 'expertVersions', '["uav-expert@1"]'::jsonb,
    'corpusGenerations', '[1]'::jsonb, 'asOf', '2026-12-28T00:00:00Z', 'summary', 'Synthetic 212.', 'dataClass', 'internal',
    'claims', jsonb_build_array(jsonb_build_object('id', 'claim-1', 'text', 'Synthetic rule QX-212', 'type', 'source_fact',
      'authority', 'unclassified', 'verificationStatus', 'supported', 'limitations', '[]'::jsonb,
      'evidence', jsonb_build_array(jsonb_build_object('kind', 'chunk', 'sourceVersionId', p.version_id,
        'chunkId', p.chunk_id, 'span', '{"startChar": 0, "endChar": 21}'::jsonb, 'quotedText', 'Synthetic rule QX-212',
        'savedAnswer', true)))),
    'unknowns', '[]'::jsonb, 'conflicts', '[]'::jsonb, 'truncation', '[]'::jsonb)
    from pg_temp.passage p where p.name = 'answer'
$$;
-- The server's audit commit (#628). Definer: a member cannot make it.
create function pg_temp.commit_answer(p_run uuid) returns void
language plpgsql security definer set search_path = '' as $fn$
begin
  perform run_audit.append_attempt_v1('11111111-1111-4111-8111-111111111111', p_run, p_run::text || ':1:compose',
    'local_box', 1, 'small', 'answered', 'open-weights-alpha', '7', 40, 60, 'settled', now());
  perform run_audit.commit_run_v1('11111111-1111-4111-8111-111111111111', p_run, null, 'uav-expert',
    array['uav-expert@1'], array[1], 1, 'internal', 'answered', pg_temp.answer(p_run), '7', null, null, null, '{}');
end;
$fn$;

-- ---------------------------------------------------------------- 1-3 who may call them, after they were made again
select is(array[(f.oid = to_regprocedure('public.' || v.signature))::text, has_function_privilege('authenticated', f.oid, 'execute')::text,
                has_function_privilege('anon', f.oid, 'execute')::text,
                has_function_privilege('service_role', f.oid, 'execute')::text, f.prosecdef::text, f.provolatile::text],
  array['true', 'true', 'false', 'false', 'false', 'v'],
  v.n || ' ' || v.name || ' has its old arguments, runs as the caller, and only a signed-in person may call it')
  from (values
    (1, 'search_corpus_v1', 'search_corpus_v1(uuid,text[],uuid,uuid[],text,extensions.vector,uuid,date,text[],integer)'),
    (2, 'exact_lookup_v1', 'exact_lookup_v1(uuid,text[],uuid,uuid[],text,integer)')) v(n, name, signature)
  join pg_proc f on f.proname = v.name and f.pronamespace = 'public'::regnamespace
 order by v.n;
select is((select count(*)::int from pg_proc where proname in ('search_corpus_v1', 'exact_lookup_v1')), 2, '3 there is one of each');

-- ---------------------------------------------------------------- 4-8 the mark, read by the author
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.found(), 'answer:true correction:true note:false upload:false',
  '4 search marks a saved answer and a saved correction, not a note that a person wrote and not an upload');
select is(pg_temp.looked_up('QX-212'), 'answer:true correction:true note:false upload:false', '5 so does the exact lookup');
select is(pg_temp.looked_up('qx-212.pdf'), 'upload:false', '6 …also when it finds a document by its file name');
select is((select count(*)::int from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null,
             null, 'calibration battery compass QX-212', null, null, null, null, 25) where o_saved_answer is null), 0,
  '7 no passage comes back without a value');
select is((select o_evidence_kind || ':' || coalesce(o_saved_answer::text, 'null')
             from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
                    'zzznothing212', null, null, null, null, 25)),
  'diagnostics:null', '8 a search that finds nothing says nothing about it');

-- ---------------------------------------------------------------- 9-11 an answer that cites the saved answer
select lives_ok($q$ select public.chat_start_run_v1('11111111-1111-4111-8111-111111111111',
  '21200000-0000-4000-8000-0000000000e2', '21200000-0000-4000-8000-0000000000c1', 'idem-212-cites', 'uav-expert',
  (public.chat_append_user_message_v1('11111111-1111-4111-8111-111111111111', '21200000-0000-4000-8000-0000000000c1',
     'c212-q1', 'Synthetic question.', 'internal')), 'internal') $q$, '9 fixture: a2 asks a question');
select pg_temp.commit_answer('21200000-0000-4000-8000-0000000000e2');
select is(public.chat_complete_run_v2('11111111-1111-4111-8111-111111111111', '21200000-0000-4000-8000-0000000000e2',
    pg_temp.answer('21200000-0000-4000-8000-0000000000e2'), null, null, null) ->> 'status',
  'answered', '10 an answer that cites a saved answer is accepted with the mark');
select is((select m.value #>> '{run,answer,claims,0,evidence,0,savedAnswer}'
             from jsonb_array_elements(public.chat_load_conversation_v1('11111111-1111-4111-8111-111111111111',
                    '21200000-0000-4000-8000-0000000000c1') -> 'messages') m(value)
            where m.value ->> 'role' = 'assistant'), 'true', '11 and loads again with it');
reset role;

select * from finish();
rollback;
