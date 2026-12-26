-- TEMPORARY timing probe for the 142 test 21 timeout. Removed before review.
create extension if not exists pgtap with schema extensions;
select plan(1);
create temporary table fx (name text primary key, submission_id uuid, source_id uuid, version_id uuid, chunk_id uuid,
                                  object_ref text);
grant select on fx to authenticated;

-- What the caller gets of one note or document, by every read path. `all` is every one of them, `-` is none.
create function pg_temp.seen(p_name text) returns text
language plpgsql volatile security invoker as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_fx pg_temp.fx%rowtype;
  v_seen text := '';
begin
  select * into v_fx from pg_temp.fx where name = p_name;
  if exists (select 1 from public.search_corpus_v1(c_org, array['uav-compliance'], null, null, p_name,
                                                   null, null, null, null, 25) r
              where r.o_source_version_id = v_fx.version_id) then
    v_seen := v_seen || ' search';
  end if;
  if exists (select 1 from public.cite_source_object_v1(c_org, v_fx.chunk_id)) then v_seen := v_seen || ' cite'; end if;
  if exists (select 1 from public.knowledge_sources where id = v_fx.source_id) then v_seen := v_seen || ' source'; end if;
  if exists (select 1 from public.source_versions where id = v_fx.version_id) then v_seen := v_seen || ' version'; end if;
  if exists (select 1 from public.knowledge_chunks where id = v_fx.chunk_id) then v_seen := v_seen || ' passage'; end if;
  if public.source_version_is_readable(v_fx.version_id) then v_seen := v_seen || ' predicate'; end if;
  perform public.clear_tenant_scope();
  if public.user_may_read_knowledge_object(v_fx.object_ref) then v_seen := v_seen || ' object'; end if;
  return case v_seen when ' search cite source version passage predicate object' then 'all' when '' then '-'
              else btrim(v_seen) end;
end;
$fn$;
create function pg_temp.seen_by(p_user text, p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  v_out := pg_temp.seen(p_name);
  reset role;
  return v_out;
exception when insufficient_privilege or invalid_authorization_specification then
  return sqlstate;
end;
$fn$;

-- A published document with one passage, in a tenant-wide collection.
create function pg_temp.document(p_name text, p_collection uuid) returns void
language plpgsql as $fn$
declare
  v_source uuid := gen_random_uuid();
  v_version uuid := gen_random_uuid();
  v_chunk uuid := gen_random_uuid();
  v_class text := (select data_class from public.knowledge_collections where id = p_collection);
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
  values (v_source, '11111111-1111-4111-8111-111111111111', p_collection, 'upload');
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                      data_class, content_hash, object_ref, state, published_at, parser_generation,
                                      body_text)
  values (v_version, '11111111-1111-4111-8111-111111111111', v_source, p_collection, 1,
          '00000000-0000-4000-8000-0000000000a1', v_class, encode(extensions.digest(p_name, 'sha256'), 'hex'),
          'knowledge/938/' || v_source || '.pdf', 'published', now(), 'v1', 'Synthetic 938 document.');
  insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  values (v_chunk, '11111111-1111-4111-8111-111111111111', v_version, 0, '{"page": 1}',
          'Synthetic kestrelnine document ' || p_name || '.', v_class);
  insert into fx values (p_name, null, v_source, v_version, v_chunk, 'knowledge/938/' || v_source || '.pdf');
end;
$fn$;

-- A note submitted by a4 and approved by a1 through the RPCs, then indexed and published by the owner.
create function pg_temp.note(p_name text, p_cited text[],
                             p_collection uuid default '51000000-0000-4000-8000-000000000001') returns void
