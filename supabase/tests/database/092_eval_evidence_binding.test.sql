-- T-312 (#674, ADR-0018 slice 1): evidence is attached to an eval case at the moment of approval.
-- Migration: 20261223220000_eval_evidence_binding.sql.
-- Seed: 71…001 is company1's public, tenant-wide version (chunk 81…001); 71…002 is Site A's
-- client_confidential one (chunk 81…004). a1 is in Site A with evals.review admin; a2 is a reviewer
-- outside Site A; a3 is suspended; a4 is in Site A without evals.review and drafted these cases; b1 is
-- company2's reviewer. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(71);

-- ---------------------------------------------------------------- helpers
create function pg_temp.as_user(p_sub uuid) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', p_sub::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;

-- This file's cases by their last two digits, and company1 ids by their last three.
create function pg_temp.k(p_n text) returns uuid language sql as $$
  select ('e3180000-0000-4000-8000-0000000000' || p_n)::uuid;
$$;
create function pg_temp.ev(p_version text, p_chunk text, p_quote text) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object(
    'sourceVersionId', '71000000-0000-4000-8000-000000000' || p_version,
    'chunkId', '81000000-0000-4000-8000-000000000' || p_chunk,
    'quotedText', p_quote));
$$;
-- The stored locator that evidence should become.
create function pg_temp.loc(p_version text, p_chunk text, p_start integer, p_end integer) returns jsonb
language sql as $$
  select jsonb_build_array(jsonb_build_object(
    'kind', 'chunk',
    'sourceVersionId', '71000000-0000-4000-8000-000000000' || p_version,
    'chunkId', '81000000-0000-4000-8000-000000000' || p_chunk,
    'span', jsonb_build_object('startChar', p_start, 'endChar', p_end)));
$$;

-- The revision a reviewer would have read just before deciding.
create function pg_temp.rev(p_case uuid) returns integer language sql security definer as $$
  select c.revision from public.eval_cases c where c.id = p_case;
$$;
-- 'ok', or the SQLSTATE and the message: both must match for two refusals to be indistinguishable.
create function pg_temp.bind(p_case uuid, p_evidence jsonb,
                             p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $$
begin
  perform public.approve_eval_case_with_evidence_v2(p_org, p_case, pg_temp.rev(p_case), p_evidence);
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end;
$$;
create function pg_temp.review(p_case uuid, p_decision text) returns text language plpgsql as $$
begin
  perform public.review_eval_case_v2('11111111-1111-4111-8111-111111111111', p_case, pg_temp.rev(p_case), p_decision, '{}'::jsonb);
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end;
$$;
create function pg_temp.edit(p_case uuid) returns text language plpgsql as $$
begin
  perform public.review_eval_case_v2('11111111-1111-4111-8111-111111111111', p_case,
    (select r.revision from public.get_eval_case_review_v2('11111111-1111-4111-8111-111111111111', p_case) r), 'edit',
    '{"question": "Synthetic edited question?", "expectedAnswerPoints": ["point"], "forbiddenClaims": [],
      "expectedClaimTypes": ["source_fact"], "expectedAnswerStatus": "answered", "citationRequired": true}');
  return 'ok';
exception when others then
  return sqlstate || ': ' || sqlerrm;
end;
$$;
create function pg_temp.details(p_case uuid) returns integer language sql as $$
  select count(*)::int
    from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', p_case);
$$;
-- Approve a row directly, as a future writer might: 'ok', or the SQLSTATE and the constraint that refused.
create function pg_temp.force_approve(p_case uuid, p_payload jsonb) returns text language plpgsql as $$
declare
  v_constraint text;
begin
  update public.eval_cases
     set status = 'approved', approved_by = '00000000-0000-4000-8000-0000000000a1', approved_at = now(),
         payload = p_payload
   where id = p_case;
  return 'ok';
exception when others then
  get stacked diagnostics v_constraint = constraint_name;
  return sqlstate || ': ' || v_constraint;
end;
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
-- 921: a public manual whose text holds characters above U+FFFF. 922: an internal note of a second
-- project, which a1 joins. chr(128752) and chr(128737) are one character and two UTF-16 units each.
insert into public.project_memberships (organisation_id, project_id, user_id)
values ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-0000000000a1');
insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class)
values ('51000000-0000-4000-8000-000000000922', '11111111-1111-4111-8111-111111111111', 'synth-092',
        'uav-compliance', '41000000-0000-4000-8000-000000000002', 'Second project (synthetic, 092)', 'internal');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000921', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-092-921', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000922', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000922', 'upload', 'synthetic-092-922', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at) values
  ('71000000-0000-4000-8000-000000000921', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000921', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9210', 16), 'knowledge/synthetic-092/921', 'published', 'v1', now()),
  ('71000000-0000-4000-8000-000000000922', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000922', '51000000-0000-4000-8000-000000000922', 1,
   '00000000-0000-4000-8000-0000000000a1', 'internal', repeat('9220', 16), 'knowledge/synthetic-092/922', 'published', 'v1', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000921', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000921', 0, '{"page": 1}',
   'Log ' || chr(128752) || ' first. The rotor ' || chr(128737) || ' guard must be fitted. The rotor '
   || chr(128737) || ' guard must be fitted.', 'public'),
  ('81000000-0000-4000-8000-000000000922', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000922', 0, '{"page": 1}',
   'Synthetic note of the second project: check the antenna cable.', 'internal');
