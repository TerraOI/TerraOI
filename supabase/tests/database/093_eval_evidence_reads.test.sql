-- T-312 (#674, ADR-0018 slice 2): reading a source to pick a quote from, and an approved case whose
-- evidence no longer holds. Migrations: 20261223230000_eval_evidence_reads.sql, and
-- 20261227020000_eval_source_page_size.sql for the size of one page (38-42).
-- Seed: as in 092. a1 is in Site A with evals.review admin; a2 is a reviewer outside Site A; a3 is
-- suspended; a4 is in Site A and in company2, without evals.review; b1 is company2's reviewer.
-- Added here: source 931 (public, tenant-wide), version 1 superseded (930) and version 2 published (931,
-- 30 chunks); source 932, whose only version is still in review. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(42);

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
                               p_arrive text default '', p_chunk uuid default null) returns text
language plpgsql as $$
begin
  perform set_config('app.organisation_id', p_arrive, true);
  return (select coalesce(string_agg(x.o_chunk_index::text, ',' order by x.ordinality), 'none')
            from public.read_eval_source_chunks_v1(p_org, p_version, p_page, p_from, p_chunk, p_limit) with ordinality as x);
exception when others then
  return sqlstate;
end;
$$;
create function pg_temp.k(p_n text) returns uuid language sql as $$
  select ('e3190000-0000-4000-8000-0000000000' || p_n)::uuid;
$$;
create function pg_temp.c(p_n text) returns uuid language sql as $$
  select ('81000000-0000-4000-8000-000000' || p_n)::uuid;
$$;
-- The revision a reviewer would have read just before deciding.
create function pg_temp.rev(p_case uuid) returns integer language sql security definer as $$
  select c.revision from public.eval_cases c where c.id = p_case;
$$;
create function pg_temp.bind(p_n text, p_version text, p_chunk text, p_quote text) returns text
language plpgsql as $$
begin
  perform public.approve_eval_case_with_evidence_v2('11111111-1111-4111-8111-111111111111', pg_temp.k(p_n), pg_temp.rev(pg_temp.k(p_n)),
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
  perform public.review_eval_case_v2('11111111-1111-4111-8111-111111111111', pg_temp.k(p_n), pg_temp.rev(pg_temp.k(p_n)), p_decision, '{}'::jsonb);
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
create function pg_temp.state(p_n text) returns text language sql as $$
  select l.status || ':' || l.source_state
    from public.list_eval_cases_v1('11111111-1111-4111-8111-111111111111', null) as l
   where l.id = pg_temp.k(p_n);
$$;
create function pg_temp.exported() returns text language sql as $$
  select coalesce(string_agg(right(x.id::text, 2), ',' order by x.id), 'none')
    from public.export_approved_eval_cases_v1('11111111-1111-4111-8111-111111111111') as x
   where x.id::text like 'e3190000%';
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000931', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-093', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000932', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-093-932', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, payload, published_at) values
  ('71000000-0000-4000-8000-000000000930', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000931', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9300', 16), 'knowledge/synthetic-093/930',
   'superseded', 'v1', '{"filename": "synthetic-manual-v1.pdf"}', now()),
  ('71000000-0000-4000-8000-000000000931', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000931', '51000000-0000-4000-8000-000000000001', 2,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9310', 16), 'knowledge/synthetic-093/931',
   'published', 'v1', '{"filename": "synthetic-manual.pdf"}', now()),
  ('71000000-0000-4000-8000-000000000932', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000932', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9320', 16), 'knowledge/synthetic-093/932',
   'awaiting_review', 'v1', null, null);
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
values ('81000000-0000-4000-8000-000000930000', '11111111-1111-4111-8111-111111111111',
        '71000000-0000-4000-8000-000000000930', 0, '{"page": 1}', 'Synthetic superseded passage.', 'public'),
       ('81000000-0000-4000-8000-000000932000', '11111111-1111-4111-8111-111111111111',
        '71000000-0000-4000-8000-000000000932', 0, '{"page": 1}', 'Synthetic passage in review.', 'public');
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
  has_function_privilege('authenticated', 'public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer)', 'execute')
  and not has_function_privilege('anon', 'public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer)', 'execute')
  and not has_function_privilege('service_role', 'public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer)', 'execute'),
  '1 the chunk read is granted to authenticated only (FAQ-0010)');
