-- T-213 / #938 (b): an answer completed beside a class raise, in two real sessions. pgTAP slot `166`.
--
-- What one session cannot show (`165` has the rest). Both orders have to wait on the collection:
--   * the raise is first: the completion waits, and then stores the raised class (tests 3 and 4);
--   * the completion is first: the raise waits, so it starts its updates after the answer is stored (test 5).
-- Without `for share` in chat_complete_run_v1 neither waits, and the answer keeps the old class.
--
-- dblink sessions, as 145 uses. Evidence and run audit rows cannot be deleted, so every answer stays in a
-- transaction that is rolled back. Only two synthetic collections, with one document each, are committed, and
-- they are deleted again.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(6);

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
      v_collections uuid[] := array['a9380000-0000-4000-8000-000000000001', 'a9380000-0000-4000-8000-000000000002']::uuid[];
      v_versions uuid[] := array(select id from public.source_versions where collection_id = any (v_collections));
    begin
      delete from public.knowledge_reclass_audits where collection_id = any (v_collections);
      delete from public.outbox_events where aggregate_id = any (v_versions);
      delete from public.source_versions where id = any (v_versions);
      delete from public.knowledge_sources where collection_id = any (v_collections);
      delete from public.knowledge_collections where id = any (v_collections);
    end
    $d$
  $q$)
$$;

create function pg_temp.raise_sql(p_n integer) returns text
language sql as $$
  select format($q$
    select case when public.review_reclass_v1('11111111-1111-4111-8111-111111111111', %L, 'internal') is not null
                then 'raised' end
  $q$, 'a9380000-0000-4000-8000-00000000000' || p_n)
$$;

-- An answer that cites document n.
create function pg_temp.answer(p_n integer) returns jsonb
language sql as $$
  select jsonb_build_object(
    'status', 'answered', 'expertVersions', '["synthetic-expert-v1"]'::jsonb, 'corpusGenerations', '[1]'::jsonb,
    'asOf', '2026-12-25T00:00:00Z', 'summary', 'Synthetic answer.', 'dataClass', 'public',
    'claims', jsonb_build_array(jsonb_build_object(
      'id', 'claim-1', 'text', 'Synthetic claim.', 'type', 'source_fact', 'authority', 'company_procedure',
      'verificationStatus', 'supported', 'limitations', '[]'::jsonb,
      'evidence', jsonb_build_array(jsonb_build_object(
        'kind', 'chunk', 'sourceVersionId', 'd9380000-0000-4000-8000-00000000000' || p_n, 'chunkId', 'chunk-1',
        'span', jsonb_build_object('startChar', 0, 'endChar', 9), 'quotedText', 'Synthetic')))),
    'unknowns', '[]'::jsonb, 'conflicts', '[]'::jsonb, 'truncation', '[]'::jsonb)
$$;

-- A started run of member a4 with its audit commit, up to the completion. The rest of the transaction acts as a4.
create function pg_temp.start_sql(p_n integer) returns text
language sql as $$
  select format($q$
    do $d$
    declare
      v_org constant uuid := '11111111-1111-4111-8111-111111111111';
      v_conversation constant uuid := 'b9380000-0000-4000-8000-00000000000%1$s';
      v_run constant uuid := 'c9380000-0000-4000-8000-00000000000%1$s';
      v_question uuid;
    begin
      perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
      perform public.chat_ensure_conversation_v2(v_org, v_conversation, 'uav-doc-expert', null);
      v_question := public.chat_append_user_message_v1(v_org, v_conversation, 'c166-%1$s', 'Synthetic question.', 'public');
      perform public.chat_start_run_v1(v_org, v_run, v_conversation, 'idem-166-%1$s', 'uav-doc-expert', v_question, 'public');
      perform run_audit.append_attempt_v1(v_org, v_run, v_run::text || ':1:compose', 'local_box', 1, 'small', 'answered',
        'open-weights-alpha', '7', 40, 60, 'settled', now());
      perform run_audit.commit_run_v1(v_org, v_run, null, 'uav-doc-expert', array['synthetic-expert-v1'], array[1], 1,
        'public', 'answered', %2$L::jsonb, '7', null, null, null, '{}');
    end
    $d$
  $q$, p_n, pg_temp.answer(p_n))
