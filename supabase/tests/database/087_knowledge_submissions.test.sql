-- T-302b PR-1: knowledge_submissions + F15 RPCs. Slot 087 (COORDINATION.md §6b).
-- Consumes T-213 (#267). Does not consume T-104 agent_runs FK.
begin;
create extension if not exists pgtap with schema extensions;

select plan(113);

-- ---------------------------------------------------------------- helpers
create function pg_temp.try_submit(
  p_organisation_id uuid,
  p_collection_id uuid,
  p_kind text,
  p_text text,
  p_context_class text,
  p_cited uuid[] default '{}'::uuid[],
  p_run uuid default null
) returns text
language plpgsql security invoker as $fn$
begin
  begin
    return public.submit_employee_knowledge_v1(
      p_organisation_id, p_collection_id, p_kind, p_text, p_context_class, p_cited, p_run, null
    )::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_review(
  p_organisation_id uuid, p_submission_id uuid, p_decision text, p_reason text default null
) returns text
language plpgsql security invoker as $fn$
begin
  begin
    return public.review_knowledge_submission_v1(
      p_organisation_id, p_submission_id, p_decision, p_reason
    )::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_withdraw(p_organisation_id uuid, p_submission_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    return public.withdraw_knowledge_submission_v1(p_organisation_id, p_submission_id)::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- FAQ-0025: an `answer` or `correction` names the caller's own completed run, and its cited set is
-- that run's evidence. This makes one, as the migration owner (the chat RPCs are T-104's; 090 seeds
-- runs the same way): a conversation, a completed run of p_user, and one chunk evidence row per id
-- in p_cited, in order, duplicates kept. The run id is recorded in fx_runs under p_name.
-- p_data_class is the run's stored class (chat_complete_run_v1 computes it at delivery). Since D-62
-- it is the floor of a save that names the run, so a run saved into the `public` collection is made
-- `public` (12, 21), and 82-85 use a run whose class is above its evidence.
create temp table fx_runs (name text primary key, id uuid not null);
grant select on fx_runs to authenticated;

create function pg_temp.make_run(
  p_name text,
  p_user uuid,
  p_cited uuid[],
  p_status text default 'answered',
  p_organisation_id uuid default '11111111-1111-4111-8111-111111111111',
  p_data_class text default 'internal'
) returns uuid
language plpgsql as $fn$
declare
  v_conversation uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
begin
  insert into public.conversations (id, organisation_id, user_id, expert_key)
  values (v_conversation, p_organisation_id, p_user, 'uav-expert');
  insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key,
                                 expert_key, status, data_class, policy_revision, completed_at)
  values (v_run, p_organisation_id, v_conversation, p_user, 'idem-302-' || replace(v_run::text, '-', ''),
          'uav-expert', p_status, p_data_class, 1,
          case when p_status = 'running' then null else now() end);
  insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind,
                                         source_version_id, chunk_id, quoted_text, data_class)
  select p_organisation_id, v_run, 'claim-' || c.ord, 'chunk', c.id, 'chunk-' || c.ord,
         'Synthetic quoted text for FAQ-0025.', sv.data_class
    from unnest(coalesce(p_cited, '{}'::uuid[])) with ordinality as c(id, ord)
    join public.source_versions sv on sv.id = c.id;
  insert into fx_runs (name, id) values (p_name, v_run);
  return v_run;
end;
$fn$;

-- ---------------------------------------------------------------- 1-6 shape and grants
select has_table('public', 'knowledge_submissions',
  '1 knowledge_submissions exists (F15 / #73)');
select has_function('public', 'submit_employee_knowledge_v1',
  array['uuid', 'uuid', 'text', 'text', 'text', 'uuid[]', 'uuid', 'timestamptz', 'uuid'],
  '2 submit_employee_knowledge_v1 takes p_organisation_id first (FAQ-0011) and an optional retry id last (#835)');
select has_function('public', 'review_knowledge_submission_v1',
  array['uuid', 'uuid', 'text', 'text'],
  '3 review_knowledge_submission_v1 is scoped');
select is((select provolatile from pg_proc
            where oid = 'public.submit_employee_knowledge_v1(uuid,uuid,text,text,text,uuid[],uuid,timestamptz,uuid)'::regprocedure),
  'v', '4 submit is volatile (sets tenant scope)');
select is(has_function_privilege('authenticated',
  'public.submit_employee_knowledge_v1(uuid,uuid,text,text,text,uuid[],uuid,timestamptz,uuid)', 'execute'), true,
  '5 authenticated may submit');
select is(has_function_privilege('anon',
  'public.review_knowledge_submission_v1(uuid,uuid,text,text)', 'execute'), false,
  '6 anon cannot review');

-- ---------------------------------------------------------------- 7-10 submit + approve happy path
-- A note with no run (FAQ-0025): a note that names a run is held to that run, and 77 shows a run
-- that does not exist is refused, so this happy path names none.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
create temporary table sub_ids (id uuid);
insert into sub_ids (id)
select public.submit_employee_knowledge_v1(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001',
  'note',
  'Synthetic F15 note for approval path.',
  'public',
  array['71000000-0000-4000-8000-000000000001'::uuid],
  null, null
);
select ok((select id is not null from sub_ids limit 1),
  '7 owner can submit into a readable public collection');
reset role;

-- ---------------------------------------------------------------- 8-10 FAQ-0015: knowledge.write is not review
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is((select count(*)::int from public.knowledge_submissions where id = (select id from sub_ids limit 1)),
  0, '8 a contributor (knowledge.write only) does not see another member''s open proposal');
select is(pg_temp.try_review(
  '11111111-1111-4111-8111-111111111111',
  (select id from sub_ids limit 1),
  'approve', null), '42501',
  '9 a contributor (knowledge.write only) cannot review a submission');
reset role;

-- Reviewer role for field member a2 (knowledge.review write, FAQ-0015) — same pattern as 050.
-- Granted only after 8-9 show that a2's seeded contributor role (knowledge.write) is not enough.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111', 'reviewer-302b', 'Knowledge reviewer 302b')
on conflict (organisation_id, key) do nothing;
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-0000000000e1', 'knowledge.review', 'write')
on conflict (role_id, area) do nothing;
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-0000000000e1'::uuid
  from public.organisation_memberships m
 where m.user_id = '00000000-0000-4000-8000-0000000000a2'
   and m.organisation_id = '11111111-1111-4111-8111-111111111111'
  and not exists (
    select 1 from public.membership_roles mr
     where mr.membership_id = m.id
       and mr.role_id = '31000000-0000-4000-8000-0000000000e1'
  );

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is((select count(*)::int from public.knowledge_submissions where id = (select id from sub_ids limit 1)),
  1, '10 with knowledge.review the reviewer sees the open proposal');
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_review(
  '11111111-1111-4111-8111-111111111111',
  (select id from sub_ids limit 1),
  'approve', 'looks sound'),
  (select id::text from sub_ids limit 1),
  '11 non-author reviewer with knowledge.review can approve');