-- 924: a tenant-wide source bound to both of a1's projects, whose chunk is above its version's class, with a
-- space-like character and a combining accent. 925: a version of it still in review.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000924', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-092-924', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000924', '41000000-0000-4000-8000-000000000002'),
  ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000924', '41000000-0000-4000-8000-000000000001');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at) values
  ('71000000-0000-4000-8000-000000000924', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000924', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9240', 16), 'knowledge/synthetic-092/924', 'published', 'v1', now()),
  ('71000000-0000-4000-8000-000000000925', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000924', '51000000-0000-4000-8000-000000000001', 2,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9250', 16), 'knowledge/synthetic-092/925', 'awaiting_review', 'v1', null);
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000924', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000924', 0, '{"page": 1}',
   'Synthetic cafe' || chr(769) || ' note' || chr(160) || chr(8203) || ' end.', 'internal'),
  ('81000000-0000-4000-8000-000000000925', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000925', 0, '{"page": 1}', 'Synthetic note in review.', 'public');

insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question,
                               data_class, payload, created_by, drafted_by, drafted_on)
select pg_temp.k(v.n), '11111111-1111-4111-8111-111111111111', 'T092-' || v.n, 'uav-expert', v.origin, v.case_type,
       'Synthetic question ' || v.n || '.', v.data_class, v.payload::jsonb,
       ('00000000-0000-4000-8000-0000000000' || v.author)::uuid, 'builder-agent', '2026-12-22'
  from (values
    -- 01 and 15 name the public version, 02 Site A's, 10 both, 13 the 921 manual.
    ('01', 'agent_drafted', 'answerable', 'public', 'a4',
     '{"citationRequired": true, "dataClass": "public", "projectScope": "synth-site", "expectedEvidence": [],
       "expectedAnswerStatus": "answered",
       "expectedSource": "SYNTH-UAV-0001 page:3 sourceVersionId:71000000-0000-4000-8000-000000000001"}'),
    ('02', 'agent_drafted', 'answerable', 'client_confidential', 'a4',
     '{"citationRequired": true, "expectedSource": "SYNTH-UAV-0002 sourceVersionId:71000000-0000-4000-8000-000000000002"}'),
    -- 03, 07, 08, 09, 11, 14 and 16 name no source.
    ('03', 'agent_drafted', 'answerable', 'internal', 'a4', '{"citationRequired": true, "dataClass": "internal"}'),
    ('04', 'expert_written', 'must_refuse', 'internal', 'a4',
     '{"citationRequired": false, "expectedAnswerStatus": "refused"}'),
    ('05', 'pilot', 'must_refuse', 'internal', 'a4', '{"rating": "incorrect", "citationRequired": true}'),
    -- 06 is confidential and names only a public manual.
    ('06', 'expert_written', 'answerable', 'client_confidential', 'a4',
     '{"citationRequired": true, "expectedSource": "SYNTH-UAV-0001 sourceVersionId:71000000-0000-4000-8000-000000000001"}'),
    ('07', 'agent_drafted', 'answerable', 'internal', 'a4', '{"citationRequired": true}'),
    ('08', 'agent_drafted', 'answerable', 'internal', 'a4', '{"citationRequired": true}'),
    ('09', 'expert_written', 'answerable', 'internal', 'a1', '{"citationRequired": true}'),
    ('10', 'agent_drafted', 'answerable', 'client_confidential', 'a4',
     '{"citationRequired": true, "expectedSource": "sourceVersionId:71000000-0000-4000-8000-000000000001; sourceVersionId:71000000-0000-4000-8000-000000000002"}'),
    ('11', 'agent_drafted', 'answerable', 'internal', 'a4', '{"citationRequired": true}'),
    -- 12 holds evidence nobody checked, and does not say whether a citation is required.
    ('12', 'agent_drafted', 'answerable', 'public', 'a4',
     '{"expectedEvidence": [{"kind": "chunk", "sourceVersionId": "71000000-0000-4000-8000-000000000001",
        "chunkId": "81000000-0000-4000-8000-000000000001", "span": {"startChar": 0, "endChar": 5}}]}'),
    ('13', 'agent_drafted', 'answerable', 'public', 'a4',
     '{"citationRequired": true, "expectedSource": "sourceVersionId:71000000-0000-4000-8000-000000000921"}'),
    ('14', 'agent_drafted', 'answerable', 'public', 'a4', '{"citationRequired": true}'),
    ('15', 'agent_drafted', 'answerable', 'public', 'a4',
     '{"citationRequired": true, "expectedSource": "sourceVersionId:71000000-0000-4000-8000-000000000001"}'),
    ('16', 'agent_drafted', 'answerable', 'public', 'a4', '{"citationRequired": true}'),
    -- 17 holds unchecked evidence with text where ids and numbers belong, and a class above its column.
    ('17', 'expert_written', 'answerable', 'public', 'a4',
     '{"citationRequired": true, "dataClass": "internal", "projectScope": "Synthetic drafter text",
       "expectedEvidence": [{"kind": "chunk", "sourceVersionId": "71000000-0000-4000-8000-000000000001",
         "chunkId": "Synthetic drafter text", "quotedText": "Synthetic drafter text",
         "span": {"startChar": "Synthetic drafter text", "endChar": 5}}]}'),
    ('18', 'agent_drafted', 'answerable', 'public', 'a4', '{"citationRequired": true}'),
    ('19', 'agent_drafted', 'answerable', 'public', 'a4', '{"citationRequired": true}'),
    ('20', 'agent_drafted', 'answerable', 'public', 'a4', '{"citationRequired": true}'),
    ('21', 'agent_drafted', 'answerable', 'public', 'a4', '{"citationRequired": true}')
  ) as v(n, origin, case_type, data_class, author, payload);
insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision)
values ('11111111-1111-4111-8111-111111111111', pg_temp.k('08'), '00000000-0000-4000-8000-0000000000a2', 'reject');

-- ---------------------------------------------------------------- 1-4 privileges and shape
select ok(
  has_function_privilege('authenticated', 'public.approve_eval_case_with_evidence_v2(uuid, uuid, integer, jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.approve_eval_case_with_evidence_v2(uuid, uuid, integer, jsonb)', 'execute')
  and not has_function_privilege('service_role', 'public.approve_eval_case_with_evidence_v2(uuid, uuid, integer, jsonb)', 'execute'),
  '1 the approval is granted to authenticated only (FAQ-0010)');
select is(
  (select count(*)::int
     from unnest(array['public.utf16_length(text)', 'public.eval_case_sources_current(uuid)',
                       'public.eval_case_open_for_evidence(uuid)']) as f(sig)
    cross join unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)
    where has_function_privilege(r.role_name::name, f.sig, 'execute')), 0,
  '2 the three helpers are not callable by any request role');
select ok(
  (select p.prosrc ~ '\sbegin\s+perform public\.set_tenant_scope\(p_organisation_id\);'
     from pg_proc p where p.oid = 'public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb)'::regprocedure),
  '3 the approval sets the tenant scope as its first statement (FAQ-0011)');
select is(
  concat_ws(',', public.utf16_length(''), public.utf16_length('abc'), public.utf16_length(chr(233)),
            public.utf16_length(chr(65533)), public.utf16_length(chr(65536)), public.utf16_length(chr(1114111)),
            public.utf16_length('a' || chr(128737) || 'b')),
  '0,3,1,1,2,2,4',
  '4 a length counts UTF-16 code units: two for every character above U+FFFF, one for the rest (ADR-0008)');

-- ---------------------------------------------------------------- 5-10 a public case is bound and approved
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.bind(pg_temp.k('01'), pg_temp.ev('001', '001', 'compass calibration is current')), 'ok',
  '5 a reviewer approves a case with a quote from a published source they may read');
reset role;
select is((select c.payload -> 'expectedEvidence' from public.eval_cases c where c.id = pg_temp.k('01')),
  pg_temp.loc('001', '001', 78, 108),
  '6 the case stores the locator the database derived, and no quote');
select is(
  (select concat_ws('/', c.status, c.approved_by = '00000000-0000-4000-8000-0000000000a2', c.approved_at = now(),
                    c.data_class, c.payload ->> 'dataClass', c.payload -> 'projectScope')
     from public.eval_cases c where c.id = pg_temp.k('01')),
  'approved/t/t/public/public/null',
  '7 approver and time come from the session and the clock; a tenant-wide source leaves class and scope open');
select is(
  (select r.edits from public.eval_reviews r
    where r.case_id = pg_temp.k('01') and r.decision = 'approve'
      and r.reviewer_id = '00000000-0000-4000-8000-0000000000a2'),
  jsonb_build_object('evidence', pg_temp.loc('001', '001', 78, 108), 'replacedEvidence', '[]'::jsonb,
                     'replacedSourceVersionIds', '[]'::jsonb, 'replacedDataClass', 'public', 'replacedProjectScope', null),
  '8 one review row records the locator, again without the quote, nor the draft''s own scope label');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.bind(pg_temp.k('01'), pg_temp.ev('001', '002', 'a record of the check')),
  '22023: this case is not open for approval',
  '9 a second approval of a current case is refused: the first one stands');
select is(pg_temp.review(pg_temp.k('01'), 'approve'), '22023: this case is not open for this decision',
  '10 and the old path cannot approve it again');

