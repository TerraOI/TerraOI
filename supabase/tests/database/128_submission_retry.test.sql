-- T-302b / #835: a retried knowledge submission (ADR-0020). Slot 128 (COORDINATION.md §6b).
-- submit_employee_knowledge_v1 takes an optional p_retry_id. The same retry id from the same
-- organisation and author returns the submission already stored; the same retry id from another
-- organisation or another author is that caller's own key and never names someone else's submission.
-- A retry id reused with a different save is refused and changes nothing (ADR-0020, proposed).
--
-- Concurrency uses dblink sessions, as 097 does. The concurrent section commits its rows through the
-- links and deletes them again at the end.

begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(36);

-- ---------------------------------------------------------------- helpers
create temporary table t_obs (k text primary key, v text) on commit drop;
grant select, insert, update on t_obs to authenticated;

create function pg_temp.obs(p_key text) returns text
language sql as $$ select v from pg_temp.t_obs where k = p_key $$;

-- The submit's answer: the submission id, or the SQLSTATE and DETAIL of a refusal.
create function pg_temp.try_submit(
  p_organisation_id uuid,
  p_collection_id uuid,
  p_text text,
  p_retry_id uuid,
  p_context_class text default 'public'
) returns text
language plpgsql security invoker as $fn$
declare
  v_detail text;
begin
  begin
    return public.submit_employee_knowledge_v1(
      p_organisation_id => p_organisation_id,
      p_collection_id => p_collection_id,
      p_kind => 'note',
      p_proposed_text => p_text,
      p_context_data_class => p_context_class,
      p_cited_source_version_ids => '{}'::uuid[],
      p_agent_run_id => null,
      p_review_by => null,
      p_retry_id => p_retry_id
    )::text;
  exception when others then
    get stacked diagnostics v_detail = pg_exception_detail;
    return sqlstate::text || case when coalesce(v_detail, '') = '' then '' else ':' || v_detail end;
  end;
end;
$fn$;

create function pg_temp.try_legacy_submit(p_organisation_id uuid, p_collection_id uuid, p_text text)
returns text
language plpgsql security invoker as $fn$
begin
  begin
    return public.submit_employee_knowledge_v1(
      p_organisation_id, p_collection_id, 'note', p_text, 'public', '{}'::uuid[], null, null
    )::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- ---------------------------------------------------------------- 1-6 shape and grants
select has_column('public', 'knowledge_submissions', 'retry_id',
  '1 knowledge_submissions stores the retry id (#835)');
select has_column('public', 'knowledge_submissions', 'retry_request_digest',
  '2 knowledge_submissions stores the digest of the save that retry id names');
select ok((select count(*) = 1 from pg_indexes
            where schemaname = 'public' and tablename = 'knowledge_submissions'
              and indexname = 'knowledge_submissions_retry_key'
              and indexdef like 'CREATE UNIQUE INDEX%(organisation_id, author_user_id, retry_id) WHERE (retry_id IS NOT NULL)'),
  '3 one retry id per organisation and author');
select has_function('public', 'submit_employee_knowledge_v1',
  array['uuid', 'uuid', 'text', 'text', 'text', 'uuid[]', 'uuid', 'timestamptz', 'uuid'],
  '4 submit_employee_knowledge_v1 takes p_organisation_id first and p_retry_id last');
select ok(to_regprocedure('public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz)') is null
          and (select count(*) = 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'public' and p.proname = 'submit_employee_knowledge_v1'),
  '5 the old eight-argument submit is gone, so no second submit signature lingers');
select ok(has_function_privilege('authenticated',
            'public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz, uuid)', 'execute')
          and not has_function_privilege('anon',
            'public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz, uuid)', 'execute'),
  '6 authenticated may submit with a retry id and anon may not');

-- ---------------------------------------------------------------- 7-9 the same save sent twice
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_obs select 'first', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
  'Synthetic retry note.', 'a8350000-0000-4000-8000-000000000001');
insert into t_obs select 'second', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
  'Synthetic retry note.', 'a8350000-0000-4000-8000-000000000001');
reset role;

select ok(pg_temp.obs('first') ~ '^[0-9a-f-]{36}$',
  '7 a save with a retry id is stored');
select is(pg_temp.obs('second'), pg_temp.obs('first'),
  '8 the same save sent again with the same retry id returns the same submission id');
