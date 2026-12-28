-- T-113, #552: job_api.embedding_indexes_for_lease_v1 and job_api.release_index_job_v1
-- (supabase/migrations/20261223120000_embedding_index_for_lease.sql).
-- Same idiom as 047: privileged calls run as the test role; request-role negatives switch role.
-- Synthetic fixtures only; the two organisations' indexes come from supabase/seed.sql.

begin;
create extension if not exists pgtap with schema extensions;

select plan(78);

create function pg_temp.syn_hash(p_seed text) returns text
language sql immutable as $fn$
  select md5('t113-embed-idx-' || p_seed) || md5('t113-embed-idx-' || p_seed || '-tail');
$fn$;

select ok(
  has_function_privilege('toi_job_api', 'job_api.embedding_indexes_for_lease_v1(text,uuid,text,bigint)', 'execute'),
  '1 toi_job_api holds EXECUTE');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, 'job_api.embedding_indexes_for_lease_v1(text,uuid,text,bigint)', 'execute')),
  0, '2 no request role holds EXECUTE');
select ok(
  not has_table_privilege('toi_job_api', 'public.embedding_indexes', 'select'),
  '3 toi_job_api still cannot read the table itself');

insert into job_api.worker_credentials (label, token_hash, executor, organisations, revoked_at) values
  ('syn-t113-embed-c1', pg_temp.syn_hash('c1'), 'cloud_worker',
   array['11111111-1111-4111-8111-111111111111']::uuid[], null),
  ('syn-t113-embed-c2', pg_temp.syn_hash('c2'), 'cloud_worker',
   array['22222222-2222-4222-8222-222222222222']::uuid[], null);

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000005201', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'syn-t113-embed-s5201',
   '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation, body_text
) values (
  '71000000-0000-4000-8000-000000005201', '11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000005201', '51000000-0000-4000-8000-000000000001', 1,
  '00000000-0000-4000-8000-0000000000a1', 'internal', pg_temp.syn_hash('s5201v1'),
  'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000005201/v1.pdf',
  'extracting', 'v1', null
);
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, attempt, lease_fence, lease_token, lease_expires_at
) values (
  '95000000-0000-4000-8000-000000005201', '11111111-1111-4111-8111-111111111111',
  '71000000-0000-4000-8000-000000005201', 'index', 'cloud_worker', 'leased', 'internal',
  'v1', 1, 1, 7, 'syn-embed-lease-5201', now() + interval '5 minutes'
);

create function pg_temp.read_index(p_hash text, p_token text, p_fence bigint)
returns table (found boolean, class text, index_id uuid, provider text, dims integer, gen integer, cleared text[])
language sql as $fn$
  select o_found, o_data_class, o_index_id, o_provider_key, o_dimensions, o_generation, o_cleared_for
    from job_api.embedding_indexes_for_lease_v1(p_hash, '95000000-0000-4000-8000-000000005201', p_token, p_fence);
$fn$;

select results_eq(
  $$ select * from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 7) $$,
  $$ values (true, 'internal'::text, '91000000-0000-4000-8000-000000000001'::uuid, 'workers_ai'::text, 1024, 1,
             array['public', 'internal', 'client_confidential']::text[]) $$,
  '4 a live lease reads its own organisation''s active index, and no other organisation''s');

select is((select found from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 8)), false,
  '5 a stale fence reads nothing');
select is((select found from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-other-lease', 7)), false,
  '6 a wrong lease token reads nothing');
select results_eq(
  $$ select * from pg_temp.read_index(pg_temp.syn_hash('c2'), 'syn-embed-lease-5201', 7) $$,
  $$ values (false, null::text, null::uuid, null::text, null::integer, null::integer, null::text[]) $$,
  '7 another organisation''s credential learns nothing, not even the class');
select throws_ok(
  $$ select * from pg_temp.read_index('not-a-digest', 'syn-embed-lease-5201', 7) $$, '22023', null,
  '8 a credential that is not a digest is refused');

update public.source_versions set data_class = 'client_confidential'
 where id = '71000000-0000-4000-8000-000000005201';
select is((select class from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 7)),
  'client_confidential', '9 a version raised after the job was queued answers its class now');

insert into public.embedding_indexes (
  organisation_id, index_key, provider_key, model, dimensions, metric, generation, status, cleared_for
) values
  ('11111111-1111-4111-8111-111111111111', 'corpus', 'workers_ai', 'synthetic-next', 1024, 'cosine', 2,
   'building', array['public']::text[]);
