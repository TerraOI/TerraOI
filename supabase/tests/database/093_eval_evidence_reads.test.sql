-- T-312 (#674, ADR-0018 slice 2): reading a source to pick a quote from, and an approved case whose
-- evidence no longer holds. Migration: 20261223101000_eval_evidence_reads.sql.
-- Seed: as in 092. a1 is in Site A with evals.review admin; a2 is a reviewer outside Site A; a3 is
-- suspended; a4 is in Site A and in company2, without evals.review; b1 is company2's reviewer.
-- Added here: source 931 (public, tenant-wide), version 1 superseded (930) and version 2 published (931,
-- 30 chunks). All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(27);

-- ---------------------------------------------------------------- helpers
create function pg_temp.as_user(p_sub uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', p_sub::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;
-- The chunk indexes the read returns, in its order; 'none' for no row; or the SQLSTATE. `p_arrive` is the
-- scope the transaction already carries.
create function pg_temp.chunks(p_version uuid, p_page integer default null, p_from integer default null,
                               p_limit integer default null,
                               p_org uuid default '11111111-1111-4111-8111-111111111111',
                               p_arrive text default '') returns text
language plpgsql as $$
begin
  perform set_config('app.organisation_id', p_arrive, true);
  return (select coalesce(string_agg(x.o_chunk_index::text, ',' order by x.ordinality), 'none')
            from public.read_eval_source_chunks_v1(p_org, p_version, p_page, p_from, p_limit) with ordinality as x);
exception when others then
  return sqlstate;
end;
$$;
create function pg_temp.k(p_n text) returns uuid language sql as $$
  select ('e3190000-0000-4000-8000-0000000000' || p_n)::uuid;
$$;
create function pg_temp.bind(p_n text, p_version text, p_chunk text, p_quote text) returns text
language plpgsql as $$
begin
  perform public.approve_eval_case_with_evidence_v1('11111111-1111-4111-8111-111111111111', pg_temp.k(p_n),
    jsonb_build_array(jsonb_build_object(
      'sourceVersionId', '71000000-0000-4000-8000-000000000' || p_version,
      'chunkId', '81000000-0000-4000-8000-' || p_chunk, 'quotedText', p_quote)));
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end;
$$;
create function pg_temp.review(p_n text, p_decision text) returns text language plpgsql as $$
begin
  perform public.review_eval_case_v1('11111111-1111-4111-8111-111111111111', pg_temp.k(p_n), p_decision, '{}'::jsonb);
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end;
$$;
-- This file's cases as the list gives them: NN:status:source_state.
create function pg_temp.states(p_status text default null) returns text language sql as $$
  select coalesce(string_agg(right(l.id::text, 2) || ':' || l.status || ':' || l.source_state, ',' order by l.id), 'none')
    from public.list_eval_cases_v1('11111111-1111-4111-8111-111111111111', p_status) as l
   where l.id::text like 'e3190000%';
$$;
create function pg_temp.exported() returns text language sql as $$
  select coalesce(string_agg(right(x.id::text, 2), ',' order by x.id), 'none')
    from public.export_approved_eval_cases_v1('11111111-1111-4111-8111-111111111111') as x
   where x.id::text like 'e3190000%';
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000931', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-093', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, payload, published_at) values
  ('71000000-0000-4000-8000-000000000930', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000931', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9300', 16), 'knowledge/synthetic-093/930',
   'superseded', 'v1', '{"filename": "synthetic-manual-v1.pdf"}', now()),
  ('71000000-0000-4000-8000-000000000931', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000931', '51000000-0000-4000-8000-000000000001', 2,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9310', 16), 'knowledge/synthetic-093/931',
   'published', 'v1', '{"filename": "synthetic-manual.pdf"}', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
values ('81000000-0000-4000-8000-000000930000', '11111111-1111-4111-8111-111111111111',
        '71000000-0000-4000-8000-000000000930', 0, '{"page": 1}', 'Synthetic superseded passage.', 'public');
-- Three chunks a page: 0-11 on pages 1-4, 12-28 on pages 6-11 (nothing starts on page 5); 29 has no page.
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select ('81000000-0000-4000-8000-000000931' || lpad(i::text, 3, '0'))::uuid, '11111111-1111-4111-8111-111111111111',
       '71000000-0000-4000-8000-000000000931', i,
       case when i = 29 then '{}'::jsonb
            else jsonb_build_object('page', i / 3 + case when i < 12 then 1 else 2 end) end,
       'Synthetic passage number ' || i || '.', 'public'
  from generate_series(0, 29) as i;

insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question,
                               data_class, payload, created_by, drafted_by, drafted_on)
