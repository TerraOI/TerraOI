-- T-113 / #535: a submitted form gets one index job from its capture event, and reaches review through the
-- job API. pgTAP slot `160`. Every fixture row is synthetic.
--
-- The employee calls run as `authenticated` and the worker calls as `toi_job_api`. The migration owner only
-- inserts fixtures and reads results. Seed people: a1 tenant admin and a2 contributor of company1, a4 member
-- of both tenants. A dispatch beside a class raise in two sessions is `137`: both kinds of event take one lock.
begin;
create extension if not exists pgtap with schema extensions;

select plan(30);

create temporary table fx (name text primary key, id uuid not null) on commit drop;
create temporary table t_lease (
  name text primary key, job_id uuid, version_id uuid, token text, fence bigint, data_class text,
  parser_generation text, index_generation integer
) on commit drop;
create temporary table t_out (k text primary key, v text) on commit drop;
grant select, insert on fx to authenticated;
grant select, insert on t_lease, t_out to toi_job_api, authenticated;
grant toi_job_api to postgres;

create function pg_temp.id(p_prefix text, p_n integer) returns uuid
language sql immutable as $$ select (p_prefix || '350000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function pg_temp.hash(p_seed text) returns text
language sql immutable as $$ select md5('t113-535-' || p_seed) || md5('t113-535-tail-' || p_seed) $$;

-- A pre-flight form of company1, saved and submitted by the caller.
create function pg_temp.submit_form(p_name text) returns void
language plpgsql as $$
declare
  v_id uuid;
begin
  v_id := public.save_form_draft_v1('11111111-1111-4111-8111-111111111111',
    '80000000-0000-4000-8000-000000000001', 'v1',
    jsonb_build_object('airframe_check', 'Quokka tether checked ' || p_name, 'battery_pct', 92,
                       'weather_notes', 'wind 4 m/s'));
  insert into fx values (p_name, public.submit_form_v1('11111111-1111-4111-8111-111111111111', v_id));
end;
$$;

create function pg_temp.version(p_name text) returns uuid
language sql stable as $$
  select coalesce((select s.source_version_id from public.form_submissions s join fx on fx.id = s.id where fx.name = p_name),
                  (select s.source_version_id from public.knowledge_submissions s join fx on fx.id = s.id where fx.name = p_name))
$$;
-- 'stage:status:class:generation' of every job of the version, and whether its event is processed.
create function pg_temp.jobs(p_version uuid) returns text
language sql stable as $$
  select coalesce(string_agg(concat_ws(':', j.stage, j.executor, j.status, j.data_class, j.parser_generation,
                                       j.index_generation), ' ' order by j.stage, j.index_generation), 'none')
    from public.ingestion_jobs j where j.source_version_id = p_version
$$;
create function pg_temp.event(p_version uuid) returns text
language sql stable as $$
  select string_agg(case when e.processed_at is null then 'open' else 'processed' end, ' ')
    from public.outbox_events e
   where e.aggregate_id = p_version and e.event_type = 'knowledge.source_version.received'
$$;
-- Delivers the capture event of a version once more.
create function pg_temp.redeliver(p_version uuid) returns void
language sql as $$
  update public.outbox_events set processed_at = null
   where aggregate_id = p_version and event_type = 'knowledge.source_version.received'
$$;

-- The worker's calls. 'processed/enqueued/skipped' for a dispatch.
create function pg_temp.dispatch(p_limit integer default 32) returns text
language sql as $$
  select concat_ws('/', o_processed, o_enqueued, o_skipped)
    from job_api.dispatch_outbox_v1(pg_temp.hash('cloud'), p_limit)
$$;
create function pg_temp.lease(p_name text, p_stage text) returns text
language sql as $$
  insert into t_lease
    select p_name, o_job_id, o_source_version_id, o_lease_token, o_fence, o_data_class, o_parser_generation,
           o_index_generation
      from job_api.lease_parse_job_v1(pg_temp.hash('cloud'), p_stage, 600) where o_found
  returning 'leased'
$$;
create function pg_temp.artifacts(p_name text) returns text
language sql as $$
  select string_agg(concat_ws('|', a.o_found, a.o_artifact_index, a.o_locator, a.o_body_text), ' ; ')
    from t_lease l, job_api.artifacts_for_lease_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence) a
   where l.name = p_name
