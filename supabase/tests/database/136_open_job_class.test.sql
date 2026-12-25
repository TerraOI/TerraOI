-- T-213 / #536: raising a collection's class raises its open jobs, and they still complete, at the new
-- class. pgTAP slot `136`. The lock order against a second session is `137`.
begin;
create extension if not exists pgtap with schema extensions;

select plan(19);

create temporary table t_lease (
  stage text, job_id uuid, version_id uuid, token text, fence bigint, data_class text
) on commit drop;
create temporary table t_out (k text primary key, v text) on commit drop;

create function pg_temp.id(p_prefix text, p_n integer) returns uuid
language sql immutable as $$ select (p_prefix || '360000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;

create function pg_temp.hash(p_seed text) returns text
language sql immutable as $$ select md5('t213-536-' || p_seed) || md5('t213-536-tail-' || p_seed) $$;

create function pg_temp.lease(p_stage text) returns text
language sql as $$
  insert into pg_temp.t_lease (stage, job_id, version_id, token, fence, data_class)
    select p_stage, o_job_id, o_source_version_id, o_lease_token, o_fence, o_data_class
      from job_api.lease_parse_job_v1(pg_temp.hash('cloud'), p_stage, 600)
  returning 'leased'
$$;

create function pg_temp.complete(p_job uuid) returns text
language plpgsql as $$
declare
  v text;
begin
  select c.o_outcome into v
    from pg_temp.t_lease l,
         job_api.complete_parse_job_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence, l.version_id,
           'extract', 1, '[{"artifact_index": 0, "body_text": "Synthetic page."}]', '[]', null) c
   where l.job_id = p_job;
  return v;
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.job_classes(p_from integer, p_to integer) returns text
language sql as $$
  select string_agg(j.stage || ':' || j.status || ':' || j.data_class, ' ' order by j.id)
    from public.ingestion_jobs j where j.id between pg_temp.id('95', p_from) and pg_temp.id('95', p_to)
$$;

insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('syn-t213-open-job-class', pg_temp.hash('cloud'), 'cloud_worker',
   array['11111111-1111-4111-8111-111111111111']::uuid[]);

-- Collection 1 is raised. Collection 2 is not.
insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class)
  select pg_temp.id('51', n), '11111111-1111-4111-8111-111111111111', 'open-job-class-' || n,
         'uav-compliance', 'Open job class ' || n || ' (synthetic)', 'public'
    from generate_series(1, 2) n;

-- One document for each job below; document 9 is in collection 2.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  select pg_temp.id('61', n), '11111111-1111-4111-8111-111111111111',
         pg_temp.id('51', case when n = 9 then 2 else 1 end), 'upload', 'syn-536-' || n,
         '00000000-0000-4000-8000-0000000000a1'
    from generate_series(1, 9) n;
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation)
  select pg_temp.id('71', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('61', n),
         pg_temp.id('51', case when n = 9 then 2 else 1 end), 1, '00000000-0000-4000-8000-0000000000a1',
         'public', pg_temp.hash('v' || n), 'knowledge/syn-536/' || n || '.pdf', 'extracting', 'v1'
    from generate_series(1, 9) n;

-- 1 is leased before the raise, 2 to 4 are queued, 5 to 8 are finished, 9 is another collection's.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, created_at)
  select pg_temp.id('95', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', n), s.stage,
         'cloud_worker', s.status, 'public', 'v1', 1, now() - interval '9 hours' + n * interval '1 minute'
    from (values (1, 'extract', 'queued'), (2, 'extract', 'queued'), (3, 'index', 'queued'),
                 (4, 'publish', 'queued'), (5, 'extract', 'succeeded'), (6, 'index', 'succeeded'),
                 (7, 'extract', 'cancelled'), (8, 'extract', 'failed'), (9, 'extract', 'queued')
         ) as s(n, stage, status);

insert into t_out select 'first-lease', pg_temp.lease('extract');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
select isnt(public.review_reclass_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('51', 1), 'internal'),
  null, '1 a reviewer raises the collection while its jobs are open');
reset role;

-- ---------------------------------------------------------------- 2-4 what the raise does to the jobs
select is(pg_temp.job_classes(1, 4),
  'extract:leased:internal extract:queued:internal index:queued:internal publish:queued:internal',
  '2 every open job takes the new class and keeps its status: none is aborted');
select is(pg_temp.job_classes(5, 9),
  'extract:succeeded:public index:succeeded:public extract:cancelled:public extract:failed:public extract:queued:public',
  '3 finished jobs and another collection''s job are not changed');
select is((select j.lease_token = l.token and j.lease_fence = l.fence
             from public.ingestion_jobs j join t_lease l on l.job_id = j.id where j.id = pg_temp.id('95', 1)),
  true, '4 the leased job keeps its lease');

-- ---------------------------------------------------------------- 5-9 the open jobs complete
select is(pg_temp.complete(pg_temp.id('95', 1)), 'completed', '5 the extract job leased before the raise completes');
insert into t_out select 'second-lease', pg_temp.lease('extract');
select is((select data_class from t_lease where job_id = pg_temp.id('95', 2)), 'internal',
  '6 the queued extract job is leased with the new class');
select is(pg_temp.complete(pg_temp.id('95', 2)), 'completed', '7 and it completes');
insert into t_out select 'index-lease', pg_temp.lease('index');
insert into t_out
  select 'index-write', l.data_class || ' ' || w.o_outcome
    from t_lease l,
         job_api.write_chunks_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence, l.version_id, 1, null,
           '[{"chunk_index": 0, "body_text": "Synthetic chunk."}]') w
   where l.job_id = pg_temp.id('95', 3);
