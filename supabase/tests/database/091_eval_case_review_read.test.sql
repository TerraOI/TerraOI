-- T-312 for T-303 (#306, ADR-0016): an eval case is read, listed, exported and reviewed only by someone
-- who may read the source it names. A case whose source was revoked or superseded stays with the people
-- who had access to it, marked, and cannot be approved or exported. Migration: 20261223130000_eval_case_source_readability.sql.
-- Seed: 71…001 is company1's public, tenant-wide version; 71…002 is Site A's client_confidential one.
-- 60-70: recording a run and drafting under a taken key (#834). Migration: 20261224110000_eval_withheld_case.sql.
-- a1 is in Site A with evals.review admin; a2 is a reviewer outside Site A; a3 is suspended; a4 is in
-- Site A without evals.review; b1 is company2's reviewer. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(70);

-- ---------------------------------------------------------------- helpers
create function pg_temp.as_user(p_sub uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', p_sub::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;

-- The revision a reviewer would have read just before deciding.
create function pg_temp.rev(p_case uuid) returns integer language sql security definer as $$
  select c.revision from public.eval_cases c where c.id = p_case;
$$;
-- 'ok', or the SQLSTATE and the message: both must match for two refusals to be indistinguishable.
create function pg_temp.review(p_case uuid, p_decision text,
                               p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $$
begin
  perform public.review_eval_case_v2(p_org, p_case, pg_temp.rev(p_case), p_decision, '{}'::jsonb);
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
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

-- #834: everything a caller sees of an error: SQLSTATE, message, detail, hint and constraint.
create function pg_temp.full_error(p_sql text) returns text language plpgsql as $$
declare
  v_detail text;
  v_hint text;
  v_constraint text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail, v_hint = pg_exception_hint, v_constraint = constraint_name;
  return sqlstate || ': ' || sqlerrm || coalesce(v_detail, '') || coalesce(v_hint, '') || coalesce(v_constraint, '');
end;
$$;
create function pg_temp.record_result(p_case uuid, p_corpus text, p_expert text default 'uav-expert') returns text
language sql as $$
  select pg_temp.full_error(format('select public.record_eval_run_v1(%L, %L, %L)',
    '11111111-1111-4111-8111-111111111111',
    jsonb_build_object('expert_key', p_expert, 'expert_version', '1', 'corpus_generation', p_corpus, 'status', 'completed'),
    jsonb_build_array(jsonb_build_object('case_id', p_case, 'score', 1, 'evidence', jsonb_build_array(jsonb_build_object(
      'kind', 'chunk', 'sourceVersionId', '71000000-0000-4000-8000-000000000001', 'chunkId', '81000000-0000-4000-8000-000000000001',
      'span', '{"startChar": 0, "endChar": 9}'::jsonb))))));
$$;
create function pg_temp.record_audit(p_case uuid, p_corpus text) returns text language sql as $$
  select pg_temp.full_error(format('select public.record_eval_run_v1(%L, %L, %L)',
    '11111111-1111-4111-8111-111111111111',
    jsonb_build_object('expert_key', 'uav-expert', 'expert_version', '1', 'corpus_generation', p_corpus, 'status', 'completed',
      'audit_attempts', jsonb_build_array(jsonb_build_object('case_id', p_case, 'attempt_id', 'r091', 'chain_position', 1,
        'capability_tier', 'medium', 'outcome', 'answered', 'data_class', 'public', 'matrix_revision', '7',
        'reserved_input_units', 1, 'reserved_output_units', 1, 'reconciled', 'settled', 'recorded_at', '2026-12-24T11:00:00Z'))),
    '[]'::jsonb));
$$;
create function pg_temp.draft(p_key text) returns text language sql as $$
  select pg_temp.full_error(format('select public.create_eval_case_draft_v1(%L, %L)',
    '11111111-1111-4111-8111-111111111111',
    jsonb_build_object('case_key', p_key, 'expert_key', 'uav-expert', 'origin', 'agent_drafted', 'case_type', 'must_refuse',
      'question', 'Synthetic duplicate.', 'data_class', 'internal', 'drafted_by', 'builder-agent', 'drafted_on', '2026-12-24')));
$$;

-- This file's cases, by the last two digits of their id. 'none' when nothing comes back.
create function pg_temp.listed() returns text language sql as $$
  select coalesce(string_agg(right(l.id::text, 2), ',' order by l.id), 'none')
    from public.list_eval_cases_v1('11111111-1111-4111-8111-111111111111', null) as l
   where l.id::text like 'e3060000%';
$$;
-- The same rows with what the list says about each: NN:status:source_state.
create function pg_temp.states(p_status text default null) returns text language sql as $$
  select coalesce(string_agg(right(l.id::text, 2) || ':' || l.status || ':' || l.source_state, ',' order by l.id), 'none')
    from public.list_eval_cases_v1('11111111-1111-4111-8111-111111111111', p_status) as l
   where l.id::text like 'e3060000%';
$$;
create function pg_temp.selected() returns text language sql as $$
  select coalesce(string_agg(right(c.id::text, 2), ',' order by c.id), 'none')
    from public.eval_cases c
   where c.id::text like 'e3060000%';
$$;
create function pg_temp.exported() returns text language sql as $$
  select coalesce(string_agg(right(x.id::text, 2), ',' order by x.id), 'none')
    from public.export_approved_eval_cases_v1('11111111-1111-4111-8111-111111111111') as x
   where x.id::text like 'e3060000%';
$$;
create function pg_temp.details(p_case uuid,
                                p_org uuid default '11111111-1111-4111-8111-111111111111') returns integer
language sql as $$
  select count(*)::int from public.get_eval_case_review_v1(p_org, p_case);
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
insert into public.conversations (id, organisation_id, user_id, expert_key)
values ('e3069000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
        '00000000-0000-4000-8000-0000000000a4', 'uav-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key,
                               expert_key, status, data_class, policy_revision, completed_at)
values ('e3069000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
        'e3069000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4',
        'idem-091-pilot', 'uav-expert', 'answered', 'client_confidential', 1, now()),
       ('e3069000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111',
        'e3069000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4',
        'idem-091-pilot-public', 'uav-expert', 'answered', 'public', 1, now()),
       -- 05 cited nothing; 06 cited only the public manual. Both follow a confidential turn.
       ('e3069000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111',
        'e3069000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4',
        'idem-091-pilot-uncited', 'uav-expert', 'refused', 'client_confidential', 1, now()),
       ('e3069000-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111111',
        'e3069000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4',
        'idem-091-pilot-public-conf', 'uav-expert', 'answered', 'client_confidential', 1, now());
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind,
                                       source_version_id, chunk_id, quoted_text, data_class)
values ('11111111-1111-4111-8111-111111111111', 'e3069000-0000-4000-8000-000000000002', 'claim-1', 'chunk',
        '71000000-0000-4000-8000-000000000002', '81000000-0000-4000-8000-000000000004',
        'Synthetic quoted text for 091.', 'client_confidential'),
       ('11111111-1111-4111-8111-111111111111', 'e3069000-0000-4000-8000-000000000004', 'claim-1', 'chunk',
        '71000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000001',
        'Synthetic quoted text for 091.', 'public'),
       ('11111111-1111-4111-8111-111111111111', 'e3069000-0000-4000-8000-000000000006', 'claim-1', 'chunk',
        '71000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000001',
        'Synthetic quoted text for 091.', 'public');

insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question,
                               data_class, payload, derived_from_run_id, created_by, drafted_by, drafted_on)
select ('e3060000-0000-4000-8000-0000000000' || v.n)::uuid, v.org::uuid, 'T091-' || v.n, 'uav-expert', v.origin,
       v.case_type, 'Synthetic question ' || v.n || '.', v.data_class, v.payload::jsonb, v.run::uuid,
       '00000000-0000-4000-8000-0000000000a4', 'builder-agent', '2026-12-22'
  from (values
    -- 01 names the public version the way F34 writes it. It is exported below, so its label is not a SYNTH-* one (#879).
    ('01', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'public',
     '{"expectedSource": "DOC-UAV-0001 page:3 sourceVersionId:71000000-0000-4000-8000-000000000001"}', null),
    -- 02 names Site A in expectedSource; 03 names it only in expectedEvidence.
    ('02', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'client_confidential',
     '{"expectedAnswerPoints": ["Two passes."],
       "expectedSource": "SYNTH-UAV-0002 page:1 sourceVersionId:71000000-0000-4000-8000-000000000002"}', null),
    ('03', '11111111-1111-4111-8111-111111111111', 'expert_written', 'answerable', 'client_confidential',
     '{"expectedEvidence": [{"kind": "chunk", "chunkId": "c1",
        "sourceVersionId": "71000000-0000-4000-8000-000000000002"}]}', null),
    -- 04 is a must-refuse case with no source; 05 is confidential and does not say what it came from.
    ('04', '11111111-1111-4111-8111-111111111111', 'expert_written', 'must_refuse', 'internal',
     '{"expectedSource": "SYNTH-NONE no document covers this"}', null),
    ('05', '11111111-1111-4111-8111-111111111111', 'expert_written', 'must_refuse', 'client_confidential',
     '{"expectedSource": "SYNTH-SITE-02 no version named"}', null),
    -- 06 names a version that is not an id; 08 names company2's version.
    ('06', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'internal',
     '{"expectedSource": "SYNTH-UAV-0001 sourceVersionId:unknown"}', null),
    -- 07 is a pilot draft from an answer that cited Site A.
    ('07', '11111111-1111-4111-8111-111111111111', 'pilot', 'must_refuse', 'client_confidential',
     '{"rating": "incorrect"}', 'e3069000-0000-4000-8000-000000000002'),
    ('08', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'internal',
     '{"expectedSource": "SYNTH-GPR-0001 sourceVersionId:72000000-0000-4000-8000-000000000001"}', null),
    ('09', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'public',
     '{"expectedSource": "SYNTH-UAV-0001 page:9 sourceVersionId:71000000-0000-4000-8000-000000000001"}', null),
    -- 10 names both versions: one readable source does not open the other.
    ('10', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'client_confidential',
     '{"expectedSource": "SYNTH-UAV-0001 sourceVersionId:71000000-0000-4000-8000-000000000001; SYNTH-UAV-0002 sourceVersionId:71000000-0000-4000-8000-000000000002"}', null),
    ('11', '11111111-1111-4111-8111-111111111111', 'expert_written', 'answerable', 'client_confidential',
     '{"expectedEvidence": [{"kind": "chunk", "chunkId": "c1",
        "sourceVersionId": "71000000-0000-4000-8000-000000000002"}]}', null),
    -- 12 and 13 spell the marker differently; 14 and 15 carry evidence that names no usable version.
    ('12', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'internal',
     '{"expectedSource": "SYNTH-UAV-0002 sourceVersionId=71000000-0000-4000-8000-000000000002"}', null),
    ('13', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'internal',
     '{"expectedSource": "SYNTH-UAV-0002 source_version_id: 71000000-0000-4000-8000-000000000002"}', null),
    ('14', '11111111-1111-4111-8111-111111111111', 'expert_written', 'answerable', 'internal',
     '{"expectedEvidence": {"sourceVersionId": "71000000-0000-4000-8000-000000000001"}}', null),
    ('15', '11111111-1111-4111-8111-111111111111', 'expert_written', 'answerable', 'internal',
     '{"expectedEvidence": [{"kind": "chunk", "chunkId": "c1"}]}', null),
    -- 16 is a pilot draft from an answer that cited the public version.
    ('16', '11111111-1111-4111-8111-111111111111', 'pilot', 'must_refuse', 'internal',
     '{"rating": "incorrect"}', 'e3069000-0000-4000-8000-000000000004'),
    -- 17-19 and 21 are confidential pilot drafts whose answer cited nothing (17, 19, 21) or only the
    -- public manual (18). 19 names the manual in its own payload; 21 is a1's own (set below).
    ('17', '11111111-1111-4111-8111-111111111111', 'pilot', 'must_refuse', 'client_confidential',
     '{"rating": "suggest_correction", "correction": "Synthetic correction."}', 'e3069000-0000-4000-8000-000000000005'),
    ('18', '11111111-1111-4111-8111-111111111111', 'pilot', 'must_refuse', 'client_confidential',
     '{"rating": "incorrect"}', 'e3069000-0000-4000-8000-000000000006'),
    ('19', '11111111-1111-4111-8111-111111111111', 'pilot', 'must_refuse', 'client_confidential',
     '{"rating": "incorrect", "expectedSource": "sourceVersionId:71000000-0000-4000-8000-000000000001"}', 'e3069000-0000-4000-8000-000000000005'),
    ('21', '11111111-1111-4111-8111-111111111111', 'pilot', 'must_refuse', 'client_confidential',
     '{"rating": "incorrect"}', 'e3069000-0000-4000-8000-000000000005'),
    -- 22 and 23 name the Site A version without the usual marker.
    ('22', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'internal',
     '{"expectedSource": "SYNTH-UAV-0002 sourceVersionIds: [71000000-0000-4000-8000-000000000002]"}', null),
    ('23', '11111111-1111-4111-8111-111111111111', 'agent_drafted', 'answerable', 'internal',
     '{"expectedSource": "SYNTH-UAV-0002 source_version: 71000000-0000-4000-8000-000000000002"}', null),
    ('20', '22222222-2222-4222-8222-222222222222', 'agent_drafted', 'answerable', 'client_confidential',
     '{"expectedSource": "SYNTH-GPR-0001 sourceVersionId:72000000-0000-4000-8000-000000000001"}', null)
  ) as v(n, org, origin, case_type, data_class, payload, run);
