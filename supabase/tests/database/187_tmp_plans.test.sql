-- TEMPORARY: plans of readable_content_version_ids before and after the fix. Removed before review.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
select gen_random_uuid(), c.organisation_id, c.id, 'upload' from public.knowledge_collections c, generate_series(1, 40) where c.project_id is null;
insert into public.source_versions (organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash, object_ref, state, published_at, parser_generation, body_text)
select s.organisation_id, s.id, s.collection_id, 1, (select v.uploaded_by from public.source_versions v where v.organisation_id = s.organisation_id limit 1),
       c.data_class, encode(extensions.digest(s.id::text, 'sha256'), 'hex'), 'knowledge/187/' || s.id || '.pdf', 'published', now(), 'v1', 'Synthetic.'
  from public.knowledge_sources s join public.knowledge_collections c on c.id = s.collection_id
 where not exists (select 1 from public.source_versions v where v.source_id = s.id)
   and exists (select 1 from public.source_versions v where v.organisation_id = s.organisation_id);
create function pg_temp.show(p text) returns void language plpgsql as $fn$
declare l text; b text; q text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a2', true);
  perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  foreach b in array array['public.current_organisation_id()', '(select public.current_organisation_id())'] loop
    q := 'explain (analyze, timing off, buffers off) select v.id from public.source_versions v where v.organisation_id = ' || b || ' and public.source_version_content_is_readable(v.id)';
    for l in execute q loop raise warning 'PROBE % | % | %', p, case when b like '(%' then 'NEW' else 'OLD' end, l; end loop;
  end loop;
end $fn$;
select pg_temp.show('no statistics');
analyze public.source_versions;
select pg_temp.show('after ANALYZE');
do $$ begin raise warning 'PROBE versions per tenant %', (select string_agg(n::text, ' ') from (select count(*) n from public.source_versions group by organisation_id) x); end $$;
select pass('plans');
select * from finish();
rollback;
