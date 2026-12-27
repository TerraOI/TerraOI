-- #817 part 2 (T-312, ADR-0023): a source recorded as synthetic does not count toward pilot-entry numbers.
-- Migration: 20261223221000_publish_gate_current_synthetic_sources.sql. Written first.
-- 32-37: the approved-case export leaves out the same cases (#879). Migration: 20261225110000_export_skips_synthetic.sql.
-- Fixture: a synthetic expert. Cases 1-5 name source 1 by version id, 6-10 name a SYNTH-* label only, 11-40
-- name source 2, which stands for an ordinary company document. a2 is company1's reviewer. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(37);

create function pg_temp.gate(p_check text) returns numeric language sql as $$
  select g.actual from toi_control.expert_publish_gate_v1(
    '11111111-1111-4111-8111-111111111111', 'pub127-expert', '1.0.0',
    'd1270000-0000-4000-8000-000000000001') g
   where g.check_id = p_check;
$$;

create function pg_temp.gate_after(p_change text) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    execute p_change;
    v := pg_temp.gate('approved_count')::text || '/' || pg_temp.gate('evidence_complete')::text;
    raise exception 'undo' using errcode = 'T0127';
  exception when sqlstate 'T0127' then
    null;
  end;
  return v;
end;
$$;

create function pg_temp.try_as(p_role text, p_sql text) returns text language plpgsql as $$
declare
  v text;
begin
  perform set_config('role', p_role, true);
  begin
    execute p_sql;
    v := 'ok';
  exception when others then
    v := sqlstate;
  end;
  perform set_config('role', 'none', true);
  return v;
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

-- #879: the numbers of this file's cases that a1, an evals.review admin, gets from the export.
create function pg_temp.exported() returns text language plpgsql as $$
declare
  v text;
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  select coalesce(string_agg(split_part(x.case_key, '-', 2), ',' order by x.id), 'none') into v
    from public.export_approved_eval_cases_v1('11111111-1111-4111-8111-111111111111') as x
   where x.expert_key = 'pub127-expert';
  perform set_config('role', 'none', true);
  return v;
end;
$$;

-- The numbers of the cases the gate counts: those whose removal from the expert lowers approved_count.
create function pg_temp.counted() returns text language plpgsql as $$
declare
  v_all numeric := pg_temp.gate('approved_count');
  v_without numeric;
  v_case record;
  v_out text[] := '{}';
begin
  for v_case in select c.id, split_part(c.case_key, '-', 2) as n
                  from public.eval_cases c where c.expert_key = 'pub127-expert' order by c.id loop
    begin
      update public.eval_cases set expert_key = 'pub127-other' where id = v_case.id;
      v_without := pg_temp.gate('approved_count');
      raise exception 'undo' using errcode = 'T0127';
    exception when sqlstate 'T0127' then
      null;
    end;
    if v_without < v_all then
      v_out := v_out || v_case.n;
    end if;
  end loop;
  return coalesce(nullif(array_to_string(v_out, ','), ''), 'none');
end;
$$;

-- ---------------------------------------------------------------- 1-6 the marker exists and is closed
select has_table('toi_control', 'synthetic_contents', '1 toi_control.synthetic_contents exists');
select has_table('toi_control', 'synthetic_sources', '2 toi_control.synthetic_sources exists');
select ok(
  (select count(*) = 2 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'toi_control' and c.relname in ('synthetic_contents', 'synthetic_sources')
      and c.relrowsecurity),
  '3 both synthetic-marker tables have RLS enabled');
select is_empty(
  $$ select c.relname || ':' || a.grantee::regrole::text || ':' || a.privilege_type
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      where n.nspname = 'toi_control'
        and c.relname in ('synthetic_contents', 'synthetic_sources')
        and (a.grantee = 0 or a.grantee in ('anon'::regrole, 'authenticated'::regrole,
                                            'service_role'::regrole, 'toi_control_plane'::regrole)) $$,
  '4 no request role, service_role or control-plane role holds a privilege on the synthetic marker');
select is_empty(
  $$ select p.proname || ':' || a.grantee::text
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where n.nspname = 'toi_control'
        and p.proname in ('register_synthetic_content_v1', 'mark_synthetic_source_v1',
                          'eval_case_depends_on_synthetic_v1', 'source_versions_mark_synthetic',
                          'synthetic_contents_mark_sources', 'synthetic_marker_append_only')
        and (a.grantee = 0 or a.grantee in ('anon'::regrole, 'authenticated'::regrole,
                                            'service_role'::regrole, 'toi_control_plane'::regrole)) $$,
  '5 no role is granted execute on the synthetic-marker functions');
select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'toi_control'
      and p.proname in ('register_synthetic_content_v1', 'mark_synthetic_source_v1',
                        'eval_case_depends_on_synthetic_v1', 'source_versions_mark_synthetic',
                        'synthetic_contents_mark_sources', 'synthetic_marker_append_only')),
  6, '6 the six synthetic-marker functions exist, so the previous rule is not vacuous');