-- 11 is already approved, by a1, who may read its source, so the export has a Site A case to return or withhold.
update public.eval_cases
   set status = 'approved', approved_by = '00000000-0000-4000-8000-0000000000a1', approved_at = now()
 where id = 'e3060000-0000-4000-8000-000000000011';
update public.eval_cases set created_by = '00000000-0000-4000-8000-0000000000a1' where id = 'e3060000-0000-4000-8000-000000000021';

insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits, created_at) values
  ('11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000002',
   '00000000-0000-4000-8000-0000000000a1', 'reject', '{"reason": "Synthetic: later review."}', '2026-12-02T00:00:00Z'),
  ('11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000002',
   '00000000-0000-4000-8000-0000000000a1', 'edit', '{"reason": "Synthetic: earlier review."}', '2026-12-01T00:00:00Z');
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation, status)
values ('e3069000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'uav-expert', '1',
        'synth-corpus-091', 'completed');
insert into public.eval_results (organisation_id, run_id, case_id, score, evidence)
values ('11111111-1111-4111-8111-111111111111', 'e3069000-0000-4000-8000-000000000003',
        'e3060000-0000-4000-8000-000000000002', 1, '["Synthetic quoted evidence."]');

-- a3 holds eval_reviewer too, so in 24-25 only the suspension can be what refuses.
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000005'
  from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111'
   and m.user_id = '00000000-0000-4000-8000-0000000000a3';

