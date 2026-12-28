-- T-113 / #535: an approved note gets one index job from its capture event, follows the publication policy and
-- is then found in search. pgTAP slot `197`. Forms, uploads and the dispatcher's own rules are `160`; who may
-- read a note is `142`. Every fixture row is synthetic.
--
-- The employee calls run as `authenticated` and the worker calls as `toi_job_api`. Seed people of company1:
-- a1 tenant admin and reviewer, a2 contributor and the author of every note here.
begin;
create extension if not exists pgtap with schema extensions;

select plan(20);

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
language sql immutable as $$ select (p_prefix || '970000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function pg_temp.hash(p_seed text) returns text
language sql immutable as $$ select md5('t113-197-' || p_seed) || md5('t113-197-tail-' || p_seed) $$;
-- Definer: a reviewer does not see a submission that is decided.
create function pg_temp.version(p_name text) returns uuid
language sql stable security definer as $$
  select s.source_version_id from public.knowledge_submissions s join fx on fx.id = s.id where fx.name = p_name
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

-- a2 submits a note whose text is unique to its name, and a1 decides on it.
create function pg_temp.note(p_name text, p_collection uuid, p_cited uuid[] default '{}', p_decision text default 'approve')
returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a2', true);
  insert into fx values (p_name, public.submit_employee_knowledge_v1('11111111-1111-4111-8111-111111111111',
    p_collection, 'note', 'Synthetic marker' || p_name || ' note.', 'public', p_cited, null, null));
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform public.review_knowledge_submission_v1('11111111-1111-4111-8111-111111111111',
    (select id from fx where name = p_name), p_decision, case when p_decision = 'reject' then 'Synthetic' end);
end;
$$;
-- How many passages of the note a member finds in search.
create function pg_temp.found(p_name text) returns text
language sql as $$
  select count(*)::text
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance'], null, null,
           'marker' || p_name, null, null, null, null, 25) r
   where r.o_body_text like '%marker' || p_name || '%'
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

-- Index and publish one leased note: 'write outcome / publish outcome'. Call it with an empty queue otherwise.
create function pg_temp.run_pipeline(p_name text) returns text
language plpgsql as $$
declare
  v_out text;
begin
  perform pg_temp.lease(p_name || '-index', 'index');
  v_out := pg_temp.write_chunks(p_name || '-index');
  perform pg_temp.dispatch();
  perform pg_temp.lease(p_name || '-publish', 'publish');
  return v_out || ' / ' || pg_temp.publish(p_name || '-publish');
end;
$$;

insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('syn-t113-note-ingestion', pg_temp.hash('cloud'), 'cloud_worker',
   array['11111111-1111-4111-8111-111111111111']::uuid[]);
-- A client-confidential collection needs a project, so a2 joins Site A here.
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2');
insert into public.knowledge_collections (id, organisation_id, project_id, key, service_key, name, data_class, auto_publish) values
  (pg_temp.id('d1', 1), '11111111-1111-4111-8111-111111111111', null, 'notes-reviewed-197', 'uav-compliance', 'Reviewed 197 (synthetic)', 'internal', false),
  (pg_temp.id('d1', 2), '11111111-1111-4111-8111-111111111111', null, 'notes-auto-197', 'uav-compliance', 'Automatic 197 (synthetic)', 'internal', true),
  (pg_temp.id('d1', 3), '11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001', 'notes-client-197', 'uav-compliance', 'Client 197 (synthetic)', 'client_confidential', true);
