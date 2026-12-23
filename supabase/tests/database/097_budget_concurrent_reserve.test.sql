-- T-313 / #723: budget_ledger.reserve_v1 under real concurrency (plan §12.3, §14, §16 Budget/provider row).
-- Slot 097. Packet negative 4: "N concurrent runs at the ceiling admit exactly the allowed number and no
-- admitted reservation exceeds it". 095 makes every reservation one after the other in one session, so
-- it cannot show that the account lock holds. This file uses several database sessions at once.
--
-- How the sessions overlap (no timing luck):
--   * Each caller is its own Postgres backend, opened with dblink from this session.
--   * Scenario 1: session A reserves inside an open transaction. Session B's reserve is then sent
--     without waiting for it (dblink_send_query). This session polls pg_blocking_pids() until B is
--     waiting on a lock A holds, and only then lets A commit. B's call therefore started before A's
--     reservation was committed.
--   * Scenarios 2 and 3: a gate session holds the account row. Four reserves are sent and all four are
--     seen waiting behind the gate before it is released, so they contend from the same point.
--   * Without reserve_v1's `for update` on the account, tests 7, 8, 11, 12 and 15 fail. Test 5 stays
--     green: B still waits, on the later `update` of the account, but it has already read the old balance.
--
-- What is committed, and how it is removed:
--   * This session runs one transaction and rolls it back, like every other file. The dblink
--     extension is created inside it, so it is gone after the rollback; no migration enables it.
--   * The other sessions see only committed rows, so the fixtures (three synthetic tenants with a
--     budget account each) are committed through the "ctl" link and deleted through it at the end.
--     Deleting the tenant cascades to its account and reservations. Tests 16 and 17 check that.
--   * Every link call is wrapped so that it returns text instead of raising: pg_prove stops at the
--     first error, and a stop before the cleanup would leave the fixtures behind.
--
-- The callers run reserve_v1 as the links' login role (the function owner in the local stack), not as
-- toi_budget_ledger: granting that role to a login role would have to be committed. The function is
-- SECURITY DEFINER, so its locks and checks are the same; the role's privileges are 095 tests 4-8.
-- The callers go through pg_temp.try_reserve, which only turns a refusal into text.
--
-- The link password is the Supabase CLI's documented local default, not a secret. dblink refuses a
-- connection without a password for a role that is not a superuser, so the address this session was
-- reached on is tried first: the local stack asks for the password there. Every attempt names a host and
-- this server's own port: libpq's defaults could reach another Postgres and commit the fixtures there.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(17);

-- ---------------------------------------------------------------- link helpers (never raise)
create or replace function pg_temp.link_open(p_conn text) returns text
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

create or replace function pg_temp.link_exec(p_conn text, p_sql text) returns text
language plpgsql as $$
begin
  return extensions.dblink_exec(p_conn, p_sql, true);
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create or replace function pg_temp.link_text(p_conn text, p_sql text) returns text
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

create or replace function pg_temp.link_send(p_conn text, p_sql text) returns text
language plpgsql as $$
begin
  return case extensions.dblink_send_query(p_conn, p_sql) when 1 then 'sent' else 'not sent' end;
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

-- Waits for the answer to a sent query, then drains the link so it can be used again.
create or replace function pg_temp.link_result(p_conn text) returns text
language plpgsql as $$
declare
  v text;
begin
  select r into v from extensions.dblink_get_result(p_conn, false) as t(r text);
  perform 1 from extensions.dblink_get_result(p_conn, false) as t(r text);
  return coalesce(v, 'no result');
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

-- 'waiting' once every waiter is blocked on a lock held by the holder or, in a queue for one row, by
-- another waiter, and at least one is blocked by the holder itself.
create or replace function pg_temp.wait_blocked(p_waiters integer[], p_holder integer) returns text
language plpgsql as $$
declare
  v_deadline timestamptz := clock_timestamp() + interval '20 seconds';
  v_queued integer;
  v_direct integer;
