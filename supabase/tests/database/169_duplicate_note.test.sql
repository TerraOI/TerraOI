-- T-302 / #683 (owner decision, 2026-12-23): approving a note whose text is already in the collection. A live
-- copy refuses the approval with its own reason, and a dead copy does not block it. Slot 169.
--
-- Tests 1-5 use two dblink sessions, with the helpers of 141, and run before this session writes anything. The
-- links commit one synthetic collection and two notes, and delete them again. Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(19);

-- ---------------------------------------------------------------- 1-5 two approvals at once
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
  v_detail text;
begin
  select r into v from extensions.dblink_get_result(p_conn, true) as t(r text);
  perform 1 from extensions.dblink_get_result(p_conn, true) as t(r text);
  return coalesce(v, 'no result');
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  v_error := 'error ' || concat_ws('|', sqlstate, v_detail, sqlerrm);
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
      v_collection constant uuid := 'a6830000-0000-4000-8000-000000000001';
      v_versions uuid[] := array(select id from public.source_versions where collection_id = v_collection);
    begin
      delete from public.knowledge_submissions where collection_id = v_collection;
      delete from public.outbox_events where aggregate_id = any (v_versions);
      delete from public.source_versions where id = any (v_versions);
      delete from public.knowledge_sources where collection_id = v_collection;
      delete from public.knowledge_collections where id = v_collection;
    end
    $d$
  $q$)
$$;

create function pg_temp.approve_sql(p_note text) returns text
language sql as $$
  select format($q$
    select public.review_knowledge_submission_v1('11111111-1111-4111-8111-111111111111', %L, 'approve')::text
  $q$, p_note)
$$;

insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('open'), 'ok ok', '1 two separate database sessions are open');

insert into t_obs
  select 'setup-' || c, pg_temp.link_exec(c, 'set statement_timeout = ''60s''')
    from unnest(array['ctl', 'w1']) as c;
insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text')
    from unnest(array['ctl', 'w1']) as c;
insert into t_obs select 'preclean', pg_temp.clean();
insert into t_obs select 'fixtures', pg_temp.link_exec('ctl', $q$
  insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class) values
    ('a6830000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
     'duplicate-note-race', 'uav-compliance', 'Duplicate note race (synthetic)', 'public')
$q$);
insert into t_obs select 'author', pg_temp.link_text('ctl',
  $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', false)$q$);
insert into t_obs select 'note-' || n, pg_temp.link_text('ctl', $q$
  select public.submit_employee_knowledge_v1(
    '11111111-1111-4111-8111-111111111111', 'a6830000-0000-4000-8000-000000000001', 'note',
    'Synthetic duplicate note race.', 'public')::text
$q$) from generate_series(1, 2) as n;
insert into t_obs
  select 'reviewer-' || c, pg_temp.link_text(c,
           $q$select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', false)$q$)
    from unnest(array['ctl', 'w1']) as c;

insert into t_obs select 'begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'first', pg_temp.link_text('ctl', pg_temp.approve_sql(pg_temp.obs('note-1')));
insert into t_obs select 'send', pg_temp.link_send('w1', pg_temp.approve_sql(pg_temp.obs('note-2')));
insert into t_obs select 'wait', pg_temp.wait_blocked();
insert into t_obs select 'commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'second', pg_temp.link_result('w1');

select ok(pg_temp.obs('note-1') ~ '^[0-9a-f-]{36}$' and pg_temp.obs('first') = pg_temp.obs('note-1')
          and concat_ws(' ', pg_temp.obs('send'), pg_temp.obs('wait'), pg_temp.obs('commit')) = 'sent waiting COMMIT',
  '2 the first approval stores the note, and the approval of the same text waits for it');
select is(pg_temp.obs('second'), 'error 22023|identical_note|an identical note is already in this collection',
  '3 the second is then refused with the reason for a live duplicate');
select is((select concat_ws(' ',
                    (select count(*) from public.knowledge_sources s where s.collection_id = c.id),
                    (select count(*) from public.source_versions v where v.collection_id = c.id),
                    (select state from public.knowledge_submissions n where n.id::text = pg_temp.obs('note-1')),
                    (select state from public.knowledge_submissions n where n.id::text = pg_temp.obs('note-2')))
             from public.knowledge_collections c where c.id = 'a6830000-0000-4000-8000-000000000001'),
  '1 1 approved submitted', '4 one source and one version are stored, and the second note stays open');

insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean') || ' ' || (select count(*)::text from public.knowledge_collections
                                           where key = 'duplicate-note-race'),
  'DO 0', '5 the synthetic collection and the notes are deleted again');
insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