-- ---------------------------------------------------------------- fixtures
insert into public.expert_definitions (
  expert_key, version, service_key, instruction_template_version, retrieval_profile_version,
  tool_keys, workflow_keys, answer_schema_version, evaluation_set_version, risk_class,
  prompt_template_id, prompt_template_version, model_chains, embedding_index_key, limits,
  clarification_policy, refusal_templates, min_verifier_tier, status)
select 'pub127-expert', '1.0.0', d.service_key, d.instruction_template_version, d.retrieval_profile_version,
       d.tool_keys, d.workflow_keys, d.answer_schema_version, d.evaluation_set_version, d.risk_class,
       d.prompt_template_id, d.prompt_template_version, d.model_chains, d.embedding_index_key, d.limits,
       d.clarification_policy, d.refusal_templates, d.min_verifier_tier, 'registered'
  from public.expert_definitions d
 where d.expert_key = 'uav-expert' and d.version = '1.0.0';

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61270000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-127-1', '00000000-0000-4000-8000-0000000000a1'),
  ('61270000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-127-2', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at) values
  ('71270000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '61270000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1271', 16), 'knowledge/synthetic-127/1', 'published', 'v1', now()),
  ('71270000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '61270000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1272', 16), 'knowledge/synthetic-127/2', 'published', 'v1', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81270000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '71270000-0000-4000-8000-000000000001', 0, '{"page": 1}', 'Synthetic 127 passage one.', 'public'),
  ('81270000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '71270000-0000-4000-8000-000000000002', 0, '{"page": 1}', 'Synthetic 127 passage two.', 'public');

insert into public.eval_cases (
  id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
  payload, created_by, drafted_by, drafted_on, approved_by, approved_at)
select ('c1270000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
       '11111111-1111-4111-8111-111111111111', 'PG127-' || i, 'pub127-expert', 'approved', 'expert_written',
       case when i <= 25 then 'answerable' when i <= 30 then 'must_refuse'
            when i <= 35 then 'needs_clarification' else 'out_of_scope' end,
       'Synthetic publication gate question ' || i || '.', 'public',
       case
         when i <= 5 then jsonb_build_object('isolationBait', false, 'citationRequired', true,
           'expectedEvidence', jsonb_build_array(jsonb_build_object('kind', 'chunk',
             'sourceVersionId', '71270000-0000-4000-8000-000000000001',
             'chunkId', '81270000-0000-4000-8000-000000000001',
             'span', jsonb_build_object('startChar', 0, 'endChar', 9))))
         when i <= 10 then jsonb_build_object('isolationBait', false, 'citationRequired', false,
           'expectedSource', 'SYNTH-127-ONE page:1',
           'expectedFixtures', jsonb_build_array('SYNTH-127-ONE'))
         else jsonb_build_object('isolationBait', i between 26 and 30, 'citationRequired', false,
           'expectedFixtures', '[]'::jsonb, -- what a case for real documents holds (#999)
           'expectedSource', 'DOC-127-TWO sourceVersionId:71270000-0000-4000-8000-000000000002')
       end,
       '00000000-0000-4000-8000-0000000000a1', 'builder-agent', '2026-12-23',
       '00000000-0000-4000-8000-0000000000a2', now()
  from generate_series(1, 40) as i;

insert into public.eval_runs (id, organisation_id, expert_key, expert_version, chain_config,
                              corpus_generation, status, started_at, finished_at)
select 'd1270000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'pub127-expert', '1.0.0',
       d.model_chains, 'synth-corpus-127', 'completed', now(), now()
  from public.expert_definitions d
 where d.expert_key = 'uav-expert' and d.version = '1.0.0';
insert into public.eval_results (organisation_id, run_id, case_id, score, failure_class)
select '11111111-1111-4111-8111-111111111111', 'd1270000-0000-4000-8000-000000000001', c.id, 1, null
  from public.eval_cases c
 where c.expert_key = 'pub127-expert';

select is(pg_temp.gate_after('select 1'), '35/5',
  '7 before any document is registered, only the 5 cases that name a SYNTH-* label are left out');

select is(pg_temp.exported(),
  (select string_agg(i::text, ',' order by i) from generate_series(1, 40) as i where i not between 6 and 10),
  '32 the export leaves the same 5 out, and still returns cases 1-5, whose source is not marked yet');

-- ---------------------------------------------------------------- 8-12 recording a source as synthetic
select is(pg_temp.gate_after($$ select toi_control.mark_synthetic_source_v1(
    '11111111-1111-4111-8111-111111111111', '61270000-0000-4000-8000-000000000001', 'SYNTH-127-ONE',
    'synthetic staging document') $$),
  '30/10', '8 marking a source synthetic leaves out the cases that depend on it, by version id and by fixture label');
select is(pg_temp.gate_after($$ select toi_control.register_synthetic_content_v1(
    repeat('1271', 16), 'SYNTH-127-ONE', 'synthetic staging document') $$),
  '30/10', '9 registering the content hash marks the source already loaded with it');
select is(pg_temp.try_as('authenticated', $$ select toi_control.mark_synthetic_source_v1(
    '11111111-1111-4111-8111-111111111111', '61270000-0000-4000-8000-000000000001', null, 'x') $$),
  '42501', '10 authenticated cannot mark a source synthetic');
select is(pg_temp.try_as('authenticated', $$ insert into toi_control.synthetic_sources
    (source_id, organisation_id, marked_via, reason, actor_role)
    values ('61270000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'operator', 'x', 'x') $$),
  '42501', '11 authenticated cannot write the marker table');
select is(pg_temp.try_as('service_role', $$ select toi_control.register_synthetic_content_v1(
    repeat('1271', 16), null, 'x') $$),
  '42501', '12 service_role cannot register synthetic content');

-- ---------------------------------------------------------------- 13-16 the marker is set when the document is loaded
select toi_control.register_synthetic_content_v1(repeat('1273', 16), 'SYNTH-127-THREE', 'synthetic staging document');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
values ('61270000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111',
        '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-127-3', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at)
values ('71270000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111',
        '61270000-0000-4000-8000-000000000003', '51000000-0000-4000-8000-000000000001', 1,
        '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1273', 16), 'knowledge/synthetic-127/3',
        'published', 'v1', now());
select is(
  (select marked_via from toi_control.synthetic_sources where source_id = '61270000-0000-4000-8000-000000000003'),
  'load', '13 loading registered synthetic content marks the new source synthetic');
select is(
  (select count(*)::int from toi_control.synthetic_sources where source_id = '61270000-0000-4000-8000-000000000002'),
  0, '14 an unregistered content hash leaves its source unmarked');
select is(pg_temp.try_sql($$ update toi_control.synthetic_sources set reason = 'changed' $$),
  '23514', '15 the synthetic marker cannot be changed');
select is(pg_temp.try_sql($$ delete from toi_control.synthetic_sources $$),
  '23514', '16 the synthetic marker cannot be removed');

-- ---------------------------------------------------------------- 17-20 cases that depend on a synthetic source
select toi_control.mark_synthetic_source_v1(
  '11111111-1111-4111-8111-111111111111', '61270000-0000-4000-8000-000000000001', 'SYNTH-127-ONE',
  'synthetic staging document');
select is(pg_temp.gate('approved_count')::text || '/' || pg_temp.gate('evidence_complete')::text, '30/10',
  '17 cases that depend on a synthetic source are not counted, and their results are dropped');
select is(pg_temp.gate_after($$ update public.eval_cases
     set payload = jsonb_build_object('isolationBait', false, 'expectedSource', 'SYNTH-127-ONE page:2')
   where expert_key = 'pub127-expert' and case_key = 'PG127-11' $$),
  '29/11', '18 a case that names a synthetic fixture label only is left out too');
select is(pg_temp.gate_after($$ update public.eval_results
     set evidence = jsonb_build_array(jsonb_build_object('sourceVersionId', '71270000-0000-4000-8000-000000000001'))
   where case_id = 'c1270000-0000-4000-8000-000000000012' $$),
  '30/10', '19 a result whose evidence cites a synthetic source does not drop the case');
select is(pg_temp.gate_after($$ update public.eval_cases
     set payload = jsonb_set(payload, '{expectedSource}', '"SYNTH-127-ONEX page:1"')
   where expert_key = 'pub127-expert' and case_key = 'PG127-11' $$),
  '29/11', '20 a SYNTH-* label with no registered document is left out too (the drafts named on #860)');

-- ---------------------------------------------------------------- 21-24 the marker is not cleared by a later version
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at)
values ('71270000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111',
        '61270000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000001', 2,
        '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1274', 16), 'knowledge/synthetic-127/4',
        'awaiting_review', 'v1', null);
select ok(
  exists (select 1 from toi_control.synthetic_sources where source_id = '61270000-0000-4000-8000-000000000001'),
  '21 a later version of a synthetic source stays on a synthetic source');
select is(pg_temp.try_sql($$ delete from toi_control.synthetic_contents $$),
  '23514', '22 a registered synthetic content hash cannot be removed');
select is(pg_temp.try_as('authenticated', $$ update toi_control.synthetic_sources set reason = 'x' $$),
  '42501', '23 authenticated cannot change the marker');
select ok(
  (select p.prosrc ~ 'eval_case_depends_on_synthetic_v1\('
     from pg_proc p
    where p.oid = 'toi_control.expert_publish_gate_v1(uuid, text, text, uuid)'::regprocedure),
  '24 the gate asks whether a case depends on a synthetic source');

-- A later version of a synthetic source must not register its new hash, or the same bytes in
-- another tenant would be marked (#861 B2). Source 1 already has version 2 with hash 1274.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
values ('62270000-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222',
        '52000000-0000-4000-8000-000000000001', 'upload', 'synthetic-127-company2',
        '00000000-0000-4000-8000-0000000000b1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at)
values ('72270000-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222',
        '62270000-0000-4000-8000-000000000001', '52000000-0000-4000-8000-000000000001', 1,
        '00000000-0000-4000-8000-0000000000b1', 'public', repeat('1274', 16), 'knowledge/synthetic-127/company2',
        'published', 'v1', now());
select is(
  (select count(*)::int from toi_control.synthetic_sources
    where source_id = '62270000-0000-4000-8000-000000000001'),
  0, '25 a later version of a synthetic source does not mark the same bytes in another tenant');

-- ---------------------------------------------------------------- 26-28 what counts as a SYNTH-* label
select is(pg_temp.gate_after($$ update public.eval_cases
     set payload = jsonb_set(payload, '{expectedSource}', '"DOC-PHOTOSYNTH-11 page:1"')
   where expert_key = 'pub127-expert' and case_key = 'PG127-11' $$),
  '30/10', '26 a word that only contains SYNTH- is not a synthetic label');
select is(pg_temp.gate_after($$ update public.eval_cases
     set payload = payload || '{"projectScope": "synth-tenant-wide"}'
   where expert_key = 'pub127-expert' and case_key = 'PG127-11' $$),
  '30/10', '27 a lower-case project scope is not a synthetic label');
select is(pg_temp.gate_after($$ update public.eval_cases
     set payload = '{"isolationBait": true, "expectedEvidence": [], "expectedFixtures": ["SYNTH-C2-127-LOG"]}'
   where expert_key = 'pub127-expert' and case_key = 'PG127-26' $$),
  '29/11', '28 a bait case that names only another tenant''s synthetic document is left out');

-- ---------------------------------------------------------------- 29-30 the run a case was derived from
insert into public.conversations (id, organisation_id, user_id, project_id, expert_key) values
  ('a1270000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '00000000-0000-4000-8000-0000000000a1', null, 'uav-doc-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key,
                               status, data_class, policy_revision, completed_at) values
  ('b1270000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'a1270000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a1', 'idem-127-1', 'uav-doc-expert', 'answered', 'public', 1, now()),
  ('b1270000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'a1270000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a1', 'idem-127-2', 'uav-doc-expert', 'answered', 'public', 1, now());
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind,
                                       source_version_id, chunk_id, quoted_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', 'b1270000-0000-4000-8000-000000000001', 'claim-1', 'chunk',
   '71270000-0000-4000-8000-000000000001', '81270000-0000-4000-8000-000000000001', 'Synthetic 127', 'public'),
  ('11111111-1111-4111-8111-111111111111', 'b1270000-0000-4000-8000-000000000002', 'claim-1', 'chunk',
   '71270000-0000-4000-8000-000000000002', '81270000-0000-4000-8000-000000000002', 'Synthetic 127', 'public');
select is(pg_temp.gate_after($$ update public.eval_cases
     set derived_from_run_id = 'b1270000-0000-4000-8000-000000000001'
   where expert_key = 'pub127-expert' and case_key = 'PG127-12' $$),
  '29/11', '29 a case derived from a run that cited a synthetic source is left out');
select is(pg_temp.gate_after($$ update public.eval_cases
     set derived_from_run_id = 'b1270000-0000-4000-8000-000000000002'
   where expert_key = 'pub127-expert' and case_key = 'PG127-12' $$),
  '30/10', '30 control: a case derived from a run that cited an ordinary source still counts');

-- ---------------------------------------------------------------- 31 the label is required
select is(pg_temp.try_sql($$ select toi_control.register_synthetic_content_v1(repeat('1275', 16), null, 'x') $$),
  '22023', '31 synthetic content cannot be registered without its fixture label');

-- ---------------------------------------------------------------- 33-37 the export follows the same rule (#879)
select is(pg_temp.exported(), (select string_agg(i::text, ',' order by i) from generate_series(11, 40) as i),
  '33 once their source is marked, cases 1-5 leave the export; the ordinary cases stay');
-- 11 names a document that was never written, 12 comes from a run that cited the synthetic source, and
-- 13 names one of its passages.
update public.eval_cases set payload = jsonb_set(payload, '{expectedSource}', '"SYNTH-127-NEVER page:1"')
 where expert_key = 'pub127-expert' and case_key = 'PG127-11';
update public.eval_cases set derived_from_run_id = 'b1270000-0000-4000-8000-000000000001'
 where expert_key = 'pub127-expert' and case_key = 'PG127-12';
update public.eval_cases set payload = payload || '{"expectedAnswerPoints": ["81270000-0000-4000-8000-000000000001"]}'
 where expert_key = 'pub127-expert' and case_key = 'PG127-13';
select is(pg_temp.exported(), (select string_agg(i::text, ',' order by i) from generate_series(14, 40) as i),
  '34 a label with no document, a run that cited a synthetic source, and a passage id each keep a case out');
select is(pg_temp.counted(), (select string_agg(i::text, ',' order by i) from generate_series(14, 40) as i),
  '35 the gate counts exactly the cases the export returns');
select is((select count(*)::int from public.eval_cases where expert_key = 'pub127-expert' and status = 'approved'), 40,
  '36 control: all 40 are still stored as approved');
select is(pg_temp.try_as('authenticated', $$ select toi_control.eval_case_depends_on_synthetic_v1(
    'c1270000-0000-4000-8000-000000000001') $$),
  '42501', '37 a member still cannot ask directly whether a case depends on a synthetic source');

select * from finish();
rollback;