$$;
create function pg_temp.write_chunks(p_name text) returns text
language sql as $$
  select w.o_outcome || ' ' || w.o_chunk_count
    from t_lease l,
         job_api.artifacts_for_lease_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence) a,
         job_api.write_chunks_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence, l.version_id,
           l.index_generation, null, jsonb_build_array(jsonb_build_object(
             'chunk_index', a.o_artifact_index, 'body_text', a.o_body_text, 'locator', a.o_locator))) w
   where l.name = p_name
$$;
create function pg_temp.publish(p_name text) returns text
language sql as $$
  select p.o_outcome
    from t_lease l,
         job_api.publish_version_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence, l.version_id,
           l.index_generation) p
   where l.name = p_name
$$;

insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('syn-t113-form-ingestion', pg_temp.hash('cloud'), 'cloud_worker',
   array['11111111-1111-4111-8111-111111111111']::uuid[]);
-- Company2's member role may capture in this file, so that a4, who is in both tenants, can submit its form.
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000001', 'knowledge.write', 'write');
-- Whatever earlier files or the seed left open is not this file's subject.
update public.outbox_events set processed_at = now() - interval '1 day' where processed_at is null;

-- ---------------------------------------------------------------- 1-5 one job for one form
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select pg_temp.submit_form('first');
reset role;
select is(pg_temp.jobs(pg_temp.version('first')) || ' ' || pg_temp.event(pg_temp.version('first')), 'none open',
  '1 a submit stores the form and its capture event; the dispatcher has not run yet');
select is(
  (select unprocessed_count::text from ops_metrics.outbox_unprocessed_depth
    where organisation_id = '11111111-1111-4111-8111-111111111111' and aggregate_type = 'source_version')
  || '/' || (select (oldest_event_seconds is not null)::text from ops_metrics.outbox_oldest_lag
              where organisation_id = '11111111-1111-4111-8111-111111111111'),
  '1/true', '2 a form that waits for the dispatcher is in both outbox metrics');

set local role toi_job_api;
insert into t_out select 'first', pg_temp.dispatch();
reset role;
select is((select v from t_out where k = 'first'), '1/1/0', '3 the dispatch processes one event and queues one job');
select is(pg_temp.jobs(pg_temp.version('first')) || ' ' || pg_temp.event(pg_temp.version('first')),
  'index:cloud_worker:queued:public:v1:1 processed',
  '4 the form has one job: the index stage, at its version''s class and parser generation and the active corpus generation');

select pg_temp.redeliver(pg_temp.version('first'));
set local role toi_job_api;
insert into t_out select 'again', pg_temp.dispatch();
reset role;
select is((select v from t_out where k = 'again') || ' ' || pg_temp.jobs(pg_temp.version('first')) || ' '
          || pg_temp.event(pg_temp.version('first')),
  '1/0/1 index:cloud_worker:queued:public:v1:1 processed', '5 the same event delivered again adds no job');

-- ---------------------------------------------------------------- 6-13 to review, through the job API
set local role toi_job_api;
insert into t_out select 'lease-index', pg_temp.lease('first-index', 'index');
insert into t_out select 'artifacts', pg_temp.artifacts('first-index');
insert into t_out select 'artifacts-stale', string_agg(a.o_found || '|' || coalesce(a.o_body_text, 'no text'), ' ; ')
  from t_lease l, job_api.artifacts_for_lease_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence - 1) a;
insert into t_out select 'write', pg_temp.write_chunks('first-index');
insert into t_out select 'dispatch-publish', pg_temp.dispatch();
insert into t_out select 'lease-publish', pg_temp.lease('first-publish', 'publish');
insert into t_out select 'publish', pg_temp.publish('first-publish');
reset role;
select is((select v from t_out where k = 'artifacts'),
  (select 't|0|{}|' || v.body_text from public.source_versions v where v.id = pg_temp.version('first')),
  '6 the index lease reads the form''s stored text as one artifact with an empty locator');
select is((select v from t_out where k = 'artifacts-stale'), 'false|no text', '7 a stale fence reads nothing of it');
select is((select v from t_out where k = 'write'), 'completed 1', '8 the chunk write accepts that text and locator');
select is((select v from t_out where k = 'dispatch-publish') || ' ' || (select v from t_out where k = 'publish'),
  '1/1/0 awaiting_review', '9 the publish stage follows, and parks the form for review');
