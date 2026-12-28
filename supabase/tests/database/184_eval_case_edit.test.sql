-- T-312 (#674, owner decision 2026-12-24): a reviewer's edit applies, and every decision names the revision read.
-- Migration: 20261226150000_eval_case_edit.sql.
-- Seed: 71…001 is company1's public, tenant-wide version (chunk 81…001); 71…002 is Site A's client_confidential one
-- (chunk 81…004). a1 is in Site A with evals.review admin; a2 is a reviewer outside Site A; a4 is in Site A without
-- evals.review and drafted these cases; b1 is company2's reviewer. All text is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(60);

-- ---------------------------------------------------------------- helpers
create function pg_temp.as_user(p_sub text) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_sub, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;
create function pg_temp.k(p_n text) returns uuid language sql as $$
  select ('e3184000-0000-4000-8000-0000000000' || p_n)::uuid;
$$;
create function pg_temp.ev(p_version text, p_chunk text, p_quote text) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object(
    'sourceVersionId', '71000000-0000-4000-8000-000000000' || p_version,
    'chunkId', '81000000-0000-4000-8000-000000000' || p_chunk,
    'quotedText', p_quote));
$$;
-- 'ok', or the SQLSTATE, the message and the detail a caller tells a conflict by.
create function pg_temp.try_sql(p_sql text) returns text language plpgsql as $$
declare
  v_detail text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlstate || ': ' || sqlerrm || case when v_detail <> '' then ' [' || v_detail || ']' else '' end;
