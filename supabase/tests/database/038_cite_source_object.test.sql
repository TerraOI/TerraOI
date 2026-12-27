-- T-214 / #296 ruling (FAQ-0031, ADR-0014): who may open a cited object.
-- Migrations: supabase/migrations/20261222151500_cite_source_object.sql, and 20261226210000_source_opens.sql,
-- since when the function runs with its owner's rights to write the audit record (#556, 187).
--
-- Two ways in, one decision: `select` on storage.objects as `authenticated` (no tenant scope, which is
-- how Storage runs a policy) and the scoped `cite_source_object_v1`. The cases below ask both.
--
-- Seed users: …a1 company1, Site A member; …a2 company1, not on Site A; …a3 suspended in company1;
-- …a4 member of BOTH tenants, on Site A, not on company2's project; …b1 company2, on its project.
-- Seed chunks: 81…001 tenant-wide manual; 81…004 Site A note; 82…001 company2 project log.
-- Added here: source 61…038 (tenant-wide) with v1 superseded (chunk 81…381), v2 published (81…382), v3
-- awaiting review (81…385) and v4 quarantined (81…386); a published form submission (81…383) and a
-- published knowledge submission (81…384), whose keys are synthetic and have no object.
begin;
create extension if not exists pgtap with schema extensions;

select plan(56);

-- ---------------------------------------------------------------- helpers
-- Objects of this name the caller can select, with no tenant scope set.
create function pg_temp.seen(p_name text) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  perform public.clear_tenant_scope();
  return (select count(*)::text from storage.objects where bucket_id = 'knowledge' and name = p_name);
exception when others then
  return sqlstate::text;
end;
$fn$;

-- The object key cite_source_object_v1 hands back, 'no-row', or the SQLSTATE. `p_arrive` is the scope
-- the transaction already carries; null means none.
create function pg_temp.cite(p_organisation_id uuid, p_chunk_id uuid, p_arrive uuid default null) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_ref text;
begin
  perform set_config('app.organisation_id', coalesce(p_arrive::text, ''), true);
  select c.o_object_ref into v_ref from public.cite_source_object_v1(p_organisation_id, p_chunk_id) c;
  if not found then
    return 'no-row';
  end if;
  return v_ref;
exception when others then
  return sqlstate::text;
end;
$fn$;

