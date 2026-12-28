-- T-407 (#687): the owner erases one person from one organization. Slot 194.
-- The name, the address and every private text of the person carry erase194. What the company keeps
-- carries keep194. pg_temp.tables_with() reads every table of our schemas.
begin;
create extension if not exists pgtap with schema extensions;

select plan(47);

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
    execute format('select exists (select 1 from %s t where t::text ilike %L)', v_table, '%' || p_mark || '%')
      into v_hit;
    if v_hit then v_found := v_found || v_table::text; end if;
  end loop;
  return array_to_string(v_found, ' ');
end;
$$;
create function pg_temp.erase(p_org uuid, p_user uuid) returns boolean language sql as $$
  select o_sign_in_erased from toi_control.erase_person_v1(p_org, p_user, 'person', 'synthetic operator')
$$;

-- d1 belongs to company1 only. d2 belongs to company1, as its second admin, and to company2.
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
    created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
select ('19400000-0000-4000-8000-0000000000d' || n)::uuid, '00000000-0000-4000-8000-000000000000', 'authenticated', 'authenticated',
       'erase194-' || n || '@company1.test', extensions.crypt('local-seed-only', extensions.gen_salt('bf', 4)), now(), now(), now(),
       '{"provider":"email","providers":["email"]}', '{"name":"Erase194 Person"}'
  from generate_series(1, 2) n;
insert into public.profiles (id, email, display_name) values
  ('19400000-0000-4000-8000-0000000000d1', 'erase194-1@company1.test', 'Erase194 Person'),
  ('19400000-0000-4000-8000-0000000000d2', 'erase194-2@company1.test', 'Two194 Companies');
insert into public.organisation_memberships (id, organisation_id, user_id, status) values
  ('19400000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1', 'active'),
  ('19400000-0000-4000-8000-0000000000e2', '11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d2', 'active'),
  ('19400000-0000-4000-8000-0000000000e3', '22222222-2222-4222-8222-222222222222', '19400000-0000-4000-8000-0000000000d2', 'active');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select r.organisation_id, v.membership_id, r.id
  from public.organisation_roles r join (values
    ('contributor', '19400000-0000-4000-8000-0000000000e1'::uuid),
    ('admin', '19400000-0000-4000-8000-0000000000e2'::uuid)) v (key, membership_id) on v.key = r.key
 where r.organisation_id = '11111111-1111-4111-8111-111111111111';
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001', '19400000-0000-4000-8000-0000000000d1');

insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('19400000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1', 'uav-doc-expert'),
  ('19400000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1', 'uav-doc-expert'),
  ('19400000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d2', 'uav-doc-expert'),
  ('19400000-0000-4000-8000-000000000004', '22222222-2222-4222-8222-222222222222', '19400000-0000-4000-8000-0000000000d2', 'gpr-doc-expert'),
  ('19400000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-doc-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key, status, data_class, policy_revision, answer_status, answer_json, completed_at) values
  ('19400000-0000-4000-8000-0000000000f1', '11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-000000000001', '19400000-0000-4000-8000-0000000000d1',
   'idem-194-1', 'uav-doc-expert', 'answered', 'public', 1, 'answered', '{"dataClass":"public","summary":"erase194 answer"}', now());
insert into public.messages (organisation_id, conversation_id, role, body_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-000000000001', 'user', 'erase194 question', 'public'),
  ('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-000000000003', 'user', 'two194 question', 'public'),
  ('22222222-2222-4222-8222-222222222222', '19400000-0000-4000-8000-000000000004', 'user', 'elsewhere194 question', 'public'),
  ('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-000000000005', 'user', 'keep194 question of a colleague', 'public');

-- d1's work for the company: an upload, an approved note, a submitted form, a review and a test case.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id)
select ('19400000-0000-4000-8000-0000000000a' || n)::uuid, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
       (array['upload', 'note', 'form_submission'])[n], '19400000-0000-4000-8000-0000000000d1' from generate_series(1, 3) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash, object_ref, state, parser_generation, body_text)
select ('19400000-0000-4000-8000-0000000000b' || n)::uuid, '11111111-1111-4111-8111-111111111111', ('19400000-0000-4000-8000-0000000000a' || n)::uuid,
       '51000000-0000-4000-8000-000000000001', 1, '19400000-0000-4000-8000-0000000000d1', 'public', repeat('b' || n, 32),
       'knowledge/synthetic/194-' || n, 'received', 'v1', 'keep194 document' from generate_series(1, 3) n;
insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, state, reviewed_at, reviewer_user_id, source_id, source_version_id) values
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '19400000-0000-4000-8000-0000000000d1', 'note', 'erase194 waiting', 'public', 'submitted', null, null, null, null),
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '19400000-0000-4000-8000-0000000000d1', 'note', 'erase194 withdrawn', 'public', 'withdrawn', now(), null, null, null),
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '19400000-0000-4000-8000-0000000000d1', 'note', 'keep194 approved', 'public', 'approved', now(), '00000000-0000-4000-8000-0000000000a1',
   '19400000-0000-4000-8000-0000000000a2', '19400000-0000-4000-8000-0000000000b2'),
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'note', 'keep194 of a colleague', 'public', 'submitted', null, null, null, null);
insert into public.form_submissions (organisation_id, template_id, template_version, created_by, state, values_json, body_text, source_id, source_version_id) values
  ('11111111-1111-4111-8111-111111111111', '80000000-0000-4000-8000-000000000001', 'v1', '19400000-0000-4000-8000-0000000000d1', 'draft', '{"weather_notes":"erase194 draft"}', null, null, null),
  ('11111111-1111-4111-8111-111111111111', '80000000-0000-4000-8000-000000000001', 'v1', '19400000-0000-4000-8000-0000000000d1', 'submitted', '{"weather_notes":"keep194"}', 'keep194 form',
   '19400000-0000-4000-8000-0000000000a3', '19400000-0000-4000-8000-0000000000b3');
insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id, reason) values
  ('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000001', 'reject', '19400000-0000-4000-8000-0000000000d1', 'keep194 reason');
insert into public.eval_cases (id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class, payload, created_by, drafted_by, drafted_on) values
  ('19400000-0000-4000-8000-000000000021', '11111111-1111-4111-8111-111111111111', 'E-194-1', 'uav-doc-expert', 'drafted', 'expert_written', 'answerable', 'keep194 case', 'public', '{}',
   '19400000-0000-4000-8000-0000000000d1', 'Erase194 Person', current_date);

insert into public.tenant_invitations (organisation_id, email, role_id, status, invited_by, expires_at)
select '11111111-1111-4111-8111-111111111111', v.email, r.id, v.status, v.invited_by, now()
  from public.organisation_roles r cross join (values
    ('erase194-1@company1.test', 'accepted', '00000000-0000-4000-8000-0000000000a1'::uuid),
    ('keep194@company1.test', 'pending', '19400000-0000-4000-8000-0000000000d1'::uuid)) v (email, status, invited_by)
 where r.organisation_id = '11111111-1111-4111-8111-111111111111' and r.key = 'contributor';
insert into toi_control.lifecycle_switch_flips (scope_kind, organisation_id, state, reason, actor_role, requested_by, activation_outcome, invited_email) values
  ('tenant', '11111111-1111-4111-8111-111111111111', 'on', 'synthetic', 'synthetic', 'synthetic operator', 'activated', 'erase194-1@company1.test');
insert into intake.pilot_inquiries (name, email, company, services, ip_hash) values
  ('Erase194 Person', 'erase194-1@company1.test', 'Company1', '{uav}', repeat('c', 64)),
  ('Keep194 Other', 'keep194-1@company1.test', 'Company1', '{uav}', repeat('d', 64));
-- Supabase has this table; a bare PostgreSQL does not.
do $$ begin
  if to_regclass('auth.audit_log_entries') is null then
    create table auth.audit_log_entries (id uuid primary key, payload json, created_at timestamptz);
  end if;
end $$;
insert into auth.audit_log_entries (id, payload, created_at) values
  ('19400000-0000-4000-8000-000000000031', '{"action":"login","actor_username":"erase194-1@company1.test"}', now()),
  ('19400000-0000-4000-8000-000000000032', '{"action":"logout","actor_id":"19400000-0000-4000-8000-0000000000d1"}', now()),
  ('19400000-0000-4000-8000-000000000033', '{"action":"login","actor_username":"not-erase194-1@company1.test"}', now());

-- A sign-in with a code or a link leaves its tokens here, with no key to the user.
do $$ begin
  if to_regclass('auth.flow_state') is null then
    create table auth.flow_state (id uuid primary key, user_id uuid, auth_code text, code_challenge_method text,
      code_challenge text, provider_type text, authentication_method text);
  end if;
end $$;
insert into auth.flow_state (id, user_id, auth_code, code_challenge_method, code_challenge, provider_type, authentication_method) values
  ('19400000-0000-4000-8000-000000000041', '19400000-0000-4000-8000-0000000000d1', 'synthetic-194-1', 's256', 'synthetic', 'email', 'magiclink'),
  ('19400000-0000-4000-8000-000000000042', '00000000-0000-4000-8000-0000000000a1', 'synthetic-194-2', 's256', 'synthetic', 'email', 'magiclink');

-- ---------------------------------------------------------------- 1-8 before, and refused calls
select is(pg_temp.tables_with('erase194-1') || ' / ' || pg_temp.tables_with('erase194 '),
  'intake.pilot_inquiries profiles tenant_invitations toi_control.lifecycle_switch_flips / intake.pilot_inquiries agent_runs eval_cases form_submissions knowledge_submissions messages profiles',
  '1 control: the address and the texts are found');
