-- T-213 / #848 (ADR-0028): a reviewer opens the uploaded file of a document that waits for their review.
-- Migration: supabase/migrations/20261227000000_review_file_open.sql. Slot 189.
--
-- Two ways in, one decision, as in 038: select on storage.objects with no tenant scope, and the scoped
-- open_review_file_v1. `both` asks both, so 'object key' means open and 'no no' means closed.
--
-- Seed people: a1 tenant admin (may review), in Site A. a2 contributor, not in Site A. a3 suspended.
-- a4 plain member, in Site A, active in both companies. b1 in company2 (may review there, by a role added here).
-- Every fixture row is synthetic. Version ids are 71…1890NN.
begin;
create extension if not exists pgtap with schema extensions;

select plan(33);

create function pg_temp.version(p_n text) returns uuid language sql immutable as $fn$
  select ('71000000-0000-4000-8000-0000001890' || p_n)::uuid;
$fn$;
create function pg_temp.key(p_org uuid, p_n text) returns text language sql immutable as $fn$
  select 'knowledge/' || p_org || '/uploads/18900000-0000-4000-8000-0000000000' || p_n || '/object';
$fn$;

create function pg_temp.mk(p_n text, p_collection_id uuid, p_uploader uuid, p_state text,
                           p_media text default 'application/pdf') returns void
language plpgsql as $fn$
declare
  v_col public.knowledge_collections;
  v_source uuid := ('61000000-0000-4000-8000-0000001890' || p_n)::uuid;
begin
  select * into v_col from public.knowledge_collections where id = p_collection_id;
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
    values (v_source, v_col.organisation_id, p_collection_id, 'upload', 'synthetic-189-' || p_n, p_uploader);
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                      content_hash, object_ref, state, parser_generation, payload, published_at)
    values (pg_temp.version(p_n), v_col.organisation_id, v_source, p_collection_id, 1, p_uploader, v_col.data_class,
            md5('189-' || p_n) || md5('189-tail-' || p_n), pg_temp.key(v_col.organisation_id, p_n), p_state, 'v1',
            jsonb_strip_nulls(jsonb_build_object('media_type', p_media)), case when p_state = 'published' then now() end);
  insert into storage.objects (bucket_id, name) values ('knowledge', pg_temp.key(v_col.organisation_id, p_n));
end;
$fn$;

