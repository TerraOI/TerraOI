-- TEMPORARY (#919): cost of the rewrite on CI's real Postgres. Removed before this PR is ready for review.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
create function pg_temp.fill(p_from int, p_to int) returns void language sql as $$
  insert into public.source_versions
    select (jsonb_populate_record(v, jsonb_build_object('id', gen_random_uuid(), 'version_number', p_to, 'content_hash', md5(p_to::text) || md5(p_to::text)))).*
      from public.source_versions v where data_class = 'public' limit 1;
  insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, body_text, data_class)
    select v.organisation_id, v.id, i, (select string_agg(case when k % 60 = 0 then 'M3' || i % 90 || '/M4' || k else translate(substr(md5((hashtext(i || '-' || k) % 4000)::text), 1, 3 + k % 7), '0123456789', 'ghijklmnop') end, ' ')
             from generate_series(1, 230) k ), 'public'
      from generate_series(p_from, p_to) i, (select * from public.source_versions where version_number = p_to) v;
$$;
create function pg_temp.t(p text, p_expression text) returns void language plpgsql as $$ declare a timestamptz := clock_timestamp(); begin
  execute 'alter table public.knowledge_chunks alter column search_vector set expression as (' || p_expression || ')';
  raise warning 'TIMING % passages=% ms=% avg_chars=% table=% gin=%', p, (select count(*) from public.knowledge_chunks), round(extract(epoch from clock_timestamp() - a) * 1000),
    (select avg(length(body_text))::int from public.knowledge_chunks), pg_size_pretty(pg_total_relation_size('public.knowledge_chunks')), pg_size_pretty(pg_relation_size('public.knowledge_chunks_search_idx'));
end $$;
do $$ declare r record; begin
  for r in select * from (values (1001, 11000), (11001, 21000)) x(a, b) loop
    perform pg_temp.fill(r.a, r.b);
    set constraints all immediate;
    for i in 1..3 loop
      perform pg_temp.t('old expression', 'to_tsvector(''simple''::regconfig, body_text)');
      perform pg_temp.t('new expression', 'public.knowledge_chunk_search_vector(body_text)');
    end loop;
  end loop;
  raise warning 'TIMING %', version();
end $$;
select pass('timing');
select * from finish();
rollback;
