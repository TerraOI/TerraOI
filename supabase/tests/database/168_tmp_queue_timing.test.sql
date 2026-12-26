-- TEMPORARY, #953: times the review queue. Removed before review.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
do $$ begin raise warning 'BENCH % | jit %', version(), current_setting('jit'); end $$;
set local statement_timeout = '300s';

-- 2000 documents, then every case picks its 64 (or more) from them.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
select ('95300000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload'
  from generate_series(1, 2000) as n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, published_at, parser_generation, body_text)
select ('95310000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-4111-8111-111111111111', ('95300000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a1', 'public',
       encode(extensions.digest('953-' || n, 'sha256'), 'hex'), 'knowledge/953/' || n || '.pdf',
       'published', now(), 'v1', 'Synthetic 953 document.'
  from generate_series(1, 2000) as n;

-- p_notes open notes by a4, each citing p_cited different documents.
create function pg_temp.fill(p_notes int, p_cited int) returns void language plpgsql as $fn$
begin
  delete from public.knowledge_submissions where proposed_text = 'Synthetic 953 bench.';
  insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text,
                                            data_class, cited_source_version_ids, state, created_at)
  select '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
         '00000000-0000-4000-8000-0000000000a4', 'note', 'Synthetic 953 bench.', 'public',
         array(select ('95310000-0000-4000-8000-' || lpad((1 + (n * 7 + k) % 2000)::text, 12, '0'))::uuid
                 from generate_series(1, p_cited) as k), 'submitted',
         now() - make_interval(mins => n)
    from generate_series(1, p_notes) as n;
end;
$fn$;

-- Milliseconds of three reads in a row by reviewer a1, and the rows of the last.
create function pg_temp.timed(p_label text, p_sql text) returns void language plpgsql as $fn$
declare
  v_start timestamptz;
  v_rows bigint;
  v_out text := '';
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  for i in 1..3 loop
    v_start := clock_timestamp();
    execute p_sql into v_rows;
    v_out := v_out || ' ' || round(extract(epoch from clock_timestamp() - v_start) * 1000);
  end loop;
  reset role;
  raise warning 'BENCH % | rows % | ms%', p_label, v_rows, v_out;
end;
$fn$;

do $$
declare
  c_list constant text := $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$;
  c_names constant text := $q$select count(*) from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review')$q$;
  v record;
begin
  analyze public.knowledge_sources; analyze public.source_versions;
  for v in select * from (values (600, 0), (600, 1), (600, 16), (600, 64), (300, 64), (150, 64), (75, 64), (10, 1900)) as t(notes, cited) loop
    perform pg_temp.fill(v.notes, v.cited);
    analyze public.knowledge_submissions;
    perform pg_temp.timed('list ' || v.notes || ' notes x ' || v.cited, c_list);
    if v.cited = 64 then perform pg_temp.timed('names ' || v.notes || ' notes x ' || v.cited, c_names); end if;
  end loop;
end;
$$;

-- What one list costs without the policy, as the table owner: the check is what is left.
do $$
declare
  v_start timestamptz; v_n bigint;
begin
  perform pg_temp.fill(600, 64);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  v_start := clock_timestamp();
  select count(*) into v_n from public.knowledge_submissions s where public.cited_sources_are_readable(s.cited_source_version_ids);
  raise warning 'BENCH check alone, 600 x 64 | rows % | ms %', v_n, round(extract(epoch from clock_timestamp() - v_start) * 1000);
  v_start := clock_timestamp();
  with d as materialized (select distinct u.id from public.knowledge_submissions s, unnest(s.cited_source_version_ids) u(id))
  select count(*) into v_n from d where public.source_version_is_readable(d.id);
  raise warning 'BENCH each different source of the whole queue once | sources % | ms %', v_n, round(extract(epoch from clock_timestamp() - v_start) * 1000);
end;
$$;
reset role;

-- 64 approved notes that each cite 64 documents; then 60 open notes that cite those 64 notes.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id)
select ('95340000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111',
       '51000000-0000-4000-8000-000000000001', 'note', 'knowledge_submission/95360000-0000-4000-8000-' || lpad(n::text, 12, '0')
  from generate_series(1, 64) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, published_at, parser_generation, body_text)
