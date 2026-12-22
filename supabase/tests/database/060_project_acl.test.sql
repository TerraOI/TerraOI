-- T-214 PR-1: `source_acl_bindings`, audience predicates and `authorize_source_access_v1`.
-- Migration: supabase/migrations/20261124140000_project_acl.sql.
-- Fixtures: merged seed (Site A project 410…001, site source 610…002 / chunk 81…0004, user …a1 on Site A,
-- …a2 company1 not on Site A, …a3 suspended in company1, …b1 company2). 43-48 cover search, every purpose
-- and the history read after a project membership is removed. 49-58 cover the vector lane and saved answers
-- after a project is archived and after a source is unbound (T-214 failure box). 59-62 pin citation and
-- history to the one shared decision, public.source_is_readable (T-214 box 3). Citation-open and staging evidence are
-- deferred (T-104 / T-203).
begin;
create extension if not exists pgtap with schema extensions;

select plan(62);

-- ---------------------------------------------------------------- helpers
create function pg_temp.try_scope(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.set_tenant_scope(p_organisation_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_authorize(p_organisation_id uuid, p_source_id uuid, p_purpose text) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_result boolean;
begin
  begin
    v_result := public.authorize_source_access_v1(p_organisation_id, p_source_id, p_purpose);
    return case when v_result then 'true' else 'false' end;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_search_rows(p_organisation_id uuid, p_query text) returns integer
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  return (select count(*)::int
            from public.search_corpus_v1(p_organisation_id, array[]::text[], null, null,
                   p_query, null, null, null, null, 10)
           where o_evidence_kind = 'chunk'
             and o_chunk_id = '81000000-0000-4000-8000-000000000004');
end;
$fn$;

-- The history (resume) read as the caller sees it: chat_get_run_v1's `withheld` flag and whether the
-- stored answer came back, as 'true|no-answer' or 'false|answer'. An error comes back as its SQLSTATE.
create function pg_temp.try_run_withheld(p_organisation_id uuid, p_run_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_run jsonb;
begin
  begin
    v_run := public.chat_get_run_v1(p_organisation_id, p_run_id);
    return coalesce(v_run->>'withheld', 'null') || '|'
      || case when coalesce(v_run->'answer', 'null'::jsonb) = 'null'::jsonb
              then 'no-answer' else 'answer' end;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.rev_of(p_organisation_id uuid) returns bigint
language sql security invoker as $$
  select policy_revision from public.organisations where id = p_organisation_id;
$$;

create function pg_temp.try_owner_sql(p_sql text) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin
  begin
    execute p_sql;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- Void wrapper: bare `select try_owner_sql(...)` returns the literal `ok`, which prove reads as TAP.
create function pg_temp.owner_sql(p_sql text) returns void
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin
  perform pg_temp.try_owner_sql(p_sql);
end;
$fn$;

-- Temp tables must be writable under `set local role authenticated` (041/045 idiom): either create
-- them as that role, or grant INSERT/SELECT. Grants keep owner-side DO blocks able to fill t_out.
create temp table t_out (case_name text, result text);
create temp table t_count (case_name text, n int);
grant insert, select on t_out to authenticated;
grant insert, select on t_count to authenticated;

-- ---------------------------------------------------------------- fixtures: extra project for dual-binding cases
select pg_temp.owner_sql(
  'insert into public.projects (id, organisation_id, key, name, visibility, status) values '
  || '(''43000000-0000-4000-8000-000000000001'', ''11111111-1111-4111-8111-111111111111'', '
  || '''bind-b'', ''Binding fixture B'', ''project'', ''active'') on conflict (id) do nothing');

-- ---------------------------------------------------------------- 1-6 Site A member vs non-member
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');

select is(public.source_is_readable('61000000-0000-4000-8000-000000000002'), true,
  '1 a Site A member can read the project-scoped site source (§6.2)');

select is(pg_temp.try_authorize('11111111-1111-4111-8111-111111111111',
         '61000000-0000-4000-8000-000000000002', 'retrieve'), 'true',
  '2 authorize_source_access_v1 agrees for retrieve (F08)');

insert into t_count values ('a1_grid', pg_temp.try_search_rows(
  '11111111-1111-4111-8111-111111111111', 'grid'));
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');

select is(public.source_is_readable('61000000-0000-4000-8000-000000000002'), false,
  '3 a company1 member outside Site A cannot read the site source');

select is(pg_temp.try_authorize('11111111-1111-4111-8111-111111111111',
         '61000000-0000-4000-8000-000000000002', 'cite'), 'false',
  '4 the same function withholds cite access without leaking existence (F08 minimal)');

insert into t_count values ('a2_grid', pg_temp.try_search_rows(
  '11111111-1111-4111-8111-111111111111', 'grid'));
reset role;

select is((select n from t_count where case_name = 'a1_grid'), 1,
  '5 search_corpus still returns the Site A chunk for the member');
select is((select n from t_count where case_name = 'a2_grid'), 0,
  '6 and returns zero evidence rows for the non-member on the same query');

-- ---------------------------------------------------------------- 7-9 cross-tenant and membership removal
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values ('b1_scope_c1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values ('b1_auth_c1', pg_temp.try_authorize('11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000000002', 'retrieve'));
select public.set_tenant_scope('22222222-2222-4222-8222-222222222222');
select is(public.source_is_readable('61000000-0000-4000-8000-000000000002'), false,
  '7 a company2 member never reads a company1 source under company2 scope');
reset role;

select is((select result from t_out where case_name = 'b1_scope_c1'), '28000',
  '8 set_tenant_scope refuses a foreign organisation for company2 (FAQ-0011)');
select is((select result from t_out where case_name = 'b1_auth_c1'), '28000',
  '9 and the authorize RPC inherits that refusal on the first statement');

-- A saved answer of …a1's that cites the Site A version 71…002 (setup only, as the migration owner, the
-- way 087's make_run seeds runs): conversation 06…001, completed run 06…002, one chunk evidence row.
insert into public.conversations (id, organisation_id, user_id, expert_key)
values ('06000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
        '00000000-0000-4000-8000-0000000000a1', 'uav-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key,
                               expert_key, status, data_class, policy_revision, answer_json, completed_at)
values ('06000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
        '06000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1',
        'idem-060-left-member', 'uav-expert', 'answered', 'client_confidential', 1,
        '{"summary":"Synthetic answer for 060.","claims":[],"unknowns":[]}'::jsonb, now());
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind,
                                       source_version_id, chunk_id, quoted_text, data_class)
values ('11111111-1111-4111-8111-111111111111', '06000000-0000-4000-8000-000000000002', 'claim-1',
        'chunk', '71000000-0000-4000-8000-000000000002', '81000000-0000-4000-8000-000000000004',
        'Synthetic quoted text for 060.', 'client_confidential');

-- remove Site A membership for a1 (setup only — not a counted assertion)
select pg_temp.owner_sql(
  'delete from public.project_memberships where project_id = '
  || '''41000000-0000-4000-8000-000000000001'' and user_id = '
  || '''00000000-0000-4000-8000-0000000000a1''');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is(pg_temp.try_authorize('11111111-1111-4111-8111-111111111111',
         '61000000-0000-4000-8000-000000000002', 'history'), 'false',
  '10 after project membership is removed, the next authorize call withholds (§6.2)');
-- 43-47: every other access path refuses on the same next request (T-214 box 2), and the history read agrees
-- with the shared decision (F08). 5 is the same search returning the chunk before the removal.
insert into t_count values ('removed_grid', pg_temp.try_search_rows(
  '11111111-1111-4111-8111-111111111111', 'grid'));
insert into t_out values ('removed_retrieve', pg_temp.try_authorize(
  '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', 'retrieve'));
insert into t_out values ('removed_cite', pg_temp.try_authorize(
  '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', 'cite'));
insert into t_out values ('removed_download', pg_temp.try_authorize(
  '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', 'download'));
insert into t_out values ('removed_history', pg_temp.try_run_withheld(
  '11111111-1111-4111-8111-111111111111', '06000000-0000-4000-8000-000000000002'));
reset role;

select is((select n from t_count where case_name = 'removed_grid'), 0,
  '43 after project membership is removed, search_corpus_v1 returns no evidence row for the Site A chunk (5 returned it)');
select is((select result from t_out where case_name = 'removed_retrieve'), 'false',
  '44 and authorize_source_access_v1 refuses retrieve');
select is((select result from t_out where case_name = 'removed_cite'), 'false',
  '45 …and cite');
select is((select result from t_out where case_name = 'removed_download'), 'false',
  '46 …and download');
select is((select result from t_out where case_name = 'removed_history'), 'true|no-answer',
  '47 and chat_get_run_v1 withholds the saved answer that cites Site A instead of replaying it (F17, F24)');

-- restore membership for later cases
select pg_temp.owner_sql(
  'insert into public.project_memberships (organisation_id, project_id, user_id) values '
  || '(''11111111-1111-4111-8111-111111111111'', ''41000000-0000-4000-8000-000000000001'', '
  || '''00000000-0000-4000-8000-0000000000a1'') on conflict (project_id, user_id) do nothing');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('restored_history', pg_temp.try_run_withheld(
  '11111111-1111-4111-8111-111111111111', '06000000-0000-4000-8000-000000000002'));
reset role;

select is((select result from t_out where case_name = 'restored_history'), 'false|answer',
  '48 control: once the membership is restored the same run returns its answer, so 47 is the membership decision, not a broken fixture');

-- ---------------------------------------------------------------- 11-12 dual binding audience
select pg_temp.owner_sql(
  'insert into public.source_acl_bindings (organisation_id, source_id, project_id) values '
  || '(''11111111-1111-4111-8111-111111111111'', ''61000000-0000-4000-8000-000000000001'', '
  || '''41000000-0000-4000-8000-000000000001''), '
  || '(''11111111-1111-4111-8111-111111111111'', ''61000000-0000-4000-8000-000000000001'', '
  || '''43000000-0000-4000-8000-000000000001'') on conflict (source_id, project_id) do nothing');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is(public.source_is_readable('61000000-0000-4000-8000-000000000001'), false,
  '11 a source bound to two projects stays invisible to a member of neither (bindings do not widen from a tenant-wide collection)');

-- membership insert as owner (definer); stay authenticated as …a2 for the follow-up read
select pg_temp.owner_sql(
  'insert into public.project_memberships (organisation_id, project_id, user_id) values '
  || '(''11111111-1111-4111-8111-111111111111'', ''43000000-0000-4000-8000-000000000001'', '
  || '''00000000-0000-4000-8000-0000000000a2'') on conflict (project_id, user_id) do nothing');

select is(public.source_is_readable('61000000-0000-4000-8000-000000000001'), true,
  '12 membership in one bound project is enough even when the collection is tenant-wide');
reset role;

-- ---------------------------------------------------------------- 13-14 archived project
select pg_temp.owner_sql(
  'update public.projects set status = ''archived'' where id = '
  || '''41000000-0000-4000-8000-000000000001''');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is(public.source_is_readable('61000000-0000-4000-8000-000000000002'), false,
  '13 archiving the collection''s project stops source readability');
insert into t_count values ('archived_grid', pg_temp.try_search_rows(
  '11111111-1111-4111-8111-111111111111', 'grid'));
reset role;

select is((select n from t_count where case_name = 'archived_grid'), 0,
  '14 and search returns zero evidence rows for the same query');

-- Archived project, the other two places that check `p.status = 'active'` (supervisor round 1 on #272,
-- B2): the shared access decision and collection_is_readable itself.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('archived_download', pg_temp.try_authorize(
  '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', 'download'));
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
insert into t_out values ('archived_collection',
  public.collection_is_readable('51000000-0000-4000-8000-000000000002')::text);
reset role;
select is((select result from t_out where case_name = 'archived_download'), 'false',
  '31 after the project is archived, authorize_source_access_v1 withholds download from its member');
select is((select result from t_out where case_name = 'archived_collection'), 'false',
  '32 and collection_is_readable is false for the archived project''s collection');

-- restore project for cleanliness
select pg_temp.owner_sql(
  'update public.projects set status = ''active'' where id = '
  || '''41000000-0000-4000-8000-000000000001''');

-- ---------------------------------------------------------------- 15-17 policy_revision on bindings
do $rev$
declare
  v_before bigint;
  v_mid bigint;
  v_before_delete bigint;
  v_after bigint;
begin
  v_before := pg_temp.rev_of('11111111-1111-4111-8111-111111111111');
  perform pg_temp.try_owner_sql(
    'insert into public.source_acl_bindings (organisation_id, source_id, project_id) values '
    || '(''11111111-1111-4111-8111-111111111111'', ''61000000-0000-4000-8000-000000000002'', '
    || '''41000000-0000-4000-8000-000000000002'') on conflict (source_id, project_id) do nothing');
  v_mid := pg_temp.rev_of('11111111-1111-4111-8111-111111111111');
  insert into t_out values ('rev_insert_delta', (v_mid - v_before)::text);
  perform pg_temp.try_owner_sql(
    'insert into public.source_acl_bindings (organisation_id, source_id, project_id) values '
    || '(''11111111-1111-4111-8111-111111111111'', ''61000000-0000-4000-8000-000000000002'', '
    || '''41000000-0000-4000-8000-000000000002'') on conflict (source_id, project_id) do nothing');
  insert into t_out values ('rev_noop_delta', (pg_temp.rev_of('11111111-1111-4111-8111-111111111111') - v_mid)::text);
  v_before_delete := pg_temp.rev_of('11111111-1111-4111-8111-111111111111');
  perform pg_temp.try_owner_sql(
    'delete from public.source_acl_bindings where source_id = '
    || '''61000000-0000-4000-8000-000000000002'' and project_id = '
    || '''41000000-0000-4000-8000-000000000002''');
  v_after := pg_temp.rev_of('11111111-1111-4111-8111-111111111111');
  insert into t_out values ('rev_delete_delta', (v_after - v_before_delete)::text);
end;
$rev$;

select is((select result::bigint from t_out where case_name = 'rev_insert_delta'), 1::bigint,
  '15 inserting a binding moves policy_revision by one (#98)');
select is((select result::bigint from t_out where case_name = 'rev_noop_delta'), 0::bigint,
  '16 a replayed binding insert is a no-op for policy_revision');
select is((select result::bigint from t_out where case_name = 'rev_delete_delta'), 1::bigint,
  '17 deleting a binding moves policy_revision by one (#98)');

-- ---------------------------------------------------------------- 33-35 bindings only narrow (#272 B1)
-- The Site A source is bound to project B. …a2 is a member of B (added at 12) but not of Site A. The
-- access decision and retrieval must give the same answer, and that answer is no: a binding cannot
-- admit someone outside the collection's project (F08: one decision for retrieve, cite, download).
select pg_temp.owner_sql(
  'insert into public.source_acl_bindings (organisation_id, source_id, project_id) values '
  || '(''11111111-1111-4111-8111-111111111111'', ''61000000-0000-4000-8000-000000000002'', '
  || '''43000000-0000-4000-8000-000000000001'') on conflict (source_id, project_id) do nothing');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('bound_b_retrieve', pg_temp.try_authorize(
  '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', 'retrieve'));