select ok(
  (select p.proargnames[1] = 'p_organisation_id' and p.provolatile = 'v' and not p.prosecdef
          and p.prosrc ~ '\sbegin\s+perform public\.set_tenant_scope\(p_organisation_id\);'
     from pg_proc p
    where p.oid = 'public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer)'::regprocedure),
  '2 it sets the scope as its first statement and runs with the caller''s rights, so RLS is its ceiling (FAQ-0011)');

-- ---------------------------------------------------------------- 3-10 reading a document
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(
  (select concat_ws('|', r.o_file_name, r.o_version_number, r.o_chunk_id, r.o_chunk_index, r.o_locator, r.o_body_text, r.o_data_class)
     from public.read_eval_source_chunks_v1('11111111-1111-4111-8111-111111111111',
            '71000000-0000-4000-8000-000000000931', null, 4, null, 1) as r),
  'synthetic-manual.pdf|2|81000000-0000-4000-8000-000000931004|4|{"page": 2}|Synthetic passage number 4.|public',
  '3 a chunk comes with its text, locator and class, and the document''s file name and version');
select is(
  (select count(*)::text || '/' || count(r.o_file_name)::text
     from public.read_eval_source_chunks_v1('11111111-1111-4111-8111-111111111111',
            '71000000-0000-4000-8000-000000000001', null, null, null, null) as r),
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
  pg_temp.chunks('71000000-0000-4000-8000-000000000931', p_limit => 3, p_chunk => pg_temp.c('931013')) || ' '
  || pg_temp.chunks('71000000-0000-4000-8000-000000000931', p_chunk => pg_temp.c('931029')),
  '13,14,15 29', '8 it opens at a chunk and runs on, whether or not that chunk has a page');
select is(
  (select string_agg(distinct pg_temp.chunks('71000000-0000-4000-8000-000000000931', t.page, t.from_index, t.lim, p_chunk => t.chunk), ' ')
     from (values (1, 0, null::integer, null::uuid), (0, null, null, null), (null, -1, null, null), (null, null, 0, null),
                  (null, null, 26, null), (1, null, null, pg_temp.c('931000')), (null, 0, null, pg_temp.c('931000')),
                  (1, 0, null, pg_temp.c('931000')), (null, null, 0, pg_temp.c('931000'))) as t(page, from_index, lim, chunk)),
  '22023', '9 more than one place to start, or a bound out of range, is refused');
select is(
  (select string_agg(distinct pg_temp.chunks('71000000-0000-4000-8000-000000000002', t.page, t.from_index, p_chunk => t.chunk), ' ')
     from (values (1, 0, null::uuid), (0, null, null), (1, null, pg_temp.c('000004'))) as t(page, from_index, chunk)),
  '22023', '10 the same way for a document the reviewer cannot read, so the refusal says nothing about it');

-- ---------------------------------------------------------------- 11-19 what it withholds, and from whom
select is(
  (select string_agg(distinct pg_temp.chunks(t.version), ' ')
     from (values ('71000000-0000-4000-8000-000000000002'::uuid), ('72000000-0000-4000-8000-000000000001'::uuid),
                  ('71000000-0000-4000-8000-000000000930'::uuid), ('71000000-0000-4000-8000-000000000999'::uuid),
                  (null::uuid)) as t(version)),
  'none', '11 another project''s, another tenant''s, a superseded, an unknown and no version all give no row');