-- ---------------------------------------------------------------- fixtures for one session
-- Seed people: a1 tenant admin (may review), in Site A. a2 contributor, not in Site A, made a reviewer here.
-- a4 plain member: the author.
create temporary table fx (name text primary key, id uuid not null) on commit drop;
create function pg_temp.fx(p_name text) returns uuid
language sql stable as $$ select id from pg_temp.fx where name = p_name $$;

insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000683', '11111111-1111-4111-8111-111111111111', 'reviewer-683', 'Knowledge reviewer 683');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000683', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000683'
  from public.organisation_memberships m
 where m.user_id = '00000000-0000-4000-8000-0000000000a2'
   and m.organisation_id = '11111111-1111-4111-8111-111111111111';
insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class) values
  ('e6830000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'notes-683',
   'uav-compliance', null, 'Notes 683 (synthetic)', 'public'),
  ('e6830000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'other-683',
   'uav-compliance', null, 'Other notes 683 (synthetic)', 'public');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind) values
  ('e6830000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111',
   'e6830000-0000-4000-8000-000000000002', 'upload');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, body_text)
values ('e6830000-0000-4000-8000-000000000021', '11111111-1111-4111-8111-111111111111',
        'e6830000-0000-4000-8000-000000000011', 'e6830000-0000-4000-8000-000000000002', 1,
        '00000000-0000-4000-8000-0000000000a1', 'public', repeat('6830', 16), 'knowledge/683/cited.pdf',
        'published', 'v1', 'Synthetic 683 cited document.');

-- One note by a4. Notes with the same text are duplicates of each other.
create function pg_temp.note(p_name text, p_text text, p_cited uuid[] default '{}',
                             p_collection uuid default 'e6830000-0000-4000-8000-000000000001') returns void
language plpgsql as $fn$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  insert into pg_temp.fx (name, id) values (p_name, public.submit_employee_knowledge_v1(
    '11111111-1111-4111-8111-111111111111', p_collection, 'note', 'Synthetic 683 ' || p_text || '.', 'public',
    p_cited, null, null));
end;
$fn$;

-- The review as "ok", or its sqlstate, DETAIL and message.
create function pg_temp.review(p_user text, p_name text, p_decision text default 'approve') returns text
language plpgsql as $fn$
declare
  v_note uuid := pg_temp.fx(p_name);
  v_detail text;
  v_answer text := 'ok';
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    perform public.review_knowledge_submission_v1(
      '11111111-1111-4111-8111-111111111111', v_note, p_decision, 'Synthetic 683 reason.');
  exception when others then
    get stacked diagnostics v_detail = pg_exception_detail;
    v_answer := concat_ws('|', sqlstate, nullif(v_detail, ''), sqlerrm);
  end;
  reset role;
  return v_answer;
end;
$fn$;

-- What a review left behind: the note's decision, then all sources, versions and events there are.
create function pg_temp.decision(p_name text) returns text
language sql volatile as $$
  select concat_ws(' ', state, coalesce(reviewer_user_id::text, '-'), coalesce(reviewed_at::text, '-'),
                   coalesce(source_id::text, '-'), coalesce(source_version_id::text, '-'))
    from public.knowledge_submissions where id = pg_temp.fx(p_name)
$$;
create function pg_temp.totals() returns text
language sql volatile as $$
  select concat_ws(' ', (select count(*) from public.knowledge_sources),
                   (select count(*) from public.source_versions), (select count(*) from public.outbox_events))
$$;
create temporary table t_totals (v text) on commit drop;

-- ---------------------------------------------------------------- 6-11 a live copy
do $$ begin
  for n in 1..3 loop perform pg_temp.note('live-' || n, 'live'); end loop;
  perform pg_temp.note('elsewhere', 'live', '{}', 'e6830000-0000-4000-8000-000000000002');
end $$;
select is(pg_temp.review('a1', 'live-1'), 'ok', '6 the first note is approved');
insert into t_totals select pg_temp.totals();
select is(pg_temp.review('a1', 'live-2'), '22023|identical_note|an identical note is already in this collection',
  '7 a second note with the same text is refused, with its own reason in DETAIL');
select is(pg_temp.decision('live-2') || ' | ' || pg_temp.totals(),
  'submitted - - - - | ' || (select v from t_totals),
  '8 it stays open and undecided, and no source, version or event is added');
select is(pg_temp.review('a1', 'live-2', 'reject'), 'ok', '9 it can then be rejected');
create function pg_temp.withdraw(p_name text) returns text
language plpgsql as $fn$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  perform public.withdraw_knowledge_submission_v1('11111111-1111-4111-8111-111111111111', pg_temp.fx(p_name));
  return pg_temp.review('a1', p_name) || ' ' || (select state from public.knowledge_submissions where id = pg_temp.fx(p_name));
