-- T-302 / #938 (a): an approved note is found, shown or cited only while the reader can read every version it
-- cites, and while the note's class is no lower than theirs. Slot 142 (COORDINATION.md §6b).
-- Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(29);

create extension if not exists dblink with schema extensions;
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


select pg_temp.link_open('stats');
create temp table marks (at timestamptz) on commit drop;
create function pg_temp.say(p text) returns void language plpgsql as $$ begin raise warning 'PROBE d_vacuum_chain0 %', p; end $$;
create function pg_temp.phase(p text) returns void language plpgsql as $$ begin
  perform pg_temp.say('PHASE ' || p || ' ms ' || coalesce(round(extract(epoch from clock_timestamp() - (select max(at) from marks))::numeric * 1000)::text, 'start')); insert into marks values (clock_timestamp()); end $$;
create function pg_temp.vac(p text) returns void language plpgsql as $$ begin
  perform extensions.dblink_exec('stats', p || ' public.knowledge_submissions');
  perform extensions.dblink_exec('stats', p || ' public.source_versions');
  perform extensions.dblink_exec('stats', p || ' public.knowledge_sources');
  perform extensions.dblink_exec('stats', p || ' public.knowledge_chunks');
  perform extensions.dblink_exec('stats', p || ' public.knowledge_collections');
  perform extensions.dblink_exec('stats', p || ' public.source_acl_bindings');
  perform extensions.dblink_exec('stats', p || ' public.organisation_memberships');
  perform pg_temp.say('did ' || p); exception when others then perform pg_temp.say('vac failed ' || sqlerrm); end $$;
create function pg_temp.stats() returns void language plpgsql as $$ begin
  perform pg_temp.say('STATS ' || (select string_agg(relname || ' ' || relpages || '/' || reltuples || '/' || pg_relation_size(oid) / 8192, ', ' order by relname) from pg_class where relnamespace = 'public'::regnamespace and relname = any ('{knowledge_submissions,source_versions,knowledge_sources,knowledge_chunks,knowledge_collections,source_acl_bindings,organisation_memberships}'))); end $$;
create function pg_temp.path(p text, p_sql text, p_role boolean default true) returns void language plpgsql as $$ declare a timestamptz := clock_timestamp(); l text; begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a2', true); perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  if p_role then set local role authenticated; end if;
  if p_sql like 'explain%' then for l in execute p_sql loop raise warning 'PROBE d_vacuum_chain0 % | %', p, left(l, 230); end loop; else execute p_sql; end if;
  reset role; perform pg_temp.say('PATH ' || p || ' ms ' || round(extract(epoch from clock_timestamp() - a)::numeric * 1000));
exception when query_canceled then perform pg_temp.say('PATH ' || p || ' CANCELLED'); end $$;
grant execute on function pg_temp.path(text, text, boolean) to authenticated;

select pg_temp.stats(); select pg_temp.phase('begin');

create temporary table fx (name text primary key, submission_id uuid, source_id uuid, version_id uuid, chunk_id uuid,
                                  object_ref text)
  on commit drop;
grant select on fx to authenticated;

-- What the caller gets of one note or document, by every read path. `all` is every one of them, `-` is none.
create function pg_temp.seen(p_name text) returns text
language plpgsql volatile security invoker as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_fx pg_temp.fx%rowtype;
  v_seen text := '';
begin
  select * into v_fx from pg_temp.fx where name = p_name;
  if exists (select 1 from public.search_corpus_v1(c_org, array['uav-compliance'], null, null, p_name,
                                                   null, null, null, null, 25) r
              where r.o_source_version_id = v_fx.version_id) then
    v_seen := v_seen || ' search';
  end if;
  if exists (select 1 from public.cite_source_object_v1(c_org, v_fx.chunk_id)) then v_seen := v_seen || ' cite'; end if;
  if exists (select 1 from public.knowledge_sources where id = v_fx.source_id) then v_seen := v_seen || ' source'; end if;
  if exists (select 1 from public.source_versions where id = v_fx.version_id) then v_seen := v_seen || ' version'; end if;
  if exists (select 1 from public.knowledge_chunks where id = v_fx.chunk_id) then v_seen := v_seen || ' passage'; end if;
  if public.source_version_is_readable(v_fx.version_id) then v_seen := v_seen || ' predicate'; end if;
  perform public.clear_tenant_scope();
  if public.user_may_read_knowledge_object(v_fx.object_ref) then v_seen := v_seen || ' object'; end if;
  return case v_seen when ' search cite source version passage predicate object' then 'all' when '' then '-'
              else btrim(v_seen) end;
