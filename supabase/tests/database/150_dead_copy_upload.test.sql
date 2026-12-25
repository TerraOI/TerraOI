-- T-112, T-211 / #643 and #882: a document whose processing ended for good is marked failed, and a dead
-- copy no longer blocks a new upload of the same file.
-- Migration: supabase/migrations/20261225130000_dead_copy_upload.sql.
--
-- Two uploads at the same moment are 141_same_file_race. Fixture ids: source 61…15000N, version 71…1500NN,
-- job 95…1500NN, session 93…1500NN. Everyone here is a synthetic company1 user: …a1 admin, …a2 member.
begin;
create extension if not exists pgtap with schema extensions;

select plan(24);

create function pg_temp.digest(p_seed text) returns text
language sql immutable as $fn$ select md5('t112-150-' || p_seed) || md5('t112-150-' || p_seed || '-tail') $fn$;

create function pg_temp.vid(n int) returns uuid
language sql immutable as $fn$ select ('71000000-0000-4000-8000-0000001500' || lpad(n::text, 2, '0'))::uuid $fn$;

create function pg_temp.jid(n int) returns uuid
language sql immutable as $fn$ select ('95000000-0000-4000-8000-0000001500' || lpad(n::text, 2, '0'))::uuid $fn$;

create function pg_temp.sid(n int) returns uuid
language sql immutable as $fn$ select ('93000000-0000-4000-8000-0000001500' || lpad(n::text, 2, '0'))::uuid $fn$;

create function pg_temp.session_object(n int) returns text
language sql immutable as $fn$
  select 'knowledge/11111111-1111-4111-8111-111111111111/uploads/' || pg_temp.sid(n) || '/object'
$fn$;

create function pg_temp.version_is(n int) returns text
language sql as $fn$
  select state || '/' || coalesce(failure_note, '-') from public.source_versions where id = pg_temp.vid(n)
$fn$;

-- Registers the content of version n through session s: 'new', 'same' (version n), 'other' (another live
-- version), or the SQLSTATE.
create function pg_temp.upload(s int, n int) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v record;
begin
  perform public.clear_tenant_scope();
  select * into v from public.register_source_version_v1('11111111-1111-4111-8111-111111111111',
    pg_temp.sid(s), pg_temp.digest('v' || n), 4, 'application/pdf');
  return case when v.o_already_uploaded and v.o_source_version_id = pg_temp.vid(n) then 'same/' || v.o_state
              when not v.o_already_uploaded and v.o_source_version_id <> pg_temp.vid(n) then 'new/' || v.o_state
              else 'other/' || v.o_state end;
exception when others then
  return sqlstate::text;
end;
$fn$;

create temp table t_out (case_name text, result text);
grant insert, select on t_out to authenticated;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
insert into job_api.worker_credentials (label, token_hash, executor, organisations)
values ('syn-150-cloud', pg_temp.digest('cloud'), 'cloud_worker', array['11111111-1111-4111-8111-111111111111']::uuid[]);

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000150001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-150', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000150002', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-150-revoke', '00000000-0000-4000-8000-0000000000a1');

insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, published_at
)
select pg_temp.vid(f.n), '11111111-1111-4111-8111-111111111111',
       ('61000000-0000-4000-8000-00000015000' || f.source)::uuid, '51000000-0000-4000-8000-000000000001', f.n,
       '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.digest('v' || f.n),
       'knowledge/11111111-1111-4111-8111-111111111111/fixtures/150-' || f.n, f.state, 'v1',
       case when f.state in ('published', 'superseded') then now() end
  from (values
    (1, 1, 'received'), (2, 1, 'indexing'), (3, 1, 'received'), (4, 1, 'received'), (5, 1, 'revoked'),
    (6, 1, 'awaiting_review'), (7, 1, 'received'),
    (11, 1, 'failed'), (12, 1, 'quarantined'), (13, 1, 'deleting'), (14, 1, 'deleted'), (15, 1, 'published'),
    (16, 1, 'superseded'), (17, 1, 'received'), (18, 1, 'received'), (21, 2, 'received')
  ) as f(n, source, state);