select ('95350000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-4111-8111-111111111111', ('95340000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a4', 'public',
       encode(extensions.digest('953n-' || n, 'sha256'), 'hex'), 'knowledge/953n/' || n || '.json',
       'published', now(), 'v1', 'Synthetic 953 approved note.'
  from generate_series(1, 64) as n;
insert into public.knowledge_submissions (id, organisation_id, collection_id, author_user_id, reviewer_user_id, reviewed_at, kind,
                                          proposed_text, data_class, cited_source_version_ids, state, source_id, source_version_id)
select ('95360000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111',
       '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', '00000000-0000-4000-8000-0000000000a1', now(),
       'note', 'Synthetic 953 approved note.', 'public',
       array(select ('95310000-0000-4000-8000-' || lpad((1 + (n * 7 + k) % 2000)::text, 12, '0'))::uuid from generate_series(1, 64) as k),
       'approved', ('95340000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('95350000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
  from generate_series(1, 64) n;
do $$
begin
  perform pg_temp.fill(60, 64);
  update public.knowledge_submissions set cited_source_version_ids =
    array(select ('95350000-0000-4000-8000-' || lpad(k::text, 12, '0'))::uuid from generate_series(1, 64) k)
   where proposed_text = 'Synthetic 953 bench.';
  perform pg_temp.timed('list 60 notes x 64 approved notes, each citing 64 documents',
    $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$);
end;
$$;

-- Prototype A: the same policy, but the list stops at 101 rows because the index gives the order.
do $$
begin
  perform pg_temp.fill(600, 64);
  analyze public.knowledge_submissions;
  perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  perform pg_temp.timed('prototype A, policy unchanged, first 101 in index order, 600 x 64',
    $q$select count(*) from (select id from public.knowledge_submissions where organisation_id = '11111111-1111-4111-8111-111111111111'
        and state = 'submitted' and author_user_id <> auth.uid() order by created_at, id limit 101) x$q$);
end;
$$;

-- The list again with the scans of knowledge_submissions counted, then with ten more readable collections,
-- then prototype C: the planner is told that the check is expensive.
create function pg_temp.scans(p_label text) returns void language plpgsql as $fn$
declare l text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  for l in execute $q$explain (analyze, costs off, timing off, summary off, buffers off) select s.id, extract(epoch from s.created_at) as sort_key
        from public.knowledge_submissions s
        join public.knowledge_collections c on c.id = s.collection_id and c.organisation_id = s.organisation_id
       where s.organisation_id = '11111111-1111-4111-8111-111111111111'
         and public.collection_is_readable(s.collection_id)
         and s.author_user_id <> '00000000-0000-4000-8000-0000000000a1' and s.state = 'submitted'
       order by sort_key, s.id limit 101$q$ loop
    if l like '%knowledge_submissions%(actual%' or l like '%knowledge_collections%(actual%' then raise warning 'BENCH % | %', p_label, btrim(l); end if;
  end loop;
  reset role;
end;
$fn$;
do $$
declare
  c_list constant text := $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$;
begin
  perform pg_temp.scans('scans, seed collections');
  alter function public.cited_sources_are_readable(uuid[]) cost 100000;
  perform pg_temp.scans('scans, prototype C, seed collections');
  perform pg_temp.timed('prototype C, function cost 100000, seed collections', c_list);
  alter function public.cited_sources_are_readable(uuid[]) cost 100;
  insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class)
  select gen_random_uuid(), '11111111-1111-4111-8111-111111111111', 'bench-' || n, 'uav-compliance', null, 'Bench ' || n, 'public'
    from generate_series(1, 10) n;
  analyze public.knowledge_collections;
  perform pg_temp.scans('scans, 10 more collections');
  perform pg_temp.timed('list 600 x 64, 10 more readable collections', c_list);
end;
$$;

-- Prototype B: the policy works out the unreadable cited sources of the open queue once per query.
create function public.bench_unreadable_cited() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  with d as materialized (select distinct u.id from public.knowledge_submissions s, unnest(s.cited_source_version_ids) as u(id)
           where s.organisation_id = public.current_organisation_id() and s.state = 'submitted')
  select coalesce(array_agg(d.id), '{}'::uuid[]) from d
   where not public.source_version_is_readable(d.id)
$$;
grant execute on function public.bench_unreadable_cited() to authenticated;
alter policy knowledge_submissions_reviewer_read on public.knowledge_submissions
  using (organisation_id = public.current_organisation_id() and public.is_active_member(organisation_id)
    and state = 'submitted' and public.collection_is_readable(collection_id)
    and exists (select 1 from public.organisation_memberships m join public.membership_roles mr on mr.membership_id = m.id
        join public.role_permissions rp on rp.role_id = mr.role_id and rp.organisation_id = m.organisation_id
         and ((rp.area = 'knowledge.review' and rp.level in ('write', 'admin')) or (rp.area = 'knowledge.admin' and rp.level = 'admin'))
       where m.organisation_id = knowledge_submissions.organisation_id and m.user_id = auth.uid() and m.status = 'active')
    and not (cited_source_version_ids && (select public.bench_unreadable_cited())));
do $$
begin
  perform pg_temp.timed('prototype B, set-based policy, list, 600 x 64 of 2000 documents',
    $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$);
end;
$$;
reset role;
select ok(true, '1 measured');
select * from finish();
rollback;
