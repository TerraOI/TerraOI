-- T-213 / #943: a class raise that waits for a revoke, in two real sessions. pgTAP slot `145`.
--
-- What one session cannot show (`144` has the rest). The revoke has not committed when the raise starts, so the
-- raise first sees the version as live. It has to judge the version again after the wait:
--   * a revoke of a document without open jobs: the raise waits for the version (tests 3 and 4);
--   * a revoke of a document with an open job: the raise waits for the job, its earlier lock (tests 5 and 6);
--   * a revoke that rolls back: the document is still live, so it is raised (tests 7 and 8).
--
-- dblink sessions, as 140 uses, acting as the seeded company1 admin (…a1). The links commit three synthetic
-- collections with two documents each, and delete them again.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(9);

create temporary table t_obs (k text primary key, v text) on commit drop;

create function pg_temp.obs(p_key text) returns text
language sql as $$ select v from pg_temp.t_obs where k = p_key $$;

create function pg_temp.link_open(p_conn text) returns text
language plpgsql as $$
declare
  v_tail text := format(' dbname=%s user=%s password=postgres connect_timeout=10', current_database(), current_user);
  v_port text := coalesce(inet_server_port()::text, current_setting('port'));
  v_tries text[] := array[
    case when inet_server_addr() is not null
         then format('host=%s port=%s', host(inet_server_addr()), v_port) || v_tail end,
    format('host=127.0.0.1 port=%s', v_port) || v_tail
  ];
  v_try text;
  v_errors text := '';
begin
  foreach v_try in array v_tries loop
    continue when v_try is null;
    begin
      perform extensions.dblink_connect(p_conn, v_try);
      return 'ok';
    exception when others then
      v_errors := v_errors || ' [' || sqlstate || ' ' || sqlerrm || ']';
    end;
  end loop;
  return 'no link:' || v_errors;
end;
$$;

create function pg_temp.link_exec(p_conn text, p_sql text) returns text
language plpgsql as $$
begin
  return extensions.dblink_exec(p_conn, p_sql, true);
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_text(p_conn text, p_sql text) returns text
language plpgsql as $$
declare
  v text;
begin
  select r into v from extensions.dblink(p_conn, p_sql, true) as t(r text);
  return coalesce(v, 'no row');
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_send(p_conn text, p_sql text) returns text
language plpgsql as $$
begin
  return case extensions.dblink_send_query(p_conn, p_sql) when 1 then 'sent' else 'not sent' end;
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_result(p_conn text) returns text
language plpgsql as $$
declare
  v text;
begin
  select r into v from extensions.dblink_get_result(p_conn, true) as t(r text);
  perform 1 from extensions.dblink_get_result(p_conn, true) as t(r text);
  return coalesce(v, 'no result');
exception when others then
  -- Read to the end of the results, or the session cannot be used again.
  perform 1 from extensions.dblink_get_result(p_conn, false) as t(r text);
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.pid(p_conn text) returns integer
language sql as $$
  select case when v ~ '^[0-9]+$' then v::integer else -1 end from pg_temp.t_obs where k = 'pid-' || p_conn
$$;

-- Waits until w1 is blocked by ctl.
create function pg_temp.wait_blocked() returns text
language plpgsql as $$
declare
  v_deadline timestamptz := clock_timestamp() + interval '20 seconds';
begin
  loop
    if pg_temp.pid('ctl') = any (pg_blocking_pids(pg_temp.pid('w1'))) then
      return 'waiting';
    end if;
    if clock_timestamp() > v_deadline then
      return 'timeout';
    end if;
    perform pg_sleep(0.05);
  end loop;
end;
$$;