insert into t_out values ('bound_b_download', pg_temp.try_authorize(
  '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', 'download'));
insert into t_count values ('bound_b_grid', pg_temp.try_search_rows(
  '11111111-1111-4111-8111-111111111111', 'grid'));
reset role;
select is((select result from t_out where case_name = 'bound_b_retrieve'), 'false',
  '33 a member of a bound project outside the collection''s project is refused retrieve');
select is((select result from t_out where case_name = 'bound_b_download'), 'false',
  '34 …and download, the same answer');
select is((select n from t_count where case_name = 'bound_b_grid'), 0,
  '35 …and search_corpus_v1 returns no evidence row for that source either');

-- ---------------------------------------------------------------- 36-42 deactivated member (AGENTS.md §4.2)
-- …a3 is suspended in company1 (seed.sql). Give them a stale Site A project membership (setup only) so
-- the project audience would admit them and only is_active_member checks are left to refuse them.
-- 41 isolates one guard (source_is_readable's is_active_member). 39 is covered jointly: the binding
-- policy's EXISTS on public.projects runs under projects_scoped_read, which also requires
-- is_active_member, so each check masks the other and 39 fails only if both go. 42 pins the binding
-- policy's own conjunct in the catalog.
select pg_temp.owner_sql(
  'insert into public.project_memberships (organisation_id, project_id, user_id) values '
  || '(''11111111-1111-4111-8111-111111111111'', ''41000000-0000-4000-8000-000000000001'', '
  || '''00000000-0000-4000-8000-0000000000a3'') on conflict (project_id, user_id) do nothing');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values ('a3_scope_c1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values ('a3_auth_c1', pg_temp.try_authorize('11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000000002', 'retrieve'));
-- A scope an active member established in this transaction (037 #33 idiom): the scope GUC is not the
-- grant, so the binding policy and source_is_readable must still refuse the suspended member.
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
insert into t_count values ('a1_site_a_binding', (select count(*)::int from public.source_acl_bindings
  where source_id = '61000000-0000-4000-8000-000000000001'
    and project_id = '41000000-0000-4000-8000-000000000001'));
insert into t_out values ('a1_readable', public.source_is_readable('61000000-0000-4000-8000-000000000002')::text);
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_count values ('a3_site_a_binding', (select count(*)::int from public.source_acl_bindings
  where source_id = '61000000-0000-4000-8000-000000000001'
    and project_id = '41000000-0000-4000-8000-000000000001'));
insert into t_out values ('a3_readable', public.source_is_readable('61000000-0000-4000-8000-000000000002')::text);
reset role;

select is((select result from t_out where case_name = 'a3_scope_c1'), '28000',
  '36 a suspended company1 member cannot scope to company1 (§4.2, FAQ-0011)');
select is((select result from t_out where case_name = 'a3_auth_c1'), '28000',
  '37 and authorize_source_access_v1 refuses them on its first statement, even as a Site A project member');
select is((select n from t_count where case_name = 'a1_site_a_binding'), 1,
  '38 control: an active Site A member sees the Site A binding row under the company1 scope');
select is((select n from t_count where case_name = 'a3_site_a_binding'), 0,
  '39 the suspended member sees no source_acl_bindings row under that same scope (binding policy and nested projects_scoped_read jointly)');
select is((select result from t_out where case_name = 'a1_readable'), 'true',
  '40 control: the Site A source is readable to the active member at this point');
select is((select result from t_out where case_name = 'a3_readable'), 'false',
  '41 but source_is_readable is false for the suspended member under the same scope');
select ok(
  position('is_active_member(organisation_id)' in
    (select qual from pg_policies
      where schemaname = 'public' and tablename = 'source_acl_bindings'
        and policyname = 'source_acl_bindings_scoped_read')) > 0,
  '42 source_acl_bindings_scoped_read keeps its own is_active_member guard (39 alone cannot pin it)');

-- ---------------------------------------------------------------- 18-22 RPC shape and privileges
select is(p.provolatile::text, 'v',
  '18 authorize_source_access_v1 is volatile because set_tenant_scope is its first statement (FAQ-0011)')
  from pg_proc p
 where p.oid = 'public.authorize_source_access_v1(uuid, uuid, text)'::regprocedure;

select ok(
  position('perform public.set_tenant_scope(p_organisation_id);' in p.prosrc)
    between 1 and position('if v_arrived_scope' in p.prosrc),
  '19 set_tenant_scope is the first statement in the RPC body (FAQ-0011)')
  from pg_proc p
 where p.oid = 'public.authorize_source_access_v1(uuid, uuid, text)'::regprocedure;

select is(has_function_privilege('anon', 'public.authorize_source_access_v1(uuid, uuid, text)', 'execute'), false,
  '20 anon cannot execute authorize_source_access_v1');
select is(has_function_privilege('authenticated', 'public.authorize_source_access_v1(uuid, uuid, text)', 'execute'), true,
  '21 authenticated may execute authorize_source_access_v1');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('bad_purpose', pg_temp.try_authorize(
  '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', 'export'));
insert into t_out values ('b1_auth_c1_repeat', pg_temp.try_authorize(
  '22222222-2222-4222-8222-222222222222', '62000000-0000-4000-8000-000000000001', 'retrieve'));
reset role;

select is((select result from t_out where case_name = 'bad_purpose'), '22023',
  '22 an invalid purpose is refused with 22023');
select is((select result from t_out where case_name = 'b1_auth_c1_repeat'), '28000',
  '23 a company1 member cannot authorize through another tenant''s scope argument');

-- ---------------------------------------------------------------- 24-30 catalog pins
select ok(
  (select count(*)::int
     from pg_trigger t
     join pg_class c on c.oid = t.tgrelid
     join pg_proc p on p.oid = t.tgfoid
    where c.relname = 'source_acl_bindings'
      and p.proname = 'bump_policy_revision'
      and not t.tgisinternal) = 3,
  '24 source_acl_bindings carries insert/update/delete policy_revision triggers (#98)');

select is(has_function_privilege('authenticated', 'public.source_audience_allows(uuid)', 'execute'), false,
  '25 source_audience_allows stays an internal predicate (not on the allow-list)');

select ok(
  position('public.source_audience_allows(p_source_id)' in p.prosrc) > 0,
  '26 source_is_readable delegates project union to source_audience_allows')
  from pg_proc p
 where p.oid = 'public.source_is_readable(uuid)'::regprocedure;

select is(has_table_privilege('authenticated', 'public.source_acl_bindings', 'SELECT'), true,
  '27 authenticated may select bindings under RLS');
select is(has_table_privilege('authenticated', 'public.source_acl_bindings', 'INSERT'), false,
  '28 authenticated has no direct insert on bindings (§4.3)');
select is(has_table_privilege('authenticated', 'public.source_acl_bindings', 'UPDATE'), false,
  '29 authenticated has no direct update on bindings');
select is(has_table_privilege('authenticated', 'public.source_acl_bindings', 'DELETE'), false,
  '30 authenticated has no direct delete on bindings');

-- ---------------------------------------------------------------- 49-58 archived or unbound, already embedded and already cited
-- T-214 failure box: a source whose embedding exists, and which a saved answer cites, is refused once its
-- project is archived or it is unbound from the caller's project. …a1 is a member of Site A only. Two sources:
--   61…002 (chunk 81…004) sits in Site A's own collection; run 06…002 above cites it.
--   61…001 (chunk 81…003) sits in the tenant-wide collection, bound to Site A and to project B since 11;
--   run 06…003 below cites it. B stays bound throughout, so deleting the Site A binding narrows the audience.
-- The query text is in no chunk, so only the vector lane can return a row (037 #12).
create function pg_temp.spike_vector(p_at integer) returns text
language sql immutable as $fn$
  select '[' || string_agg(case when n = p_at then '1' else '0.001' end, ',' order by n) || ']'
    from generate_series(1, 1024) n;
$fn$;

-- Vector-lane rows for the two chunks, as 'Site A chunk|tenant-wide chunk'.
create function pg_temp.try_vector_pair() returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  return (select count(*) filter (where o_chunk_id = '81000000-0000-4000-8000-000000000004')::text || '|'
              || count(*) filter (where o_chunk_id = '81000000-0000-4000-8000-000000000003')::text
            from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
                   'quadrant', pg_temp.spike_vector(7)::extensions.vector,
                   '91000000-0000-4000-8000-000000000001', null, null, 10)
           where o_evidence_kind = 'chunk' and o_lane = 'vector');
end;
$fn$;

-- The two saved answers, in the same order: the run citing Site A, then the run citing the tenant-wide source.
create function pg_temp.try_run_pair() returns text
language sql security invoker set search_path = public, pg_temp as $fn$
  select pg_temp.try_run_withheld('11111111-1111-4111-8111-111111111111', '06000000-0000-4000-8000-000000000002')
    || ' ' || pg_temp.try_run_withheld('11111111-1111-4111-8111-111111111111', '06000000-0000-4000-8000-000000000003');
$fn$;

-- How many of the two embeddings exist, counted by the owner so RLS does not hide them.
create function pg_temp.embedding_pair_count() returns integer
language sql security invoker set search_path = public, pg_temp as $fn$
  select count(*)::int from public.chunk_embeddings
   where index_id = '91000000-0000-4000-8000-000000000001'
     and chunk_id in ('81000000-0000-4000-8000-000000000003', '81000000-0000-4000-8000-000000000004');
$fn$;

insert into public.chunk_embeddings (organisation_id, index_id, chunk_id, index_generation, embedding) values
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001',
   '81000000-0000-4000-8000-000000000004', 1, pg_temp.spike_vector(7)::extensions.vector),
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001',
   '81000000-0000-4000-8000-000000000003', 1, pg_temp.spike_vector(8)::extensions.vector);

insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key,
                               expert_key, status, data_class, policy_revision, answer_json, completed_at)
values ('06000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111',
        '06000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1',
        'idem-060-bound-source', 'uav-expert', 'answered', 'public', 1,
        '{"summary":"Synthetic answer for 060, bound source.","claims":[],"unknowns":[]}'::jsonb, now());
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind,
                                       source_version_id, chunk_id, quoted_text, data_class)
values ('11111111-1111-4111-8111-111111111111', '06000000-0000-4000-8000-000000000003', 'claim-1',
        'chunk', '71000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000003',
        'Synthetic quoted text for 060, bound source.', 'public');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('pins_before_vector', pg_temp.try_vector_pair());
insert into t_out values ('pins_before_runs', pg_temp.try_run_pair());
reset role;

select is((select result from t_out where case_name = 'pins_before_vector'), '1|1',
  '49 control: before the archive the vector lane returns both embedded chunks to the Site A member');
select is((select result from t_out where case_name = 'pins_before_runs'), 'false|answer false|answer',
  '50 control: and both saved answers that cite them come back');

-- Archive Site A. That closes its own collection, and the Site A binding on the tenant-wide source too.
update public.projects set status = 'archived' where id = '41000000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('pins_archived_vector', pg_temp.try_vector_pair());
insert into t_out values ('pins_archived_runs', pg_temp.try_run_pair());
reset role;

select is((select result from t_out where case_name = 'pins_archived_vector'), '0|0',
  '51 after the project is archived the same vector query returns neither chunk');
select is(pg_temp.embedding_pair_count(), 2,
  '52 though both embeddings still exist, so 51 is the access decision and not a missing vector');
select is((select result from t_out where case_name = 'pins_archived_runs'), 'true|no-answer true|no-answer',
  '53 and chat_get_run_v1 withholds both saved answers (F17, F24)');

update public.projects set status = 'active' where id = '41000000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('pins_restored_vector', pg_temp.try_vector_pair());
insert into t_out values ('pins_restored_runs', pg_temp.try_run_pair());
reset role;

select is((select result from t_out where case_name = 'pins_restored_vector'), '1|1',
  '54 control: with the project active again, and before the unbind, the vector lane returns both chunks');
select is((select result from t_out where case_name = 'pins_restored_runs'), 'false|answer false|answer',
  '55 control: and both saved answers come back');

-- Unbind the tenant-wide source from Site A; project B, which …a1 is not in, stays bound.
delete from public.source_acl_bindings
 where source_id = '61000000-0000-4000-8000-000000000001'
   and project_id = '41000000-0000-4000-8000-000000000001';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('pins_unbound_vector', pg_temp.try_vector_pair());
insert into t_out values ('pins_unbound_runs', pg_temp.try_run_pair());
reset role;

select is((select result from t_out where case_name = 'pins_unbound_vector'), '1|0',
  '56 after the unbind the vector lane drops the unbound source''s chunk and still returns the Site A one');
select is(pg_temp.embedding_pair_count(), 2,
  '57 though the unbound chunk''s embedding still exists');
select is((select result from t_out where case_name = 'pins_unbound_runs'), 'false|answer true|no-answer',
  '58 and only the saved answer that cites the unbound source is withheld (F17, F24)');

-- ---------------------------------------------------------------- 59-62 cite and history share one function
-- 45 and 47 show the two paths agree on one case, which two separate copies of the rule would also do.
-- Here the shared decision itself is replaced, inside this transaction only (the rollback restores it):
-- each path has to follow it, both when it refuses a source the caller may read and when it allows one the
-- caller may not. A path with its own copy of the rule keeps its old answer and fails. State on entry is
-- 58's: …a1 may read the Site A source and may not read the unbound one.
insert into public.messages (organisation_id, conversation_id, role, body_text, data_class, run_id) values
  ('11111111-1111-4111-8111-111111111111', '06000000-0000-4000-8000-000000000001', 'assistant',
   'Synthetic summary for 060.', 'public', '06000000-0000-4000-8000-000000000002'),
  ('11111111-1111-4111-8111-111111111111', '06000000-0000-4000-8000-000000000001', 'assistant',
   'Synthetic summary for 060, bound source.', 'public', '06000000-0000-4000-8000-000000000003');

-- Per source, Site A first: cite, then the resume read, then the history panel's read of the same run.
create function pg_temp.try_history_flag(p_run_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_run jsonb;
begin
  select m -> 'run' into v_run
    from jsonb_array_elements(public.chat_load_conversation_v1('11111111-1111-4111-8111-111111111111',
           '06000000-0000-4000-8000-000000000001') -> 'messages') as m
   where m ->> 'runId' = p_run_id::text;
  return coalesce(v_run ->> 'withheld', 'null') || '|'
    || case when coalesce(v_run -> 'answer', 'null'::jsonb) = 'null'::jsonb then 'no-answer' else 'answer' end;
exception when others then
  return sqlstate::text;
end;
$fn$;
create function pg_temp.try_shared_paths() returns text
language sql security invoker set search_path = public, pg_temp as $fn$
  select string_agg(pg_temp.try_authorize('11111111-1111-4111-8111-111111111111', s.source_id, 'cite') || ' '
           || pg_temp.try_run_withheld('11111111-1111-4111-8111-111111111111', s.run_id) || ' '
           || pg_temp.try_history_flag(s.run_id), ' / ' order by s.n)
    from (values
      (1, '61000000-0000-4000-8000-000000000002'::uuid, '06000000-0000-4000-8000-000000000002'::uuid),
      (2, '61000000-0000-4000-8000-000000000001'::uuid, '06000000-0000-4000-8000-000000000003'::uuid)
    ) as s (n, source_id, run_id);
$fn$;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('shared_real', pg_temp.try_shared_paths());
reset role;

create or replace function public.source_is_readable(p_source_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select false $$;
set local role authenticated;
insert into t_out values ('shared_refuses', pg_temp.try_shared_paths());
reset role;

create or replace function public.source_is_readable(p_source_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$ select true $$;
set local role authenticated;
insert into t_out values ('shared_allows', pg_temp.try_shared_paths());
reset role;

select is((select result from t_out where case_name = 'shared_real'),
  'true false|answer false|answer / false true|no-answer true|no-answer',
  '59 control: cite, the resume read and the history read agree on a readable and an unreadable source');
select is((select split_part(result, ' / ', 1) from t_out where case_name = 'shared_refuses'),
  'false true|no-answer true|no-answer',
  '60 when source_is_readable refuses the readable source, all three withhold it');
select is((select split_part(result, ' / ', 2) from t_out where case_name = 'shared_allows'),
  'true false|answer false|answer',
  '61 when it allows the unreadable source, all three return it, so none keeps a second copy of the rule');
select is((select split_part(result, ' / ', 2) from t_out where case_name = 'shared_refuses')
  || ' / ' || (select split_part(result, ' / ', 1) from t_out where case_name = 'shared_allows'),
  'false true|no-answer true|no-answer / true false|answer false|answer',
  '62 and the two unchanged cases stay as they were');

select * from finish();
rollback;