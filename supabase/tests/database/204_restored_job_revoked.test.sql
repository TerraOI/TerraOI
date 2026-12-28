-- T-404 (acceptance test 6): an old ingestion job or event that is back in the queue after its source was
-- revoked, as a restore can leave it, does not make the source readable again. pgTAP slot `204`.
--
-- 036, 045 and 060 revoke a source while a job is running. Here the revoke is done first, and then every stage
-- is replayed from the queue to its end. Document 3 is not revoked: the same replay publishes it, so the
-- refusals of 1 and 2 are not faults of the replay.
--
-- This is one database, not a restored copy. The rehearsal on staging stays owed (#396).
begin;
create extension if not exists pgtap with schema extensions;

select plan(13);

create function pg_temp.id(p_prefix text, p_n integer) returns uuid
language sql immutable as $$ select (p_prefix || '040000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;
create function pg_temp.hash(p_seed text) returns text
language sql immutable as $$ select md5('t404-204-' || p_seed) || md5('t404-204-tail-' || p_seed) $$;

-- Every table below names version `document * 10 + version number`.
create temporary table t_version (n integer primary key, document integer, state text) on commit drop;
insert into t_version values
  (11, 1, 'superseded'), (12, 1, 'published'),  -- published, then revoked; 11 is the version that 12 replaced
  (21, 2, 'indexing'),                          -- approved and revoked before it was published
  (31, 3, 'indexing');                          -- approved and never revoked

insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('syn-t404-204', pg_temp.hash('cloud'), 'cloud_worker', array['11111111-1111-4111-8111-111111111111']::uuid[]);
insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class, auto_publish) values
  (pg_temp.id('d1', 1), '11111111-1111-4111-8111-111111111111', 'restored-204', 'uav-compliance', 'Restored 204 (synthetic)', 'internal', false);
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  select pg_temp.id('a1', d), '11111111-1111-4111-8111-111111111111', pg_temp.id('d1', 1), 'upload', 'syn-204-' || d,
         '00000000-0000-4000-8000-0000000000a2'
    from generate_series(1, 3) d;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, parser_generation, published_at)
  select pg_temp.id('b1', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('a1', document), pg_temp.id('d1', 1), n % 10,
         '00000000-0000-4000-8000-0000000000a2', 'internal', pg_temp.hash('v' || n),
         'knowledge/11111111-1111-4111-8111-111111111111/204/' || n || '.pdf', state, 'v1',
         case when document = 1 then now() end
    from t_version;
update public.knowledge_sources set current_version_id = pg_temp.id('b1', 12) where id = pg_temp.id('a1', 1);
insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id)
  select '11111111-1111-4111-8111-111111111111', pg_temp.id('b1', n), 'approve', '00000000-0000-4000-8000-0000000000a1' from t_version;
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count)
  select pg_temp.id('e1', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('b1', n), 0, '{"page":1}',
         'Synthetic text SQ-204' || document, 'internal', 5
    from t_version;
insert into public.ingestion_jobs (id, organisation_id, source_version_id, stage, executor, status, data_class,
                                   parser_generation, index_generation, attempt, lease_fence, completed_at)
  select pg_temp.id('c' || s.i, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('b1', n), s.stage, 'cloud_worker',
         'succeeded', 'internal', 'v1', 1, 1, 1, now()
    from t_version, (values (1, 'extract'), (2, 'index'), (3, 'publish')) as s(i, stage);

-- Every way a person can reach the text or the file of a document.
create function pg_temp.reads(p_person text, p_document integer) returns text
language plpgsql as $$
declare
  v_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_person, true);
  set local role authenticated;
  select concat_ws(', ',
    'search ' || (select count(*) from public.search_corpus_v1(v_org, array['uav-compliance'], null, null,
                    'SQ-204' || p_document, null, null, null, null, 25) r where r.o_body_text like '%SQ-204' || p_document),
    'lookup ' || (select count(*) from public.exact_lookup_v1(v_org, array['uav-compliance'], null, null,
                    'SQ-204' || p_document, 25)),
    'authorized ' || public.authorize_source_access_v1(v_org, pg_temp.id('a1', p_document), 'retrieve'),
    'opened ' || (select count(*) from generate_series(1, 2) v,
                    lateral public.cite_source_object_v1(v_org, pg_temp.id('e1', p_document * 10 + v))),
    'passages ' || (select count(*) from public.knowledge_chunks c where c.body_text like '%SQ-204' || p_document))
    into v_out;
  reset role;
  return v_out;
end;
$$;

-- Puts one job back in the queue, leases it and does the stage's work. A refused job ends as the workers end it.
create function pg_temp.replay(p_n integer, p_stage text) returns text
language plpgsql as $$
declare
  v_lease record;
  v_out text;
begin
  update public.ingestion_jobs set status = 'queued', completed_at = null
   where source_version_id = pg_temp.id('b1', p_n) and stage = p_stage;
  loop
    select * into v_lease from job_api.lease_parse_job_v1(pg_temp.hash('cloud'), p_stage, 600);
    if not v_lease.o_found then
      return p_stage || ' not leased';
    end if;
    exit when v_lease.o_source_version_id = pg_temp.id('b1', p_n);
  end loop;
  begin
    if p_stage = 'extract' then
      select o_outcome into v_out from job_api.complete_parse_job_v1(pg_temp.hash('cloud'), v_lease.o_job_id,
        v_lease.o_lease_token, v_lease.o_fence, v_lease.o_source_version_id, p_stage, 1,
        '[{"artifact_index": 0, "body_text": "Synthetic text"}]', '[]', 0.9);
    elsif p_stage = 'index' then
      select o_outcome into v_out from job_api.write_chunks_v1(pg_temp.hash('cloud'), v_lease.o_job_id,
        v_lease.o_lease_token, v_lease.o_fence, v_lease.o_source_version_id, 1, null,
        jsonb_build_array(jsonb_build_object('chunk_index', 0, 'body_text', 'Synthetic text SQ-204' || p_n / 10)));
    else
      select o_outcome into v_out from job_api.publish_version_v1(pg_temp.hash('cloud'), v_lease.o_job_id,
        v_lease.o_lease_token, v_lease.o_fence, v_lease.o_source_version_id, 1);
    end if;
  exception when others then
    v_out := sqlstate;
    perform 1 from job_api.abort_parse_job_v1(pg_temp.hash('cloud'), v_lease.o_job_id, v_lease.o_lease_token,
      v_lease.o_fence, 'source_revoked');
  end;
  return p_stage || ' ' || v_out;
end;
$$;

create function pg_temp.jobs(p_n integer) returns text
language sql as $$
  select coalesce(string_agg(concat_ws(' ', stage, status, last_error), ', ' order by stage), 'none')
    from public.ingestion_jobs where source_version_id = pg_temp.id('b1', p_n)
$$;

-- ---------------------------------------------------------------- 1-2 the revoke
select is(pg_temp.reads('a2', 1), 'search 1, lookup 1, authorized true, opened 1, passages 2',
  '1 before the revoke a member finds and opens document 1');

do $$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform public.revoke_source_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('a1', d), 'Synthetic') from generate_series(1, 2) d;
end;
$$;
select is(pg_temp.reads('a2', 1), 'search 0, lookup 0, authorized false, opened 0, passages 0',
  '2 after it, not by any way');