create function pg_temp.clean() returns text
language sql as $$
  select pg_temp.link_exec('ctl', $q$
    do $d$
    declare
      v_collections uuid[] := array(select ('a9430000-0000-4000-8000-00000000000' || n)::uuid from generate_series(1, 3) n);
      v_versions uuid[] := array(select id from public.source_versions where collection_id = any (v_collections));
      v_jobs uuid[] := array(select id from public.ingestion_jobs where source_version_id = any (v_versions));
    begin
      delete from public.knowledge_reclass_audits where collection_id = any (v_collections);
      delete from public.outbox_events where aggregate_id = any (v_versions || v_jobs);
      delete from public.knowledge_chunks where source_version_id = any (v_versions);
      delete from public.ingestion_jobs where id = any (v_jobs);
      delete from public.source_versions where id = any (v_versions);
      delete from public.knowledge_sources where collection_id = any (v_collections);
      delete from public.knowledge_collections where id = any (v_collections);
    end
    $d$
  $q$)
$$;

create function pg_temp.revoke_sql(p_n integer) returns text
language sql as $$
  select format($q$
    select 'revoked' || public.revoke_source_v1('11111111-1111-4111-8111-111111111111', %L, 'synthetic revoke')::text
  $q$, 'c9430000-0000-4000-8000-00000000000' || p_n)
$$;

create function pg_temp.raise_sql(p_n integer) returns text
language sql as $$
  select format($q$
    select case when public.review_reclass_v1('11111111-1111-4111-8111-111111111111', %L, 'internal') is not null
                then 'raised' end
  $q$, 'a9430000-0000-4000-8000-00000000000' || p_n)
$$;

-- What is committed for collection n: its class, then each document's version, chunk and job.
create function pg_temp.state(p_n integer) returns text
language sql as $$
  select c.data_class || (
           select string_agg(' / ' || v.state || ':' || v.data_class || ' chunk:' || k.data_class
                             || coalesce(' job:' || j.status || ':' || j.data_class, ''), '' order by v.id)
             from public.source_versions v
             join public.knowledge_chunks k on k.source_version_id = v.id
             left join public.ingestion_jobs j on j.source_version_id = v.id
            where v.collection_id = c.id)
    from public.knowledge_collections c
   where c.id = ('a9430000-0000-4000-8000-00000000000' || p_n)::uuid
$$;

-- ---------------------------------------------------------------- 1-2 two sessions, three collections
insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('open'), 'ok ok', '1 two separate database sessions are open');