-- Published documents that notes below cite.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id)
  select pg_temp.id('a1', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('d1', 1), 'upload',
         '00000000-0000-4000-8000-0000000000a1' from generate_series(1, 2) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, published_at, body_text)
  select pg_temp.id('b1', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('a1', n), pg_temp.id('d1', 1), 1,
         '00000000-0000-4000-8000-0000000000a1', 'internal', pg_temp.hash('cited' || n),
         'knowledge/syn-197/cited-' || n || '.pdf', 'published', now(), 'Synthetic cited document.'
    from generate_series(1, 2) n;
-- Whatever earlier files, the seed or these fixtures left open is not this file's subject.
update public.outbox_events set processed_at = now() - interval '1 day' where processed_at is null;
update public.ingestion_jobs set status = 'cancelled' where status = 'queued';

-- ---------------------------------------------------------------- 1-5 one job for one approved note
set local role authenticated;
select pg_temp.note('first', pg_temp.id('d1', 1));
select pg_temp.note('refused', pg_temp.id('d1', 1), '{}', 'reject');
reset role;
select is(pg_temp.jobs(pg_temp.version('first')) || ' ' || pg_temp.event(pg_temp.version('first')), 'none open',
  '1 an approval stores the note and its capture event; the dispatcher has not run yet');
select is((select unprocessed_count::text from ops_metrics.outbox_unprocessed_depth
            where organisation_id = '11111111-1111-4111-8111-111111111111' and aggregate_type = 'source_version')
          || '/' || (select (oldest_event_seconds is not null)::text from ops_metrics.outbox_oldest_lag
                      where organisation_id = '11111111-1111-4111-8111-111111111111'),
  '1/true', '2 a note that waits for the dispatcher is in both outbox metrics, and a rejected one leaves nothing');
set local role toi_job_api;
insert into t_out select 'first', pg_temp.dispatch();
reset role;
select is((select v from t_out where k = 'first'), '1/1/0', '3 the dispatch processes one event and queues one job');
select is(pg_temp.jobs(pg_temp.version('first')) || ' ' || pg_temp.event(pg_temp.version('first')),
  'index:cloud_worker:queued:internal:v1:1 processed',
  '4 the job is the index stage at the class of the note''s collection, not at the class the author gave');
select pg_temp.redeliver(pg_temp.version('first'));
set local role toi_job_api;
insert into t_out select 'again', pg_temp.dispatch();
reset role;
select is((select v from t_out where k = 'again') || ' ' || pg_temp.jobs(pg_temp.version('first')),
  '1/0/1 index:cloud_worker:queued:internal:v1:1', '5 the same event delivered again adds no job');

-- ---------------------------------------------------------------- 6-11 a collection that needs a review
set local role toi_job_api;
insert into t_out select 'first-run', pg_temp.run_pipeline('first');
reset role;
select is((select v from t_out where k = 'first-run'), 'completed 1 / awaiting_review',
  '6 the approval of the submission is not a review of the document: the policy still parks the note');
select is((select c.body_text || '|' || c.data_class from public.knowledge_chunks c
            where c.source_version_id = pg_temp.version('first')),
  'Synthetic markerfirst note.|internal', '7 its passage is the approved text, at the note''s class');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.found('first'), '0', '8 no member finds it in search while it waits');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select lives_ok($q$ select public.review_decision_v1('11111111-1111-4111-8111-111111111111', pg_temp.version('first'), 'approve', null) $q$,
  '9 a reviewer approves it');
select lives_ok($q$ select public.publish_knowledge_version_v1('11111111-1111-4111-8111-111111111111', pg_temp.version('first')) $q$,
  '10 and publishes it');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.found('first'), '1', '11 then a member finds it in search');

-- ---------------------------------------------------------------- 12-13 a collection that publishes notes itself
select pg_temp.note('auto', pg_temp.id('d1', 2));
reset role;
set local role toi_job_api;
insert into t_out select 'auto-dispatch', pg_temp.dispatch();
insert into t_out select 'auto-run', pg_temp.run_pipeline('auto');
reset role;
select is((select v from t_out where k = 'auto-run'), 'completed 1 / published',
  '12 a collection set to publish notes automatically needs no second review');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.found('auto'), '1', '13 and a member finds the note in search');