-- ---------------------------------------------------------------- 1-3 privileges and shape
select ok(
  has_function_privilege('authenticated', 'public.get_eval_case_review_v1(uuid, uuid)', 'execute')
  and not has_function_privilege('anon', 'public.get_eval_case_review_v1(uuid, uuid)', 'execute')
  and not has_function_privilege('service_role', 'public.get_eval_case_review_v1(uuid, uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.eval_case_source_state(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.eval_case_source_state(uuid)', 'execute'),
  '1 the detail read and the RLS predicate are granted to authenticated only (FAQ-0010)');
select ok(
  not has_function_privilege('authenticated', 'public.eval_case_source_refs(jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.eval_case_source_refs(jsonb)', 'execute'),
  '2 the payload helper is not callable by a request role');
select ok(
  (select p.prosrc ~ '^\s*begin\s+perform public\.set_tenant_scope\(p_organisation_id\);' and p.provolatile = 'v'
     from pg_proc p where p.oid = 'public.get_eval_case_review_v1(uuid, uuid)'::regprocedure),
  '3 the detail read is volatile and sets the scope as its first statement (FAQ-0011)');

-- ---------------------------------------------------------------- 4-13 a reviewer outside Site A
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.listed(), '01,04,09,16',
  '4 a reviewer outside Site A lists the public cases, the pilot draft from a public answer and the sourceless must-refuse one, and no case '
  || 'naming Site A, another tenant''s version, a malformed version, or nothing while confidential');