select is((select count(*)::int from public.knowledge_submissions
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and author_user_id = '00000000-0000-4000-8000-0000000000a1'
              and retry_id = 'a8350000-0000-4000-8000-000000000001'),
  1, '9 the same save sent twice leaves one submission');

-- ---------------------------------------------------------------- 10-13 a different save under the same retry id
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_obs select 'mismatch-text', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
  'A different synthetic note.', 'a8350000-0000-4000-8000-000000000001');
insert into t_obs select 'mismatch-class', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
  'Synthetic retry note.', 'a8350000-0000-4000-8000-000000000001', 'internal');
reset role;

select is(pg_temp.obs('mismatch-text'), '22023:retry_id_reused',
  '10 the same retry id with a different note is refused');
select is(pg_temp.obs('mismatch-class'), '22023:retry_id_reused',
  '11 the same retry id with a different context class is refused');
select is((select proposed_text from public.knowledge_submissions
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and author_user_id = '00000000-0000-4000-8000-0000000000a1'
              and retry_id = 'a8350000-0000-4000-8000-000000000001'),
  'Synthetic retry note.',
  '12 the refused reuse did not overwrite the stored submission');
select is((select count(*)::int from public.knowledge_submissions
            where retry_id = 'a8350000-0000-4000-8000-000000000001'),
  1, '13 the refused reuse created no second submission');

-- ---------------------------------------------------------------- 14-16 another author, another tenant
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_obs select 'other-author', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
  'Synthetic retry note.', 'a8350000-0000-4000-8000-000000000001');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_obs select 'other-tenant', pg_temp.try_submit(
  '22222222-2222-4222-8222-222222222222', '52000000-0000-4000-8000-000000000001',
  'Synthetic retry note.', 'a8350000-0000-4000-8000-000000000001');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_obs select 'multi-a', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
  'Synthetic multi note.', 'a8350000-0000-4000-8000-000000000002');
insert into t_obs select 'multi-b', pg_temp.try_submit(
  '22222222-2222-4222-8222-222222222222', '52000000-0000-4000-8000-000000000001',
  'Synthetic multi note.', 'a8350000-0000-4000-8000-000000000002');
reset role;

select ok(pg_temp.obs('other-author') ~ '^[0-9a-f-]{36}$'
          and pg_temp.obs('other-author') <> pg_temp.obs('first')
          and (select author_user_id = '00000000-0000-4000-8000-0000000000a2'
                 from public.knowledge_submissions where id::text = pg_temp.obs('other-author')),
  '14 another author sending the same retry id gets their own submission, never the first author''s');
select ok(pg_temp.obs('other-tenant') ~ '^[0-9a-f-]{36}$'
          and pg_temp.obs('other-tenant') <> pg_temp.obs('first')
          and (select organisation_id = '22222222-2222-4222-8222-222222222222'
                      and author_user_id = '00000000-0000-4000-8000-0000000000b1'
                 from public.knowledge_submissions where id::text = pg_temp.obs('other-tenant')),
  '15 another tenant sending the same retry id gets its own submission');
select ok(pg_temp.obs('multi-a') ~ '^[0-9a-f-]{36}$'
          and pg_temp.obs('multi-b') ~ '^[0-9a-f-]{36}$'
          and pg_temp.obs('multi-a') <> pg_temp.obs('multi-b')
          and (select organisation_id = '22222222-2222-4222-8222-222222222222'
                 from public.knowledge_submissions where id::text = pg_temp.obs('multi-b')),
  '16 a member of two tenants sending one retry id in both gets one submission in each tenant');

-- ---------------------------------------------------------------- 17-19 deliberate second note, legacy callers, deactivated
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_obs select 'different-note', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
  'A second deliberate note.', 'a8350000-0000-4000-8000-000000000003');
insert into t_obs select 'legacy-1', pg_temp.try_legacy_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'Legacy note.');
insert into t_obs select 'legacy-2', pg_temp.try_legacy_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'Legacy note.');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_obs select 'deactivated', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
  'Synthetic retry note.', 'a8350000-0000-4000-8000-000000000001');
reset role;

select ok(pg_temp.obs('different-note') ~ '^[0-9a-f-]{36}$'
          and pg_temp.obs('different-note') <> pg_temp.obs('first'),
  '17 a different note from the same answer, with its own retry id, is accepted as a new submission');
