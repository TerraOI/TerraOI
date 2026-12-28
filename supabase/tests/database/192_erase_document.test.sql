-- T-407 (#687): the owner erases one document: an upload, a note or a form. Slot 192.
-- Every text that comes from the document carries ERASE-192. pg_temp.tables_with() reads every table of
-- our schemas for it.
begin;
create extension if not exists pgtap with schema extensions;

select plan(71);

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
create function pg_temp.erase(p_source uuid) returns text language sql as $$
  select o_state || ' ' || array_to_string(o_files_to_delete, ',')
    from toi_control.erase_document_v1('11111111-1111-4111-8111-111111111111', p_source, 'tenant', 'synthetic operator')
$$;

-- a…01 is erased: v1 superseded, v2 published. a…02 is another document in the same collection.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('19200000-0000-4000-8000-0000000000a1', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'ERASE-192 file name', '00000000-0000-4000-8000-0000000000a1'),
  ('19200000-0000-4000-8000-0000000000a2', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', null, '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
    content_hash, object_ref, state, parser_generation, payload, body_text, failure_note, published_at) values
  ('19200000-0000-4000-8000-0000000000b1', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000a1', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('a1', 32), 'knowledge/synthetic/192-v1.pdf', 'superseded', 'v1', '{"media_type":"application/pdf","title":"ERASE-192"}', 'ERASE-192 body', 'ERASE-192 note', now()),
  ('19200000-0000-4000-8000-0000000000b2', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000a1', '51000000-0000-4000-8000-000000000001', 2,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('a2', 32), 'knowledge/synthetic/192-v2.pdf', 'published', 'v1', '{"media_type":"application/pdf"}', null, null, now()),
  ('19200000-0000-4000-8000-0000000000b3', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000a2', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('a3', 32), 'knowledge/synthetic/192-other.pdf', 'published', 'v1', '{"media_type":"application/pdf"}', 'KEEP-192 body', null, now());
-- a…03 is an approved note, a…04 a submitted form, a…05 a connector document.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id) values
  ('19200000-0000-4000-8000-0000000000a3', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'note', 'knowledge_submission/192'),
  ('19200000-0000-4000-8000-0000000000a4', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'form_submission', 'form_submission/192'),
  ('19200000-0000-4000-8000-0000000000a5', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'connector', 'connector-192');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
    content_hash, object_ref, state, parser_generation, payload, body_text) values
  ('19200000-0000-4000-8000-0000000000b6', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000a3', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a2', 'public', repeat('a6', 32), 'knowledge/submissions/synthetic/192.json', 'received', 'v1', '{}', 'NOTE-192 text'),
  ('19200000-0000-4000-8000-0000000000b7', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000a4', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a2', 'public', repeat('a7', 32), 'knowledge/forms/synthetic/192.json', 'received', 'v1', '{"values":{"weather_notes":"FORM-192"}}', 'FORM-192 text');
insert into public.knowledge_submissions (id, organisation_id, collection_id, author_user_id, reviewer_user_id, kind, proposed_text, data_class, state, reviewed_at, review_reason, source_id, source_version_id) values
  ('19200000-0000-4000-8000-000000000041', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000a1',
   'note', 'NOTE-192 text', 'public', 'approved', now(), 'NOTE-192 reason', '19200000-0000-4000-8000-0000000000a3', '19200000-0000-4000-8000-0000000000b6');
insert into public.form_submissions (id, organisation_id, template_id, template_version, created_by, state, values_json, body_text, source_id, source_version_id) values
  ('19200000-0000-4000-8000-000000000042', '11111111-1111-4111-8111-111111111111', '80000000-0000-4000-8000-000000000001', 'v1', '00000000-0000-4000-8000-0000000000a2',
   'submitted', '{"weather_notes":"FORM-192"}', 'FORM-192 text', '19200000-0000-4000-8000-0000000000a4', '19200000-0000-4000-8000-0000000000b7');
update public.knowledge_sources set current_version_id = '19200000-0000-4000-8000-0000000000b2' where id = '19200000-0000-4000-8000-0000000000a1';
update public.knowledge_sources set current_version_id = '19200000-0000-4000-8000-0000000000b3' where id = '19200000-0000-4000-8000-0000000000a2';
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count) values
  ('19200000-0000-4000-8000-0000000000c1', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000b2', 0, '{"section":"ERASE-192 heading"}', 'ERASE-192 passage', 'public', 3),
  ('19200000-0000-4000-8000-0000000000c2', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000b3', 0, '{"page":1}', 'KEEP-192 passage', 'public', 3);
insert into public.chunk_embeddings (organisation_id, chunk_id, index_id, index_generation, embedding)
select '11111111-1111-4111-8111-111111111111', c.id, '91000000-0000-4000-8000-000000000001', 1,
       ('[' || array_to_string(array_fill(0.1::real, array[1024]), ',') || ']')::extensions.vector
  from public.knowledge_chunks c where c.id in ('19200000-0000-4000-8000-0000000000c1', '19200000-0000-4000-8000-0000000000c2');
insert into public.ingestion_jobs (id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation, index_generation) values
  ('19200000-0000-4000-8000-0000000000d1', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000b2', 'extract', 'cloud_worker', 'succeeded', 'public', 'v1', 1),
  ('19200000-0000-4000-8000-0000000000d2', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000b2', 'index', 'cloud_worker', 'queued', 'public', 'v1', 1);
insert into public.extraction_artifacts (organisation_id, source_version_id, job_id, stage, parser_generation, index_generation, artifact_index, locator, body_text, producer, data_class, fence) values
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000b2', '19200000-0000-4000-8000-0000000000d1', 'extract', 'v1', 1, 0, '{"page":1}', 'ERASE-192 page', 'cloud_worker', 'public', 1);
-- The second session is a repeated upload of the same file, with its own object (#643).
insert into public.knowledge_upload_sessions (id, organisation_id, collection_id, created_by, idempotency_key, filename, object_ref, max_size_bytes, state, expires_at, source_id, source_version_id) values
  ('19200000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'erase-192-01', 'ERASE-192.pdf', 'knowledge/synthetic/192-v2.pdf', 1000, 'completed', now(), '19200000-0000-4000-8000-0000000000a1', '19200000-0000-4000-8000-0000000000b2'),
  ('19200000-0000-4000-8000-0000000000e2', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'erase-192-02', 'ERASE-192 copy.pdf', 'knowledge/synthetic/192-copy.pdf', 1000, 'completed', now(), '19200000-0000-4000-8000-0000000000a1', '19200000-0000-4000-8000-0000000000b2');
create temp table t_files (name text);
insert into t_files values ('knowledge/synthetic/192-v1.pdf'), ('knowledge/synthetic/192-v2.pdf'), ('knowledge/synthetic/192-copy.pdf');
insert into storage.objects (bucket_id, name) select 'knowledge', name from t_files;
insert into storage.objects (bucket_id, name) values ('knowledge', 'knowledge/synthetic/192-other.pdf');
insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id, reason)
select '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000b2', 'reject', '00000000-0000-4000-8000-0000000000a1', 'ERASE-192 reason';

-- Run f…01 cites the document and another one. Run f…02 cites only the other. Run f…03 is still going on.
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('19200000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-doc-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key, status, data_class, policy_revision, answer_status, answer_json, completed_at) values
  ('19200000-0000-4000-8000-0000000000f1', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'idem-192-1', 'uav-doc-expert', 'answered', 'public', 1, 'answered', '{"dataClass":"public","summary":"ERASE-192 answer"}', now()),
  ('19200000-0000-4000-8000-0000000000f2', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'idem-192-2', 'uav-doc-expert', 'answered', 'public', 1, 'answered', '{"dataClass":"public","summary":"KEEP-192 answer"}', now()),
  ('19200000-0000-4000-8000-0000000000f3', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'idem-192-3', 'uav-doc-expert', 'running', 'public', 1, null, null, null);
insert into public.messages (id, organisation_id, conversation_id, role, body_text, data_class, run_id) values
  ('19200000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000001', 'user', 'KEEP-192 question', 'public', null),
  ('19200000-0000-4000-8000-000000000012', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000001', 'assistant', 'ERASE-192 answer', 'public', '19200000-0000-4000-8000-0000000000f1'),
  ('19200000-0000-4000-8000-000000000013', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000001', 'assistant', 'KEEP-192 answer', 'public', '19200000-0000-4000-8000-0000000000f2');
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id, quoted_text, span_start_char, span_end_char, data_class) values
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000f1', 'c1', 'chunk', '19200000-0000-4000-8000-0000000000b2', '19200000-0000-4000-8000-0000000000c1', 'ERASE-192 quote', 0, 9, 'public'),
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000f1', 'c2', 'chunk', '19200000-0000-4000-8000-0000000000b3', '19200000-0000-4000-8000-0000000000c2', 'KEEP-192 quote one', 0, 9, 'public'),
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000f2', 'c1', 'chunk', '19200000-0000-4000-8000-0000000000b3', '19200000-0000-4000-8000-0000000000c2', 'KEEP-192 quote two', 0, 9, 'public');

insert into public.eval_cases (id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class, payload, created_by, drafted_by, drafted_on, approved_by, approved_at) values
  ('19200000-0000-4000-8000-000000000021', '11111111-1111-4111-8111-111111111111', 'E-192-1', 'uav-doc-expert', 'approved', 'expert_written', 'answerable', 'ERASE-192 question', 'public',
   '{"expectedEvidence":[{"sourceVersionId":"19200000-0000-4000-8000-0000000000b2","quotedText":"ERASE-192 quote"}]}', '00000000-0000-4000-8000-0000000000a2', 'synthetic', current_date, '00000000-0000-4000-8000-0000000000a1', now()),
  ('19200000-0000-4000-8000-000000000022', '11111111-1111-4111-8111-111111111111', 'E-192-2', 'uav-doc-expert', 'drafted', 'expert_written', 'answerable', 'KEEP-192 question', 'public',
   '{"expectedEvidence":[{"sourceVersionId":"19200000-0000-4000-8000-0000000000b3","quotedText":"KEEP-192 quote"}]}', '00000000-0000-4000-8000-0000000000a2', 'synthetic', current_date, null, null),
  ('19200000-0000-4000-8000-000000000023', '11111111-1111-4111-8111-111111111111', 'E-192-3', 'uav-doc-expert', 'drafted', 'expert_written', 'answerable', 'ERASE-192 edited only', 'public',
   '{}', '00000000-0000-4000-8000-0000000000a2', 'synthetic', current_date, null, null);
insert into public.eval_cases (id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class, payload, created_by, drafted_by, drafted_on, approved_by, approved_at) values
  ('19200000-0000-4000-8000-000000000024', '11111111-1111-4111-8111-111111111111', 'E-192-4', 'uav-doc-expert', 'approved', 'expert_written', 'must_refuse', 'KEEP-192 approved question', 'public',
   '{}', '00000000-0000-4000-8000-0000000000a2', 'synthetic', current_date, '00000000-0000-4000-8000-0000000000a1', now());
insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits) values
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000023', '00000000-0000-4000-8000-0000000000a1', 'edit',
   '{"expectedEvidence":[{"sourceVersionId":"19200000-0000-4000-8000-0000000000B1","quotedText":"ERASE-192 quote"}]}');
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation) values
  ('19200000-0000-4000-8000-000000000031', '11111111-1111-4111-8111-111111111111', 'uav-doc-expert', '1.0.0', 'synthetic-192');
insert into public.eval_results (organisation_id, run_id, case_id, score, evidence) values
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000031', '19200000-0000-4000-8000-000000000021', 1,
   '[{"sourceVersionId":"19200000-0000-4000-8000-0000000000b2","quotedText":"ERASE-192 quote"}]'),
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000031', '19200000-0000-4000-8000-000000000022', 1,
   '[{"sourceVersionId":"19200000-0000-4000-8000-0000000000b3","quotedText":"KEEP-192 quote"}]');
-- Stored eval answers (#1016). 31 was composed from an older version of the document and cites nothing. 32 is
-- for a case that quotes the document. 33 used only the other document.
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation, asker) values
  ('19200000-0000-4000-8000-000000000032', '11111111-1111-4111-8111-111111111111', 'uav-doc-expert', '1.0.0', 'synthetic-192', 'pipeline'),
  ('19200000-0000-4000-8000-000000000033', '11111111-1111-4111-8111-111111111111', 'uav-doc-expert', '1.0.0', 'synthetic-192', 'pipeline');
insert into public.eval_results (id, organisation_id, run_id, case_id, score) values
  ('19200000-0000-4000-8000-000000000331', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000032', '19200000-0000-4000-8000-000000000022', 1),
  ('19200000-0000-4000-8000-000000000332', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000032', '19200000-0000-4000-8000-000000000021', 1),
  ('19200000-0000-4000-8000-000000000333', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000033', '19200000-0000-4000-8000-000000000022', 1),
  ('19200000-0000-4000-8000-000000000334', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000033', '19200000-0000-4000-8000-000000000023', 1),
  ('19200000-0000-4000-8000-000000000335', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000033', '19200000-0000-4000-8000-000000000024', 1);
insert into public.eval_answers (result_id, organisation_id, answer, data_class, input_version_ids) values
  ('19200000-0000-4000-8000-000000000331', '11111111-1111-4111-8111-111111111111', '{"summary":"ERASE-192 composed"}', 'public', array['19200000-0000-4000-8000-0000000000b1', '19200000-0000-4000-8000-0000000000b3']::uuid[]),
  ('19200000-0000-4000-8000-000000000332', '11111111-1111-4111-8111-111111111111', '{"summary":"ERASE-192 case"}', 'public', '{}'),
  ('19200000-0000-4000-8000-000000000333', '11111111-1111-4111-8111-111111111111', '{"summary":"KEEP-192 eval answer"}', 'public', array['19200000-0000-4000-8000-0000000000b3']::uuid[]);
insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, cited_source_version_ids) values
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'note', 'KEEP-192 note', 'public', array['19200000-0000-4000-8000-0000000000b2'::uuid]);

-- ---------------------------------------------------------------- 1-10 before, and refused calls
select is(pg_temp.tables_with('ERASE-192'),
  'agent_run_evidence agent_runs eval_answers eval_cases eval_results eval_reviews extraction_artifacts knowledge_chunks knowledge_review_decisions knowledge_sources knowledge_upload_sessions messages source_versions',
  '1 control: thirteen tables hold the text');
select throws_ok($$delete from public.source_versions where id = '19200000-0000-4000-8000-0000000000b2'$$, '23001', null,
  '2 a cited version cannot be deleted directly') where current_setting('server_version_num')::int >= 180000
union all
select throws_ok($$delete from public.source_versions where id = '19200000-0000-4000-8000-0000000000b2'$$, '23503', null,
  '2 a cited version cannot be deleted directly') where current_setting('server_version_num')::int < 180000;
select throws_ok($$update public.source_versions set body_text = null, payload = null where id = '19200000-0000-4000-8000-0000000000b1'$$, '23514', null, '3 or emptied');
select throws_ok($$update public.agent_runs set answer_json = null where id = '19200000-0000-4000-8000-0000000000f1'$$, '23514', null, '4 nor can an answer that cites it');
select throws_ok($$update public.agent_run_evidence set quoted_text = 'Erased with its source.' where run_id = '19200000-0000-4000-8000-0000000000f1'$$, '23514', null, '5 or a quote');
select throws_ok($$update public.knowledge_upload_sessions set filename = 'Erased document' where id = '19200000-0000-4000-8000-0000000000e1'$$, '23514', null, '6 or a file name');
select throws_ok($$select * from toi_control.erase_document_v1('22222222-2222-4222-8222-222222222222', '19200000-0000-4000-8000-0000000000a1', 'tenant', 'synthetic operator')$$,
  'P0002', null, '7 another organization''s id does not reach the document');
select throws_ok($$select * from toi_control.erase_document_v1('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000a5', 'tenant', 'synthetic operator')$$,
  '0A000', null, '8 a connector document is refused: its text also lives in the connected system');
select throws_ok($$select * from toi_control.erase_document_v1('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000a1', 'ERASE-192', 'synthetic operator')$$,
  '22023', null, '9 the reason is one of four words');
select is((select count(*)::integer from toi_control.erasures), 0, '10 no refused call left a record');

-- ---------------------------------------------------------------- 11-34 the first call: the text
create temp table t_audit as select coalesce(jsonb_agg(to_jsonb(r) - 'answer_json' order by r.id), '[]') as runs from public.agent_runs r;
create temp table t_first as select pg_temp.erase('19200000-0000-4000-8000-0000000000a1') as answer;
select is((select answer from t_first),
  'deleting knowledge/synthetic/192-copy.pdf,knowledge/synthetic/192-v1.pdf,knowledge/synthetic/192-v2.pdf',
  '11 the answer names the three files to delete, the repeated upload included');
select is(pg_temp.tables_with('ERASE-192'), '', '12 no table holds the text any more');
select is(pg_temp.tables_with('KEEP-192'),
  'agent_run_evidence agent_runs eval_answers eval_cases eval_results knowledge_chunks knowledge_submissions messages source_versions', '13 the other document and what people wrote stay');
select is((select string_agg(state || ':' || version_number, ' ' order by version_number) from public.source_versions
            where source_id = '19200000-0000-4000-8000-0000000000a1'), 'deleting:1 deleting:2', '14 both versions stay, as deleting');
select is((select lifecycle_state || ' ' || (deleted_at is not null)::text || ' ' || coalesce(current_version_id::text, 'none')
             from public.knowledge_sources where id = '19200000-0000-4000-8000-0000000000a1'), 'deleted true none', '15 the source is deleted');
select is((select count(*)::integer from public.knowledge_chunks where source_version_id = '19200000-0000-4000-8000-0000000000b2'), 0, '16 no passages');
select is((select count(*)::integer from public.chunk_embeddings where chunk_id = '19200000-0000-4000-8000-0000000000c1'), 0, '17 no vectors');
select is((select count(*)::integer from public.chunk_embeddings where chunk_id = '19200000-0000-4000-8000-0000000000c2'), 1, '18 the other document keeps its vector');
select is((select count(*)::integer from public.extraction_artifacts where source_version_id = '19200000-0000-4000-8000-0000000000b2'), 0, '19 no artifacts');
select is((select string_agg(status || ':' || coalesce(last_error, '-'), ' ' order by id) from public.ingestion_jobs
            where source_version_id = '19200000-0000-4000-8000-0000000000b2'), 'succeeded:- failed:source_erased', '20 a waiting job is stopped');
select is((select string_agg(state || ':' || (source_version_id is not null)::text, ' ') from public.knowledge_upload_sessions
            where source_id = '19200000-0000-4000-8000-0000000000a1'), 'completed:true completed:true', '21 the completed uploads still name their version');
select is((select string_agg(claim_id || '=' || quoted_text || '/' || coalesce(span_start_char::text, '-'), ', ' order by claim_id)
             from public.agent_run_evidence where run_id = '19200000-0000-4000-8000-0000000000f1'),
  'c1=Erased with its source./-, c2=KEEP-192 quote one/0', '22 only the quotes of this document are replaced');
select is((select answer_json from public.agent_runs where id = '19200000-0000-4000-8000-0000000000f1'), null, '23 the answer that cites it is empty');
select is((select jsonb_agg(to_jsonb(r) - 'answer_json' order by r.id) from public.agent_runs r), (select runs from t_audit), '24 nothing else in any run changed');
select is((select answer_json ->> 'summary' from public.agent_runs where id = '19200000-0000-4000-8000-0000000000f2'), 'KEEP-192 answer', '25 an answer that does not cite it stays');
select is((select question || '|' || status || '|' || payload::text from public.eval_cases where id = '19200000-0000-4000-8000-000000000021'),
  'Erased with its source.|drafted|{}', '26 the test case that quotes it is blanked');
select is((select question from public.eval_cases where id = '19200000-0000-4000-8000-000000000022'), 'KEEP-192 question', '27 the other case is untouched');
select is((select edits::text from public.eval_reviews where case_id = '19200000-0000-4000-8000-000000000023'), '{}', '28 a review edit that names an older version is blanked');
select is((select counts from toi_control.erasures),
  '{"versions":2,"chunks":1,"artifacts":1,"answers":1,"evalCases":2,"citingNotesKept":1}'::jsonb, '29 one record, with the numbers and the note that stays');
select throws_ok($$insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id, quoted_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000f3', 'c1', 'chunk', '19200000-0000-4000-8000-0000000000b2', '19200000-0000-4000-8000-0000000000c1', 'late quote', 'public')$$,
  '42501', null, '30 an answer that was going on cannot store a quote of it');
select throws_ok($$update public.source_versions set body_text = 'back' where id = '19200000-0000-4000-8000-0000000000b1'$$, '23514', null, '31 the content cannot be put back');
select throws_ok($$update public.source_versions set body_text = null, payload = null where id = '19200000-0000-4000-8000-0000000000b3'$$, '23514', null, '32 the other document is still protected');
select throws_ok($$update public.agent_runs set answer_json = null where id = '19200000-0000-4000-8000-0000000000f2'$$, '23514', null, '33 and so is its answer');
select throws_ok($$update public.agent_runs set answer_status = 'refused' where id = '19200000-0000-4000-8000-0000000000f1'$$, '23514', null, '34 the erased answer''s run is history too');

-- ---------------------------------------------------------------- 35-43 the second call: the files
select is(pg_temp.erase('19200000-0000-4000-8000-0000000000a1'), (select answer from t_first), '35 while the files are there, a repeated call gives the same answer');
select is((select count(*)::integer from toi_control.erasures), 1, '36 and adds no record');
insert into public.eval_results (organisation_id, run_id, case_id, score, evidence) values
  ('11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-000000000031', '19200000-0000-4000-8000-000000000023', 1,
   '[{"sourceVersionId":"19200000-0000-4000-8000-0000000000b2","quotedText":"ERASE-192 late quote"}]');
insert into public.eval_answers (result_id, organisation_id, answer, data_class, input_version_ids) values
  ('19200000-0000-4000-8000-000000000334', '11111111-1111-4111-8111-111111111111', '{"summary":"ERASE-192 late answer"}', 'public', array['19200000-0000-4000-8000-0000000000b2']::uuid[]);
-- The Storage service deletes the file and its row. Hosted Supabase refuses a direct delete of the row
-- unless this setting is on.
select set_config('storage.allow_delete_query', 'true', true);
delete from storage.objects where bucket_id = 'knowledge' and name in (select name from t_files where name <> 'knowledge/synthetic/192-copy.pdf');
select is(pg_temp.erase('19200000-0000-4000-8000-0000000000a1'), 'deleting knowledge/synthetic/192-copy.pdf', '37 one file left: still deleting');
delete from storage.objects where bucket_id = 'knowledge' and name = 'knowledge/synthetic/192-copy.pdf';
select is(pg_temp.erase('19200000-0000-4000-8000-0000000000a1'), 'deleted ', '38 no file left: deleted');
select is((select string_agg(state || ' ' || (object_ref = 'knowledge/erased/' || id)::text, ', ') from public.source_versions
            where source_id = '19200000-0000-4000-8000-0000000000a1'), 'deleted true, deleted true', '39 the versions end as deleted and name no file');
select is((select count(*)::integer from public.knowledge_upload_sessions
            where source_id = '19200000-0000-4000-8000-0000000000a1' and object_ref = 'knowledge/erased/' || id), 2, '40 nor do the uploads');
select is((select string_agg(kind || ' ' || counts::text, ', ' order by kind) from toi_control.erasures where kind = 'document_files'),
  'document_files {}', '41 a second record says that the files are gone');
select is(pg_temp.erase('19200000-0000-4000-8000-0000000000a1'), 'deleted ', '42 a call after the end changes nothing');
select is((select count(*)::integer from toi_control.erasures), 2, '43 and adds no record');

-- ---------------------------------------------------------------- 44-52 rights, keys, earlier records
select is_empty($$
  select r.name from unnest(array['anon', 'authenticated', 'service_role', 'toi_control_plane', 'toi_job_api']) r(name)
   where has_function_privilege(r.name, 'toi_control.erase_document_v1(uuid, uuid, text, text)', 'execute')$$, '44 only the database owner may erase');
select is_empty($$
  select p.oid::regprocedure::text from pg_proc p cross join unnest(array['anon', 'authenticated', 'service_role']) r(name)
   where p.proname in ('document_erasure_open_v1', 'run_cites_open_erasure_v1', 'chat_evidence_locks_its_version')
     and has_function_privilege(r.name, p.oid, 'execute')$$, '45 no request role executes a helper');
select is_empty($$
  select r.name || ' ' || t.name || ' ' || p.name
    from unnest(array['anon', 'authenticated', 'service_role']) r(name)
   cross join unnest(array['knowledge_sources', 'source_versions', 'knowledge_chunks', 'chunk_embeddings', 'extraction_artifacts',
                           'ingestion_jobs', 'knowledge_upload_sessions', 'knowledge_review_decisions']) t(name)
   cross join unnest(array['delete', 'truncate']) p(name)
   where has_table_privilege(r.name, 'public.' || t.name, p.name)$$, '46 no request role may delete document rows');
select is((select string_agg(substring(pg_get_constraintdef(oid) from 'ON DELETE SET NULL.*'), ' ' order by conname::text) from pg_constraint
            where conname in ('knowledge_sources_current_version_fk', 'knowledge_upload_sessions_source_fk',
                              'knowledge_upload_sessions_source_version_fk', 'extraction_artifacts_job_fk')),
  'ON DELETE SET NULL (job_id) ON DELETE SET NULL (current_version_id) ON DELETE SET NULL (source_id) ON DELETE SET NULL (source_version_id)',
  '47 the four keys empty only their own column (#687)');
insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts, transaction_id) values
  ('document', '11111111-1111-4111-8111-111111111111', '19200000-0000-4000-8000-0000000000a2', 'tenant', 'synthetic operator', 'synthetic', '{}', '3');
select throws_ok($$update public.agent_runs set answer_json = null where id = '19200000-0000-4000-8000-0000000000f2'$$, '23514', null, '48 a record of an earlier transaction opens no answer');
select throws_ok($$update public.knowledge_sources set external_id = 'x' where id = '19200000-0000-4000-8000-0000000000a2'$$, '23514', null, '49 and no source');
select throws_ok($$update public.source_versions set state = 'extracting' where id = '19200000-0000-4000-8000-0000000000b1'$$, '23514', null, '50 a deleted version does not return');
select throws_ok($$update public.agent_run_evidence set quoted_text = 'changed' where source_version_id = '19200000-0000-4000-8000-0000000000b2'$$, '23514', null, '51 a replaced quote cannot be rewritten');
select is((select count(*)::integer from storage.objects where name = 'knowledge/synthetic/192-other.pdf'), 1, '52 the other document''s file is untouched');

select is(pg_temp.tables_with('ERASE-192'), '', '53 a result that an eval run stored after the first call is blanked by the next');
select is((select string_agg(score::text, ' ') from public.eval_results where run_id = '19200000-0000-4000-8000-000000000031'), '1.0000 1.0000 1.0000', '54 the scores stay');

-- ---------------------------------------------------------------- 55-66 a note and a form
select is(pg_temp.tables_with('NOTE-192') || ' / ' || pg_temp.tables_with('FORM-192'),
  'knowledge_submissions source_versions / form_submissions source_versions', '55 control: the note and the form are each stored twice');
create temp table t_form as select to_jsonb(f) - array['values_json', 'body_text'] as facts from public.form_submissions f where id = '19200000-0000-4000-8000-000000000042';
select throws_ok($$update public.form_submissions set values_json = '{}', body_text = 'Erased with its source.' where id = '19200000-0000-4000-8000-000000000042'$$,
  '23514', null, '56 a submitted form cannot be emptied directly');
select is(pg_temp.erase('19200000-0000-4000-8000-0000000000a3'), 'deleted ', '57 a note has no file, so one call ends it');
select is(pg_temp.tables_with('NOTE-192'), '', '58 no table holds the note');
select is((select state || ' ' || (reviewed_at is not null)::text || ' ' || proposed_text from public.knowledge_submissions where id = '19200000-0000-4000-8000-000000000041'),
  'approved true Erased with its source.', '59 the submission stays, without its text');
select is(pg_temp.tables_with('FORM-192'), 'form_submissions source_versions', '60 the form is untouched by it');
select is(pg_temp.erase('19200000-0000-4000-8000-0000000000a4'), 'deleted ', '61 a form ends in one call too');
select is(pg_temp.tables_with('FORM-192'), '', '62 no table holds the form''s answers');
select is((select to_jsonb(f) - array['values_json', 'body_text'] from public.form_submissions f where id = '19200000-0000-4000-8000-000000000042'),
  (select facts from t_form), '63 the submission keeps its template, author and dates');
select throws_ok($$update public.form_submissions set values_json = '{"a":1}' where id = '19200000-0000-4000-8000-000000000042'$$, '23514', null, '64 and is still never edited');
select throws_ok($$update public.form_submissions set values_json = '{}', body_text = 'Erased with its source.', created_by = '00000000-0000-4000-8000-0000000000a1' where id = '19200000-0000-4000-8000-000000000042'$$,
  '23514', null, '65 not even its author, during an erasure');
select is((select string_agg(kind, ' ' order by kind) from toi_control.erasures where subject_id = '19200000-0000-4000-8000-0000000000a4'), 'document document_files', '66 the records are the same two');

-- ---------------------------------------------------------------- 67-71 the eval answers (#1016)
select is((select string_agg(result_id::text, ' ') from public.eval_answers where organisation_id = '11111111-1111-4111-8111-111111111111'),
  '19200000-0000-4000-8000-000000000333', '67 only the answer that used the other document is left');
create function pg_temp.store(p_result uuid, p_mark text, p_versions jsonb) returns void language sql as $$
  select public.store_eval_answer(p_result, jsonb_build_object('status', 'answered', 'dataClass', 'public', 'summary', p_mark, 'claims', '[]'::jsonb), p_versions)
$$;
select pg_temp.store('19200000-0000-4000-8000-000000000335', 'NOTE-192 late answer', '["19200000-0000-4000-8000-0000000000b6"]');
select is(pg_temp.tables_with('NOTE-192'), '', '68 an eval run that ends after a note was erased does not store its answer');
select pg_temp.store('19200000-0000-4000-8000-000000000332', 'ERASE-192 late case', '[]');
select is(pg_temp.tables_with('ERASE-192'), '', '69 nor the answer of a case that was blanked');
select pg_temp.store('19200000-0000-4000-8000-000000000335', 'KEEP-192 control', '["19200000-0000-4000-8000-0000000000b3"]');
select is((select answer ->> 'summary' from public.eval_answers where result_id = '19200000-0000-4000-8000-000000000335'), 'KEEP-192 control',
  '70 control: an answer from a document that is still there is stored');
select is((select count(*)::integer from public.eval_results where run_id in ('19200000-0000-4000-8000-000000000032', '19200000-0000-4000-8000-000000000033')), 5,
  '71 and every result stays');

select * from finish();
rollback;
