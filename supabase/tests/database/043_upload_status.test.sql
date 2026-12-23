-- T-211 failure box: a scan waiting for the local box reads as "queued for OCR", to its uploader only.
-- Migration: supabase/migrations/20261223110000_upload_status_read.sql.
--
-- 045 test 136 already proves a cloud credential cannot lease a box job, 93 and 95 that nothing moves a
-- job back or names a vendor, and 184 that a retarget leaves the version alone. 22-24 here add what 045 does
-- not assert: with no box leasing, the waiting job's whole row and its version stay unchanged.
--
-- Seed users: …a1 and …a2 company1, active; …a3 suspended in company1; …a4 active in BOTH tenants;
-- …b1 company2. Fixture ids end in the same number: version 71…043N, job 95…043N, session 93…043N.
begin;
create extension if not exists pgtap with schema extensions;

select plan(26);

-- ---------------------------------------------------------------- helpers
-- 'state/waiting', 'no-row', or the SQLSTATE. No tenant scope is carried in.
create function pg_temp.status(p_organisation_id uuid, p_session_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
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
  select md5('t211-043-' || p_seed) || md5('t211-043-' || p_seed || '-tail');
$fn$;

-- Every extract job this credential can lease, until it is told there is nothing left.
create function pg_temp.lease_all(p_token_hash text) returns uuid[]
language plpgsql as $fn$
declare
  v_jobs uuid[] := '{}';
  v_lease record;
begin
  for i in 1..200 loop
    select * into v_lease from job_api.lease_parse_job_v1(p_token_hash, 'extract', 300);
    if not v_lease.o_found then
      return v_jobs;
    end if;
    v_jobs := v_jobs || v_lease.o_job_id;
  end loop;
  raise exception 'the queue did not drain in 200 leases';
end;
$fn$;

create temp table t_out (case_name text, result text);
create temp table t_before (job jsonb, version jsonb);
create temp table t_cloud (jobs uuid[]);
grant insert, select on t_out to authenticated;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000430', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-043', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000437', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-043-revoked', '00000000-0000-4000-8000-0000000000a1');

-- 1 received, as capture leaves it; 2 extracting; 3 leased by the box; 4 still the cloud's; 5 published
-- with a leftover job; 6 waiting only under an older parser generation; 7 on the source revoked below.
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, published_at
)
select ('71000000-0000-4000-8000-00000000043' || f.n)::uuid, '11111111-1111-4111-8111-111111111111',
       f.source_id::uuid, '51000000-0000-4000-8000-000000000001', f.n,
       '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.digest('v' || f.n),
       'knowledge/11111111-1111-4111-8111-111111111111/uploads/43000000-0000-4000-8000-00000000000' || f.n || '/object',
       f.state, f.parser_generation, case when f.state = 'published' then now() end
  from (values
    (1, '61000000-0000-4000-8000-000000000430', 'received', 'v1'),
    (2, '61000000-0000-4000-8000-000000000430', 'extracting', 'v1'),
    (3, '61000000-0000-4000-8000-000000000430', 'extracting', 'v1'),
    (4, '61000000-0000-4000-8000-000000000430', 'extracting', 'v1'),
    (5, '61000000-0000-4000-8000-000000000430', 'published', 'v1'),
    (6, '61000000-0000-4000-8000-000000000430', 'extracting', 'v2'),
    (7, '61000000-0000-4000-8000-000000000437', 'extracting', 'v1')
  ) as f(n, source_id, state, parser_generation);

-- Older than every other job, so a lease that ignored the executor would take these first.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, last_error, created_at
)
select ('95000000-0000-4000-8000-00000000043' || f.n)::uuid, '11111111-1111-4111-8111-111111111111',
       ('71000000-0000-4000-8000-00000000043' || f.n)::uuid, 'extract', f.executor, f.status, 'public',
       'v1', 1, 2, f.lease_token, case when f.lease_token is not null then now() + interval '5 minutes' end,
       2, case when f.executor = 'local_box' then 'no_text_layer' end, now() - interval '30 days'
  from (values
    (1, 'local_box', 'queued', null),
    (2, 'local_box', 'queued', null),
    (3, 'local_box', 'leased', 'synthetic-043-box-lease'),
    (4, 'cloud_worker', 'queued', null),
    (5, 'local_box', 'queued', null),
    (6, 'local_box', 'queued', null),
    (7, 'local_box', 'queued', null)
  ) as f(n, executor, status, lease_token);

