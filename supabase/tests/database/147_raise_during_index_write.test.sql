-- T-213 / #941: a chunk write that waits for a class raise, in two real sessions. pgTAP slot `147`.
--
-- What one session cannot show (`146` has the rest): the raise is still open when the write starts. The write
-- waits for its job, then sees the raise that has just committed, and refuses with TR001, not 23514.
--
-- dblink sessions, as 140 uses, acting as the seeded company1 admin (…a1). The links commit one synthetic
-- collection with one document, one leased index job and one worker credential, and delete them again.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(5);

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
    begin
      delete from public.knowledge_reclass_audits where collection_id = 'a9410000-0000-4000-8000-000000000001';
      delete from public.outbox_events where aggregate_id in ('d9410000-0000-4000-8000-000000000001', 'e9410000-0000-4000-8000-000000000001');
      delete from public.knowledge_chunks where source_version_id = 'd9410000-0000-4000-8000-000000000001';
      delete from public.ingestion_jobs where source_version_id = 'd9410000-0000-4000-8000-000000000001';
      delete from public.source_versions where id = 'd9410000-0000-4000-8000-000000000001';
      delete from public.knowledge_sources where id = 'c9410000-0000-4000-8000-000000000001';
      delete from public.knowledge_collections where id = 'a9410000-0000-4000-8000-000000000001';
      delete from job_api.worker_credentials where label = 'syn-t213-raise-index-write';
    end
    $d$
  $q$)
$$;

-- ---------------------------------------------------------------- 1-2 two sessions, one leased index job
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
insert into t_obs select 'fixtures', pg_temp.link_exec('ctl', $q$
  do $d$
  begin
    insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
      ('syn-t213-raise-index-write', repeat('0941', 16), 'cloud_worker',
       array['11111111-1111-4111-8111-111111111111']::uuid[]);
    insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class) values
      ('a9410000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'raise-index-write',
       'uav-compliance', 'Raise during index write (synthetic)', 'public');
    insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id) values
      ('c9410000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
       'a9410000-0000-4000-8000-000000000001', 'note', '00000000-0000-4000-8000-0000000000a1');
    insert into public.source_versions (
      id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
      content_hash, object_ref, state, parser_generation) values
      ('d9410000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
       'c9410000-0000-4000-8000-000000000001', 'a9410000-0000-4000-8000-000000000001', 1,
       '00000000-0000-4000-8000-0000000000a1', 'public', repeat('9410', 16),
       'knowledge/raise-index-write/1.pdf', 'received', 'v1');
    insert into public.ingestion_jobs (
      id, organisation_id, source_version_id, stage, executor, status, data_class,
      parser_generation, index_generation, attempt, lease_token, lease_expires_at, lease_fence) values
      ('e9410000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
       'd9410000-0000-4000-8000-000000000001', 'index', 'cloud_worker', 'leased', 'public', 'v1', 1, 2,
       'synthetic-lease', now() + interval '1 hour', 1);
  end
  $d$
$q$);
select is(pg_temp.obs('fixtures'), 'DO', '2 one document stands ready, with its index job leased');

-- ---------------------------------------------------------------- 3-5 the write meets an open raise
insert into t_obs select 'begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'raise', pg_temp.link_text('ctl', $q$
  select case when public.review_reclass_v1('11111111-1111-4111-8111-111111111111',
                'a9410000-0000-4000-8000-000000000001', 'internal') is not null then 'raised' end
$q$);
insert into t_obs select 'send', pg_temp.link_send('w1', $q$
  select o_outcome from job_api.write_chunks_v1(
    repeat('0941', 16), 'e9410000-0000-4000-8000-000000000001', 'synthetic-lease', 1,
    'd9410000-0000-4000-8000-000000000001', 1, null,
    '[{"chunk_index": 0, "body_text": "Synthetic chunk.", "data_class": "public"}]')
$q$);
insert into t_obs select 'wait', pg_temp.wait_blocked();
insert into t_obs select 'commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'result', pg_temp.link_result('w1');

select is(pg_temp.obs('raise') || ' ' || pg_temp.obs('send') || ' ' || pg_temp.obs('wait') || ' '
          || pg_temp.obs('commit') || ' ' || left(pg_temp.obs('result'), 11),
  'raised sent waiting COMMIT error TR001',
  '3 a write that waited for the raise is refused as raised, not as a fault of its content');
select is((select j.status || ' ' || j.data_class || ' ' || v.data_class || ' '
                  || (select count(*) from public.knowledge_chunks c where c.source_version_id = v.id)
             from public.ingestion_jobs j join public.source_versions v on v.id = j.source_version_id
            where j.id = 'e9410000-0000-4000-8000-000000000001'),
  'leased internal internal 0', '4 nothing is stored and the lease still holds');

-- ---------------------------------------------------------------- the end
insert into t_obs select 'clean', pg_temp.clean();
insert into t_obs
  select 'close-' || c, extensions.dblink_disconnect(c) from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('clean') || ' ' || (select count(*) from public.knowledge_collections
                                           where id = 'a9410000-0000-4000-8000-000000000001'),
  'DO 0', '5 the synthetic rows are removed again');

select * from finish();
rollback;