$$;

create function pg_temp.complete_sql(p_n integer) returns text
language sql as $$
  select format($q$
    select public.chat_complete_run_v2('11111111-1111-4111-8111-111111111111', %L, %L::jsonb, null, null, null) ->> 'dataClass'
  $q$, 'c9380000-0000-4000-8000-00000000000' || p_n, pg_temp.answer(p_n))
$$;

-- ---------------------------------------------------------------- 1-2 two sessions, two public collections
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
    insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class)
      select ('a9380000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             'raise-answer-race-' || n, 'uav-compliance', 'Raise answer race ' || n || ' (synthetic)', 'public'
        from generate_series(1, 2) n;
    insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
      select ('e9380000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('a9380000-0000-4000-8000-00000000000' || n)::uuid, 'upload', 'raise-answer-race-' || n,
             '00000000-0000-4000-8000-0000000000a1'
        from generate_series(1, 2) n;
    insert into public.source_versions (
      id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
      content_hash, object_ref, state, parser_generation)
      select ('d9380000-0000-4000-8000-00000000000' || n)::uuid, '11111111-1111-4111-8111-111111111111',
             ('e9380000-0000-4000-8000-00000000000' || n)::uuid, ('a9380000-0000-4000-8000-00000000000' || n)::uuid,
             1, '00000000-0000-4000-8000-0000000000a1', 'public', repeat('938' || n, 16),
             'knowledge/raise-answer-race/' || n || '.pdf', 'published', 'v1'
        from generate_series(1, 2) n;
  end
  $d$
$q$);
select is(pg_temp.obs('fixtures'), 'DO', '2 two public collections stand ready, each with one published document');

-- ---------------------------------------------------------------- 3-4 the raise is first
insert into t_obs select 'r-begin-w1', pg_temp.link_exec('w1', 'begin');
insert into t_obs select 'r-start', pg_temp.link_exec('w1', pg_temp.start_sql(1));
insert into t_obs select 'r-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'r-raise', pg_temp.link_text('ctl', pg_temp.raise_sql(1));
insert into t_obs select 'r-send', pg_temp.link_send('w1', pg_temp.complete_sql(1));
insert into t_obs select 'r-wait', pg_temp.wait_blocked();
insert into t_obs select 'r-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'r-result', pg_temp.link_result('w1');
insert into t_obs select 'r-rollback', pg_temp.link_exec('w1', 'rollback');

select is(concat_ws(' ', pg_temp.obs('r-start'), pg_temp.obs('r-raise'), pg_temp.obs('r-send'), pg_temp.obs('r-wait'),
                    pg_temp.obs('r-commit')),
  'DO raised sent waiting COMMIT', '3 an answer that cites a collection in the middle of a raise waits for the raise');
select is(pg_temp.obs('r-result'), 'internal', '4 and is then stored with the raised class');

-- ---------------------------------------------------------------- 5 the completion is first
insert into t_obs select 'c-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'c-start', pg_temp.link_exec('ctl', pg_temp.start_sql(2));
insert into t_obs select 'c-complete', pg_temp.link_text('ctl', pg_temp.complete_sql(2));
insert into t_obs select 'c-send', pg_temp.link_send('w1', pg_temp.raise_sql(2));
insert into t_obs select 'c-wait', pg_temp.wait_blocked();
insert into t_obs select 'c-rollback', pg_temp.link_exec('ctl', 'rollback');
insert into t_obs select 'c-result', pg_temp.link_result('w1');

select is(concat_ws(' ', pg_temp.obs('c-start'), pg_temp.obs('c-complete'), pg_temp.obs('c-send'), pg_temp.obs('c-wait'),
                    pg_temp.obs('c-rollback'), pg_temp.obs('c-result')),
  'DO public sent waiting ROLLBACK raised', '5 a raise waits for an answer that is being stored from its collection');

-- ---------------------------------------------------------------- 6 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.knowledge_collections
                                           where key like 'raise-answer-race-%'),
  'DO 0', '6 the synthetic collections and their documents are deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select * from finish();
rollback;
