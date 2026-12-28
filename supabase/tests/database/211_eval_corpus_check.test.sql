-- T-312 (#548, ruling of 2026-12-28): an eval run notices that the documents changed while it ran.
-- Migration: 20261228130000_eval_corpus_check.sql.
-- Seed: 71…001 is company1's public, tenant-wide version; 71…002 is Site A's client_confidential one. a1 is in Site A
-- with evals.review admin; a2 is a reviewer outside Site A; a3 is suspended; a4 has no evals.review; b1 is company2's
-- reviewer.
begin;
create extension if not exists pgtap with schema extensions;

select plan(42);

create function pg_temp.as_user(p_sub text) returns void language plpgsql as $$
begin
  perform set_config('app.organisation_id', '', true);
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_sub, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;
create function pg_temp.both() returns uuid[] language sql immutable as $$
  select array['51000000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000002']::uuid[];
$$;

-- Applies a change as the owner, reads the state as one user, and undoes the change. `what` picks the answer:
-- the code, 'versions/passages' from this function, or the same pair from search_corpus_v1.
create function pg_temp.after(p_change text, p_sub text default 'a1', p_what text default 'code',
                              p_collections uuid[] default pg_temp.both()) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    execute p_change;
    perform pg_temp.as_user(p_sub);
    if p_what = 'search' then
      select (o_diagnostics -> 'coverage' ->> 'source_versions_visible') || '/' || (o_diagnostics -> 'coverage' ->> 'chunks_visible')
        into v
        from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance'], null, p_collections,
                                     'synthetic', null, null, null, null, 5)
       limit 1;
    else
      select case p_what when 'code' then s.o_state else s.o_versions || '/' || s.o_passages end into v
        from public.eval_corpus_state_v1('11111111-1111-4111-8111-111111111111', 'uav-compliance', p_collections) as s;
    end if;
    raise exception using errcode = 'P0211', message = v;
  exception
    when sqlstate 'P0211' then return sqlerrm;
    when others then return sqlstate || ' ' || sqlerrm;
  end;
end;
$$;

-- One more document in a collection: a source, a version in the given state and one passage.
create function pg_temp.document(p_collection text, p_state text, p_lifecycle text default 'active') returns void language sql as $$
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id, lifecycle_state) values
    ('61000000-0000-4000-8000-000000000211', '11111111-1111-4111-8111-111111111111', p_collection::uuid, 'upload', 'synthetic-211',
     '00000000-0000-4000-8000-0000000000a1', p_lifecycle);
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                      content_hash, object_ref, state, parser_generation, published_at) values
    ('71000000-0000-4000-8000-000000000211', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000211',
     p_collection::uuid, 1, '00000000-0000-4000-8000-0000000000a1', 'client_confidential', repeat('ab', 32),
     'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000211/v1.pdf', p_state, 'v1',
     case when p_state = 'published' then now() end);
  insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count) values
    ('81000000-0000-4000-8000-000000000211', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000211', 0,
     '{"page": 1}', 'Synthetic extra note for suite 211.', 'client_confidential', 6);
$$;
create temporary table t_start as
  select pg_temp.after('select 1') as a1, pg_temp.after('select 1', 'a2') as a2;

-- 'same' or 'other' code than a1 had at the start. A change that failed shows its error, so it cannot pass as a difference.
create function pg_temp.versus(p_change text, p_collections uuid[] default pg_temp.both()) returns text language sql as $$
  select case when c.code !~ '^[0-9a-f]{64}$' then c.code when c.code = t.a1 then 'same' else 'other' end
    from t_start t, pg_temp.after(p_change, 'a1', 'code', p_collections) as c(code);
$$;

-- ---------------------------------------------------------------- 1-5 the code
select ok(has_function_privilege('authenticated', 'public.eval_corpus_state_v1(uuid, text, uuid[])', 'execute')
      and not has_function_privilege('anon', 'public.eval_corpus_state_v1(uuid, text, uuid[])', 'execute')
      and not has_function_privilege('service_role', 'public.eval_corpus_state_v1(uuid, text, uuid[])', 'execute'),
  '1 a signed-in user may call it, anon and service_role may not');
select ok(not (select p.prosecdef from pg_proc p where p.oid = 'public.eval_corpus_state_v1(uuid, text, uuid[])'::regprocedure),
  '2 it reads with the caller''s own rights');