end;
$fn$;
select is(pg_temp.review('a1', 'live-3') || ' ' || pg_temp.withdraw('live-3'),
  '22023|identical_note|an identical note is already in this collection '
  || '22023|submission is no longer awaiting review withdrawn',
  '10 or withdrawn by its author, and a decided note gives the general answer without that reason');
select is(pg_temp.review('a1', 'elsewhere'), 'ok', '11 the same text is approved into another collection');

-- ---------------------------------------------------------------- 12-14 every state of the first copy
create temporary table t_state (state text primary key, answer text) on commit drop;
do $$
declare
  v_state text;
begin
  foreach v_state in array array['received', 'validating', 'extracting', 'indexing', 'awaiting_review', 'published',
                                 'superseded', 'revoked', 'deleting', 'deleted', 'failed', 'quarantined'] loop
    perform pg_temp.note(v_state || '-1', v_state), pg_temp.note(v_state || '-2', v_state);
    if pg_temp.review('a1', v_state || '-1') <> 'ok' then
      raise exception 'fixture: the first % note was not approved', v_state;
    end if;
    update public.source_versions set state = v_state
     where id = (select source_version_id from public.knowledge_submissions where id = pg_temp.fx(v_state || '-1'));
    insert into t_state values (v_state, split_part(pg_temp.review('a1', v_state || '-2'), '|', 2));
  end loop;
end $$;
select is((select string_agg(state, ' ' order by state) from t_state where answer = 'identical_note'),
  'awaiting_review extracting indexing published received superseded validating',
  '12 a copy that is live, in any of its states, refuses the approval');
select is((select string_agg(state, ' ' order by state) from t_state where answer = ''),
  'deleted deleting failed quarantined revoked',
  '13 the same text is approved once the first copy is revoked, being deleted, deleted, failed or quarantined');
select is((select string_agg(concat_ws(' ', old.state, new.state), ', ' order by old.state)
             from t_state t
             join public.knowledge_submissions s1 on s1.id = pg_temp.fx(t.state || '-1')
             join public.source_versions old on old.id = s1.source_version_id
             join public.knowledge_submissions s2 on s2.id = pg_temp.fx(t.state || '-2')
             join public.source_versions new on new.id = s2.source_version_id and new.source_id <> old.source_id),
  'deleted received, deleting received, failed received, quarantined received, revoked received',
  '14 the new note is a new source, and the dead copy stays as it was');

-- ---------------------------------------------------------------- 15-16 another unique violation
-- The source of an approved note is named after the submission. Here a source with that name exists already, and
-- so does a live copy of the text. The clash on the name comes first, so it decides the answer.
do $$ begin
  perform pg_temp.note('taken-copy', 'taken'), pg_temp.note('taken', 'taken');
  if pg_temp.review('a1', 'taken-copy') <> 'ok' then raise exception 'fixture: the copy was not approved'; end if;
end $$;
insert into public.knowledge_sources (organisation_id, collection_id, kind, external_id) values
  ('11111111-1111-4111-8111-111111111111', 'e6830000-0000-4000-8000-000000000001', 'note',
   'knowledge_submission/' || pg_temp.fx('taken'));
update t_totals set v = pg_temp.totals();
select is(pg_temp.review('a1', 'taken'), '22023|the submission could not be approved',
  '15 a clash on another unique key gives the general error, with no reason and no word of a duplicate');
select is(pg_temp.decision('taken') || ' | ' || pg_temp.totals(),
  'submitted - - - - | ' || (select v from t_totals), '16 that note stays open too, and nothing is added');

-- ---------------------------------------------------------------- 17-19 a copy the reviewer may not read
-- The approved note cites a document that is then limited to Site A, so a2 cannot read the note any more (#938).
do $$ begin
  perform pg_temp.note('hidden-1', 'hidden', array['e6830000-0000-4000-8000-000000000021'::uuid]);
  perform pg_temp.note('hidden-2', 'hidden');
end $$;
select is(pg_temp.review('a1', 'hidden-1'), 'ok', '17 a note that cites a document is approved');
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', 'e6830000-0000-4000-8000-000000000011',
   '41000000-0000-4000-8000-000000000001');
select is(pg_temp.review('a2', 'hidden-2'), '22023|the submission could not be approved',
  '18 a reviewer who cannot read that copy gets the general error, the same as in 15');
select is(pg_temp.review('a1', 'hidden-2'), '22023|identical_note|an identical note is already in this collection',
  '19 a reviewer who can read it is told about the duplicate');

select * from finish();
rollback;