reset role;

select is((select state from public.knowledge_submissions where id = (select id from sub_ids limit 1)),
  'approved', '12 approved submission is marked approved');
select ok((select source_version_id is not null from public.knowledge_submissions
            where id = (select id from sub_ids limit 1)),
  '13 approval created a source version in the pipeline');
select is((select kind from public.knowledge_sources
            where id = (select source_id from public.knowledge_submissions
                         where id = (select id from sub_ids limit 1))),
  'note', '14 promoted source kind is note');

-- ---------------------------------------------------------------- 12 author cannot approve self
-- A correction names the author's own completed run (FAQ-0025); this one cites nothing. The run is
-- `public` so it clears the public collection under the D-62 floor (82-85).
select pg_temp.make_run('self_review', '00000000-0000-4000-8000-0000000000a1', '{}'::uuid[],
  p_data_class => 'public');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
create temporary table self_ids (id uuid);
insert into self_ids (id)
select public.submit_employee_knowledge_v1(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001',
  'correction',
  'Synthetic self-review refusal body.',
  'public', '{}'::uuid[], (select id from fx_runs where name = 'self_review'), null
);
select is(pg_temp.try_review(
  '11111111-1111-4111-8111-111111111111',
  (select id from self_ids limit 1),
  'approve', null), '42501',
  '15 author cannot approve their own submission (#8)');
reset role;

-- ---------------------------------------------------------------- 13-15 RLS negatives
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is((select count(*)::int from public.knowledge_submissions
            where organisation_id = '11111111-1111-4111-8111-111111111111'),
  0, '16 company2 member sees zero company1 submissions (RLS)');
select is(pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001',
  'note', 'cross-tenant attempt', 'public'), '28000',
  '17 company2 cannot establish company1 scope to submit');
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001',
  'note', 'deactivated attempt', 'public'), '28000',
  '18 deactivated member cannot submit');
reset role;

-- ---------------------------------------------------------------- 16 project audience
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
-- a2 is not a site-a project member in seed; confidential collection is project-scoped.
select is(pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000002',
  'note', 'project attempt', 'internal'), '42501',
  '19 member without project audience cannot submit into project collection');
reset role;

-- ---------------------------------------------------------------- 17-18 class rules
-- 21's answer cites through its run (FAQ-0025): a1's run whose evidence is the confidential version.
-- The run's own class is `public`, so 21's refusal can only come from the cited version, not from
-- the D-62 run-class floor (82-85 test the floor on its own).
select pg_temp.make_run('class_rule', '00000000-0000-4000-8000-0000000000a1',
  array['71000000-0000-4000-8000-000000000002'::uuid], p_data_class => 'public');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001',
  'note', 'too confidential for public collection', 'client_confidential'), '23514',
  '20 public collection refuses a client_confidential context class');
-- Cite the confidential project note version into a public collection — class must rise and refuse.
select is(pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001',
  'answer', 'citing confidential', 'public',
  array['71000000-0000-4000-8000-000000000002'::uuid],
  (select id from fx_runs where name = 'class_rule')), '23514',
  '21 citing a higher-class version raises class and public collection refuses');
reset role;

-- ---------------------------------------------------------------- 19 duplicate review
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_review(
  '11111111-1111-4111-8111-111111111111',
  (select id from sub_ids limit 1),
  'approve', null), '22023',
  '22 duplicate approve does not create a second source');
reset role;

-- ---------------------------------------------------------------- 20-21 withdraw
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
create temporary table wd_ids (id uuid);
insert into wd_ids (id)
select public.submit_employee_knowledge_v1(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001',
  'note', 'withdraw me', 'public', '{}'::uuid[], null, null
);
select is(pg_temp.try_withdraw(
  '11111111-1111-4111-8111-111111111111',
  (select id from wd_ids limit 1)),
  (select id::text from wd_ids limit 1),
  '23 author can withdraw an open submission');
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
create temporary table wd2_ids (id uuid);
insert into wd2_ids (id)
select public.submit_employee_knowledge_v1(
  '11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001',
  'note', 'withdraw gate', 'public', '{}'::uuid[], null, null
);
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_withdraw(
  '11111111-1111-4111-8111-111111111111',
  (select id from wd2_ids limit 1)), '42501',
  '24 non-author cannot withdraw an open submission');
reset role;

-- ---------------------------------------------------------------- 22-24 table privileges
select is(has_table_privilege('authenticated', 'public.knowledge_submissions', 'select'), true,
  '25 authenticated may select through RLS');
select is(has_table_privilege('authenticated', 'public.knowledge_submissions', 'insert'), false,
  '26 authenticated has no direct insert — RPCs only');
select is(has_function_privilege('authenticated',
  'public.withdraw_knowledge_submission_v1(uuid,uuid)', 'execute'), true,
  '27 authenticated may withdraw via RPC');

-- ================================================================ FAQ-0018 audience containment
-- T-302 server half (`20261203216000_submission_audience_containment.sql`). An audience is
-- tenant-wide or one project. Tenant-wide only if every cited source is tenant-wide; project P only
-- if every project-scoped cited source admits P; sources from two projects allow no audience. The
-- submit re-checks it (23514, detail = the reason code) and the read returns the same decisions.
-- FAQ-0025 (`20261203219000_submission_derived_citations.sql`): for an `answer` or `correction` the
-- cited set is the caller's own run's evidence, not the client's list, so each case below is a run.

-- Helpers: the submit answer as `ok`, or `sqlstate detail`; the read's row count or its sqlstate.
create function pg_temp.try_submit_reason(
  p_collection_id uuid,
  p_cited uuid[],
  p_run uuid default null,
  p_kind text default 'answer',
  p_text text default 'FAQ-0018 containment fixture answer.'
) returns text
language plpgsql security invoker as $fn$
declare
  v_detail text;
