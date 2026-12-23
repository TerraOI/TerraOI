-- T-313 PR-1: F19 budget_ledger reserve/reconcile (plan §12.3). Slot 095.
-- Audit/F22 tables are a later slice (needs agent_runs from T-104 / #178).
-- SET ROLE only inside helpers: pgtap functions are not granted to toi_budget_ledger (same idiom as 105).
begin;
create extension if not exists pgtap with schema extensions;

select plan(66);

select has_schema('budget_ledger', '1 budget_ledger schema exists');
select has_role('toi_budget_ledger', '2 toi_budget_ledger NOLOGIN role exists');
select ok(
  (select rolcanlogin from pg_roles where rolname = 'toi_budget_ledger') = false,
  '3 toi_budget_ledger is NOLOGIN');

select ok(
  has_function_privilege(
    'toi_budget_ledger',
    'budget_ledger.reserve_v1(uuid, uuid, text, uuid, text, text, bigint, bigint)',
    'execute'
  ),
  '4 toi_budget_ledger may EXECUTE reserve_v1'
);
select is(
  has_function_privilege(
    'authenticated',
    'budget_ledger.reserve_v1(uuid, uuid, text, uuid, text, text, bigint, bigint)',
    'execute'
  ),
  false,
  '5 authenticated cannot EXECUTE reserve_v1'
);
select is(
  has_function_privilege(
    'anon',
    'budget_ledger.reserve_v1(uuid, uuid, text, uuid, text, text, bigint, bigint)',
    'execute'
  ),
  false,
  '6 anon cannot EXECUTE reserve_v1'
);
select is(
  has_table_privilege('authenticated', 'public.budget_accounts', 'insert'),
  false,
  '7 authenticated cannot insert budget_accounts directly'
);
select is(
  has_table_privilege('toi_budget_ledger', 'public.budget_reservations', 'insert'),
  false,
  '8 toi_budget_ledger has no table INSERT (SECURITY DEFINER only)'
);

grant toi_budget_ledger to postgres;

create or replace function pg_temp.as_ledger(p_sql text) returns text
language plpgsql as $$
begin
  set local role toi_budget_ledger;
  execute p_sql;
  reset role;
  return 'ok';
exception when others then
  reset role;
  return sqlstate;
end;
$$;

create or replace function pg_temp.reserve_id(
  p_org uuid,
  p_run uuid,
  p_attempt text,
  p_user uuid,
  p_task text,
  p_provider text,
  p_in bigint,
  p_out bigint
) returns text
language plpgsql as $$
declare
  v_id uuid;
begin
  set local role toi_budget_ledger;
  select budget_ledger.reserve_v1(p_org, p_run, p_attempt, p_user, p_task, p_provider, p_in, p_out)
    into v_id;
  reset role;
  return v_id::text;
exception when others then
  reset role;
  return sqlstate;
end;
$$;

select is(
  pg_temp.as_ledger($$
    select budget_ledger.ensure_account_v1(
      '11111111-1111-4111-8111-111111111111',
      1000, 10000, 2, 2
    )
  $$),
  'ok',
  '9 ensure company1 budget account'
);
select is(
  pg_temp.as_ledger($$
    select budget_ledger.ensure_account_v1(
      '22222222-2222-4222-8222-222222222222',
      50, 10000, 2, 2
    )
  $$),
  'ok',
  '10 ensure company2 budget account with a low daily ceiling'
);

create temporary table t_res on commit drop as
  select pg_temp.reserve_id(
    '11111111-1111-4111-8111-111111111111',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    'attempt-1',
    '00000000-0000-4000-8000-0000000000a1',
    'compose',
    'local_box',
    100,
    100
  ) as reservation_id;

select ok(
  (select reservation_id from t_res) ~ '^[0-9a-f-]{36}$',
  '11 reserve_v1 returns a reservation id'
);

select is(
  (select state from public.budget_reservations where id = (select reservation_id from t_res)::uuid),
  'reserved',
  '12 reservation row is reserved before reconcile'
);

select is(
  pg_temp.reserve_id(
    '11111111-1111-4111-8111-111111111111',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    'attempt-1',
    '00000000-0000-4000-8000-0000000000a1',
    'compose',
    'local_box',
    100,
    100
  ),
  (select reservation_id from t_res),
  '13 duplicate attempt_id is idempotent'
);

select is(
  pg_temp.as_ledger(format(
    $$ select budget_ledger.reconcile_v1(
         '11111111-1111-4111-8111-111111111111',
         'attempt-1',
         %L::uuid,
         'released',
         null
       ) $$,
    (select reservation_id from t_res)
  )),
  'ok',
  '14 unused reservation releases liability'
);

select is(
  (select state from public.budget_reservations where id = (select reservation_id from t_res)::uuid),
  'released',
  '15 released reservation is not still reserved'
);

select is(
  pg_temp.reserve_id(
    '22222222-2222-4222-8222-222222222222',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    'c2-a1',
    '00000000-0000-4000-8000-0000000000b1',
    'compose',
    'workers_ai',
    30,
    20
  ) ~ '^[0-9a-f-]{36}$',
  true,
  '16 company2 can reserve within its daily ceiling'
);

select is(
  pg_temp.reserve_id(
    '22222222-2222-4222-8222-222222222222',
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    'c2-a2',
    '00000000-0000-4000-8000-0000000000b1',
    'compose',
    'workers_ai',
    30,
    20
  ),
  'P0001',
  '17 company2 second reserve that would exceed the daily ceiling is refused'
);

select ok(
  (select day_reserved_units + day_settled_units
     from public.budget_accounts
    where organisation_id = '11111111-1111-4111-8111-111111111111') < 1000,
  '18 company1 account is not charged by company2 reservations'
);

-- ================================================================ 19-30 the limits this PR adds
-- (supervisor round 1 on #255, B1-B3). Every scenario runs on company1's account, which holds no open
-- reservation after test 14, and releases what it opened so the next one starts clean. Ceilings are
-- moved as the test owner: they are tenant policy, not something the ledger role may change.
create or replace function pg_temp.res(p_run text, p_attempt text, p_user uuid, p_units bigint)
returns text language sql as $$
  select pg_temp.reserve_id('11111111-1111-4111-8111-111111111111', p_run::uuid, p_attempt, p_user, 'compose', 'local_box', p_units, 0)
$$;
create or replace function pg_temp.rec(p_attempt text, p_outcome text, p_used bigint)
returns text language plpgsql as $$
declare
  v_id uuid;
begin
  select id into v_id from public.budget_reservations
   where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = p_attempt;
  return pg_temp.as_ledger(format(
    'select budget_ledger.reconcile_v1(%L::uuid, %L, %L::uuid, %L, %s)',
    '11111111-1111-4111-8111-111111111111', p_attempt, v_id, p_outcome, coalesce(p_used::text, 'null')));
end;
$$;
create or replace function pg_temp.acct() returns public.budget_accounts
language sql as $$ select * from public.budget_accounts where organisation_id = '11111111-1111-4111-8111-111111111111' $$;

-- Monthly ceiling: 250 + 100 fits the daily 1000 but not a monthly 300.
update public.budget_accounts set monthly_ceiling_units = 300 where organisation_id = '11111111-1111-4111-8111-111111111111';
select pg_temp.res('00000000-0000-4000-8000-00000000d001', 'm-1', null, 250) is not null as done;
select is(pg_temp.res('00000000-0000-4000-8000-00000000d002', 'm-2', null, 100), 'P0001',
  '19 a reserve within the daily ceiling but past the monthly ceiling is refused');
select pg_temp.rec('m-1', 'released', null) is not null as done;
update public.budget_accounts set monthly_ceiling_units = 10000 where organisation_id = '11111111-1111-4111-8111-111111111111';

-- Settled units count against the next reserve: 150 settled + 200 > a daily 300.
update public.budget_accounts set daily_ceiling_units = 300 where organisation_id = '11111111-1111-4111-8111-111111111111';
select pg_temp.res('00000000-0000-4000-8000-00000000d003', 's-1', null, 200) is not null as done;
select pg_temp.rec('s-1', 'settled', 150) is not null as done;
select is(((pg_temp.acct()).day_reserved_units, (pg_temp.acct()).day_settled_units)::text, '(0,150)',
  '20 settling moves the reservation''s max out of reserved and the used units into settled');
select is(pg_temp.res('00000000-0000-4000-8000-00000000d004', 's-2', null, 200), 'P0001',
  '21 used units count against the next reserve''s ceiling');
update public.budget_accounts set daily_ceiling_units = 1000 where organisation_id = '11111111-1111-4111-8111-111111111111';

-- Ambiguous with no reported usage keeps the full max billed (packet negative 2).
select pg_temp.res('00000000-0000-4000-8000-00000000d005', 'a-1', null, 200) is not null as done;
select pg_temp.rec('a-1', 'ambiguous', null) is not null as done;
select is((select (state, used_units)::text from public.budget_reservations
            where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = 'a-1'), '(ambiguous,200)',
  '22 an ambiguous attempt with no used units stays billed at its full max_units');
select is((pg_temp.acct()).day_settled_units, 350::bigint,
  '23 …and the account carries it as settled spend (150 + 200)');

-- concurrent_run_cap = 2: a third run is refused, a new attempt of an open run is admitted.
select pg_temp.res('00000000-0000-4000-8000-00000000c001', 'c-1', null, 2) is not null as done;
select pg_temp.res('00000000-0000-4000-8000-00000000c002', 'c-2', null, 2) is not null as done;
select is(pg_temp.res('00000000-0000-4000-8000-00000000c003', 'c-3', null, 2), 'P0001',
  '24 a third concurrent run is refused at concurrent_run_cap 2');
select ok(pg_temp.res('00000000-0000-4000-8000-00000000c001', 'c-1b', null, 2) ~ '^[0-9a-f-]{36}$',
  '25 a new attempt of an already-open run is admitted at the cap');
select pg_temp.rec('c-1', 'released', null) is not null as done;
select pg_temp.rec('c-1b', 'released', null) is not null as done;
select pg_temp.rec('c-2', 'released', null) is not null as done;

-- burst_per_user = 2: …a2's third open reservation is refused; another user is not affected.
update public.budget_accounts set concurrent_run_cap = 10 where organisation_id = '11111111-1111-4111-8111-111111111111';
select pg_temp.res('00000000-0000-4000-8000-00000000b001', 'b-1', '00000000-0000-4000-8000-0000000000a2', 2) is not null as done;
select pg_temp.res('00000000-0000-4000-8000-00000000b002', 'b-2', '00000000-0000-4000-8000-0000000000a2', 2) is not null as done;
select is(pg_temp.res('00000000-0000-4000-8000-00000000b003', 'b-3', '00000000-0000-4000-8000-0000000000a2', 2),
  'P0001', '26 a user''s third open reservation is refused at burst_per_user 2');
select ok(pg_temp.res('00000000-0000-4000-8000-00000000b004', 'b-4', '00000000-0000-4000-8000-0000000000a1', 2)
          ~ '^[0-9a-f-]{36}$',
  '27 …while another user of the same tenant can still reserve');
select pg_temp.rec('b-1', 'released', null) is not null as done;
select pg_temp.rec('b-2', 'released', null) is not null as done;
select pg_temp.rec('b-4', 'released', null) is not null as done;

-- Cross-period reconcile (B1). x-1 is booked "yesterday" (account and reservation day_key backdated),
-- y-1 is booked today after the rollover, then x-1 settles. Today's counters must be exactly y-1's
-- reservation: x-1 neither releases today's liability nor lands its spend in today.
select pg_temp.res('00000000-0000-4000-8000-00000000e001', 'x-1', null, 100) is not null as done;
update public.budget_accounts set day_key = day_key - 1 where organisation_id = '11111111-1111-4111-8111-111111111111';
update public.budget_reservations set day_key = day_key - 1
 where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = 'x-1';
select pg_temp.res('00000000-0000-4000-8000-00000000e002', 'y-1', null, 100) is not null as done;
select pg_temp.rec('x-1', 'settled', 80) is not null as done;
select is((pg_temp.acct()).day_reserved_units, 100::bigint,
  '28 settling yesterday''s reservation leaves today''s reserved units (y-1) untouched');
select is((pg_temp.acct()).day_settled_units, 0::bigint,
  '29 …and books none of its spend into today''s settled units');
select is((select (state, used_units)::text from public.budget_reservations
            where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = 'x-1'), '(settled,80)',
  '30 the reservation itself is settled with its reported usage');

-- 31-32 (T-313 PR-4): an ambiguous timeout's retry is a new attempt of the same run, and a repeated
-- ambiguous reconcile of the first attempt is idempotent. y-1 is still open; the ceilings have room.
create temporary table t_ambig on commit drop as
  select pg_temp.reserve_id(
    '11111111-1111-4111-8111-111111111111',
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
    'compose:timeout:1',
    null,
    'compose',
    'workers_ai',
    40,
    60
  ) as reservation_id;

select is(
  pg_temp.as_ledger(format(
    $$ select budget_ledger.reconcile_v1(
         '11111111-1111-4111-8111-111111111111',
         'compose:timeout:1',
         %L::uuid,
         'ambiguous',
         null
       ) $$,
    (select reservation_id from t_ambig)
  )),
  'ok',
  '31 ambiguous timeout keeps the first attempt billed'
);

select ok(
  (select state from public.budget_reservations
    where id = (select reservation_id from t_ambig)::uuid) = 'ambiguous'
  and (select used_units from public.budget_reservations
    where id = (select reservation_id from t_ambig)::uuid) = 100
  and pg_temp.reserve_id(
    '11111111-1111-4111-8111-111111111111',
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
    'compose:timeout:2',
    null,
    'compose',
    'claude',
    40,
    60
  ) ~ '^[0-9a-f-]{36}$'
  and pg_temp.as_ledger(format(
    $$ select budget_ledger.reconcile_v1(
         '11111111-1111-4111-8111-111111111111',
         'compose:timeout:1',
         %L::uuid,
         'ambiguous',
         null
       ) $$,
    (select reservation_id from t_ambig)
  )) = 'ok'
  and (select used_units from public.budget_reservations
    where id = (select reservation_id from t_ambig)::uuid) = 100,
  '32 retry books a new attempt; duplicate ambiguous reconcile does not double-book'
);

-- 33-35 (T-313 PR-5): the keys that stop double-booking. A duplicate reserve_v1 delivery for a known
-- (organisation_id, attempt_id) returns the first reservation and books nothing new; the live stage key of
-- the ingestion outbox is ingestion_jobs' unnamed unique key, so a duplicate delivery of the same stage
-- raises unique_violation. The assertion matches SQLSTATE plus the violated key's column list, read from
-- pg_constraint through the constraint name the error reports, so the test never hard-codes a name.
create temporary table t_dup_before on commit drop as
  select (pg_temp.acct()).day_reserved_units as reserved,
         (select count(*) from public.budget_reservations
           where organisation_id = '11111111-1111-4111-8111-111111111111') as rows_n;

select ok(
  pg_temp.reserve_id(
    '11111111-1111-4111-8111-111111111111',
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
    'compose:timeout:2',
    null,
    'compose',
    'claude',
    40,
    60
  ) = (select id::text from public.budget_reservations
        where organisation_id = '11111111-1111-4111-8111-111111111111'
          and attempt_id = 'compose:timeout:2'),
  '33 a duplicate reserve_v1 for a known attempt returns the first reservation id'
);

select ok(
  (pg_temp.acct()).day_reserved_units = (select reserved from t_dup_before)
  and (select count(*) from public.budget_reservations
        where organisation_id = '11111111-1111-4111-8111-111111111111') = (select rows_n from t_dup_before),
  '34 …and books no new liability and no new reservation row'
);

create or replace function pg_temp.dup_job() returns text
language plpgsql as $$
declare
  v_con text;
begin
  insert into public.ingestion_jobs (
    organisation_id, source_version_id, stage, executor, status, data_class, parser_generation, index_generation
  ) values (
    '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000001',
    'index', 'cloud_worker', 'queued', 'public', 'v-t313', 1);
  return 'ok';
exception when others then
  get stacked diagnostics v_con = constraint_name;
  return sqlstate || ':' || coalesce((
    select string_agg(a.attname, ',' order by k.ord)
      from pg_constraint c
      cross join lateral unnest(c.conkey) with ordinality as k(attnum, ord)
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
     where c.conrelid = 'public.ingestion_jobs'::regclass
       and c.contype = 'u'
       and c.conname = v_con), '?');
end;
$$;
select is(pg_temp.dup_job() || ',' || pg_temp.dup_job(),
  'ok,23505:organisation_id,source_version_id,stage,parser_generation,index_generation',
  '35 a duplicate delivery of the same ingestion stage key raises unique_violation on that column list');

-- 36-41 (#255 N4): a tenant that is not `active` opens no new liability. reserve_v1 reads
-- organisations.status only (the tenant stop, T-304), never a lifecycle switch. Existing liability
-- still closes: a replay of a booked attempt returns its id and books nothing, and reconcile settles.
-- y-1 is still open from test 28 (cases 33-35 above do not touch it). The counters are snapshotted
-- before the suspension. Company1 is active through 33-35, so their replay runs on the fast path.
create temporary table t_before_suspend on commit drop as
  select (pg_temp.acct()).day_reserved_units as day_reserved,
         (pg_temp.acct()).month_reserved_units as month_reserved,
         (select count(*) from public.budget_reservations
           where organisation_id = '11111111-1111-4111-8111-111111111111') as n_rows;
update public.organisations set status = 'suspended' where id = '11111111-1111-4111-8111-111111111111';

select is(pg_temp.res('00000000-0000-4000-8000-00000000f001', 'z-1', null, 10), '55000',
  '36 a suspended tenant cannot open a new reservation (55000, not a ceiling P0001)');
select ok(
  (pg_temp.acct()).day_reserved_units = (select day_reserved from t_before_suspend)
  and (pg_temp.acct()).month_reserved_units = (select month_reserved from t_before_suspend)
  and (select count(*) from public.budget_reservations
        where organisation_id = '11111111-1111-4111-8111-111111111111') = (select n_rows from t_before_suspend),
  '37 …and the refusal books nothing: no row, no reserved units');
select is(pg_temp.res('00000000-0000-4000-8000-00000000e002', 'y-1', null, 100),
  (select id::text from public.budget_reservations
    where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = 'y-1'),
  '38 a replay of an attempt booked before the suspension still returns its reservation id');
select is(pg_temp.rec('y-1', 'settled', 60), 'ok',
  '39 reconcile still runs for a reservation opened before the suspension');
select is((select (state, used_units)::text from public.budget_reservations
            where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = 'y-1'),
  '(settled,60)',
  '40 …and settles it with its reported usage, so existing liability closes');

update public.organisations set status = 'provisioning' where id = '11111111-1111-4111-8111-111111111111';
select is(pg_temp.res('00000000-0000-4000-8000-00000000f002', 'z-2', null, 10), '55000',
  '41 a tenant that is not yet active (provisioning) cannot open a reservation either');

-- The file is one transaction that rolls back only at the end, so put company1 back to `active` here:
-- a case added below must not depend on running after the suspension cases.
update public.organisations set status = 'active' where id = '11111111-1111-4111-8111-111111111111';

-- 42 pins existing fail-closed behaviour: an organisation id with no organisations row has a null
-- status, which is distinct from 'active', so reserve_v1 refuses with 55000 before it looks for a
-- budget account (that lookup would raise P0001).
select is(
  pg_temp.reserve_id(
    '99999999-9999-4999-8999-999999999999',
    '00000000-0000-4000-8000-00000000f003',
    'z-3',
    null,
    'compose',
    'local_box',
    5,
    5
  ),
  '55000',
  '42 an organisation id with no organisations row cannot open a reservation (55000, not P0001)'
);

-- 43-51 (packet negative: "another tenant or a suspended membership reads no budget ... row").
-- The budget half only: the run audit tables do not exist yet. The migration revokes every table
-- privilege from anon and authenticated (20261124120000_budget_reserve.sql), so a direct read is
-- refused outright with 42501, never answered with an empty set. Both companies hold an account and
-- company1 holds reservations by now (tests 9-40), so a read that got through would return rows.
select is(has_table_privilege('authenticated', 'public.budget_accounts', 'select'), false,
  '43 authenticated has no SELECT on budget_accounts');
select is(has_table_privilege('anon', 'public.budget_accounts', 'select'), false,
  '44 anon has no SELECT on budget_accounts');
select is(has_table_privilege('authenticated', 'public.budget_reservations', 'select'), false,
  '45 authenticated has no SELECT on budget_reservations');
select is(has_table_privilege('anon', 'public.budget_reservations', 'select'), false,
  '46 anon has no SELECT on budget_reservations');

-- The read runs with the privileges of the role under test and reports a refusal as its SQLSTATE
-- (the 010 pattern). Capture tables are created by the role that fills them; the assertions run as
-- the test owner.
create function pg_temp.try_count(p_table regclass) returns text
language plpgsql security invoker as $fn$
declare
  v_n bigint;
begin
  execute format('select count(*) from %s', p_table) into v_n;
  return v_n::text;
exception when others then
  return sqlstate::text;
end;
$fn$;

set local role authenticated;
create temp table t_budget_reads (case_name text, result text);
reset role;

-- Another tenant: the Company2 owner (an active member of company2 only).
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_budget_reads values
  ('c2_accounts', pg_temp.try_count('public.budget_accounts')),
  ('c2_reservations', pg_temp.try_count('public.budget_reservations'));
reset role;

select is((select result from t_budget_reads where case_name = 'c2_accounts'), '42501',
  '47 a company2 member cannot read budget_accounts (company1''s account included)');
select is((select result from t_budget_reads where case_name = 'c2_reservations'), '42501',
  '48 a company2 member cannot read budget_reservations (company1''s reservations included)');

-- A suspended membership: suspend Company1 Field (a2, active in the seed) for these reads only.
update public.organisation_memberships set status = 'suspended'
 where organisation_id = '11111111-1111-4111-8111-111111111111'
   and user_id = '00000000-0000-4000-8000-0000000000a2';
select is((select status from public.organisation_memberships
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and user_id = '00000000-0000-4000-8000-0000000000a2'), 'suspended',
  '49 (fixture) a2''s company1 membership is suspended for tests 50-51');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_budget_reads values
  ('suspended_accounts', pg_temp.try_count('public.budget_accounts')),
  ('suspended_reservations', pg_temp.try_count('public.budget_reservations'));
reset role;

select is((select result from t_budget_reads where case_name = 'suspended_accounts'), '42501',
  '50 a suspended company1 membership cannot read its own tenant''s budget_accounts');
select is((select result from t_budget_reads where case_name = 'suspended_reservations'), '42501',
  '51 a suspended company1 membership cannot read its own tenant''s budget_reservations');

-- Put a2 back to `active` (as company1 is above), so a case added below does not inherit the suspension.
update public.organisation_memberships set status = 'active'
 where organisation_id = '11111111-1111-4111-8111-111111111111'
   and user_id = '00000000-0000-4000-8000-0000000000a2';

-- 52-66 (#605 ruling): reserve_v1 settles the tenant's `reserved` rows older than 10 minutes as
-- ambiguous, and refuses a replay of an attempt that is already closed. now() is the transaction's, so a
-- row is made old by moving its created_at. compose:timeout:2 (test 32) is the one row company1 still
-- holds open: release it, leaving day (0,160) and month (0,590) as (reserved, settled). Company2's c2-a1
-- (test 16, 50 units) is made stale too and must stay as it is through every company1 reserve below.
select pg_temp.rec('compose:timeout:2', 'released', null) is not null as done;
update public.budget_reservations set created_at = now() - interval '11 minutes'
 where organisation_id = '22222222-2222-4222-8222-222222222222' and attempt_id = 'c2-a1';

-- Run cap: two open runs at a cap of 2, first 9 minutes old, then 11.
update public.budget_accounts set concurrent_run_cap = 2 where organisation_id = '11111111-1111-4111-8111-111111111111';
select pg_temp.res('00000000-0000-4000-8000-00000000f101', 'st-1', null, 10) is not null as done;
select pg_temp.res('00000000-0000-4000-8000-00000000f102', 'st-2', null, 10) is not null as done;
update public.budget_reservations set created_at = now() - interval '9 minutes'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id in ('st-1', 'st-2');
select is(pg_temp.res('00000000-0000-4000-8000-00000000f103', 'st-3', null, 5), 'P0001',
  '52 rows 9 minutes old still count toward the run cap');
update public.budget_reservations set created_at = now() - interval '11 minutes'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id in ('st-1', 'st-2');
select ok(pg_temp.res('00000000-0000-4000-8000-00000000f103', 'st-3', null, 5) ~ '^[0-9a-f-]{36}$',
  '53 rows older than 10 minutes stop counting toward the run cap');
select is((select count(*) from public.budget_reservations
            where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id in ('st-1', 'st-2')
              and state = 'ambiguous' and used_units = max_units and reconciled_at is not null), 2::bigint,
  '54 a stale row is settled as ambiguous, billed at its full max_units');
select is(((pg_temp.acct()).day_reserved_units, (pg_temp.acct()).day_settled_units,
           (pg_temp.acct()).month_reserved_units, (pg_temp.acct()).month_settled_units)::text, '(5,180,5,610)',
  '55 …and exactly its units move from reserved to settled, for the day and the month');
select pg_temp.rec('st-3', 'released', null) is not null as done;
update public.budget_accounts set concurrent_run_cap = 10 where organisation_id = '11111111-1111-4111-8111-111111111111';

-- Burst limit: a2 holds two open rows at burst_per_user 2.
select pg_temp.res('00000000-0000-4000-8000-00000000f201', 'u-1', '00000000-0000-4000-8000-0000000000a2', 10) is not null as done;
select pg_temp.res('00000000-0000-4000-8000-00000000f202', 'u-2', '00000000-0000-4000-8000-0000000000a2', 10) is not null as done;
update public.budget_reservations set created_at = now() - interval '9 minutes'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id in ('u-1', 'u-2');
select is(pg_temp.res('00000000-0000-4000-8000-00000000f203', 'u-3', '00000000-0000-4000-8000-0000000000a2', 10),
  'P0001', '56 rows 9 minutes old still count toward the burst limit');
update public.budget_reservations set created_at = now() - interval '11 minutes'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id in ('u-1', 'u-2');
select ok(pg_temp.res('00000000-0000-4000-8000-00000000f203', 'u-3', '00000000-0000-4000-8000-0000000000a2', 10)
          ~ '^[0-9a-f-]{36}$',
  '57 rows older than 10 minutes stop counting toward the burst limit');
select pg_temp.rec('u-3', 'released', null) is not null as done;

-- Cross-period: p-1 is booked on a past day of the current month, p-2 in a past month. The account
-- keeps today's keys, so any change to a counter of another period would show.
select pg_temp.res('00000000-0000-4000-8000-00000000f301', 'p-1', null, 30) is not null as done;
select pg_temp.res('00000000-0000-4000-8000-00000000f302', 'p-2', null, 40) is not null as done;
update public.budget_reservations set created_at = now() - interval '11 minutes', day_key = day_key - 1
 where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = 'p-1';
update public.budget_reservations
   set created_at = now() - interval '11 minutes', day_key = date '2000-01-15', month_key = '2000-01'
 where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = 'p-2';
select pg_temp.res('00000000-0000-4000-8000-00000000f303', 'q-1', null, 5) is not null as done;
select is((select string_agg((attempt_id, state, used_units)::text, ' ' order by attempt_id)
             from public.budget_reservations
            where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id in ('p-1', 'p-2')),
  '(p-1,ambiguous,30) (p-2,ambiguous,40)',
  '58 stale rows booked in a past period are settled too');
select is(((pg_temp.acct()).day_reserved_units, (pg_temp.acct()).day_settled_units,
           (pg_temp.acct()).month_reserved_units, (pg_temp.acct()).month_settled_units)::text, '(75,200,45,660)',
  '59 …changing no current-day counter, and month counters only for the row of the current month (p-1)');

-- A late reconcile of a row the ledger settled itself is a no-op.
select is(pg_temp.rec('p-1', 'settled', 5), 'ok', '60 a late reconcile of a stale-settled row succeeds');
select ok(
  (select (state, used_units)::text from public.budget_reservations
    where organisation_id = '11111111-1111-4111-8111-111111111111' and attempt_id = 'p-1') = '(ambiguous,30)'
  and ((pg_temp.acct()).day_reserved_units, (pg_temp.acct()).day_settled_units,
       (pg_temp.acct()).month_reserved_units, (pg_temp.acct()).month_settled_units)::text = '(75,200,45,660)',
  '61 …and changes neither the row nor the account');

-- A closed attempt is spent: a replay is refused (23505), in every closed state.
create temporary table t_before_replay on commit drop as
  select pg_temp.acct() as acct,
         (select count(*) from public.budget_reservations
           where organisation_id = '11111111-1111-4111-8111-111111111111') as n_rows;
select is(pg_temp.res('00000000-0000-4000-8000-00000000e002', 'y-1', null, 100), '23505',
  '62 a replay of a settled attempt is refused');
select is(pg_temp.res('00000000-0000-4000-8000-00000000f301', 'p-1', null, 30), '23505',
  '63 a replay of an ambiguous attempt is refused');
select is(pg_temp.res('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'attempt-1', null, 200), '23505',
  '64 a replay of a released attempt is refused');
select ok(
  (select acct from t_before_replay)::text = (pg_temp.acct())::text
  and (select count(*) from public.budget_reservations
        where organisation_id = '11111111-1111-4111-8111-111111111111') = (select n_rows from t_before_replay),
  '65 …and the refused replays book nothing: no row, no counter');

select is(
  (select (r.state, r.used_units, a.day_reserved_units, a.day_settled_units,
           a.month_reserved_units, a.month_settled_units)::text
     from public.budget_reservations r
     join public.budget_accounts a on a.organisation_id = r.organisation_id
    where r.organisation_id = '22222222-2222-4222-8222-222222222222' and r.attempt_id = 'c2-a1'),
  '(reserved,,50,0,50,0)',
  '66 another tenant''s stale row and account are untouched');

select * from finish();
rollback;