select is(pg_temp.selected(), '01,04,09,16',
  '5 a direct table read under RLS gives the same answer: no bypass around the RPC');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000002')
          + pg_temp.details('e3060000-0000-4000-8000-000000000007')
          + pg_temp.details('e3060000-0000-4000-8000-000000000010'), 0,
  '6 the detail read returns no row for a known id of a withheld case');
select is(pg_temp.details('e3069999-0000-4000-8000-000000000099'), 0,
  '7 and no row for a guessed id: the same answer');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000012')::text || '/'
          || pg_temp.details('e3060000-0000-4000-8000-000000000013')::text, '0/0',
  '35 nor for an internal case that spells the marker sourceVersionId= or source_version_id:');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000004'), 1,
  '8 control: a must-refuse case with no source opens');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve'),
  '42501: not permitted to review eval cases',
  '9 approving a case whose source they cannot read is refused');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve'),
  pg_temp.review('e3069999-0000-4000-8000-000000000099', 'approve'),
  '10 with exactly the answer a case that does not exist gets');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000002', 'reject') || ' / '
          || pg_temp.review('e3060000-0000-4000-8000-000000000002', 'edit'),
  '42501: not permitted to review eval cases / 42501: not permitted to review eval cases',
  '11 reject and edit are refused the same way');
select is((select count(*)::int from public.eval_reviews
            where case_id = 'e3060000-0000-4000-8000-000000000002'), 0,
  '12 the withheld case''s reviews, which can hold its text, are hidden from a direct read');