begin
  begin
    perform public.submit_employee_knowledge_v1(
      '11111111-1111-4111-8111-111111111111', p_collection_id, p_kind,
      p_text, 'public', p_cited, p_run, null
    );
    return 'ok';
  exception when others then
    get stacked diagnostics v_detail = pg_exception_detail;
    return sqlstate::text || coalesce(' ' || nullif(v_detail, ''), '');
  end;
end;
$fn$;

create function pg_temp.try_audiences(p_organisation_id uuid, p_cited uuid[], p_run uuid default null)
returns text
language plpgsql security invoker as $fn$
declare
  v_rows int;
begin
  begin
    select count(*)::int into v_rows
      from public.knowledge_submission_audiences_v1(p_organisation_id, p_cited, p_run);
    return 'rows=' || v_rows;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create temp table aud_cases (case_name text, collection_id uuid, cited uuid[], run_id uuid, submit_result text);
grant insert, select, update on aud_cases to authenticated;

-- ---------------------------------------------------------------- 28-31 shape and grants
select has_function('public', 'knowledge_submission_audiences_v1', array['uuid', 'uuid[]', 'uuid'],
  '28 knowledge_submission_audiences_v1 takes p_organisation_id first (FAQ-0011)');
select is((select prosecdef from pg_proc
            where oid = 'public.knowledge_submission_audiences_v1(uuid,uuid[],uuid)'::regprocedure),
  false, '29 the audience read is SECURITY INVOKER: it reads through the caller''s RLS');
select is(has_function_privilege('authenticated',
  'public.knowledge_submission_audiences_v1(uuid,uuid[],uuid)', 'execute'), true,
  '30 authenticated may read the allowed audiences');
select is(has_function_privilege('anon',
  'public.knowledge_submission_audiences_v1(uuid,uuid[],uuid)', 'execute'), false,
  '31 anon cannot read the allowed audiences');

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- Field-notes project collection (client_confidential, so every class here clears it), a tenant-wide
-- `internal` collection (so an audience refusal is not masked by the class rule), one Field-notes
-- source in an `internal` Field-notes collection (a version is never below its collection, #537), and one
-- tenant-wide source bound only to Site A (T-214 bindings narrow it to Site A).
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000002',
   '00000000-0000-4000-8000-0000000000a1')
on conflict (project_id, user_id) do nothing;
insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class) values
  ('d3020000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'fn-302-audience',
   'uav-compliance', '41000000-0000-4000-8000-000000000002', 'Field notes audience fixture (synthetic)',
   'client_confidential'),
  ('d3020000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'tw-302-internal',
   'uav-compliance', null, 'Tenant-wide internal fixture (synthetic)', 'internal'),
  ('d3020000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'fn-302-internal',
   'uav-compliance', '41000000-0000-4000-8000-000000000002', 'Field notes internal fixture (synthetic)', 'internal');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('d3020000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111',
   'd3020000-0000-4000-8000-000000000003', 'note', null, '00000000-0000-4000-8000-0000000000a1'),
  ('d3020000-0000-4000-8000-000000000012', '11111111-1111-4111-8111-111111111111',
   'd3020000-0000-4000-8000-000000000002', 'note', null, '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, body_text
) values
  ('d3020000-0000-4000-8000-000000000021', '11111111-1111-4111-8111-111111111111',
   'd3020000-0000-4000-8000-000000000011', 'd3020000-0000-4000-8000-000000000003', 1,
   '00000000-0000-4000-8000-0000000000a1', 'internal',
   'd302d302d302d302d302d302d302d302d302d302d302d302d302d302d302d301',
   'knowledge/11111111-1111-4111-8111-111111111111/d3020000-0000-4000-8000-000000000011/v1.json',
   'received', 'v1', 'Synthetic Field-notes fixture for FAQ-0018.'),
  ('d3020000-0000-4000-8000-000000000022', '11111111-1111-4111-8111-111111111111',
   'd3020000-0000-4000-8000-000000000012', 'd3020000-0000-4000-8000-000000000002', 1,
   '00000000-0000-4000-8000-0000000000a1', 'internal',
   'd302d302d302d302d302d302d302d302d302d302d302d302d302d302d302d302',
   'knowledge/11111111-1111-4111-8111-111111111111/d3020000-0000-4000-8000-000000000012/v1.json',
   'received', 'v1', 'Synthetic Site A-bound fixture for FAQ-0018.');
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', 'd3020000-0000-4000-8000-000000000012',
   '41000000-0000-4000-8000-000000000001');
-- A second Field-notes version, revoked: F14 says it stops being readable at once (test 54).
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, body_text
) values
  ('d3020000-0000-4000-8000-000000000023', '11111111-1111-4111-8111-111111111111',
   'd3020000-0000-4000-8000-000000000011', 'd3020000-0000-4000-8000-000000000003', 2,
   '00000000-0000-4000-8000-0000000000a1', 'internal',
   'd302d302d302d302d302d302d302d302d302d302d302d302d302d302d302d303',
   'knowledge/11111111-1111-4111-8111-111111111111/d3020000-0000-4000-8000-000000000011/v2.json',
   'received', 'v1', 'Synthetic revoked Field-notes fixture for FAQ-0018.');
update public.source_versions set state = 'revoked' where id = 'd3020000-0000-4000-8000-000000000023';

