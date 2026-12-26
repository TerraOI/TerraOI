-- T-213 / #601: ordinary members read published and superseded versions only; reviewers also read
-- unpublished versions; an uploader still reads the status of their own upload.
-- Migration: supabase/migrations/20261224030000_published_knowledge_reads.sql. Slot 130.
--
-- Seed people: a1 knowledge.admin, in Site A. a2 contributor (knowledge.write), not in Site A.
-- a3 suspended. a4 plain member, in Site A; a reviewer role is given to a4 below. b1 company2.
-- Collections: 51..01 company1 tenant-wide, 51..02 Site A.
-- Fixtures: source 61…1300NN, version 71…1300NN, chunk 81…1300NN. Every version is uploaded by a1
-- unless noted, so a2 is a same-collection member who did not upload it.
begin;
create extension if not exists pgtap with schema extensions;

select plan(42);

-- ---------------------------------------------------------------- helpers
create function pg_temp.try_scope(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  perform public.set_tenant_scope(p_organisation_id);
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

-- Rows of one version the caller sees in the five tables, as 'versions/chunks/embeddings/artifacts/jobs'.
create function pg_temp.seen(p_version uuid) returns text
language sql stable security invoker as $fn$
  select (select count(*) from public.source_versions v where v.id = p_version)::text || '/'
      || (select count(*) from public.knowledge_chunks c where c.source_version_id = p_version)::text || '/'
      || (select count(*) from public.chunk_embeddings e
           where e.chunk_id = ('81000000-0000-4000-8000-0000001300' || right(p_version::text, 2))::uuid)::text || '/'
      || (select count(*) from public.extraction_artifacts a where a.source_version_id = p_version)::text || '/'
      || (select count(*) from public.ingestion_jobs j where j.source_version_id = p_version)::text;
$fn$;

-- The same five counts for a set of versions, joined in version order.
create function pg_temp.seen_all(p_versions uuid[]) returns text
language sql stable security invoker as $fn$
  select string_agg(pg_temp.seen(u.v), ' ' order by u.ord)
    from unnest(p_versions) with ordinality as u(v, ord);
$fn$;

create function pg_temp.status(p_organisation_id uuid, p_session_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  select s.o_version_state || '/' || s.o_waiting_for_box::text into v_answer
    from public.knowledge_upload_status_v1(p_organisation_id, p_session_id) s;
  if not found then
    return 'no-row';
  end if;
  return v_answer;
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.digest(p_seed text) returns text
language sql immutable as $fn$
  select md5('t213-130-' || p_seed) || md5('t213-130-' || p_seed || '-tail');
$fn$;

create function pg_temp.vec() returns extensions.vector
language sql immutable as $fn$
  select ('[' || string_agg('0.5', ',') || ']')::extensions.vector from generate_series(1, 1024);
$fn$;

create function pg_temp.v(p_n text) returns uuid
language sql immutable as $fn$
  select ('71000000-0000-4000-8000-0000001300' || p_n)::uuid;
$fn$;

-- One source, one version, one chunk, one embedding, one artifact and one extract job.
create function pg_temp.mk(p_n text, p_collection_id uuid, p_uploader uuid, p_state text) returns void
language plpgsql as $fn$
declare
  v_org uuid;
  v_class text;
  v_index uuid;
  v_source uuid := ('61000000-0000-4000-8000-0000001300' || p_n)::uuid;
  v_version uuid := pg_temp.v(p_n);
  v_chunk uuid := ('81000000-0000-4000-8000-0000001300' || p_n)::uuid;
begin
  select c.organisation_id, c.data_class into v_org, v_class
    from public.knowledge_collections c where c.id = p_collection_id;
  select i.id into v_index from public.embedding_indexes i
   where i.organisation_id = v_org and i.index_key = 'corpus' and i.generation = 1;
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
    values (v_source, v_org, p_collection_id, 'upload', 'synthetic-130-' || p_n, p_uploader);
  insert into public.source_versions (
    id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
    object_ref, state, parser_generation, body_text, published_at
  ) values (
    v_version, v_org, v_source, p_collection_id, 1, p_uploader, v_class, pg_temp.digest('v' || p_n),
    'knowledge/' || v_org || '/uploads/13000000-0000-4000-8000-0000000000' || p_n || '/object',
    p_state, 'v1', 'Synthetic body ' || p_n,
    case when p_state in ('published', 'superseded', 'revoked') then now() end
  );
  insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
    values (v_chunk, v_org, v_version, 0, '{"page": 1}', 'Synthetic passage ' || p_n || '.', v_class);
  insert into public.chunk_embeddings (organisation_id, chunk_id, index_id, index_generation, embedding)
    values (v_org, v_chunk, v_index, 1, pg_temp.vec());
  insert into public.ingestion_jobs (
    id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation, index_generation
  ) values (
    ('95000000-0000-4000-8000-0000001300' || p_n)::uuid, v_org, v_version, 'extract', 'local_box', 'queued',
    v_class, 'v1', 1
  );
  insert into public.extraction_artifacts (
    organisation_id, source_version_id, job_id, stage, parser_generation, index_generation, artifact_index,
    body_text, producer, data_class, fence
  ) values (
    v_org, v_version, ('95000000-0000-4000-8000-0000001300' || p_n)::uuid, 'extract', 'v1', 1, 0,
    'Synthetic artifact ' || p_n || '.', 'local_box', v_class, 1
  );
end;
$fn$;

create function pg_temp.session(p_n text, p_creator uuid, p_version uuid) returns void
language plpgsql as $fn$
declare v_org uuid; v_col uuid; v_src uuid;
begin
  select s.organisation_id, s.collection_id, s.source_id into v_org, v_col, v_src
    from public.source_versions s where s.id = p_version;
  insert into public.knowledge_upload_sessions (
    id, organisation_id, collection_id, created_by, idempotency_key, filename, object_ref,
    max_size_bytes, state, source_id, source_version_id, expires_at
  ) values (
    ('93000000-0000-4000-8000-0000001300' || p_n)::uuid, v_org, v_col, p_creator,
    'status-130-' || p_n, 'synthetic.pdf',
    'knowledge/' || v_org || '/uploads/13000000-0000-4000-8000-0000000001' || p_n || '/object',
    1024, 'completed', v_src, p_version, now() + interval '1 hour'
  );
end;
$fn$;

create temp table t_out (case_name text, result text);
grant insert, select on t_out to authenticated;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- 01 awaiting_review, 02 failed, 03 received, 04 published, 05 superseded, 06 revoked: all uploaded by a1
-- in the tenant-wide collection. 07 awaiting_review in Site A, uploaded by a1.
-- 08 received uploaded by a2 (the uploader). 09 received uploaded by a1, with a2's session
-- onto it (content dedup). 0a awaiting_review in company2.
do $fx$
begin
  perform pg_temp.mk('01', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'awaiting_review');
  perform pg_temp.mk('02', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'failed');
  perform pg_temp.mk('03', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'received');
  perform pg_temp.mk('04', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'published');
  perform pg_temp.mk('05', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'superseded');
  perform pg_temp.mk('06', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'revoked');
  perform pg_temp.mk('07', '51000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a1', 'awaiting_review');
  perform pg_temp.mk('08', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'received');
  perform pg_temp.mk('09', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'received');
  perform pg_temp.mk('0a', '52000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000b1', 'awaiting_review');
  -- The uploader's own session, as a real upload has: it must not open the version to anyone else (5, 6).
  perform pg_temp.session('01', '00000000-0000-4000-8000-0000000000a1', pg_temp.v('01'));
  perform pg_temp.session('02', '00000000-0000-4000-8000-0000000000a1', pg_temp.v('02'));
  perform pg_temp.session('08', '00000000-0000-4000-8000-0000000000a2', pg_temp.v('08'));
  perform pg_temp.session('09', '00000000-0000-4000-8000-0000000000a2', pg_temp.v('09'));
end;
$fx$;

insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000001301', '11111111-1111-4111-8111-111111111111', 'reviewer_130', 'Knowledge reviewer (130)'),
  ('31000000-0000-4000-8000-000000001302', '11111111-1111-4111-8111-111111111111', 'review_read_130', 'Review read (130)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000001301', 'knowledge.review', 'write'),
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000001302', 'knowledge.review', 'read');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000001301'::uuid
  from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111'
   and m.user_id = '00000000-0000-4000-8000-0000000000a4';

-- ---------------------------------------------------------------- 1-3 the artifact home stays closed
select is(has_table_privilege('authenticated', 'public.extraction_artifacts', 'select'), false,
  '1 no request role reads extraction_artifacts directly, so the policy below is exercised under a transaction-local grant');
-- Transaction-local so the artifact policy can be read as a member; rolled back with the file.
grant select on public.extraction_artifacts to authenticated;

-- ---------------------------------------------------------------- fixtures seen by the owner
select is(pg_temp.seen_all(array[pg_temp.v('01'), pg_temp.v('02'), pg_temp.v('03'), pg_temp.v('04'), pg_temp.v('05')]),
  '1/1/1/1/1 1/1/1/1/1 1/1/1/1/1 1/1/1/1/1 1/1/1/1/1',
  '2 control: every fixture version has one row in each of the five tables');
select is((select count(*)::int from public.source_versions where id in (pg_temp.v('01'), pg_temp.v('02')) and state in ('awaiting_review', 'failed')),
  2, '3 control: the waiting and rejected fixture versions exist');

-- ---------------------------------------------------------------- as members
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('a2_scope', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values
  ('a2_waiting', pg_temp.seen(pg_temp.v('01'))),
  ('a2_rejected', pg_temp.seen(pg_temp.v('02'))),
  ('a2_received', pg_temp.seen(pg_temp.v('03'))),
  ('a2_published', pg_temp.seen(pg_temp.v('04'))),
  ('a2_superseded', pg_temp.seen(pg_temp.v('05'))),
  ('a2_revoked', pg_temp.seen(pg_temp.v('06'))),
  ('a2_own', pg_temp.seen(pg_temp.v('08'))),
  ('a2_own_session', pg_temp.seen(pg_temp.v('09'))),
  ('a2_status_own', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000130008')),
  ('a2_status_session', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000130009')),
  ('a2_readable_fn', public.source_version_is_readable(pg_temp.v('01'))::text);
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values ('a4_scope', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values
  ('a4_waiting', pg_temp.seen(pg_temp.v('01'))),
  ('a4_rejected', pg_temp.seen(pg_temp.v('02'))),
  ('a4_site_a', pg_temp.seen(pg_temp.v('07')));
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('a1_scope', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values
  ('a1_waiting', pg_temp.seen(pg_temp.v('01'))),
  ('a1_rejected', pg_temp.seen(pg_temp.v('02'))),
  ('a1_revoked', pg_temp.seen(pg_temp.v('06'))),
  ('a1_site_a', pg_temp.seen(pg_temp.v('07'))),
  ('a1_status_other', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000130008'));
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values ('b1_scope', pg_temp.try_scope('22222222-2222-4222-8222-222222222222'));
insert into t_out values
  ('b1_c1_waiting', pg_temp.seen(pg_temp.v('01'))),
  ('b1_own_waiting', pg_temp.seen(pg_temp.v('0a')));
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('a1_scope_again_' || (select count(*) from t_out), pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values ('a3_all', pg_temp.seen_all(array[pg_temp.v('01'), pg_temp.v('04')]));
reset role;

select is((select result from t_out where case_name = 'a2_scope'), 'ok',
  '4 the contributor scopes to company1');
select is((select result from t_out where case_name = 'a2_waiting'), '0/0/0/0/0',
  '5 a member of the same collection without review rights sees no row of a waiting version in any of the five tables');
select is((select result from t_out where case_name = 'a2_rejected'), '0/0/0/0/0',
  '6 nor of a rejected version');
select is((select result from t_out where case_name = 'a2_received'), '0/0/0/0/0',
  '7 nor of a received version: only published and superseded are open to ordinary members');
select is((select result from t_out where case_name = 'a2_published'), '1/1/1/1/1',
  '8 the same member reads a published version in all five tables');
select is((select result from t_out where case_name = 'a2_superseded'), '1/1/1/1/1',
  '9 and a superseded version');
select is((select result from t_out where case_name = 'a2_revoked'), '0/0/0/0/0',
  '10 a revoked version stays unreadable');
select is((select result from t_out where case_name = 'a2_readable_fn'), 'true',
  '11 source_version_is_readable is unchanged: the waiting version is still readable through it');

select is((select result from t_out where case_name = 'a2_own'), '1/0/0/0/1',
  '12 an uploader reads their own unpublished version and its job, and none of its chunks, vectors or artifacts');
select is((select result from t_out where case_name = 'a2_own_session'), '1/0/0/0/1',
  '13 so does the owner of an upload session that deduplicated onto another member''s unpublished version');
select is((select result from t_out where case_name = 'a2_status_own'), 'received/true',
  '14 an uploader still sees the status of their own upload through knowledge_upload_status_v1');
select is((select result from t_out where case_name = 'a2_status_session'), 'received/true',
  '15 and the status of their own session onto a deduplicated version');
select is((select result from t_out where case_name = 'a1_status_other'), 'no-row',
  '16 another member still cannot read that upload''s status');

select is((select result from t_out where case_name = 'a4_waiting'), '1/1/1/1/1',
  '17 a knowledge.review holder reads the waiting version in all five tables');
select is((select result from t_out where case_name = 'a4_rejected'), '1/1/1/1/1',
  '18 and the rejected version');
select is((select result from t_out where case_name = 'a4_site_a'), '1/1/1/1/1',
  '19 and a waiting version of the project they belong to');
select is((select result from t_out where case_name = 'a1_waiting'), '1/1/1/1/1',
  '20 a knowledge.admin holder reads the waiting version in all five tables');
select is((select result from t_out where case_name = 'a1_rejected'), '1/1/1/1/1',
  '21 and the rejected version');
select is((select result from t_out where case_name = 'a1_revoked'), '0/0/0/0/0',
  '22 review rights do not reopen a revoked version');
select is((select result from t_out where case_name = 'a1_site_a'), '1/1/1/1/1',
  '23 a reviewer in Site A reads its waiting version');
select is((select result from t_out where case_name = 'b1_c1_waiting'), '0/0/0/0/0',
  '24 another tenant''s member sees no company1 waiting row');
select is((select result from t_out where case_name = 'b1_own_waiting'), '1/0/0/0/1',
  '25 company2''s owner, who uploaded it, reads their own waiting version and job');
select is((select result from t_out where case_name = 'a3_all'), '0/0/0/0/0 0/0/0/0/0',
  '26 a deactivated member sees nothing, published or waiting');

-- ---------------------------------------------------------------- 27-29 reviewer outside the project, and a read-level review permission
-- a4 leaves Site A; a2 is given knowledge.review at read, which is not a review right (FAQ-0015).
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a4';
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000001302'::uuid
  from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111'
   and m.user_id = '00000000-0000-4000-8000-0000000000a2';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values ('a4_left', pg_temp.seen(pg_temp.v('07')));
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('a2_review_read', pg_temp.seen(pg_temp.v('01')));
reset role;

select is((select result from t_out where case_name = 'a4_left'), '0/0/0/0/0',
  '27 a reviewer outside Site A sees no waiting row of that project');
select is((select result from t_out where case_name = 'a2_review_read'), '0/0/0/0/0',
  '28 knowledge.review at read is not a review right, so the waiting version stays hidden');
select is((select result from t_out where case_name = 'b1_scope'), 'ok',
  '29 company2''s owner scopes to company2');

-- ---------------------------------------------------------------- 30-33 the policies themselves
select is((select count(*)::int from pg_policies
            where schemaname = 'public'
              and policyname in ('source_versions_scoped_read', 'knowledge_chunks_scoped_read',
                                 'chunk_embeddings_scoped_read', 'extraction_artifacts_scoped_read',
                                 'ingestion_jobs_scoped_read')
              and cmd = 'SELECT' and roles = '{authenticated}'),
  5, '30 each of the five tables keeps one authenticated SELECT policy under its old name');
select is((select count(*)::int from pg_policies
            where schemaname = 'public'
              and tablename in ('source_versions', 'knowledge_chunks', 'chunk_embeddings', 'extraction_artifacts', 'ingestion_jobs')),
  5, '31 and no second, looser policy sits beside any of them');
select is((select prosecdef from pg_proc where oid = 'public.knowledge_upload_status_v1(uuid, uuid)'::regprocedure), false,
  '32 knowledge_upload_status_v1 still runs with the caller''s own rights');
select is((select string_agg(tablename || '=' || case
                    when qual like '%source_version_status_is_readable%' then 'status'
                    -- #918: once per query. A vector is readable when its passage is.
                    when qual like '%readable_content_version_ids%' then 'versions'
                    when tablename = 'chunk_embeddings' and qual like '%FROM knowledge_chunks%' then 'passages'
                    when qual like '%source_version_content_is_readable%' or qual like '%chunk_content_is_readable%' then 'content'
                    else 'other' end, ',' order by tablename)
             from pg_policies
            where schemaname = 'public'
              and tablename in ('source_versions', 'knowledge_chunks', 'chunk_embeddings', 'extraction_artifacts', 'ingestion_jobs')),
  'chunk_embeddings=passages,extraction_artifacts=content,ingestion_jobs=status,knowledge_chunks=versions,source_versions=status',
  '33 content tables use the content predicate, and the two status tables use the status predicate');
select is((select prosrc like '%public.source_version_content_is_readable(v.id)%' from pg_proc
            where oid = 'public.readable_content_version_ids()'::regprocedure), true,
  '33b and the function behind the passage policy asks source_version_content_is_readable about each version (#918)');

-- The narrower predicates already contain the audience rule. Calling it again in the policy doubled the
-- access checks of every search. extraction_artifacts keeps both calls: 045 test 107 pins its text, and
-- no search reads that table.
select is((select string_agg(tablename, ',' order by tablename)
             from pg_policies
            where schemaname = 'public'
              and tablename in ('source_versions', 'knowledge_chunks', 'chunk_embeddings', 'extraction_artifacts', 'ingestion_jobs')
              and (qual like '%chunk_is_readable%' or qual like '%source_version_is_readable%')),
  'extraction_artifacts',
  '33a the search policies and the two status policies check access once per row, not twice');

-- ---------------------------------------------------------------- 34-40 the helper predicates
select is(has_function_privilege('anon', 'public.source_version_content_is_readable(uuid)', 'execute'), false,
  '34 anon cannot execute source_version_content_is_readable');
select is(has_function_privilege('authenticated', 'public.source_version_content_is_readable(uuid)', 'execute'), true,
  '35 authenticated executes it, because the policies call it');
select is(has_function_privilege('anon', 'public.chunk_content_is_readable(uuid)', 'execute'), false,
  '36 anon cannot execute chunk_content_is_readable');
select is(has_function_privilege('authenticated', 'public.chunk_content_is_readable(uuid)', 'execute'), true,
  '37 authenticated executes chunk_content_is_readable');
select is(has_function_privilege('anon', 'public.source_version_status_is_readable(uuid)', 'execute'), false,
  '38 anon cannot execute source_version_status_is_readable');
select is(has_function_privilege('authenticated', 'public.source_version_status_is_readable(uuid)', 'execute'), true,
  '39 authenticated executes source_version_status_is_readable');
select is((select count(*)::int from pg_proc p
            where p.oid in ('public.source_version_content_is_readable(uuid)'::regprocedure,
                            'public.chunk_content_is_readable(uuid)'::regprocedure,
                            'public.source_version_status_is_readable(uuid)'::regprocedure)
              and p.prosecdef
              and exists (select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) cfg where cfg like 'search_path=%')),
  3, '40 the three predicates are SECURITY DEFINER with a pinned search_path');

select * from finish();
rollback;