select is((select count(*)::int from public.eval_results
            where case_id = 'e3060000-0000-4000-8000-000000000002'), 0,
  '13 and so are its run results and their evidence');

select is(pg_temp.details('e3060000-0000-4000-8000-000000000017')::text || '/' || pg_temp.details('e3060000-0000-4000-8000-000000000018')::text || '/'
          || pg_temp.details('e3060000-0000-4000-8000-000000000019')::text || '/' || pg_temp.details('e3060000-0000-4000-8000-000000000021')::text, '0/0/0/0',
  '40 nor for a confidential pilot draft whose answer cited nothing, or only a public source, whatever its payload names');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000017', 'approve'), pg_temp.review('e3069999-0000-4000-8000-000000000099', 'approve'),
  '41 and approving one gets exactly the unknown-id answer');

-- ---------------------------------------------------------------- 60-66 recording a run, and a taken key (#834)
-- 11 is approved and names Site A, so only its source withholds it from a2.
select is(pg_temp.record_result('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-withheld'),
  '42501: not permitted to record eval runs', '60 a result for a withheld case is refused');
select is(pg_temp.record_result('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-withheld'),
  pg_temp.record_result('e3069999-0000-4000-8000-000000000099', 'synth-corpus-091-withheld'),
  '61 with exactly the answer an unknown id gets');
select is(pg_temp.record_result('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-withheld', 'gpr-expert'),
  pg_temp.record_result('e3069999-0000-4000-8000-000000000099', 'synth-corpus-091-withheld', 'gpr-expert'),
  '62 also when the run is for another expert, so the answer does not say whose case it is');
select is(pg_temp.record_audit('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-withheld'),
  '42501: not permitted to record eval runs', '63 an audit attempt for a withheld case is refused');
select is(pg_temp.record_audit('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-withheld'),
  pg_temp.record_audit('e3069999-0000-4000-8000-000000000099', 'synth-corpus-091-withheld'),
  '64 with exactly the answer an unknown id gets');
select is(pg_temp.draft('T091-02') || ' / ' || pg_temp.draft('T091-01'),
  '23505: eval case key is already used / 23505: eval case key is already used',
  '65 a taken key gets one answer, whether the caller may see the existing case (01) or not (02), and it names nothing');
reset role;
select is(
  (select count(*)::int from public.eval_runs where corpus_generation = 'synth-corpus-091-withheld')
  + (select count(*)::int from public.eval_results where case_id = 'e3060000-0000-4000-8000-000000000011')
  + (select count(*)::int from public.eval_audit_attempts where case_id = 'e3060000-0000-4000-8000-000000000011'),
  0, '66 and none of those calls stored a run, a result or an audit attempt');

-- ---------------------------------------------------------------- 14-20 a Site A reviewer
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.listed(), '01,02,03,04,07,09,10,11,12,13,16,21,22,23',
  '14 a Site A reviewer also lists the Site A cases, the pilot draft that cited Site A (07) and their own (21); '
  || '05, 06, 08, 14, 15 and the pilot drafts of unknown audience (17-19) stay withheld');
select is(pg_temp.selected(), '01,02,03,04,07,09,10,11,12,13,16,21,22,23', '15 and the direct table read agrees');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000014')::text || '/'
          || pg_temp.details('e3060000-0000-4000-8000-000000000015')::text, '0/0',
  '36 evidence that is not a list, or an entry with no source version, withholds the case from everyone');
select is(
  (select d.payload -> 'expectedAnswerPoints' ->> 0 from public.get_eval_case_review_v1(
     '11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000002') as d),
  'Two passes.',
  '16 the detail read returns the reviewed payload');
select is(
  (select d.expected_source_version_ids from public.get_eval_case_review_v1(
     '11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000010') as d),
  array['71000000-0000-4000-8000-000000000001', '71000000-0000-4000-8000-000000000002']::uuid[],
  '17 and every source version the case names');
select is(
  (select d.last_review_decision || ': ' || (d.last_review_edits ->> 'reason')
     from public.get_eval_case_review_v1(
       '11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000002') as d),
  'reject: Synthetic: later review.',
  '18 and the latest review, not the first one stored');
select is((select count(*)::int from public.eval_reviews
            where case_id = 'e3060000-0000-4000-8000-000000000002')
        + (select count(*)::int from public.eval_results
            where case_id = 'e3060000-0000-4000-8000-000000000002'), 3,
  '19 control: both reviews and the result are there to be hidden in 12-13');