-- ---------------------------------------------------------------- 11-16 class, project and named sources
select is(pg_temp.bind(pg_temp.k('03'), pg_temp.ev('002', '004', 'surveyed twice')), 'ok',
  '11 a Site A reviewer binds an internal case to a confidential Site A passage');
select is(
  pg_temp.bind(pg_temp.k('02'), pg_temp.ev('001', '001', 'compass calibration is current')) || ' | '
  || pg_temp.bind(pg_temp.k('10'), pg_temp.ev('001', '001', 'compass calibration is current')),
  '22023: the evidence must cover every source the case names | 22023: the evidence must cover every source the case names',
  '12 a case written from Site A cannot be bound to the public manual alone, named there or not');
select is(
  pg_temp.bind(pg_temp.k('10'), pg_temp.ev('001', '001', 'compass calibration is current')
                                || pg_temp.ev('002', '004', 'surveyed twice')), 'ok',
  '13 evidence from both sources it names is accepted');
reset role;
select is(
  (select string_agg(concat_ws('/', c.data_class, c.payload ->> 'dataClass', c.payload ->> 'projectScope'), ' | ' order by c.id)
     from public.eval_cases c where c.id in (pg_temp.k('03'), pg_temp.k('10'))),
  'client_confidential/client_confidential/41000000-0000-4000-8000-000000000001 | '
  || 'client_confidential/client_confidential/41000000-0000-4000-8000-000000000001',
  '14 the class rises to the source''s, in the column and the payload, and the scope is its project');
select is((select c.payload -> 'expectedEvidence' from public.eval_cases c where c.id = pg_temp.k('10')),
  pg_temp.loc('001', '001', 78, 108) || pg_temp.loc('002', '004', 54, 68),
  '15 both locators are stored, in the order given');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.details(pg_temp.k('03'))::text || '/' || pg_temp.details(pg_temp.k('07'))::text, '0/1',
  '16 a reviewer outside Site A no longer sees the bound case (07, still unbound, is the control)');

-- ---------------------------------------------------------------- 17-18 spans past an emoji
select is(pg_temp.bind(pg_temp.k('14'), pg_temp.ev('921', '921', 'rotor ' || chr(128737) || ' guard')), 'ok',
  '17 a quote with a character above U+FFFF is found');
reset role;
select is((select c.payload -> 'expectedEvidence' from public.eval_cases c where c.id = pg_temp.k('14')),
  pg_temp.loc('921', '921', 18, 32),
  '18 its span counts two units for the emoji before it and two for the one inside, at the first occurrence');

-- ---------------------------------------------------------------- 19-24 what may be cited, and what a quote is
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.bind(pg_temp.k('07'), pg_temp.ev('002', '004', 'surveyed twice')),
  '42501: not permitted to cite this source',
  '19 a reviewer outside Site A cannot bind a Site A passage');
select is(
  (select string_agg(distinct pg_temp.bind(pg_temp.k('07'), t.evidence), ' | ')
     from (values
       (pg_temp.ev('002', '004', 'not in the passage')),
       (jsonb_build_array(jsonb_build_object('sourceVersionId', '72000000-0000-4000-8000-000000000001',
          'chunkId', '82000000-0000-4000-8000-000000000001', 'quotedText', 'Synthetic radar log'))),
       (pg_temp.ev('001', '999', 'compass calibration is current')),
       (pg_temp.ev('999', '001', 'compass calibration is current')),
       (pg_temp.ev('921', '001', 'compass calibration is current')),
       (pg_temp.ev('001', '001', 'compass calibration is current') || pg_temp.ev('002', '004', 'surveyed twice'))
     ) as t(evidence)),
  '42501: not permitted to cite this source',
  '20 a wrong quote there, another tenant''s chunk, an unknown chunk or version, a chunk of another version, and '
  || 'one bad entry after a good one all get that same answer');
select is(
  (select string_agg(distinct pg_temp.bind(pg_temp.k('07'), t.evidence), ' | ')
     from (values
       (pg_temp.ev('001', '001', 'Compass calibration is current')),
       (pg_temp.ev('001', '001', 'compass  calibration is current')),
       (pg_temp.ev('001', '001', 'a record of the check'))
     ) as t(evidence)),
  '22023: the quoted text is not in the passage',
  '21 a quote that differs in case or spacing, or comes from another chunk, is not found');
select is(
  (select string_agg(distinct pg_temp.bind(pg_temp.k('07'), pg_temp.ev('001', '001', t.quote)), ' | ')
     from (values (''), (E' \n\t'), (repeat('a', 4001)), (repeat(chr(128737), 2001))) as t(quote)),
  '22023: a quote must be 1 to 4000 characters and not blank',
  '22 an empty, blank or over-long quote is refused, counted in UTF-16 units');
