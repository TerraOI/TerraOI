-- T-214 / #556: the audit record of opening a cited source.
-- Migration: supabase/migrations/20261226190000_source_opens.sql. Who may open a source is pinned in 038.
--
-- Seed users: …a1 company1, Site A member; …a2 company1, not on Site A; …a3 suspended in company1;
-- …b1 company2. Seed chunk: 81…004 Site A note.
-- Added here, tenant-wide in company1: a published form submission (chunk 81…187), which has no file, and a
-- published PDF upload (chunk 81…188).
begin;
create extension if not exists pgtap with schema extensions;

select plan(25);

create function pg_temp.cite(p_organisation_id uuid, p_chunk_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_ref text;
begin
  perform public.clear_tenant_scope();
  select c.o_object_ref into v_ref from public.cite_source_object_v1(p_organisation_id, p_chunk_id) c;
  return case when found then 'key' else 'no-row' end;
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.attempt(p_sql text) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

create temp table t_out (case_name text, result text);
grant insert, select on t_out to anon, authenticated, service_role;

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000187', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'form_submission', 'form_submission/187', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000188', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-187', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, payload, published_at
) values
  ('71000000-0000-4000-8000-000000000187', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000187', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('187a', 16),
   'knowledge/forms/11111111-1111-4111-8111-111111111111/18700000-0000-4000-8000-000000000001.json',
   'published', 'v1', '{"values": {}}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000188', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000188', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('188a', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/18700000-0000-4000-8000-000000000002/object',
   'published', 'v1', '{"media_type": "application/pdf"}'::jsonb, now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000187', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000187', 0, '{}', 'Synthetic 187 form answer.', 'public'),
  ('81000000-0000-4000-8000-000000000188', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000188', 0, '{"page": 1}', 'Synthetic 187 manual text.', 'public');

-- ---------------------------------------------------------------- 1-6 shape and privileges
select is(
  (select string_agg(column_name::text, ',' order by ordinal_position)
     from information_schema.columns where table_schema = 'public' and table_name = 'source_opens'),
  'id,organisation_id,reader_user_id,source_version_id,chunk_id,kind,opened_at',
  '1 the record has these columns only: no quote, file name, object key or question');
select is(
  (select c.relrowsecurity::text || '|' || (select count(*) from pg_policies where schemaname = 'public' and tablename = 'source_opens')::text
     from pg_class c where c.oid = 'public.source_opens'::regclass),
  'true|0', '2 row security is on, and no policy admits anybody');
select is(
  (select coalesce(string_agg(r.role || ':' || p.privilege, ','), 'none')
     from unnest(array['anon', 'authenticated', 'service_role', 'toi_job_api', 'toi_control_plane']) as r(role)
    cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) as p(privilege)
    where has_table_privilege(r.role, 'public.source_opens', p.privilege)),
  'none', '3 no server or request role has any privilege on the table');
select is(
  (select coalesce(string_agg(r.role, ','), 'none')
     from unnest(array['anon', 'authenticated', 'service_role']) as r(role)
    where has_function_privilege(r.role, 'public.source_opens_refuse_change()', 'execute')),
  'none', '4 nor may one call the trigger function');
select is(
  (select prosecdef::text || '|' || provolatile::text || '|' || array_to_string(proconfig, ';')
     from pg_proc where oid = 'public.cite_source_object_v1(uuid, uuid)'::regprocedure),
  'true|v|search_path=public, pg_temp',
  '5 cite_source_object_v1 writes the record with its owner''s rights, on a fixed search path');
select throws_ok(
  $q$insert into public.source_opens (organisation_id, reader_user_id, source_version_id, chunk_id, kind)
     values ('11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a1',
             '71000000-0000-4000-8000-000000000188', '81000000-0000-4000-8000-000000000188', 'other')$q$,
  '23514', null, '6 an unknown kind is refused');