select matches((select a1 from t_start), '^[0-9a-f]{64}$', '3 the code is a hash');
select is(pg_temp.after('select 1'), (select a1 from t_start), '4 nothing changed: the code is the same');
select ok((select a2 ~ '^[0-9a-f]{64}$' and a2 <> a1 from t_start), '5 a user who may read fewer documents has another code');

-- ---------------------------------------------------------------- 6-15 what a run must notice
select is(pg_temp.versus($$ select pg_temp.document('51000000-0000-4000-8000-000000000002', 'published') $$),
  'other', '6 a publish changes the code');
select is(pg_temp.versus($$ update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000000001' $$),
  'other', '7 a replaced version changes it');
select is(pg_temp.versus($$ update public.source_versions set state = 'revoked' where id = '71000000-0000-4000-8000-000000000002' $$),
  'other', '8 a revoked version changes it');
select is(pg_temp.versus($$ update public.knowledge_sources set lifecycle_state = 'revoked' where id = '61000000-0000-4000-8000-000000000001' $$),
  'other', '9 a revoked source changes it');
select is(pg_temp.versus($$ update public.source_versions set data_class = 'internal' where id = '71000000-0000-4000-8000-000000000001' $$),
  'other', '10 a raised class of a version changes it');
select is(pg_temp.versus($$ update public.knowledge_chunks set data_class = 'internal' where id = '81000000-0000-4000-8000-000000000001' $$),
  'other', '11 a raised class of one passage changes it');
select is(pg_temp.versus($$ delete from public.project_memberships
    where user_id = '00000000-0000-4000-8000-0000000000a1' and project_id = '41000000-0000-4000-8000-000000000001' $$),
  'other', '12 a change of the reader''s own access changes it');
select is(pg_temp.versus('select 1', (pg_temp.both())[1:1]), 'other',
  '13 a change of the collections of the release changes it');
select is(pg_temp.versus($$ insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count)
    values ('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000001', 9, '{"page": 9}', 'Synthetic added passage.', 'public', 4) $$),
  'other', '14 one more passage changes it');
select is(pg_temp.versus($$ update public.source_versions set authority = 'regulation' where id = '71000000-0000-4000-8000-000000000001' $$),
  'other', '15 another authority changes it');

-- ---------------------------------------------------------------- 16-19 what it must ignore
select is(pg_temp.after($$ select pg_temp.document('51000000-0000-4000-8000-000000000002', 'extracting') $$),
  (select a1 from t_start), '16 an upload that is not published yet does not');
select is(pg_temp.after($$ select pg_temp.document('51000000-0000-4000-8000-000000000002', 'published') $$, 'a2'),
  (select a2 from t_start), '17 a document that the reader may not open does not, so it is not revealed');
select is(pg_temp.after($$ select pg_temp.document('51000000-0000-4000-8000-000000000002', 'published') $$, 'a1', 'code', (pg_temp.both())[1:1]),
  pg_temp.after('select 1', 'a1', 'code', (pg_temp.both())[1:1]), '18 nor one outside the collections of the release');
select is(pg_temp.after($$ update public.source_versions set state = 'superseded' where organisation_id = '22222222-2222-4222-8222-222222222222' $$),
  (select a1 from t_start), '19 nor one of another tenant');

-- ---------------------------------------------------------------- 20-26 the same documents as search
select is(pg_temp.after('select 1', 'a1', 'counts'), '2/5', '20 a reader in Site A: two versions, five passages');
select is(pg_temp.after(c.change, c.sub, 'counts', c.collections) || ' ' || pg_temp.after(c.change, c.sub, 'search', c.collections),
          c.expected || ' ' || c.expected, c.label)
  from (values
    (1, 'select 1', 'a1', pg_temp.both(), '21 search covers the same for a reader in Site A', '2/5'),
    (2, 'select 1', 'a2', pg_temp.both(), '22 and for a reader outside it', '1/3'),
    (3, 'select 1', 'a1', (pg_temp.both())[1:1], '23 and in one collection', '1/3'),
    (4, $$ select pg_temp.document('51000000-0000-4000-8000-000000000002', 'published') $$, 'a1', pg_temp.both(), '24 and after a publish', '3/6'),
    (5, $$ select pg_temp.document('51000000-0000-4000-8000-000000000002', 'published', 'revoked') $$, 'a1', pg_temp.both(),
        '25 and with a published version of a revoked source', '2/5'),
    (6, $$ update public.knowledge_collections set service_key = 'gpr-advisory' where id = '51000000-0000-4000-8000-000000000002' $$, 'a1',
        pg_temp.both(), '26 and with a collection of another service', '1/3')
  ) as c(n, change, sub, collections, label, expected)
 order by c.n;

