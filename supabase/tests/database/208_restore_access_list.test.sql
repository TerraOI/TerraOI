-- T-404 (#1073): what was taken away after a backup is taken away again from the restored copy. pgTAP slot `208`.
--
-- A restore is played inside one database: the changes are made, the list is exported, and everything but the
-- list is undone. What is left is the database as it was at the backup. The rehearsal on staging stays owed (#396).
begin;
create extension if not exists pgtap with schema extensions;

select plan(38);

-- ---------------------------------------------------------------- fixtures: a row for every kind of access
insert into toi_identity.sessions (session_key, user_id, host, expires_at, key_version, access_token_ciphertext, refresh_token_ciphertext, token_expires_at) values
  (repeat('a', 43), '00000000-0000-4000-8000-0000000000a4', 'company2.terraoi.app', now() + interval '1 hour', 'v1', 'v1.' || repeat('A', 16) || '.' || repeat('B', 24), 'v1.' || repeat('A', 16) || '.' || repeat('B', 24), now() + interval '1 hour');
update public.profiles set is_platform_admin = true where id = '00000000-0000-4000-8000-0000000000a4';
insert into public.tenant_invitations (id, organisation_id, email, role_id, status, invited_by, expires_at)
select '20800000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'invited208@company1.test', r.id, 'pending',
       '00000000-0000-4000-8000-0000000000a1', now() + interval '1 day'
  from public.organisation_roles r where r.organisation_id = '11111111-1111-4111-8111-111111111111' and r.key = 'contributor';
insert into public.tenant_entra_issuers (organisation_id, issuer_tenant_id) values
  ('11111111-1111-4111-8111-111111111111', '20800000-0000-4000-8000-000000000002');
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', '41000000-0000-4000-8000-000000000002');
insert into job_api.worker_credentials (id, label, token_hash, executor, organisations) values
  ('20800000-0000-4000-8000-000000000003', 'syn-208-one', repeat('1', 64), 'cloud_worker', array['11111111-1111-4111-8111-111111111111'::uuid]),
  ('20800000-0000-4000-8000-000000000004', 'syn-208-two', repeat('2', 64), 'cloud_worker', array['11111111-1111-4111-8111-111111111111'::uuid, '22222222-2222-4222-8222-222222222222'::uuid]);
insert into public.model_providers (provider_key, capability_tier, cost_rank, max_cleared_class, clearance_revision, enabled) values
  ('local_box', 'medium', 1, 'client_confidential', 1, true) on conflict (provider_key) do nothing;
insert into public.expert_definitions (
  expert_key, version, service_key, instruction_template_version, retrieval_profile_version, tool_keys, workflow_keys,
  answer_schema_version, evaluation_set_version, risk_class, prompt_template_id, prompt_template_version, model_chains,
  embedding_index_key, limits, clarification_policy, refusal_templates, min_verifier_tier, status)
select 'uav-208', '1.0.0', 'uav-compliance', instruction_template_version, retrieval_profile_version, tool_keys, workflow_keys,
       answer_schema_version, evaluation_set_version, risk_class, prompt_template_id, prompt_template_version, model_chains,
       embedding_index_key, limits, clarification_policy, refusal_templates, min_verifier_tier, 'published'
  from public.expert_definitions where service_key = 'uav-compliance' order by expert_key, version limit 1;
insert into public.tenant_services (organisation_id, service_key) values ('11111111-1111-4111-8111-111111111111', 'uav-compliance')
  on conflict (organisation_id, service_key) do nothing;
insert into public.tenant_experts (organisation_id, service_key, expert_key, expert_version, collection_bindings) values
  ('11111111-1111-4111-8111-111111111111', 'uav-compliance', 'uav-208', '1.0.0', array['51000000-0000-4000-8000-000000000001'::uuid]);
-- d1 belongs to nobody at the backup. What is erased carries erase208.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at) values
  ('20800000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-000000000000', 'authenticated', 'authenticated', 'erase208@company1.test', now(), now());
insert into public.profiles (id, email, display_name) values ('20800000-0000-4000-8000-0000000000d1', 'erase208@company1.test', 'Erase208 Person');
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('20800000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-208'),
  ('20800000-0000-4000-8000-000000000012', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', 'uav-208');
insert into public.messages (organisation_id, conversation_id, role, body_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', '20800000-0000-4000-8000-000000000011', 'user', 'erase208 question', 'public');
insert into storage.objects (bucket_id, name)
  select 'knowledge', object_ref from public.source_versions where id = '71000000-0000-4000-8000-000000000001';

create function pg_temp.as_admin(p_sql text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  execute p_sql;
  perform set_config('request.jwt.claim.sub', '', true);
end;
$$;
-- The list as it is after these changes, which are then undone.
create function pg_temp.list_after(p_sql text) returns jsonb language plpgsql as $$
declare
  v_list jsonb;
begin
  begin
    execute p_sql;
    v_list := toi_control.export_access_list_v1();
    raise exception 'undo' using errcode = 'TT208';
  exception when sqlstate 'TT208' then
    return v_list;
  end;
end;
$$;
create function pg_temp.grants() returns text[] language sql as $$
  select coalesce(array_agg(concat_ws(' ', o_kind, coalesce(o_organisation_id::text, '-'), o_key)), '{}') from toi_control.access_grants_v1()
$$;
create function pg_temp.kinds(p_lines text[]) returns text language sql as $$
  select coalesce(string_agg(distinct split_part(l, ' ', 1), ' ' order by split_part(l, ' ', 1)), '-') from unnest(p_lines) l
$$;
create function pg_temp.open_items(p_list jsonb) returns text language sql as $$
  select coalesce(string_agg(distinct o_kind, ' ' order by o_kind), '-') from toi_control.access_list_open_v1(p_list)
$$;
create function pg_temp.apply(p_list jsonb, p_operator text default 'synthetic operator') returns text language plpgsql as $$
declare
  v_out text;
begin
  select coalesce(string_agg(distinct o_kind, ' ' order by o_kind), '-') into v_out from toi_control.apply_access_list_v1(p_list, p_operator);
  return v_out;
exception when others then
  return sqlstate;
end;
$$;
-- One change after the backup: what is open in the copy, what is open after the list is applied, and which other
-- access the copy lost with it. The last one is '-' when only the listed access was taken away.
create function pg_temp.replayed(p_sql text) returns text language plpgsql as $$
declare
  v_list jsonb := pg_temp.list_after(p_sql);
  v_before text[] := pg_temp.grants();
  v_listed text[] := array(select jsonb_array_elements_text(v_list -> 'grants'));
  v_out text;
begin
  begin
    v_out := pg_temp.open_items(v_list) || ' / ' || pg_temp.apply(v_list) || ' / ';
    v_out := v_out || pg_temp.kinds(array(select unnest(v_before) intersect select unnest(v_listed) except select unnest(pg_temp.grants())));
    raise exception 'undo' using errcode = 'TT208';
  exception when sqlstate 'TT208' then
    return v_out;
  end;
end;
$$;

-- ---------------------------------------------------------------- 1-3 the list itself
select is(pg_temp.kinds(pg_temp.grants()),
  'class domain entra_issuer expert expert_collection expert_release expert_switch invitation member open_project operator permission project project_member provider role service sign_in source source_project tenant worker',
  '1 the fixtures have a row of every kind of access');
select is(pg_temp.replayed('select 1'), '- / - / -', '2 with nothing changed after the backup, nothing is taken away');
select ok(toi_control.export_access_list_v1()::text !~* '@|erase208|company|survey|synthetic',
  '3 the list holds no name, no address and no text');

-- ---------------------------------------------------------------- 4-27 each way to take access away
create temporary table t_change (n integer primary key, what text, change text, want text) on commit drop;
insert into t_change values
  (4, 'an organisation is suspended', $$select toi_control.suspend_tenant_v1('22222222-2222-4222-8222-222222222222', 'Synthetic', 'synthetic')$$, 'tenant / - / -'),
  (5, 'a host is switched off', $$update public.tenant_domains set status = 'suspended' where host = 'company2.terraoi.app'$$, 'domain / - / -'),
  (6, 'an operator loses the platform rights', $$update public.profiles set is_platform_admin = false$$, 'operator / - / -'),
  (7, 'a member is deactivated', $$update public.organisation_memberships set status = 'suspended' where user_id = '00000000-0000-4000-8000-0000000000a2'$$, 'member / - / -'),
  (8, 'a membership is deleted', $$delete from public.organisation_memberships where user_id = '00000000-0000-4000-8000-0000000000a2'$$, 'member role / - / -'),
  (9, 'a role is revoked', $$select pg_temp.as_admin('select public.revoke_membership_role_v1(''11111111-1111-4111-8111-111111111111'', ''00000000-0000-4000-8000-0000000000a2'', ''31000000-0000-4000-8000-000000000004'')')$$, 'role / - / -'),
  (10, 'a permission is lowered', $$update public.role_permissions set level = 'read' where area = 'knowledge.admin'$$, 'permission / - / -'),
  (11, 'a permission is deleted', $$delete from public.role_permissions where area = 'knowledge.admin'$$, 'permission / - / -'),
  (12, 'an invitation is withdrawn', $$update public.tenant_invitations set status = 'revoked'$$, 'invitation / - / -'),
  (13, 'a Microsoft directory is removed', $$delete from public.tenant_entra_issuers$$, 'entra_issuer / - / -'),
  (14, 'a project is archived', $$update public.projects set status = 'archived' where key = 'site-a'$$, 'project / - / -'),
  (15, 'an open project is closed', $$update public.projects set visibility = 'project' where key = 'field-notes'$$, 'open_project / - / -'),
  (16, 'a project member is removed', $$select pg_temp.as_admin('select public.remove_project_member_v1(''11111111-1111-4111-8111-111111111111'', ''41000000-0000-4000-8000-000000000001'', ''00000000-0000-4000-8000-0000000000a4'')')$$, 'project_member / - / -'),
  (17, 'a source is revoked', $$select pg_temp.as_admin('select public.revoke_source_v1(''11111111-1111-4111-8111-111111111111'', ''61000000-0000-4000-8000-000000000001'', ''Synthetic'')')$$, 'source / - / -'),
  (18, 'a source is taken out of a project', $$delete from public.source_acl_bindings$$, 'source_project / - / -'),
  (19, 'a data class is raised', $$select pg_temp.as_admin('select public.review_reclass_v1(''11111111-1111-4111-8111-111111111111'', ''51000000-0000-4000-8000-000000000001'', ''internal'')')$$, 'class / - / -'),
  (20, 'a worker credential is revoked', $$update job_api.worker_credentials set revoked_at = now() where label = 'syn-208-one'$$, 'worker / - / -'),
  (21, 'a worker loses one of two organisations', $$update job_api.worker_credentials set organisations = array['22222222-2222-4222-8222-222222222222'::uuid] where label = 'syn-208-two'$$, 'worker / - / -'),
  (22, 'a service goes, with its expert and what that expert reads', $$update public.tenant_experts set enabled = false, collection_bindings = '{}'; update public.tenant_services set enabled = false$$, 'expert expert_collection service / - / -'),
  (23, 'an expert loses a collection', $$update public.tenant_experts set collection_bindings = '{}'$$, 'expert_collection / - / -'),
  (24, 'an expert release is withdrawn', $$update public.expert_definitions set status = 'withdrawn' where expert_key = 'uav-208'$$, 'expert_release / - / -'),
  (25, 'an expert is stopped for everybody', $$select toi_control.set_lifecycle_switch_v1('expert', null, 'uav-208', 'off', 'Synthetic', 'synthetic')$$, 'expert_switch / - / -'),
  -- A provider that is cleared for less is stopped altogether: the owner sets the class again.
  (26, 'a provider is cleared for less', $$update public.model_providers set max_cleared_class = 'public', clearance_revision = clearance_revision + 1$$, 'provider / - / provider'),
  (27, 'a sign-in is deleted in the dashboard', $$delete from auth.users where id = '20800000-0000-4000-8000-0000000000d1'$$, 'sign_in / - / -');
select is(pg_temp.replayed(change), want, n || ' ' || what) from t_change order by n;

-- ---------------------------------------------------------------- 28-33 erasures, with everything else at once
create temporary table t_list on commit drop as select pg_temp.list_after($change$
  select toi_control.erase_conversation_v1('11111111-1111-4111-8111-111111111111', '20800000-0000-4000-8000-000000000011', 'person', 'synthetic');
  select toi_control.erase_document_v1('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000001', 'legal', 'synthetic');
  -- a1 is the only admin of company1 at the backup. d1 takes over, and then a1 is erased.
  insert into public.organisation_memberships (id, organisation_id, user_id, status) values ('20800000-0000-4000-8000-0000000000d2', '11111111-1111-4111-8111-111111111111', '20800000-0000-4000-8000-0000000000d1', 'active');
  insert into public.membership_roles (organisation_id, membership_id, role_id) values ('11111111-1111-4111-8111-111111111111', '20800000-0000-4000-8000-0000000000d2', '31000000-0000-4000-8000-000000000002');
  select toi_control.erase_person_v1('11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a1', 'person', 'synthetic');
  delete from public.membership_roles where membership_id in (select id from public.organisation_memberships where user_id = '00000000-0000-4000-8000-0000000000a2');
$change$) as list;
select is(pg_temp.open_items((select list from t_list)),
  'erase_conversation erase_document erase_person member project_member role sign_in source', '28 the copy shows what has to go again');
select is(pg_temp.apply((select list from t_list)), 'erase_document',
  '29 all of it goes, and the document stays open while its file is there');
select is(
  concat_ws(' ', (select count(*) from public.messages where body_text like '%erase208%'),
    (select lifecycle_state from public.knowledge_sources where id = '61000000-0000-4000-8000-000000000001'),
    (select count(*) from public.knowledge_chunks where source_version_id = '71000000-0000-4000-8000-000000000001'),
    (select count(*) from auth.users where id = '00000000-0000-4000-8000-0000000000a1'),
    (select count(*) from public.conversations where id = '20800000-0000-4000-8000-000000000012')),
  '0 deleted 0 0 1', '30 the text, the passages and the sign-in are gone; the other conversation is not');
select is((select string_agg(kind || ' ' || reason || ' ' || requested_by, ', ' order by kind) from toi_control.erasures),
  'conversation person synthetic operator, document legal synthetic operator, person person synthetic operator',
  '31 each erasure has a record in the copy, with its reason');
select is((select count(*)::integer from toi_identity.sessions), 0, '32 nobody is signed in any more');
-- Hosted Supabase refuses a direct delete of the row unless this setting is on.
select set_config('storage.allow_delete_query', 'true', true);
delete from storage.objects where bucket_id = 'knowledge';
select is(pg_temp.apply((select list from t_list)) || ' ' || pg_temp.apply((select list from t_list)), '- -',
  '33 once the file is deleted a second run closes the document, and a third one changes nothing');

-- ---------------------------------------------------------------- 34 an erased organisation
select is(pg_temp.replayed($$select toi_control.suspend_tenant_v1('22222222-2222-4222-8222-222222222222', 'Synthetic', 'synthetic');
                             select toi_control.erase_organisation_v1('22222222-2222-4222-8222-222222222222', 'company2', 'tenant', 'synthetic')$$),
  'class domain erase_organisation member open_project permission project project_member role sign_in source tenant worker / - / -',
  '34 an organisation that was erased after the backup is erased again, and company1 stays as it is');

-- ---------------------------------------------------------------- 35-37 refusals
select is(concat_ws(' ', pg_temp.apply(null), pg_temp.apply('{}'), pg_temp.apply('{"version":1,"exportedAt":"2026-01-01","grants":[],"erasures":[]}'),
    pg_temp.apply(toi_control.export_access_list_v1(), ' ')),
  '22023 22023 22023 22023', '35 no list, a damaged one, the list of another database and a missing operator are refused');
select is(pg_temp.apply(jsonb_set(toi_control.export_access_list_v1(), '{exportedAt}', to_jsonb(now() - interval '1 day'))),
  '55000', '36 so is an old list on a database that was used since');
select is_empty($$
  select r.role || ' ' || p.proname
    from pg_proc p cross join unnest(array['anon', 'authenticated', 'service_role', 'toi_control_plane']) as r(role)
   where p.pronamespace = 'toi_control'::regnamespace
     and p.proname in ('access_grants_v1', 'export_access_list_v1', 'access_list_open_v1', 'apply_access_list_v1')
     and has_function_privilege(r.role, p.oid, 'EXECUTE')
$$, '37 only the database owner can call any of it');

-- ---------------------------------------------------------------- 38 a new table
-- A table that can switch something on or off is read by access_grants_v1, or it is here because it gives nobody
-- access. A new one fails this test until somebody has decided which. tenant_provider_policy narrows what a
-- provider may get, and nothing writes it yet: the runbook has the owner compare it.
select is(
  (select string_agg(distinct c.oid::regclass::text, ' ' order by c.oid::regclass::text)
     from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid
    where c.relkind in ('r', 'p') and not a.attisdropped
      and n.nspname in ('public', 'toi_control', 'toi_identity', 'job_api', 'gateway_config', 'intake', 'budget_ledger')
      and (a.attname in ('status', 'state', 'enabled', 'level', 'visibility', 'lifecycle_state', 'revoked_at', 'max_cleared_class', 'organisations')
           or c.relname ~ '(member|role|binding|polic|issuer|credential|grant|permission)')
      and position(n.nspname || '.' || c.relname || ' ' in (select p.prosrc from pg_proc p where p.oid = 'toi_control.access_grants_v1()'::regprocedure)) = 0),
  'agent_runs budget_reservations conversations embedding_indexes eval_cases eval_runs form_submissions form_templates ingestion_jobs intake.pilot_inquiries knowledge_submissions knowledge_upload_sessions organisation_roles prompt_templates provider_health service_definitions source_versions tenant_provider_policy toi_control.lifecycle_switch_flips toi_identity.sessions',
  '38 every other table that can be switched gives nobody access');

select * from finish();
rollback;