-- ---------------------------------------------------------------- 7-11 a granted open
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values
  ('a2_manual', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000188'));
reset role;
select is((select result from t_out where case_name = 'a2_manual'), 'key', '7 a member opens a tenant-wide source');
select is((select count(*)::integer from public.source_opens), 1, '8 and one open writes one row');
select is(
  (select concat_ws('|', organisation_id, reader_user_id, source_version_id, chunk_id, kind) from public.source_opens),
  '11111111-1111-4111-8111-111111111111|00000000-0000-4000-8000-0000000000a2|71000000-0000-4000-8000-000000000188|81000000-0000-4000-8000-000000000188|citation',
  '9 it names the organisation, the reader, the version, the passage and the kind');
select is((select opened_at from public.source_opens), now(), '10 and the time');

set local role authenticated;
insert into t_out values
  ('a2_again', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000188'));
reset role;
select is((select count(*)::integer from public.source_opens), 2, '11 a second open writes a second row');

-- ---------------------------------------------------------------- 12-15 nothing opened, nothing recorded
set local role authenticated;
insert into t_out values
  ('a2_site', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000004')),
  ('a2_unknown', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-0000000000ff')),
  ('a2_form', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000187'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values
  ('a3_manual', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000188'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values
  ('b1_as_c1', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000188')),
  ('b1_as_c2', pg_temp.cite('22222222-2222-4222-8222-222222222222', '81000000-0000-4000-8000-000000000188'));
reset role;
select is(
  (select string_agg(result, ',' order by case_name) from t_out where case_name in ('a2_site', 'a2_unknown')),
  'no-row,no-row', '12 another project''s passage and an unknown one give no key');
select is(
  (select string_agg(result, ',' order by case_name) from t_out where case_name in ('a3_manual', 'b1_as_c1', 'b1_as_c2')),
  '28000,28000,no-row', '13 nor does a suspended member or another tenant''s member get one');
select is((select result from t_out where case_name = 'a2_form'), 'key',
  '14 a source with no file still returns its row (ADR-0014 Decision 6)');
select is((select count(*)::integer from public.source_opens), 2,
  '15 none of these six calls writes a record');

-- ---------------------------------------------------------------- 16-17 no record, no key
create function pg_temp.fail_write() returns trigger language plpgsql as $fn$
begin
  raise exception 'synthetic write failure' using errcode = '53100';
end;
$fn$;
create trigger source_opens_187_fail before insert on public.source_opens
  for each row execute function pg_temp.fail_write();
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values
  ('write_fails', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000188')),
  ('write_fails_form', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000187'));
reset role;
drop trigger source_opens_187_fail on public.source_opens;
select is((select result from t_out where case_name = 'write_fails'), '53100',
  '16 when the record cannot be written, the call fails and returns no key');
select is((select result from t_out where case_name = 'write_fails_form'), 'key',
  '17 control: a source with no file does not depend on the record');

-- ---------------------------------------------------------------- 18-20 members and service_role
set local role authenticated;
insert into t_out select 'member_' || v.verb, pg_temp.attempt(v.statement) from (values
  ('1read', 'select count(*) from public.source_opens'),
  ('2insert', $q$insert into public.source_opens (organisation_id, reader_user_id, source_version_id, chunk_id, kind) values ('11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a2', '71000000-0000-4000-8000-000000000188', '81000000-0000-4000-8000-000000000188', 'citation')$q$),
  ('3update', 'update public.source_opens set opened_at = now()'),
  ('4delete', 'delete from public.source_opens')) as v(verb, statement);
reset role;
set local role service_role;
insert into t_out select 'service_' || v.verb, pg_temp.attempt(v.statement) from (values
  ('1read', 'select count(*) from public.source_opens'),
  ('2delete', 'delete from public.source_opens')) as v(verb, statement);
reset role;
select is((select string_agg(result, ',' order by case_name) from t_out where case_name like 'member\_%'),
  '42501,42501,42501,42501', '18 a member cannot read, insert, change or delete a record');
select is((select string_agg(result, ',' order by case_name) from t_out where case_name like 'service\_%'),
  '42501,42501', '19 and service_role cannot read or delete one');
select is((select count(*)::integer from public.source_opens), 2, '20 so the two records are still there');

-- ---------------------------------------------------------------- 21-24 append-only, for the owner too
select throws_ok('update public.source_opens set kind = ''citation''', '23514', null, '21 the owner cannot change a record');
select throws_ok('delete from public.source_opens', '23514', null, '22 or delete one');
select throws_ok('truncate public.source_opens', '23514', null, '23 or empty the table');
select lives_ok(
  $q$delete from public.knowledge_chunks where id = '81000000-0000-4000-8000-000000000188'$q$,
  '24 a record does not block erasing the passage it names (#687)');

-- ---------------------------------------------------------------- 25 one rule
-- Row policies do not apply inside the function, and 038 cannot tell this rule from the Storage predicate.
select ok(
  position('public.source_version_content_is_readable(v.id)'
           in (select prosrc from pg_proc where oid = 'public.cite_source_object_v1(uuid, uuid)'::regprocedure)) > 0
  and position('source_version_content_is_readable'
               in (select prosrc from pg_proc where oid = 'public.readable_content_version_ids()'::regprocedure)) > 0,
  '25 the function asks the same rule as the passage policy');

select * from finish();
rollback;