end;
$$;
create function pg_temp.decide(p_n text, p_revision integer, p_decision text, p_edits jsonb default '{}',
                               p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language sql as $$
  select pg_temp.try_sql(format('select public.review_eval_case_v2(%L, %L, %L, %L, %L)',
                                p_org, pg_temp.k(p_n), p_revision, p_decision, p_edits));
$$;
create function pg_temp.bind(p_n text, p_revision integer, p_evidence jsonb) returns text language sql as $$
  select pg_temp.try_sql(format('select public.approve_eval_case_with_evidence_v2(%L, %L, %L, %L)',
                                '11111111-1111-4111-8111-111111111111', pg_temp.k(p_n), p_revision, p_evidence));
$$;
-- Everything stored about a case, its reviews included, for "nothing changed". Runs as the owner.
create function pg_temp.stored(p_n text) returns text language sql security definer as $$
  select c::text || coalesce((select string_agg(r::text, ',' order by r.created_at, r.id)
                                from public.eval_reviews r where r.case_id = c.id), '')
    from public.eval_cases c where c.id = pg_temp.k(p_n);
$$;
create function pg_temp.sees(p_n text) returns integer language sql as $$
  select count(*)::int
    from public.get_eval_case_review_v2('11111111-1111-4111-8111-111111111111', pg_temp.k(p_n));
$$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
create function pg_temp.body(p_more jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object(
    'schemaVersion', 1, 'question', 'Old question.', 'caseType', 'answerable',
    'expectedAnswerPoints', '["old point"]'::jsonb, 'expectedClaimTypes', '["source_fact"]'::jsonb,
    'expectedAnswerStatus', 'answered', 'citationRequired', true, 'forbiddenClaims', '[]'::jsonb,
    'isolationBait', false, 'adversarialClass', null, 'expectedEvidence', '[]'::jsonb,
    'expectedSource', 'SYNTH-UAV-0001 page:3') || p_more;
$$;
insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question,
                               data_class, payload, created_by, drafted_by, drafted_on)
select pg_temp.k(v.n), '11111111-1111-4111-8111-111111111111', 'T184-' || v.n, 'uav-expert', v.origin, 'answerable',
       'Old question.', v.data_class, v.payload, '00000000-0000-4000-8000-0000000000a4', 'builder-agent', '2026-12-26'
  from (values
    ('01', 'agent_drafted', 'public', pg_temp.body()),
    ('02', 'agent_drafted', 'public', pg_temp.body()),
    -- 03 names Site A's document only once evidence is attached.
    ('03', 'agent_drafted', 'client_confidential', pg_temp.body()),
    ('04', 'agent_drafted', 'public', pg_temp.body('{"citationRequired": false}')),
    ('05', 'agent_drafted', 'public', pg_temp.body('{"citationRequired": false}')),
    ('06', 'agent_drafted', 'public', pg_temp.body()),
    ('07', 'pilot', 'public', '{"rating": "not_helpful", "correction": "Synthetic correction."}'::jsonb),
    ('08', 'agent_drafted', 'public', pg_temp.body(
       '{"expectedSource": "sourceVersionId:71000000-0000-4000-8000-000000000001"}')),
    -- 09 is an older draft without the fields the format needs.
    ('09', 'agent_drafted', 'public', '{}'::jsonb),
    ('10', 'agent_drafted', 'public', pg_temp.body(jsonb_build_object('expectedSource', repeat('x', 1990)))),
    ('11', 'agent_drafted', 'public', pg_temp.body('{"citationRequired": false}'))
  ) as v(n, origin, data_class, payload);

-- ---------------------------------------------------------------- 1-3 who may call what
select ok(
  has_function_privilege('authenticated', 'public.review_eval_case_v2(uuid, uuid, integer, text, jsonb)', 'execute')
  and has_function_privilege('authenticated', 'public.approve_eval_case_with_evidence_v2(uuid, uuid, integer, jsonb)', 'execute')
  and has_function_privilege('authenticated', 'public.get_eval_case_review_v2(uuid, uuid)', 'execute')
  and not has_function_privilege('anon', 'public.review_eval_case_v2(uuid, uuid, integer, text, jsonb)', 'execute')
  and not has_function_privilege('service_role', 'public.review_eval_case_v2(uuid, uuid, integer, text, jsonb)', 'execute'),
  '1 members may call the three functions; anon and service_role may not');
select ok(
  not has_function_privilege('authenticated', 'public.eval_case_approval_counts(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.eval_case_edited_payload(text, text, text, jsonb, jsonb)', 'execute'),
  '2 the helpers are granted to nobody');
select pg_temp.as_user('a1');
select throws_ok($$ update public.eval_cases set revision = 9 $$, '42501', null, '3 nobody sets a revision directly');

-- ---------------------------------------------------------------- 4-12 an edit applies and clears the approval
select is(
  (select r.revision from public.get_eval_case_review_v2('11111111-1111-4111-8111-111111111111', pg_temp.k('01')) r),
  1, '4 a new case is at revision 1');
select is(pg_temp.bind('01', 1, pg_temp.ev('001', '001', 'compass calibration is current')), 'ok',
  '5 it is approved with evidence at the revision read');
select is(
  (select concat_ws(' ', r.status, r.revision, jsonb_array_length(r.payload -> 'expectedEvidence'))
     from public.get_eval_case_review_v2('11111111-1111-4111-8111-111111111111', pg_temp.k('01')) r),
  'approved 2 1', '6 the approval is a decision, so the revision is now 2');
select pg_temp.as_user('a2');
select is(pg_temp.decide('01', 2, 'edit',
    '{"question": "New question?", "expectedAnswerPoints": ["new point", "second"], "forbiddenClaims": ["wrong"],
      "expectedClaimTypes": ["requirement", "inference"], "caseType": "needs_clarification",
      "expectedAnswerStatus": "partial"}'), 'ok', '7 another reviewer edits the approved case');
reset role;
select is(
  (select jsonb_build_object('s', c.status, 'by', c.approved_by, 'at', c.approved_at, 'rev', c.revision,
                             'q', c.question, 't', c.case_type, 'class', c.data_class)
     from public.eval_cases c where c.id = pg_temp.k('01')),
  '{"s": "drafted", "by": null, "at": null, "rev": 3, "q": "New question?", "t": "needs_clarification",
    "class": "public"}'::jsonb,
  '8 the case is a draft again, with no approval, the new text and the next revision');
select is(
  (select c.payload - 'dataClass' - 'projectScope' from public.eval_cases c where c.id = pg_temp.k('01')),
  pg_temp.body('{"question": "New question?", "expectedAnswerPoints": ["new point", "second"], "forbiddenClaims": ["wrong"],
    "expectedClaimTypes": ["requirement", "inference"], "caseType": "needs_clarification",
    "expectedAnswerStatus": "partial",
    "expectedSource": "SYNTH-UAV-0001 page:3 sourceVersionId:71000000-0000-4000-8000-000000000001"}'),
  '9 the content has the new values and no evidence, and still names the source the evidence came from');
select is(
  (select r.edits -> 'changes' from public.eval_reviews r
    where r.case_id = pg_temp.k('01') and r.decision = 'edit'),
  '{"question": {"old": "Old question.", "new": "New question?"},
    "expectedAnswerPoints": {"old": ["old point"], "new": ["new point", "second"]},
    "forbiddenClaims": {"old": [], "new": ["wrong"]},
    "expectedClaimTypes": {"old": ["source_fact"], "new": ["requirement", "inference"]},
    "caseType": {"old": "answerable", "new": "needs_clarification"},
    "expectedAnswerStatus": {"old": "answered", "new": "partial"}}'::jsonb,
  '10 the review row keeps the old and the new values');
