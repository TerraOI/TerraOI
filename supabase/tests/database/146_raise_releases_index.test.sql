-- T-213 / #941: a class raise during embedding sends the index job back for another try, at the new class.
-- pgTAP slot `146`. The write that waits for the raise in a second session is `147`.
begin;
create extension if not exists pgtap with schema extensions;

select plan(22);

create temporary table t_lease (
  n integer, try integer, token text, fence bigint, data_class text, primary key (n, try)
) on commit drop;
create temporary table t_out (k text primary key, v text) on commit drop;

create function pg_temp.id(p_prefix text, p_n integer) returns uuid
language sql immutable as $$ select (p_prefix || '941000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;

create function pg_temp.hash(p_seed text) returns text
language sql immutable as $$ select md5('t213-941-' || p_seed) || md5('t213-941-tail-' || p_seed) $$;

create function pg_temp.out(p_key text) returns text
language sql as $$ select v from pg_temp.t_out where k = p_key $$;

-- Leases the oldest waiting index job and records it under its document's number.
create function pg_temp.lease(p_try integer) returns text
language sql as $$
  insert into pg_temp.t_lease (n, try, token, fence, data_class)
    select right(o_job_id::text, 12)::integer, p_try, o_lease_token, o_fence, o_data_class
      from job_api.lease_parse_job_v1(pg_temp.hash('cloud'), 'index', 600)
     where o_found
  returning n::text
$$;

-- The worker's write: one chunk at the class it read before it embedded. Null p_index is a write without vectors.
create function pg_temp.write(
  p_n integer, p_try integer, p_class text, p_index integer default null,
  p_body text default 'Synthetic chunk.', p_seed text default 'cloud'
) returns text
language plpgsql as $$
declare
  v text;
begin
  select w.o_outcome || ' chunks=' || w.o_chunk_count || ' vectors=' || w.o_vector_count into v
    from pg_temp.t_lease l,
         job_api.write_chunks_v1(pg_temp.hash(p_seed), pg_temp.id('95', p_n), l.token, l.fence,
           pg_temp.id('71', p_n), 1, case when p_index is not null then pg_temp.id('91', p_index) end,
           jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
             'chunk_index', 0, 'body_text', p_body, 'data_class', p_class,
             'embedding', case when p_index is not null then '[1, 0, 0]'::jsonb end)))) w
   where l.n = p_n and l.try = p_try;
  return v;
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.release(p_n integer, p_try integer) returns text
language plpgsql as $$
declare
  v text;
begin
  select r.o_outcome into v
    from pg_temp.t_lease l,
         job_api.release_index_job_v1(pg_temp.hash('cloud'), pg_temp.id('95', p_n), l.token, l.fence, 'class_raised') r
   where l.n = p_n and l.try = p_try;
  return v;
exception when others then
  return sqlstate;
end;
$$;

create function pg_temp.end_hold(p_n integer) returns void
language sql as $$
  update public.ingestion_jobs set lease_expires_at = now() - interval '1 second' where id = pg_temp.id('95', p_n)
$$;

create function pg_temp.job(p_n integer) returns text
language sql as $$
  select status || '/' || attempt || '/' || coalesce(last_error, '-') from public.ingestion_jobs
   where id = pg_temp.id('95', p_n)
$$;

-- Everything stored for a document: the class of each chunk, and the number of vectors.
create function pg_temp.stored(p_n integer) returns text
language sql as $$
  select coalesce((select string_agg(c.data_class, ' ') from public.knowledge_chunks c
                    where c.source_version_id = pg_temp.id('71', p_n)), 'no chunks')
         || ' vectors=' || (select count(*) from public.chunk_embeddings e
                              join public.knowledge_chunks c on c.id = e.chunk_id
                             where c.source_version_id = pg_temp.id('71', p_n))
$$;

insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('syn-t213-raise-releases-index', pg_temp.hash('cloud'), 'cloud_worker',
   array['11111111-1111-4111-8111-111111111111']::uuid[]),
  ('syn-t213-raise-releases-index-c2', pg_temp.hash('other-company'), 'cloud_worker',
   array['22222222-2222-4222-8222-222222222222']::uuid[]);

-- Index 1 may hold public and internal text, index 2 public text only.
insert into public.embedding_indexes (
  id, organisation_id, index_key, provider_key, model, dimensions, metric, generation, status, cleared_for) values
  (pg_temp.id('91', 1), '11111111-1111-4111-8111-111111111111', 'syn-941-internal', 'workers_ai', 'synthetic', 3,
   'cosine', 1, 'active', array['public', 'internal']),
  (pg_temp.id('91', 2), '11111111-1111-4111-8111-111111111111', 'syn-941-public', 'workers_ai', 'synthetic', 3,
   'cosine', 1, 'active', array['public']);

-- Collection 1 is raised while its jobs are leased. Collection 2 never is.
insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class)
  select pg_temp.id('51', n), '11111111-1111-4111-8111-111111111111', 'raise-releases-index-' || n,
         'uav-compliance', 'Raise releases index ' || n || ' (synthetic)', 'public'
    from generate_series(1, 2) n;
-- Document 4 is above its collection from the start. Document 5 is in collection 2.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  select pg_temp.id('61', n), '11111111-1111-4111-8111-111111111111',
         pg_temp.id('51', case when n = 5 then 2 else 1 end), 'upload', 'syn-941-' || n,
         '00000000-0000-4000-8000-0000000000a1'
    from generate_series(1, 5) n;
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation)
  select pg_temp.id('71', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('61', n),
         pg_temp.id('51', case when n = 5 then 2 else 1 end), 1, '00000000-0000-4000-8000-0000000000a1',
         case n when 4 then 'client_confidential' when 5 then 'internal' else 'public' end,
         pg_temp.hash('v' || n), 'knowledge/syn-941/' || n || '.pdf', 'received', 'v1'
    from generate_series(1, 5) n;
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, created_at)
  select pg_temp.id('95', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', n), 'index',
         'cloud_worker', 'queued', v.data_class, 'v1', 1, now() - interval '9 hours' + n * interval '1 minute'
    from generate_series(1, 5) n join public.source_versions v on v.id = pg_temp.id('71', n);

insert into t_out select 'lease-' || n, pg_temp.lease(1) from generate_series(1, 5) n;
select is((select string_agg(n || ':' || data_class, ' ' order by n) from t_lease),
  '1:public 2:public 3:public 4:client_confidential 5:internal', '1 five index jobs are leased at the class of their version');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
select isnt(public.review_reclass_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('51', 1), 'internal'),
  null, '2 a reviewer raises collection 1 while the text is being embedded');
reset role;

-- ---------------------------------------------------------------- 3-9 the new class may be embedded
select is(pg_temp.write(1, 1, 'public', 1),
  'TR001 the data class was raised while the job was running',
  '3 a write at the class from before the raise is refused with a code of its own, and names no record');
select is(pg_temp.stored(1) || ' ' || pg_temp.job(1), 'no chunks vectors=0 leased/2/-',
  '4 it stores nothing and leaves the lease with the worker');
select is(pg_temp.release(1, 1) || ' ' || pg_temp.job(1), 'released queued/2/class_raised',
  '5 the worker gives the job back, and the attempt stays used');
select is((select lease_expires_at - now() from public.ingestion_jobs where id = pg_temp.id('95', 1)),
  interval '5 minutes', '6 it is held for five minutes');
insert into t_out select 'end-hold-1', pg_temp.end_hold(1)::text;
insert into t_out select 'again-1', pg_temp.lease(2);
select is((select data_class from t_lease where n = 1 and try = 2), 'internal',
  '7 the next lease gives the new class');
select is(pg_temp.write(1, 2, 'internal', 1), 'completed chunks=1 vectors=1', '8 and the document is indexed');
select is(pg_temp.stored(1) || ' ' || pg_temp.job(1), 'internal vectors=1 succeeded/3/-',
  '9 at the new class, with its vector');

