-- T-213 / #536: a class raise beside the workers, in two real sessions. pgTAP slot `137`.
--
-- What one session cannot show (`136` has the rest):
--   * a dispatch and a raise at the same time never leave the next job at the old class, whichever starts
--     first (tests 3 to 6);
--   * the raise locks jobs before versions, as the workers do. In the other order test 7 is a deadlock;
--   * a lease call does not wait for the raise's jobs while it holds jobs of its own (tests 9 and 10);
--   * the raise locks its jobs in id order. In another order test 11 is a deadlock.
--
-- dblink sessions, as 135 uses, acting as the seeded company1 admin (…a1). The links commit five synthetic
-- collections with one document each and one worker credential, and delete them again.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(12);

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
      v_collections uuid[] := array(select ('a5360000-0000-4000-8000-00000000000' || n)::uuid from generate_series(1, 5) n);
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
      delete from job_api.worker_credentials where label = 'syn-t213-job-class-race';
    end
    $d$
  $q$)
$$;

create function pg_temp.raise_sql(p_n integer) returns text
language sql as $$
  select format($q$
    select case when public.review_reclass_v1('11111111-1111-4111-8111-111111111111', %L, 'internal') is not null
                then 'raised' end
  $q$, 'a5360000-0000-4000-8000-00000000000' || p_n)
$$;

create function pg_temp.dispatch_sql() returns text
language sql as $$
  select $q$select o_enqueued::text from job_api.dispatch_outbox_v1(repeat('5360', 16), 100)$q$
$$;

create function pg_temp.lease_sql() returns text
language sql as $$
  select $q$select coalesce(right(o_job_id::text, 1) || ' ' || o_data_class, 'none')
              from job_api.lease_parse_job_v1(repeat('5360', 16), 'extract', 600)$q$
$$;

-- The extract job of document n has finished, and its event waits for a dispatch.
create function pg_temp.extract_done(p_n integer) returns text
language sql as $$
  select pg_temp.link_exec('ctl', format($q$
    insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id) values
      ('11111111-1111-4111-8111-111111111111', 'knowledge.ingestion_job.extract_succeeded', 'ingestion_job',
       'e5360000-0000-4000-8000-00000000000%s')
  $q$, p_n))
$$;

create function pg_temp.job_classes(p_n integer) returns text
language sql as $$
  select string_agg(stage || ':' || status || ':' || data_class, ' ' order by created_at, stage)
    from public.ingestion_jobs
   where source_version_id = ('d5360000-0000-4000-8000-00000000000' || p_n)::uuid
$$;