select is(
  (select concat_ws(' ', r.reviewer_id = '00000000-0000-4000-8000-0000000000a2', r.case_revision,
                    r.edits -> 'replacedEvidence' = (select a.edits -> 'evidence' from public.eval_reviews a
                                                      where a.case_id = r.case_id and a.decision = 'approve'))
     from public.eval_reviews r where r.case_id = pg_temp.k('01') and r.decision = 'edit'),
  't 2 t', '11 and who edited, the revision they read, and the evidence that was cleared');
select pg_temp.as_user('a2');
select is(pg_temp.bind('01', 3, pg_temp.ev('001', '001', 'compass calibration is current')), 'ok',
  '12 the reviewer who edited it may approve it as a separate decision');

-- ---------------------------------------------------------------- 13-20 one decision per revision
select pg_temp.as_user('a1');
select is(pg_temp.decide('02', 1, 'edit', '{"question": "First edit?"}'), 'ok', '13 of two decisions on revision 1, one wins');
select pg_temp.as_user('a2');
create temp table before_conflict as select pg_temp.stored('02') as was;
select is(
  pg_temp.decide('02', 1, 'edit', '{"question": "Second edit?"}') || ' | ' || pg_temp.decide('02', 1, 'reject'),
  '22023: this case was decided or edited since it was read [stale_case] | '
  || '22023: this case was decided or edited since it was read [stale_case]',
  '14 the other gets a conflict, whatever it decides');
select is(pg_temp.bind('02', 1, pg_temp.ev('001', '001', 'compass calibration is current')),
  '22023: this case was decided or edited since it was read [stale_case]',
  '15 approving text that someone else has edited since is refused');
select is(pg_temp.decide('02', null, 'reject'),
  '22023: this case was decided or edited since it was read [stale_case]', '16 a decision that names no revision is refused');
select is(pg_temp.decide('02', 3, 'reject'),
  '22023: this case was decided or edited since it was read [stale_case]', '17 so is one that names a later revision');
select is(pg_temp.stored('02'), (select was from before_conflict), '18 a conflict records nothing and changes nothing');
select ok(
  to_regprocedure('public.review_eval_case_v1(uuid, uuid, text, jsonb)') is null
  and not has_function_privilege('authenticated', 'public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb)', 'execute')
  and not has_function_privilege('service_role', 'public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb)', 'execute'),
  '19 nobody can decide without naming a revision: the old functions are gone or not callable');