-- ---------------------------------------------------------------- 32-41 submit re-check (owner a1:
-- member of Site A and, from the fixture above, Field notes). Each case is a1's own answered run
-- whose evidence is `cited`; the submit sends the run and no citation list (FAQ-0025).
insert into aud_cases (case_name, collection_id, cited) values
  -- tenant-wide target, tenant-wide source only
  ('tw_tw', 'd3020000-0000-4000-8000-000000000002', array['71000000-0000-4000-8000-000000000001'::uuid]),
  -- Field notes target, a Field-notes source plus a tenant-wide one
  ('fn_fn', 'd3020000-0000-4000-8000-000000000001',
   array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000001']::uuid[]),
  -- Field notes target, a Site A source
  ('fn_sa', 'd3020000-0000-4000-8000-000000000001', array['71000000-0000-4000-8000-000000000002'::uuid]),
  -- sources from two projects, into either project
  ('fn_two', 'd3020000-0000-4000-8000-000000000001',
   array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000002']::uuid[]),
  ('sa_two', '51000000-0000-4000-8000-000000000002',
   array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000002']::uuid[]),
  -- tenant-wide target with one project-scoped source among tenant-wide ones
  ('tw_fn', 'd3020000-0000-4000-8000-000000000002',
   array['71000000-0000-4000-8000-000000000001', 'd3020000-0000-4000-8000-000000000021']::uuid[]),
  -- a tenant-wide collection's source bound to Site A is Site A-scoped
  ('tw_bnd', 'd3020000-0000-4000-8000-000000000002', array['d3020000-0000-4000-8000-000000000022'::uuid]),
  ('sa_bnd', '51000000-0000-4000-8000-000000000002', array['d3020000-0000-4000-8000-000000000022'::uuid]);
update aud_cases set run_id = pg_temp.make_run('case_' || case_name, '00000000-0000-4000-8000-0000000000a1', cited);
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
update aud_cases set submit_result = pg_temp.try_submit_reason(collection_id, '{}'::uuid[], run_id);
reset role;

select is((select submit_result from aud_cases where case_name = 'tw_tw'), 'ok',
  '32 tenant-wide is allowed when every cited source is tenant-wide (FAQ-0018)');
select is((select submit_result from aud_cases where case_name = 'fn_fn'), 'ok',
  '33 project P is allowed when every project-scoped cited source is P');
select is((select data_class from public.knowledge_submissions
            where collection_id = 'd3020000-0000-4000-8000-000000000001'
              and proposed_text = 'FAQ-0018 containment fixture answer.'
              and agent_run_id = (select run_id from aud_cases where case_name = 'fn_fn')),
  'internal', '34 the class rule is unchanged: the stored class is the highest of the dependencies');
select is((select submit_result from aud_cases where case_name = 'fn_sa'), '23514 audience_wider_than_sources',
  '35 project P is refused when a cited source belongs to another project');
select is((select submit_result from aud_cases where case_name = 'fn_two'), '23514 sources_span_projects',
  '36 sources from two projects allow no audience: refused into one of them');
select is((select submit_result from aud_cases where case_name = 'sa_two'), '23514 sources_span_projects',
  '37 sources from two projects allow no audience: refused into the other as well');
select is((select submit_result from aud_cases where case_name = 'tw_fn'), '23514 audience_wider_than_sources',
  '38 tenant-wide is refused when any cited source is project-scoped');
select is((select submit_result from aud_cases where case_name = 'tw_bnd'), '23514 audience_wider_than_sources',
  '39 a tenant-wide source bound to Site A is project-scoped: tenant-wide is refused (T-214)');
select is((select submit_result from aud_cases where case_name = 'sa_bnd'), 'ok',
  '40 the same bound source may be saved to Site A');
select is((select count(*)::int from public.knowledge_submissions
            where proposed_text = 'FAQ-0018 containment fixture answer.'),
  3,
  '41 a refused save writes no row: only the three allowed saves (32, 33, 40) were stored');

-- ---------------------------------------------------------------- 42-47 the read gives the same decisions
-- 42-46 send a citation list and no run (a note's read); 47 reads each case's run, as the form does.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is((select allowed from public.knowledge_submission_audiences_v1(
             '11111111-1111-4111-8111-111111111111',
             array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000001']::uuid[])
            where collection_id = 'd3020000-0000-4000-8000-000000000001'),
  true, '42 the read allows Field notes for Field-notes and tenant-wide sources');
select is((select refused_reason from public.knowledge_submission_audiences_v1(
             '11111111-1111-4111-8111-111111111111',
             array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000001']::uuid[])
            where collection_id = 'd3020000-0000-4000-8000-000000000002'),
  'audience_wider_than_sources', '43 the read refuses tenant-wide for the same sources, with its reason');
select is((select count(*) filter (where allowed and refused_reason is null)::text || '/' || count(*)::text
             from public.knowledge_submission_audiences_v1(
               '11111111-1111-4111-8111-111111111111',
               array['71000000-0000-4000-8000-000000000001'::uuid])),
  '5/5', '44 tenant-wide sources only: every readable collection is an allowed audience');
select is((select count(*) filter (where not allowed and refused_reason = 'sources_span_projects')::text
                  || '/' || count(*)::text
             from public.knowledge_submission_audiences_v1(
               '11111111-1111-4111-8111-111111111111',
               array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000002']::uuid[])),
  '5/5', '45 sources from two projects: the read allows no audience and names why');
select is((select allowed from public.knowledge_submission_audiences_v1(
             '11111111-1111-4111-8111-111111111111',
             array['71000000-0000-4000-8000-000000000002'::uuid])
            where collection_id = '51000000-0000-4000-8000-000000000002'),
  true, '46 a Site A source allows the Site A audience');
select is((select count(*)::int from aud_cases c
            where c.submit_result is distinct from (
              select case when a.allowed then 'ok' else '23514 ' || a.refused_reason end
                from public.knowledge_submission_audiences_v1(
                       '11111111-1111-4111-8111-111111111111', '{}'::uuid[], c.run_id) a
               where a.collection_id = c.collection_id)),
  0, '47 for every submit case above, the read returned the same decision and reason');
reset role;

-- ---------------------------------------------------------------- 48-51 read negatives
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111',
  array['71000000-0000-4000-8000-000000000002'::uuid]), '42501',
  '48 a member who cannot read a cited source gets no audiences for it (Site A-only evidence)');
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111',
  array['71000000-0000-4000-8000-000000000001'::uuid]), '28000',
  '49 company2 cannot establish company1 scope to read its audiences');
select is(pg_temp.try_audiences('22222222-2222-4222-8222-222222222222',
  array['71000000-0000-4000-8000-000000000001'::uuid]), '42501',
  '50 a company1 source version named under company2 scope is not readable');
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111',
  array['71000000-0000-4000-8000-000000000001'::uuid]), '28000',
  '51 a deactivated member cannot read the allowed audiences');
reset role;

-- ---------------------------------------------------------------- 52-54 submit refuses unreadable citations
-- before containment runs. Both refusals are 42501 with no detail, the same as an unreadable
-- target collection, so 52 is the control: a2 can save into the tenant-wide collection, which
-- makes 53's refusal the citation's, not the collection's. These run after 41 and 47 on purpose:
-- 52 stores a row, and none of them belongs in aud_cases. Each cites through the caller's own run
-- (FAQ-0025): a2's runs cite the tenant-wide and the Site A version, a1's the revoked one.
select pg_temp.make_run('a2_tw', '00000000-0000-4000-8000-0000000000a2',
  array['71000000-0000-4000-8000-000000000001'::uuid]);
select pg_temp.make_run('a2_sa', '00000000-0000-4000-8000-0000000000a2',
  array['71000000-0000-4000-8000-000000000002'::uuid]);
select pg_temp.make_run('a1_revoked', '00000000-0000-4000-8000-0000000000a1',
  array['d3020000-0000-4000-8000-000000000023'::uuid]);
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000001'::uuid], (select id from fx_runs where name = 'a2_tw')), 'ok',
  '52 control: a2 may save to the tenant-wide collection citing a tenant-wide source');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000002'::uuid], (select id from fx_runs where name = 'a2_sa')), '42501',
  '53 a cited Site A version a2 cannot read is refused as unreadable, not as a containment failure');
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000001',
  array['d3020000-0000-4000-8000-000000000023'::uuid], (select id from fx_runs where name = 'a1_revoked')), '42501',
  '54 a revoked cited version is refused even into its own project (F14; 33 is the control)');