select ok(pg_temp.obs('legacy-1') ~ '^[0-9a-f-]{36}$'
          and pg_temp.obs('legacy-2') ~ '^[0-9a-f-]{36}$'
          and pg_temp.obs('legacy-1') <> pg_temp.obs('legacy-2'),
  '18 a save with no retry id keeps the old behaviour: each call is a new submission');
select is(pg_temp.obs('deactivated'), '28000',
  '19 a deactivated member cannot use a retry id');

-- ---------------------------------------------------------------- 20-24 two saves at the same time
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
  select r into v from extensions.dblink_get_result(p_conn, false) as t(r text);
  perform 1 from extensions.dblink_get_result(p_conn, false) as t(r text);
  return coalesce(v, 'no result');
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.wait_blocked(p_waiter integer, p_holder integer) returns text
language plpgsql as $$
declare
  v_deadline timestamptz := clock_timestamp() + interval '20 seconds';
begin
  loop
    if p_holder = any (pg_blocking_pids(p_waiter)) then
      return 'waiting';
    end if;
    if clock_timestamp() > v_deadline then
      return 'timeout';
    end if;
    perform pg_sleep(0.05);
  end loop;
end;
$$;

create function pg_temp.pid(p_conn text) returns integer
language sql as $$
  select case when v ~ '^[0-9]+$' then v::integer else -1 end from pg_temp.t_obs where k = 'pid-' || p_conn
$$;

insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select is(pg_temp.obs('open'), 'ok ok',
  '20 two separate database sessions are open');

insert into t_obs select 'preclean', pg_temp.link_exec('ctl', $q$
  delete from public.knowledge_submissions where retry_id = 'a8350000-0000-4000-8000-0000000000ff'
$q$);

insert into t_obs
  select 'setup-' || c,
         pg_temp.link_exec(c, 'set statement_timeout = ''60s''') || '/' ||
         pg_temp.link_text(c, $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', false)$q$) || '/' ||
         pg_temp.link_exec(c, $q$
           create function pg_temp.try_race() returns text language plpgsql as $f$
           begin
             return public.submit_employee_knowledge_v1(
               p_organisation_id => '11111111-1111-4111-8111-111111111111',
               p_collection_id => '51000000-0000-4000-8000-000000000001',
               p_kind => 'note',
               p_proposed_text => 'Synthetic concurrent note.',
               p_context_data_class => 'public',
               p_retry_id => 'a8350000-0000-4000-8000-0000000000ff'
             )::text;
           exception when others then
             return sqlstate::text;
           end;
           $f$
         $q$)
    from unnest(array['ctl', 'w1']) as c;

select is(pg_temp.obs('setup-ctl') || ' ' || pg_temp.obs('setup-w1'),
  'SET/00000000-0000-4000-8000-0000000000a1/CREATE FUNCTION SET/00000000-0000-4000-8000-0000000000a1/CREATE FUNCTION',
  '21 both sessions act as the same author and can call the submit');

insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text')
    from unnest(array['ctl', 'w1']) as c;

insert into t_obs select 'race-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'race-a', pg_temp.link_text('ctl', 'select pg_temp.try_race()');
insert into t_obs select 'race-send', pg_temp.link_send('w1', 'select pg_temp.try_race()');
insert into t_obs select 'race-wait', pg_temp.wait_blocked(pg_temp.pid('w1'), pg_temp.pid('ctl'));
insert into t_obs select 'race-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'race-b', pg_temp.link_result('w1');

select is(pg_temp.obs('race-send') || ' ' || pg_temp.obs('race-wait'), 'sent waiting',
  '22 a second save with the same retry id, sent while the first is uncommitted, waits on the first');
select ok(pg_temp.obs('race-a') ~ '^[0-9a-f-]{36}$' and pg_temp.obs('race-b') = pg_temp.obs('race-a'),
  '23 two saves at the same time with the same retry id return the same submission id');
select is((select count(*)::int from public.knowledge_submissions
            where retry_id = 'a8350000-0000-4000-8000-0000000000ff'),
  1, '24 two saves at the same time with the same retry id leave one submission');

insert into t_obs select 'cleanup', pg_temp.link_exec('ctl', $q$
  delete from public.knowledge_submissions where retry_id = 'a8350000-0000-4000-8000-0000000000ff'
$q$);

select ok(pg_temp.obs('cleanup') like 'DELETE%',
  '25 the committed concurrent submission is deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

-- ---------------------------------------------------------------- 26-29 the retry id stays, and a retry survives an audience change
reset role;
select throws_ok(
  $$ update public.knowledge_submissions
        set retry_id = 'a8350000-0000-4000-8000-0000000000ee'
      where retry_id = 'a8350000-0000-4000-8000-000000000001' $$,
  '23514',
  null,
  '26 a stored retry id cannot be changed');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_obs select 'site-first', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000002',
  'Synthetic Site A retry note.', 'a8350000-0000-4000-8000-0000000000a1', 'internal');
reset role;
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001'
   and user_id = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_obs select 'site-fresh', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000002',
  'A fresh Site A note.', 'a8350000-0000-4000-8000-0000000000a2', 'internal');