select is((select v from t_out where k = 'index-write'), 'internal completed',
  '8 the queued index job is leased with the new class and completes');
select is(
  (select string_agg(a.data_class, ' ' order by a.source_version_id) from public.extraction_artifacts a
    where a.source_version_id in (pg_temp.id('71', 1), pg_temp.id('71', 2)))
  || ' / ' || (select string_agg(c.data_class, ' ') from public.knowledge_chunks c
                where c.source_version_id = pg_temp.id('71', 3)),
  'internal internal / internal', '9 the text all three stored carries the new class');

-- ---------------------------------------------------------------- 10-11 the next stage
insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id)
  select '11111111-1111-4111-8111-111111111111', 'knowledge.ingestion_job.' || e.stage || '_succeeded',
         'ingestion_job', pg_temp.id('95', e.n)
    from (values (5, 'extract'), (6, 'index')) as e(n, stage);
insert into t_out
  select 'dispatch', o_enqueued::text from job_api.dispatch_outbox_v1(pg_temp.hash('cloud'), 100);
select is((select v from t_out where k = 'dispatch'), '5',
  '10 the three jobs above and the two that had finished before the raise each queue their next stage');
select is(
  (select string_agg(j.stage || ':' || j.data_class, ' ' order by j.source_version_id)
     from public.ingestion_jobs j
    where j.source_version_id between pg_temp.id('71', 1) and pg_temp.id('71', 6)
      and j.id not between pg_temp.id('95', 1) and pg_temp.id('95', 9)),
  'index:internal index:internal publish:internal index:internal publish:internal',
  '11 every next stage is queued with the new class, also after a job that finished with the old one');

-- ---------------------------------------------------------------- 12-15 a job that a past raise left behind
-- Raises before this migration did not touch jobs, so an open job may still be below its version.
update public.source_versions set data_class = 'internal' where id = pg_temp.id('71', 9);
insert into t_out select 'old-lease', pg_temp.lease('extract');
select is((select l.data_class || ' ' || j.data_class
             from t_lease l join public.ingestion_jobs j on j.id = l.job_id where j.id = pg_temp.id('95', 9)),
  'internal public', '12 the lease returns the version''s class when the job''s own class is lower');
select is(pg_temp.complete(pg_temp.id('95', 9)), 'completed', '13 that job completes');
select is((select data_class from public.extraction_artifacts where source_version_id = pg_temp.id('71', 9)),
  'internal', '14 and its text carries the version''s class');

-- The rule is the higher of the two, not the version's class alone.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation, index_generation)
  values (pg_temp.id('95', 10), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', 8), 'extract',
          'cloud_worker', 'queued', 'client_confidential', 'v2', 1);
insert into t_out select 'high-lease', pg_temp.lease('extract');
insert into t_out select 'high-complete', pg_temp.complete(pg_temp.id('95', 10));
select is(
  (select data_class from t_lease where job_id = pg_temp.id('95', 10)) || ' '
  || (select v from t_out where k = 'high-complete') || ' '
  || (select data_class from public.extraction_artifacts where job_id = pg_temp.id('95', 10)),
  'client_confidential completed client_confidential', '15 a job above its version is never lowered');

-- ---------------------------------------------------------------- 16-19 a running job, and jobs above the raise
-- Collection 3: 11 is running, 12 is open above the new class, 13 has finished above its version's class.
insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class)
  values (pg_temp.id('51', 3), '11111111-1111-4111-8111-111111111111', 'open-job-class-3',
          'uav-compliance', 'Open job class 3 (synthetic)', 'public');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  select pg_temp.id('61', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('51', 3), 'upload',
         'syn-536-' || n, '00000000-0000-4000-8000-0000000000a1'
    from generate_series(11, 13) n;
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation)
  select pg_temp.id('71', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('61', n),
         pg_temp.id('51', 3), 1, '00000000-0000-4000-8000-0000000000a1',
         'public', pg_temp.hash('v' || n), 'knowledge/syn-536/' || n || '.pdf', 'extracting', 'v1'
    from generate_series(11, 13) n;
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, lease_token, lease_expires_at)
  select pg_temp.id('95', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', n), 'extract',
         'cloud_worker', s.status, s.data_class, 'v1', 1, s.token, s.expires_at
    from (values (11, 'running', 'public', 'synthetic-lease', now() + interval '1 hour'),
                 (12, 'queued', 'client_confidential', null, null),
                 (13, 'succeeded', 'client_confidential', null, null)
         ) as s(n, status, data_class, token, expires_at);

set local role authenticated;
select isnt(public.review_reclass_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('51', 3), 'internal'),
  null, '16 a reviewer raises a collection with a running job');
reset role;
select is(pg_temp.job_classes(11, 11), 'extract:running:internal',
  '17 the running job takes the new class and keeps running');
select is(pg_temp.job_classes(12, 12), 'extract:queued:client_confidential',
  '18 a raise never lowers an open job that is already above the new class');

insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id) values
  ('11111111-1111-4111-8111-111111111111', 'knowledge.ingestion_job.extract_succeeded', 'ingestion_job',
   pg_temp.id('95', 13));
insert into t_out
  select 'high-dispatch', o_enqueued::text from job_api.dispatch_outbox_v1(pg_temp.hash('cloud'), 100);
select is(
  (select v.data_class || ' ' || string_agg(j.stage || ':' || j.data_class, ' ' order by j.stage)
     from public.source_versions v join public.ingestion_jobs j on j.source_version_id = v.id
    where v.id = pg_temp.id('71', 13) group by v.data_class),
  'internal extract:client_confidential index:client_confidential',
  '19 the next stage keeps the finished job''s class when that is above the version''s');

select * from finish();
rollback;