end;
$fn$;
create function pg_temp.seen_by(p_user text, p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  v_out := pg_temp.seen(p_name);
  reset role;
  return v_out;
exception when insufficient_privilege or invalid_authorization_specification then
  return sqlstate;
end;
$fn$;

-- A published document with one passage, in a tenant-wide collection.
create function pg_temp.document(p_name text, p_collection uuid) returns void
language plpgsql as $fn$
declare
  v_source uuid := gen_random_uuid();
  v_version uuid := gen_random_uuid();
  v_chunk uuid := gen_random_uuid();
  v_class text := (select data_class from public.knowledge_collections where id = p_collection);
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
  values (v_source, '11111111-1111-4111-8111-111111111111', p_collection, 'upload');
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                      data_class, content_hash, object_ref, state, published_at, parser_generation,
                                      body_text)
  values (v_version, '11111111-1111-4111-8111-111111111111', v_source, p_collection, 1,
          '00000000-0000-4000-8000-0000000000a1', v_class, encode(extensions.digest(p_name, 'sha256'), 'hex'),
          'knowledge/938/' || v_source || '.pdf', 'published', now(), 'v1', 'Synthetic 938 document.');
  insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  values (v_chunk, '11111111-1111-4111-8111-111111111111', v_version, 0, '{"page": 1}',
          'Synthetic kestrelnine document ' || p_name || '.', v_class);
  insert into fx values (p_name, null, v_source, v_version, v_chunk, 'knowledge/938/' || v_source || '.pdf');
end;
$fn$;

-- A note submitted by a4 and approved by a1 through the RPCs, then indexed and published by the owner.
create function pg_temp.note(p_name text, p_cited text[],
                             p_collection uuid default '51000000-0000-4000-8000-000000000001') returns void
language plpgsql as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_cited uuid[] := (select coalesce(array_agg(f.version_id), '{}') from pg_temp.fx f where f.name = any (p_cited));
  v_submission uuid;
  v_chunk uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  set local role authenticated;
  v_submission := public.submit_employee_knowledge_v1(c_org, p_collection, 'note',
    'Synthetic kestrelnine note ' || p_name || '.', 'public', v_cited, null, null);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform public.review_knowledge_submission_v1(c_org, v_submission, 'approve', null);
  reset role;
  insert into fx select p_name, s.id, s.source_id, s.source_version_id, v_chunk, v.object_ref
    from public.knowledge_submissions s join public.source_versions v on v.id = s.source_version_id where s.id = v_submission;
  insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select v_chunk, c_org, v.id, 0, '{"page": 1}', v.body_text, v.data_class
    from public.source_versions v join fx f on f.version_id = v.id where f.name = p_name;
  update public.source_versions set state = 'published', published_at = now()
   where id = (select version_id from fx where name = p_name);
end;
$fn$;

-- Seed people: a1 tenant admin, may review, in Site A. a2 contributor, not in Site A. a4 member in Site A, the
-- author of every note. 51..01 is tenant-wide and public. d7 holds sources whose class is raised below.
insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class) values
  ('e9380000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'raised-938',
   'uav-compliance', null, 'Raised later 938 (synthetic)', 'public'),
  ('e9380000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'notes-938',
   'uav-compliance', null, 'Notes 938 (synthetic)', 'public');
do $$
begin
  perform pg_temp.document(n, '51000000-0000-4000-8000-000000000001')
     from unnest(array['limited', 'revoked-version', 'revoked-source', 'superseded', 'kept']) as n;
  perform pg_temp.document('raised', 'e9380000-0000-4000-8000-000000000001');
  perform pg_temp.note('plain', '{}');
  perform pg_temp.note('cites-kept', '{kept}');
  perform pg_temp.note('cites-limited', '{kept,limited}');
  perform pg_temp.note('cites-revoked-version', '{kept,revoked-version}');
  perform pg_temp.note('cites-revoked-source', '{revoked-source}');
  perform pg_temp.note('cites-superseded', '{superseded}');
  perform pg_temp.note('cites-raised', '{raised}', 'e9380000-0000-4000-8000-000000000002');
  perform pg_temp.note('cites-raised-note', '{cites-raised}');
  -- A note that cites a note, so the revoked document is two steps away.
  perform pg_temp.note('cites-the-note', '{cites-revoked-version}');
end;
$$;

-- A stored answer of a4 that cites the note, not the document behind it.
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('938a0000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '00000000-0000-4000-8000-0000000000a4', 'uav-doc-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key,
                               status, data_class, policy_revision, answer_status, answer_json, completed_at) values
  ('938b0000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '938a0000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'idem-938-1', 'uav-doc-expert',
   'answered', 'public', 1, 'answered', '{"summary":"Synthetic answer.","claims":[],"unknowns":[]}', now());
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id,
                                       span_start_char, span_end_char, quoted_text,
                                       data_class)