reset role;

-- ================================================================ FAQ-0025 server-derived citations
-- `20261203219000_submission_derived_citations.sql`. An `answer` or `correction` must name a run of
-- the caller's, in the scoped organisation, whose status is `answered` or `partial`; anything else is
-- 22023. The cited set is the distinct non-null source_version_id of that run's evidence; a client
-- id outside it is 22023. The derived set feeds readability, the class rule, containment and the
-- stored cited_source_version_ids. A `note` with no run keeps the client's citations.
-- Fixtures (as the migration owner): a1's runs, one with Field-notes and tenant-wide evidence (the
-- Field-notes version cited twice), one partial, one still running, one refused, and one of a1's in
-- company2.
select pg_temp.make_run('a1_tw_fn', '00000000-0000-4000-8000-0000000000a1',
  array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000001',
        'd3020000-0000-4000-8000-000000000021']::uuid[]);
select pg_temp.make_run('a1_partial', '00000000-0000-4000-8000-0000000000a1',
  array['d3020000-0000-4000-8000-000000000021'::uuid], 'partial');
select pg_temp.make_run('a1_running', '00000000-0000-4000-8000-0000000000a1',
  array['71000000-0000-4000-8000-000000000001'::uuid], 'running');
select pg_temp.make_run('a1_refused', '00000000-0000-4000-8000-0000000000a1',
  array['71000000-0000-4000-8000-000000000001'::uuid], 'refused');
select pg_temp.make_run('a1_company2', '00000000-0000-4000-8000-0000000000a1', '{}'::uuid[], 'answered',
  '22222222-2222-4222-8222-222222222222');

-- ---------------------------------------------------------------- 55-63 which run an answer may name
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000001'::uuid], null), '22023',
  '55 an answer that names no run is refused, even with a citation list');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  '{}'::uuid[], null, 'correction'), '22023',
  '56 a correction that names no run is refused');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  '{}'::uuid[], 'd3020000-0000-4000-8000-0000000001ff'), '22023',
  '57 a run id that does not exist is refused');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  '{}'::uuid[], (select id from fx_runs where name = 'a2_tw')), '22023',
  '58 another user''s run is refused (requested_by is not the caller)');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  '{}'::uuid[], (select id from fx_runs where name = 'a1_company2')), '22023',
  '59 the caller''s own run in another organisation is refused under this one''s scope');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  '{}'::uuid[], (select id from fx_runs where name = 'a1_running')), '22023',
  '60 a run still running is refused');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  '{}'::uuid[], (select id from fx_runs where name = 'a1_refused')), '22023',
  '61 a refused run is refused: only answered or partial runs may be saved');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000001',
  '{}'::uuid[], (select id from fx_runs where name = 'a1_partial')), 'ok',
  '62 a partial run may be saved (control for 60-61)');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000001',
  array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000001']::uuid[],
  (select id from fx_runs where name = 'a1_partial')), '22023',
  '63 a readable client id outside the run''s evidence is refused');

-- ---------------------------------------------------------------- 64-66 the derived set is the one used
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000001'::uuid], (select id from fx_runs where name = 'a1_tw_fn')),
  '23514 audience_wider_than_sources',
  '64 dropping the Field-notes citation does not widen the audience: tenant-wide is still refused');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000001',
  array['71000000-0000-4000-8000-000000000001'::uuid], (select id from fx_runs where name = 'a1_tw_fn'),
  'answer', 'FAQ-0025 derived citations fixture.'), 'ok',
  '65 the same run and the same short list may be saved to Field notes');
reset role;

select is((select array(select x from unnest(cited_source_version_ids) as u(x) order by x)
             from public.knowledge_submissions
            where agent_run_id = (select id from fx_runs where name = 'a1_tw_fn')),
  array['71000000-0000-4000-8000-000000000001', 'd3020000-0000-4000-8000-000000000021']::uuid[],
  '66 the stored cited ids are the run''s distinct evidence, not the client''s shorter list');

-- ---------------------------------------------------------------- 67-69 a note with no run keeps client citations
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['d3020000-0000-4000-8000-000000000021'::uuid], null, 'note'),
  '23514 audience_wider_than_sources',
  '67 a note with no run is held to its own citations: a Field-notes citation refuses tenant-wide');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000001',
  array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000001']::uuid[], null,
  'note', 'FAQ-0025 note fixture.'), 'ok',
  '68 a note with no run may cite what the employee chose');
reset role;

select is((select cited_source_version_ids from public.knowledge_submissions
            where proposed_text = 'FAQ-0025 note fixture.'),
  array['d3020000-0000-4000-8000-000000000021', '71000000-0000-4000-8000-000000000001']::uuid[],
  '69 a note stores the client''s citations as sent');

-- ---------------------------------------------------------------- 70-75 the read takes the run the same way
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
  (select id from fx_runs where name = 'a2_tw')), '22023',
  '70 the read refuses another user''s run, as submit does (58)');
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
  (select id from fx_runs where name = 'a1_company2')), '22023',
  '71 the read refuses the caller''s run from another organisation, as submit does (59)');
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
  (select id from fx_runs where name = 'a1_running')), '22023',
  '72 the read refuses a run still running, as submit does (60)');
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111',
  array['71000000-0000-4000-8000-000000000001'::uuid],
  (select id from fx_runs where name = 'a1_partial')), '22023',
  '73 the read refuses a client id outside the run''s evidence, as submit does (63)');