begin
  loop
    select count(*) filter (where cardinality(b) > 0 and b <@ (p_waiters || p_holder)),
           count(*) filter (where p_holder = any (b))
      into v_queued, v_direct
      from (select pg_blocking_pids(w) as b from unnest(p_waiters) as w) as x;
    if v_queued = cardinality(p_waiters) and v_direct >= 1 then
      return 'waiting';
    end if;
    if clock_timestamp() > v_deadline then
      return format('timeout: %s of %s waiting, %s behind the holder', v_queued, cardinality(p_waiters), v_direct);
    end if;
    perform pg_sleep(0.05);
  end loop;
end;
$$;

create or replace function pg_temp.reserve_sql(p_org text, p_run integer, p_attempt text, p_units bigint)
returns text language sql as $$
  select format('select pg_temp.try_reserve(%L::uuid, %L::uuid, %L, %s)',
    p_org, 'c0970000-0000-4000-8000-0000000001' || lpad(p_run::text, 2, '0'), p_attempt, p_units)
$$;

-- Observations go into a scratch table: a bare select would print its value into the TAP stream
-- (COORDINATION §6b).
create temporary table t_obs (k text primary key, v text) on commit drop;

create or replace function pg_temp.obs(p_key text) returns text
language sql as $$ select v from pg_temp.t_obs where k = p_key $$;

create or replace function pg_temp.tally(p_prefix text) returns text
language sql as $$
  select string_agg(outcome || '=' || n, ' ' order by outcome collate "C")
    from (select case when v like 'admitted:%' then 'admitted' else v end as outcome, count(*) as n
            from pg_temp.t_obs where k like p_prefix || '%' group by 1) as x
$$;

-- ---------------------------------------------------------------- links, fixtures, caller wrapper
insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c)
    from unnest(array['ctl', 'w1', 'w2', 'w3', 'w4']) as c;

select is(pg_temp.obs('open'), 'ok ok ok ok ok',
  '1 five separate database sessions are open (one controller, four callers)');

-- A run that stopped half way may have left the tenants behind: remove them first.
insert into t_obs select 'preclean', pg_temp.link_exec('ctl', $q$
  delete from public.organisations where id in (
    'c0970000-0000-4000-8000-000000000001',
    'c0970000-0000-4000-8000-000000000002',
    'c0970000-0000-4000-8000-000000000003')
$q$);

-- Tenant 1: daily ceiling 100. Tenant 2: daily ceiling 100, run cap 10. Tenant 3: run cap 2.
insert into t_obs select 'setup', pg_temp.link_exec('ctl', $q$
  do $d$
  begin
    insert into public.organisations (id, slug, display_name, status) values
      ('c0970000-0000-4000-8000-000000000001', 'budget-race-1', 'Budget Race Tenant 1', 'active'),
      ('c0970000-0000-4000-8000-000000000002', 'budget-race-2', 'Budget Race Tenant 2', 'active'),
      ('c0970000-0000-4000-8000-000000000003', 'budget-race-3', 'Budget Race Tenant 3', 'active');
    perform budget_ledger.ensure_account_v1('c0970000-0000-4000-8000-000000000001', 100, 100000, 10, 10);
    perform budget_ledger.ensure_account_v1('c0970000-0000-4000-8000-000000000002', 100, 100000, 10, 10);
    perform budget_ledger.ensure_account_v1('c0970000-0000-4000-8000-000000000003', 1000, 100000, 2, 10);
  end
  $d$
$q$);

select is(pg_temp.obs('setup'), 'DO',
  '2 three synthetic tenants and their budget accounts are committed, so every session sees them');

-- statement_timeout: a caller that never gets its lock ends instead of holding the CI job.
insert into t_obs
  select 'wrapper', string_agg(
    pg_temp.link_exec(c, 'set statement_timeout = ''60s''') || '/' ||
    pg_temp.link_exec(c, $q$
      create function pg_temp.try_reserve(p_org uuid, p_run uuid, p_attempt text, p_units bigint)
      returns text language plpgsql as $f$
      begin
        return 'admitted:' || budget_ledger.reserve_v1(
          p_org, p_run, p_attempt, null, 'compose', 'local_box', p_units, 0)::text;
      exception when others then
        return sqlstate || ':' || sqlerrm;
      end;
      $f$
    $q$), ' ' order by c)
    from unnest(array['ctl', 'w1', 'w2', 'w3', 'w4']) as c;

