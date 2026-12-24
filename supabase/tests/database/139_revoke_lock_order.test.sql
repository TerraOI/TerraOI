-- T-213 / #688: revoking a source beside the workers and a class raise, in two real sessions. pgTAP slot `139`.
--
-- What one session cannot show (`050` has the rest):
--   * revoke locks the open jobs, then the source, then the versions, which is the workers' order. In the old
--     order (source, versions, jobs) tests 3, 5 and 7 are deadlocks;
--   * a job that a dispatch is adding at that moment is failed too (tests 9 and 10);
--   * a reviewer outside the project is refused without waiting for a lock, so they never hold one (test 11);
--   * the audience is checked again once the source is locked (tests 12 and 13).
--
-- dblink sessions, as 137 uses, acting as the seeded company1 admin (…a1). The links commit one synthetic
-- project, five collections with one document each and one worker credential, and delete them again.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(14);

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
      v_collections uuid[] := array(select ('a6880000-0000-4000-8000-00000000000' || n)::uuid from generate_series(1, 5) n);
      v_versions uuid[] := array(select id from public.source_versions where collection_id = any (v_collections));
      v_jobs uuid[] := array(select id from public.ingestion_jobs where source_version_id = any (v_versions));
    begin
      delete from public.knowledge_reclass_audits where collection_id = any (v_collections);
      delete from public.outbox_events where aggregate_id = any (v_versions || v_jobs);
      delete from public.knowledge_chunks where source_version_id = any (v_versions);
      delete from public.ingestion_jobs where id = any (v_jobs);
      update public.knowledge_sources set current_version_id = null where collection_id = any (v_collections);
      delete from public.source_versions where id = any (v_versions);
      delete from public.knowledge_sources where collection_id = any (v_collections);
      delete from public.knowledge_collections where id = any (v_collections);
      delete from public.project_memberships where project_id = 'b6880000-0000-4000-8000-000000000001';
      delete from public.projects where id = 'b6880000-0000-4000-8000-000000000001';
      delete from job_api.worker_credentials where label = 'syn-t213-revoke-race';
    end
    $d$
  $q$)
$$;

create function pg_temp.revoke_sql(p_n integer) returns text
language sql as $$
  select format($q$
    select 'revoked' || public.revoke_source_v1('11111111-1111-4111-8111-111111111111', %L, 'synthetic revoke')::text
  $q$, 'c6880000-0000-4000-8000-00000000000' || p_n)
$$;

-- The first lock that a worker takes.
create function pg_temp.lock_job(p_n integer) returns text
language sql as $$
  select pg_temp.link_text('ctl', format($q$
    select 'locked' from public.ingestion_jobs where id = %L for update
  $q$, 'e6880000-0000-4000-8000-00000000000' || p_n))
$$;

-- What is committed for document n: the source, its version, and its jobs.
create function pg_temp.state(p_n integer) returns text
language sql as $$
  select s.lifecycle_state || ' ' || v.state || ' '
         || (select string_agg(j.stage || ':' || j.status || coalesce(':' || j.last_error, ''), ' ' order by j.created_at, j.stage)
               from public.ingestion_jobs j where j.source_version_id = v.id)
    from public.knowledge_sources s
    join public.source_versions v on v.source_id = s.id
   where s.id = ('c6880000-0000-4000-8000-00000000000' || p_n)::uuid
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
-- Document 1 has a leased index job, 2 a leased publish job, 3 a finished extract job, 4 and 5 a queued index
-- job. Document 5 belongs to a project that …a1 is not a member of yet.
insert into t_obs select 'fixtures', pg_temp.link_exec('ctl', $q$
  do $d$
  begin
    insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
      ('syn-t213-revoke-race', repeat('6880', 16), 'cloud_worker',
       array['11111111-1111-4111-8111-111111111111']::uuid[]);
    insert into public.projects (id, organisation_id, key, name, visibility) values
      ('b6880000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'revoke-race',
       'Revoke race (synthetic)', 'project');
    insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class, auto_publish)
      select ('a6880000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             'revoke-race-' || n, 'uav-compliance',
             case when n = 5 then 'b6880000-0000-4000-8000-000000000001'::uuid end,
             'Revoke race ' || n || ' (synthetic)', 'public', true
        from generate_series(1, 5) n;
    insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id)
      select ('c6880000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('a6880000-0000-4000-8000-00000000000' || n)::uuid, 'note', '00000000-0000-4000-8000-0000000000a1'
        from generate_series(1, 5) n;
    insert into public.source_versions (
      id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
      content_hash, object_ref, state, parser_generation)
      select ('d6880000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('c6880000-0000-4000-8000-00000000000' || n)::uuid,
             ('a6880000-0000-4000-8000-00000000000' || n)::uuid, 1, '00000000-0000-4000-8000-0000000000a1',
             'public', repeat('688' || n, 16), 'knowledge/revoke-race/' || n || '.pdf', 'indexing', 'v1'
        from generate_series(1, 5) n;
    insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, body_text, data_class) values
      ('11111111-1111-4111-8111-111111111111', 'd6880000-0000-4000-8000-000000000002', 0, 'Synthetic chunk.', 'public');
    insert into public.ingestion_jobs (
      id, organisation_id, source_version_id, stage, executor, status, data_class,
      parser_generation, index_generation, lease_token, lease_expires_at, lease_fence)
      select ('e6880000-0000-4000-8000-00000000000' || s.id)::uuid, '11111111-1111-4111-8111-111111111111',
             ('d6880000-0000-4000-8000-00000000000' || s.n)::uuid, s.stage, 'cloud_worker', s.status, 'public',
             'v1', 1, case when s.status = 'leased' then 'synthetic-lease' end,
             case when s.status = 'leased' then now() + interval '1 hour' end, 1
        from (values (1, 1, 'index', 'leased'),
                     (2, 2, 'publish', 'leased'),
                     (6, 2, 'index', 'succeeded'),
                     (3, 3, 'extract', 'succeeded'),
                     (4, 4, 'index', 'queued'),
                     (5, 5, 'index', 'queued')
             ) as s(id, n, stage, status);
    insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id) values
      ('11111111-1111-4111-8111-111111111111', 'knowledge.ingestion_job.extract_succeeded', 'ingestion_job',
       'e6880000-0000-4000-8000-000000000003');
  end
  $d$