-- …a1's sessions 1-7 onto those versions; 8 is …a1's, never completed; 9 is suspended …a3's and 0 is
-- …a4's, both onto version 2 (the content-dedup outcome: two sessions, one version).
insert into public.knowledge_upload_sessions (
  id, organisation_id, collection_id, created_by, idempotency_key, filename, object_ref,
  max_size_bytes, state, source_id, source_version_id, expires_at
)
select ('93000000-0000-4000-8000-00000000043' || f.n)::uuid, '11111111-1111-4111-8111-111111111111',
       '51000000-0000-4000-8000-000000000001', ('00000000-0000-4000-8000-0000000000' || f.who)::uuid,
       'status-043-' || f.n, 'synthetic.pdf',
       'knowledge/11111111-1111-4111-8111-111111111111/uploads/43000000-0000-4000-8000-00000000010' || f.n || '/object',
       1024, case when v.id is null then 'awaiting_upload' else 'completed' end, v.source_id, v.id,
       now() + interval '1 hour'
  from (values (1, 'a1', 1), (2, 'a1', 2), (3, 'a1', 3), (4, 'a1', 4), (5, 'a1', 5), (6, 'a1', 6),
               (7, 'a1', 7), (8, 'a1', null), (9, 'a3', 2), (0, 'a4', 2)) as f(n, who, version_n)
  left join public.source_versions v
    on v.id = ('71000000-0000-4000-8000-00000000043' || f.version_n)::uuid;

-- ---------------------------------------------------------------- 1-4 shape and privileges
select is(has_function_privilege('anon', 'public.knowledge_upload_status_v1(uuid, uuid)', 'execute'), false,
  '1 anon cannot execute knowledge_upload_status_v1');
select is(has_function_privilege('service_role', 'public.knowledge_upload_status_v1(uuid, uuid)', 'execute'), false,
  '2 neither can service_role: it is the uploader''s own read');
select is(
  (select array_to_string(proargnames, ',') || '|' || provolatile::text || '|' || prosecdef::text
     from pg_proc where oid = 'public.knowledge_upload_status_v1(uuid, uuid)'::regprocedure),
  'p_organisation_id,p_upload_session_id,o_version_state,o_waiting_for_box|v|false',
  '3 organisation first, two answer columns and no other, the caller''s rights (FAQ-0011)');
select ok(
  (select prosrc ~ '^\s*begin\s+perform public\.set_tenant_scope\(p_organisation_id\);'
     from pg_proc where oid = 'public.knowledge_upload_status_v1(uuid, uuid)'::regprocedure),
  '4 the scope is the first statement');

-- ---------------------------------------------------------------- as each caller
set local role authenticated;

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out
  select 'a1_' || n, pg_temp.status('11111111-1111-4111-8111-111111111111',
                                    ('93000000-0000-4000-8000-00000000043' || n)::uuid)
    from generate_series(0, 9) n;
