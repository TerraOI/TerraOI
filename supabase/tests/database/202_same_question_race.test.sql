-- T-104 (#1066): the same question sent twice at the same moment, in two real sessions. pgTAP slot `202`.
--
-- `035` tests 22 and 23 send it twice one after the other. Here the second call starts while the first run is
-- not committed yet, so its insert waits on the unique key:
--   * the first commits: the second gets the first run, and no second run exists (tests 3 to 6);
--   * the first rolls back: the second starts its own run (tests 7 to 9).
-- Without the unique key the second call does not wait. Without `on conflict` it fails.
--
-- dblink sessions, as 166 uses. Two synthetic conversations, with one question each, are committed and deleted
-- again. The delete guards (#687) are off only inside that transaction: an erasure would leave its record, and
-- 191 counts those.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(10);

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
      v_conversations uuid[] := array['b1066000-0000-4000-8000-000000000001', 'b1066000-0000-4000-8000-000000000002']::uuid[];
    begin
      alter table public.agent_runs disable trigger agent_runs_refuse_delete;
      alter table public.messages disable trigger messages_refuse_delete;
      alter table public.conversations disable trigger conversations_refuse_delete;
      delete from public.agent_runs where conversation_id = any (v_conversations);
      delete from public.messages where conversation_id = any (v_conversations);
      delete from public.conversations where id = any (v_conversations);
      alter table public.agent_runs enable trigger agent_runs_refuse_delete;
      alter table public.messages enable trigger messages_refuse_delete;
      alter table public.conversations enable trigger conversations_refuse_delete;
    end
    $d$
  $q$)
$$;

-- Starts a run for the question of conversation n. Every call for one conversation has the same key.
create function pg_temp.start_sql(p_n integer, p_run text) returns text
language sql as $$
  select format($q$
    select public.chat_start_run_v1('11111111-1111-4111-8111-111111111111', %L, %L, %L, 'uav-doc-expert', %L, 'public')::text
  $q$, p_run, 'b1066000-0000-4000-8000-00000000000' || p_n, 'idem-202-' || p_n,
       'd1066000-0000-4000-8000-00000000000' || p_n)
$$;

create function pg_temp.runs(p_n integer) returns text
language sql as $$
  select coalesce(string_agg(id || ' ' || status, ', ' order by id), 'none') from public.agent_runs
   where organisation_id = '11111111-1111-4111-8111-111111111111' and idempotency_key = 'idem-202-' || p_n
$$;

-- ---------------------------------------------------------------- 1-2 two sessions, two questions
insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('open'), 'ok ok', '1 two separate database sessions are open');

insert into t_obs
  select 'setup-' || c,
         pg_temp.link_exec(c, 'set statement_timeout = ''60s''') || '/' ||
         pg_temp.link_text(c, $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', false)$q$)
    from unnest(array['ctl', 'w1']) as c;
insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text')
    from unnest(array['ctl', 'w1']) as c;

insert into t_obs select 'preclean', pg_temp.clean();
insert into t_obs select 'fixtures', pg_temp.link_exec('ctl', $q$
  do $d$
  begin
    insert into public.conversations (id, organisation_id, user_id, expert_key)
      select ('b1066000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             '00000000-0000-4000-8000-0000000000a4', 'uav-doc-expert'
        from generate_series(1, 2) n;
    insert into public.messages (id, organisation_id, conversation_id, role, body_text, data_class)
      select ('d1066000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('b1066000-0000-4000-8000-00000000000' || n)::uuid, 'user', 'Synthetic question.', 'public'
        from generate_series(1, 2) n;
  end
  $d$
$q$);
select is(pg_temp.obs('fixtures'), 'DO', '2 two conversations stand ready, each with one question');

-- ---------------------------------------------------------------- 3-6 the first commits
insert into t_obs select 'c-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'c-first', pg_temp.link_text('ctl', pg_temp.start_sql(1, 'c1066000-0000-4000-8000-00000000001a'));
insert into t_obs select 'c-send', pg_temp.link_send('w1', pg_temp.start_sql(1, 'c1066000-0000-4000-8000-00000000001b'));
insert into t_obs select 'c-wait', pg_temp.wait_blocked();
insert into t_obs select 'c-committed-while-waiting', pg_temp.runs(1);
insert into t_obs select 'c-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'c-second', pg_temp.link_result('w1');

select is(concat_ws(' ', pg_temp.obs('c-first'), pg_temp.obs('c-send'), pg_temp.obs('c-wait'), pg_temp.obs('c-commit')),
  'c1066000-0000-4000-8000-00000000001a sent waiting COMMIT',
  '3 the same question, sent again before the first run is committed, waits for it');
select is(pg_temp.obs('c-committed-while-waiting'), 'none', '4 no run was committed while it waited');
select is(pg_temp.obs('c-second'), 'c1066000-0000-4000-8000-00000000001a', '5 it is then given the first run, not its own');
select is(pg_temp.runs(1), 'c1066000-0000-4000-8000-00000000001a running', '6 and the first run is the only one');

-- ---------------------------------------------------------------- 7-9 the first rolls back
insert into t_obs select 'r-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'r-first', pg_temp.link_text('ctl', pg_temp.start_sql(2, 'c1066000-0000-4000-8000-00000000002a'));
insert into t_obs select 'r-send', pg_temp.link_send('w1', pg_temp.start_sql(2, 'c1066000-0000-4000-8000-00000000002b'));
insert into t_obs select 'r-wait', pg_temp.wait_blocked();
insert into t_obs select 'r-rollback', pg_temp.link_exec('ctl', 'rollback');
insert into t_obs select 'r-second', pg_temp.link_result('w1');

select is(concat_ws(' ', pg_temp.obs('r-first'), pg_temp.obs('r-send'), pg_temp.obs('r-wait'), pg_temp.obs('r-rollback')),
  'c1066000-0000-4000-8000-00000000002a sent waiting ROLLBACK', '7 the second also waits for a first run that then fails');
select is(pg_temp.obs('r-second'), 'c1066000-0000-4000-8000-00000000002b', '8 it then starts its own run');
select is(pg_temp.runs(2), 'c1066000-0000-4000-8000-00000000002b running', '9 and that run is the only one');

-- ---------------------------------------------------------------- 10 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(
  concat_ws(' ', pg_temp.obs('clean'),
    (select count(*) from public.conversations where id::text like 'b1066000-%'),
    (select count(*) from public.messages where conversation_id::text like 'b1066000-%'),
    (select count(*) from public.agent_runs where conversation_id::text like 'b1066000-%'),
    (select count(*) from pg_trigger where tgname in ('agent_runs_refuse_delete', 'messages_refuse_delete',
      'conversations_refuse_delete') and tgenabled = 'O')),
  'DO 0 0 0 3', '10 the synthetic rows are deleted again, and the three delete guards are back on');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select * from finish();
rollback;