$q$);
select is(pg_temp.obs('fixtures'), 'DO', '2 five documents stand ready, each in its own public collection');

-- ---------------------------------------------------------------- 3-4 a revoke during a chunk write
insert into t_obs select 'w-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'w-lock', pg_temp.lock_job(1);
insert into t_obs select 'w-send', pg_temp.link_send('w1', pg_temp.revoke_sql(1));
insert into t_obs select 'w-wait', pg_temp.wait_blocked();
insert into t_obs select 'w-write', pg_temp.link_text('ctl', $q$
  select o_outcome from job_api.write_chunks_v1(
    repeat('6880', 16), 'e6880000-0000-4000-8000-000000000001', 'synthetic-lease', 1,
    'd6880000-0000-4000-8000-000000000001', 1, null, '[{"chunk_index": 0, "body_text": "Synthetic chunk."}]')
$q$);
insert into t_obs select 'w-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'w-result', pg_temp.link_result('w1');

select is(pg_temp.obs('w-lock') || ' ' || pg_temp.obs('w-send') || ' ' || pg_temp.obs('w-wait') || ' '
          || pg_temp.obs('w-write') || ' ' || pg_temp.obs('w-commit') || ' ' || pg_temp.obs('w-result'),
  'locked sent waiting completed COMMIT revoked',
  '3 a revoke waits for the job of a chunk write before it locks the source, so neither ends in a deadlock');
select is(pg_temp.state(1), 'revoked revoked index:succeeded', '4 and the source ends revoked');

-- ---------------------------------------------------------------- 5-6 a revoke during a publish
insert into t_obs select 'p-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'p-lock', pg_temp.lock_job(2);
insert into t_obs select 'p-send', pg_temp.link_send('w1', pg_temp.revoke_sql(2));
insert into t_obs select 'p-wait', pg_temp.wait_blocked();
insert into t_obs select 'p-publish', pg_temp.link_text('ctl', $q$
  select o_outcome from job_api.publish_version_v1(
    repeat('6880', 16), 'e6880000-0000-4000-8000-000000000002', 'synthetic-lease', 1,
    'd6880000-0000-4000-8000-000000000002', 1)
$q$);
insert into t_obs select 'p-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'p-result', pg_temp.link_result('w1');

select is(pg_temp.obs('p-lock') || ' ' || pg_temp.obs('p-send') || ' ' || pg_temp.obs('p-wait') || ' '
          || pg_temp.obs('p-publish') || ' ' || pg_temp.obs('p-commit') || ' ' || pg_temp.obs('p-result'),
  'locked sent waiting published COMMIT revoked',
  '5 a revoke waits for the job of a publish before it locks the source, so neither ends in a deadlock');
select is(pg_temp.state(2) || ' ' || coalesce((select current_version_id::text from public.knowledge_sources
                                                where id = 'c6880000-0000-4000-8000-000000000002'), 'no current version'),
  'revoked revoked index:succeeded publish:succeeded no current version',
  '6 and the version published meanwhile ends revoked');

-- ---------------------------------------------------------------- 7-8 a revoke during a class raise
-- The raise holds its first locks, the collection and its open jobs, and has not reached the versions yet.
insert into t_obs select 'r-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'r-collection', pg_temp.link_text('ctl', $q$
  select 'locked' from public.knowledge_collections where id = 'a6880000-0000-4000-8000-000000000004' for update
$q$);
insert into t_obs select 'r-lock', pg_temp.lock_job(4);
insert into t_obs select 'r-send', pg_temp.link_send('w1', pg_temp.revoke_sql(4));
insert into t_obs select 'r-wait', pg_temp.wait_blocked();
insert into t_obs select 'r-raise', pg_temp.link_text('ctl', $q$
  select case when public.review_reclass_v1('11111111-1111-4111-8111-111111111111',
                'a6880000-0000-4000-8000-000000000004', 'internal') is not null then 'raised' end
$q$);
insert into t_obs select 'r-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'r-result', pg_temp.link_result('w1');