select '11111111-1111-4111-8111-111111111111', '938b0000-0000-4000-8000-000000000001', 'claim-1', 'chunk',
       f.version_id, f.chunk_id::text, 0, 9, 'Synthetic', 'public'
  from fx f where f.name = 'cites-revoked-version';
create function pg_temp.answer_withheld() returns boolean
language plpgsql volatile as $fn$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  return public.chat_run_answer_withheld('938b0000-0000-4000-8000-000000000001');
end;
$fn$;

-- ---------------------------------------------------------------- 1-3 while every source is readable
select is((select string_agg(f.name || ' ' || pg_temp.seen_by('a2', f.name), ', ' order by f.name)
             from fx f where f.submission_id is not null),
  'cites-kept all, cites-limited all, cites-raised all, cites-raised-note all, cites-revoked-source all, cites-revoked-version all, '
  || 'cites-superseded all, cites-the-note all, plain all',
  '1 a member finds, reads and cites every note while its sources are readable');
select is(pg_temp.seen_by('b1', 'plain'), '28000', '2 another tenant''s member is refused before any of it');
select is(pg_temp.answer_withheld(), false, '3 an answer that cites the note is shown');

-- ---------------------------------------------------------------- 4-6 a source limited to a project
insert into public.source_acl_bindings (organisation_id, source_id, project_id)
select '11111111-1111-4111-8111-111111111111', f.source_id, '41000000-0000-4000-8000-000000000001'
  from fx f where f.name = 'limited';
select is(pg_temp.seen_by('a2', 'cites-limited'), '-',
  '4 a member outside the project no longer gets the note by any path');
select is(pg_temp.seen_by('a4', 'cites-limited'), 'all', '5 a member of the project still does');
select is(pg_temp.seen_by('a2', 'cites-kept') || ' ' || pg_temp.seen_by('a2', 'kept'), 'all all',
  '6 the other source of that note, and another note that cites it, are untouched');

-- ---------------------------------------------------------------- 7-13 a revoked source
update public.source_versions set state = 'revoked'
 where id = (select version_id from fx where name = 'revoked-version');
select is(pg_temp.seen_by('a2', 'cites-revoked-version') || ' ' || pg_temp.seen_by('a1', 'cites-revoked-version'),
  '- -', '7 a note is hidden once a cited version is revoked, from a reviewer too');