select is(
  (select string_agg(distinct pg_temp.chunks(t.version, 1), ' ')
     from (values ('71000000-0000-4000-8000-000000000002'::uuid), ('72000000-0000-4000-8000-000000000001'::uuid),
                  ('71000000-0000-4000-8000-000000000930'::uuid), ('71000000-0000-4000-8000-000000000999'::uuid)) as t(version)),
  'none', '12 nor do they when asked for a page');
select is(
  (select string_agg(distinct pg_temp.chunks(t.version, p_chunk => t.chunk), ' ')
     from (values ('71000000-0000-4000-8000-000000000931'::uuid, pg_temp.c('000999')),  -- unknown
                  ('71000000-0000-4000-8000-000000000931', pg_temp.c('000001')),        -- in another version they may read
                  ('71000000-0000-4000-8000-000000000931', pg_temp.c('000004')),        -- in another project's version
                  ('71000000-0000-4000-8000-000000000002', pg_temp.c('000004')),        -- the same, with its own version
                  ('72000000-0000-4000-8000-000000000001', '82000000-0000-4000-8000-000000000001'),  -- another tenant's
                  ('71000000-0000-4000-8000-000000000930', pg_temp.c('930000')),        -- superseded
                  (null, pg_temp.c('931000'))) as t(version, chunk)),
  'none', '13 an unknown chunk, a withheld one and one from another version all give no row either');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(
  pg_temp.chunks('71000000-0000-4000-8000-000000000002') || ' ' || pg_temp.chunks('71000000-0000-4000-8000-000000000002', p_chunk => pg_temp.c('000005')),
  '0,1 1', '14 control: a Site A reviewer reads the Site A note, and opens it at a chunk');
select is(
  (select count(*) from public.knowledge_chunks where id = pg_temp.c('932000')) || '/'
  || pg_temp.chunks('71000000-0000-4000-8000-000000000932') || '/' || pg_temp.chunks('71000000-0000-4000-8000-000000000932', 1) || '/'
  || pg_temp.chunks('71000000-0000-4000-8000-000000000932', p_chunk => pg_temp.c('932000')),
  '1/none/none/none', '15 a version still in review gives no row, though RLS lets this reviewer read its chunk');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a4');
select is(
  pg_temp.chunks('71000000-0000-4000-8000-000000000002') || ' ' || pg_temp.chunks('71000000-0000-4000-8000-000000000931') || ' '
  || pg_temp.chunks('71000000-0000-4000-8000-000000000931', p_chunk => pg_temp.c('931000')),
  'none none none', '16 a Site A member without evals.review reads nothing here');
select is(pg_temp.chunks('71000000-0000-4000-8000-000000000931', p_arrive => '22222222-2222-4222-8222-222222222222'),
  '28000', '17 nor can a transaction scoped to one tenant be moved to another');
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
  '18 a suspended member and another tenant are refused at scope; under its own scope company2 reads only its own');
reset role;
insert into public.source_acl_bindings (organisation_id, source_id, project_id)
values ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000931',
        '41000000-0000-4000-8000-000000000001');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.chunks('71000000-0000-4000-8000-000000000931', null, 0, 1), 'none',
  '19 a source bound to Site A closes to a reviewer outside it');
reset role;
delete from public.source_acl_bindings where source_id = '61000000-0000-4000-8000-000000000931';

-- ---------------------------------------------------------------- 20-35 evidence that no longer holds
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.bind('01', '931', '000000931000', 'passage number 0'), 'ok', '20 a public case is approved with evidence');
select is(pg_temp.states(), '01:approved:current,02:drafted:evidence_outdated,03:drafted:none',
  '21 a draft whose evidence does not hold is marked; 04, which names Site A, stays withheld here');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.states() || ' ' || pg_temp.exported(),
  '01:approved:current,02:drafted:evidence_outdated,03:drafted:none,04:drafted:evidence_outdated 01',
  '22 a Site A reviewer sees 04 marked too, its class being below its evidence''s; the approved case is exported');