select is(
  pg_temp.decide('02', 2, 'reject', '{"reason": "Synthetic."}')
  || ' | ' || (select r.revision::text from public.get_eval_case_review_v2(
                 '11111111-1111-4111-8111-111111111111', pg_temp.k('02')) r),
  'ok | 3', '20 a decision on the current revision counts as one, so a page that read revision 2 gets the conflict');

-- ---------------------------------------------------------------- 21-24 a rejection is final
select is(pg_temp.decide('02', 3, 'edit', '{"question": "Reopen?"}'),
  '22023: this case is not open for this decision', '21 a rejected case cannot be edited');
select is(pg_temp.decide('02', 3, 'approve'), '22023: this case is not open for this decision', '22 or approved');
select is(pg_temp.bind('02', 3, pg_temp.ev('001', '001', 'compass calibration is current')),
  '22023: this case is not open for approval', '23 or approved with evidence');
select is(pg_temp.decide('02', 3, 'reject'), '22023: this case is not open for this decision', '24 or rejected twice');

-- ---------------------------------------------------------------- 25-28 an approved case
select is(pg_temp.decide('04', 1, 'approve'), 'ok', '25 a case that needs no citation is approved');
select is(pg_temp.decide('04', 2, 'approve') || ' | ' || pg_temp.decide('04', 2, 'reject'),
  '22023: this case is not open for this decision | 22023: this case is not open for this decision',
  '26 while that approval counts, it can be neither approved again nor rejected');
reset role;
update public.organisation_memberships set status = 'suspended'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000a2';
select ok(not public.eval_case_approval_counts(pg_temp.k('04')), '27 it stops counting when the approver leaves');
select pg_temp.as_user('a1');
select is(pg_temp.decide('04', 2, 'reject'), 'ok', '28 and the case can then be rejected directly');
reset role;
update public.organisation_memberships set status = 'active'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000a2';

-- ---------------------------------------------------------------- 29-33 the audience of a case does not widen
select pg_temp.as_user('a1');
select is(pg_temp.bind('03', 1, pg_temp.ev('002', '004', 'surveyed twice')),
  '42501: not permitted to review eval cases', '29 a confidential case that names no source is withheld, as before');
reset role;
update public.eval_cases set data_class = 'internal' where id = pg_temp.k('03');
select pg_temp.as_user('a1');
select is(pg_temp.bind('03', 1, pg_temp.ev('002', '004', 'surveyed twice')), 'ok',
  '30 case 03 is approved on Site A''s document, which only its evidence names');
select is(pg_temp.decide('03', 2, 'edit', '{"question": "What did Site A survey twice?"}'), 'ok', '31 it is edited');
select is(
  (select concat_ws(' ', r.status, r.data_class, r.source_state, r.payload -> 'expectedEvidence',
                    r.expected_source_version_ids)
     from public.get_eval_case_review_v2('11111111-1111-4111-8111-111111111111', pg_temp.k('03')) r),
  'drafted client_confidential current [] {71000000-0000-4000-8000-000000000002}',
  '32 the evidence is gone; the class and the source stay');
select pg_temp.as_user('a2');
select is(
  pg_temp.sees('03') || ' ' || (select count(*) from public.eval_reviews r where r.case_id = pg_temp.k('03'))
  || ' ' || pg_temp.decide('03', 3, 'edit', '{"question": "Probe?"}'),
  '0 0 42501: not permitted to review eval cases',
  '33 a reviewer outside Site A sees neither the case nor what the edit replaced, and cannot edit it');