insert into t_out values
  ('a1_unknown', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-0000000004ff')),
  ('a1_null_org', pg_temp.status(null, '93000000-0000-4000-8000-000000000432'));

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values
  ('a2_other', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000000432'));

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values
  ('a3_own', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000000439')),
  ('a3_unknown', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-0000000004ff'));

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values
  ('a4_own', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000000430')),
  ('a4_own_in_c2', pg_temp.status('22222222-2222-4222-8222-222222222222', '93000000-0000-4000-8000-000000000430'));

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values
  ('b1_in_c2', pg_temp.status('22222222-2222-4222-8222-222222222222', '93000000-0000-4000-8000-000000000432')),
  ('b1_in_c1', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000000432')),
  ('b1_in_c1_unknown', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-0000000004ff'));

set local request.jwt.claim.sub = '';
insert into t_out values
  ('nobody', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000000432'));
reset role;

-- ---------------------------------------------------------------- 5-10 what the uploader reads
select is((select result from t_out where case_name = 'a1_2'), 'extracting/true',
  '5 a scan whose extract job is queued for the box is waiting');
select is((select result from t_out where case_name = 'a1_1'), 'received/true',
  '6 and so is one still in `received`, which is where capture leaves it');
select is((select result from t_out where case_name = 'a1_3'), 'extracting/false',
  '7 once the box holds the lease it is not waiting');
select is((select result from t_out where case_name = 'a1_4'), 'extracting/false',
  '8 a queued cloud job is not waiting for the box');
select is((select result from t_out where case_name = 'a1_5'), 'published/false',
  '9 a published version is not waiting, whatever job is left over');
select is((select result from t_out where case_name = 'a1_6'), 'extracting/false',
  '10 a job of an older parser generation does not count');

-- ---------------------------------------------------------------- 11-20 everyone and everything else
select is((select result from t_out where case_name = 'a1_unknown'), 'no-row',
  '11 an unknown upload gets no row');
select is((select result from t_out where case_name = 'a1_8'), 'no-row',
  '12 an upload that never completed gets the same');
select is((select result from t_out where case_name = 'a2_other'), 'no-row',
  '13 another member of the tenant gets the same, although the version is readable to them');
select is((select result from t_out where case_name = 'a1_0'), 'no-row',
  '14 so does an uploader asking for a colleague''s session onto the same version');
select is((select result from t_out where case_name = 'a4_own'), 'extracting/true',
  '15 control: that colleague reads it');
select is((select result from t_out where case_name = 'a4_own_in_c2'), 'no-row',
  '16 but not under their other tenant');
select is((select result from t_out where case_name = 'b1_in_c2'), 'no-row',
  '17 another tenant''s member gets no row from their own tenant');
select is((select result from t_out where case_name = 'b1_in_c1') || '|'
          || (select result from t_out where case_name = 'b1_in_c1_unknown'), '28000|28000',
  '18 and cannot scope to this one: the refusal is the same for an upload that exists and one that does not');
select is((select result from t_out where case_name = 'a3_own') || '|'
          || (select result from t_out where case_name = 'a3_unknown'), '28000|28000',
  '19 a suspended member is refused before any upload is looked at, their own included (§4.2)');
select is((select result from t_out where case_name = 'nobody') || '|'
          || (select result from t_out where case_name = 'a1_null_org'), '28000|22023',
  '20 no signed-in user, and no organisation, are refused');

-- ---------------------------------------------------------------- 21 access that ends
-- 21 pairs with the answer the same call gave above, so the revocation alone made the difference.
update public.knowledge_sources
   set lifecycle_state = 'revoked', revoked_at = now()
 where id = '61000000-0000-4000-8000-000000000437';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('a1_revoked', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-000000000437'));
reset role;
select is((select result from t_out where case_name = 'a1_7') || '|'
          || (select result from t_out where case_name = 'a1_revoked'), 'extracting/true|no-row',
  '21 once the source is revoked its uploader gets the not-found answer too');

-- ---------------------------------------------------------------- 22-25 never re-routed (§7.2)
insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('syn-043-cloud', pg_temp.digest('cloud'), 'cloud_worker', array['11111111-1111-4111-8111-111111111111']::uuid[]),
  ('syn-043-box', pg_temp.digest('box'), 'local_box', array['11111111-1111-4111-8111-111111111111']::uuid[]);
insert into t_before
  select to_jsonb(j), to_jsonb(v)
    from public.ingestion_jobs j join public.source_versions v on v.id = j.source_version_id
   where j.id = '95000000-0000-4000-8000-000000000432';
insert into t_cloud select pg_temp.lease_all(pg_temp.digest('cloud'));
select ok((select '95000000-0000-4000-8000-000000000434'::uuid = any (jobs) from t_cloud),
  '22 control: a cloud credential that drains its queue takes the cloud job');
select ok((select not ('95000000-0000-4000-8000-000000000432'::uuid = any (jobs)) from t_cloud),
  '23 and is never given the scan that waits for the box');
select ok(
  (select b.job = to_jsonb(j) and b.version = to_jsonb(v)
     from t_before b, public.ingestion_jobs j join public.source_versions v on v.id = j.source_version_id
    where j.id = '95000000-0000-4000-8000-000000000432'),
  '24 whose job and version are unchanged, column for column');
select ok('95000000-0000-4000-8000-000000000432'::uuid = any (pg_temp.lease_all(pg_temp.digest('box'))),
  '25 and the box takes it when it next asks');

-- ---------------------------------------------------------------- 26 the uploader leaves the project (§6.2)
-- …a1's upload onto the seed's Site A version, read before and after …a1 leaves Site A. The upload, the
-- version and the tenant membership stay, so losing the project is the only difference.
insert into public.knowledge_upload_sessions (
  id, organisation_id, collection_id, created_by, idempotency_key, filename, object_ref,
  max_size_bytes, state, source_id, source_version_id, expires_at
) values
  ('93000000-0000-4000-8000-00000000043a', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a1',
   'status-043-site-a', 'synthetic.pdf',
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/43000000-0000-4000-8000-00000000010a/object',
   1024, 'completed', '61000000-0000-4000-8000-000000000002', '71000000-0000-4000-8000-000000000002',
   now() + interval '1 hour');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('a1_in_project', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-00000000043a'));
reset role;
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001'
   and user_id = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
insert into t_out values
  ('a1_left_project', pg_temp.status('11111111-1111-4111-8111-111111111111', '93000000-0000-4000-8000-00000000043a'));
reset role;
select is((select result from t_out where case_name = 'a1_in_project') || '|'
          || (select result from t_out where case_name = 'a1_left_project'), 'published/false|no-row',
  '26 an uploader who has left the project gets the not-found answer for their own upload');

select * from finish();
rollback;