language plpgsql as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_cited uuid[] := (select coalesce(array_agg(f.version_id), '{}') from pg_temp.fx f where f.name = any (p_cited));
  v_submission uuid;
  v_chunk uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  set local role authenticated;
  v_submission := public.submit_employee_knowledge_v1(c_org, p_collection, 'note',
    'Synthetic kestrelnine note ' || p_name || '.', 'public', v_cited, null, null);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform public.review_knowledge_submission_v1(c_org, v_submission, 'approve', null);
  reset role;
  insert into fx select p_name, s.id, s.source_id, s.source_version_id, v_chunk, v.object_ref
    from public.knowledge_submissions s join public.source_versions v on v.id = s.source_version_id where s.id = v_submission;
  insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select v_chunk, c_org, v.id, 0, '{"page": 1}', v.body_text, v.data_class
    from public.source_versions v join fx f on f.version_id = v.id where f.name = p_name;
  update public.source_versions set state = 'published', published_at = now()
   where id = (select version_id from fx where name = p_name);
end;
$fn$;


create function pg_temp.say(p text) returns void language plpgsql as $$ begin raise warning 'PROBE %', p; end $$;
create function pg_temp.stats(p text) returns void language plpgsql as $$ declare r record; begin
  for r in select c.relname, c.relpages, c.reltuples, pg_relation_size(c.oid) / 8192 as pages, s.n_live_tup, s.n_dead_tup, s.n_mod_since_analyze, s.last_autoanalyze, s.last_autovacuum
    from pg_class c join pg_stat_user_tables s on s.relid = c.oid where s.schemaname = 'public' and c.relname in ('knowledge_submissions','source_versions','knowledge_sources','knowledge_chunks','knowledge_collections','source_acl_bindings','organisation_memberships') order by 1 loop
    perform pg_temp.say(p || ' STATS ' || r::text); end loop; end $$;
