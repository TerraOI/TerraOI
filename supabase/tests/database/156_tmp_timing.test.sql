-- TEMPORARY (#918): timings on CI's real Postgres. Removed before this PR is ready for review.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
create temp table docs as select n, gen_random_uuid() s, gen_random_uuid() v from generate_series(1,250) n;
insert into public.knowledge_sources(id,organisation_id,collection_id,kind) select s,'11111111-1111-4111-8111-111111111111','51000000-0000-4000-8000-000000000001','upload' from docs;
insert into public.source_versions(id,organisation_id,source_id,collection_id,version_number,uploaded_by,data_class,content_hash,object_ref,state,published_at,parser_generation)
 select v,'11111111-1111-4111-8111-111111111111',s,'51000000-0000-4000-8000-000000000001',1,'00000000-0000-4000-8000-0000000000a1','public',encode(extensions.digest(v::text,'sha256'),'hex'),'knowledge/918/'||v||'.pdf','published',now(),'v1' from docs;
insert into public.knowledge_chunks(organisation_id,source_version_id,chunk_index,locator,body_text,data_class)
 select '11111111-1111-4111-8111-111111111111',v,i,'{"page":1}','The survey aircraft altitude rule. '||(select string_agg(substr(md5(n||'-'||i||'-'||w),1,7),' ') from generate_series(1,183) w),'public' from docs, generate_series(0,39) i;
insert into public.chunk_embeddings(organisation_id,chunk_id,index_id,index_generation,embedding)
 select c.organisation_id,c.id,'91000000-0000-4000-8000-000000000001',1,(select ('['||string_agg((((hashtext(c.id::text)::bigint+w*7919)%1000)/1000.0)::numeric(6,3)::text,',')||']') from generate_series(1,1024) w)::extensions.vector
   from public.knowledge_chunks c join docs d on d.v=c.source_version_id;
create function pg_temp.t(p text, p_vec boolean) returns void language plpgsql as $$ declare a timestamptz; ms numeric[]:='{}'; h text; n int; q extensions.vector; begin
 if p_vec then select ('['||string_agg('0.5',',')||']')::extensions.vector into q from generate_series(1,1024); end if;
 perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-0000000000a2',true); set local role authenticated;
 for i in 1..5 loop a:=clock_timestamp();
  select md5(string_agg(r::text,'|' order by r.o_rank)), max((r.o_diagnostics->'coverage'->>'chunks_visible')::int) into h,n
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111','{}',null,null,'What altitude applies to the survey aircraft?',q,case when p_vec then '91000000-0000-4000-8000-000000000001'::uuid end,null,null,12) r;
  ms:=ms||round(extract(epoch from clock_timestamp()-a)::numeric*1000); end loop;
 reset role; raise warning 'TIMING % % passages=% median=% ms=% result=%', p, case when p_vec then 'text+vector' else 'text' end, n, (select percentile_disc(0.5) within group (order by x) from unnest(ms) x), ms, h;
 exception when query_canceled then raise warning 'TIMING % vector=% CANCELLED', p, p_vec; end $$;
create function pg_temp.both(p text) returns void language plpgsql as $$ begin perform pg_temp.t(p,false); perform pg_temp.t(p,true); end $$;
set local statement_timeout='90s';
do $$ begin perform pg_temp.both('NEW, no statistics'); end $$;
savepoint p0;
drop policy knowledge_chunks_scoped_read on public.knowledge_chunks;
create policy knowledge_chunks_scoped_read on public.knowledge_chunks for select to authenticated
  using (public.is_active_member(organisation_id) and public.chunk_content_is_readable(id));
drop policy chunk_embeddings_scoped_read on public.chunk_embeddings;
create policy chunk_embeddings_scoped_read on public.chunk_embeddings for select to authenticated
  using (public.is_active_member(organisation_id) and organisation_id = public.current_organisation_id() and public.chunk_content_is_readable(chunk_id));
do $$ begin perform pg_temp.both('OLD, no statistics'); end $$;
rollback to p0;
analyze public.source_versions; analyze public.knowledge_sources; analyze public.knowledge_chunks; analyze public.chunk_embeddings;
do $$ begin perform pg_temp.both('NEW'); end $$;
create function pg_temp.ex() returns void language plpgsql as $f$ declare r text; begin perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-0000000000a2',true); perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111'); set local role authenticated; for r in execute 'explain analyze select count(*) from public.knowledge_chunks c join public.source_versions v on v.id=c.source_version_id' loop raise warning 'TIMING PLAN %', left(r,220); end loop; reset role; end $f$;
do $ begin perform pg_temp.ex(); end $;
savepoint new_policies;
drop policy knowledge_chunks_scoped_read on public.knowledge_chunks;
create policy knowledge_chunks_scoped_read on public.knowledge_chunks for select to authenticated
  using (public.is_active_member(organisation_id) and public.chunk_content_is_readable(id));
drop policy chunk_embeddings_scoped_read on public.chunk_embeddings;
create policy chunk_embeddings_scoped_read on public.chunk_embeddings for select to authenticated
  using (public.is_active_member(organisation_id) and organisation_id = public.current_organisation_id() and public.chunk_content_is_readable(chunk_id));
do $$ begin perform pg_temp.both('OLD'); end $$;
rollback to new_policies;
do $$ begin perform pg_temp.both('NEW again'); raise warning 'TIMING %', version(); end $$;
select pass('timing');
select * from finish();
rollback;