select is(
  (select v.state || ' ' || (s.current_version_id is null)::text || ' '
          || (select string_agg(c.data_class || ':' || (c.body_text = v.body_text)::text, ',')
                from public.knowledge_chunks c where c.source_version_id = v.id)
     from public.source_versions v join public.knowledge_sources s on s.id = v.source_id
    where v.id = pg_temp.version('first')),
  'awaiting_review true public:true', '10 the form waits for a reviewer, with its passages, and is not published');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out select 'review-text', string_agg(r.body_text, '')
  from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111', pg_temp.version('first'), 0) r;
select is((select v from t_out where k = 'review-text'), E'airframe_check: Quokka tether checked first\nbattery_pct: 92\nweather_notes: wind 4 m/s',
  '11 the reviewer reads the whole form');
select lives_ok($q$ select public.review_decision_v1('11111111-1111-4111-8111-111111111111', pg_temp.version('first'), 'approve', null) $q$,
  '12 the reviewer approves it');
select lives_ok($q$ select public.publish_knowledge_version_v1('11111111-1111-4111-8111-111111111111', pg_temp.version('first')) $q$,
  '13 and publishes it, so an approved form can be published');
reset role;

-- ---------------------------------------------------------------- 14-17 notes wait, and block nothing
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into fx select 'note', public.submit_employee_knowledge_v1('11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001', 'note', 'Synthetic 535 note.', 'public', '{}'::uuid[], null, null);
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.review_knowledge_submission_v1('11111111-1111-4111-8111-111111111111',
  (select id from fx where name = 'note'), 'approve', null);
reset role;
-- 150 more, more than one dispatch can take, all older than the form after them.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id)
  select pg_temp.id('a5', n), '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
         'note', '00000000-0000-4000-8000-0000000000a2' from generate_series(1, 150) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, body_text)
  select pg_temp.id('b5', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('a5', n),
         '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a2', 'public',
         pg_temp.hash('note' || n), 'knowledge/syn-535/note-' || n || '.json', 'Synthetic 535 note ' || n || '.'
    from generate_series(1, 150) n;
update public.outbox_events set created_at = now() - interval '9 days' where processed_at is null;
select is((select count(*)::text from ops_metrics.outbox_unprocessed_depth
            where organisation_id = '11111111-1111-4111-8111-111111111111' and unprocessed_count > 0) || '/'
          || (select count(oldest_event_seconds)::text from ops_metrics.outbox_oldest_lag
               where organisation_id = '11111111-1111-4111-8111-111111111111'),
  '0/0', '14 notes that wait on purpose are in neither outbox metric');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select pg_temp.submit_form('behind-notes');
reset role;
select is((select unprocessed_count::text from ops_metrics.outbox_unprocessed_depth
            where organisation_id = '11111111-1111-4111-8111-111111111111' and aggregate_type = 'source_version'),
  '1', '15 and they do not hide the form that waits behind them');
set local role toi_job_api;
insert into t_out select 'behind-notes', pg_temp.dispatch(1);
reset role;
select is((select v from t_out where k = 'behind-notes') || ' ' || pg_temp.jobs(pg_temp.version('behind-notes')),
  '1/1/0 index:cloud_worker:queued:public:v1:1', '16 151 older notes do not use up the dispatch limit: a limit of one reaches the form');
select is(pg_temp.jobs(pg_temp.version('note')) || ' ' || pg_temp.event(pg_temp.version('note')) || ' '
          || (select count(*)::text from public.outbox_events e
               where e.aggregate_id between pg_temp.id('b5', 1) and pg_temp.id('b5', 150) and e.processed_at is null),
  'none open 150', '17 an approved note gets no job, and its event stays unprocessed');

-- ---------------------------------------------------------------- 18-20 uploads
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into fx select 'upload', o_source_version_id
  from public.begin_upload_session_v1('11111111-1111-4111-8111-111111111111',
         '51000000-0000-4000-8000-000000000001', 'form-ingestion-535', 'syn-535.pdf', 1024) u,
       public.register_source_version_v1('11111111-1111-4111-8111-111111111111', u.o_session_id,
         pg_temp.hash('upload'), 900, 'application/pdf');
reset role;
-- An upload with text on its version, which its kind and not a missing text has to keep from the form path.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id) values
  (pg_temp.id('a5', 201), '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
   'upload', '00000000-0000-4000-8000-0000000000a2');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, body_text) values
  (pg_temp.id('b5', 201), '11111111-1111-4111-8111-111111111111', pg_temp.id('a5', 201),
   '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a2', 'public',
   pg_temp.hash('text-upload'), 'knowledge/syn-535/upload-2.txt', 'Synthetic 535 upload text.');