create function pg_temp.probe(p text, p_n int, p_plan boolean) returns void language plpgsql as $$
declare a timestamptz; v_names text[] := '{kept}'; v_ms numeric[] := '{}'; r record; v_out text; v_src uuid; l text;
begin
  begin perform set_config('pg_stat_statements.track', 'all', true); exception when others then perform pg_temp.say('no track: ' || sqlerrm); end;
  begin create temp table s0 on commit drop as select queryid, userid, toplevel, calls, total_exec_time, jit_functions, jit_generation_time + jit_inlining_time + jit_optimization_time + jit_emission_time as jit_ms from extensions.pg_stat_statements;
  exception when others then perform pg_temp.say('no pgss: ' || sqlerrm); end;
  perform pg_temp.document('kept', '51000000-0000-4000-8000-000000000001');
  for i in 1..p_n loop a := clock_timestamp(); perform pg_temp.note('chain-' || i, v_names);
    v_ms := v_ms || round(extract(epoch from clock_timestamp() - a)::numeric * 1000); v_names := v_names || ('chain-' || i); end loop;
  perform pg_temp.say(p || ' SETUP total ' || (select sum(x) from unnest(v_ms) x) || ' each ' || v_ms::text);
  a := clock_timestamp(); v_out := pg_temp.seen_by('a2', 'chain-' || p_n);
  perform pg_temp.say(p || ' TEST21 ' || v_out || ' ms ' || round(extract(epoch from clock_timestamp() - a)::numeric * 1000));
  begin for r in select left(regexp_replace(s.query, '\s+', ' ', 'g'), 110) q, s.calls - coalesce(o.calls, 0) c, round((s.total_exec_time - coalesce(o.total_exec_time, 0))::numeric) ms,
      s.jit_functions - coalesce(o.jit_functions, 0) jf, round((s.jit_generation_time + s.jit_inlining_time + s.jit_optimization_time + s.jit_emission_time - coalesce(o.jit_ms, 0))::numeric) jms
      from extensions.pg_stat_statements s left join s0 o using (queryid, userid, toplevel) order by 3 desc limit 9 loop
    perform pg_temp.say(p || ' TOP ' || r::text); end loop;
  exception when others then perform pg_temp.say('no pgss2: ' || sqlerrm); end;
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a2', true);
  perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  v_src := (select source_id from pg_temp.fx where name = 'chain-' || p_n);
  execute $q$prepare chk(uuid, uuid) as with recursive note (cited_ids, note_class) as (
      select n.cited_source_version_ids, v.data_class
        from (select * from public.knowledge_submissions where source_id = $2 offset 0) n
       cross join lateral (
         select sv.organisation_id, sv.data_class from public.source_versions sv
          where sv.id = n.source_version_id offset 0
       ) v
       where n.organisation_id = $1
         and v.organisation_id = $1
    ), cited (version_id, note_class) as (
      select c.id, note.note_class
        from note
       cross join lateral unnest(note.cited_ids) as c(id)
      union
      select c.id, v.data_class
        from cited
       cross join lateral (
         select sv.organisation_id, sv.source_id, sv.data_class from public.source_versions sv
          where sv.id = cited.version_id offset 0
       ) v
       cross join lateral (
         select ks.organisation_id, ks.cited_source_version_ids from public.knowledge_submissions ks
          where ks.source_id = v.source_id offset 0
       ) n
       cross join lateral unnest(n.cited_source_version_ids) as c(id)
       where v.organisation_id = $1
         and n.organisation_id = $1
    )
    select exists (select 1 from note)
       and not exists (
             select 1
               from cited
               left join lateral (
                 select sv.organisation_id, sv.source_id, sv.state, sv.data_class
                   from public.source_versions sv where sv.id = cited.version_id offset 0
               ) v on true
               left join lateral (
                 select ks.organisation_id, ks.lifecycle_state,
                        ks.kind = 'note' and coalesce(ks.external_id like 'knowledge\_submission/%', false) as is_note
                   from public.knowledge_sources ks where ks.id = v.source_id offset 0
               ) s on true
              where not coalesce(
                      v.organisation_id = $1
                      and s.organisation_id = $1
                      and v.state not in ('revoked', 'deleting', 'deleted')
                      and s.lifecycle_state = 'active'
                      and public.data_class_rank(v.data_class) <= public.data_class_rank(cited.note_class)
                      and (not s.is_note or exists (
                            select 1 from public.knowledge_submissions n where n.source_id = v.source_id))
                      and public.source_audience_allows($1, v.source_id), false)
           )$q$;
  perform set_config('plan_cache_mode', 'force_generic_plan', true);
  for l in execute format('explain (analyze, timing off, buffers off) execute chk(%L, %L)', '11111111-1111-4111-8111-111111111111', v_src) loop
    if p_plan or l ~ '^Result|JIT|Functions:|Options:|Timing:|Execution' then perform pg_temp.say(p || ' PLAN ' || l); end if; end loop;
  execute 'deallocate chk';
end $$;
select pg_temp.say(version() || ' jit=' || current_setting('jit') || ' above=' || current_setting('jit_above_cost') || ' naptime=' || current_setting('autovacuum_naptime'));
select pg_temp.stats('natural');

discard plans;
begin;
set local jit = on;
select pg_temp.probe('natural jit=on', 16, true);
rollback;

discard plans;
begin;
set local jit = off;
select pg_temp.probe('natural jit=off', 16, false);
rollback;

analyze public.knowledge_submissions, public.source_versions, public.knowledge_sources, public.knowledge_chunks, public.knowledge_collections, public.source_acl_bindings, public.organisation_memberships;
select pg_temp.stats('analyzed');

discard plans;
begin;
set local jit = on;
select pg_temp.probe('analyzed jit=on', 16, true);
rollback;

discard plans;
begin;
set local jit = off;
select pg_temp.probe('analyzed jit=off', 16, false);
rollback;

vacuum analyze public.knowledge_submissions, public.source_versions, public.knowledge_sources, public.knowledge_chunks, public.knowledge_collections, public.source_acl_bindings, public.organisation_memberships;
select pg_temp.stats('vacuumed');

discard plans;
begin;
set local jit = on;
select pg_temp.probe('vacuumed jit=on', 16, true);
rollback;

discard plans;
begin;
set local jit = off;
select pg_temp.probe('vacuumed jit=off', 16, false);
rollback;

select pass('probe');
select * from finish();
