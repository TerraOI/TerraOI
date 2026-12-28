-- T-312 (#674, ADR-0018 section 4; owner, on #778, 2026-12-23): a case that takes no evidence can be approved again.
-- Migration: 20261228050000_refusal_reapproval.sql.
-- Seed: 71…001 is company1's public, tenant-wide version; 71…002 is Site A's client_confidential one. a1 is in Site A
-- with evals.review admin; a2 is a reviewer outside Site A; a3 is suspended; a4 has no evals.review and drafted these
-- cases; b1 is company2's reviewer. Added here: versions 211 and 212, newer ones of those two sources.
begin;
create extension if not exists pgtap with schema extensions;

select plan(35);

-- ---------------------------------------------------------------- helpers
create function pg_temp.as_user(p_sub text) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_sub, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;
create function pg_temp.k(p_n text) returns uuid language sql as $$
  select ('e3201000-0000-4000-8000-0000000000' || p_n)::uuid;
$$;
create function pg_temp.v(p_n text) returns uuid language sql as $$
  select ('71000000-0000-4000-8000-000000000' || p_n)::uuid;
$$;
create function pg_temp.try_sql(p_sql text) returns text language plpgsql as $$
declare
  v_detail text;
begin
  perform set_config('app.organisation_id', '', true);
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlstate || ': ' || sqlerrm || case when v_detail <> '' then ' [' || v_detail || ']' else '' end;
end;
$$;
create function pg_temp.again(p_n text, p_revision integer, p_versions uuid[],
                              p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language sql as $$
  select pg_temp.try_sql(format('select public.approve_eval_case_again_v1(%L, %L, %L, %L)',
                                p_org, pg_temp.k(p_n), p_revision, p_versions));
$$;
create function pg_temp.decide(p_n text, p_revision integer, p_decision text) returns text language sql as $$
  select pg_temp.try_sql(format('select public.review_eval_case_v2(%L, %L, %L, %L, %L)',
                                '11111111-1111-4111-8111-111111111111', pg_temp.k(p_n), p_revision, p_decision, '{}'));
$$;
create function pg_temp.state(p_n text) returns text language sql as $$
  select concat_ws(':', r.status, r.source_state, r.revision, r.data_class)
    from public.get_eval_case_review_v2('11111111-1111-4111-8111-111111111111', pg_temp.k(p_n)) as r;
$$;
create function pg_temp.exported() returns text language sql as $$
  select coalesce(string_agg(right(x.id::text, 2), ',' order by x.id), 'none')
    from public.export_approved_eval_cases_v1('11111111-1111-4111-8111-111111111111') as x
   where x.id::text like 'e3201000%';
$$;
create function pg_temp.current(p_n text, p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $$
begin
  perform set_config('app.organisation_id', '', true);
  return (select coalesce(string_agg(concat_ws(':', right(s.source_version_id::text, 3), s.file_name, s.version_number, s.data_class), ',' order by s.source_version_id), 'none')
            from public.list_eval_case_current_sources_v1(p_org, pg_temp.k(p_n)) as s);
exception when others then
  return sqlstate;
end;
$$;
-- Everything stored about the cases and their reviews, for "nothing changed". Runs as the owner.
create function pg_temp.stored() returns text language sql security definer as $$
  select md5(coalesce((select string_agg(c::text, ',' order by c.id) from public.eval_cases c where c.id::text like 'e3201000%'), '')
             || coalesce((select string_agg(r::text, ',' order by r.id) from public.eval_reviews r where r.case_id::text like 'e3201000%'), ''));
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
create function pg_temp.body(p_source text, p_more jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object(
    'schemaVersion', 1, 'question', 'Synthetic question.', 'caseType', 'must_refuse', 'dataClass', 'public',
    'expectedAnswerPoints', '["says that the document does not cover it"]'::jsonb, 'expectedClaimTypes', '["source_fact"]'::jsonb,
    'expectedAnswerStatus', 'refused', 'expectedRefusalKey', 'no_evidence', 'citationRequired', false,
    'forbiddenClaims', '[]'::jsonb, 'expectedEvidence', '[]'::jsonb, 'expectedSource', p_source) || p_more;
$$;
insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question,
                               data_class, payload, created_by, drafted_by, drafted_on)
select pg_temp.k(v.n), '11111111-1111-4111-8111-111111111111', 'T201-' || v.n, 'uav-expert', v.origin, v.case_type,
       'Synthetic question.', v.data_class, v.payload, '00000000-0000-4000-8000-0000000000a4', 'builder-agent', '2026-12-28'
  from (values
    -- 01 names its version twice, once in capitals.
    ('01', 'agent_drafted', 'must_refuse', 'public',
     pg_temp.body('sourceVersionId:' || pg_temp.v('001') || ' page:3, see ' || upper(pg_temp.v('001')::text))),
    ('02', 'agent_drafted', 'must_refuse', 'public', pg_temp.body('sourceVersionId:' || pg_temp.v('001'))),
    ('03', 'agent_drafted', 'out_of_scope', 'client_confidential', pg_temp.body('sourceVersionId:' || pg_temp.v('002'))),
    ('04', 'agent_drafted', 'must_refuse', 'client_confidential',
     pg_temp.body('sourceVersionId:' || pg_temp.v('001') || ' sourceVersionId:' || pg_temp.v('002'))),
    -- 05 takes evidence. 06 is a refusal that holds some, and 07 one that asks for a citation; no normal writer makes them.
    ('05', 'agent_drafted', 'answerable', 'public', pg_temp.body('sourceVersionId:' || pg_temp.v('001'),
       '{"expectedAnswerStatus": "answered", "caseType": "answerable"}'::jsonb - 'expectedRefusalKey')),
    ('06', 'agent_drafted', 'must_refuse', 'public', pg_temp.body('', jsonb_build_object('expectedEvidence',
       jsonb_build_array(jsonb_build_object('kind', 'chunk', 'sourceVersionId', pg_temp.v('001'),
                                            'chunkId', '81000000-0000-4000-8000-000000000001', 'span', '{"startChar": 0, "endChar": 5}'::jsonb))))),
    ('07', 'agent_drafted', 'must_refuse', 'public', pg_temp.body('sourceVersionId:' || pg_temp.v('001'), '{"citationRequired": true}')),
    ('08', 'pilot', 'answerable', 'public',
     jsonb_build_object('rating', 'not_helpful', 'correction', 'Synthetic.', 'expectedSource', 'sourceVersionId:' || pg_temp.v('001'))),
    ('09', 'agent_drafted', 'answerable', 'public', pg_temp.body('sourceVersionId:' || pg_temp.v('001'),
       '{"expectedAnswerStatus": "unavailable", "expectedRefusalKey": "unavailable"}')),
    ('10', 'agent_drafted', 'must_refuse', 'public', pg_temp.body('SYNTH-UAV-0001 page:3')),
    ('11', 'agent_drafted', 'must_refuse', 'public', pg_temp.body('sourceVersionId:' || pg_temp.v('001')))
  ) as v(n, origin, case_type, data_class, payload);
-- The next version of a source, published; the one before it becomes superseded.
create function pg_temp.replace_version(p_old text, p_new text, p_class text) returns void language plpgsql security definer as $$
begin
  update public.source_versions set state = 'superseded' where id = pg_temp.v(p_old);
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                      data_class, content_hash, object_ref, state, parser_generation, payload, published_at)
  select pg_temp.v(p_new), v.organisation_id, v.source_id, v.collection_id, v.version_number + 1, v.uploaded_by,
         p_class, repeat(p_new || '0', 16), 'knowledge/synthetic-201/' || p_new, 'published', 'v1',
         jsonb_build_object('filename', 'synthetic-' || p_new || '.pdf'), now()
    from public.source_versions v where v.id = pg_temp.v(p_old);
end;
$$;

-- ---------------------------------------------------------------- 1-2 who may call what
select is(
  (select string_agg(r || ':' || has_function_privilege(r, f, 'execute'), ' ' order by f, r)
     from unnest(array['anon', 'authenticated', 'service_role']) as r,
          unnest(array['public.approve_eval_case_again_v1(uuid, uuid, integer, uuid[])',
                       'public.list_eval_case_current_sources_v1(uuid, uuid)']) as f),
  'anon:false authenticated:true service_role:false anon:false authenticated:true service_role:false',
  '1 only members may call the two functions');
select ok(not has_function_privilege('authenticated', 'public.eval_case_current_versions(uuid)', 'execute'),
  '2 the helper is granted to nobody');

-- ---------------------------------------------------------------- 3-7 a raised class returns the case
select pg_temp.as_user('a1');
select is(array[pg_temp.decide('01', 1, 'approve'), pg_temp.decide('02', 1, 'approve'), pg_temp.decide('03', 1, 'approve'),
                pg_temp.decide('04', 1, 'approve'), pg_temp.decide('08', 1, 'approve'), pg_temp.decide('09', 1, 'approve')],
  array_fill('ok'::text, array[6]), '3 while their sources are current, the cases are approved the ordinary way');
select is(pg_temp.exported(), '01,02,03,04,09', '4 control: they are exported, the pilot case aside');
select is(pg_temp.again('01', 2, array[pg_temp.v('001')]), '22023: this case is not open for this decision',
  '5 an approval that counts is not approved again');
reset role;
update public.source_versions set data_class = 'internal' where id = pg_temp.v('001');
select pg_temp.as_user('a1');
select is(pg_temp.state('01') || ' ' || pg_temp.state('03') || ' ' || pg_temp.state('04') || ' ' || pg_temp.exported(),
  'drafted:evidence_outdated:2:public approved:current:2:client_confidential approved:current:2:client_confidential 03,04',
  '6 a raised class returns the cases below it for review and takes them out of the export; the others stay');
select is(pg_temp.decide('01', 2, 'approve'), '23514: the source of this case is no longer current',
  '7 the ordinary approval, which names no version, stays closed');

-- ---------------------------------------------------------------- 8-10 approved again under the new class
select is(pg_temp.current('01'), '001:1:internal', '8 the reviewer is given the version published now, once');
select pg_temp.as_user('a2');
create temp table t_again on commit drop as
  select pg_temp.again('01', 2, array[pg_temp.v('001')]) || ' ' || pg_temp.state('01') as outcome;
select pg_temp.as_user('a1');
select is((select outcome from t_again) || ' ' || pg_temp.exported(),
  'ok approved:current:3:internal 01,03,04', '9 another reviewer approves it again, and it is exported under the raised class');
reset role;
select is(
  (select concat_ws('|', c.payload ->> 'dataClass', c.approved_by, r.reviewer_id, r.decision, r.case_revision, r.edits)
     from public.eval_cases c
     join lateral (select * from public.eval_reviews x where x.case_id = c.id order by x.created_at desc limit 1) r on true
    where c.id = pg_temp.k('01')),
  'internal|00000000-0000-4000-8000-0000000000a2|00000000-0000-4000-8000-0000000000a2|approve|2|'
  || jsonb_build_object('sourceVersionIds', jsonb_build_array(pg_temp.v('001')),
                        'replacedSourceVersionIds', '[]'::jsonb, 'replacedDataClass', 'public')::text,
  '10 the approval, its reviewer and the old class are on record');

-- ---------------------------------------------------------------- 11-20 a newer version
select pg_temp.replace_version('001', '211', 'internal');
select pg_temp.as_user('a1');
select is(pg_temp.state('01') || ' ' || pg_temp.current('01'),
  'drafted:superseded:3:internal 211:synthetic-211.pdf:2:internal', '11 a newer version returns the case and is the one to read');
create temp table t_before on commit drop as select pg_temp.stored() as h;
select is(pg_temp.again('01', 3, array[pg_temp.v('001')]), '22023: the source of this case changed since it was read [stale_case]',
  '12 a reviewer who read the older version is told that it changed');
select is(array[pg_temp.again('01', 3, '{}'), pg_temp.again('01', 3, null),
                pg_temp.again('01', 3, array[pg_temp.v('211'), pg_temp.v('002')])],
  array_fill('22023: the source of this case changed since it was read [stale_case]'::text, array[3]),
  '13 naming none, or one more than the case has, is refused as well');
select is(pg_temp.again('01', 2, array[pg_temp.v('211')]), '22023: this case was decided or edited since it was read [stale_case]',
  '14 so is an older revision');
select is(array[pg_temp.again('05', 1, array[pg_temp.v('211')]), pg_temp.again('06', 1, array[pg_temp.v('211')]),
                pg_temp.again('07', 1, array[pg_temp.v('211')])],
  array_fill('22023: this case is not approved this way'::text, array[3]),
  '15 a case that takes evidence, holds some or asks for a citation does not get around the evidence check');
select is(pg_temp.again('10', 1, '{}'), '22023: this case is not open for this decision', '16 nor does one that names no version');
select ok((select h from t_before) = pg_temp.stored(), '17 none of these refusals recorded anything');
select is(pg_temp.again('01', 3, array[pg_temp.v('211'), pg_temp.v('211')]) || ' ' || pg_temp.state('01'),
  'ok approved:current:4:internal', '18 naming the current version approves the case again');
reset role;
select is((select c.payload ->> 'expectedSource' from public.eval_cases c where c.id = pg_temp.k('01')),
  'sourceVersionId:' || pg_temp.v('211') || ' page:3, see ' || pg_temp.v('211'),
  '19 every mention moves to the new version, and the rest of the text stays');
select is(
  (select r.edits -> 'replacedSourceVersionIds' from public.eval_reviews r where r.case_id = pg_temp.k('01') order by r.created_at desc limit 1),
  jsonb_build_array(pg_temp.v('001')), '20 the version it replaced is on record');

-- ---------------------------------------------------------------- 21-24 two sources, a pilot, an outage
select pg_temp.as_user('a1');
select is(pg_temp.current('04') || ' ' || pg_temp.again('04', 2, array[pg_temp.v('211')]),
  '002:1:client_confidential,211:synthetic-211.pdf:2:internal 22023: the source of this case changed since it was read [stale_case]',
  '21 a case with two sources needs both, the unchanged one too');
select is(pg_temp.again('04', 2, array[pg_temp.v('211'), pg_temp.v('002')]) || ' ' || pg_temp.state('04'),
  'ok approved:current:3:client_confidential', '22 with both it is approved, and its class does not go down');
select is(pg_temp.again('08', 2, array[pg_temp.v('211')]) || ' ' || pg_temp.state('08'),
  'ok approved:current:3:internal', '23 a pilot case has the same way back');
select is(pg_temp.again('09', 2, array[pg_temp.v('211')]), 'ok', '24 and so has a case that expects an outage');

-- ---------------------------------------------------------------- 25-30 who may not
select is(pg_temp.decide('11', 1, 'reject') || ' ' || pg_temp.again('11', 2, array[pg_temp.v('211')]),
  'ok 22023: this case is not open for this decision', '25 a rejection stays final');
reset role;
select pg_temp.replace_version('002', '212', 'client_confidential');
select pg_temp.as_user('a2');
select is(pg_temp.current('03') || ' ' || pg_temp.again('03', 2, array[pg_temp.v('212')]) || ' ' || pg_temp.again('99', 2, array[pg_temp.v('212')]),
  'none 42501: not permitted to review eval cases 42501: not permitted to review eval cases',
  '26 a reviewer outside Site A gets the answer of an unknown case');
select pg_temp.as_user('b1');
select is(pg_temp.current('03') || ' ' || pg_temp.again('03', 2, array[pg_temp.v('212')]) || ' '
          || pg_temp.again('03', 2, array[pg_temp.v('212')], '22222222-2222-4222-8222-222222222222')
          || ' ' || pg_temp.current('03', '22222222-2222-4222-8222-222222222222'),
  '28000 28000: not an active member of this organization 42501: not permitted to review eval cases none',
  '27 a reviewer of another tenant gets nothing, under either tenant');
select pg_temp.as_user('a3');
select is(pg_temp.current('02') || ' ' || pg_temp.again('02', 2, array[pg_temp.v('211')]),
  '28000 28000: not an active member of this organization', '28 nor does a suspended member');
select pg_temp.as_user('a4');
select is(pg_temp.current('02') || ' ' || pg_temp.again('02', 2, array[pg_temp.v('211')]),
  'none 42501: not permitted to review eval cases', '29 nor a member without evals.review');
reset role;
update public.eval_cases set created_by = '00000000-0000-4000-8000-0000000000a1' where id = pg_temp.k('02');
select pg_temp.as_user('a1');
select is(pg_temp.again('02', 2, array[pg_temp.v('211')]), '42501: author cannot review their own draft', '30 nor the author');

-- ---------------------------------------------------------------- 31-33 no current version, and a revoked source
reset role;
update public.source_versions set state = 'superseded' where id = pg_temp.v('212');
select pg_temp.as_user('a1');
select is(pg_temp.current('03') || ' ' || pg_temp.again('03', 2, '{}'), 'none 23514: the source of this case is no longer current',
  '31 a source with no published version has nothing to approve against');
reset role;
update public.source_versions set state = 'published' where id = pg_temp.v('212');
select pg_temp.as_user('a1');
select is(pg_temp.again('03', 2, array[pg_temp.v('212')]), 'ok', '32 control: with one, the Site A reviewer approves it');
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
  (select v.source_id from public.source_versions v where v.id = pg_temp.v('212')), 'synthetic revocation for 201');
select is(pg_temp.state('03') || ' ' || pg_temp.again('03', 3, array[pg_temp.v('212')]),
  'drafted:revoked:3:client_confidential 23514: the source of this case is no longer current',
  '33 a case whose source was revoked has no way back');

-- A note is readable only while its approval holds, and this one has none. Version 214 replaced 213.
reset role;
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000213', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
   'note', 'knowledge_submission/e3201000-0000-4000-8000-000000000213', '00000000-0000-4000-8000-0000000000a4');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at)
