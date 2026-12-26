-- TEMPORARY measurement for #683, removed before review. Synthetic rows only.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
create temp table t_time (n int generated always as identity, line text);
grant insert, select on t_time to authenticated;

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id)
select ('e9990000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111',
       '51000000-0000-4000-8000-000000000001', 'upload', 'tmp-999-' || n from generate_series(1, 20000) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, parser_generation, published_at)
select ('e9980000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111',
       ('e9990000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a4', 'public',
       md5('a' || n) || md5('b' || n), 'knowledge/999/' || n, 'published', 'v1', now() from generate_series(1, 20000) n;
create function pg_temp.cites(p_seed int) returns uuid[] language sql immutable as $fn$
  select array_agg(('e9980000-0000-4000-8000-' || lpad((1 + (p_seed * 7919 + i * 31) % 2000)::text, 12, '0'))::uuid) from generate_series(1, 64) i
$fn$;
create function pg_temp.txt(p_n int) returns text language sql immutable as $fn$ select 'Synthetic 999 ' || p_n || repeat(' filler', 100) $fn$;
insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, state, reviewer_user_id, reviewed_at)
select '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'note',
       pg_temp.txt(100000 + n), 'public', 'rejected', '00000000-0000-4000-8000-0000000000a1', now() from generate_series(1, 20000) n;
create function pg_temp.open_notes(p_cited boolean) returns void language sql as $fn$
  delete from public.knowledge_submissions where state = 'submitted';
  insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, state, cited_source_version_ids)
  select '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'note',
         pg_temp.txt(n), 'public', 'submitted', case when p_cited then pg_temp.cites(n) else '{}' end from generate_series(1, 100) n
$fn$;
create function pg_temp.timing(p_label text) returns void language plpgsql security invoker as $fn$
declare v_start timestamptz; v_v1 numeric := 1e9; v_v2 numeric := 1e9; v_rows int; v_earlier int;
begin
  for i in 1..3 loop
    perform public.clear_tenant_scope(); v_start := clock_timestamp();
    perform * from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review');
    v_v1 := least(v_v1, extract(epoch from clock_timestamp() - v_start) * 1000);
    perform public.clear_tenant_scope(); v_start := clock_timestamp();
    select count(*), count(l.earlier_outcome) into v_rows, v_earlier
      from public.list_knowledge_submissions_v2('11111111-1111-4111-8111-111111111111', 'review') l;
    v_v2 := least(v_v2, extract(epoch from clock_timestamp() - v_start) * 1000);
  end loop;
  insert into t_time (line) values (format('%s: v1 %s ms, v2 %s ms, rows %s, with earlier %s', p_label, round(v_v1, 1), round(v_v2, 1), v_rows, v_earlier));
end $fn$;
create function pg_temp.as_a1(p_label text) returns void language plpgsql as $fn$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform set_config('role', 'authenticated', true);
  perform pg_temp.timing(p_label);
  perform set_config('role', 'none', true);
end $fn$;
insert into t_time (line) values (version());
select pg_temp.open_notes(false);
select pg_temp.as_a1('A 100 open, no copies, not analyzed');
analyze public.knowledge_submissions; analyze public.source_versions; analyze public.knowledge_sources;
select pg_temp.as_a1('B same, analyzed');
do $do$ declare r text; begin
  for r in execute $q$explain (analyze, costs off, timing off) select s.id from public.knowledge_submissions s
      where s.organisation_id = '11111111-1111-4111-8111-111111111111' and s.state = 'rejected'
        and encode(extensions.digest(s.proposed_text, 'sha256'), 'hex') = repeat('0', 64)$q$ loop
    insert into t_time (line) values (r);
  end loop; end $do$;
insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, state, reviewer_user_id, reviewed_at, cited_source_version_ids)
select '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'note',
       pg_temp.txt(n), 'public', 'rejected', '00000000-0000-4000-8000-0000000000a1', now(), pg_temp.cites(n) from generate_series(1, 100) n;
select pg_temp.open_notes(true);
select pg_temp.as_a1('C 100 open citing 64 each, each with one rejected copy citing 64');
delete from public.knowledge_submissions where proposed_text = any (select pg_temp.txt(n) from generate_series(1, 100) n) and state = 'rejected';
select pg_temp.as_a1('D 100 open citing 64 each, no copies');
insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, state, reviewer_user_id, reviewed_at, cited_source_version_ids)
select '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'note',
       pg_temp.txt(1), 'public', 'rejected', '00000000-0000-4000-8000-0000000000a1', now(), pg_temp.cites(1) from generate_series(1, 1000) n;
select pg_temp.open_notes(false);
select pg_temp.as_a1('E 100 open without citations, one text rejected 1000 times citing 64');
delete from public.knowledge_submissions where proposed_text = pg_temp.txt(1) and state = 'rejected';
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id)
select ('e9960000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111',
       '51000000-0000-4000-8000-000000000001', 'note', 'knowledge_submission/e9970000-0000-4000-8000-' || lpad(n::text, 12, '0') from generate_series(1, 100) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, parser_generation, revoked_at)
select ('e9960000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111',
       ('e9960000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a4', 'public',
       encode(extensions.digest(pg_temp.txt(n), 'sha256'), 'hex'), 'knowledge/999/note-' || n, 'revoked', 'v1', now() from generate_series(1, 100) n;
insert into public.knowledge_submissions (id, organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, state, reviewer_user_id, reviewed_at, cited_source_version_ids, source_id, source_version_id)
select ('e9970000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'note',
       pg_temp.txt(n), 'public', 'approved', '00000000-0000-4000-8000-0000000000a1', now(), pg_temp.cites(n),
       ('e9960000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('e9960000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
  from generate_series(1, 100) n;
select pg_temp.as_a1('F 100 open without citations, each with one revoked approved note citing 64');
do $do$ declare r text; begin for r in select line from t_time order by n loop raise warning 'TMP683 %', r; end loop; end $do$;
select pass('1 numbers');
select * from finish();
rollback;
