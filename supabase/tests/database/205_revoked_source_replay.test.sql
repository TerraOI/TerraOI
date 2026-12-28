-- T-113 / #1072: a worker gets nothing of a revoked source, also not of a version that was replaced before the
-- revoke. Such a version keeps the state `superseded`. pgTAP slot `205`.
--
-- Document 1 is revoked, document 2 is not. Of both, version 1 was replaced by version 2, and the jobs and
-- events of version 1 are put back as a restore or a manual requeue can leave them. Document 2 is the control:
-- what worked for a replaced version still works.
begin;
create extension if not exists pgtap with schema extensions;

select plan(11);

create function pg_temp.id(p_prefix text, p_n integer) returns uuid
language sql immutable as $$ select (p_prefix || '050000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function pg_temp.hash(p_seed text) returns text
language sql immutable as $$ select md5('t113-205-' || p_seed) || md5('t113-205-tail-' || p_seed) $$;

insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('syn-t113-205', pg_temp.hash('cloud'), 'cloud_worker', array['11111111-1111-4111-8111-111111111111']::uuid[]);
insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class, auto_publish) values
  (pg_temp.id('d1', 1), '11111111-1111-4111-8111-111111111111', 'replay-205', 'uav-compliance', 'Replay 205 (synthetic)', 'internal', false);
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  select pg_temp.id('a1', d), '11111111-1111-4111-8111-111111111111', pg_temp.id('d1', 1), 'upload', 'syn-205-' || d,
         '00000000-0000-4000-8000-0000000000a2'
    from generate_series(1, 2) d;
-- Version `document * 10 + version number`.
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, parser_generation, published_at)
  select pg_temp.id('b1', d * 10 + v), '11111111-1111-4111-8111-111111111111', pg_temp.id('a1', d), pg_temp.id('d1', 1), v,
         '00000000-0000-4000-8000-0000000000a2', 'internal', pg_temp.hash('v' || d || v),
         'knowledge/11111111-1111-4111-8111-111111111111/205/' || d || v || '.pdf',
         case v when 1 then 'superseded' else 'published' end, 'v1', now()
    from generate_series(1, 2) d, generate_series(1, 2) v;
update public.knowledge_sources s set current_version_id = v.id
  from public.source_versions v where v.source_id = s.id and v.version_number = 2 and s.collection_id = pg_temp.id('d1', 1);
-- Generation 1 has an index job with text to index; generation 2 has only a finished extract job.
insert into public.ingestion_jobs (id, organisation_id, source_version_id, stage, executor, status, data_class,
                                   parser_generation, index_generation, attempt, lease_fence, completed_at)
  select pg_temp.id('c' || j.i, d), '11111111-1111-4111-8111-111111111111', pg_temp.id('b1', d * 10 + 1), j.stage, 'cloud_worker',
         'succeeded', 'internal', 'v1', j.generation, 1, 1, now()
    from generate_series(1, 2) d, (values (1, 'extract', 1), (2, 'index', 1), (3, 'extract', 2)) as j(i, stage, generation);
insert into public.extraction_artifacts (organisation_id, source_version_id, stage, parser_generation, index_generation,
                                         artifact_index, locator, body_text, confidence, notes, producer, data_class, fence)
  select '11111111-1111-4111-8111-111111111111', pg_temp.id('b1', d * 10 + 1), 'extract', 'v1', 1, 0, '{"page":1}',
         'Synthetic text 205', 0.9, '[]', 'cloud_worker', 'internal', 1
    from generate_series(1, 2) d;

do $$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform public.revoke_source_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('a1', 1), 'Synthetic');
end;
$$;
select is((select string_agg(v.state || ' ' || s.lifecycle_state, ', ' order by v.id)
             from public.source_versions v join public.knowledge_sources s on s.id = v.source_id
            where s.collection_id = pg_temp.id('d1', 1)),
  'superseded revoked, revoked revoked, superseded active, published active',
  '1 the replaced version of the revoked document is still marked superseded');

create temporary table t_lease (stage text, document integer, job_id uuid, token text, fence bigint) on commit drop;
-- Puts one job of a replaced version back in the queue and leases it.
create function pg_temp.replay(p_stage text, p_document integer) returns void
language plpgsql as $$
declare
  v_job uuid := pg_temp.id(case p_stage when 'extract' then 'c1' else 'c2' end, p_document);
  v_lease record;