select is(pg_temp.exported(), '11', '20 an evals.review admin in Site A exports the approved Site A case');
create temp table t_current_run on commit drop as
  select pg_temp.record_result('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-current') || '/'
         || pg_temp.record_audit('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-current') as outcome;
select is((select t.outcome from t_current_run t) || '/'
          || (select count(*) from public.eval_results where case_id = 'e3060000-0000-4000-8000-000000000011')::text,
  'ok/ok/1', '67 control: a Site A reviewer records a result and an audit attempt for the same case, and reads the result');

select is(pg_temp.details('e3060000-0000-4000-8000-000000000021')::text || '/' || pg_temp.review('e3060000-0000-4000-8000-000000000021', 'approve'),
  '1/42501: author cannot review their own draft',
  '42 the author of such a pilot draft can read it, and still cannot approve it');

-- ---------------------------------------------------------------- 43-50 Site A version superseded
reset role;
update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000000002';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.states(),
  '01:drafted:current,02:drafted:superseded,03:drafted:superseded,04:drafted:none,07:drafted:none,'
  || '09:drafted:current,10:drafted:superseded,11:drafted:superseded,12:drafted:superseded,13:drafted:superseded,'
  || '16:drafted:none,21:drafted:none,22:drafted:superseded,23:drafted:superseded',
  '43 a Site A reviewer still lists its cases, marked superseded, and the approved one (11) is back in the queue');
select is(pg_temp.states('approved'), 'none', '44 it is no longer listed as approved');
select is(
  (select d.status || '/' || (d.approved_by is null and d.approved_at is null)::text || '/' || d.source_state
     from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000011') as d),
  'drafted/true/superseded', '45 and the detail read says the same');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve') || '/' || pg_temp.exported(),
  '23514: the source of this case is no longer current/none',
  '46 it cannot be approved, and the approved one is not exported');
select is((select count(*)::int from public.eval_results where case_id = 'e3060000-0000-4000-8000-000000000002')::text || '/'
          || (select count(*)::int from public.eval_reviews where case_id = 'e3060000-0000-4000-8000-000000000002')::text, '0/2',
  '47 its run evidence, which can quote the source, is hidden; its reviews are not');
create temp table t_superseded_run on commit drop as
  select pg_temp.record_result('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-superseded') || '/'
         || pg_temp.record_audit('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-superseded') as outcome;
create temp table t_superseded_visible on commit drop as
  select count(*) as n from public.eval_results where case_id = 'e3060000-0000-4000-8000-000000000011';
reset role;
select is(
  (select t.outcome from t_superseded_run t) || '/' || (select v.n from t_superseded_visible v) || '/'
  || (select count(*) from public.eval_results x join public.eval_runs r on r.id = x.run_id
       where r.corpus_generation = 'synth-corpus-091-superseded')::text
  || '/' || (select count(*) from public.eval_audit_attempts x join public.eval_runs r on r.id = x.run_id
              where r.corpus_generation = 'synth-corpus-091-superseded')::text,
  'ok/ok/0/1/1', '68 a run whose case was superseded meanwhile is saved with its audit attempt, and its result is stored but hidden (#834)');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.listed() || '/' || pg_temp.selected() || '/' || pg_temp.details('e3060000-0000-4000-8000-000000000002')::text
          || pg_temp.details('e3060000-0000-4000-8000-000000000011')::text, '01,04,09,16/01,04,09,16/00',
  '48 a reviewer outside Site A sees none of them, by list, table or detail');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve'), pg_temp.review('e3069999-0000-4000-8000-000000000099', 'approve'),
  '49 and a decision gets exactly the unknown-id answer, not the superseded one');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b1');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222')::text || '/'
          || pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve', '22222222-2222-4222-8222-222222222222'),
  '0/42501: not permitted to review eval cases', '50 nor can another tenant tell it exists');
reset role;
update public.source_versions set state = 'published' where id = '71000000-0000-4000-8000-000000000002';

-- ---------------------------------------------------------------- 21-28 no permission, suspended, other tenant
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a4');
select is(pg_temp.listed() || '/' || pg_temp.selected() || '/'
          || pg_temp.details('e3060000-0000-4000-8000-000000000002')::text, 'none/none/0',
  '21 a Site A member without evals.review reads nothing by list, table or detail');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve'),
  '42501: not permitted to review eval cases', '22 and cannot review');