select pg_temp.v(x.n), '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000213',
       '51000000-0000-4000-8000-000000000001', x.number, '00000000-0000-4000-8000-0000000000a4', 'internal',
       repeat(x.n || '0', 16), 'knowledge/synthetic-201/' || x.n, x.state, 'v1', now()
  from (values ('213', 1, 'superseded'), ('214', 2, 'published')) as x(n, number, state);
insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question,
                               data_class, payload, created_by, drafted_by, drafted_on)
values (pg_temp.k('12'), '11111111-1111-4111-8111-111111111111', 'T201-12', 'uav-expert', 'agent_drafted', 'must_refuse',
        'Synthetic question.', 'internal', pg_temp.body('sourceVersionId:' || pg_temp.v('213')),
        '00000000-0000-4000-8000-0000000000a4', 'builder-agent', '2026-12-28');
select pg_temp.as_user('a1');
select is(pg_temp.state('12') || ' ' || pg_temp.current('12') || ' ' || pg_temp.again('12', 1, array[pg_temp.v('214')]),
  'drafted:superseded:1:internal none 23514: the source of this case is no longer current',
  '34 a note whose approval does not hold is neither offered nor accepted');

-- One version revoked while its source stays active and has a newer one. Case 09 names 211.
reset role;
select pg_temp.replace_version('211', '215', 'internal');
update public.source_versions set state = 'revoked' where id = pg_temp.v('211');
select pg_temp.as_user('a1');
select is(pg_temp.state('09') || ' ' || pg_temp.again('09', 3, array[pg_temp.v('215')]),
  'drafted:revoked:3:internal 23514: the source of this case is no longer current',
  '35 a case from a revoked version is never moved to a newer one');

select * from finish();
rollback;