select is(
  (select string_agg(distinct pg_temp.bind(pg_temp.k('07'), t.evidence), ' | ')
     from (values
       (null::jsonb), ('{}'::jsonb), ('[]'::jsonb), ('[1]'::jsonb), ('[{}]'::jsonb),
       ((select jsonb_agg(pg_temp.ev('001', '001', 'compass') -> 0) from generate_series(1, 11))),
       (jsonb_build_array((pg_temp.ev('001', '001', 'compass') -> 0) || '{"span": {"startChar": 0, "endChar": 7}}'::jsonb)),
       (jsonb_build_array((pg_temp.ev('001', '001', 'compass') -> 0) - 'chunkId')),
       (jsonb_build_array((pg_temp.ev('001', '001', 'compass') -> 0) || '{"chunkId": "c1"}'::jsonb)),
       (jsonb_build_array((pg_temp.ev('001', '001', 'compass') -> 0) || '{"quotedText": 7}'::jsonb))
     ) as t(evidence)),
  '22023: evidence must be 1 to 10 entries of sourceVersionId, chunkId and quotedText',
  '23 any other shape is refused, a caller-supplied span included');
reset role;
select is(
  (select concat_ws('/', c.status, c.payload::text, (select count(*) from public.eval_reviews r where r.case_id = c.id))
     from public.eval_cases c where c.id = pg_temp.k('07')),
  'drafted/{"citationRequired": true}/0',
  '24 none of those refusals left a trace on the case');

-- ---------------------------------------------------------------- 25-32 which cases, and by whom
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(
  pg_temp.bind(pg_temp.k('02'), pg_temp.ev('001', '001', 'compass calibration is current')) || ' | '
  || pg_temp.bind(pg_temp.k('99'), pg_temp.ev('001', '001', 'compass calibration is current')),
  '42501: not permitted to review eval cases | 42501: not permitted to review eval cases',
  '25 a case whose source they cannot read gets exactly the unknown-id answer');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.bind(pg_temp.k('09'), pg_temp.ev('001', '001', 'compass calibration is current')),
  '42501: author cannot review their own draft', '26 nobody approves their own draft');
select is(
  pg_temp.bind(pg_temp.k('05'), pg_temp.ev('001', '001', 'compass calibration is current')) || ' | '
  || pg_temp.bind(pg_temp.k('04'), pg_temp.ev('001', '001', 'compass calibration is current')),
  '22023: this case does not take evidence | 22023: this case does not take evidence',
  '27 a pilot case and a case that expects a refusal take no evidence');
select is(pg_temp.bind(pg_temp.k('08'), pg_temp.ev('001', '001', 'compass calibration is current')),
  '22023: this case is not open for approval', '28 a rejected case is not open (#674)');
select is(pg_temp.bind(pg_temp.k('06'), pg_temp.ev('001', '001', 'compass calibration is current')),
  '22023: the evidence must include a source of the case''s own data class',
  '29 a confidential case cannot rest on a public source alone');
select is(
  pg_temp.bind(pg_temp.k('11'), pg_temp.ev('002', '004', 'surveyed twice')
                                || pg_temp.ev('922', '922', 'check the antenna cable')),
  '22023: the evidence must come from one project', '30 nor a case on two projects at once');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a4');
select is(pg_temp.bind(pg_temp.k('07'), pg_temp.ev('001', '001', 'compass calibration is current')),
  '42501: not permitted to review eval cases', '31 a member without evals.review cannot approve');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a3');
create temp table t_scope on commit drop as
  select left(pg_temp.bind(pg_temp.k('07'), pg_temp.ev('001', '001', 'compass')), 5) as suspended;
select pg_temp.as_user('00000000-0000-4000-8000-0000000000b1');
select is(
  (select t.suspended from t_scope t) || '/' || left(pg_temp.bind(pg_temp.k('07'), pg_temp.ev('001', '001', 'compass')), 5)
  || '/' || pg_temp.bind(pg_temp.k('07'), pg_temp.ev('001', '001', 'compass'), '22222222-2222-4222-8222-222222222222'),
  '28000/28000/42501: not permitted to review eval cases',
  '32 a suspended member and another tenant are refused at scope; under its own scope the case does not exist');

-- ---------------------------------------------------------------- 33-37 the old path, and the constraint
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.review(pg_temp.k('07'), 'approve') || ' | ' || pg_temp.review(pg_temp.k('12'), 'approve'),
  '22023: approve this case with evidence | 22023: approve this case with evidence',
  '33 the old path refuses a case that requires a citation, and one whose draft holds unchecked evidence');
select is(pg_temp.review(pg_temp.k('05'), 'approve') || '/' || pg_temp.review(pg_temp.k('04'), 'approve'), 'ok/ok',
  '34 a pilot case and one that requires no citation still approve through it');