select is(pg_temp.obs('r-collection') || ' ' || pg_temp.obs('r-lock') || ' ' || pg_temp.obs('r-send') || ' '
          || pg_temp.obs('r-wait') || ' ' || pg_temp.obs('r-raise') || ' ' || pg_temp.obs('r-commit') || ' '
          || pg_temp.obs('r-result'),
  'locked locked sent waiting raised COMMIT revoked',
  '7 a revoke and a raise of the same collection do not end in a deadlock');
select is(pg_temp.state(4) || ' ' || (select data_class from public.source_versions
                                       where id = 'd6880000-0000-4000-8000-000000000004'),
  'revoked revoked index:failed:source_revoked internal', '8 and both take effect');

-- ---------------------------------------------------------------- 9-10 a revoke during a dispatch
insert into t_obs select 'd-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'd-dispatch', pg_temp.link_text('ctl',
  $q$select o_enqueued::text from job_api.dispatch_outbox_v1(repeat('6880', 16), 100)$q$);
insert into t_obs select 'd-send', pg_temp.link_send('w1', pg_temp.revoke_sql(3));
insert into t_obs select 'd-wait', pg_temp.wait_blocked();
insert into t_obs select 'd-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'd-result', pg_temp.link_result('w1');

select is(pg_temp.obs('d-dispatch') || ' ' || pg_temp.obs('d-send') || ' ' || pg_temp.obs('d-wait') || ' '
          || pg_temp.obs('d-commit') || ' ' || pg_temp.obs('d-result'),
  '1 sent waiting COMMIT revoked', '9 a revoke that meets a dispatch waits for the job it is adding');
select is(pg_temp.state(3), 'revoked revoked extract:succeeded index:failed:source_revoked',
  '10 and then fails that job too');

-- ---------------------------------------------------------------- 11 a reviewer outside the project
insert into t_obs select 'o-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'o-job', pg_temp.lock_job(5);
insert into t_obs select 'o-source', pg_temp.link_text('ctl', $q$
  select 'locked' from public.knowledge_sources where id = 'c6880000-0000-4000-8000-000000000005' for update
$q$);
insert into t_obs select 'o-timeout', pg_temp.link_exec('w1', 'set lock_timeout = ''5s''');
insert into t_obs select 'o-revoke', pg_temp.link_text('w1', pg_temp.revoke_sql(5));
insert into t_obs select 'o-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'o-reset', pg_temp.link_exec('w1', 'reset lock_timeout');

select is(pg_temp.obs('o-job') || ' ' || pg_temp.obs('o-source') || ' ' || pg_temp.obs('o-revoke') || ' '
          || pg_temp.obs('o-commit'),
  'locked locked error 42501 not permitted to revoke knowledge COMMIT',
  '11 a reviewer outside the project is refused at once, without waiting for the job or the source');

-- ---------------------------------------------------------------- 12-13 the audience, checked again
-- …a1 joins the project and starts the revoke. The membership ends while the revoke waits for the source.
insert into t_obs select 'a-join', pg_temp.link_exec('ctl', $q$
  insert into public.project_memberships (organisation_id, project_id, user_id) values
    ('11111111-1111-4111-8111-111111111111', 'b6880000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1')
$q$);
insert into t_obs select 'a-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'a-source', pg_temp.link_text('ctl', $q$
  select 'locked' from public.knowledge_sources where id = 'c6880000-0000-4000-8000-000000000005' for update
$q$);
insert into t_obs select 'a-send', pg_temp.link_send('w1', pg_temp.revoke_sql(5));
insert into t_obs select 'a-wait', pg_temp.wait_blocked();
insert into t_obs select 'a-leave', pg_temp.link_exec('ctl', $q$
  delete from public.project_memberships where project_id = 'b6880000-0000-4000-8000-000000000001'
$q$);
insert into t_obs select 'a-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'a-result', pg_temp.link_result('w1');

select is(pg_temp.obs('a-join') || ' ' || pg_temp.obs('a-source') || ' ' || pg_temp.obs('a-send') || ' '
          || pg_temp.obs('a-wait') || ' ' || pg_temp.obs('a-leave') || ' ' || pg_temp.obs('a-commit') || ' '
          || pg_temp.obs('a-result'),
  'INSERT 0 1 locked sent waiting DELETE 1 COMMIT error 42501 not permitted to revoke knowledge',
  '12 a reviewer who leaves the project while the revoke waits is refused');
select is(pg_temp.state(5), 'active indexing index:queued', '13 and nothing is revoked');

-- ---------------------------------------------------------------- 14 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.knowledge_collections
                                           where key like 'revoke-race-%'),
  'DO 0', '14 the synthetic project, its collections, their jobs and the worker credential are deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select * from finish();
rollback;