-- ---------------------------------------------------------------- 34-43 what an edit may change
create temp table before_edits as select pg_temp.stored('06') as was;
select is(
  (select string_agg(distinct pg_temp.decide('06', 1, 'edit', jsonb_build_object('question', 'New?') || v.e), ' | ')
     from (values
       ('{"caseId": "x"}'::jsonb), ('{"expertKey": "gpr-expert"}'), ('{"origin": "pilot"}'), ('{"draftedBy": "x"}'),
       ('{"expectedSource": "x"}'), ('{"expectedFixtures": ["SYNTH-X"]}'), ('{"expectedEvidence": []}'),
       ('{"dataClass": "public"}'), ('{"projectScope": null}'), ('{"isolationBait": true}'),
       ('{"adversarialClass": null}'), ('{"status": "approved"}'), ('{"approvedBy": "x"}'), ('{"reason": "x"}')) as v(e)),
  '22023: an edit may change only the question, answer points, forbidden claims, claim types, case type, expected '
  || 'status, refusal key and citation flag',
  '34 every other field is refused');
select is(
  (select string_agg(v.n || pg_temp.decide('06', 1, 'edit', v.e), ' | ' order by v.n)
     from (values
       (1, '{"question": "  "}'::jsonb), (2, '{"question": 7}'),
       (3, jsonb_build_object('question', repeat('q', 3999) || chr(128752))),
       (4, '{"expectedAnswerPoints": []}'), (5, '{"expectedAnswerPoints": ["ok", ""]}'),
       (6, '{"expectedAnswerPoints": "point"}'), (7, '{"forbiddenClaims": null}'),
       (8, '{"expectedClaimTypes": []}'), (9, '{"expectedClaimTypes": ["source_fact", "source_fact"]}')) as v(n, e)),
  '122023: question must be 1 to 4000 characters | 222023: question must be 1 to 4000 characters | '
  || '322023: question must be 1 to 4000 characters | '
  || '422023: expectedAnswerPoints must be a list of 1 or more texts of 1 to 2000 characters | '
  || '522023: expectedAnswerPoints must be a list of 1 or more texts of 1 to 2000 characters | '
  || '622023: expectedAnswerPoints must be a list of 1 or more texts of 1 to 2000 characters | '
  || '722023: forbiddenClaims must be a list of texts of 1 to 2000 characters | '
  || '822023: expectedClaimTypes must be different known claim types | '
  || '922023: expectedClaimTypes must be different known claim types',
  '35 text and lists must fit the case format, counted as the format counts them');
select is(
  (select string_agg(v.n || pg_temp.decide('06', 1, 'edit', v.e), ' | ' order by v.n)
     from (values
       (1, '{"expectedClaimTypes": ["opinion"]}'::jsonb), (2, '{"caseType": "other"}'),
       (3, '{"expectedAnswerStatus": "maybe"}'), (4, '{"citationRequired": "false"}')) as v(n, e)),
  '122023: expectedClaimTypes must be different known claim types | 222023: caseType is not a known case type | '
  || '322023: expectedAnswerStatus is not a known answer status | 422023: citationRequired must be true or false',
  '36 and use its values');
select is(
  (select string_agg(v.n || pg_temp.decide('06', 1, 'edit', v.e), ' | ' order by v.n)
     from (values
       (1, '{"expectedAnswerStatus": "refused", "citationRequired": false}'::jsonb),
       (2, '{"expectedAnswerStatus": "refused", "citationRequired": false, "expectedRefusalKey": "unavailable"}'),
       (3, '{"expectedAnswerStatus": "unavailable", "citationRequired": false, "expectedRefusalKey": "no_evidence"}'),
       (4, '{"expectedRefusalKey": "no_evidence"}')) as v(n, e)),
  (select string_agg(n || '22023: expectedRefusalKey does not fit expectedAnswerStatus', ' | ' order by n)
     from generate_series(1, 4) as n),
  '37 the refusal key must fit the expected status');
select is(pg_temp.decide('06', 1, 'edit', '{"expectedAnswerStatus": "refused", "expectedRefusalKey": "no_evidence"}'),
  '22023: a refused or unavailable answer takes no citation', '38 a refusal cannot require a citation');