-- And one of company2, for test 28.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id) values
  (pg_temp.id('a5', 203), '22222222-2222-4222-8222-222222222222', '52000000-0000-4000-8000-000000000001',
   'upload', '00000000-0000-4000-8000-0000000000b1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref) values
  (pg_temp.id('b5', 203), '22222222-2222-4222-8222-222222222222', pg_temp.id('a5', 203),
   '52000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000b1', 'public',
   pg_temp.hash('company2-upload'), 'knowledge/syn-535/upload-3.pdf');
select is((select sum(unprocessed_count)::text from ops_metrics.outbox_unprocessed_depth
            where organisation_id = '11111111-1111-4111-8111-111111111111'), '0',
  '18 an upload''s capture event is in no metric: nothing waits for it, its job was queued at capture');
set local role toi_job_api;
insert into t_out select 'upload', pg_temp.dispatch();
reset role;
select is(pg_temp.event((select id from fx where name = 'upload')) || ' ' || pg_temp.jobs((select id from fx where name = 'upload')),
  'processed extract:cloud_worker:queued:public:v1:1',
  '19 an upload''s event is marked processed and the upload keeps the one job it had');
select is(pg_temp.event(pg_temp.id('b5', 201)) || ' ' || pg_temp.jobs(pg_temp.id('b5', 201)) || ' '
          || (select v from t_out where k = 'upload'), 'processed none 0/0/0',
  '20 so is one with text on its version, with no job, and neither is counted as dispatched work');

-- ---------------------------------------------------------------- 21-24 no active corpus index
update public.embedding_indexes set status = 'retired'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and index_key = 'corpus' and status = 'active';
-- An active index with another key does not stand in for it.
insert into public.embedding_indexes (organisation_id, index_key, provider_key, model, dimensions, metric, generation, status) values
  ('11111111-1111-4111-8111-111111111111', 'other-535', 'workers_ai', 'synthetic-535', 1024, 'cosine', 7, 'active');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select pg_temp.submit_form('no-index');
reset role;
set local role toi_job_api;
insert into t_out select 'no-index', pg_temp.dispatch();
reset role;
select is((select v from t_out where k = 'no-index') || ' ' || pg_temp.jobs(pg_temp.version('no-index')) || ' '
          || pg_temp.event(pg_temp.version('no-index')), '0/0/0 none open',
  '21 with no active corpus index the event stays unprocessed and no job is queued');
select is((select unprocessed_count::text from ops_metrics.outbox_unprocessed_depth
            where organisation_id = '11111111-1111-4111-8111-111111111111' and aggregate_type = 'source_version'),
  '1', '22 and it stays in the metric, because that form does wait');
insert into public.embedding_indexes (organisation_id, index_key, provider_key, model, dimensions, metric, generation, status) values
  ('11111111-1111-4111-8111-111111111111', 'corpus', 'workers_ai', 'synthetic-535', 1024, 'cosine', 2, 'active');
select pg_temp.redeliver(pg_temp.version('behind-notes'));
set local role toi_job_api;
insert into t_out select 'index-back', pg_temp.dispatch();
reset role;
select is(pg_temp.jobs(pg_temp.version('no-index')) || ' ' || pg_temp.event(pg_temp.version('no-index')),
  'index:cloud_worker:queued:public:v1:2 processed', '23 the next dispatch after an index is active queues it, at that generation');
select is((select v from t_out where k = 'index-back') || ' ' || pg_temp.jobs(pg_temp.version('behind-notes')),
  '2/1/1 index:cloud_worker:queued:public:v1:1',
  '24 an event delivered again after the generation changed adds no second job');

-- ---------------------------------------------------------------- 25-28 revoked, raised, another tenant
insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class) values
  (pg_temp.id('d5', 1), '11111111-1111-4111-8111-111111111111', 'form-ingestion-535', 'uav-compliance',
   'Form ingestion 535 (synthetic)', 'public');