select is((select count(*)::int from public.eval_results where case_id = pg_temp.k('01')), 1,
  '23 control: the approved case''s result is readable');

reset role;
update public.source_versions set data_class = 'internal' where id = '71000000-0000-4000-8000-000000000931';
update public.knowledge_chunks set data_class = 'internal' where source_version_id = '71000000-0000-4000-8000-000000000931';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.states() || ' ' || pg_temp.states('approved') || ' ' || pg_temp.exported(),
  '01:drafted:evidence_outdated,02:drafted:evidence_outdated,03:drafted:none,04:drafted:evidence_outdated none none',
  '24 once its source''s class is raised above it, the case is back in the queue, and out of the export');
select is(
  (select concat_ws('/', d.status, d.approved_by is null and d.approved_at is null, d.source_state, d.last_review_decision)
     from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', pg_temp.k('01')) as d),
  'drafted/t/evidence_outdated/approve', '25 the detail read says the same, with the earlier approval as its latest review');
select is((select count(*)::int from public.eval_results where case_id = pg_temp.k('01')), 0,
  '26 its earlier result is hidden, as for any case that is not current');
select is(pg_temp.review('01', 'approve'), '23514: the source of this case is no longer current',
  '27 the old path refuses it as not current');
select is(
  pg_temp.bind('01', '931', '000000931000', 'passage number 0') || ' '
  || pg_temp.bind('02', '001', '000000000001', 'compass calibration is current'),
  'ok ok', '28 approving with evidence is the way back, for the approved case and the draft');
select is(
  pg_temp.states('approved') || ' ' || pg_temp.exported() || ' '
  || (select d.data_class from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', pg_temp.k('01')) as d),
  '01:approved:current,02:approved:current 01,02 internal', '29 both are current and exported again, 01 under the new class');

-- 05 needs no citation and names a chunk that is not in its version. 06 holds one sound entry and one that is
-- not. 07 is an internal pilot draft with evidence from the confidential Site A version. 02's chunk is raised
-- alone: its version stays public.
reset role;
insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question,
                               data_class, payload, created_by, drafted_by, drafted_on)
select pg_temp.k(v.n), '11111111-1111-4111-8111-111111111111', 'T093-' || v.n, 'uav-expert', v.origin,
       v.case_type, 'Synthetic question ' || v.n || '.', v.data_class,
       jsonb_build_object('citationRequired', v.cited, 'expectedEvidence',
         (select jsonb_agg(jsonb_build_object('kind', 'chunk', 'sourceVersionId', v.version, 'chunkId', pg_temp.c(x.chunk),
                                              'span', '{"startChar": 0, "endChar": 5}'::jsonb))
            from unnest(v.chunks) as x(chunk))),
       '00000000-0000-4000-8000-0000000000a4', 'builder-agent', '2026-12-22'
  from (values
    ('05', 'agent_drafted', 'answerable', 'public', false, '71000000-0000-4000-8000-000000000001', array['000999']),
    ('06', 'agent_drafted', 'answerable', 'public', true, '71000000-0000-4000-8000-000000000001', array['000002', '000999']),
    ('07', 'pilot', 'must_refuse', 'internal', false, '71000000-0000-4000-8000-000000000002', array['000004'])
  ) as v(n, origin, case_type, data_class, cited, version, chunks);
update public.knowledge_chunks set data_class = 'internal' where id = pg_temp.c('000001');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.state('05'), 'drafted:current', '30 a chunk outside its version does not matter when no citation is required');
select is(pg_temp.state('06'), 'drafted:evidence_outdated', '31 one entry that does not hold marks the case');
select is(pg_temp.state('02'), 'drafted:evidence_outdated', '32 a class raised on the chunk alone marks it too');
select is(pg_temp.state('07') || ' ' || pg_temp.review('07', 'approve') || ' ' || pg_temp.review('07', 'reject'),
  'drafted:evidence_outdated 23514: the source of this case is no longer current ok',
  '33 a pilot draft holding evidence above its class cannot be approved, only rejected');
