-- T-213 / #940: two people upload the same file into one collection at the same moment. pgTAP slot `141`.
--
-- One session cannot show this. Neither upload sees the other's version, so both insert it, and the second
-- waits on unique (collection_id, content_hash) until the first commits. It then has to report the first
-- one's version, or refuse when its caller may not read the collection. `040` has the same two answers for a
-- file that was already there.
--
-- dblink sessions, as 097, 128, 134 and 135 use: ctl is the seeded company1 admin (…a1) and uploads first,
-- w1 is the seeded contributor (…a2) and uploads second. The links commit a synthetic project and two
-- collections, and delete them again.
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
  v_error text;
begin
  select r into v from extensions.dblink_get_result(p_conn, true) as t(r text);
  perform 1 from extensions.dblink_get_result(p_conn, true) as t(r text);
  return coalesce(v, 'no result');
exception when others then
  v_error := 'error ' || sqlstate || ' ' || sqlerrm;
  -- Without this the link still counts as busy, and the next send on it fails.
  perform 1 from extensions.dblink_get_result(p_conn, false) as t(r text);
  return v_error;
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
      v_collections uuid[] := array['a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-000000000002'];
      v_versions uuid[] := array(select id from public.source_versions where collection_id = any (v_collections));
    begin
      delete from public.knowledge_upload_sessions where collection_id = any (v_collections);
      delete from public.outbox_events where aggregate_id = any (v_versions);
      delete from public.ingestion_jobs where source_version_id = any (v_versions);
      delete from public.source_versions where id = any (v_versions);
      delete from public.knowledge_sources where collection_id = any (v_collections);
      delete from public.knowledge_collections where id = any (v_collections);
      delete from public.project_memberships where project_id = 'b9400000-0000-4000-8000-000000000001';
      delete from public.projects where id = 'b9400000-0000-4000-8000-000000000001';
    end
    $d$
  $q$)
$$;

-- An upload session for the user of the link, into collection n.
create function pg_temp.begin_upload(p_conn text, p_n integer) returns text
language sql as $$
  select pg_temp.link_text(p_conn, format($q$
    select o_session_id::text from public.begin_upload_session_v1(
      '11111111-1111-4111-8111-111111111111', %L, 'same-file-race-%s', 'same-file.pdf', 1024)
  $q$, 'a9400000-0000-4000-8000-00000000000' || p_n, p_n))
$$;

-- Completes that session. The file is the same for both links: 'version, state, already uploaded'.
create function pg_temp.upload_sql(p_session text) returns text
language sql as $$
  select format($q$
    select concat_ws(' ', o_source_version_id, o_state, o_already_uploaded)
      from public.register_source_version_v1(
        '11111111-1111-4111-8111-111111111111', %L, repeat('d9', 32), 1000, 'application/pdf')
  $q$, p_session)
$$;

-- What collection n holds: sources, versions, jobs, and who uploaded.
create function pg_temp.stored(p_n integer) returns text
language sql as $$
  select concat_ws(' ',
    (select count(*) from public.knowledge_sources s where s.collection_id = c.id),
    (select count(*) from public.source_versions v where v.collection_id = c.id),
    (select count(*) from public.ingestion_jobs j join public.source_versions v on v.id = j.source_version_id
      where v.collection_id = c.id),
    (select string_agg(right(v.uploaded_by::text, 2), ',') from public.source_versions v where v.collection_id = c.id))
    from public.knowledge_collections c
   where c.id = ('a9400000-0000-4000-8000-00000000000' || p_n)::uuid
$$;

-- ---------------------------------------------------------------- 1-2 two people, two collections
insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('open'), 'ok ok', '1 two separate database sessions are open');

insert into t_obs
  select 'setup-' || c,
         pg_temp.link_exec(c, 'set statement_timeout = ''60s''') || '/' ||
         pg_temp.link_text(c, format($q$select set_config('request.jwt.claim.sub', %L, false)$q$, u))
    from (values ('ctl', '00000000-0000-4000-8000-0000000000a1'),
                 ('w1', '00000000-0000-4000-8000-0000000000a2')) as t(c, u);
insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text')
    from unnest(array['ctl', 'w1']) as c;