-- ---------------------------------------------------------------- 1-2 two sessions, five documents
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
-- Documents 1 and 2 have a finished extract job, 3 a leased index job, 4 an extract job whose lease ran out.
-- Document 5 has two open jobs. The one with the higher id is first in every order except id order.
insert into t_obs select 'fixtures', pg_temp.link_exec('ctl', $q$
  do $d$
  begin
    insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
      ('syn-t213-job-class-race', repeat('5360', 16), 'cloud_worker',
       array['11111111-1111-4111-8111-111111111111']::uuid[]);
    insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class)
      select ('a5360000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             'job-class-race-' || n, 'uav-compliance', 'Job class race ' || n || ' (synthetic)', 'public'
        from generate_series(1, 5) n;
    insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
      select ('c5360000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('a5360000-0000-4000-8000-00000000000' || n)::uuid, 'upload', 'job-class-race-' || n,
             '00000000-0000-4000-8000-0000000000a1'
        from generate_series(1, 5) n;
    insert into public.source_versions (
      id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
      content_hash, object_ref, state, parser_generation)
      select ('d5360000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('c5360000-0000-4000-8000-00000000000' || n)::uuid,
             ('a5360000-0000-4000-8000-00000000000' || n)::uuid, 1, '00000000-0000-4000-8000-0000000000a1',
             'public', repeat('536' || n, 16), 'knowledge/job-class-race/' || n || '.pdf', 'extracting', 'v1'
        from generate_series(1, 5) n;
    insert into public.ingestion_jobs (
      id, organisation_id, source_version_id, stage, executor, status, data_class,
      parser_generation, index_generation, lease_token, lease_expires_at, lease_fence)
      select ('e5360000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('d5360000-0000-4000-8000-00000000000' || n)::uuid, s.stage, 'cloud_worker', s.status, 'public',
             'v1', 1, s.token, s.expires_at, 1
        from (values (1, 'extract', 'succeeded', null, null),
                     (2, 'extract', 'succeeded', null, null),
                     (3, 'index', 'leased', 'synthetic-lease', now() + interval '1 hour'),
                     (4, 'extract', 'leased', 'synthetic-lease', now() - interval '1 minute')
             ) as s(n, stage, status, token, expires_at);
    insert into public.ingestion_jobs (
      id, organisation_id, source_version_id, stage, executor, status, data_class,
      parser_generation, index_generation)
      select ('e5360000-0000-4000-8000-00000000000' || s.n)::uuid, '11111111-1111-4111-8111-111111111111',
             'd5360000-0000-4000-8000-000000000005', s.stage, 'cloud_worker', 'queued', 'public', 'v1', 1
        from (values (6, 'index'), (5, 'publish')) as s(n, stage);
  end
  $d$
$q$);
select is(pg_temp.obs('fixtures'), 'DO', '2 five documents stand ready, each in its own public collection');

-- ---------------------------------------------------------------- 3-4 a dispatch during a raise
insert into t_obs select 'd-event', pg_temp.extract_done(1);
insert into t_obs select 'd-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'd-raise', pg_temp.link_text('ctl', pg_temp.raise_sql(1));
insert into t_obs select 'd-send', pg_temp.link_send('w1', pg_temp.dispatch_sql());
insert into t_obs select 'd-wait', pg_temp.wait_blocked();
insert into t_obs select 'd-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'd-result', pg_temp.link_result('w1');

select is(pg_temp.obs('d-raise') || ' ' || pg_temp.obs('d-send') || ' ' || pg_temp.obs('d-wait'),
  'raised sent waiting', '3 a dispatch that meets a raise waits for it');
select is(pg_temp.obs('d-commit') || ' ' || pg_temp.obs('d-result') || ' ' || pg_temp.job_classes(1),
  'COMMIT 1 extract:succeeded:public index:queued:internal',
  '4 and then queues the next job with the raised class');

-- ---------------------------------------------------------------- 5-6 a raise during a dispatch
insert into t_obs select 'r-event', pg_temp.extract_done(2);
insert into t_obs select 'r-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'r-dispatch', pg_temp.link_text('ctl', pg_temp.dispatch_sql());
insert into t_obs select 'r-send', pg_temp.link_send('w1', pg_temp.raise_sql(2));
insert into t_obs select 'r-wait', pg_temp.wait_blocked();
insert into t_obs select 'r-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'r-result', pg_temp.link_result('w1');

select is(pg_temp.obs('r-dispatch') || ' ' || pg_temp.obs('r-send') || ' ' || pg_temp.obs('r-wait'),
  '1 sent waiting', '5 a raise that meets a dispatch waits for the job it is adding');
select is(pg_temp.obs('r-commit') || ' ' || pg_temp.obs('r-result') || ' ' || pg_temp.job_classes(2),
  'COMMIT raised extract:succeeded:public index:queued:internal',
  '6 and then raises that job too');

-- ---------------------------------------------------------------- 7-8 a raise during a chunk write
-- The write holds its job, which is its first lock, and has not reached its version yet.
insert into t_obs select 'w-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'w-lock', pg_temp.link_text('ctl', $q$
  select 'locked' from public.ingestion_jobs where id = 'e5360000-0000-4000-8000-000000000003' for update
$q$);
insert into t_obs select 'w-send', pg_temp.link_send('w1', pg_temp.raise_sql(3));
insert into t_obs select 'w-wait', pg_temp.wait_blocked();
insert into t_obs select 'w-write', pg_temp.link_text('ctl', $q$
  select o_outcome from job_api.write_chunks_v1(
    repeat('5360', 16), 'e5360000-0000-4000-8000-000000000003', 'synthetic-lease', 1,
    'd5360000-0000-4000-8000-000000000003', 1, null, '[{"chunk_index": 0, "body_text": "Synthetic chunk."}]')
$q$);
insert into t_obs select 'w-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'w-result', pg_temp.link_result('w1');

select is(pg_temp.obs('w-lock') || ' ' || pg_temp.obs('w-send') || ' ' || pg_temp.obs('w-wait') || ' '
          || pg_temp.obs('w-write') || ' ' || pg_temp.obs('w-commit') || ' ' || pg_temp.obs('w-result'),
  'locked sent waiting completed COMMIT raised',
  '7 a raise waits for the job of a chunk write before it locks any version, so neither ends in a deadlock');
select is((select string_agg(data_class, ',') from public.knowledge_chunks
            where source_version_id = 'd5360000-0000-4000-8000-000000000003'),
  'internal', '8 the chunk written meanwhile carries the raised class');

-- ---------------------------------------------------------------- 9-10 a lease call during a raise
insert into t_obs select 'l-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'l-raise', pg_temp.link_text('ctl', pg_temp.raise_sql(4));
insert into t_obs select 'l-timeout', pg_temp.link_exec('w1', 'set lock_timeout = ''5s''');
insert into t_obs select 'l-during', pg_temp.link_text('w1', pg_temp.lease_sql());
insert into t_obs select 'l-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'l-after', pg_temp.link_text('w1', pg_temp.lease_sql());

select is(pg_temp.obs('l-raise') || ' ' || pg_temp.obs('l-during'), 'raised none',
  '9 a lease call passes over an expired lease that a raise holds, and does not wait for it');
select is(pg_temp.obs('l-commit') || ' ' || pg_temp.obs('l-after'), 'COMMIT 4 internal',
  '10 the next call reclaims that job and leases it with the raised class');

-- ---------------------------------------------------------------- 11 a raise beside another lock on two of its jobs
-- ctl locks both jobs in id order. Two sessions that lock the same jobs must agree on the order.
insert into t_obs select 'i-reset', pg_temp.link_exec('w1', 'reset lock_timeout');
insert into t_obs select 'i-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'i-first', pg_temp.link_text('ctl', $q$
  select 'locked' from public.ingestion_jobs where id = 'e5360000-0000-4000-8000-000000000005' for update
$q$);
insert into t_obs select 'i-send', pg_temp.link_send('w1', pg_temp.raise_sql(5));
insert into t_obs select 'i-wait', pg_temp.wait_blocked();
insert into t_obs select 'i-second', pg_temp.link_text('ctl', $q$
  select 'locked' from public.ingestion_jobs where id = 'e5360000-0000-4000-8000-000000000006' for update
$q$);
insert into t_obs select 'i-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'i-result', pg_temp.link_result('w1');

select is(pg_temp.obs('i-first') || ' ' || pg_temp.obs('i-send') || ' ' || pg_temp.obs('i-wait') || ' '
          || pg_temp.obs('i-second') || ' ' || pg_temp.obs('i-commit') || ' ' || pg_temp.obs('i-result') || ' '
          || pg_temp.job_classes(5),
  'locked sent waiting locked COMMIT raised index:queued:internal publish:queued:internal',
  '11 a raise locks its jobs in id order, so another session that does the same causes no deadlock');

-- ---------------------------------------------------------------- 12 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.knowledge_collections
                                           where key like 'job-class-race-%'),
  'DO 0', '12 the synthetic collections, their jobs and the worker credential are deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select * from finish();
rollback;