select ok(
  public.review_reclass_v1('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'internal') is not null,
  '34 the collection''s class is raised by the real path');
select is(pg_temp.state('05') || ' ' || pg_temp.state('01'), 'drafted:evidence_outdated approved:current',
  '35 that marks a public case, and leaves the one already approved under the new class');

-- ---------------------------------------------------------------- 36-37 revoked and superseded still come first
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000000931', 'synthetic revocation for 093');
select is(
  pg_temp.chunks('71000000-0000-4000-8000-000000000931') || ' ' || pg_temp.chunks('71000000-0000-4000-8000-000000000931', p_chunk => pg_temp.c('931000')),
  'none none', '36 a revoked document can no longer be read, not even at a chunk a case holds');
reset role;
update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000000001';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.states(),
  '01:drafted:revoked,02:drafted:superseded,03:drafted:none,04:drafted:evidence_outdated,'
  || '05:drafted:superseded,06:drafted:superseded,07:drafted:evidence_outdated',
  '37 a revoked or superseded source is still named as the reason');

-- ---------------------------------------------------------------- 38-42 the size of one page
-- Source 933. An empty locator counts 2 characters: 0-2 make exactly 12,000, 5 is over that alone, and
-- there is no index 4. Internal, because test 34 raised the collection's class. Chunk 6 is over it by its locator only.
reset role;
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000933', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-093-933', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at) values
  ('71000000-0000-4000-8000-000000000933', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000933', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'internal', repeat('9330', 16), 'knowledge/synthetic-093/933',
   'published', 'v1', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select pg_temp.c('93300' || v.i), '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000933',
       v.i, v.locator, repeat('é', v.chars), 'internal'
  from (values (0, 4998, '{}'::jsonb), (1, 4998, '{}'), (2, 1998, '{}'), (3, 10, '{}'), (5, 20000, '{}'),
               (6, 10, jsonb_build_object('table', repeat('H', 12000))), (7, 10, '{}')) as v(i, chars, locator);
-- Each row as index>next index.
create function pg_temp.steps(p_from integer, p_limit integer default null, p_chunk uuid default null) returns text
language sql as $$
  select coalesce(string_agg(x.o_chunk_index || '>' || coalesce(x.o_next_index::text, 'end'), ',' order by x.ordinality), 'none')
    from public.read_eval_source_chunks_v1('11111111-1111-4111-8111-111111111111',
           '71000000-0000-4000-8000-000000000933', null, p_from, p_chunk, p_limit) with ordinality as x;
$$;
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.steps(0), '0>1,1>2,2>3',
  '38 a page stops at 12,000 characters, exactly that many included, and says where the next one starts');
select is(pg_temp.steps(3) || ' ' || pg_temp.steps(null, p_chunk => pg_temp.c('933001')), '3>5 1>2,2>3,3>5',
  '39 the next index is a chunk that exists, and the size counts from the chunk the page opens at');
select is(pg_temp.steps(5) || ' ' || pg_temp.steps(6), '5>6 6>7',
  '40 a chunk over the size by its text or by its locator comes alone and whole');
select is(pg_temp.steps(0, 2) || ' ' || pg_temp.steps(7) || ' ' || pg_temp.steps(7, 1), '0>1,1>2 7>end 7>end',
  '41 a smaller limit still holds, and only the last chunk of the document has no next index');
select is(
  (select string_agg(char_length(r.o_body_text)::text, ',')
     from public.read_eval_source_chunks_v1('11111111-1111-4111-8111-111111111111',
            '71000000-0000-4000-8000-000000000933', null, 5, null, null) as r),
  '20000', '42 its text is not cut: a quote must be an exact piece of the whole chunk');
reset role;

select * from finish();
rollback;