-- 1 aborted; 2 out of attempts; 3 expired with attempts left; 4 handed to the box; 5 on a revoked version;
-- 6 on a version that waits for review; 7 aborted while a second job waits (27); 17 and 18 ended before the
-- rule existed, 18 with a second job that runs (28); 21 on the source that is revoked below.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, last_error, created_at
)
select pg_temp.jid(f.n), '11111111-1111-4111-8111-111111111111', pg_temp.vid(f.version), f.stage, 'cloud_worker',
       f.status, 'public', 'v1', 1, f.attempt,
       case when f.status = 'leased' then 'synthetic-150-lease-' || f.n end,
       case when f.status = 'leased' then now() + f.lease end, 1, f.last_error, now() - interval '40 days'
  from (values
    (1, 1, 'extract', 'leased', 1, interval '5 minutes', null),
    (2, 2, 'index', 'leased', job_api.max_attempts() + 1, interval '-1 minute', null),
    (3, 3, 'index', 'leased', 1, interval '-1 minute', null),
    (4, 4, 'extract', 'leased', 1, interval '5 minutes', null),
    (5, 5, 'extract', 'leased', 1, interval '5 minutes', null),
    (6, 6, 'publish', 'leased', 1, interval '5 minutes', null),
    (7, 7, 'extract', 'leased', 1, interval '5 minutes', null),
    (27, 7, 'index', 'queued', 1, null, null),
    (17, 17, 'extract', 'cancelled', 1, null, 'unsupported_document'),
    (18, 18, 'extract', 'failed', 1, null, 'retries_exhausted'),
    (28, 18, 'index', 'leased', 1, interval '5 minutes', null),
    (21, 21, 'extract', 'queued', 1, null, null)
  ) as f(n, version, stage, status, attempt, lease, last_error);

insert into public.knowledge_upload_sessions (
  id, organisation_id, collection_id, created_by, idempotency_key, filename, object_ref,
  max_size_bytes, state, expires_at
)
select pg_temp.sid(n), '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
       '00000000-0000-4000-8000-0000000000a1', 'dead-150-' || n, 'synthetic.pdf', pg_temp.session_object(n),
       1024, 'awaiting_upload', now() + case when n = 3 then interval '-1 minute' else interval '1 hour' end
  from generate_series(1, 21) n;