-- ---------------------------------------------------------------- 3-4 an old event, with its next job gone
create temporary table t_kept_jobs on commit drop as
  select * from public.ingestion_jobs where source_version_id in (pg_temp.id('b1', 12), pg_temp.id('b1', 21), pg_temp.id('b1', 31))
     and stage in ('index', 'publish');
delete from public.ingestion_jobs where id in (select id from t_kept_jobs);
insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id, payload)
  select '11111111-1111-4111-8111-111111111111', 'knowledge.ingestion_job.extract_succeeded', 'ingestion_job', pg_temp.id('c1', n), '{}'
    from unnest(array[12, 21, 31]) n;
do $$ begin perform 1 from job_api.dispatch_outbox_v1(pg_temp.hash('cloud'), 100); end; $$;
select is(pg_temp.jobs(12) || ' / ' || pg_temp.jobs(21), 'extract succeeded / extract succeeded',
  '3 an old event delivered again queues no job for a revoked document');
select is(pg_temp.jobs(31), 'extract succeeded, index queued', '4 and queues one for document 3');
delete from public.ingestion_jobs where source_version_id = pg_temp.id('b1', 31) and stage = 'index';
insert into public.ingestion_jobs select * from t_kept_jobs on conflict do nothing;

-- ---------------------------------------------------------------- 5-9 every stage, back in the queue
select is(concat_ws(', ', pg_temp.replay(12, 'extract'), pg_temp.replay(12, 'index'), pg_temp.replay(12, 'publish')),
  'extract 42501, index 42501, publish 42501', '5 every stage of the revoked version is refused');
select is(pg_temp.jobs(12), 'extract cancelled source_revoked, index cancelled source_revoked, publish cancelled source_revoked',
  '6 and each job ends with the reason');
select is(concat_ws(', ', pg_temp.replay(21, 'extract'), pg_temp.replay(21, 'index'), pg_temp.replay(21, 'publish')),
  'extract 42501, index 42501, publish 42501', '7 so is every stage of an approved version that was revoked before it was published');
-- The extract stage of a replaced version is not refused (#1072). Its result is not asserted here.
do $$ begin perform pg_temp.replay(11, 'extract'); end; $$;
select is(concat_ws(', ', pg_temp.replay(11, 'index'), pg_temp.replay(11, 'publish')), 'index 42501, publish 42501',
  '8 the version that was replaced earlier cannot be indexed or published either');
select is(
  (select string_agg(v.state || ' ' || s.lifecycle_state || ' ' || coalesce(s.current_version_id::text, 'no current version'), ', ' order by v.id)
     from public.source_versions v join public.knowledge_sources s on s.id = v.source_id
    where s.id in (pg_temp.id('a1', 1), pg_temp.id('a1', 2))),
  'superseded revoked no current version, revoked revoked no current version, revoked revoked no current version',
  '9 the replays changed no version and no source');

-- ---------------------------------------------------------------- 10-13 what people can reach afterwards
select is(pg_temp.reads('a2', 1) || ' / ' || pg_temp.reads('a2', 2),
  'search 0, lookup 0, authorized false, opened 0, passages 0 / search 0, lookup 0, authorized false, opened 0, passages 0',
  '10 a member reaches neither revoked document');
select is(pg_temp.reads('a1', 1) || ' / ' || pg_temp.reads('a1', 2),
  'search 0, lookup 0, authorized false, opened 0, passages 0 / search 0, lookup 0, authorized false, opened 0, passages 0',
  '11 nor does a reviewer');
select is(concat_ws(', ', pg_temp.replay(31, 'extract'), pg_temp.replay(31, 'index'), pg_temp.replay(31, 'publish')),
  'extract completed, index completed, publish published', '12 control: the same replay publishes document 3');
select is(pg_temp.reads('a2', 3), 'search 1, lookup 1, authorized true, opened 1, passages 1', '13 and a member then finds and opens it');

select * from finish();
rollback;
