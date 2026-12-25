-- T-213 / #672: a capture that meets `review_reclass_v1` stores the raised class. pgTAP slot `135`.
--
-- One session cannot show this. The raise has changed the collection and not committed when the capture
-- starts. The capture has to wait and then read the new class. If it reads the collection without a lock it
-- still waits, but later, on the foreign key of the source it inserts, and by then it holds the old class.
-- So tests 3 and 6 pass either way, and 4, 5 and 7 are the ones that fail without the lock.
--
-- dblink sessions, as 097, 128 and 134 use, acting as the seeded company1 admin (…a1). The links commit
-- their own synthetic collections, one for the upload and one for the form, and delete them again.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(8);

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
      v_collections uuid[] := array['a6720000-0000-4000-8000-000000000001', 'a6720000-0000-4000-8000-000000000002'];
      v_versions uuid[] := array(select id from public.source_versions where collection_id = any (v_collections));
    begin
      delete from public.knowledge_reclass_audits where collection_id = any (v_collections);
      delete from public.form_submissions where template_id = 'a6720000-0000-4000-8000-000000000003';
      delete from public.form_templates where id = 'a6720000-0000-4000-8000-000000000003';
      delete from public.knowledge_upload_sessions where collection_id = any (v_collections);
      delete from public.outbox_events where aggregate_id = any (v_versions);
      delete from public.ingestion_jobs where source_version_id = any (v_versions);
      delete from public.source_versions where id = any (v_versions);
      delete from public.knowledge_sources where collection_id = any (v_collections);
      delete from public.knowledge_collections where id = any (v_collections);
    end
    $d$
  $q$)
$$;

create function pg_temp.raise_sql(p_collection_id uuid) returns text
language sql as $$
  select format($q$
    select case when public.review_reclass_v1('11111111-1111-4111-8111-111111111111', %L, 'internal') is not null
                then 'raised' end
  $q$, p_collection_id)
$$;

-- ---------------------------------------------------------------- 1-2 two sessions, one waiting upload, one draft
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
    insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class) values
      ('a6720000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
       'class-race-upload', 'uav-compliance', 'Class race upload (synthetic)', 'public'),
      ('a6720000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
       'class-race-form', 'uav-compliance', 'Class race form (synthetic)', 'public');
    insert into public.form_templates (
      id, organisation_id, scope, service_key, name, version, json_schema, ui_hints,
      default_collection_id, data_class, status, published_at
    ) values (
      'a6720000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'platform',
      'uav-compliance', 'Class race form (synthetic)', 'v1',
      '{"type": "object", "additionalProperties": false, "required": ["note"],
        "properties": {"note": {"type": "string", "maxLength": 200}}}', '{"note": {"order": 1}}',
      'a6720000-0000-4000-8000-000000000002', 'public', 'published', now());
  end
  $d$
$q$);
insert into t_obs select 'session', pg_temp.link_text('ctl', $q$
  select o_session_id::text from public.begin_upload_session_v1(
    '11111111-1111-4111-8111-111111111111', 'a6720000-0000-4000-8000-000000000001',
    'class-race-upload', 'class-race.pdf', 1024)
$q$);
insert into t_obs select 'draft', pg_temp.link_text('ctl', $q$
  select public.save_form_draft_v1(
    '11111111-1111-4111-8111-111111111111', 'a6720000-0000-4000-8000-000000000003', 'v1',
    '{"note": "synthetic class race"}', null)::text
$q$);

select ok(pg_temp.obs('fixtures') = 'DO'
          and pg_temp.obs('session') ~ '^[0-9a-f-]{36}$' and pg_temp.obs('draft') ~ '^[0-9a-f-]{36}$',
  '2 an upload and a form draft wait to be captured, each into its own public collection');

-- ---------------------------------------------------------------- 3-5 an upload during a raise
insert into t_obs select 'u-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'u-raise', pg_temp.link_text('ctl', pg_temp.raise_sql('a6720000-0000-4000-8000-000000000001'));
insert into t_obs select 'u-send', pg_temp.link_send('w1', format($q$
  select o_state from public.register_source_version_v1(
    '11111111-1111-4111-8111-111111111111', %L, repeat('c7', 32), 1000, 'application/pdf')
$q$, pg_temp.obs('session')));
insert into t_obs select 'u-wait', pg_temp.wait_blocked();
insert into t_obs select 'u-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'u-result', pg_temp.link_result('w1');

select is(pg_temp.obs('u-raise') || ' ' || pg_temp.obs('u-send') || ' ' || pg_temp.obs('u-wait'),
  'raised sent waiting',
  '3 an upload completed while its collection is being raised waits for the raise');
select is(pg_temp.obs('u-commit') || ' ' || pg_temp.obs('u-result') || ' '
          || (select string_agg(v.data_class, ',') from public.source_versions v
               where v.collection_id = 'a6720000-0000-4000-8000-000000000001'),
  'COMMIT received internal',
  '4 the upload is then captured with the raised class, not the class from before the raise');
select is((select string_agg(j.stage || ':' || j.data_class, ',')
             from public.ingestion_jobs j join public.source_versions v on v.id = j.source_version_id
            where v.collection_id = 'a6720000-0000-4000-8000-000000000001'),
  'extract:internal',
  '5 the upload''s job carries the raised class too');

-- ---------------------------------------------------------------- 6-7 a form during a raise
insert into t_obs select 'f-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'f-raise', pg_temp.link_text('ctl', pg_temp.raise_sql('a6720000-0000-4000-8000-000000000002'));
insert into t_obs select 'f-send', pg_temp.link_send('w1', format($q$
  select public.submit_form_v1('11111111-1111-4111-8111-111111111111', %L)::text
$q$, pg_temp.obs('draft')));
insert into t_obs select 'f-wait', pg_temp.wait_blocked();
insert into t_obs select 'f-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'f-result', pg_temp.link_result('w1');

select is(pg_temp.obs('f-raise') || ' ' || pg_temp.obs('f-send') || ' ' || pg_temp.obs('f-wait'),
  'raised sent waiting',
  '6 a form submitted while its collection is being raised waits for the raise');
select is(pg_temp.obs('f-commit') || ' ' || (pg_temp.obs('f-result') = pg_temp.obs('draft'))::text || ' '
          || (select string_agg(v.data_class, ',') from public.source_versions v
               where v.collection_id = 'a6720000-0000-4000-8000-000000000002'),
  'COMMIT true internal',
  '7 the form is then captured with the raised class, not the class from before the raise');

-- ---------------------------------------------------------------- 8 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.knowledge_collections
                                           where key like 'class-race-%'),
  'DO 0',
  '8 the synthetic collections and everything captured into them are deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select * from finish();
rollback;