select is((select count(*)::integer from auth.audit_log_entries where id::text like '19400000-%'), 3, '2 control: the sign-in log has two lines of this person and one of another');
select is((select count(*)::integer from auth.flow_state where id::text like '19400000-%'), 2, '2b control: this person and an admin each have an open sign-in');
select throws_ok($$select * from toi_control.erase_person_v1('22222222-2222-4222-8222-222222222222', '19400000-0000-4000-8000-0000000000d1', 'person', 'synthetic operator')$$,
  'P0002', null, '3 an organization cannot erase someone who is not its member');
select throws_ok($$select * from toi_control.erase_person_v1('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1', 'erase194', 'synthetic operator')$$,
  '22023', null, '4 the reason is one of four words');
select throws_ok($$select * from toi_control.erase_person_v1('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1', 'person', ' ')$$,
  '22023', null, '5 the operator is required');
update public.organisation_memberships set status = 'suspended' where id = '19400000-0000-4000-8000-0000000000e2';
select throws_ok($$select * from toi_control.erase_person_v1('11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a1', 'person', 'synthetic operator')$$,
  '23514', null, '6 the last active admin cannot be erased');
update public.organisation_memberships set status = 'active' where id = '19400000-0000-4000-8000-0000000000e2';
select is((select count(*)::integer from toi_control.erasures), 0, '7 no refused call left a record');
select is((select count(*)::integer from public.organisation_memberships where user_id = '00000000-0000-4000-8000-0000000000a1'), 1, '8 or removed anyone');

-- ---------------------------------------------------------------- 9-30 a person of one organization
select is(pg_temp.erase('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1'), true, '9 the sign-in is erased');
select is((select count(*)::integer from auth.users where id = '19400000-0000-4000-8000-0000000000d1'), 0, '10 the user is gone from Supabase Auth');
select is(pg_temp.tables_with('erase194-1'), '', '11 no table holds the address');
select is(pg_temp.tables_with('erase194 '), '', '12 no table holds the name or a private text');
select is((select coalesce(email, '-') || coalesce(display_name, '-') from public.profiles where id = '19400000-0000-4000-8000-0000000000d1'), '--', '13 the profile is an id and nothing else');
select is((select count(*)::integer from public.conversations where user_id = '19400000-0000-4000-8000-0000000000d1'), 0, '14 no conversations');
select is((select count(*)::integer from public.agent_runs where requested_by = '19400000-0000-4000-8000-0000000000d1'), 0, '15 no runs');
select is((select count(*)::integer from public.organisation_memberships where user_id = '19400000-0000-4000-8000-0000000000d1')
        + (select count(*)::integer from public.project_memberships where user_id = '19400000-0000-4000-8000-0000000000d1')
        + (select count(*)::integer from public.membership_roles where membership_id = '19400000-0000-4000-8000-0000000000e1'), 0, '16 no membership, project or role');
select is((select string_agg(state, ' ') from public.knowledge_submissions where author_user_id = '19400000-0000-4000-8000-0000000000d1'), 'approved', '17 only the approved note stays');
select is((select string_agg(state, ' ') from public.form_submissions where created_by = '19400000-0000-4000-8000-0000000000d1'), 'submitted', '18 only the submitted form stays');
select is(pg_temp.tables_with('keep194'),
  'intake.pilot_inquiries eval_cases form_submissions knowledge_review_decisions knowledge_submissions messages source_versions tenant_invitations',
  '19 the company''s documents, reviews and other people''s data stay');
select is((select count(*)::integer from public.source_versions where uploaded_by = '19400000-0000-4000-8000-0000000000d1'), 3, '20 the documents still have an uploader, without a name');
select is((select reviewer_user_id::text from public.knowledge_review_decisions where reason = 'keep194 reason'), '19400000-0000-4000-8000-0000000000d1', '21 and the review its reviewer');
select is((select question || '|' || drafted_by from public.eval_cases where id = '19400000-0000-4000-8000-000000000021'), 'keep194 case|Erased person', '22 the test case stays, without the name');
select is((select invited_email from toi_control.lifecycle_switch_flips where activation_outcome = 'activated' and organisation_id = '11111111-1111-4111-8111-111111111111' and reason = 'synthetic'),
  'erased@erased.invalid', '23 the activation history stays, without the address');
