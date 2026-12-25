-- T-302 / #537, #673: an approval that meets `review_reclass_v1` stores the raised class, and refuses a note
-- whose source was revoked while it waited. Slot 139.
--
-- One session cannot show this. The raise has changed the collection and not committed when the approval
-- starts. The approval has to wait and then read the new class. Without `for share` on the collection it
-- still waits, but later, on the foreign key of the source it inserts. By then it holds the old class, which
-- the insert guard of source_versions refuses. So test 3 passes either way, and 4 is the one that fails
-- without the lock.
--
-- dblink sessions and helpers as in 135. The links commit three synthetic collections, one source and two
-- notes, and delete them again. Everything else about approving a note is in 138.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(7);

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
      v_collections constant uuid[] := array['a5370000-0000-4000-8000-000000000001',
        'a5370000-0000-4000-8000-000000000002', 'a5370000-0000-4000-8000-000000000003']::uuid[];
      v_versions uuid[] := array(select id from public.source_versions where collection_id = any (v_collections));
    begin
      delete from public.knowledge_reclass_audits where collection_id = any (v_collections);
      delete from public.knowledge_submissions where collection_id = any (v_collections);
      delete from public.outbox_events where aggregate_id = any (v_versions);
      delete from public.source_versions where id = any (v_versions);
      delete from public.knowledge_sources where collection_id = any (v_collections);
      delete from public.knowledge_collections where id = any (v_collections);
    end
    $d$
  $q$)
$$;

-- ---------------------------------------------------------------- 1-2 two sessions, one open note
insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('open'), 'ok ok', '1 two separate database sessions are open');

-- The note is a4's; a1 raises the collection in one session and approves the note in the other.
insert into t_obs
  select 'setup-' || c, pg_temp.link_exec(c, 'set statement_timeout = ''60s''')
    from unnest(array['ctl', 'w1']) as c;
insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text')
    from unnest(array['ctl', 'w1']) as c;
insert into t_obs select 'preclean', pg_temp.clean();
insert into t_obs select 'fixtures', pg_temp.link_exec('ctl', $q$
  insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class) values
    ('a5370000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
     'note-race', 'uav-compliance', 'Note race (synthetic)', 'public')
$q$);
insert into t_obs select 'author', pg_temp.link_text('ctl',
  $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', false)$q$);
insert into t_obs select 'note', pg_temp.link_text('ctl', $q$
  select public.submit_employee_knowledge_v1(
    '11111111-1111-4111-8111-111111111111', 'a5370000-0000-4000-8000-000000000001', 'note',
    'Synthetic note race.', 'public')::text
$q$);
insert into t_obs
  select 'reviewer-' || c, pg_temp.link_text(c,
           $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', false)$q$)
    from unnest(array['ctl', 'w1']) as c;
select ok(pg_temp.obs('fixtures') = 'INSERT 0 1' and pg_temp.obs('note') ~ '^[0-9a-f-]{36}$',
  '2 a public note waits for review in a public collection');

-- ---------------------------------------------------------------- 3-4 the approval during a raise
insert into t_obs select 'begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'raise', pg_temp.link_text('ctl', $q$
  select case when public.review_reclass_v1('11111111-1111-4111-8111-111111111111',
                'a5370000-0000-4000-8000-000000000001', 'internal') is not null then 'raised' end
$q$);
insert into t_obs select 'send', pg_temp.link_send('w1', format($q$
  select public.review_knowledge_submission_v1('11111111-1111-4111-8111-111111111111', %L, 'approve')::text
$q$, pg_temp.obs('note')));
insert into t_obs select 'wait', pg_temp.wait_blocked();
insert into t_obs select 'commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'result', pg_temp.link_result('w1');

select is(pg_temp.obs('raise') || ' ' || pg_temp.obs('send') || ' ' || pg_temp.obs('wait'),
  'raised sent waiting', '3 an approval into a collection that is being raised waits for the raise');
select is(pg_temp.obs('commit') || ' ' || (pg_temp.obs('result') = pg_temp.obs('note'))::text || ' '
          || (select string_agg(v.data_class, ',') from public.source_versions v
               where v.collection_id = 'a5370000-0000-4000-8000-000000000001'),
  'COMMIT true internal',
  '4 the note is then stored with the raised class, not the class from before the raise');

-- ---------------------------------------------------------------- 5-6 a source revoked while the approval waits
-- The first check of the sources passes before the wait. The revoke commits during the wait, so only a second
-- check, after the lock, can see it.
insert into t_obs select 'fixtures-2', pg_temp.link_exec('ctl', $q$
  insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class) values
    ('a5370000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
     'note-race-target', 'uav-compliance', 'Note race target (synthetic)', 'public'),
    ('a5370000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111',
     'note-race-source', 'uav-compliance', 'Note race source (synthetic)', 'public')
$q$);
insert into t_obs select 'source-2', pg_temp.link_exec('ctl', $q$
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id) values
    ('a5370000-0000-4000-8000-000000000013', '11111111-1111-4111-8111-111111111111',
     'a5370000-0000-4000-8000-000000000003', 'note', '00000000-0000-4000-8000-0000000000a1')