insert into t_obs
  select 'setup-' || c,
         pg_temp.link_exec(c, 'set statement_timeout = ''60s''') || '/' ||
         pg_temp.link_text(c, $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', false)$q$)
    from unnest(array['ctl', 'w1']) as c;
insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text')
    from unnest(array['ctl', 'w1']) as c;

insert into t_obs select 'preclean', pg_temp.clean();
-- Collection 1 has documents 1 and 2, collection 2 has 3 and 4, collection 3 has 5 and 6. The first of each pair
-- is the one that is revoked. Documents 3 and 4 have an open index job, the others have no job.
insert into t_obs select 'fixtures', pg_temp.link_exec('ctl', $q$
  do $d$
  begin
    insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class)
      select ('a9430000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             'raise-revoke-race-' || n, 'uav-compliance', 'Raise revoke race ' || n || ' (synthetic)', 'public'
        from generate_series(1, 3) n;
    insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
      select ('c9430000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('a9430000-0000-4000-8000-00000000000' || (n + 1) / 2)::uuid, 'upload', 'raise-revoke-race-' || n,
             '00000000-0000-4000-8000-0000000000a1'
        from generate_series(1, 6) n;
    insert into public.source_versions (
      id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
      content_hash, object_ref, state, parser_generation)
      select ('d9430000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('c9430000-0000-4000-8000-00000000000' || n)::uuid,
             ('a9430000-0000-4000-8000-00000000000' || (n + 1) / 2)::uuid, 1, '00000000-0000-4000-8000-0000000000a1',
             'public', repeat('943' || n, 16), 'knowledge/raise-revoke-race/' || n || '.pdf',
             case when n in (3, 4) then 'indexing' else 'published' end, 'v1'
        from generate_series(1, 6) n;
    insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, body_text, data_class)
      select '11111111-1111-4111-8111-111111111111', ('d9430000-0000-4000-8000-00000000000' || n)::uuid, 0,
             'Synthetic chunk.', 'public'
        from generate_series(1, 6) n;
    insert into public.ingestion_jobs (
      id, organisation_id, source_version_id, stage, executor, status, data_class,
      parser_generation, index_generation)
      select ('e9430000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('d9430000-0000-4000-8000-00000000000' || n)::uuid, 'index', 'cloud_worker', 'queued', 'public', 'v1', 1
        from generate_series(3, 4) n;
  end
  $d$
$q$);
select is(pg_temp.obs('fixtures'), 'DO', '2 three public collections stand ready, each with two documents');

-- ---------------------------------------------------------------- 3-4 the raise waits for the version
insert into t_obs select 'v-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'v-revoke', pg_temp.link_text('ctl', pg_temp.revoke_sql(1));
insert into t_obs select 'v-send', pg_temp.link_send('w1', pg_temp.raise_sql(1));
insert into t_obs select 'v-wait', pg_temp.wait_blocked();
insert into t_obs select 'v-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'v-result', pg_temp.link_result('w1');

select is(pg_temp.obs('v-revoke') || ' ' || pg_temp.obs('v-send') || ' ' || pg_temp.obs('v-wait') || ' '
          || pg_temp.obs('v-commit') || ' ' || pg_temp.obs('v-result'),
  'revoked sent waiting COMMIT raised', '3 a revoke commits while a raise waits for its version, and the raise succeeds');
select is(pg_temp.state(1), 'internal / revoked:public chunk:public / published:internal chunk:internal',
  '4 the revoked document is left as it is, and the other one has the new class');

-- ---------------------------------------------------------------- 5-6 the raise waits for the job
insert into t_obs select 'j-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'j-revoke', pg_temp.link_text('ctl', pg_temp.revoke_sql(3));
insert into t_obs select 'j-send', pg_temp.link_send('w1', pg_temp.raise_sql(2));
insert into t_obs select 'j-wait', pg_temp.wait_blocked();
insert into t_obs select 'j-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'j-result', pg_temp.link_result('w1');

select is(pg_temp.obs('j-revoke') || ' ' || pg_temp.obs('j-send') || ' ' || pg_temp.obs('j-wait') || ' '
          || pg_temp.obs('j-commit') || ' ' || pg_temp.obs('j-result'),
  'revoked sent waiting COMMIT raised', '5 a revoke commits while a raise waits for its open job, and the raise succeeds');
select is(pg_temp.state(2),
  'internal / revoked:public chunk:public job:failed:public / indexing:internal chunk:internal job:queued:internal',
  '6 the revoked document and its job are left as they are, and the other one and its job have the new class');

-- ---------------------------------------------------------------- 7-8 a revoke that rolls back
insert into t_obs select 'b-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'b-revoke', pg_temp.link_text('ctl', pg_temp.revoke_sql(5));
insert into t_obs select 'b-send', pg_temp.link_send('w1', pg_temp.raise_sql(3));
insert into t_obs select 'b-wait', pg_temp.wait_blocked();
insert into t_obs select 'b-rollback', pg_temp.link_exec('ctl', 'rollback');
insert into t_obs select 'b-result', pg_temp.link_result('w1');

select is(pg_temp.obs('b-revoke') || ' ' || pg_temp.obs('b-send') || ' ' || pg_temp.obs('b-wait') || ' '
          || pg_temp.obs('b-rollback') || ' ' || pg_temp.obs('b-result'),
  'revoked sent waiting ROLLBACK raised', '7 a raise also waits for a revoke that then rolls back');
select is(pg_temp.state(3), 'internal / published:internal chunk:internal / published:internal chunk:internal',
  '8 and no live document is left below the class of its collection');

-- ---------------------------------------------------------------- 9 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.knowledge_collections
                                           where key like 'raise-revoke-race-%'),
  'DO 0', '9 the synthetic collections, their documents and their jobs are deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select * from finish();
rollback;