-- What a person gets for one version: the object from Storage, then the key from the function.
create function pg_temp.both(p_user text, p_n text, p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $fn$
declare
  v_ref text := (select object_ref from public.source_versions where id = pg_temp.version(p_n));
  v_storage text;
  v_function text;
begin
  perform set_config('request.jwt.claim.sub', case p_user when '' then '' else '00000000-0000-4000-8000-0000000000' || p_user end, true);
  perform public.clear_tenant_scope();
  set local role authenticated;
  select case count(*) when 0 then 'no' else 'object' end into v_storage
    from storage.objects where bucket_id = 'knowledge' and name = v_ref;
  begin
    select case when o.o_object_ref = v_ref then 'key' else 'other key' end into v_function
      from public.open_review_file_v1(p_org, pg_temp.version(p_n)) o;
    v_function := coalesce(v_function, 'no');
  exception when others then
    v_function := sqlstate;
  end;
  reset role;
  return v_storage || ' ' || v_function;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures
-- 01 tenant-wide. 02 Site A. 03 company2. 04 published. 05 no file. 06 tenant-wide, limited to Site A.
-- 07 to 09 tenant-wide, for the changes of state.
select pg_temp.mk('01', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'awaiting_review');
select pg_temp.mk('02', '51000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a4', 'awaiting_review', 'image/png');
select pg_temp.mk('03', '52000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'awaiting_review');
select pg_temp.mk('04', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'published');
select pg_temp.mk('05', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'awaiting_review', null);
select pg_temp.mk('06', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'awaiting_review');
select pg_temp.mk(n, '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'awaiting_review')
  from unnest(array['07', '08', '09']) n;
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000189006', '41000000-0000-4000-8000-000000000001');
-- The seed has no reviewer in company2. b1 becomes one.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('32000000-0000-4000-8000-000000000189', '22222222-2222-4222-8222-222222222222', 'reviewer_189', 'Knowledge reviewer (189)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000189', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select organisation_id, id, '32000000-0000-4000-8000-000000000189' from public.organisation_memberships
 where organisation_id = '22222222-2222-4222-8222-222222222222' and user_id = '00000000-0000-4000-8000-0000000000b1';
-- The role that may review. Tests 20 and 22 give it to a2 and a4.
create temp table admin_role as
  select mr.role_id from public.membership_roles mr
    join public.organisation_memberships m on m.id = mr.membership_id
   where m.organisation_id = '11111111-1111-4111-8111-111111111111' and m.user_id = '00000000-0000-4000-8000-0000000000a1' limit 1;

-- ---------------------------------------------------------------- 1-6 shape and privileges
select is(
  (select string_agg(r.role || '=' || has_function_privilege(r.role, f.fn, 'execute'), ',' order by f.fn, r.role)
     from unnest(array['anon', 'authenticated', 'service_role']) as r(role)
    cross join unnest(array['public.open_review_file_v1(uuid,uuid)', 'public.user_may_review_knowledge_object(text)']) as f(fn)),
  'anon=false,authenticated=true,service_role=false,anon=false,authenticated=true,service_role=false',
  '1 only signed-in members may call the two functions');
select is(
  (select string_agg(prosecdef::text || '|' || provolatile::text || '|' || array_to_string(proconfig, ';'), ' ' order by proname)
     from pg_proc where oid in ('public.open_review_file_v1(uuid,uuid)'::regprocedure, 'public.user_may_review_knowledge_object(text)'::regprocedure)),
  'true|v|search_path=public, pg_temp true|s|search_path=public, pg_temp', '2 both run with fixed search paths');
select is(
  (select cmd || '|' || array_to_string(roles, ',') || '|' || permissive || '|' || (position('knowledge' in qual) > 0)::text
     from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'knowledge_objects_reviewer_select'),
  'SELECT|authenticated|PERMISSIVE|true', '3 the reviewer policy is a separate one, for reading only');
select is(
  (select (position('user_may_review' in qual) > 0)::text || '|' || (position('user_may_read_knowledge_object' in qual) > 0)::text
     from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'knowledge_objects_reader_select'),
  'false|true', '4 the policy for published files is not widened');
select throws_ok(
  $q$insert into public.source_opens (organisation_id, reader_user_id, source_version_id, kind)
     values ('11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a1', pg_temp.version('01'), 'citation')$q$,
  '23514', null, '5 a citation record still needs its passage');
select throws_ok(
  $q$insert into public.source_opens (organisation_id, reader_user_id, source_version_id, chunk_id, kind)
     values ('11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a1', pg_temp.version('01'),
             '81000000-0000-4000-8000-000000000001', 'review')$q$,
  '23514', null, '6 and a review record names none');

-- ---------------------------------------------------------------- 7-11 a reviewer opens a waiting file
select is(pg_temp.both('a1', '01'), 'object key', '7 a reviewer opens a waiting file');
select is(
  (select string_agg(concat_ws('|', organisation_id, reader_user_id, source_version_id, coalesce(chunk_id::text, 'none'), kind), ' ')
     from public.source_opens),
  '11111111-1111-4111-8111-111111111111|00000000-0000-4000-8000-0000000000a1|' || pg_temp.version('01') || '|none|review',
  '8 and the open leaves one record: who, which version, and that it was a review');
select is(pg_temp.both('a1', '02'), 'object key', '9 a reviewer in Site A opens a file of Site A');
select is(pg_temp.both('b1', '03', '22222222-2222-4222-8222-222222222222'), 'object key', '10 and company2''s reviewer opens theirs');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
select public.clear_tenant_scope();
select is((select o_media_type from public.open_review_file_v1('11111111-1111-4111-8111-111111111111', pg_temp.version('02'))),
  'image/png', '11 the stored media type comes with it');
reset role;
create temp table opens_before as select count(*) as n from public.source_opens;

-- ---------------------------------------------------------------- 12-21 everybody else, one answer
select is(pg_temp.both('b1', '01', '22222222-2222-4222-8222-222222222222'), 'no no', '12 a reviewer of another tenant gets nothing');
select is(pg_temp.both('b1', '01'), 'no 28000', '13 nor by naming this tenant');
select is(pg_temp.both('a3', '01'), 'no 28000', '14 a suspended member gets nothing');
select is(pg_temp.both('a2', '01'), 'no no', '15 a contributor without review permission gets nothing');
select is(pg_temp.both('a4', '01'), 'no no', '16 an ordinary member cannot read a waiting file, not even the one they added');
select is(pg_temp.both('', '01'), 'no 28000', '17 nor can someone who is not signed in');
select is(pg_temp.both('a1', '99'), 'no no', '18 an unknown document gives the same answer');
select is(pg_temp.both('a1', '05'), 'no no', '19 and so does a document with no file');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, r.role_id from public.organisation_memberships m, admin_role r
 where m.organisation_id = '11111111-1111-4111-8111-111111111111' and m.user_id = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.both('a2', '01') || ', ' || pg_temp.both('a2', '02') || ', ' || pg_temp.both('a2', '06'), 'object key, no no, no no',
  '20 a reviewer outside Site A opens the tenant-wide file, and neither Site A''s nor one limited to Site A');
select is((select count(*) - (select n from opens_before) from public.source_opens)::int, 1, '21 only the open that was granted left a record');

-- A person in both companies who may review in one only.
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, r.role_id from public.organisation_memberships m, admin_role r
 where m.organisation_id = '11111111-1111-4111-8111-111111111111' and m.user_id = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.both('a4', '01') || ', ' || pg_temp.both('a4', '03', '22222222-2222-4222-8222-222222222222')
            || ', ' || pg_temp.both('a4', '01', '22222222-2222-4222-8222-222222222222'), 'object key, no no, object no',
  '22 review permission in one tenant opens nothing in another, and the function answers only for the tenant it is asked in');
create function pg_temp.scoped_elsewhere() returns text language plpgsql as $fn$
begin
  perform set_config('app.organisation_id', '22222222-2222-4222-8222-222222222222', true);
  perform public.open_review_file_v1('11111111-1111-4111-8111-111111111111', pg_temp.version('01'));
  return 'ok';
exception when others then return sqlstate;
end;
$fn$;
select is(pg_temp.scoped_elsewhere(), '28000', '23 a transaction scoped to another tenant is refused');

-- ---------------------------------------------------------------- 24-30 when it ends
select is(pg_temp.both('a1', '07') || ', ' || pg_temp.both('a1', '08') || ', ' || pg_temp.both('a1', '09'),
  'object key, object key, object key', '24 before: three waiting files open');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
select public.clear_tenant_scope();
select public.review_decision_v1('11111111-1111-4111-8111-111111111111', pg_temp.version('07'), 'reject', 'Synthetic reason.');
reset role;
select is(pg_temp.both('a1', '07'), 'no no', '25 a rejection ends it');
update public.source_versions set state = 'revoked', revoked_at = now() where id = pg_temp.version('08');
select is(pg_temp.both('a1', '08'), 'no no', '26 so does revoking the version');
update public.knowledge_sources set lifecycle_state = 'revoked', revoked_at = now() where id = '61000000-0000-4000-8000-000000189009';
select is(pg_temp.both('a1', '09'), 'no no', '27 and revoking its source');
select is(pg_temp.both('a1', '04'), 'object no', '28 a published file is opened by the rule for published files, not by this one');
update public.projects set status = 'archived' where id = '41000000-0000-4000-8000-000000000001';
select is(pg_temp.both('a1', '02'), 'no no', '29 archiving the project ends it');
update public.organisation_memberships set status = 'suspended'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.both('a1', '01'), 'no 28000', '30 and so does suspending the reviewer');

-- ---------------------------------------------------------------- 31-33 no record, no key; other rules
create function pg_temp.fail_write() returns trigger language plpgsql as $fn$
begin
  raise exception 'synthetic write failure' using errcode = '53100';
end;
$fn$;
create trigger source_opens_189_fail before insert on public.source_opens for each row execute function pg_temp.fail_write();
select is(pg_temp.both('a2', '01'), 'object 53100', '31 when the record cannot be written, the call fails and returns no key');
drop trigger source_opens_189_fail on public.source_opens;
insert into storage.buckets (id, name) values ('other_189', 'other_189');
insert into storage.objects (bucket_id, name) values ('other_189', pg_temp.key('11111111-1111-4111-8111-111111111111', '01'));
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a2', true);
select is((select string_agg(bucket_id, ',') from storage.objects where name = pg_temp.key('11111111-1111-4111-8111-111111111111', '01')),
  'knowledge', '32 the same name in another bucket stays closed');
with changed as (update storage.objects set name = name || '.x' where name = pg_temp.key('11111111-1111-4111-8111-111111111111', '01') returning 1)
select is((select count(*)::int from changed), 0, '33 and a reviewer cannot change the file');
reset role;

select * from finish();
rollback;