select pg_temp.k(v.n), '11111111-1111-4111-8111-111111111111', 'T093-' || v.n, 'uav-expert', 'agent_drafted',
       'answerable', 'Synthetic question ' || v.n || '.', v.data_class, v.payload::jsonb,
       '00000000-0000-4000-8000-0000000000a4', 'builder-agent', '2026-12-22'
  from (values
    ('01', 'public', '{"citationRequired": true}'),
    -- 02 is a draft whose unchecked evidence names a chunk that is not in the version.
    ('02', 'public',
     '{"citationRequired": true, "expectedEvidence": [{"kind": "chunk", "span": {"startChar": 0, "endChar": 5},
        "sourceVersionId": "71000000-0000-4000-8000-000000000001", "chunkId": "81000000-0000-4000-8000-000000000999"}]}'),
    ('03', 'internal', '{"citationRequired": true}'),
    -- 04 is internal and holds evidence from the confidential Site A version.
    ('04', 'internal',
     '{"expectedEvidence": [{"kind": "chunk", "span": {"startChar": 0, "endChar": 5},
        "sourceVersionId": "71000000-0000-4000-8000-000000000002", "chunkId": "81000000-0000-4000-8000-000000000004"}]}')
  ) as v(n, data_class, payload);
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation, status)
values ('e3199000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'uav-expert', '1',
        'synth-corpus-093', 'completed');
insert into public.eval_results (organisation_id, run_id, case_id, score, evidence)
values ('11111111-1111-4111-8111-111111111111', 'e3199000-0000-4000-8000-000000000001', pg_temp.k('01'), 1,
        '["Synthetic quoted evidence."]');

-- ---------------------------------------------------------------- 1-2 privileges and shape
select ok(
  has_function_privilege('authenticated', 'public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, integer)', 'execute')
  and not has_function_privilege('anon', 'public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, integer)', 'execute')
  and not has_function_privilege('service_role', 'public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, integer)', 'execute'),
  '1 the chunk read is granted to authenticated only (FAQ-0010)');
select ok(
  (select p.proargnames[1] = 'p_organisation_id' and p.provolatile = 'v' and not p.prosecdef
          and p.prosrc ~ '\sbegin\s+perform public\.set_tenant_scope\(p_organisation_id\);'
     from pg_proc p
    where p.oid = 'public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, integer)'::regprocedure),
  '2 it sets the scope as its first statement and runs with the caller''s rights, so RLS is its ceiling (FAQ-0011)');

-- ---------------------------------------------------------------- 3-9 reading a document
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(
  (select concat_ws('|', r.o_file_name, r.o_version_number, r.o_chunk_id, r.o_chunk_index, r.o_locator, r.o_body_text, r.o_data_class)
     from public.read_eval_source_chunks_v1('11111111-1111-4111-8111-111111111111',
            '71000000-0000-4000-8000-000000000931', null, 4, 1) as r),
  'synthetic-manual.pdf|2|81000000-0000-4000-8000-000000931004|4|{"page": 2}|Synthetic passage number 4.|public',
  '3 a chunk comes with its text, locator and class, and the document''s file name and version');
select is(
  (select count(*)::text || '/' || count(r.o_file_name)::text
     from public.read_eval_source_chunks_v1('11111111-1111-4111-8111-111111111111',
            '71000000-0000-4000-8000-000000000001', null, null, null) as r),
  '3/0', '4 a document with no file name is still read');
select is(pg_temp.chunks('71000000-0000-4000-8000-000000000931'),
  (select string_agg(i::text, ',' order by i) from generate_series(0, 24) as i),
  '5 by default it returns the first 25 chunks in order');
select is(
  pg_temp.chunks('71000000-0000-4000-8000-000000000931', null, 25) || ' '
  || pg_temp.chunks('71000000-0000-4000-8000-000000000931', null, 3, 2) || ' '
  || pg_temp.chunks('71000000-0000-4000-8000-000000000931', null, 30),
  '25,26,27,28,29 3,4 none', '6 it continues from an index, and ends with no row');
select is(
  pg_temp.chunks('71000000-0000-4000-8000-000000000931', 4, null, 5) || ' '
  || pg_temp.chunks('71000000-0000-4000-8000-000000000931', 5, null, 2) || ' '
  || pg_temp.chunks('71000000-0000-4000-8000-000000000931', 12),
  '9,10,11,12,13 12,13 none',
  '7 it opens at a page and runs on, at the next page when none starts there, and past the end finds nothing');
select is(
  (select string_agg(distinct pg_temp.chunks('71000000-0000-4000-8000-000000000931', t.page, t.from_index, t.lim), ' ')
     from (values (1, 0, null::integer), (0, null, null), (null, -1, null), (null, null, 0), (null, null, 26)) as t(page, from_index, lim)),
  '22023', '8 a page with an index, or a bound out of range, is refused');
select is(
  (select string_agg(distinct pg_temp.chunks('71000000-0000-4000-8000-000000000002', t.page, t.from_index, t.lim), ' ')
     from (values (1, 0, null::integer), (0, null, null)) as t(page, from_index, lim)),
  '22023', '9 the same way for a document the reviewer cannot read, so the refusal says nothing about it');