insert into public.form_templates (id, organisation_id, scope, service_key, name, version, json_schema, ui_hints,
                                   default_collection_id, data_class, status, published_at)
  select pg_temp.id('e5', 1), organisation_id, scope, service_key, 'Form 535 (synthetic)', version, json_schema,
         ui_hints, pg_temp.id('d5', 1), 'public', status, published_at
    from public.form_templates where id = '80000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select pg_temp.submit_form('revoked');
insert into fx select 'raised', public.submit_form_v1('11111111-1111-4111-8111-111111111111',
  public.save_form_draft_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('e5', 1), 'v1',
    '{"airframe_check": "Synthetic", "battery_pct": 1, "weather_notes": "Synthetic"}'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into fx select 'company2', public.submit_form_v1('22222222-2222-4222-8222-222222222222',
  public.save_form_draft_v1('22222222-2222-4222-8222-222222222222', '80000000-0000-4000-8000-000000000003', 'v1',
    '{"line_id": "L535", "passes": 3}'));
reset role;
insert into fx select 'revoked-source', source_id from public.source_versions where id = pg_temp.version('revoked');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
  (select id from fx where name = 'revoked-source'), 'Synthetic 535');
select public.review_reclass_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('d5', 1), 'internal');
reset role;
set local role toi_job_api;
insert into t_out select 'states', pg_temp.dispatch();
reset role;
select is((select v from t_out where k = 'states'), '2/1/1', '25 a revoked and a raised form: two events, one job, one skip');
select is(pg_temp.jobs(pg_temp.version('revoked')) || ' ' || pg_temp.event(pg_temp.version('revoked')), 'none processed',
  '26 a form revoked before the dispatch gets no job, and its event is done');
select is(pg_temp.jobs(pg_temp.version('raised')), 'index:cloud_worker:queued:internal:v1:2',
  '27 a form whose collection was raised before the dispatch is queued at the new class');
select is(pg_temp.jobs(pg_temp.version('company2')) || ' ' || pg_temp.event(pg_temp.version('company2')) || ' '
          || pg_temp.event(pg_temp.id('b5', 203)), 'none open open',
  '28 another tenant''s form and upload are left alone by a credential that does not name that tenant');

-- ---------------------------------------------------------------- 29-30 when there is no text to give
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id) values
  (pg_temp.id('a5', 202), '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
   'form_submission', '00000000-0000-4000-8000-0000000000a2');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref) values
  (pg_temp.id('b5', 202), '11111111-1111-4111-8111-111111111111', pg_temp.id('a5', 202),
   '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a2', 'public',
   pg_temp.hash('no-text'), 'knowledge/syn-535/no-text.json');
set local role toi_job_api;
insert into t_out select 'no-text', pg_temp.dispatch();
reset role;
select is((select v from t_out where k = 'no-text') || ' ' || pg_temp.jobs(pg_temp.id('b5', 202)), '1/0/1 none',
  '29 a form version without text, which a submit cannot write, gets no job');

-- The text upload of test 20, extracted under another parser generation than its index job names.
insert into public.ingestion_jobs (id, organisation_id, source_version_id, stage, executor, status, data_class,
                                   parser_generation, index_generation, created_at) values
  (pg_temp.id('95', 1), '11111111-1111-4111-8111-111111111111', pg_temp.id('b5', 201), 'extract', 'cloud_worker',
   'succeeded', 'public', 'v1', 1, now()),
  (pg_temp.id('95', 2), '11111111-1111-4111-8111-111111111111', pg_temp.id('b5', 201), 'index', 'cloud_worker',
   'queued', 'public', 'v2', 1, now() - interval '9 days');
insert into public.extraction_artifacts (organisation_id, source_version_id, job_id, stage, parser_generation,
                                         index_generation, artifact_index, body_text, producer, data_class, fence) values
  ('11111111-1111-4111-8111-111111111111', pg_temp.id('b5', 201), pg_temp.id('95', 1), 'extract', 'v1', 1, 0,
   'Synthetic extracted text.', 'cloud_worker', 'public', 1);
set local role toi_job_api;
insert into t_out select 'lease-other', pg_temp.lease('other-generation', 'index');
insert into t_out select 'artifacts-other', pg_temp.artifacts('other-generation');
reset role;
select is((select (version_id = pg_temp.id('b5', 201))::text from t_lease where name = 'other-generation') || ' '
          || (select v from t_out where k = 'artifacts-other'), 'true f',
  '30 a version that has extraction artifacts is never read from its own text instead');

select * from finish();
rollback;