select is((select refused_reason from public.knowledge_submission_audiences_v1(
             '11111111-1111-4111-8111-111111111111',
             array['71000000-0000-4000-8000-000000000001'::uuid],
             (select id from fx_runs where name = 'a1_tw_fn'))
            where collection_id = 'd3020000-0000-4000-8000-000000000002'),
  'audience_wider_than_sources',
  '74 the read uses the run''s evidence too: the short list does not unlock tenant-wide (64; 44 is the contrast)');
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
  (select id from fx_runs where name = 'a2_sa')), '42501',
  '75 a run whose evidence the caller can no longer read refuses the read, as submit does (53)');
reset role;

select hasnt_function('public', 'knowledge_submission_audiences_v1', array['uuid', 'uuid[]'],
  '76 the run-less two-argument read is gone, so PostgREST has one function to call');

-- ---------------------------------------------------------------- 77-81 a note that names a run is held to it
-- Only a note with no run keeps the client's citations (FAQ-0025). The read derives from any run it
-- is given and has no kind, so a submit that names a run derives too, whatever its kind; otherwise
-- `note` plus the same run would skip the derivation the read applies (74).
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000001',
  array['71000000-0000-4000-8000-000000000001'::uuid], 'd3020000-0000-4000-8000-0000000001ff', 'note'),
  '22023',
  '77 a note that names a run that does not exist is refused, as an answer is (57)');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000001'::uuid], (select id from fx_runs where name = 'a2_tw'), 'note'),
  '22023',
  '78 a note that names another user''s run is refused, as an answer is (58)');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000001'::uuid], (select id from fx_runs where name = 'a1_tw_fn'), 'note'),
  (select case when a.allowed then 'ok' else '23514 ' || a.refused_reason end
     from public.knowledge_submission_audiences_v1(
            '11111111-1111-4111-8111-111111111111',
            array['71000000-0000-4000-8000-000000000001'::uuid],
            (select id from fx_runs where name = 'a1_tw_fn')) a
    where a.collection_id = 'd3020000-0000-4000-8000-000000000002'),
  '79 a note with a run and a short list gets the read''s decision: tenant-wide is refused (74)');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000001',
  array['71000000-0000-4000-8000-000000000001'::uuid], (select id from fx_runs where name = 'a1_tw_fn'),
  'note', 'FAQ-0025 note with a run fixture.'), 'ok',
  '80 the same note may be saved to Field notes (control for 79)');
reset role;

select is((select array(select x from unnest(cited_source_version_ids) as u(x) order by x)
             from public.knowledge_submissions
            where proposed_text = 'FAQ-0025 note with a run fixture.'),
  array['71000000-0000-4000-8000-000000000001', 'd3020000-0000-4000-8000-000000000021']::uuid[],
  '81 a note that names a run stores the run''s distinct evidence, not the client''s shorter list');

-- ---------------------------------------------------------------- 82-85 D-62: the run's class is a floor
-- Owner ruling on #349 (D-62): a save must never land below the class of the run it names. The run's
-- stored class (chat_complete_run_v1: greatest of the cited sources, the declared class and the
-- run's starting class) can be above every cited source, so the client-sent context class and the
-- cited versions alone are not enough. This run is `client_confidential` and its only evidence is the
-- `public` tenant-wide version; try_submit_reason sends context `public`. Without the floor the class
-- would be `public`: 82 and 84 would be `ok`, and 85 would read `public`.
select pg_temp.make_run('d62_floor', '00000000-0000-4000-8000-0000000000a1',
  array['71000000-0000-4000-8000-000000000001'::uuid], p_data_class => 'client_confidential');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002', '{}'::uuid[],
  (select id from fx_runs where name = 'd62_floor')),
  '23514',
  '82 an internal collection refuses an answer whose run is client_confidential, though context and evidence are public (D-62)');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000001', '{}'::uuid[],
  (select id from fx_runs where name = 'd62_floor'), 'answer', 'D-62 run class floor fixture.'),
  'ok',
  '83 a client_confidential collection accepts the same answer (control for 82)');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002', '{}'::uuid[],
  (select id from fx_runs where name = 'd62_floor'), 'note'),
  '23514',
  '84 a note that names the run is held to the same floor (D-60: a named run binds any kind)');
reset role;

select is((select data_class from public.knowledge_submissions
            where proposed_text = 'D-62 run class floor fixture.'),
  'client_confidential',
  '85 the saved row carries the run''s class, not the lower client-sent context class (D-62)');

-- ---------------------------------------------------------------- 86-88 the read refuses a missing or refused run (#349 N2/N4)
-- The read's run rule (a run of the caller's, in the scoped organisation, `answered` or `partial`) was
-- pinned on the read side only by 72 (a running run). 86 and 87 mirror submit 57 and 61; 88 mirrors
-- 62, so 72 and 87 fail on status and not on some other gate. a1_refused's only evidence is the
-- readable tenant-wide version, so without the status filter 87 would return rows.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
  'd3020000-0000-4000-8000-0000000001ff'), '22023',
  '86 the read refuses a run id that does not exist, as submit does (57)');
select is(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
  (select id from fx_runs where name = 'a1_refused')), '22023',
  '87 the read refuses a refused run, as submit does (61)');
select matches(pg_temp.try_audiences('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
  (select id from fx_runs where name = 'a1_partial')), '^rows=[0-9]+$',
  '88 the read accepts a partial run (control for 72 and 87, as 62 is for 60-61)');
reset role;

-- ---------------------------------------------------------------- 89-93 whitespace other than spaces (#443)
-- btrim(text) strips spaces only, so before 20261209120000 a note of tabs or newlines passed the
-- not-empty check and was stored. submit_employee_knowledge_v1 now trims space, tab, newline,
-- vertical tab, form feed and carriage return before it counts. a1 saves a run-less note into the
-- readable tenant-wide public collection (as 7 does), so only the text can refuse; 93 is the control.
create temporary table ks_before_087_ws as select count(*)::int as n from public.knowledge_submissions;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001', 'note', E'\t\t', 'public'), '22023',
  '89 a tab-only submission is a validation error');
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001', 'note', E'\n\r\n', 'public'), '22023',
  '90 a newline-only submission is a validation error');
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001', 'note', E' \t\n\f\r' || chr(11), 'public'), '22023',
  '91 a submission of mixed whitespace (space, tab, newline, form feed, return, vertical tab) is a validation error');