select is(pg_temp.review(pg_temp.k('12'), 'reject'), 'ok', '35 and it still rejects');
reset role;
select is(
  pg_temp.force_approve(pg_temp.k('07'), '{"citationRequired": true}') || ' | '
  || pg_temp.force_approve(pg_temp.k('07'), '{"citationRequired": true, "expectedEvidence": []}') || ' | '
  || pg_temp.force_approve(pg_temp.k('07'), '{"citationRequired": "yes", "expectedEvidence": null}'),
  '23514: eval_cases_citation_has_evidence | 23514: eval_cases_citation_has_evidence | 23514: eval_cases_citation_has_evidence',
  '36 on any path, a case that requires a citation cannot be approved without evidence');
select is(
  pg_temp.force_approve(pg_temp.k('08'), jsonb_build_object('citationRequired', true,
                          'expectedEvidence', pg_temp.loc('001', '001', 78, 108))) || '/'
  || pg_temp.force_approve(pg_temp.k('08'), '{"citationRequired": false}') || '/'
  || pg_temp.force_approve(pg_temp.k('08'), '{}'),
  'ok/ok/ok', '37 with evidence it can, and so can one that requires no citation or does not say');

-- ---------------------------------------------------------------- 38-46 a new version of a bound source
select is(
  concat_ws('/', public.eval_case_sources_current(pg_temp.k('01')), public.eval_case_sources_current(pg_temp.k('03')),
            public.eval_case_sources_current(pg_temp.k('14')), public.eval_case_sources_current(pg_temp.k('99'))),
  't/t/t/f', '38 bound cases are current, and an unknown id is not');
update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000000001';
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at)
values ('71000000-0000-4000-8000-000000000923', '11111111-1111-4111-8111-111111111111',
        '61000000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000001', 2,
        '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9230', 16), 'knowledge/synthetic-092/923',
        'published', 'v1', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
values ('81000000-0000-4000-8000-000000000923', '11111111-1111-4111-8111-111111111111',
        '71000000-0000-4000-8000-000000000923', 0, '{"page": 3}',
        'Synthetic sample manual v2: confirm the compass calibration is current.', 'public');
select is(
  concat_ws('/', public.eval_case_sources_current(pg_temp.k('01')), public.eval_case_open_for_evidence(pg_temp.k('01')),
            public.eval_case_sources_current(pg_temp.k('03')), public.eval_case_open_for_evidence(pg_temp.k('03'))),
  'f/t/t/f', '39 only the case bound to the replaced version is stale, and only it is open again');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.bind(pg_temp.k('01'), pg_temp.ev('001', '001', 'compass calibration is current')),
  '42501: not permitted to cite this source', '40 it cannot be bound to the replaced version again');
select is(pg_temp.bind(pg_temp.k('01'), pg_temp.ev('921', '921', 'guard must be fitted')),
  '22023: the evidence must cover every source the case names', '41 nor moved to another document');
select is(pg_temp.bind(pg_temp.k('01'), pg_temp.ev('923', '923', 'compass calibration is current')), 'ok',
  '42 it is approved again on the current version of the same document');
reset role;
select is(
  (select concat_ws(' ', c.approved_by = '00000000-0000-4000-8000-0000000000a1',
                    c.payload -> 'expectedEvidence' = pg_temp.loc('923', '923', 40, 70),
                    public.eval_case_sources_current(c.id), c.payload ->> 'expectedSource')
     from public.eval_cases c where c.id = pg_temp.k('01')),
  't t t SYNTH-UAV-0001 page:3 sourceVersionId:71000000-0000-4000-8000-000000000923',
  '43 with a new approver, a new locator, and the marker moved to the version it now cites');
select is(
  (select r.edits from public.eval_reviews r
    where r.case_id = pg_temp.k('01') and r.reviewer_id = '00000000-0000-4000-8000-0000000000a1'),
  jsonb_build_object('evidence', pg_temp.loc('923', '923', 40, 70),
                     'replacedEvidence', pg_temp.loc('001', '001', 78, 108),
                     'replacedSourceVersionIds', '["71000000-0000-4000-8000-000000000001"]'::jsonb,
                     'replacedDataClass', 'public', 'replacedProjectScope', null),
  '44 its review records the locator and the version it replaced');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(
  pg_temp.review(pg_temp.k('15'), 'approve') || ' | '
  || pg_temp.bind(pg_temp.k('15'), pg_temp.ev('923', '923', 'compass calibration is current')),
  '23514: the source of this case is no longer current | ok',
  '45 a draft that names the replaced version is bound to the current one; the old path keeps its own refusal');
reset role;
select is(
  (select r.edits - 'evidence' from public.eval_reviews r where r.case_id = pg_temp.k('15')),
  jsonb_build_object('replacedEvidence', '[]'::jsonb,
                     'replacedSourceVersionIds', '["71000000-0000-4000-8000-000000000001"]'::jsonb,
                     'replacedDataClass', 'public', 'replacedProjectScope', null),
  '58 and its review says which version the draft named, though it held no evidence');
