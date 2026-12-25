-- T-213 / #943: a collection's class can be raised while it holds a revoked document. pgTAP slot `144`.
-- A revoke that meets a raise in a second session is `145`.
--
-- One public collection holds a document in each of the twelve version states. Each has a finished extract job,
-- an open index job, an artifact, a chunk and a vector in an index cleared for `public` only.
begin;
create extension if not exists pgtap with schema extensions;

select plan(12);

create temporary table t_doc (n integer primary key, state text) on commit drop;
insert into t_doc values
  (1, 'received'), (2, 'validating'), (3, 'extracting'), (4, 'indexing'), (5, 'awaiting_review'), (6, 'published'),
  (7, 'quarantined'), (8, 'failed'), (9, 'superseded'), (10, 'deleting'), (11, 'deleted'), (12, 'revoked');
create temporary table t_out (k text primary key, v text) on commit drop;
grant select, insert on t_out to authenticated;

create function pg_temp.id(p_prefix text, p_n integer) returns uuid
language sql immutable as $$ select (p_prefix || '430000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;

create function pg_temp.try_raise() returns text
language plpgsql as $$
begin
  perform public.review_reclass_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('51', 1), 'internal');
  return 'raised';
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class) values
  (pg_temp.id('51', 1), '11111111-1111-4111-8111-111111111111', 'raise-skips-revoked', 'uav-compliance',
   'Raise skips revoked (synthetic)', 'public');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  select pg_temp.id('61', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('51', 1), 'upload',
         'syn-943-' || n, '00000000-0000-4000-8000-0000000000a1'
    from t_doc;
-- Document 12 starts as published. revoke_source_v1 revokes it below.
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation)
  select pg_temp.id('71', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('61', n), pg_temp.id('51', 1), 1,
         '00000000-0000-4000-8000-0000000000a1', 'public', md5('943-' || n) || md5('943-tail-' || n),
         'knowledge/syn-943/' || n || '.pdf', case state when 'revoked' then 'published' else state end, 'v1'
    from t_doc;
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation, index_generation)
  select pg_temp.id(s.prefix, d.n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', d.n), s.stage,
         'cloud_worker', s.status, 'public', 'v1', 1
    from t_doc d, (values ('91', 'extract', 'succeeded'), ('92', 'index', 'queued')) as s(prefix, stage, status);
insert into public.extraction_artifacts (
  id, organisation_id, source_version_id, job_id, stage, parser_generation, index_generation, artifact_index,
  body_text, producer, data_class, fence)
  select pg_temp.id('93', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', n), pg_temp.id('91', n),
         'extract', 'v1', 1, 0, 'Synthetic page.', 'cloud_worker', 'public', 1
    from t_doc;
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, body_text, data_class)
  select pg_temp.id('81', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', n), 0, 'Synthetic chunk.',
         'public'
    from t_doc;
insert into public.embedding_indexes (
  id, organisation_id, index_key, provider_key, model, dimensions, metric, generation, status, cleared_for) values
  (pg_temp.id('94', 1), '11111111-1111-4111-8111-111111111111', 'syn-943', 'workers_ai', 'synthetic-943', 1024,
   'cosine', 1, 'active', array['public']);
insert into public.chunk_embeddings (id, organisation_id, chunk_id, index_id, index_generation, embedding)
  select pg_temp.id('95', n), '11111111-1111-4111-8111-111111111111', pg_temp.id('81', n), pg_temp.id('94', 1), 1,
         array_fill(0, array[1024])::extensions.vector
    from t_doc;

-- ---------------------------------------------------------------- 1-3 a revoke, then the raise
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
insert into t_out
  select 'revoke', 'revoked' || public.revoke_source_v1('11111111-1111-4111-8111-111111111111',
                                                         pg_temp.id('61', 12), 'synthetic revoke')::text;
reset role;
select is(
  (select v.state || ' ' || j.status from public.source_versions v
     join public.ingestion_jobs j on j.source_version_id = v.id and j.stage = 'index' where v.id = pg_temp.id('71', 12)),
  'revoked failed', '1 the collection holds a revoked document');
-- A revoke fails the open jobs. This one stands for a job that is open all the same.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation, index_generation)
  values (pg_temp.id('92', 13), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', 12), 'publish',
          'cloud_worker', 'queued', 'public', 'v1', 1);
create temporary table t_revoked on commit drop as
  select * from public.source_versions where id = pg_temp.id('71', 12);

set local role authenticated;
insert into t_out select 'raise', pg_temp.try_raise();
reset role;
select is((select v from t_out where k = 'raise'), 'raised', '2 a reviewer raises that collection');
select is((select data_class from public.knowledge_collections where id = pg_temp.id('51', 1)), 'internal',
  '3 and it has the new class');

-- ---------------------------------------------------------------- 4-8 every other document is raised
select results_eq(
  $$select d.state || ' ' || v.state || ' ' || v.data_class
      from t_doc d join public.source_versions v on v.id = pg_temp.id('71', d.n) where d.n < 12 order by d.n$$,
  $$select state || ' ' || state || ' internal' from t_doc where n < 12 order by n$$,
  '4 a version in any other state takes the new class and keeps its state, also one that is being deleted');
select results_eq(
  $$select d.n, j.stage || ':' || j.status || ':' || j.data_class
      from t_doc d join public.ingestion_jobs j on j.source_version_id = pg_temp.id('71', d.n)
     where d.n < 12 order by d.n, j.stage$$,
  $$select n, s from t_doc, (values ('extract:succeeded:public'), ('index:queued:internal')) as e(s)
     where n < 12 order by n, s$$,
  '5 so do their open jobs');
select is(
  (select count(*) filter (where a.data_class = 'internal') || ' ' || count(*) filter (where c.data_class = 'internal')
     from t_doc d
     join public.extraction_artifacts a on a.id = pg_temp.id('93', d.n)
     join public.knowledge_chunks c on c.id = pg_temp.id('81', d.n)
    where d.n < 12),
  '11 11', '6 and their artifacts and chunks');
select is(
  (select count(*)::integer from t_doc d join public.chunk_embeddings e on e.id = pg_temp.id('95', d.n) where d.n < 12),
  0, '7 their vectors in an index that does not clear the new class are removed');
select is(
  (select versions_raised || ' ' || chunks_raised || ' ' || artifacts_raised || ' ' || embeddings_removed
     from public.knowledge_reclass_audits where collection_id = pg_temp.id('51', 1)),
  '11 11 11 11', '8 the audit row counts those eleven documents');

-- ---------------------------------------------------------------- 9-12 the revoked document is left as it is
select is_empty(
  $$select * from public.source_versions where id = pg_temp.id('71', 12) except select * from t_revoked$$,
  '9 the revoked version is not changed at all');
select is(
  (select string_agg(stage || ':' || status || ':' || data_class, ' ' order by stage)
     from public.ingestion_jobs where source_version_id = pg_temp.id('71', 12)),
  'extract:succeeded:public index:failed:public publish:queued:public', '10 nor are its jobs, an open one included');
select is(
  (select a.data_class || ' ' || c.data_class || ' ' || (e.id is not null)
     from public.extraction_artifacts a
     join public.knowledge_chunks c on c.source_version_id = a.source_version_id
     left join public.chunk_embeddings e on e.chunk_id = c.id
    where a.source_version_id = pg_temp.id('71', 12)),
  'public public true', '11 nor its artifact, its chunk and the vector of that chunk');
select throws_ok(
  $$update public.source_versions set data_class = 'internal' where id = pg_temp.id('71', 12)$$,
  '23514', null, '12 the guard against returning a revoked version to service still refuses any other update');

select * from finish();
rollback;