begin
  update public.ingestion_jobs set status = 'queued', completed_at = null where id = v_job;
  loop
    select * into v_lease from job_api.lease_parse_job_v1(pg_temp.hash('cloud'), p_stage, 600);
    if not v_lease.o_found then
      raise exception 'the % job of document % was not leased', p_stage, p_document;
    end if;
    exit when v_lease.o_job_id = v_job;
  end loop;
  insert into t_lease values (p_stage, p_document, v_job, v_lease.o_lease_token, v_lease.o_fence);
end;
$$;
do $$ begin perform pg_temp.replay(s, d) from unnest(array['extract', 'index']) s, generate_series(1, 2) d; end; $$;

create function pg_temp.complete(p_document integer) returns text
language plpgsql as $$
declare
  v_out text;
begin
  select c.o_outcome into v_out
    from t_lease l,
         job_api.complete_parse_job_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence, pg_temp.id('b1', p_document * 10 + 1),
           'extract', 1, '[{"artifact_index": 7, "body_text": "Synthetic replay 205"}]', '[]', 0.9) c
   where l.stage = 'extract' and l.document = p_document;
  return v_out;
exception when others then
  return sqlstate;
end;
$$;

-- ---------------------------------------------------------------- 2-4 what a lease hands out
select is(
  (select string_agg(concat_ws(' ', l.document, r.o_found, coalesce(r.o_object_ref, 'no key')), ', ' order by l.document)
     from t_lease l, job_api.object_ref_for_lease_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence) r where l.stage = 'extract'),
  '1 f no key, 2 t knowledge/11111111-1111-4111-8111-111111111111/205/21.pdf',
  '2 object_ref_for_lease_v1 gives no key for the revoked document');
select is(
  (select string_agg(concat_ws(' ', l.document, r.o_found, coalesce(r.o_object_ref, 'no key'), (r.o_content_hash is not null)), ', ' order by l.document)
     from t_lease l, job_api.object_ref_for_lease_v2(pg_temp.hash('cloud'), l.job_id, l.token, l.fence) r where l.stage = 'extract'),
  '1 f no key f, 2 t knowledge/11111111-1111-4111-8111-111111111111/205/21.pdf t',
  '3 nor does object_ref_for_lease_v2, and it gives no hash');
select is(
  (select string_agg(concat_ws(' ', l.document, r.o_found, coalesce(r.o_body_text, 'no text')), ', ' order by l.document)
     from t_lease l, job_api.artifacts_for_lease_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence) r where l.stage = 'index'),
  '1 f no text, 2 t Synthetic text 205', '4 artifacts_for_lease_v1 gives no text of it');

-- ---------------------------------------------------------------- 5-8 a finished extraction
select is(pg_temp.complete(1), '42501', '5 the extraction of the revoked document is refused');
select is((select count(*)::int from public.extraction_artifacts where body_text = 'Synthetic replay 205'), 0, '6 and no text is stored');
do $$
begin
  perform 1 from t_lease l, job_api.abort_parse_job_v1(pg_temp.hash('cloud'), l.job_id, l.token, l.fence, 'source_revoked')
    where l.stage = 'extract' and l.document = 1;
end;
$$;
select is((select status || ' ' || last_error from public.ingestion_jobs where id = pg_temp.id('c1', 1)),
  'cancelled source_revoked', '7 the worker can still end the job with the reason');
select is(pg_temp.complete(2), 'completed', '8 the extraction of the active document is accepted');

-- ---------------------------------------------------------------- 9-11 an old event
update public.outbox_events set processed_at = now() where processed_at is null;
insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id, payload)
  select '11111111-1111-4111-8111-111111111111', 'knowledge.ingestion_job.extract_succeeded', 'ingestion_job', pg_temp.id('c3', d), '{}'
    from generate_series(1, 2) d;
select is(
  (select concat_ws('/', o_processed, o_enqueued, o_skipped) from job_api.dispatch_outbox_v1(pg_temp.hash('cloud'), 100)),
  '2/1/1', '9 of two old events, one queues a job');
select is(
  (select string_agg(j.source_version_id::text, ', ') from public.ingestion_jobs j
    where j.source_version_id in (pg_temp.id('b1', 11), pg_temp.id('b1', 21)) and j.stage = 'index' and j.index_generation = 2),
  pg_temp.id('b1', 21)::text, '10 and it is the one of the active document');
select is((select count(*)::int from public.outbox_events where processed_at is null), 0, '11 neither event is delivered again');

select * from finish();
rollback;