-- ---------------------------------------------------------------- 10-15 what it withholds, and from whom
select is(
  (select string_agg(distinct pg_temp.chunks(t.version), ' ')
     from (values ('71000000-0000-4000-8000-000000000002'::uuid), ('72000000-0000-4000-8000-000000000001'::uuid),
                  ('71000000-0000-4000-8000-000000000930'::uuid), ('71000000-0000-4000-8000-000000000999'::uuid),
                  (null::uuid)) as t(version)),
  'none', '10 another project''s, another tenant''s, a superseded, an unknown and no version all give no row');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.chunks('71000000-0000-4000-8000-000000000002'), '0,1', '11 control: a Site A reviewer reads the Site A note');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a4');
select is(pg_temp.chunks('71000000-0000-4000-8000-000000000002') || ' ' || pg_temp.chunks('71000000-0000-4000-8000-000000000931'),
  'none none', '12 a Site A member without evals.review reads nothing here');
select is(pg_temp.chunks('71000000-0000-4000-8000-000000000931', p_arrive => '22222222-2222-4222-8222-222222222222'),
  '28000', '13 nor can a transaction scoped to one tenant be moved to another');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a3');
create temp table t_suspended on commit drop as
  select pg_temp.chunks('71000000-0000-4000-8000-000000000931') as result;
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b1');
select is(
  concat_ws(' ', (select t.result from t_suspended t),
    pg_temp.chunks('71000000-0000-4000-8000-000000000931'),
    pg_temp.chunks('71000000-0000-4000-8000-000000000931', p_org => '22222222-2222-4222-8222-222222222222'),
    pg_temp.chunks('72000000-0000-4000-8000-000000000001', p_org => '22222222-2222-4222-8222-222222222222')),
  '28000 28000 none 0,1',
  '14 a suspended member and another tenant are refused at scope; under its own scope company2 reads only its own');
reset role;
insert into public.source_acl_bindings (organisation_id, source_id, project_id)
values ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000931',
        '41000000-0000-4000-8000-000000000001');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.chunks('71000000-0000-4000-8000-000000000931', null, 0, 1), 'none',
  '15 a source bound to Site A closes to a reviewer outside it');
reset role;
delete from public.source_acl_bindings where source_id = '61000000-0000-4000-8000-000000000931';

-- ---------------------------------------------------------------- 16-25 evidence that no longer holds
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.bind('01', '931', '000000931000', 'passage number 0'), 'ok', '16 a public case is approved with evidence');
select is(pg_temp.states(), '01:approved:current,02:drafted:evidence_outdated,03:drafted:none',
  '17 a draft whose evidence does not hold is marked; 04, which names Site A, stays withheld here');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.states() || ' ' || pg_temp.exported(),
  '01:approved:current,02:drafted:evidence_outdated,03:drafted:none,04:drafted:evidence_outdated 01',
  '18 a Site A reviewer sees 04 marked too, its class being below its evidence''s; the approved case is exported');
select is((select count(*)::int from public.eval_results where case_id = pg_temp.k('01')), 1,
  '19 control: the approved case''s result is readable');

reset role;
update public.source_versions set data_class = 'internal' where id = '71000000-0000-4000-8000-000000000931';
update public.knowledge_chunks set data_class = 'internal' where source_version_id = '71000000-0000-4000-8000-000000000931';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.states() || ' ' || pg_temp.states('approved') || ' ' || pg_temp.exported(),
  '01:drafted:evidence_outdated,02:drafted:evidence_outdated,03:drafted:none,04:drafted:evidence_outdated none none',
  '20 once its source''s class is raised above it, the case is back in the queue, and out of the export');
select is(
  (select concat_ws('/', d.status, d.approved_by is null and d.approved_at is null, d.source_state, d.last_review_decision)
     from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', pg_temp.k('01')) as d),
  'drafted/t/evidence_outdated/approve', '21 the detail read says the same, with the earlier approval as its latest review');
select is((select count(*)::int from public.eval_results where case_id = pg_temp.k('01')), 0,
  '22 its earlier result is hidden, as for any case that is not current');
select is(pg_temp.review('01', 'approve'), '23514: the source of this case is no longer current',
  '23 the old path refuses it as not current');
select is(
  pg_temp.bind('01', '931', '000000931000', 'passage number 0') || ' '
  || pg_temp.bind('02', '001', '000000000001', 'compass calibration is current'),
  'ok ok', '24 approving with evidence is the way back, for the approved case and the draft');
select is(
  pg_temp.states('approved') || ' ' || pg_temp.exported() || ' '
  || (select d.data_class from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', pg_temp.k('01')) as d),
  '01:approved:current,02:approved:current 01,02 internal', '25 both are current and exported again, 01 under the new class');

-- ---------------------------------------------------------------- 26-27 revoked and superseded still come first
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000000931', 'synthetic revocation for 093');
select is(pg_temp.chunks('71000000-0000-4000-8000-000000000931'), 'none', '26 a revoked document can no longer be read');
reset role;
update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000000001';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.states(),
  '01:drafted:revoked,02:drafted:superseded,03:drafted:none,04:drafted:evidence_outdated',
  '27 a revoked or superseded source is still named as the reason');

select * from finish();
rollback;