select is(pg_temp.obs('wrapper'),
  'SET/CREATE FUNCTION SET/CREATE FUNCTION SET/CREATE FUNCTION SET/CREATE FUNCTION SET/CREATE FUNCTION',
  '3 each session has the caller wrapper that reports a refusal as text');

insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text')
    from unnest(array['ctl', 'w1', 'w2', 'w3', 'w4']) as c;

create or replace function pg_temp.pid(p_conn text) returns integer
language sql as $$
  select case when v ~ '^[0-9]+$' then v::integer else -1 end from pg_temp.t_obs where k = 'pid-' || p_conn
$$;

-- ================================================================ 1. two reserves, 60 + 60 > 100
-- A reserves 60 and keeps its transaction open. B asks for 60 while A is uncommitted.
insert into t_obs select 's1-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 's1-a',
  pg_temp.link_text('ctl', pg_temp.reserve_sql('c0970000-0000-4000-8000-000000000001', 1, 's1-a', 60));
insert into t_obs select 's1-send',
  pg_temp.link_send('w1', pg_temp.reserve_sql('c0970000-0000-4000-8000-000000000001', 2, 's1-b', 60));
insert into t_obs select 's1-wait', pg_temp.wait_blocked(array[pg_temp.pid('w1')], pg_temp.pid('ctl'));
insert into t_obs select 's1-committed-while-waiting', count(*)::text
  from public.budget_reservations where organisation_id = 'c0970000-0000-4000-8000-000000000001';
insert into t_obs select 's1-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 's1-b', pg_temp.link_result('w1');

select matches(pg_temp.obs('s1-a'), '^admitted:[0-9a-f-]{36}$',
  '4 session A reserves 60 of a ceiling of 100 and holds its transaction open');
select is(pg_temp.obs('s1-send') || ' ' || pg_temp.obs('s1-wait'), 'sent waiting',
  '5 session B''s reserve of 60 is running at the same time and waits on a lock that A holds');
select is(pg_temp.obs('s1-committed-while-waiting'), '0',
  '6 while B waits, A''s reservation is not committed: B did not simply run after A');
select is(pg_temp.obs('s1-b'), 'P0001:daily budget ceiling exceeded',
  '7 once A commits, B is refused by the daily ceiling instead of booking against the old balance');
select is(
  (select (count(*), coalesce(sum(max_units), 0))::text from public.budget_reservations
    where organisation_id = 'c0970000-0000-4000-8000-000000000001' and state = 'reserved')
  || ' ' ||
  (select day_reserved_units::text from public.budget_accounts
    where organisation_id = 'c0970000-0000-4000-8000-000000000001'),
  '(1,60) 60',
  '8 exactly one of the two reservations exists, and the account carries 60, not 120');

-- ================================================================ 2. four reserves of 30, ceiling 100
-- The gate holds the account row; all four callers queue behind it, then run when it lets go.
insert into t_obs select 's2-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 's2-gate', pg_temp.link_text('ctl', $q$
  select 'held' from public.budget_accounts
   where organisation_id = 'c0970000-0000-4000-8000-000000000002' for update
$q$);
insert into t_obs
  select 's2-send-' || n,
         pg_temp.link_send('w' || n, pg_temp.reserve_sql('c0970000-0000-4000-8000-000000000002', 10 + n, 's2-' || n, 30))
    from generate_series(1, 4) as n;
insert into t_obs select 's2-wait', pg_temp.wait_blocked(
  array[pg_temp.pid('w1'), pg_temp.pid('w2'), pg_temp.pid('w3'), pg_temp.pid('w4')], pg_temp.pid('ctl'));
insert into t_obs select 's2-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 's2-r-' || n, pg_temp.link_result('w' || n) from generate_series(1, 4) as n;