insert into t_obs select 'preclean', pg_temp.clean();
insert into t_obs select 'fixtures', pg_temp.link_exec('ctl', $q$
  do $d$
  begin
    insert into public.projects (id, organisation_id, key, name, visibility) values
      ('b9400000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'same-file-race',
       'Same file race (synthetic)', 'project');
    insert into public.project_memberships (organisation_id, project_id, user_id) values
      ('11111111-1111-4111-8111-111111111111', 'b9400000-0000-4000-8000-000000000001',
       '00000000-0000-4000-8000-0000000000a1'),
      ('11111111-1111-4111-8111-111111111111', 'b9400000-0000-4000-8000-000000000001',
       '00000000-0000-4000-8000-0000000000a2');
    insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class) values
      ('a9400000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
       'same-file-race-open', 'uav-compliance', null, 'Same file race, open (synthetic)', 'public'),
      ('a9400000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
       'same-file-race-project', 'uav-compliance', 'b9400000-0000-4000-8000-000000000001',
       'Same file race, project (synthetic)', 'internal');
  end
  $d$
$q$);
insert into t_obs
  select 'session-' || c || '-' || n, pg_temp.begin_upload(c, n)
    from unnest(array['ctl', 'w1']) as c, generate_series(1, 2) as n;

select is(pg_temp.obs('fixtures') || ' ' || (select count(distinct v) from t_obs
                                              where k like 'session-%' and v ~ '^[0-9a-f-]{36}$'),
  'DO 4',
  '2 each person has an upload waiting in each of two collections');

-- ---------------------------------------------------------------- 3-5 both may read the collection
insert into t_obs select 'o-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'o-first', pg_temp.link_text('ctl', pg_temp.upload_sql(pg_temp.obs('session-ctl-1')));
insert into t_obs select 'o-send', pg_temp.link_send('w1', pg_temp.upload_sql(pg_temp.obs('session-w1-1')));
insert into t_obs select 'o-wait', pg_temp.wait_blocked();
insert into t_obs select 'o-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'o-second', pg_temp.link_result('w1');

select ok(pg_temp.obs('o-first') ~ '^[0-9a-f-]{36} received f$'
          and pg_temp.obs('o-send') || ' ' || pg_temp.obs('o-wait') = 'sent waiting',
  '3 the first upload stores a new version, and the second waits for it');
select is(pg_temp.obs('o-commit') || ' ' || pg_temp.obs('o-second'),
  'COMMIT ' || split_part(pg_temp.obs('o-first'), ' ', 1) || ' received t',
  '4 the second is told that the file is already uploaded, and gets the first one''s version');
select is(pg_temp.stored(1) || ' ' || (select concat_ws(' ', s.state, s.source_version_id)
                                         from public.knowledge_upload_sessions s
                                        where s.id::text = pg_temp.obs('session-w1-1')),
  '1 1 1 a1 completed ' || split_part(pg_temp.obs('o-first'), ' ', 1),
  '5 one source, one version and one job are stored, and the second upload session is closed with that version');

-- ---------------------------------------------------------------- 6-8 the second may no longer read it
-- The first archives the project of the collection in the same transaction. The second passed the publish
-- check before that, so only the check after the wait can refuse it.
insert into t_obs select 'c-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'c-first', pg_temp.link_text('ctl', pg_temp.upload_sql(pg_temp.obs('session-ctl-2')));
insert into t_obs select 'c-archive', pg_temp.link_text('ctl', $q$
  update public.projects set status = 'archived'
   where id = 'b9400000-0000-4000-8000-000000000001' returning status
$q$);
insert into t_obs select 'c-send', pg_temp.link_send('w1', pg_temp.upload_sql(pg_temp.obs('session-w1-2')));
insert into t_obs select 'c-wait', pg_temp.wait_blocked();
insert into t_obs select 'c-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'c-second', pg_temp.link_result('w1');

select ok(pg_temp.obs('c-first') ~ '^[0-9a-f-]{36} received f$'
          and pg_temp.obs('c-archive') || ' ' || pg_temp.obs('c-send') || ' ' || pg_temp.obs('c-wait')
              = 'archived sent waiting',
  '6 the first upload stores a version and archives the project, and the second waits for it');
select is(pg_temp.obs('c-commit') || ' ' || pg_temp.obs('c-second'),
  'COMMIT error 42501 not permitted to publish into this collection',
  '7 the second may not read the collection any more, so it gets the ordinary refusal and no version id');
select is(pg_temp.stored(2) || ' ' || (select concat_ws(' ', s.state, s.source_version_id)
                                         from public.knowledge_upload_sessions s
                                        where s.id::text = pg_temp.obs('session-w1-2')),
  '1 1 1 a1 awaiting_upload',
  '8 nothing of the refused upload is stored, and its session does not name the version');

-- ---------------------------------------------------------------- 9 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.knowledge_collections
                                           where key like 'same-file-race-%')
          || ' ' || (select count(*)::text from public.projects where key = 'same-file-race'),
  'DO 0 0',
  '9 the synthetic project, its collections and everything uploaded into them are deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select * from finish();
rollback;