$q$);
insert into t_obs select 'version-2', pg_temp.link_exec('ctl', $q$
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                      data_class, content_hash, object_ref, state, parser_generation, body_text)
  values ('a5370000-0000-4000-8000-000000000023', '11111111-1111-4111-8111-111111111111',
          'a5370000-0000-4000-8000-000000000013', 'a5370000-0000-4000-8000-000000000003', 1,
          '00000000-0000-4000-8000-0000000000a1', 'public', repeat('5373', 16),
          'knowledge/537/note-race-source.json', 'published', 'v1', 'Synthetic note race source.')
$q$);
insert into t_obs select 'author-2', pg_temp.link_text('ctl',
  $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', false)$q$);
insert into t_obs select 'note-2', pg_temp.link_text('ctl', $q$
  select public.submit_employee_knowledge_v1(
    '11111111-1111-4111-8111-111111111111', 'a5370000-0000-4000-8000-000000000002', 'note',
    'Synthetic note race with a source.', 'public',
    array['a5370000-0000-4000-8000-000000000023'::uuid], null, null)::text
$q$);
insert into t_obs select 'reviewer-2', pg_temp.link_text('ctl',
  $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', false)$q$);

insert into t_obs select 'open-w2', pg_temp.link_open('w2');
insert into t_obs select 'begin-2', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'raise-2', pg_temp.link_text('ctl', $q$
  select case when public.review_reclass_v1('11111111-1111-4111-8111-111111111111',
                'a5370000-0000-4000-8000-000000000002', 'internal') is not null then 'raised' end
$q$);
insert into t_obs select 'send-2', pg_temp.link_send('w1', format($q$
  select public.review_knowledge_submission_v1('11111111-1111-4111-8111-111111111111', %L, 'approve')::text
$q$, pg_temp.obs('note-2')));
insert into t_obs select 'wait-2', pg_temp.wait_blocked();
insert into t_obs select 'revoke-2', pg_temp.link_exec('w2', $q$
  update public.source_versions set state = 'revoked' where id = 'a5370000-0000-4000-8000-000000000023'
$q$);
insert into t_obs select 'commit-2', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'result-2', pg_temp.link_result('w1');

select is(concat_ws(' ', pg_temp.obs('raise-2'), pg_temp.obs('send-2'), pg_temp.obs('wait-2'),
                    pg_temp.obs('revoke-2'), pg_temp.obs('commit-2')),
  'raised sent waiting UPDATE 1 COMMIT', '5 the cited source is revoked while the approval waits for a raise');
select is(pg_temp.obs('result-2') || ' | '
          || (select s.state from public.knowledge_submissions s
               where s.collection_id = 'a5370000-0000-4000-8000-000000000002') || ' '
          || (select count(*) from public.source_versions v
               where v.collection_id = 'a5370000-0000-4000-8000-000000000002'),
  'error P0002 no such submission | submitted 0',
  '6 the approval is then refused, and the note stays open with no source');

-- ---------------------------------------------------------------- 7 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.knowledge_collections
                                           where key like 'note-race%'),
  'DO 0', '7 the synthetic collections, the source and the notes are deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1', 'w2']) as c;

select * from finish();
rollback;
