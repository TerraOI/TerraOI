-- Temporary timing probe for #938. Removed before review.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
create temp table src as select n, gen_random_uuid() s, gen_random_uuid() v from generate_series(1,100) n;
insert into public.knowledge_sources(id,organisation_id,collection_id,kind) select s,'11111111-1111-4111-8111-111111111111','51000000-0000-4000-8000-000000000001','upload' from src;
insert into public.source_versions(id,organisation_id,source_id,collection_id,version_number,uploaded_by,data_class,content_hash,object_ref,state,published_at,parser_generation)
 select v,'11111111-1111-4111-8111-111111111111',s,'51000000-0000-4000-8000-000000000001',1,'00000000-0000-4000-8000-0000000000a1','public',encode(extensions.digest(v::text,'sha256'),'hex'),'knowledge/938/'||v||'.pdf','published',now(),'v1' from src;
insert into public.knowledge_chunks(organisation_id,source_version_id,chunk_index,locator,body_text,data_class)
 select '11111111-1111-4111-8111-111111111111',v,i,'{"page":1}','kestrelnine passage '||n||' '||i,'public' from src, generate_series(0,2) i;
create temp table notes as select n, gen_random_uuid() s, gen_random_uuid() v, gen_random_uuid() sub from generate_series(1,300) n;
create function pg_temp.t(p text) returns text language plpgsql as $$ declare a timestamptz; ms numeric[]:='{}'; c int; begin
 perform set_config('request.jwt.claim.sub','00000000-0000-4000-8000-0000000000a2',true); set local role authenticated;
 for i in 1..3 loop a:=clock_timestamp(); select count(*) into c from public.search_corpus_v1('11111111-1111-4111-8111-111111111111',array['uav-compliance'],null,null,'kestrelnine',null,null,null,null,25); ms:=ms||extract(epoch from clock_timestamp()-a)*1000; end loop;
 reset role; raise warning 'TIMING % rows=% ms=%', p, c, ms; return p; end $$;
select pg_temp.t('300 upload passages');
insert into public.knowledge_sources(id,organisation_id,collection_id,kind,external_id) select s,'11111111-1111-4111-8111-111111111111','51000000-0000-4000-8000-000000000001','note','knowledge_submission/'||sub from notes;
insert into public.source_versions(id,organisation_id,source_id,collection_id,version_number,uploaded_by,data_class,content_hash,object_ref,state,published_at,parser_generation)
 select v,'11111111-1111-4111-8111-111111111111',s,'51000000-0000-4000-8000-000000000001',1,'00000000-0000-4000-8000-0000000000a1','public',encode(extensions.digest(v::text,'sha256'),'hex'),'knowledge/938/'||v||'.json','published',now(),'v1' from notes;
insert into public.knowledge_chunks(organisation_id,source_version_id,chunk_index,locator,body_text,data_class)
 select '11111111-1111-4111-8111-111111111111',v,0,'{"page":1}','kestrelnine note '||n,'public' from notes;
insert into public.knowledge_submissions(id,organisation_id,collection_id,author_user_id,reviewer_user_id,kind,proposed_text,data_class,cited_source_version_ids,state,reviewed_at,source_id,source_version_id)
 select sub,'11111111-1111-4111-8111-111111111111','51000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-0000000000a4','00000000-0000-4000-8000-0000000000a1','note','x','public',(select array_agg(v) from src where src.n between notes.n%90+1 and notes.n%90+5),'approved',now(),s,v from notes;
select pg_temp.t('plus 300 notes citing 5');
analyze public.knowledge_submissions; analyze public.source_versions; analyze public.knowledge_sources; analyze public.knowledge_chunks;
select pg_temp.t('same with statistics');
do $$ declare r record; begin for r in select name, setting from pg_settings where name in ('jit','server_version','jit_above_cost') loop raise warning 'TIMING % = %', r.name, r.setting; end loop; end $$;
select pass('timing');
select * from finish();
rollback;