-- ---------------------------------------------------------------- 27-31 who may read it
select matches(pg_temp.after('select 1', 'a4'), '^42501 ', '27 a member who may not record eval runs is refused');
select matches(pg_temp.after('select 1', 'a3'), '^28000 ', '28 a suspended member is refused');
select matches(pg_temp.after('select 1', 'b1'), '^28000 ', '29 another tenant''s reviewer is refused');
select matches(pg_temp.after('select 1', 'a1', 'code', null), '^22023 ', '30 no collections stated is refused, not read as the whole tenant');
select matches(pg_temp.after('select 1', 'a1', 'code', '{}'), '^22023 ', '31 and so is an empty list');

-- ---------------------------------------------------------------- 32-39 what is stored
create function pg_temp.record(p_run jsonb) returns text language plpgsql as $$
begin
  return public.record_eval_run_v1('11111111-1111-4111-8111-111111111111', jsonb_build_object(
    'expert_key', 'corpus211-expert', 'expert_version', '1.0.0', 'corpus_generation', 'synth-corpus-211',
    'status', 'completed', 'asker', 'pipeline') || p_run, '[]')::text;
exception when others then
  return sqlstate;
end;
$$;
grant select on t_start to authenticated;
select pg_temp.as_user('a2');
create temporary table t_runs as
  select pg_temp.record('{"corpus_check": "unchanged"}') as unchanged,
         pg_temp.record('{"corpus_check": "changed", "status": "discarded"}') as changed,
         pg_temp.record('{"corpus_check": "unreadable", "status": "discarded"}') as unreadable,
         pg_temp.record('{}') as unstated;
select is(pg_temp.record('{"corpus_check": "unchanged", "asker": "smoke_test"}'), '22023', '32 a smoke test searches nothing, so it cannot say so');
select is(array[pg_temp.record('{"corpus_check": "changed"}'), pg_temp.record('{"corpus_check": "unreadable"}')],
  '{22023,22023}', '33 a run whose documents changed, or could not be read, cannot be a completed one');
select is(pg_temp.record('{"corpus_check": "unchanged", "status": "discarded"}'), '22023', '34 nor an unchanged one discarded');
select is(pg_temp.record(jsonb_build_object('corpus_check', (select a1 from t_start))), '22023', '35 the code itself is refused');
select throws_ok('select corpus_check from public.eval_runs', '42501', null, '36 a signed-in reader does not get the outcome');
select lives_ok('select id, status, asker, index_generations, created_at from public.eval_runs', '37 and still reads the other columns');
reset role;
select is((select array[max(r.corpus_check) filter (where r.id::text = t.unchanged), max(r.corpus_check) filter (where r.id::text = t.changed),
                        max(r.corpus_check) filter (where r.id::text = t.unreadable), max(r.corpus_check) filter (where r.id::text = t.unstated)]
             from public.eval_runs r cross join t_runs t group by t.unchanged, t.changed, t.unreadable, t.unstated),
  array['unchanged', 'changed', 'unreadable', null], '38 a failed read is stored apart from a change, and a run that does not say stays unchecked');
select is((select string_agg(a.attname, ',' order by a.attnum) from pg_attribute a
            where a.attrelid = 'public.eval_runs'::regclass and a.attnum > 0 and not a.attisdropped
              and not has_column_privilege('authenticated', a.attrelid, a.attnum, 'select')),
  'corpus_check', '39 it is the only column that signed-in readers lost');

-- ---------------------------------------------------------------- 40-42 the gate
create function pg_temp.check10(p_run text) returns text language sql as $$
  select g.required || '/' || g.actual || '/' || g.passed
    from toi_control.expert_publish_gate_v1('11111111-1111-4111-8111-111111111111', 'corpus211-expert', '1.0.0', p_run::uuid) as g
   where g.check_id = 'documents_unchanged';
$$;
select is(pg_temp.check10((select unchanged from t_runs)), '1/1/true', '40 a run that found its documents unchanged passes this check');
select is(pg_temp.check10((select unstated from t_runs)), '1/0/false', '41 a pipeline run that did not check fails it');
select is(pg_temp.check10((select changed from t_runs)), '1/0/false', '42 and so does a discarded run');

select * from finish();
rollback;