insert into t_obs select 'site-retry', pg_temp.try_submit(
  '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000002',
  'Synthetic Site A retry note.', 'a8350000-0000-4000-8000-0000000000a1', 'internal');
reset role;
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1');

select ok(pg_temp.obs('site-first') ~ '^[0-9a-f-]{36}$',
  '27 a Site A save with a retry id is stored while the author is in the project');
select is(pg_temp.obs('site-fresh'), '42501',
  '28 a fresh save is refused after the author leaves the audience');
select is(pg_temp.obs('site-retry'), pg_temp.obs('site-first'),
  '29 the same retry still returns the stored submission after the audience changed');

-- ---------------------------------------------------------------- 30-36 every argument is part of the save
-- One stored save, then the same retry id with one argument changed at a time.
create function pg_temp.vary(
  p_collection_id uuid default '51000000-0000-4000-8000-000000000001',
  p_kind text default 'note',
  p_cited uuid[] default '{}'::uuid[],
  p_run uuid default null,
  p_review_by timestamptz default null
) returns text
language plpgsql security invoker as $fn$
declare
  v_detail text;
begin
  return public.submit_employee_knowledge_v1(
    p_organisation_id => '11111111-1111-4111-8111-111111111111', p_collection_id => p_collection_id,
    p_kind => p_kind, p_proposed_text => 'Synthetic varied note.', p_context_data_class => 'public',
    p_cited_source_version_ids => p_cited, p_agent_run_id => p_run, p_review_by => p_review_by,
    p_retry_id => 'a8350000-0000-4000-8000-000000000030')::text;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlstate::text || ':' || coalesce(v_detail, '');
end;
$fn$;
grant execute on function pg_temp.vary(uuid, text, uuid[], uuid, timestamptz) to authenticated;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_obs select 'vary-first', pg_temp.vary();
insert into t_obs select 'vary-same', pg_temp.vary();
insert into t_obs select 'vary-collection', pg_temp.vary(p_collection_id => '51000000-0000-4000-8000-000000000002');
insert into t_obs select 'vary-kind', pg_temp.vary(p_kind => 'correction');
insert into t_obs select 'vary-cited', pg_temp.vary(p_cited => array['71000000-0000-4000-8000-000000000001']::uuid[]);
insert into t_obs select 'vary-run', pg_temp.vary(p_run => 'a8350000-0000-4000-8000-0000000000b1');
insert into t_obs select 'vary-review-by', pg_temp.vary(p_review_by => '2027-06-01T00:00:00Z');
reset role;

select ok(pg_temp.obs('vary-first') ~ '^[0-9a-f-]{36}$' and pg_temp.obs('vary-same') = pg_temp.obs('vary-first'),
  '30 control: the unchanged save returns the stored submission');
select is(pg_temp.obs('vary-collection'), '22023:retry_id_reused', '31 the same retry id with another collection is refused');
select is(pg_temp.obs('vary-kind'), '22023:retry_id_reused', '32 the same retry id with another kind is refused');
select is(pg_temp.obs('vary-cited'), '22023:retry_id_reused', '33 the same retry id with other cited versions is refused');
select is(pg_temp.obs('vary-run'), '22023:retry_id_reused', '34 the same retry id with another run is refused');
select is(pg_temp.obs('vary-review-by'), '22023:retry_id_reused', '35 the same retry id with another review date is refused');
select is((select count(*)::int from public.knowledge_submissions
            where retry_id = 'a8350000-0000-4000-8000-000000000030'),
  1, '36 none of the refused saves stored a second submission');

select * from finish();
rollback;
