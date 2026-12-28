-- #708, T-217 PR-3: the review queue's authority and the values each reviewer may choose. Slot 198.
-- Migration: supabase/migrations/20261228020000_review_authority.sql. Setting a value: 193. The other columns: 190.
begin;
create extension if not exists pgtap with schema extensions;

select plan(17);

-- ---------------------------------------------------------------- helpers
-- One call as one signed-in person: 'true' or 'false' (did the value change), or SQLSTATE and DETAIL.
create function pg_temp.set_as(p_user text, p_version uuid, p_authority text,
  p_organisation_id uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $fn$
declare
  v_detail text;
  v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    v_result := public.set_source_authority_v1(p_organisation_id, p_version, p_authority)::text;
  exception when others then
    get stacked diagnostics v_detail = pg_exception_detail;
    v_result := btrim(sqlstate || ' ' || coalesce(v_detail, ''));
  end;
  reset role;
  return v_result;
end;
$fn$;

create function pg_temp.review_as(p_user text, p_version uuid, p_decision text) returns text
language plpgsql as $fn$
declare
  v_result text := 'ok';
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    perform public.review_decision_v1('11111111-1111-4111-8111-111111111111', p_version, p_decision, null);
    if p_decision = 'approve' then
      perform public.publish_knowledge_version_v1('11111111-1111-4111-8111-111111111111', p_version);
    end if;
  exception when others then
    v_result := sqlstate;
  end;
  reset role;
  return v_result;
end;
$fn$;

-- Source 61…<n> and its awaiting version 71…<n>, with one passage.
create function pg_temp.mk(p_n text, p_collection text, p_kind text, p_uploader text, p_class text) returns void
language plpgsql as $fn$
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  values (('61000000-0000-4000-8000-0000000198' || p_n)::uuid, '11111111-1111-4111-8111-111111111111',
          p_collection::uuid, p_kind, case when p_kind = 'note' then null else 'synthetic-198-' || p_n end,
          ('00000000-0000-4000-8000-0000000000' || p_uploader)::uuid);
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
    data_class, content_hash, object_ref, state, parser_generation, body_text)
  values (('71000000-0000-4000-8000-0000000198' || p_n)::uuid, '11111111-1111-4111-8111-111111111111',
          ('61000000-0000-4000-8000-0000000198' || p_n)::uuid, p_collection::uuid, 1,
          ('00000000-0000-4000-8000-0000000000' || p_uploader)::uuid, p_class,
          md5('t217b-' || p_n) || md5('t217b-tail-' || p_n),
          'knowledge/11111111-1111-4111-8111-111111111111/t217b-' || p_n || '/v1.pdf',
          'awaiting_review', 'v1', 'Synthetic authority fixture ' || p_n);
  insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count)
  values ('11111111-1111-4111-8111-111111111111', ('71000000-0000-4000-8000-0000000198' || p_n)::uuid, 0,
          '{"page": 1}', 'Synthetic authority passage ' || p_n, p_class, 5);
end;
$fn$;


-- One column of one card in this person's queue, 'absent', or the SQLSTATE.
create function pg_temp.card(p_user text, p_n text, p_column text) returns text
language plpgsql as $fn$
declare v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    select to_jsonb(q) ->> p_column into v_result
      from public.list_knowledge_review_queue_v5('11111111-1111-4111-8111-111111111111') q
     where q.source_version_id = ('71000000-0000-4000-8000-0000000198' || p_n)::uuid;
    v_result := coalesce(v_result, 'absent');
  exception when others then
    v_result := sqlstate;
  end;
  reset role;
  return v_result;
end;
$fn$;

-- The values the setter accepts from this person, found by trying each one and undoing it.
create function pg_temp.accepted(p_user text, p_n text) returns text
language plpgsql as $fn$
declare
  v_value text;
  v_answer text;
  v_accepted text[] := '{}';
begin
  foreach v_value in array array['unclassified', 'company_procedure', 'client_specification', 'vendor_manual',
                                 'field_note', 'regulation'] loop
    begin
      v_answer := pg_temp.set_as(p_user, ('71000000-0000-4000-8000-0000000198' || p_n)::uuid, v_value);
      raise exception 'undo' using errcode = 'P0U98';
    exception when sqlstate 'P0U98' then
      if v_answer in ('true', 'false') then v_accepted := v_accepted || v_value; end if;
    end;
  end loop;
  return to_jsonb(v_accepted)::text;
end;
$fn$;

-- ---------------------------------------------------------------- people, collections and versions
-- …a1 is the admin, …a2 a member who may only capture, …a4 a reviewer outside project Site A.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000001981', '11111111-1111-4111-8111-111111111111', 'capture_198', 'Capture only (198)'),
  ('31000000-0000-4000-8000-000000001982', '11111111-1111-4111-8111-111111111111', 'reviewer_198', 'Reviewer (198)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000001981', 'knowledge.write', 'write'),
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000001982', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, r.role_id
  from public.organisation_memberships m
  join (values ('00000000-0000-4000-8000-0000000000a2'::uuid, '31000000-0000-4000-8000-000000001981'::uuid),
               ('00000000-0000-4000-8000-0000000000a4'::uuid, '31000000-0000-4000-8000-000000001982'::uuid)) r(user_id, role_id)
    on r.user_id = m.user_id
 where m.organisation_id = '11111111-1111-4111-8111-111111111111';
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a4';
insert into public.knowledge_collections
  (id, organisation_id, key, service_key, project_id, name, data_class, auto_publish, review_independent) values
  ('51000000-0000-4000-8000-000000001981', '11111111-1111-4111-8111-111111111111', 'uav-198', 'uav-compliance', null, 'UAV 198', 'internal', false, false),
  ('51000000-0000-4000-8000-000000001982', '11111111-1111-4111-8111-111111111111', 'gpr-198', 'gpr', null, 'GPR 198', 'internal', false, false),
  ('51000000-0000-4000-8000-000000001983', '11111111-1111-4111-8111-111111111111', 'indep-198', 'gpr', null, 'Independent 198', 'internal', false, true);