select is((select count(*)::int from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 7)), 1,
  '10 an index still being built is not offered');

update public.embedding_indexes set status = 'retired' where id = '91000000-0000-4000-8000-000000000001';
select results_eq(
  $$ select found, index_id from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 7) $$,
  $$ values (true, null::uuid) $$,
  '11 a live lease with no active index is one found row with no index');

update public.embedding_indexes set status = 'active'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and generation = 2;
select is((select gen from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 7)), 2,
  '12 an active index at another generation than the job''s is shown, so the worker can wait');

update public.ingestion_jobs set lease_expires_at = now() - interval '1 second'
 where id = '95000000-0000-4000-8000-000000005201';
select is((select found from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 7)), false,
  '13 an expired lease reads nothing');
update public.ingestion_jobs set lease_expires_at = now() + interval '5 minutes'
 where id = '95000000-0000-4000-8000-000000005201';

update job_api.worker_credentials set revoked_at = now() where token_hash = pg_temp.syn_hash('c1');
select is((select found from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 7)), false,
  '14 a revoked credential reads nothing');
update job_api.worker_credentials set revoked_at = null where token_hash = pg_temp.syn_hash('c1');

update public.source_versions set state = 'revoked' where id = '71000000-0000-4000-8000-000000005201';
select is((select found from pg_temp.read_index(pg_temp.syn_hash('c1'), 'syn-embed-lease-5201', 7)), false,
  '15 a revoked version reads nothing');

-- Three answers the cases above would not notice: the job's class being the higher one, a quarantined
-- version, and a live lease of another stage.
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation, body_text
) values (
  '71000000-0000-4000-8000-000000005202', '11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000005201', '51000000-0000-4000-8000-000000000001', 2,
  '00000000-0000-4000-8000-0000000000a1', 'internal', pg_temp.syn_hash('s5201v2'),
  'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000005201/v2.pdf',
  'extracting', 'v1', null
);
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, attempt, lease_fence, lease_token, lease_expires_at
) values
  ('95000000-0000-4000-8000-000000005202', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000005202', 'index', 'cloud_worker', 'leased', 'client_confidential',
   'v1', 1, 1, 1, 'syn-embed-lease-5202', now() + interval '5 minutes'),
  ('95000000-0000-4000-8000-000000005203', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000005202', 'extract', 'cloud_worker', 'leased', 'internal',
   'v1', 1, 1, 1, 'syn-embed-lease-5203', now() + interval '5 minutes');
select is((select distinct o_data_class from job_api.embedding_indexes_for_lease_v1(
    pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202', 1)),
  'client_confidential', '16 the job''s class counts when it is the higher one');
select is((select o_found from job_api.embedding_indexes_for_lease_v1(
    pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005203', 'syn-embed-lease-5203', 1)),
  false, '17 a live extract lease reads nothing');
update public.source_versions set state = 'quarantined' where id = '71000000-0000-4000-8000-000000005202';
select is((select o_found from job_api.embedding_indexes_for_lease_v1(
    pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202', 1)),
  false, '18 a quarantined version reads nothing');

-- ── release_index_job_v1: an outage returns the job instead of cancelling it ───────────────────
create function pg_temp.release(p_hash text, p_job uuid, p_token text, p_fence bigint, p_reason text)
returns text language sql as $fn$
  select o_outcome from job_api.release_index_job_v1(p_hash, p_job, p_token, p_fence, p_reason);
$fn$;

select ok(
  has_function_privilege('toi_job_api', 'job_api.release_index_job_v1(text,uuid,text,bigint,text)', 'execute'),
  '19 toi_job_api holds EXECUTE on release_index_job_v1');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, 'job_api.release_index_job_v1(text,uuid,text,bigint,text)', 'execute')),
  0, '20 no request role holds EXECUTE on release_index_job_v1');

-- Last allowed lease: an outage must not use it up.
update public.ingestion_jobs set attempt = job_api.max_attempts() + 1
 where id = '95000000-0000-4000-8000-000000005202';

select is(pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202', 2,
  'embedding_route_unavailable'), 'refused', '21 a stale fence releases nothing');
select is(pg_temp.release(pg_temp.syn_hash('c2'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202', 1,
  'embedding_route_unavailable'), 'refused', '22 another organisation''s credential releases nothing');
select is(pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005203', 'syn-embed-lease-5203', 1,
  'embedding_route_unavailable'), 'refused', '23 an extract job cannot be released');
select is(pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-other-lease', 1,
  'embedding_route_unavailable'), 'refused', '24 a wrong lease token with the right fence releases nothing');
update public.ingestion_jobs set lease_expires_at = now() - interval '1 second'
 where id = '95000000-0000-4000-8000-000000005202';
select is(pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202', 1,
  'embedding_route_unavailable'), 'refused', '25 an expired lease releases nothing');