-- ---------------------------------------------------------------- 10-13 the new class may not be embedded
select is(left(pg_temp.write(2, 1, 'public', 2), 5) || ' ' || pg_temp.release(2, 1), 'TR001 released',
  '10 a document whose index is cleared for the old class only goes back too');
insert into t_out select 'end-hold-2', pg_temp.end_hold(2)::text;
insert into t_out select 'again-2', pg_temp.lease(2);
select is(left(pg_temp.write(2, 2, 'internal', 2), 5) || ' ' || pg_temp.stored(2), '23514 no chunks vectors=0',
  '11 vectors at the new class are refused for that index');
select is(pg_temp.write(2, 2, 'internal'), 'completed chunks=1 vectors=0', '12 the write without vectors completes');
select is(pg_temp.stored(2), 'internal vectors=0', '13 so the text is stored at the new class and no vector is');

-- ---------------------------------------------------------------- 14-16 attempts stay limited
update public.ingestion_jobs set attempt = job_api.max_attempts() + 1 where id = pg_temp.id('95', 3);
select is(left(pg_temp.write(3, 1, 'public', 1), 5) || ' ' || pg_temp.release(3, 1), 'TR001 failed',
  '14 a raise during the last allowed attempt ends the job');
select is(pg_temp.job(3) || ' ' || pg_temp.stored(3),
  'failed/' || (job_api.max_attempts() + 1) || '/retries_exhausted no chunks vectors=0',
  '15 as the dead letter every other stage uses, with nothing stored');
insert into t_out select 'again-3', coalesce(pg_temp.lease(3), 'nothing');
select is(pg_temp.out('again-3'), 'nothing', '16 and it is never leased again');

-- ---------------------------------------------------------------- 17-22 every other refusal keeps its code
select is(left(pg_temp.write(4, 1, 'internal'), 5), '23514',
  '17 a class too low for a version that the raise did not change is a fault of the write');
select is(left(pg_temp.write(5, 1, 'public'), 5), '23514',
  '18 so is a class too low in a collection that was never raised');

insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, attempt, lease_token, lease_expires_at, lease_fence)
  values (pg_temp.id('95', 6), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', 1), 'index', 'cloud_worker',
          'leased', 'internal', 'v2', 1, 2, 'syn-941-lease-6', now() + interval '5 minutes', 1);
create function pg_temp.write_again(p_class text, p_body text, p_token text, p_seed text) returns text
language plpgsql as $$
begin
  perform 1 from job_api.write_chunks_v1(pg_temp.hash(p_seed), pg_temp.id('95', 6), p_token, 1, pg_temp.id('71', 1), 1,
    null, jsonb_build_array(jsonb_build_object('chunk_index', 0, 'body_text', p_body, 'data_class', p_class)));
  return 'written';
exception when others then
  return sqlstate;
end;
$$;
select is(pg_temp.write_again('restricted', 'Synthetic chunk.', 'syn-941-lease-6', 'cloud') || ' '
          || pg_temp.write_again('no-such-class', 'Synthetic chunk.', 'syn-941-lease-6', 'cloud'),
  '23514 23514', '19 in the raised collection, a class that may not be stored at all is a fault of the write');
select is(pg_temp.write_again('internal', 'Other text.', 'syn-941-lease-6', 'cloud'), '23514',
  '20 and so is text that differs from the stored chunk');
select is(pg_temp.write_again('public', 'Synthetic chunk.', 'another-lease', 'cloud') || ' '
          || pg_temp.write_again('public', 'Synthetic chunk.', 'syn-941-lease-6', 'other-company'),
  '42501 42501', '21 without the lease, or from another company, the answer does not tell that there was a raise');
select is((select status || '/' || attempt from public.ingestion_jobs where id = pg_temp.id('95', 6)), 'leased/2',
  '22 none of those refusals changed the job');

select * from finish();
rollback;