select pg_temp.mk('01', '51000000-0000-4000-8000-000000001981', 'upload', 'a2', 'internal');
select pg_temp.mk('02', '51000000-0000-4000-8000-000000001981', 'upload', 'a4', 'internal');
select pg_temp.mk('03', '51000000-0000-4000-8000-000000001981', 'note', 'a2', 'internal');
select pg_temp.mk('04', '51000000-0000-4000-8000-000000001981', 'form_submission', 'a4', 'internal');
select pg_temp.mk('05', '51000000-0000-4000-8000-000000001982', 'upload', 'a2', 'internal');
select pg_temp.mk('06', '51000000-0000-4000-8000-000000000002', 'upload', 'a1', 'client_confidential');
select pg_temp.mk('07', '51000000-0000-4000-8000-000000001983', 'upload', 'a4', 'internal');
select pg_temp.mk('08', '51000000-0000-4000-8000-000000001983', 'upload', 'a2', 'internal');

-- ---------------------------------------------------------------- 1-6 the choices
select is(pg_temp.card('a4', '01', 'authority_choices'),
  '["unclassified", "company_procedure", "client_specification", "vendor_manual", "field_note", "regulation"]',
  '1 another person''s UAV upload can be any of the six');
select is(pg_temp.card('a4', '02', 'authority_choices'), '["unclassified", "vendor_manual", "field_note"]',
  '2 the reviewer''s own upload cannot be a value that needs another reviewer');
select is(pg_temp.card('a4', '03', 'authority_choices'), '["unclassified", "field_note"]', '3 a note has two values');
select is(pg_temp.card('a4', '05', 'authority_choices'),
  '["unclassified", "company_procedure", "client_specification", "vendor_manual", "field_note"]',
  '4 regulation is not offered outside the UAV service');
select is(pg_temp.card('a4', '07', 'authority_choices'), '[]',
  '5 the uploader in an independent collection has no choice');
select is(
  (select string_agg(n || ':' || u, ' ' order by n, u) from unnest(array['01','02','03','04','05','07','08']) n, unnest(array['a1','a4']) u
    where pg_temp.card(u, n, 'authority_choices') is distinct from pg_temp.accepted(u, n)),
  null, '6 for every version and reviewer, the choices are exactly the values the setter accepts');

-- ---------------------------------------------------------------- 7-11 the current value, and who may decide
select is(pg_temp.card('a4', '01', 'authority'), 'unclassified', '7 a version nobody classified says so');
select is(pg_temp.set_as('a1', '71000000-0000-4000-8000-000000019802', 'company_procedure') || ' '
       || pg_temp.card('a4', '02', 'authority'), 'true company_procedure', '8 the queue shows the value another reviewer set');
select is(pg_temp.card('a4', '02', 'may_decide') || ' ' || pg_temp.review_as('a4', '71000000-0000-4000-8000-000000019802', 'approve'),
  'false 42501', '9 …and tells the uploader that another reviewer has to decide, as the decision does');
select is(pg_temp.card('a1', '02', 'may_decide'), 'true', '10 …while that reviewer may decide');
select is(pg_temp.card('a4', '04', 'may_decide') || ' ' || pg_temp.card('a4', '07', 'may_decide') || ' ' || pg_temp.card('a4', '08', 'may_decide'),
  'true false true', '11 an unclassified version keeps the answer of v4');

-- ---------------------------------------------------------------- 12-14 who may read
select is(pg_temp.card('a2', '01', 'authority') || ' ' || pg_temp.card('a3', '01', 'authority') || ' ' || pg_temp.card('b1', '01', 'authority'),
  '42501 28000 28000', '12 a member who may not review, a suspended one and another tenant''s person are refused');
select is(pg_temp.card('a4', '06', 'authority') || ' ' || pg_temp.card('a1', '06', 'authority'), 'absent unclassified',
  '13 a reviewer outside the project does not see its document');
create function pg_temp.queue(p_version int) returns text
language plpgsql as $fn$
declare v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  execute format($q$ select md5(string_agg((to_jsonb(q) - 'authority' - 'authority_choices' - 'may_decide')::text, '~' order by q.ordinality))
    from public.list_knowledge_review_queue_v%s('11111111-1111-4111-8111-111111111111') with ordinality q $q$, p_version) into v_result;
  reset role;
  return v_result;
end;
$fn$;
select is(pg_temp.queue(5), pg_temp.queue(4), '14 the rows, their order and every other column are those of v4');

-- ---------------------------------------------------------------- 15-17 privileges
select is(
  (select string_agg(r || ':' || has_function_privilege(r, 'public.list_knowledge_review_queue_v5(uuid)', 'execute'), ' ' order by r)
     from unnest(array['anon', 'authenticated', 'service_role']) r),
  'anon:false authenticated:true service_role:false', '15 only signed-in people can ask');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, 'public.source_authority_choices(text, text, boolean, boolean)', 'execute')),
  0, '16 nobody can call the helper directly');
select is(
  (select p.prosecdef || ':' || array_to_string(p.proconfig, ',') from pg_proc p
    where p.oid = 'public.list_knowledge_review_queue_v5(uuid)'::regprocedure),
  'true:search_path=public, pg_temp', '17 the read runs as its owner with a fixed search_path');

select * from finish();
rollback;