-- The other two columns of the same row; a null media type reads 'null', so it differs from no row.
create function pg_temp.cite_meta(p_organisation_id uuid, p_chunk_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  perform public.clear_tenant_scope();
  return (select c.o_source_version_id::text || '|' || coalesce(c.o_media_type, 'null')
            from public.cite_source_object_v1(p_organisation_id, p_chunk_id) c);
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.authorized(p_organisation_id uuid, p_source_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  perform public.clear_tenant_scope();
  return public.authorize_source_access_v1(p_organisation_id, p_source_id, 'cite')::text;
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.src(p_signature text) returns text
language sql stable as $fn$
  select prosrc from pg_proc where oid = to_regprocedure(p_signature);
$fn$;

-- Storing an object under a name, as Storage would for the caller.
create function pg_temp.store(p_name text) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  perform public.clear_tenant_scope();
  insert into storage.objects (bucket_id, name) values ('knowledge', p_name);
  return 'stored';
exception when others then
  return sqlstate::text;
end;
$fn$;

create temp table t_out (case_name text, result text);
create temp table t_par (who text, chunk_id uuid, cited text, authorized text);
create temp table t_pair (chunk_id uuid, source_id uuid);
insert into t_pair values
  ('81000000-0000-4000-8000-000000000001', '61000000-0000-4000-8000-000000000001'),
  ('81000000-0000-4000-8000-000000000004', '61000000-0000-4000-8000-000000000002'),
  ('81000000-0000-4000-8000-000000000382', '61000000-0000-4000-8000-000000000038');
grant insert, select on t_out, t_par, t_pair to authenticated;

-- ---------------------------------------------------------------- 1-12 shape and privileges
select ok(to_regprocedure('public.source_audience_allows(uuid, uuid)') is not null,
  '1 the audience predicate has a form that takes the organisation explicitly (#296)');
select is(has_function_privilege('authenticated', to_regprocedure('public.source_audience_allows(uuid, uuid)')::oid, 'execute'), false,
  '2 that form stays internal: authenticated cannot execute it');
select is(has_function_privilege('anon', to_regprocedure('public.user_may_read_knowledge_object(text)')::oid, 'execute'), false,
  '3 anon cannot execute the Storage reader predicate');
select is(has_function_privilege('authenticated', to_regprocedure('public.user_may_read_knowledge_object(text)')::oid, 'execute'), true,
  '4 authenticated can: RLS evaluates it as the querying role');
select is(has_function_privilege('anon', to_regprocedure('public.cite_source_object_v1(uuid, uuid)')::oid, 'execute'), false,
  '5 anon cannot execute cite_source_object_v1');
select is(has_function_privilege('service_role', to_regprocedure('public.cite_source_object_v1(uuid, uuid)')::oid, 'execute'), false,
  '6 neither can service_role: the path runs on the reader''s own token (ADR-0014)');
select is(has_function_privilege('authenticated', to_regprocedure('public.cite_source_object_v1(uuid, uuid)')::oid, 'execute'), true,
  '7 authenticated can execute cite_source_object_v1');
select is(
  (select proargnames[1] || '|' || provolatile::text || '|' || prosecdef::text
     from pg_proc where oid = to_regprocedure('public.cite_source_object_v1(uuid, uuid)')),
  'p_organisation_id|v|true',
  '8 it takes p_organisation_id first, is volatile, and runs with its owner''s rights to write the record (FAQ-0011, #556)');
select ok(
  position('public.source_audience_allows(public.current_organisation_id(), p_source_id)'
           in pg_temp.src('public.source_audience_allows(uuid)')) > 0,
  '9 one predicate: the scoped form that source_is_readable calls only delegates to the explicit form');
select ok(
  position('public.source_audience_allows(v.organisation_id, v.source_id)'
           in pg_temp.src('public.user_may_read_knowledge_object(text)')) > 0,
  '10 one predicate: the Storage reader predicate calls the same explicit form');
select ok(
  position('public.user_may_read_knowledge_object(v.object_ref)'
           in pg_temp.src('public.cite_source_object_v1(uuid, uuid)')) > 0,
  '11 one predicate: cite_source_object_v1 asks the Storage predicate, so it never names a key Storage refuses');
select is(
  (select cmd || '|' || array_to_string(roles, ',') || '|'
          || (position('user_may_read_knowledge_object' in qual) > 0)::text
     from pg_policies
    where schemaname = 'storage' and tablename = 'objects' and policyname = 'knowledge_objects_reader_select'),
  'SELECT|authenticated|true',
  '12 the reader policy is SELECT only, to authenticated only, on the reader predicate (its bucket: 40)');

-- ---------------------------------------------------------------- fixtures (as the migration owner)
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000038', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-038', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, payload, published_at
) values
  ('71000000-0000-4000-8000-000000000381', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000038', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('38a1', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000001/object',
   'superseded', 'v1', '{"media_type": "application/pdf"}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000382', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000038', '51000000-0000-4000-8000-000000000001', 2,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('38a2', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000002/object',
   'published', 'v1', '{"media_type": "application/pdf"}'::jsonb, now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000381', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000381', 0, '{"page": 1}', 'Synthetic 038 text, first version.', 'public'),
  ('81000000-0000-4000-8000-000000000382', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000382', 0, '{"page": 1}', 'Synthetic 038 text, second version.', 'public');

-- What forms.sql and knowledge_submissions.sql capture: a server-issued key that names no object, and
-- no top-level media_type. The form's own field of that name must not be read as one.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000138', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'form_submission', 'form_submission/038', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000139', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'note', 'knowledge_submission/038', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, payload, published_at
) values
  ('71000000-0000-4000-8000-000000000383', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000138', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('38b3', 16),
   'knowledge/forms/11111111-1111-4111-8111-111111111111/38000000-0000-4000-8000-000000000004.json',
   'published', 'v1', '{"values": {"media_type": "application/pdf"}}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000384', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000139', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('38b4', 16),
   'knowledge/submissions/11111111-1111-4111-8111-111111111111/38000000-0000-4000-8000-000000000005.json',
   'published', 'v1', '{"kind": "note"}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000385', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000038', '51000000-0000-4000-8000-000000000001', 3,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('38b5', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000006/object',
   'awaiting_review', 'v1', '{"media_type": "application/pdf"}'::jsonb, null),
  ('71000000-0000-4000-8000-000000000386', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000038', '51000000-0000-4000-8000-000000000001', 4,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('38b6', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000007/object',
   'quarantined', 'v1', '{"media_type": "application/pdf"}'::jsonb, null);
-- The submission behind the note, as every approved note has one: without it the note is not readable (#938).
insert into public.knowledge_submissions (
  organisation_id, collection_id, author_user_id, reviewer_user_id, kind, proposed_text, data_class, state,
  reviewed_at, source_id, source_version_id
) values
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a4', '00000000-0000-4000-8000-0000000000a1', 'note',
   'Synthetic 038 submitted note.', 'public', 'approved', now(),
   '61000000-0000-4000-8000-000000000139', '71000000-0000-4000-8000-000000000384');
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000383', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000383', 0, '{}', 'Synthetic 038 form answer.', 'public'),
  ('81000000-0000-4000-8000-000000000384', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000384', 0, '{}', 'Synthetic 038 submitted note.', 'public'),
  ('81000000-0000-4000-8000-000000000385', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000385', 0, '{}', 'Synthetic 038 text, version in review.', 'public'),
  ('81000000-0000-4000-8000-000000000386', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000386', 0, '{}', 'Synthetic 038 text, quarantined version.', 'public');

-- An open upload session of …a2's, whose object no version names yet (the uploader policy's case).
insert into public.knowledge_upload_sessions (
  organisation_id, collection_id, created_by, idempotency_key, filename, object_ref,
  max_size_bytes, state, expires_at
) values
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2', 'cite-038-a2-01', 'open.pdf',
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000003/object',
   1024, 'awaiting_upload', now() + interval '1 hour');

-- Newer Storage versions guard direct SQL deletes; inert where the trigger is absent (042's idiom).
set local storage.allow_delete_query = 'true';
insert into storage.objects (bucket_id, name) values
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf'),
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json'),
  ('knowledge', 'knowledge/22222222-2222-4222-8222-222222222222/62000000-0000-4000-8000-000000000001/v1.pdf'),
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000001/object'),
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000002/object'),
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000003/object'),
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000006/object'),
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000007/object');
-- A readable key in another bucket, which the reader policy must not reach.
insert into storage.buckets (id, name) values ('other_038', 'other_038');
insert into storage.objects (bucket_id, name) values
  ('other_038', 'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf');

-- …a2 is a member of `field-notes`, and the Site A source is also bound to it. Bindings only narrow
-- (#272 B1), so this must not let …a2 in. #291's `binding_ok OR collection_project_ok` did.
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a2');
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000002', '41000000-0000-4000-8000-000000000002');

-- ---------------------------------------------------------------- as each reader
set local role authenticated;

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('a1_site_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json')),
  ('a1_site_cite', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000004')),
  ('a1_v1_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000001/object')),
  ('a1_v1_cite', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000381')),
  ('a1_v2_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000002/object')),
  ('a1_v2_cite', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000382')),
  ('a1_v2_meta', pg_temp.cite_meta('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000382')),
  ('a1_open_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000003/object')),
  ('a1_unknown_cite', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-0000000000ff')),
  ('a1_null_org', pg_temp.cite(null, '81000000-0000-4000-8000-000000000004')),
  ('a1_form', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000383')
     || '|' || pg_temp.cite_meta('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000383')),
  ('a1_note', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000384')
     || '|' || pg_temp.cite_meta('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000384')),
  ('a1_store_synthetic', pg_temp.store('knowledge/forms/11111111-1111-4111-8111-111111111111/38000000-0000-4000-8000-000000000004.json') || '|' || pg_temp.store('knowledge/submissions/11111111-1111-4111-8111-111111111111/38000000-0000-4000-8000-000000000005.json')),
  -- a1 may review, so 189 decides about the object itself (#848). As a citation it stays closed.
  ('a1_in_review', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000385')),
  ('a1_quarantined', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000007/object')
     || '|' || pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000386'));
select public.clear_tenant_scope();
insert into t_out values
  ('a1_unscoped_readable', public.source_is_readable('61000000-0000-4000-8000-000000000002')::text);
insert into t_out select 'a1_other_bucket', count(*)::text from storage.objects where bucket_id = 'other_038';
with d as (
  delete from storage.objects
   where bucket_id = 'knowledge'
     and name = 'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json'
  returning 1
) insert into t_out select 'a1_site_delete', count(*)::text from d;
insert into t_par
  select 'a1', chunk_id, pg_temp.cite('11111111-1111-4111-8111-111111111111', chunk_id),
         pg_temp.authorized('11111111-1111-4111-8111-111111111111', source_id) from t_pair;

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values
  ('a2_in_review', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000006/object')
     || '|' || pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000385')),
  ('a2_manual_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf')),
  ('a2_manual_cite', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000001')),
  ('a2_site_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json')),
  ('a2_site_cite', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000004')),
  ('a2_open_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000003/object'));
insert into t_par
  select 'a2', chunk_id, pg_temp.cite('11111111-1111-4111-8111-111111111111', chunk_id),
         pg_temp.authorized('11111111-1111-4111-8111-111111111111', source_id) from t_pair;

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values
  ('a3_manual_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf')),
  ('a3_manual_cite', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000001'));

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values
  ('a4_c2_project_seen', pg_temp.seen('knowledge/22222222-2222-4222-8222-222222222222/62000000-0000-4000-8000-000000000001/v1.pdf')),
  ('a4_c2_project_cite', pg_temp.cite('22222222-2222-4222-8222-222222222222', '82000000-0000-4000-8000-000000000001')),
  ('a4_site_in_c1', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000004')),
  ('a4_site_in_c2', pg_temp.cite('22222222-2222-4222-8222-222222222222', '81000000-0000-4000-8000-000000000004')),
  ('a4_rescoped', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000004',
                               '22222222-2222-4222-8222-222222222222'));
-- The same person, with the request scoped to company2, reads company1's object straight from Storage.
set local app.organisation_id = '22222222-2222-4222-8222-222222222222';
insert into t_out select 'a4_direct_under_c2', count(*)::text from storage.objects
 where bucket_id = 'knowledge'
   and name = 'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json';
select public.clear_tenant_scope();
insert into t_par
  select 'a4', chunk_id, pg_temp.cite('11111111-1111-4111-8111-111111111111', chunk_id),
         pg_temp.authorized('11111111-1111-4111-8111-111111111111', source_id) from t_pair;

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values
  ('b1_manual_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf')),
  ('b1_cite_as_c1', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000001')),
  ('b1_cite_as_c2', pg_temp.cite('22222222-2222-4222-8222-222222222222', '81000000-0000-4000-8000-000000000001')),
  ('b1_own_seen', pg_temp.seen('knowledge/22222222-2222-4222-8222-222222222222/62000000-0000-4000-8000-000000000001/v1.pdf')),
  ('b1_own_cite', pg_temp.cite('22222222-2222-4222-8222-222222222222', '82000000-0000-4000-8000-000000000001'));

set local request.jwt.claim.sub = '';
insert into t_out values
  ('nobody_seen', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf')),
  ('nobody_cite', pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000001'));
reset role;

-- ---------------------------------------------------------------- 13-20 a reader of the source opens it
select is((select result from t_out where case_name = 'a1_site_seen'), '1',
  '13 a Site A member reads the Site A object from Storage with no tenant scope set');
select is((select result from t_out where case_name = 'a1_site_cite'),
  'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json',
  '14 and cite_source_object_v1 returns that object''s key');
select is((select result from t_out where case_name = 'a2_manual_seen'), '1',
  '15 any active member reads the object of a tenant-wide source');
select is((select result from t_out where case_name = 'a2_manual_cite'),
  'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf',
  '16 and can cite it');
select is((select result from t_out where case_name = 'a1_v2_meta'),
  '71000000-0000-4000-8000-000000000382|application/pdf',
  '17 the row names the version and the media type capture detected');
select is((select result from t_out where case_name = 'b1_own_seen'), '1',
  '18 control: company2''s project member reads company2''s object');
select is((select result from t_out where case_name = 'b1_own_cite'),
  'knowledge/22222222-2222-4222-8222-222222222222/62000000-0000-4000-8000-000000000001/v1.pdf',
  '19 and can cite it in company2');
select is(
  (select count(*)::text || '|'
          || (count(*) filter (where (cited like 'knowledge/%') is distinct from (authorized = 'true')))::text || '|'
          || (count(*) filter (where authorized = 'true'))::text from t_par),
  '9|0|8',
  '20 cite_source_object_v1 and authorize_source_access_v1 agree on all nine pairs, eight yes and one no (F08)');

-- ---------------------------------------------------------------- 21-25 another tenant
select is((select result from t_out where case_name = 'b1_manual_seen'), '0',
  '21 another tenant''s member cannot read even a tenant-wide object');
select is((select result from t_out where case_name = 'b1_cite_as_c1'), '28000',
  '22 nor scope the RPC to a tenant they are not in');
select is((select result from t_out where case_name = 'b1_cite_as_c2'), 'no-row',
  '23 nor reach the chunk from their own tenant: no row, no existence signal');
select is((select result from t_out where case_name = 'a4_site_in_c1'),
  'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json',
  '24 control: a member of both tenants cites the Site A chunk in company1');
select is((select result from t_out where case_name = 'a4_site_in_c2'), 'no-row',
  '25 but the same member gets no row for it under company2');

-- ---------------------------------------------------------------- 26-29 another project
select is((select result from t_out where case_name = 'a2_site_seen'), '0',
  '26 a member outside Site A cannot read its object, although a binding names a project they are in');
select is((select result from t_out where case_name = 'a2_site_cite'), 'no-row',
  '27 and gets no row: bindings only narrow (#272 B1, the width #291 had)');
select is((select result from t_out where case_name = 'a4_c2_project_seen'), '0',
  '28 a company2 member outside its project cannot read that project''s object');
select is((select result from t_out where case_name = 'a4_c2_project_cite'), 'no-row',
  '29 and gets no row for it');

-- ---------------------------------------------------------------- 30-33 superseded version
select is((select result from t_out where case_name = 'a1_v2_seen'), '1',
  '30 control: the published version''s object is readable');
select is((select result from t_out where case_name = 'a1_v2_cite'),
  'knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000002/object',
  '31 control: and citable');
select is((select result from t_out where case_name = 'a1_v1_seen'), '0',
  '32 the superseded version''s object is not readable (#296 sub-ruling a)');
select is((select result from t_out where case_name = 'a1_v1_cite'), 'no-row',
  '33 and a citation of it gets no row, not the newer file');

-- ---------------------------------------------------------------- 34-40 unscoped, unidentified, unknown
select is((select result from t_out where case_name = 'a1_null_org'), '22023',
  '34 a call that names no organisation is refused');
select is((select result from t_out where case_name = 'a4_rescoped'), '28000',
  '35 a transaction already scoped to another tenant is refused, not re-pointed (§4.1)');
select is((select result from t_out where case_name = 'nobody_cite'), '28000',
  '36 no signed-in user: the RPC refuses');
select is((select result from t_out where case_name = 'nobody_seen'), '0',
  '37 no signed-in user: Storage shows nothing');
select is((select result from t_out where case_name = 'a1_unscoped_readable'), 'false',
  '38 source_is_readable still answers false without a tenant scope, as before');
select is((select result from t_out where case_name = 'a1_unknown_cite'), 'no-row',
  '39 an unknown chunk gets the same no-row answer as a withheld one');
select is((select result from t_out where case_name = 'a1_other_bucket'), '0',
  '40 the reader policy reaches no other bucket, even for a key the caller may read in `knowledge`');

-- ---------------------------------------------------------------- 41-44 suspended member, uploader policy
select is((select result from t_out where case_name = 'a3_manual_seen') || '|'
          || (select result from t_out where case_name = 'a3_manual_cite'), '0|28000',
  '41 a suspended member reads nothing and cites nothing (§4.2)');
select is((select result from t_out where case_name = 'a2_open_seen'), '1',
  '42 the uploader policy is unchanged: …a2 reads back the object of their own open session');
select is((select result from t_out where case_name = 'a1_open_seen'), '0',
  '43 and nobody else does: an unpublished upload is not a cited object');
select is((select result from t_out where case_name = 'a1_site_delete'), '0',
  '44 reading is not deleting: a reader cannot delete the object');

-- ---------------------------------------------------------------- 45-50 access that ends
-- Only the source's lifecycle changes, so 45 isolates that guard from the version's state.
update public.knowledge_sources
   set lifecycle_state = 'revoked', revoked_at = now()
 where id = '61000000-0000-4000-8000-000000000038';
update public.projects set status = 'archived' where id = '41000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('revoked', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/uploads/38000000-0000-4000-8000-000000000002/object')
     || '|' || pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000382')),
  ('archived', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json')
     || '|' || pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000004'));
reset role;

-- Site A is active again; …a1 leaves it. …a4 leaves company1 but keeps the Site A membership row, which
-- isolates the tenant-membership guard.
update public.projects set status = 'active' where id = '41000000-0000-4000-8000-000000000001';
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a1';
update public.organisation_memberships set status = 'removed'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000a4';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('left_project', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json')
     || '|' || pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000004')),
  ('left_project_manual', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values
  ('left_tenant_site', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000002/v1.json')
     || '|' || pg_temp.cite('11111111-1111-4111-8111-111111111111', '81000000-0000-4000-8000-000000000004')),
  ('left_tenant_manual', pg_temp.seen('knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000001/v1.pdf'));
reset role;

select is((select result from t_out where case_name = 'revoked'), '0|no-row',
  '45 revoking the source closes the object and the citation (30-31 opened both)');
select is((select result from t_out where case_name = 'archived'), '0|no-row',
  '46 archiving the project closes them for its members (13-14 opened both)');
select is((select result from t_out where case_name = 'left_project'), '0|no-row',
  '47 a member who left the project loses them on the next request');
select is((select result from t_out where case_name = 'left_project_manual'), '1',
  '48 control: the same person still reads the tenant-wide object');
select is((select result from t_out where case_name = 'left_tenant_site'), '0|28000',
  '49 a member who left the tenant loses both, although their project row is still there');
select is((select result from t_out where case_name = 'left_tenant_manual'), '0',
  '50 and the tenant-wide object too');

-- ---------------------------------------------------------------- 51-56 what ADR-0014 states
select is((select result from t_out where case_name = 'a1_form'),
  'knowledge/forms/11111111-1111-4111-8111-111111111111/38000000-0000-4000-8000-000000000004.json|71000000-0000-4000-8000-000000000383|null',
  '51 a published form submission returns its row with a null media type: readable, but no file (ADR-0014)');
select is((select result from t_out where case_name = 'a1_note'),
  'knowledge/submissions/11111111-1111-4111-8111-111111111111/38000000-0000-4000-8000-000000000005.json|71000000-0000-4000-8000-000000000384|null',
  '52 and so does a published knowledge submission');
select is((select result from t_out where case_name = 'a1_store_synthetic'), '42501|42501',
  '53 a member cannot store an object under either synthetic key, so there is never a file behind it');
select is((select string_agg(result, ' ' order by case_name desc) from t_out where case_name in ('a1_in_review', 'a2_in_review')),
  '0|no-row no-row', '54 a version awaiting review is neither readable nor citable, and a reviewer cannot cite it either');
select is((select result from t_out where case_name = 'a1_quarantined'), '0|no-row',
  '55 nor is a quarantined one');
select is((select result from t_out where case_name = 'a4_direct_under_c2'), '1',
  '56 a direct Storage read follows the version''s organisation, not the request''s; the RPC refuses it (25)');

select * from finish();
rollback;