update public.ingestion_jobs set lease_expires_at = now() + interval '5 minutes'
 where id = '95000000-0000-4000-8000-000000005202';
update job_api.worker_credentials set revoked_at = now() where token_hash = pg_temp.syn_hash('c1');
select is(pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202', 1,
  'embedding_route_unavailable'), 'refused', '26 a revoked credential releases nothing');
update job_api.worker_credentials set revoked_at = null where token_hash = pg_temp.syn_hash('c1');
select throws_ok($$ select pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202',
  'syn-embed-lease-5202', 1, 'some free text') $$, '22023', null, '27 the reason is a closed vocabulary');
select is((select status || '/' || lease_token from public.ingestion_jobs where id = '95000000-0000-4000-8000-000000005202'),
  'leased/syn-embed-lease-5202', '28 none of those refusals changed the job');

select is(pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202', 1,
  'embedding_route_unavailable'), 'released', '29 the lease holder releases its job');
select is((select status || '/' || attempt || '/' || lease_fence || '/' || last_error
    from public.ingestion_jobs where id = '95000000-0000-4000-8000-000000005202'),
  'queued/' || job_api.max_attempts() || '/2/embedding_route_unavailable',
  '30 it is queued again, the attempt is given back, the fence moves on and the reason stays visible');
select ok((select lease_token <> 'syn-embed-lease-5202' and lease_expires_at > now()
    from public.ingestion_jobs where id = '95000000-0000-4000-8000-000000005202'),
  '31 the old token is gone and a hold is in place');
select is(pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202', 1,
  'embedding_route_unavailable'), 'refused', '32 the released holder can do nothing more');

-- Only this file's job may be leaseable below.
update public.ingestion_jobs set status = 'succeeded', lease_token = null, lease_expires_at = null
 where stage = 'index' and status in ('queued', 'leased', 'running')
   and id <> '95000000-0000-4000-8000-000000005202';
select is((select o_found from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)), false,
  '33 a held job is not leased, so it cannot block the queue');
update public.ingestion_jobs set lease_expires_at = now() - interval '1 second'
 where id = '95000000-0000-4000-8000-000000005202';
create temp table t_again as
  select o_job_id, o_attempt, o_lease_token, o_fence from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300);
select is((select o_job_id from t_again), '95000000-0000-4000-8000-000000005202'::uuid,
  '34 once the hold runs out the job is leased again');
select is((select o_attempt from t_again), job_api.max_attempts() + 1,
  '35 with the same attempt number, so an outage never exhausts it');

-- A failure that may be the document's own uses the attempt up, so it ends (#694 B1).
select is((select pg_temp.release(pg_temp.syn_hash('c1'), o_job_id, o_lease_token, o_fence, 'embedding_failed') from t_again),
  'failed', '36 on the last allowed lease a failure of the document ends the job');
select is((select status || '/' || attempt || '/' || last_error from public.ingestion_jobs
    where id = '95000000-0000-4000-8000-000000005202'),
  'failed/' || (job_api.max_attempts() + 1) || '/retries_exhausted', '37 as the dead letter every other stage uses');
select ok((select lease_token is null and lease_expires_at is null from public.ingestion_jobs
    where id = '95000000-0000-4000-8000-000000005202'), '38 with no lease left on it');
select is((select o_found from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)), false,
  '39 and it is never leased again');

update public.ingestion_jobs
   set status = 'leased', attempt = job_api.max_attempts(), last_error = null,
       lease_token = 'syn-embed-lease-5202b', lease_expires_at = now() + interval '5 minutes'
 where id = '95000000-0000-4000-8000-000000005202';
create temp table t_fence as
  select lease_fence from public.ingestion_jobs where id = '95000000-0000-4000-8000-000000005202';
select is((select pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202',
    'syn-embed-lease-5202b', lease_fence, 'embedding_failed') from t_fence),
  'released', '40 with a lease still allowed, the job waits for another try');
select is((select status || '/' || attempt || '/' || last_error from public.ingestion_jobs
    where id = '95000000-0000-4000-8000-000000005202'),
  'queued/' || job_api.max_attempts() || '/embedding_failed', '41 the attempt stays used and the reason is visible');