-- ---------------------------------------------------------------- 1-8 when a job ends (#882)
insert into t_out
select 'abort_' || n, (select o_outcome from job_api.abort_parse_job_v1(pg_temp.digest('cloud'), pg_temp.jid(n),
                         'synthetic-150-lease-' || n, 1, 'unsupported_document'))
  from unnest(array[1, 5, 6, 7]) n;
insert into t_out select 'lease', o_found::text from job_api.lease_parse_job_v1(pg_temp.digest('cloud'), 'index', 300);
insert into t_out select 'retarget', o_outcome from job_api.retarget_extract_job_v1(pg_temp.digest('cloud'),
  pg_temp.jid(4), 'synthetic-150-lease-4', 1, 'no_text_layer');

select is((select string_agg(result, ' ' order by case_name) from t_out),
  'aborted aborted aborted aborted true retargeted', '1 (control) every worker call was accepted');
select is(pg_temp.version_is(1), 'failed/processing_failed', '2 a job that is aborted ends its document as failed');
select is(
  (select status || '/' || last_error from public.ingestion_jobs where id = pg_temp.jid(2)) || ' ' || pg_temp.version_is(2),
  'failed/retries_exhausted failed/processing_failed', '3 so does a job that ran out of attempts');
select is(pg_temp.version_is(3), 'received/-', '4 a job that is tried again leaves the document alone');
select is(pg_temp.version_is(4), 'received/-', '5 and so does one that is handed to the local box');
select is(pg_temp.version_is(5), 'revoked/-', '6 a revoked document stays revoked');
select is(pg_temp.version_is(6), 'awaiting_review/-', '7 a document that reached review is the reviewer''s to decide');
select is(pg_temp.version_is(7), 'received/-', '8 a document with another job still waiting is not finished');

-- ---------------------------------------------------------------- 9-17 the same file again (#643)
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
set local request.jwt.claim.role = 'authenticated';
set local role authenticated;
do $do$ begin
  perform public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
    '61000000-0000-4000-8000-000000150002', 'synthetic');
end $do$;
insert into t_out select 'up_' || n, pg_temp.upload(n, n) from unnest(array[1, 5, 6, 7, 11, 12, 13, 14, 15, 16, 17, 18, 21]) n;
insert into t_out values ('again', pg_temp.upload(2, 1));
reset role;

select is((select result from t_out where case_name = 'up_1'), 'new/received',
  '9 a file whose processing was aborted is captured again');
select is(
  (select result from t_out where case_name = 'up_21') || ' '
  || (select state from public.source_versions where id = pg_temp.vid(21)),
  'new/received revoked', '10 so is a file that was revoked, and the revoked document stays revoked');
select is((select string_agg(result, ' ' order by case_name) from t_out where case_name in ('up_5', 'up_11', 'up_12', 'up_13', 'up_14')),
  'new/received new/received new/received new/received new/received',
  '11 revoked, failed, quarantined, deleting and deleted copies are all dead');
select is((select string_agg(pg_temp.version_is(n), ' ' order by n) from unnest(array[5, 11, 12, 13, 14]) n),
  'revoked/- failed/- quarantined/- deleting/- deleted/-', '12 and none of them changed');
select is((select string_agg(result, ' ' order by case_name) from t_out where case_name in ('up_6', 'up_15', 'up_16')),
  'same/published same/superseded same/awaiting_review', '13 a copy in use is still the one reported, in its real state');
select is((select result from t_out where case_name = 'up_7') || ' ' || (select result from t_out where case_name = 'up_18'),
  'same/received same/received', '14 a waiting or a running job still blocks a second copy');
select is((select result from t_out where case_name = 'up_17') || ' ' || pg_temp.version_is(17),
  'new/received failed/processing_failed', '15 a job that ended before this rule existed is settled by the upload');
select is((select result from t_out where case_name = 'again'), 'other/received',
  '16 the new copy is live, so uploading the file a third time reports the new copy, not the dead one');
select is(
  (select count(*)::text from public.source_versions where content_hash = pg_temp.digest('v1')) || '/'
  || (select count(*)::text from public.source_versions where content_hash = pg_temp.digest('v1') and state = 'received'),
  '2/1', '17 one dead and one live version hold that content');

-- ---------------------------------------------------------------- 18-22 the second object
set local storage.allow_delete_query = 'true';
insert into storage.objects (bucket_id, name)
select 'knowledge', pg_temp.session_object(n) from unnest(array[1, 3, 6, 7]) n;

create function pg_temp.remove_object(n int) returns int
language sql security invoker as $fn$
  with d as (delete from storage.objects where bucket_id = 'knowledge' and name = pg_temp.session_object(n) returning 1)
  select count(*)::int from d
$fn$;

-- 1 is used by the new version; 3 was never completed and has expired; 6 and 7 are second copies.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('rm_other_member', pg_temp.remove_object(6)::text);
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('rm_in_use', pg_temp.remove_object(1)::text), ('rm_not_completed', pg_temp.remove_object(3)::text),
  ('rm_second_copy', pg_temp.remove_object(6)::text),
  ('read_in_use', (select count(*)::text from storage.objects where name = pg_temp.session_object(1)));
reset role;

select is((select result from t_out where case_name = 'rm_second_copy'), '1',
  '18 the uploader deletes the second copy that their completed upload left');
select is((select result from t_out where case_name = 'rm_in_use'), '0',
  '19 never an object that a version uses');
select is((select result from t_out where case_name = 'rm_other_member') || (select result from t_out where case_name = 'rm_not_completed'),
  '00', '20 nor another member''s, nor that of an upload that was not completed');
select is((select result from t_out where case_name = 'read_in_use'), '0',
  '21 the rule gives no read of an object that a version uses');
update public.organisation_memberships set status = 'suspended'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
insert into t_out values ('rm_suspended', pg_temp.remove_object(7)::text);
reset role;
select is((select result from t_out where case_name = 'rm_suspended'), '0', '22 a suspended member deletes nothing');

-- ---------------------------------------------------------------- 23-24 privileges
select is(
  (select string_agg(r || ':' || has_function_privilege(r, 'public.fail_ended_versions(uuid[])', 'execute'), ' ' order by r)
     from unnest(array['anon', 'authenticated', 'service_role', 'toi_job_api']) r),
  'anon:false authenticated:false service_role:false toi_job_api:false', '23 no role can mark documents failed directly');
select is(
  has_function_privilege('anon', 'public.user_may_delete_duplicate_object(text)', 'execute'), false,
  '24 anon cannot ask about an object');

select * from finish();
rollback;