reset role;
select is((select count(*)::int from public.knowledge_submissions), (select n from ks_before_087_ws),
  '92 the refused whitespace-only submissions wrote no row');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select matches(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001', 'note', E'\tSynthetic 087 note wrapped in whitespace.\n', 'public'),
  '^[0-9a-f-]{36}$',
  '93 a note with text inside the whitespace is accepted (control for 89-91)');
reset role;

-- ================================================================ 94-108 the read applies the class rule (#307)
-- `20261223132000_audience_read_data_class.sql`. The read marks a collection not allowed when its
-- class is below the class the submit would compute (submission_data_class). Fixtures (as the
-- migration owner): with the `internal` Field-notes collection above, a client_confidential
-- Field-notes version, so class can refuse where containment allows. The
-- first four runs cite only the public tenant-wide version, so containment allows every collection
-- and only the run's stored class can refuse. cls_raised is the reverse: a `public` run whose
-- evidence is client_confidential.
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, body_text
) values
  ('d3020000-0000-4000-8000-000000000024', '11111111-1111-4111-8111-111111111111',
   'd3020000-0000-4000-8000-000000000011', 'd3020000-0000-4000-8000-000000000003', 3,
   '00000000-0000-4000-8000-0000000000a1', 'client_confidential',
   'd302d302d302d302d302d302d302d302d302d302d302d302d302d302d302d304',
   'knowledge/11111111-1111-4111-8111-111111111111/d3020000-0000-4000-8000-000000000011/v3.json',
   'received', 'v1', 'Synthetic confidential Field-notes fixture for #307.');
create temp table cls_runs (name text primary key, run_id uuid not null);
insert into cls_runs (name, run_id) values
  ('cls_public', pg_temp.make_run('cls_public', '00000000-0000-4000-8000-0000000000a1',
    array['71000000-0000-4000-8000-000000000001'::uuid], p_data_class => 'public')),
  ('cls_internal', pg_temp.make_run('cls_internal', '00000000-0000-4000-8000-0000000000a1',
    array['71000000-0000-4000-8000-000000000001'::uuid], p_data_class => 'internal')),
  ('cls_client_confidential', pg_temp.make_run('cls_client_confidential', '00000000-0000-4000-8000-0000000000a1',
    array['71000000-0000-4000-8000-000000000001'::uuid], p_data_class => 'client_confidential')),
  ('cls_restricted', pg_temp.make_run('cls_restricted', '00000000-0000-4000-8000-0000000000a1',
    array['71000000-0000-4000-8000-000000000001'::uuid], p_data_class => 'restricted')),
  ('cls_raised', pg_temp.make_run('cls_raised', '00000000-0000-4000-8000-0000000000a1',
    array['d3020000-0000-4000-8000-000000000024'::uuid], p_data_class => 'public'));
create temp table cls_targets (label text primary key, collection_id uuid not null);
insert into cls_targets (label, collection_id) values
  ('1:public', '51000000-0000-4000-8000-000000000001'),
  ('2:internal', 'd3020000-0000-4000-8000-000000000002'),
  ('3:fn-internal', 'd3020000-0000-4000-8000-000000000003'),
  ('4:fn-confidential', 'd3020000-0000-4000-8000-000000000001'),
  ('5:site-a-confidential', '51000000-0000-4000-8000-000000000002');
create temp table cls_submits (run_id uuid, collection_id uuid, result text);
grant select on cls_runs, cls_targets to authenticated;
grant select, insert on cls_submits to authenticated;
select pg_temp.make_run('cls_a2', '00000000-0000-4000-8000-0000000000a2',
  array['71000000-0000-4000-8000-000000000001'::uuid], p_data_class => 'internal');
select pg_temp.make_run('cls_b1', '00000000-0000-4000-8000-0000000000b1', '{}'::uuid[],
  p_organisation_id => '22222222-2222-4222-8222-222222222222', p_data_class => 'internal');

-- The labels of the collections the read allows, in order.
create function pg_temp.allowed_targets(p_run uuid, p_cited uuid[] default '{}'::uuid[]) returns text
language sql volatile security invoker as $fn$
  select coalesce(string_agg(t.label, ' ' order by t.label), 'none')
    from public.knowledge_submission_audiences_v1('11111111-1111-4111-8111-111111111111', p_cited, p_run) a
    join cls_targets t on t.collection_id = a.collection_id
   where a.allowed;
$fn$;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.allowed_targets((select id from fx_runs where name = 'cls_public')),
  '1:public 2:internal 3:fn-internal 4:fn-confidential 5:site-a-confidential',
  '94 a public run citing public sources may go to every collection (control for 95-97)');
select is(pg_temp.allowed_targets((select id from fx_runs where name = 'cls_internal')),
  '2:internal 3:fn-internal 4:fn-confidential 5:site-a-confidential',
  '95 an internal run is not offered the public library, though every cited source is public (#307)');
select is(pg_temp.allowed_targets((select id from fx_runs where name = 'cls_client_confidential')),
  '4:fn-confidential 5:site-a-confidential',
  '96 a client_confidential run is offered only client_confidential collections');
select is(pg_temp.allowed_targets((select id from fx_runs where name = 'cls_restricted')), 'none',
  '97 a restricted run is offered nothing: no collection clears restricted');
select is(pg_temp.allowed_targets((select id from fx_runs where name = 'cls_raised')), '4:fn-confidential',
  '98 a cited version above the run''s own class raises it: its project''s internal collection is refused');
select is(pg_temp.allowed_targets(null, array['d3020000-0000-4000-8000-000000000024'::uuid]), '4:fn-confidential',
  '99 a note with no run is held to its cited versions'' class the same way');

insert into cls_submits (run_id, collection_id, result)
select r.run_id, t.collection_id, pg_temp.try_submit_reason(t.collection_id, '{}'::uuid[], r.run_id)
  from cls_runs r cross join cls_targets t;
select is((select count(*)::text || ' pairs, '
                  || count(*) filter (where s.result = 'ok')::text || ' saved, '
                  || count(*) filter (where (s.result = 'ok') is distinct from a.allowed
                                         or (s.result <> 'ok' and s.result not like '23514%'))::text || ' differ'
             from cls_submits s
             left join lateral public.knowledge_submission_audiences_v1(
               '11111111-1111-4111-8111-111111111111', '{}'::uuid[], s.run_id) a on a.collection_id = s.collection_id),
  '25 pairs, 12 saved, 0 differ',
  '100 for every run and collection above, the submit saves exactly what the read allows');