select ok((select j.lease_token <> 'syn-embed-lease-5202b' and j.lease_expires_at > now()
      and j.lease_fence = f.lease_fence + 1
    from public.ingestion_jobs j, t_fence f where j.id = '95000000-0000-4000-8000-000000005202'),
  '42 the old token is gone, the fence moves on and a hold is in place');
select throws_ok($$ select pg_temp.release(pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202',
  'syn-embed-lease-5202b', 1, null) $$, '22023', null, '43 a missing reason is refused');

-- The queue is ordered by when a job became available, so released jobs cannot keep a fresh one waiting.
-- The first job is the oldest row, released, and its hold ended a minute ago.
update public.ingestion_jobs
   set created_at = now() - interval '2 hours', lease_expires_at = now() - interval '1 minute'
 where id = '95000000-0000-4000-8000-000000005202';
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, attempt, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-000000005204', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000005202', 'index', 'cloud_worker', 'queued', 'internal',
   'v1', 2, 1, 0, now() - interval '30 minutes'),
  ('95000000-0000-4000-8000-000000005205', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000005202', 'index', 'cloud_worker', 'queued', 'internal',
   'v1', 3, 1, 0, now() - interval '40 minutes'),
  ('95000000-0000-4000-8000-000000005206', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000005202', 'index', 'cloud_worker', 'queued', 'internal',
   'v1', 4, 1, 0, now());
select is((select o_job_id from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)),
  '95000000-0000-4000-8000-000000005205'::uuid, '44 jobs never released still go oldest first');
select is((select o_job_id from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)),
  '95000000-0000-4000-8000-000000005204'::uuid,
  '45 a job created after a released one, but available before it, goes first');
select is((select o_job_id from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)),
  '95000000-0000-4000-8000-000000005202'::uuid, '46 then the released job, from the end of its hold');
select is((select o_job_id from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)),
  '95000000-0000-4000-8000-000000005206'::uuid, '47 and a job that arrived after that hold ended goes behind it');

-- ── #703 E2: a try that left spend booked uses its attempt and waits longer each time ────────────
-- 5202 as a live lease at the given attempt number, then released with the given reason.
create function pg_temp.release_5202_at(p_attempt integer, p_reason text) returns text
language plpgsql as $fn$
declare
  v_fence bigint;
begin
  update public.ingestion_jobs
     set status = 'leased', attempt = p_attempt, last_error = null,
         lease_token = 'syn-embed-lease-5202c', lease_expires_at = now() + interval '5 minutes'
   where id = '95000000-0000-4000-8000-000000005202'
  returning lease_fence into v_fence;
  return (select o_outcome from job_api.release_index_job_v1(
    pg_temp.syn_hash('c1'), '95000000-0000-4000-8000-000000005202', 'syn-embed-lease-5202c', v_fence, p_reason));
end;
$fn$;
-- now() does not move inside this transaction, so the hold is exact.
create function pg_temp.hold_5202() returns interval language sql as $fn$
  select lease_expires_at - now() from public.ingestion_jobs where id = '95000000-0000-4000-8000-000000005202';
$fn$;

-- A fresh row has attempt 1; its first lease makes it 2.
select is(pg_temp.release_5202_at(2, 'embedding_provider_error'), 'released',
  '48 the first booked failure returns the job to the queue');
select is((select status || '/' || attempt || '/' || last_error from public.ingestion_jobs
    where id = '95000000-0000-4000-8000-000000005202'),
  'queued/2/embedding_provider_error', '49 the attempt stays used and the reason is visible');
select is(pg_temp.hold_5202(), interval '15 minutes', '50 held for 15 minutes after the first');

-- The held job keeps nobody waiting: a job queued behind it is leased at once.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, attempt, lease_fence
) values
  ('95000000-0000-4000-8000-000000005207', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000005202', 'index', 'cloud_worker', 'queued', 'internal',
   'v1', 5, 1, 0);
select is((select o_job_id from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)),
  '95000000-0000-4000-8000-000000005207'::uuid, '51 another document is leased while this one is held');

select is(pg_temp.release_5202_at(3, 'embedding_provider_error'), 'released', '52 the second is released too');
select is(pg_temp.hold_5202(), interval '1 hour', '53 and held for an hour');
select is(pg_temp.release_5202_at(4, 'embedding_provider_error'), 'released', '54 the third');
select is(pg_temp.hold_5202(), interval '4 hours', '55 is held for four hours');
select is(pg_temp.release_5202_at(5, 'embedding_provider_error'), 'released', '56 the fourth');
select is(pg_temp.hold_5202(), interval '12 hours', '57 is held for twelve hours');
select is(pg_temp.release_5202_at(job_api.max_attempts() + 1, 'embedding_provider_error'), 'failed',
  '58 the fifth ends the job: the cap');