-- 10 is approved and stale. An edit from before its approval does not close it. One made after it returns the case
-- to its reviewers, who approve it as a separate decision (#674).
insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, created_at)
values ('11111111-1111-4111-8111-111111111111', pg_temp.k('10'), '00000000-0000-4000-8000-0000000000a1', 'edit',
        now() - interval '1 hour');
select ok(public.eval_case_open_for_evidence(pg_temp.k('10')), '59 a stale case with an edit before its approval is open');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(
  pg_temp.edit(pg_temp.k('10')) || ' | ' || (select r.status || ' ' || r.revision from public.get_eval_case_review_v2(
     '11111111-1111-4111-8111-111111111111', pg_temp.k('10')) r) || ' | '
  || pg_temp.bind(pg_temp.k('10'), pg_temp.ev('923', '923', 'compass calibration is current')
                                   || pg_temp.ev('002', '004', 'surveyed twice')),
  'ok | drafted 4 | ok', '46 a stale case is edited, and then approved on its current sources');
reset role;
select ok(
  (select max(r.created_at) filter (where r.decision = 'edit') > min(r.created_at) filter (where r.decision = 'approve')
          and max(r.created_at) filter (where r.decision = 'edit') < max(r.created_at) filter (where r.decision = 'approve')
          and min(r.created_at) filter (where r.decision = 'approve') > now()
     from public.eval_reviews r where r.case_id = pg_temp.k('10')),
  '60 all three decisions are timed when they were made, not when their transaction began, so one that waited for the '
  || 'case lock still sorts after the one it waited for');

-- ---------------------------------------------------------------- 47-49 a class raised after approval
reset role;
update public.source_versions set data_class = 'internal' where id = '71000000-0000-4000-8000-000000000921';
update public.knowledge_chunks set data_class = 'internal' where id = '81000000-0000-4000-8000-000000000921';
select ok(not public.eval_case_sources_current(pg_temp.k('14')),
  '47 a case below its source''s new class is no longer current');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a2');
select is(pg_temp.bind(pg_temp.k('14'), pg_temp.ev('921', '921', 'guard must be fitted')), 'ok',
  '48 it can be approved again');
reset role;
select is(
  (select concat_ws('/', c.data_class, c.payload ->> 'dataClass', public.eval_case_sources_current(c.id))
     from public.eval_cases c where c.id = pg_temp.k('14')),
  'internal/internal/t', '49 and takes the new class');

-- ---------------------------------------------------------------- 50-51 a source limited by a binding
insert into public.source_acl_bindings (organisation_id, source_id, project_id)
values ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000001',
        '41000000-0000-4000-8000-000000000001');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(
  pg_temp.bind(pg_temp.k('16'), pg_temp.ev('923', '923', 'compass calibration is current')
                                || pg_temp.ev('922', '922', 'check the antenna cable')) || ' | '
  || pg_temp.bind(pg_temp.k('16'), pg_temp.ev('923', '923', 'compass calibration is current')),
  '22023: the evidence must come from one project | ok',
  '50 a tenant-wide source bound to Site A counts as Site A');
reset role;
select is((select c.payload ->> 'projectScope' from public.eval_cases c where c.id = pg_temp.k('16')),
  '41000000-0000-4000-8000-000000000001', '51 and gives the case that scope');

-- ---------------------------------------------------------------- 52-53 an approver who lost the permission
select ok(not public.eval_case_open_for_evidence(pg_temp.k('15')), '52 control: 15 is approved and current');
delete from public.membership_roles mr
 using public.organisation_memberships m
 where m.id = mr.membership_id
   and m.organisation_id = '11111111-1111-4111-8111-111111111111'
   and m.user_id = '00000000-0000-4000-8000-0000000000a2'
   and mr.role_id = '31000000-0000-4000-8000-000000000005';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.bind(pg_temp.k('15'), pg_temp.ev('923', '923', 'compass calibration is current')), 'ok',
  '53 once its approver may no longer review, which drops it from the export, someone else can approve it');

-- ---------------------------------------------------------------- 54-57 a revoked source
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000000921', 'synthetic revocation for 092');
select is(
  pg_temp.bind(pg_temp.k('14'), pg_temp.ev('921', '921', 'guard must be fitted')) || ' | '
  || pg_temp.bind(pg_temp.k('14'), pg_temp.ev('923', '923', 'compass calibration is current')),
  '23514: the source of this case is no longer current | 23514: the source of this case is no longer current',
  '54 a case bound to a revoked source cannot be approved again, on that source or another');
select is(pg_temp.bind(pg_temp.k('13'), pg_temp.ev('923', '923', 'compass calibration is current')),
  '23514: the source of this case is no longer current', '55 nor can a draft that names one');
select is(pg_temp.bind(pg_temp.k('07'), pg_temp.ev('921', '921', 'guard must be fitted')),
  '42501: not permitted to cite this source', '56 and no other case can cite it');