select pg_temp.as_user('00000000-0000-4000-8000-0000000000a3');
select is(pg_temp.selected(), 'none', '23 a suspended reviewer reads no row, even with the scope still set');
select is(pg_temp.try_sql($$ select count(*) from public.get_eval_case_review_v1(
    '11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000001') $$), '28000',
  '24 the detail read refuses a suspended member at scope');
select is(left(pg_temp.review('e3060000-0000-4000-8000-000000000001', 'approve'), 5), '28000',
  '25 and so does a review');

select pg_temp.as_user('00000000-0000-4000-8000-0000000000b1');
select is(pg_temp.try_sql($$ select count(*) from public.get_eval_case_review_v1(
    '11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000001') $$), '28000',
  '26 a company2 reviewer naming company1 is refused at scope');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222')::text
          || '/' || pg_temp.details('e3060000-0000-4000-8000-000000000020', '22222222-2222-4222-8222-222222222222')::text,
  '0/1', '27 under their own scope a company1 id returns no row, and their own case returns one');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000001', 'approve', '22222222-2222-4222-8222-222222222222'),
  '42501: not permitted to review eval cases', '28 nor can they review a company1 case');

-- ---------------------------------------------------------------- 37-38 a binding narrows the source
-- The public source is bound to Site A, so a2 loses it and a1 keeps it (060: bindings only narrow).
reset role;
insert into public.source_acl_bindings (organisation_id, source_id, project_id)
values ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000001',
        '41000000-0000-4000-8000-000000000001');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.listed() || '/' || pg_temp.selected(), '04/04',
  '37 binding a tenant-wide source to a project withholds its cases from a reviewer outside that project');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.listed(), '01,02,03,04,07,09,10,11,12,13,16,18,21,22,23',
  '38 and a member of the bound project still lists them, with 18, whose cited source now has a known audience');
reset role;
delete from public.source_acl_bindings
 where source_id = '61000000-0000-4000-8000-000000000001'
   and project_id = '41000000-0000-4000-8000-000000000001';

-- ---------------------------------------------------------------- 29 leaving the project
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001'
   and user_id = '00000000-0000-4000-8000-0000000000a1';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.listed() || '/' || pg_temp.exported(), '01,04,09,16,21/none',
  '29 after leaving Site A the admin neither lists nor exports its cases; 21 is their own draft');

-- ---------------------------------------------------------------- 30, 51-52 superseded public version
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
create temp table t_approved on commit drop as
  select pg_temp.review('e3060000-0000-4000-8000-000000000001', 'approve') as result;
reset role;
update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000000001';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.states(), '01:drafted:superseded,04:drafted:none,09:drafted:superseded,16:drafted:none',
  '30 cases naming a superseded tenant-wide version go back to the queue, marked, the approved one (01) included; '
  || 'a pilot draft whose answer cited it stays, as the answer itself does');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000009', 'approve'), '23514: the source of this case is no longer current',
  '51 and approving one is refused');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.exported(), 'none', '52 nor is the approved one exported (31 is the control)');
reset role;
update public.source_versions set state = 'published' where id = '71000000-0000-4000-8000-000000000001';

-- ---------------------------------------------------------------- 31-34, 39, 53-54 revoked public source
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is((select result from t_approved) || '/' || pg_temp.exported(), 'ok/01',
  '31 control: with its source published, case 01 was approved and is exported');
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000000001', 'synthetic revocation for 091');
select is(pg_temp.states() || '/' || pg_temp.exported(),
  '01:drafted:revoked,04:drafted:none,09:drafted:revoked,21:drafted:none/none',
  '32 once the source is revoked its cases go back to the queue, marked revoked, and the approved one leaves the export');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000016')::text || '/'
          || pg_temp.review('e3060000-0000-4000-8000-000000000016', 'approve'),
  '0/42501: not permitted to review eval cases',
  '39 a pilot draft whose answer cited the revoked source can be neither opened nor approved (30 is the control)');
select is(pg_temp.review('e3060000-0000-4000-8000-000000000009', 'approve'),
  '23514: the source of this case is no longer current',
  '33 approving a case whose expected source was revoked is refused');
reset role;
select is(
  (select c.status || '/' || (c.approved_by is null)::text || '/'
          || (select count(*) from public.eval_reviews r where r.case_id = c.id)::text
     from public.eval_cases c where c.id = 'e3060000-0000-4000-8000-000000000009'),
  'drafted/true/0', '34 and leaves the case as it was, with no review recorded');

select is((select c.status from public.eval_cases c where c.id = 'e3060000-0000-4000-8000-000000000001'), 'approved',
  '53 the stored approval is untouched by the revocation: only the reads and the export stop honouring it');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