select is((select status || '/' || last_error from public.ingestion_jobs
    where id = '95000000-0000-4000-8000-000000005202'),
  'failed/retries_exhausted', '59 as the dead letter every other stage uses');
select ok((select lease_token is null and lease_expires_at is null from public.ingestion_jobs
    where id = '95000000-0000-4000-8000-000000005202'), '60 with no lease left on it');

-- An outage that booked nothing gives only its own attempt back: the tries already used stay counted.
-- Two were used (attempt 3); the next lease makes it 4.
select is(pg_temp.release_5202_at(4, 'embedding_route_unavailable'), 'released', '61 an outage after two booked failures');
select is((select attempt from public.ingestion_jobs where id = '95000000-0000-4000-8000-000000005202'), 3,
  '62 leaves the two used attempts counted');
select is(pg_temp.hold_5202(), interval '5 minutes', '63 and holds for five minutes, as before');
-- A failure of the document itself keeps its five-minute hold.
select is(pg_temp.release_5202_at(4, 'embedding_failed'), 'released', '64 a failure of the document itself');
select is(pg_temp.hold_5202(), interval '5 minutes', '65 still holds for five minutes');

-- ── #819: a budget refusal has its own reason, uses no attempt and waits an hour ────────────────
create function pg_temp.budget_5202() returns text language sql as $fn$
  select status || '/' || attempt || '/' || coalesce(last_error, '-') || '/'
         || coalesce(extract(epoch from now() - budget_refused_since)::int::text, '-')
    from public.ingestion_jobs where id = '95000000-0000-4000-8000-000000005202';
$fn$;
select is(pg_temp.release_5202_at(job_api.max_attempts() + 1, 'embedding_budget_refused'), 'released',
  '66 a budget refusal on the last allowed lease does not end the job');
select is(pg_temp.budget_5202(), 'queued/' || job_api.max_attempts() || '/embedding_budget_refused/0',
  '67 it waits under its own reason, the attempt is given back, and the time of the refusal is kept');
select is(pg_temp.hold_5202(), interval '1 hour', '68 it is held for an hour, not five minutes');
update public.ingestion_jobs set budget_refused_since = now() - interval '3 hours'
 where id = '95000000-0000-4000-8000-000000005202';
select is(pg_temp.release_5202_at(2, 'embedding_budget_refused'), 'released', '69 a second refusal');
select is(pg_temp.budget_5202(), 'queued/1/embedding_budget_refused/10800', '70 keeps the time of the first');
select is(pg_temp.release_5202_at(2, 'embedding_route_unavailable'), 'released', '71 a provider outage in between');
select is(pg_temp.budget_5202() || ' ' || pg_temp.hold_5202(), 'queued/1/embedding_route_unavailable/10800 00:05:00',
  '72 keeps its own reason and its five minutes, and does not restart the budget wait');
select is(pg_temp.release_5202_at(2, 'embedding_provider_error'), 'released', '73 a try that the budget let through');
select is(pg_temp.budget_5202(), 'queued/2/embedding_provider_error/-', '74 ends the budget wait');

-- The limit is raised: the hold runs out, the job is leased again and is finished as any other.
select is(pg_temp.release_5202_at(2, 'embedding_budget_refused'), 'released', '75 refused again');
update public.ingestion_jobs set status = 'succeeded', lease_token = null, lease_expires_at = null
 where stage = 'index' and status in ('queued', 'leased', 'running')
   and id <> '95000000-0000-4000-8000-000000005202';
select is((select o_found from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)), false,
  '76 not leased while it is held');
update public.ingestion_jobs set lease_expires_at = now() - interval '1 second'
 where id = '95000000-0000-4000-8000-000000005202';
select is((select o_job_id::text || '/' || o_attempt from job_api.lease_parse_job_v1(pg_temp.syn_hash('c1'), 'index', 300)),
  '95000000-0000-4000-8000-000000005202/2', '77 leased again by itself after the hour, with no attempt used');
select is(has_column_privilege('authenticated', 'public.ingestion_jobs', 'budget_refused_since', 'select'), false,
  '78 a member cannot read the time: the uploader keeps seeing a document in progress');

select * from finish();
rollback;