select is((select string_agg(right(id::text, 2), ' ') from auth.audit_log_entries where id::text like '19400000-%'), '33', '24 the sign-in log loses this person''s lines, and nobody else''s');
select is((select string_agg(right(id::text, 2), ' ') from auth.flow_state where id::text like '19400000-%'), '42', '24b and their sign-in tokens go, and nobody else''s');
select is((select count(*)::integer from public.messages where body_text = 'keep194 question of a colleague'), 1, '25 a colleague''s conversation stays');
select is((select string_agg(kind || ':' || reason, ' ' order by kind, id) from toi_control.erasures), 'conversation:person conversation:person person:person', '26 one record for each conversation and one for the person');
select is((select counts from toi_control.erasures where kind = 'person'),
  '{"conversations":2,"unapprovedNotes":2,"formDrafts":1,"invitations":1,"documentsKept":3}'::jsonb, '27 with numbers only');
select is(pg_temp.erase('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1'), true, '28 a repeated call answers the same');
select is((select count(*)::integer from toi_control.erasures where kind = 'person'), 1, '29 and adds no record');
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('19400000-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1', 'uav-doc-expert');
create temp table t_again as select pg_temp.erase('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d1') as answer;
select is((select answer::text from t_again)
       || (select count(*) from toi_control.erasures where kind = 'person')::text
       || (select count(*) from public.conversations where user_id = '19400000-0000-4000-8000-0000000000d1')::text, 'true20', '30 a conversation that was being saved meanwhile goes with the next call');

-- ---------------------------------------------------------------- 31-38 a person of two organizations
select is(pg_temp.erase('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d2'), false, '31 one of two admins can be erased; the sign-in stays while another organization has this person');
select is(pg_temp.tables_with('two194 question'), '', '32 the conversation in the first organization is gone');
select is(pg_temp.tables_with('elsewhere194'), 'messages', '33 the one in the other organization stays');
select is((select email || '|' || display_name from public.profiles where id = '19400000-0000-4000-8000-0000000000d2'), 'erase194-2@company1.test|Two194 Companies', '34 and so do the name and address');
select is((select string_agg(organisation_id::text, ' ') from public.organisation_memberships where user_id = '19400000-0000-4000-8000-0000000000d2'), '22222222-2222-4222-8222-222222222222', '35 only the other membership is left');
select is(pg_temp.erase('22222222-2222-4222-8222-222222222222', '19400000-0000-4000-8000-0000000000d2'), true, '36 the last organization erases the sign-in too');
select is(pg_temp.tables_with('erase194') || pg_temp.tables_with('two194') || pg_temp.tables_with('elsewhere194'), '', '37 then nothing is left');
select is((select count(*)::integer from public.organisation_memberships where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000a1'), 1, '38 other members stay');

-- ---------------------------------------------------------------- 39-45 rights, and a sign-in deleted elsewhere
select is_empty($$
  select r.name from unnest(array['anon', 'authenticated', 'service_role', 'toi_control_plane', 'toi_job_api']) r(name)
   where has_function_privilege(r.name, 'toi_control.erase_person_v1(uuid, uuid, text, text)', 'execute')
      or has_function_privilege(r.name, 'toi_control.erase_sign_in_v1(uuid)', 'execute')$$, '39 only the database owner may erase');
select is_empty($$
  select r.name from unnest(array['anon', 'authenticated', 'service_role']) r(name)
   where has_function_privilege(r.name, 'public.profile_forgets_deleted_sign_in()', 'execute')$$, '40 no request role executes the trigger function');
select is_empty($$
  select r.name || ' ' || t.name || ' ' || p.name
    from unnest(array['anon', 'authenticated', 'service_role']) r(name)
   cross join unnest(array['profiles', 'knowledge_submissions', 'form_submissions']) t(name)
   cross join unnest(array['delete', 'truncate']) p(name)
   where has_table_privilege(r.name, 'public.' || t.name, p.name)$$, '41 no request role may delete these rows');
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at) values
  ('19400000-0000-4000-8000-0000000000d3', '00000000-0000-4000-8000-000000000000', 'authenticated', 'authenticated', 'erase194-3@company1.test', now(), now());
insert into public.profiles (id, email, display_name, is_platform_admin) values ('19400000-0000-4000-8000-0000000000d3', 'erase194-3@company1.test', 'Erase194 Third', true);
insert into public.organisation_memberships (organisation_id, user_id, status) values
  ('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d3', 'active');
delete from auth.users where id = '19400000-0000-4000-8000-0000000000d3';
select is(pg_temp.tables_with('erase194'), '', '42 a user deleted in the dashboard leaves no name or address in the profile');
select is((select is_platform_admin from public.profiles where id = '19400000-0000-4000-8000-0000000000d3'), false, '43 and no admin flag');
select is(pg_temp.erase('11111111-1111-4111-8111-111111111111', '19400000-0000-4000-8000-0000000000d3'), true, '44 and can still be erased from the organization');
select is((select count(*)::integer from public.organisation_memberships where user_id = '19400000-0000-4000-8000-0000000000d3'), 0, '45 which removes the membership');

select * from finish();
rollback;