select is(pg_temp.decide('06', 1, 'edit', '{"citationRequired": false}'),
  '22023: citationRequired may be turned off only for a refused or unavailable answer',
  '39 a citation cannot be switched off for an answer');
select is(
  pg_temp.decide('06', 1, 'edit', '{"question": "Old question."}') || ' | ' || pg_temp.decide('06', 1, 'edit', '{}')
  || ' | ' || pg_temp.decide('06', 1, 'edit', '[]'),
  '22023: the edit changes nothing | 22023: the edit changes nothing | 22023: an edit must be an object',
  '40 an edit that changes nothing is refused, so it cannot clear an approval');
select is(pg_temp.stored('06'), (select was from before_edits), '41 none of these changed the case or left a review');
select is(
  pg_temp.decide('06', 1, 'edit',
    '{"expectedAnswerStatus": "refused", "expectedRefusalKey": "no_evidence", "citationRequired": false}'),
  'ok', '42 a case becomes a refusal in one edit');
select is(
  pg_temp.decide('06', 2, 'edit', '{"expectedAnswerStatus": "answered", "expectedRefusalKey": null}') || ' | '
  || pg_temp.decide('06', 2, 'edit', '{"expectedAnswerStatus": "answered", "expectedRefusalKey": null, "citationRequired": true}')
  || ' | ' || (select (r.payload ? 'expectedRefusalKey')::text from public.get_eval_case_review_v2(
                 '11111111-1111-4111-8111-111111111111', pg_temp.k('06')) r),
  '22023: citationRequired may be turned off only for a refused or unavailable answer | ok | false',
  '43 and back only with its citation, so two edits cannot remove one');

-- ---------------------------------------------------------------- 44-51 other cases and other people
select is(pg_temp.decide('07', 1, 'edit', '{"question": "Pilot question?"}'), 'ok',
  '44 a pilot case is edited although it lacks the other fields');
select is(
  pg_temp.decide('09', 1, 'edit', '{"question": "Fixed?"}') || ' | '
  || pg_temp.decide('09', 1, 'edit', '{"question": "Fixed?", "expectedAnswerPoints": ["p"], "forbiddenClaims": [],
       "expectedClaimTypes": ["inference"], "expectedAnswerStatus": "partial", "citationRequired": true}'),
  '22023: expectedAnswerPoints must be a list of 1 or more texts of 1 to 2000 characters | ok',
  '45 an incomplete draft is edited only into a complete one');
select is(pg_temp.bind('10', 1, pg_temp.ev('001', '001', 'compass calibration is current')) || ' | '
  || pg_temp.decide('10', 2, 'edit', '{"question": "Too long?"}'),
  'ok | 22023: the expected source is too long to keep the sources of the evidence',
  '46 an edit that cannot keep the source of its evidence is refused, not applied without it');
reset role;
update public.eval_cases set created_by = '00000000-0000-4000-8000-0000000000a1' where id = pg_temp.k('11');
select pg_temp.as_user('a2');
select is(pg_temp.decide('11', 1, 'edit', '{"question": "Edited by a2?"}'), 'ok', '47 a2 edits a case that a1 drafted');
select pg_temp.as_user('a1');
select is(
  (select string_agg(pg_temp.decide('11', 2, d, '{"question": "Mine?"}'), ' | ') from unnest(array['approve', 'edit', 'reject']) as d)
  || ' | ' || pg_temp.bind('11', 1, pg_temp.ev('001', '001', 'compass calibration is current')),
  '42501: author cannot review their own draft | 42501: author cannot review their own draft | '
  || '42501: author cannot review their own draft | 42501: author cannot review their own draft',
  '48 the original author still decides nothing, although the text is now someone else''s');