select is(pg_temp.review(pg_temp.k('14'), 'reject') || ' | '
          || pg_temp.bind(pg_temp.k('14'), pg_temp.ev('923', '923', 'compass calibration is current')),
  'ok | 22023: this case is not open for approval',
  '57 rejecting it is the way out, and a rejected case stays closed');


-- ---------------------------------------------------------------- 61-66 classes, bound projects, blanks and drafter text
select is(pg_temp.bind(pg_temp.k('18'), pg_temp.ev('925', '925', 'Synthetic note in review')),
  '42501: not permitted to cite this source', '61 a version still in review cannot be cited');
select is(pg_temp.bind(pg_temp.k('18'), pg_temp.ev('924', '924', chr(160) || chr(8203))),
  '22023: a quote must be 1 to 4000 characters and not blank', '62 nor can a quote of Unicode blanks, though the passage holds it');
select is(
  pg_temp.bind(pg_temp.k('18'), pg_temp.ev('924', '924', 'Synthetic cafe')) || ' | '
  || pg_temp.bind(pg_temp.k('19'), pg_temp.ev('924', '924', 'Synthetic cafe') || pg_temp.ev('922', '922', 'check the antenna cable')),
  'ok | ok', '63 a source bound to two projects can be cited alone, or with a source of either');
reset role;
select is(
  (select string_agg(concat_ws('/', c.data_class, c.payload ->> 'projectScope', c.payload -> 'expectedEvidence' -> 0 -> 'span' ->> 'endChar'),
                     ' | ' order by c.id)
     from public.eval_cases c where c.id in (pg_temp.k('18'), pg_temp.k('19'))),
  'internal/41000000-0000-4000-8000-000000000001/14 | internal/41000000-0000-4000-8000-000000000002/14',
  '64 the class is the chunk''s when that is higher; the scope is the project they share, or the lowest id; and a '
  || 'quote before a combining accent ends before it');
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(pg_temp.bind(pg_temp.k('17'), pg_temp.ev('923', '923', 'compass calibration is current')), 'ok',
  '65 a draft that holds unchecked evidence is approved with checked evidence from the same source');
reset role;
select is(
  (select c.data_class || ' ' || (r.edits - 'evidence')::text
     from public.eval_cases c join public.eval_reviews r on r.case_id = c.id where c.id = pg_temp.k('17')),
  'internal ' || jsonb_build_object(
    'replacedEvidence', jsonb_build_array(jsonb_build_object(
      'kind', 'chunk', 'sourceVersionId', '71000000-0000-4000-8000-000000000001', 'chunkId', null,
      'span', jsonb_build_object('startChar', null, 'endChar', 5))),
    'replacedSourceVersionIds', '["71000000-0000-4000-8000-000000000001"]'::jsonb,
    'replacedDataClass', 'public', 'replacedProjectScope', null)::text,
  '66 it keeps the higher class its content stated, and none of the drafter''s text reaches the review row');

-- ---------------------------------------------------------------- 67-71 whose projects count, and what "current" checks
-- 924 is bound to both projects, and 64 shows the lowest id is taken when both count.
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a1';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(
  pg_temp.bind(pg_temp.k('20'), pg_temp.ev('924', '924', 'Synthetic cafe')) || ' '
  || (select d.payload ->> 'projectScope'
        from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', pg_temp.k('20')) as d),
  'ok 41000000-0000-4000-8000-000000000002', '67 a bound project the reviewer is not in does not count');
reset role;
insert into public.project_memberships (organisation_id, project_id, user_id)
values ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-0000000000a1');
update public.projects set status = 'archived' where id = '41000000-0000-4000-8000-000000000001';
select pg_temp.as_user('00000000-0000-4000-8000-0000000000a1');
select is(
  pg_temp.bind(pg_temp.k('21'), pg_temp.ev('924', '924', 'Synthetic cafe')) || ' '
  || (select d.payload ->> 'projectScope'
        from public.get_eval_case_review_v1('11111111-1111-4111-8111-111111111111', pg_temp.k('21')) as d),
  'ok 41000000-0000-4000-8000-000000000002', '68 nor does an archived one');
reset role;
select ok(public.eval_case_sources_current(pg_temp.k('20')) and public.eval_case_sources_current(pg_temp.k('21')),
  '69 control: both are current');
update public.eval_cases
   set payload = jsonb_set(payload, '{expectedEvidence,0,chunkId}', '"81000000-0000-4000-8000-000000000922"')
 where id = pg_temp.k('21');
select ok(not public.eval_case_sources_current(pg_temp.k('21')),
  '70 a real passage of another version does not support the version named');
update public.knowledge_sources set lifecycle_state = 'revoked' where id = '61000000-0000-4000-8000-000000000924';
select is(
  (select v.state || '/' || public.eval_case_sources_current(pg_temp.k('20'))
     from public.source_versions v where v.id = '71000000-0000-4000-8000-000000000924'),
  'published/false', '71 a source that is not active is not current, whatever its version says');

select * from finish();
rollback;