-- ---------------------------------------------------------------- 14-16 the source it cites is gone
select pg_temp.note('cites', pg_temp.id('d1', 2), array[pg_temp.id('b1', 1)]);
reset role;
set local role toi_job_api;
insert into t_out select 'cites-dispatch', pg_temp.dispatch();
insert into t_out select 'cites-run', pg_temp.run_pipeline('cites');
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.found('cites'), '1', '14 control: a note is found while its cited document is there');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select pg_temp.note('late', pg_temp.id('d1', 2), array[pg_temp.id('b1', 2)]);
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('a1', 1), 'Synthetic 197');
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('a1', 2), 'Synthetic 197');
select is(pg_temp.found('cites'), '0', '15 it is not found once that document is revoked, by a reviewer either (#938)');
reset role;
set local role toi_job_api;
insert into t_out select 'late-dispatch', pg_temp.dispatch();
insert into t_out select 'late-run', pg_temp.run_pipeline('late');
reset role;
set local role authenticated;
select is((select v from t_out where k = 'late-run') || ' ' || pg_temp.found('late'), 'completed 1 / published 0',
  '16 nor is one whose document was revoked between its approval and its indexing');

-- ---------------------------------------------------------------- 17-19 class, revoked, no index
select pg_temp.note('client', pg_temp.id('d1', 3));
select pg_temp.note('revoked', pg_temp.id('d1', 1));
reset role;
insert into fx select 'revoked-source', source_id from public.source_versions where id = pg_temp.version('revoked');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111', (select id from fx where name = 'revoked-source'), 'Synthetic 197');
reset role;
set local role toi_job_api;
insert into t_out select 'states', pg_temp.dispatch();
insert into t_out select 'client-run', pg_temp.run_pipeline('client');
reset role;
select is((select v from t_out where k = 'client-run'), 'completed 1 / awaiting_review',
  '17 a client-confidential note is never published automatically');
select is((select v from t_out where k = 'states') || ' ' || pg_temp.jobs(pg_temp.version('revoked')) || ' '
          || pg_temp.event(pg_temp.version('revoked')), '2/1/1 none processed',
  '18 a note revoked before the dispatch gets no job, and its event is done');
update public.embedding_indexes set status = 'retired'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and index_key = 'corpus' and status = 'active';
set local role authenticated;
select pg_temp.note('waits', pg_temp.id('d1', 1));
reset role;
set local role toi_job_api;
insert into t_out select 'waits', pg_temp.dispatch();
reset role;
select is((select v from t_out where k = 'waits') || ' ' || pg_temp.jobs(pg_temp.version('waits')) || ' '
          || pg_temp.event(pg_temp.version('waits')), '0/0/0 none open', '19 with no active corpus index the note waits');

-- ---------------------------------------------------------------- 20 a note without text, which no approval writes
insert into public.embedding_indexes (organisation_id, index_key, provider_key, model, dimensions, metric, generation, status) values
  ('11111111-1111-4111-8111-111111111111', 'corpus', 'workers_ai', 'synthetic-197', 1024, 'cosine', 2, 'active');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id)
  select pg_temp.id('a1', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('d1', 1), 'note',
         '00000000-0000-4000-8000-0000000000a2' from generate_series(3, 3) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, published_at, body_text) values
  (pg_temp.id('b1', 3), '11111111-1111-4111-8111-111111111111', pg_temp.id('a1', 3), pg_temp.id('d1', 1), 1,
   '00000000-0000-4000-8000-0000000000a2', 'internal', pg_temp.hash('no-text'), 'knowledge/syn-197/3.json', 'received', null, null);
set local role toi_job_api;
insert into t_out select 'others', pg_temp.dispatch();
reset role;
select is(pg_temp.jobs(pg_temp.id('b1', 3)) || ' ' || pg_temp.event(pg_temp.id('b1', 3)), 'none processed',
  '20 a note without text gets no job');

select * from finish();
rollback;