select pg_temp.as_user('b1');
select is(
  pg_temp.decide('05', 1, 'edit', '{"question": "x"}') || ' | '
  || pg_temp.decide('05', 1, 'edit', '{"question": "x"}', '22222222-2222-4222-8222-222222222222') || ' | '
  || pg_temp.decide('99', 1, 'edit', '{"question": "x"}', '22222222-2222-4222-8222-222222222222'),
  '28000: not an active member of this organization | 42501: not permitted to review eval cases | '
  || '42501: not permitted to review eval cases', '49 another tenant gets the answer for an unknown id');
select pg_temp.as_user('a4');
select is(pg_temp.decide('05', 1, 'edit', '{"question": "x"}'), '42501: not permitted to review eval cases',
  '50 a member without evals.review is refused');
reset role;
update public.source_versions set state = 'revoked' where id = '71000000-0000-4000-8000-000000000001';
select pg_temp.as_user('a1');
select is(pg_temp.decide('08', 1, 'edit', '{"question": "x"}') || ' | ' || pg_temp.decide('08', 1, 'reject'),
  '23514: the source of this case is no longer current | ok', '51 a case whose source was revoked can only be rejected');

-- ---------------------------------------------------------------- 52-60 answer points must name a source (#1078)
reset role;
insert into public.eval_cases (id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class,
                               created_by, drafted_by, drafted_on, payload)
select pg_temp.k(v.n), '11111111-1111-4111-8111-111111111111', 'E184-' || v.n, 'uav-expert', 'drafted', v.origin, 'answerable',
       'Synthetic question about a source?', case when v.n in ('85', '88') then 'client_confidential' else 'public' end, '00000000-0000-4000-8000-0000000000a4', 'builder-agent', '2026-12-28',
       v.payload::jsonb
  from (values
    ('81', 'agent_drafted', (pg_temp.body('{"citationRequired": false}') - 'expectedSource')::text),
    ('82', 'agent_drafted', '{"expectedAnswerPoints": ["Two passes."], "expectedSource": " \t\n "}'),
    ('83', 'pilot',         '{"expectedAnswerPoints": ["Two passes."], "expectedSource": null}'),
    ('84', 'agent_drafted', '{"expectedAnswerPoints": ["Two passes."], "expectedSource": "SYNTH-UAV-0184 page:1"}'),
    ('85', 'agent_drafted', '{"expectedAnswerPoints": ["Two passes."],
                              "expectedSource": "sourceVersionId:71000000-0000-4000-8000-000000000002"}'),
    ('86', 'agent_drafted', '{"expectedAnswerPoints": []}'),
    ('87', 'pilot',         '{}'),
    ('88', 'agent_drafted', '{"expectedAnswerPoints": ["Two passes."],
                              "expectedEvidence": [{"sourceVersionId": "71000000-0000-4000-8000-000000000002"}]}')) as v(n, origin, payload);
select pg_temp.as_user('a1');
select is(pg_temp.decide(c.n, 1, 'approve'), c.expected, c.label)
  from (values
    ('81', '22023: the answer points of this case name no source', '52 answer points without a source are not approved'),
    ('82', '22023: the answer points of this case name no source', '53 white space is not a source'),
    ('83', '22023: the answer points of this case name no source', '54 a pilot case is no exception'),
    ('84', 'ok', '55 control: a source named in words is enough'),
    ('86', 'ok', '56 control: no answer points, so there is nothing to give a source for'),
    ('87', 'ok', '57 control: an ordinary pilot case has none, and is approved')) as c(n, expected, label)
 order by c.n;
select is(pg_temp.decide('85', 1, 'approve'), 'ok', '58 control: so is a published version that is named by its id');
select is(pg_temp.decide('81', 1, 'edit', '{"question": "With a better question?"}') || ' | ' || pg_temp.decide('82', 1, 'reject'),
  'ok | ok', '59 such a case can still be edited or rejected');
select is(pg_temp.decide('88', 1, 'approve'), '22023: approve this case with evidence',
  '60 a source that only the evidence names counts, so this case is sent to the approval with evidence');

select * from finish();
rollback;