select is(pg_temp.seen_by('a1', 'cites-the-note'), '-', '8 and so is a note that cites that note');
select is(pg_temp.answer_withheld(), true, '9 an answer that cites the note is withheld');
create function pg_temp.revoke_as_reviewer(p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_source uuid := (select source_id from pg_temp.fx where name = p_name);
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  perform public.revoke_source_v1('11111111-1111-4111-8111-111111111111', v_source, 'Synthetic 938 reason.');
  reset role;
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$fn$;
select is(pg_temp.revoke_as_reviewer('revoked-source') || ' ' || pg_temp.seen_by('a2', 'cites-revoked-source'),
  'ok -', '10 revoking the whole source through the RPC hides its note in the same way');
create function pg_temp.cite_in_new_note(p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_version uuid := (select version_id from pg_temp.fx where name = p_name);
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  set local role authenticated;
  perform public.submit_employee_knowledge_v1('11111111-1111-4111-8111-111111111111',
    '51000000-0000-4000-8000-000000000001', 'note', 'Synthetic 938 new note on ' || p_name || '.', 'public',
    array[v_version], null, null);
  reset role;
  return 'ok';
exception when others then
  return sqlstate;
end;
$fn$;
select is(pg_temp.cite_in_new_note('cites-kept') || ' ' || pg_temp.cite_in_new_note('cites-revoked-version'),
  'ok 42501', '11 a hidden note cannot be cited in a new one');
select is(pg_temp.revoke_as_reviewer('cites-revoked-version'), 'ok', '12 a reviewer can still revoke a hidden note');
select is((select state || ' ' || body_text from public.source_versions
            where id = (select version_id from fx where name = 'cites-the-note')),
  'published Synthetic kestrelnine note cites-the-note.', '13 hiding a note rewrites nothing');

-- ---------------------------------------------------------------- 14-17 a source raised above its note
create function pg_temp.raise_class(p_collection uuid) returns text
language plpgsql volatile as $fn$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  perform public.review_reclass_v1('11111111-1111-4111-8111-111111111111', p_collection, 'internal');
  reset role;
  return 'ok';
end;
$fn$;
select is(pg_temp.raise_class('e9380000-0000-4000-8000-000000000001'), 'ok', '14 the source is raised to internal');
select is(pg_temp.seen_by('a2', 'cites-raised') || ' ' || pg_temp.seen_by('a2', 'raised'), '- all',
  '15 the note, still public, is hidden from a member who can read the raised source');
select is(pg_temp.seen_by('a2', 'cites-raised-note'), '-', '15a and so is a note that cites that note');
select is(pg_temp.raise_class('e9380000-0000-4000-8000-000000000002'), 'ok', '16 the note''s collection is raised too');
select is(pg_temp.seen_by('a2', 'cites-raised'), 'all', '17 and the note is found again at the higher class');
select is(pg_temp.seen_by('a2', 'cites-raised-note'), '-', '17a but not the public note that cites it');

-- ---------------------------------------------------------------- 18-20 what does not hide a note
update public.source_versions set state = 'superseded'
 where id = (select version_id from fx where name = 'superseded');
select is(pg_temp.seen_by('a2', 'cites-superseded'), 'all', '18 a superseded source does not hide its note');
select is(pg_temp.revoke_as_reviewer('superseded') || ' ' || pg_temp.seen_by('a2', 'cites-superseded'), 'ok -',
  '18a until that source is revoked, which leaves the version superseded');
select is(pg_temp.seen_by('a2', 'plain'), 'all', '19 a note that cites nothing is always shown to its audience');
create function pg_temp.own_text(p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_id uuid := (select submission_id from pg_temp.fx where name = p_name);
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  set local role authenticated;
  perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  select proposed_text into v_out from public.knowledge_submissions where id = v_id;
  reset role;
  return v_out;
end;
$fn$;
select is(pg_temp.own_text('cites-the-note'), 'Synthetic kestrelnine note cites-the-note.',
  '20 the author still sees their own submission of a hidden note (ADR-0017 decision 7)');

-- ---------------------------------------------------------------- 21-22 many notes that cite each other
-- Each of 24 notes cites all the earlier ones. A check that walks every path visits 2^23 of them.
select pg_temp.phase('tests 1-20');
select pg_temp.vac('vacuum (analyze)');
do $$
declare
  v_names text[] := '{kept}'; a timestamptz; v_ms numeric[] := '{}'; v_all timestamptz := clock_timestamp();
begin
  for i in 1..24 loop
    a := clock_timestamp(); perform pg_temp.note('chain-' || i, v_names); v_ms := v_ms || round(extract(epoch from clock_timestamp() - a)::numeric * 1000);
    v_names := v_names || ('chain-' || i);
    if 'chain0' = 'chain' || i then perform pg_temp.vac('vacuum (analyze)'); end if;
    if clock_timestamp() - v_all > interval '60 s' then perform pg_temp.say('CHAIN stopped ' || v_ms::text); raise exception 'chain too slow'; end if;
  end loop;
  perform pg_temp.say('CHAIN total ' || (select sum(x) from unnest(v_ms) x) || ' ' || v_ms::text);
end;
$$;
select pg_temp.phase('chain');
select pg_temp.stats();
set local statement_timeout = '40s';
select pg_temp.path('search', $q$select count(*) from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance'], null, null, 'chain-24', null, null, null, null, 25)$q$, true);
select pg_temp.path('cite', $q$select count(*) from public.cite_source_object_v1('11111111-1111-4111-8111-111111111111', (select chunk_id from pg_temp.fx where name = 'chain-24'))$q$, true);
select pg_temp.path('version', $q$select 1 from public.source_versions where id = (select version_id from pg_temp.fx where name = 'chain-24')$q$, true);
select pg_temp.path('passage', $q$select 1 from public.knowledge_chunks where id = (select chunk_id from pg_temp.fx where name = 'chain-24')$q$, true);
select pg_temp.path('predicate', $q$select public.source_version_is_readable((select version_id from pg_temp.fx where name = 'chain-24'))$q$, true);
select pg_temp.path('check-x5', $q$select public.approved_note_is_readable('11111111-1111-4111-8111-111111111111', (select source_id from pg_temp.fx where name = 'chain-24')) from generate_series(1, 5)$q$, false);
prepare chk(uuid, uuid) as with recursive note (cited_ids, note_class) as (
      select n.cited_source_version_ids, v.data_class
        from (select * from public.knowledge_submissions where source_id = $2 offset 0) n
       cross join lateral (
         select sv.organisation_id, sv.data_class from public.source_versions sv
          where sv.id = n.source_version_id offset 0
       ) v
       where n.organisation_id = $1
         and v.organisation_id = $1
    ), cited (version_id, note_class) as (
      select c.id, note.note_class
        from note
       cross join lateral unnest(note.cited_ids) as c(id)
      union
      select c.id, v.data_class
        from cited
       cross join lateral (
         select sv.organisation_id, sv.source_id, sv.data_class from public.source_versions sv
          where sv.id = cited.version_id offset 0
       ) v
       cross join lateral (
         select ks.organisation_id, ks.cited_source_version_ids from public.knowledge_submissions ks
          where ks.source_id = v.source_id offset 0
       ) n
       cross join lateral unnest(n.cited_source_version_ids) as c(id)
       where v.organisation_id = $1
         and n.organisation_id = $1
    )
    select exists (select 1 from note)
       and not exists (
             select 1
               from cited
               left join lateral (
                 select sv.organisation_id, sv.source_id, sv.state, sv.data_class
                   from public.source_versions sv where sv.id = cited.version_id offset 0
               ) v on true
               left join lateral (
                 select ks.organisation_id, ks.lifecycle_state,
                        ks.kind = 'note' and coalesce(ks.external_id like 'knowledge\_submission/%', false) as is_note
                   from public.knowledge_sources ks where ks.id = v.source_id offset 0
               ) s on true
              where not coalesce(
                      v.organisation_id = $1
                      and s.organisation_id = $1
                      and v.state not in ('revoked', 'deleting', 'deleted')
                      and s.lifecycle_state = 'active'
                      and public.data_class_rank(v.data_class) <= public.data_class_rank(cited.note_class)
                      and (not s.is_note or exists (
                            select 1 from public.knowledge_submissions n where n.source_id = v.source_id))
                      and public.source_audience_allows($1, v.source_id), false)
           );
set local plan_cache_mode = force_generic_plan;
do $d$ begin perform pg_temp.path('CHK', format('explain (analyze, timing off) execute chk(%L, %L)', '11111111-1111-4111-8111-111111111111', (select source_id from pg_temp.fx where name = 'chain-24')), false); end $d$;
set local plan_cache_mode = auto;
select pg_temp.path('CAND', $q$explain (analyze, timing off) select c.id from public.knowledge_chunks c join public.source_versions v on v.id = c.source_version_id and v.organisation_id = c.organisation_id join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id join public.knowledge_collections col on col.id = v.collection_id and col.organisation_id = v.organisation_id where c.organisation_id = '11111111-1111-4111-8111-111111111111' and v.state = 'published' and v.published_at is not null and s.lifecycle_state = 'active' and col.service_key = any (array['uav-compliance'])$q$, true);
select pg_temp.path('IDS', $q$explain (analyze, timing off) select v.id from public.source_versions v where v.organisation_id = public.current_organisation_id() and public.source_version_content_is_readable(v.id)$q$, false);
deallocate chk;
select pg_temp.phase('paths');
set local statement_timeout = '30s';
select is(pg_temp.seen_by('a2', 'chain-24'), 'all', '21 notes that cite each other are checked once each');
set local statement_timeout = 0;
update public.source_versions set state = 'revoked' where id = (select version_id from fx where name = 'kept');
select is(pg_temp.seen_by('a2', 'chain-24'), '-', '22 and the last one is hidden with the one document behind them');

-- ---------------------------------------------------------------- 23-24 the check itself
delete from public.knowledge_submissions where id = (select submission_id from fx where name = 'plain');
select is(pg_temp.seen_by('a2', 'plain'), '-', '23 a note whose submission is gone is hidden, not shown unchecked');
do $$
begin
  perform pg_temp.note('inner', '{}');
  perform pg_temp.note('outer', '{inner}');
  perform pg_temp.note('cites-missing', '{}');
end;
$$;
delete from public.knowledge_submissions where id = (select submission_id from fx where name = 'inner');
select is(pg_temp.seen_by('a2', 'outer'), '-', '23a nor is a note that cites such a note');
update public.knowledge_submissions set cited_source_version_ids = array['e9380000-0000-4000-8000-0000000000ff'::uuid]
 where id = (select submission_id from fx where name = 'cites-missing');
select is(pg_temp.seen_by('a2', 'cites-missing'), '-', '23b nor one that cites a version that does not exist');
select is((select count(*)::int
             from unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)
            where has_function_privilege(r.role_name, to_regprocedure('public.approved_note_is_readable(uuid, uuid)'), 'execute')
               or to_regprocedure('public.approved_note_is_readable(uuid, uuid)') is null),
  0, '24 no request role can call the check directly');

select * from finish();
rollback;