select is((select count(*) filter (where not allowed and refused_reason = 'audience_wider_than_sources')::text
                  || '/' || count(*)::text
             from public.knowledge_submission_audiences_v1('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
               (select id from fx_runs where name = 'cls_restricted'))),
  '5/5', '101 a class refusal carries a reason the client knows; a refused row without one would fail its whole read');
reset role;

-- ---------------------------------------------------------------- 102-104 nothing new is revealed
-- The run rule and a null class both raise 22023, so 102 reads the message to tell which one refused.
create function pg_temp.audiences_error(p_organisation_id uuid, p_run uuid) returns text
language plpgsql security invoker as $fn$
begin
  perform count(*) from public.knowledge_submission_audiences_v1(p_organisation_id, '{}'::uuid[], p_run);
  return 'no error';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$fn$;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.audiences_error('22222222-2222-4222-8222-222222222222',
  (select id from fx_runs where name = 'cls_internal')),
  '22023 the named run is not an answered run of this caller (FAQ-0025)',
  '102 a company1 run named under company2 scope is refused by the run rule, before the class step');
select is((select count(*) filter (where a.collection_id = '52000000-0000-4000-8000-000000000001' and not a.allowed)::text
                  || '/' || count(*) filter (where a.collection_id in (select collection_id from cls_targets))::text
             from public.knowledge_submission_audiences_v1('22222222-2222-4222-8222-222222222222', '{}'::uuid[],
               (select id from fx_runs where name = 'cls_b1')) a),
  '1/0', '103 company2''s internal run is refused its own public library and sees no company1 collection');
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is((select count(*) filter (where a.collection_id = '51000000-0000-4000-8000-000000000001' and not a.allowed)::text
                  || '/' || count(*) filter (where a.collection_id = '51000000-0000-4000-8000-000000000002')::text
             from public.knowledge_submission_audiences_v1('11111111-1111-4111-8111-111111111111', '{}'::uuid[],
               (select id from fx_runs where name = 'cls_a2')) a),
  '1/0', '104 a non-member of Site A is refused the public library for an internal run and is not shown Site A''s collection');
reset role;

-- ---------------------------------------------------------------- 105-108 the shared helper
select is(has_function_privilege('anon', 'public.submission_data_class(text,uuid,uuid[])', 'execute'), false,
  '105 anon cannot execute submission_data_class');
create temp table cls_helper (who text primary key, run_class text);
grant select, insert on cls_helper to authenticated;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into cls_helper
select 'owner', public.submission_data_class('public', (select id from fx_runs where name = 'cls_internal'), '{}'::uuid[])
  from public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into cls_helper
select 'other', public.submission_data_class('public', (select id from fx_runs where name = 'cls_internal'), '{}'::uuid[])
  from public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
reset role;
select is((select string_agg(who || '=' || coalesce(run_class, 'null'), ' ' order by who) from cls_helper),
  'other=null owner=internal',
  '106 called directly, the helper gives a run''s class to its owner and null to a co-worker');

-- a2 is a company1 member outside Site A. The context class is valid, so a null can only come from the
-- named version or run; the last label in each list is the control a2 can see.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is((select string_agg(v.label || '=' || coalesce(public.submission_data_class('public', null, array[v.id]), 'null'),
                             ' ' order by v.label)
             from public.set_tenant_scope('11111111-1111-4111-8111-111111111111')
            cross join (values
              ('company2', '72000000-0000-4000-8000-000000000001'::uuid),
              ('missing', 'd3020000-0000-4000-8000-0000000001ff'::uuid),
              ('site-a', '71000000-0000-4000-8000-000000000002'::uuid),
              ('visible', '71000000-0000-4000-8000-000000000001'::uuid)) as v(label, id)),
  'company2=null missing=null site-a=null visible=public',
  '107 another tenant''s version, another project''s and one that does not exist all give null, so they cannot be told apart');
select is((select string_agg(r.label || '=' || coalesce(public.submission_data_class('public', r.id, '{}'::uuid[]), 'null'),
                             ' ' order by r.label)
             from public.set_tenant_scope('11111111-1111-4111-8111-111111111111')
            cross join (values
              ('colleague', (select id from fx_runs where name = 'cls_internal')),
              ('company2', (select id from fx_runs where name = 'cls_b1')),
              ('missing', 'd3020000-0000-4000-8000-0000000001ff'::uuid),
              ('own', (select id from fx_runs where name = 'cls_a2'))) as r(label, id)),
  'colleague=null company2=null missing=null own=internal',
  '108 a colleague''s run, another tenant''s and one that does not exist all give null too');
reset role;

-- ---------------------------------------------------------------- 109-113 access lost after the answer (T-302)
-- The answer was readable when it was given. The save checks again.
select pg_temp.make_run('a4_left', '00000000-0000-4000-8000-0000000000a4',
  array['71000000-0000-4000-8000-000000000002'::uuid], p_data_class => 'client_confidential');
select pg_temp.make_run('a1_later', '00000000-0000-4000-8000-0000000000a1',
  array['71000000-0000-4000-8000-000000000001'::uuid]);
create temp table later_saves (step text primary key, result text);
grant select, insert on later_saves to authenticated;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into later_saves values ('a4 before', pg_temp.try_submit_reason('51000000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000002'::uuid], (select id from fx_runs where name = 'a4_left')));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into later_saves values ('a1 before', pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000001'::uuid], (select id from fx_runs where name = 'a1_later')));
reset role;
select is((select string_agg(step || '=' || result, ' ' order by step) from later_saves), 'a1 before=ok a4 before=ok',
  '109 control: while the cited source can be read, both answers can be saved');

delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a4';
create temp table later_count as select count(*) as n from public.knowledge_submissions;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.try_submit_reason('51000000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000002'::uuid], (select id from fx_runs where name = 'a4_left')), '42501',
  '110 after leaving Site A, a member cannot save their own Site A answer into the project');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000002'::uuid], (select id from fx_runs where name = 'a4_left')), '42501',
  '111 …nor into a tenant-wide collection, which they can still write to');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000001', 'synthetic');
select is(pg_temp.try_submit_reason('d3020000-0000-4000-8000-000000000002',
  array['71000000-0000-4000-8000-000000000001'::uuid], (select id from fx_runs where name = 'a1_later')), '42501',
  '112 after revoke_source_v1, an answer that cites the source cannot be saved');
reset role;
select is((select count(*) from public.knowledge_submissions), (select n from later_count),
  '113 …and none of the refusals left a submission with a broken citation');

select * from finish();
rollback;