select is(pg_temp.obs('s2-gate') || ' ' || pg_temp.tally('s2-send-'), 'held sent=4',
  '9 a gate session holds tenant 2''s account row and four reserves of 30 are sent');
select is(pg_temp.obs('s2-wait'), 'waiting',
  '10 all four callers are waiting behind the gate before it is released');
select is(pg_temp.tally('s2-r-'), 'P0001:daily budget ceiling exceeded=1 admitted=3',
  '11 of four concurrent reserves of 30 against a ceiling of 100, exactly three are admitted');
select is(
  (select (count(*), coalesce(sum(max_units), 0))::text from public.budget_reservations
    where organisation_id = 'c0970000-0000-4000-8000-000000000002' and state = 'reserved')
  || ' ' ||
  (select day_reserved_units::text from public.budget_accounts
    where organisation_id = 'c0970000-0000-4000-8000-000000000002'),
  '(3,90) 90',
  '12 the admitted reservations add up to 90: the counter matches the rows and stays under the ceiling');

-- ================================================================ 3. four runs, concurrent-run cap 2
insert into t_obs select 's3-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 's3-gate', pg_temp.link_text('ctl', $q$
  select 'held' from public.budget_accounts
   where organisation_id = 'c0970000-0000-4000-8000-000000000003' for update
$q$);
insert into t_obs
  select 's3-send-' || n,
         pg_temp.link_send('w' || n, pg_temp.reserve_sql('c0970000-0000-4000-8000-000000000003', 20 + n, 's3-' || n, 10))
    from generate_series(1, 4) as n;
insert into t_obs select 's3-wait', pg_temp.wait_blocked(
  array[pg_temp.pid('w1'), pg_temp.pid('w2'), pg_temp.pid('w3'), pg_temp.pid('w4')], pg_temp.pid('ctl'));
insert into t_obs select 's3-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 's3-r-' || n, pg_temp.link_result('w' || n) from generate_series(1, 4) as n;

select is(pg_temp.obs('s3-gate') || ' ' || pg_temp.tally('s3-send-') || ' ' || pg_temp.obs('s3-wait'),
  'held sent=4 waiting',
  '13 four runs of tenant 3 are sent at once and all wait behind the gate');
select is(pg_temp.tally('s3-r-'), 'P0001:concurrent run cap exceeded=2 admitted=2',
  '14 with a concurrent-run cap of 2, exactly two of four concurrent runs are admitted');
select is(
  (select (count(distinct run_id), coalesce(sum(max_units), 0))::text from public.budget_reservations
    where organisation_id = 'c0970000-0000-4000-8000-000000000003' and state = 'reserved')
  || ' ' ||
  (select day_reserved_units::text from public.budget_accounts
    where organisation_id = 'c0970000-0000-4000-8000-000000000003'),
  '(2,20) 20',
  '15 two runs hold a reservation and the refused runs booked nothing');

-- ---------------------------------------------------------------- cleanup (committed, then checked)
insert into t_obs select 'cleanup', pg_temp.link_exec('ctl', $q$
  delete from public.organisations where id in (
    'c0970000-0000-4000-8000-000000000001',
    'c0970000-0000-4000-8000-000000000002',
    'c0970000-0000-4000-8000-000000000003')
$q$);

select is(pg_temp.obs('cleanup'), 'DELETE 3',
  '16 the three synthetic tenants are deleted again');
select is(
  (select count(*) from public.organisations where slug like 'budget-race-%')
  + (select count(*) from public.budget_accounts where organisation_id::text like 'c0970000-%')
  + (select count(*) from public.budget_reservations where organisation_id::text like 'c0970000-%'),
  0::bigint,
  '17 no tenant, account or reservation of this file is left for the files that run after it');

create or replace function pg_temp.link_close(p_conn text) returns text
language plpgsql as $$
begin
  return extensions.dblink_disconnect(p_conn);
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;
insert into t_obs
  select 'close', string_agg(pg_temp.link_close(c), ' ' order by c)
    from unnest(array['ctl', 'w1', 'w2', 'w3', 'w4']) as c;

select * from finish();
rollback;
