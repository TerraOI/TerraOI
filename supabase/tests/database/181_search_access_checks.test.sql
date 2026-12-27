-- T-114 with T-302: a search asks once per document whether the caller may read it, whatever join order Postgres
-- picks. Slot 181 (COORDINATION.md §6b). Counts calls of the access rules, not time. Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(8);

-- 12 documents of 3 passages each in the tenant-wide collection. a2 can read them all.
create temporary table doc on commit drop as
  select n, gen_random_uuid() as source_id, gen_random_uuid() as version_id from generate_series(1, 12) as n;
insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
select source_id, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload' from doc;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, published_at, parser_generation, body_text)
select version_id, '11111111-1111-4111-8111-111111111111', source_id, '51000000-0000-4000-8000-000000000001', 1,
       '00000000-0000-4000-8000-0000000000a1', 'public', encode(extensions.digest('181-' || n, 'sha256'), 'hex'),
       'knowledge/181/' || source_id || '.pdf', 'published', now(), 'v1', 'Synthetic 181 document.'
  from doc;
insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select '11111111-1111-4111-8111-111111111111', version_id, i, '{"page": 1}', 'Synthetic ospreyline passage ' || n || ' ' || i, 'public'
  from doc, generate_series(0, 2) as i;

-- The policies on source_versions and knowledge_sources call these two by identity, so each keeps its identity and
-- gets a body that counts the call and then asks a copy of the original.
create sequence public.version_checks_181;
create sequence public.source_checks_181;
do $do$
begin
  execute replace(pg_get_functiondef('public.source_version_status_is_readable(uuid)'::regprocedure),
                  'FUNCTION public.source_version_status_is_readable(', 'FUNCTION public.source_version_status_is_readable_181(');
  execute replace(pg_get_functiondef('public.source_is_readable(uuid)'::regprocedure),
                  'FUNCTION public.source_is_readable(', 'FUNCTION public.source_is_readable_181(');
end;
$do$;
create or replace function public.source_version_status_is_readable(p_source_version_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select nextval('public.version_checks_181') > 0 and public.source_version_status_is_readable_181(p_source_version_id);
$$;
create or replace function public.source_is_readable(p_source_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select nextval('public.source_checks_181') > 0 and public.source_is_readable_181(p_source_id);
$$;

create temporary table got (plans text primary key, found integer, version_checks bigint, source_checks bigint) on commit drop;
create function pg_temp.search(p_plans text) returns void
language plpgsql as $fn$
declare
  v_versions bigint := nextval('public.version_checks_181');
  v_sources bigint := nextval('public.source_checks_181');
  v_found integer;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a2', true);
  set local role authenticated;
  select count(*) into v_found
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance'], null, null, 'ospreyline',
                                 null, null, null, null, 25);
  reset role;
  insert into got values (p_plans, v_found, nextval('public.version_checks_181') - v_versions - 1,
                          nextval('public.source_checks_181') - v_sources - 1);
end;
$fn$;

select pg_temp.search('default');
-- What Postgres picks when it expects one row from each table: new tables, or statistics older than the rows.
set local enable_hashjoin = off;
set local enable_mergejoin = off;
set local enable_memoize = off;
set local enable_material = off;
set local enable_indexscan = off;
set local enable_bitmapscan = off;
discard plans;
select pg_temp.search('nested loops');
set local enable_hashjoin = on;
set local enable_mergejoin = on;
set local enable_memoize = on;
set local enable_material = on;
set local enable_indexscan = on;
set local enable_bitmapscan = on;
analyze public.knowledge_sources, public.source_versions, public.knowledge_chunks, public.knowledge_collections;
discard plans;
select pg_temp.search('analyzed');

create temporary table tenant on commit drop as
  select (select count(*) from public.source_versions where organisation_id = '11111111-1111-4111-8111-111111111111'
             and state = 'published') as versions,
         (select count(*) from public.knowledge_sources where organisation_id = '11111111-1111-4111-8111-111111111111') as sources;

select is((select min(found) || ' ' || max(found) from got), '25 25', '1 the search finds its limit of 25 passages with each plan');
select cmp_ok((select versions from tenant), '>=', 12::bigint, '2 the tenant has at least the 12 published versions made here');
select is((select version_checks from got where plans = 'default'), (select versions from tenant),
  '3 the search checks each published version of the tenant once');
select is((select version_checks from got where plans = 'nested loops'), (select versions from tenant),
  '4 and once with nested loops, however many passages and sources it joins');
select is((select version_checks from got where plans = 'analyzed'), (select versions from tenant), '5 and once with fresh statistics');
-- A source is asked for by its own policy, and through its version by the policies on versions and passages.
select cmp_ok((select source_checks from got where plans = 'default'), '<=', (select 5 * sources from tenant),
  '6 the checks of a source are a fixed number per source');
select cmp_ok((select source_checks from got where plans = 'nested loops'), '<=', (select 5 * sources from tenant), '7 also with nested loops');
select cmp_ok((select source_checks from got where plans = 'analyzed'), '<=', (select 5 * sources from tenant), '8 and with fresh statistics');

select * from finish();
rollback;