create temp table t_rejected on commit drop as select pg_temp.review('e3060000-0000-4000-8000-000000000001', 'reject') as result;
reset role;
select is((select t.result from t_rejected t) || '/' || (select c.status from public.eval_cases c where c.id = 'e3060000-0000-4000-8000-000000000001'),
  'ok/drafted', '54 rejecting it is allowed, and clears the stored approval');

-- ---------------------------------------------------------------- 55-59 revoked, then deleted, Site A source
-- 24 names an earlier, already superseded version of the Site A source. revoke_source_v1 leaves such a
-- version superseded, so in 59 only the source's own lifecycle state can say revoked.
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at)
values ('e3062000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
        '61000000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000002', 2,
        '00000000-0000-4000-8000-0000000000a1', 'client_confidential', md5('091-v2') || md5('091-v2-tail'),
        'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v2.json',
        'superseded', 'v1', now());
insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question,
                               data_class, payload, created_by, drafted_by, drafted_on)
values ('e3060000-0000-4000-8000-000000000024', '11111111-1111-4111-8111-111111111111', 'T091-24', 'uav-expert',
        'agent_drafted', 'answerable', 'Synthetic question 24.', 'client_confidential',
        '{"expectedSource": "SYNTH-UAV-0002 sourceVersionId:e3062000-0000-4000-8000-000000000001"}',
        '00000000-0000-4000-8000-0000000000a4', 'builder-agent', '2026-12-22');
insert into public.project_memberships (organisation_id, project_id, user_id)
values ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
create temp table t_before_revoke on commit drop as
  select d.source_state from public.get_eval_case_review_v1(
    '11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000024') as d;
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000000002', 'synthetic Site A revocation for 091');
create temp table t_after_revoke on commit drop as
  select d.source_state from public.get_eval_case_review_v1(
    '11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000024') as d;
reset role;
select is(
  (select b.source_state from t_before_revoke b) || '/'
  || (select v.state from public.source_versions v where v.id = 'e3062000-0000-4000-8000-000000000001') || '/'
  || (select a.source_state from t_after_revoke a),
  'superseded/superseded/revoked',
  '59 a case naming an already superseded version reads revoked once its source is revoked: revoked wins');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(
  (select d.status || '/' || d.source_state
     from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', 'e3060000-0000-4000-8000-000000000011') as d)
  || '/' || pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve') || '/' || pg_temp.exported(),
  'drafted/revoked/23514: the source of this case is no longer current/none',
  '55 a Site A reviewer opens a case whose Site A source was revoked, and can neither approve nor export it');
create temp table t_revoked_run on commit drop as
  select pg_temp.record_result('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-revoked') || '/'
         || pg_temp.record_audit('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-revoked') as outcome;
create temp table t_revoked_visible on commit drop as
  select count(*) as n from public.eval_results where case_id = 'e3060000-0000-4000-8000-000000000011';
reset role;
select is(
  (select t.outcome from t_revoked_run t) || '/' || (select v.n from t_revoked_visible v) || '/'
  || (select count(*) from public.eval_results x join public.eval_runs r on r.id = x.run_id
       where r.corpus_generation = 'synth-corpus-091-revoked')::text
  || '/' || (select count(*) from public.eval_audit_attempts x join public.eval_runs r on r.id = x.run_id
              where r.corpus_generation = 'synth-corpus-091-revoked')::text,
  'ok/ok/0/1/1', '69 and so is one whose source was revoked');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.record_result('e3060000-0000-4000-8000-000000000011', 'synth-corpus-091-withheld'),
  pg_temp.record_result('e3069999-0000-4000-8000-000000000099', 'synth-corpus-091-withheld'),
  '70 outside Site A it is still an unknown id');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000011')::text || '/' || pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve'),
  '0/' || pg_temp.review('e3069999-0000-4000-8000-000000000099', 'approve'),
  '56 a reviewer outside Site A gets the unknown-id answer for it');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b1');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000011', '22222222-2222-4222-8222-222222222222')::text || '/'
          || pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve', '22222222-2222-4222-8222-222222222222'),
  '0/42501: not permitted to review eval cases', '57 and so does another tenant');
reset role;
update public.source_versions set state = 'deleting' where id = '71000000-0000-4000-8000-000000000002';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.details('e3060000-0000-4000-8000-000000000011')::text || '/' || pg_temp.review('e3060000-0000-4000-8000-000000000002', 'approve'),
  '0/42501: not permitted to review eval cases',
  '58 once the version is being deleted its cases are withheld from everyone');
reset role;

select * from finish();
rollback;
