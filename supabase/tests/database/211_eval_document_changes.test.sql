-- T-312 (#548): an eval run notices when the documents its expert can search change.
-- Migration: 20261228130000_eval_document_changes.sql. The gate on it is in 178 (24, 25, 36) and below.
-- Seed: 51…001 is company1's public, tenant-wide collection and 51…002 is Site A's, both of uav-compliance. a1 is in
-- Site A with evals.review admin; a2 is a reviewer outside Site A; a3 is suspended; a4 has no evals.review; b1 is
-- company2's reviewer.
begin;
create extension if not exists pgtap with schema extensions;

select plan(39);

create function pg_temp.as_user(p_sub text) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_sub, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;
create function pg_temp.both() returns uuid[] language sql immutable as $$
  select array['51000000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000002']::uuid[];
$$;
-- The hash for one user, or the SQLSTATE. Ends as the owner.
create function pg_temp.hash(p_sub text, p_collections uuid[] default pg_temp.both(), p_service text default 'uav-compliance',
                             p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $$
declare
  v text;
begin
  perform set_config('app.organisation_id', '', true);
  perform pg_temp.as_user(p_sub);
  begin
    select f.o_fingerprint into strict v from public.corpus_fingerprint_v1(p_org, p_service, p_collections) f;
  exception when others then
    v := sqlstate;
  end;
  perform set_config('role', 'postgres', true);
  return v;
end;
$$;
-- 'versions/passages' as the hash counts them, and as search_corpus_v1 says it sees them.
create function pg_temp.counted(p_sub text) returns text language plpgsql as $$
declare
  v text;
begin
  perform set_config('app.organisation_id', '', true);
  perform pg_temp.as_user(p_sub);
  select f.o_versions || '/' || f.o_passages into v
    from public.corpus_fingerprint_v1('11111111-1111-4111-8111-111111111111', 'uav-compliance', pg_temp.both()) f;
  perform set_config('role', 'postgres', true);
  return v;
end;
$$;
create function pg_temp.searched(p_sub text) returns text language plpgsql as $$
declare
  v jsonb;
begin
  perform set_config('app.organisation_id', '', true);
  perform pg_temp.as_user(p_sub);
  select s.o_diagnostics -> 'coverage' into v
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance'], null, pg_temp.both(),
                                 'synthetic', null, null, null, null, 12) s limit 1;
  perform set_config('role', 'postgres', true);
  return (v ->> 'source_versions_visible') || '/' || (v ->> 'chunks_visible');
end;
$$;
-- Makes one change as the owner, compares, and undoes it: 'changed' or 'same', then whether the counts still agree.
create function pg_temp.after(p_change text, p_sub text default 'a1', p_collections uuid[] default pg_temp.both()) returns text
language plpgsql as $$
declare
  v_before text := pg_temp.hash(p_sub, p_collections);
  v text;
begin
  begin
    execute p_change;
    v := case when pg_temp.hash(p_sub, p_collections) = v_before then 'same' else 'changed' end
      || case when pg_temp.counted(p_sub) = pg_temp.searched(p_sub) then '' else ', but search counts otherwise' end;
    raise exception 'undo' using errcode = 'T0211';
  exception when sqlstate 'T0211' then
    null;
  end;
  return v;
end;
$$;
-- A new document with one passage.
create function pg_temp.add(p_collection uuid, p_state text) returns text language sql as $$
  select format($q$
    insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
      ('61000000-0000-4000-8000-000000000211', '11111111-1111-4111-8111-111111111111', %1$L, 'upload', 'synthetic-211',
       '00000000-0000-4000-8000-0000000000a1');
    insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                        content_hash, object_ref, state, parser_generation, published_at)
      select '71000000-0000-4000-8000-000000000211', c.organisation_id, '61000000-0000-4000-8000-000000000211', c.id, 1,
             '00000000-0000-4000-8000-0000000000a1', c.data_class, repeat('b', 64),
             'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000211/v1.pdf', %2$L, 'v1',
             case when %2$L = 'published' then now() end
        from public.knowledge_collections c where c.id = %1$L;
    insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count)
      select '81000000-0000-4000-8000-000000000211', v.organisation_id, v.id, 0, '{"page": 1}', 'A synthetic new passage.',
             v.data_class, 5
        from public.source_versions v where v.id = '71000000-0000-4000-8000-000000000211';
  $q$, p_collection, p_state);
$$;

-- ---------------------------------------------------------------- 1-4 privileges
select ok(has_function_privilege('authenticated', 'public.corpus_fingerprint_v1(uuid, text, uuid[])', 'execute'),
  '1 a signed-in user may call it');
select ok(not has_function_privilege('anon', 'public.corpus_fingerprint_v1(uuid, text, uuid[])', 'execute')
      and not has_function_privilege('service_role', 'public.corpus_fingerprint_v1(uuid, text, uuid[])', 'execute'),
  '2 anon and service_role may not');
select ok(not (select p.prosecdef from pg_proc p where p.oid = 'public.corpus_fingerprint_v1(uuid, text, uuid[])'::regprocedure),
  '3 it reads with the caller''s own rights');
select ok(not has_function_privilege('authenticated', 'toi_control.expert_publish_gate_v1(uuid, text, text, uuid)', 'execute')
      and not has_function_privilege('toi_control_plane', 'toi_control.expert_publish_gate_v1(uuid, text, text, uuid)', 'execute'),
  '4 the gate is still granted to nobody');

-- ---------------------------------------------------------------- 5-15 who gets a hash, and of what
select matches(pg_temp.hash('a1'), '^[0-9a-f]{64}$', '5 a reviewer gets a hash');
select is(pg_temp.hash('a1'), pg_temp.hash('a1'), '6 the same documents give the same hash');
select isnt(pg_temp.hash('a2'), pg_temp.hash('a1'), '7 a reviewer outside Site A has another one');
select is(pg_temp.hash('a2'), pg_temp.hash('a1', array['51000000-0000-4000-8000-000000000001']::uuid[]),
  '8 theirs covers only the collection they can read');
select is(pg_temp.counted('a1'), pg_temp.searched('a1'), '9 it counts the documents and passages that search sees, in Site A');
select is(pg_temp.counted('a2'), pg_temp.searched('a2'), '10 and outside it');
select isnt(pg_temp.counted('a1'), pg_temp.counted('a2'), '11 control: the two differ');
select is(pg_temp.hash('a4'), '42501', '12 a member without evals.review is refused');
select is(pg_temp.hash('a3'), '28000', '13 a suspended member is refused');
select is(pg_temp.hash('b1'), '28000', '14 another tenant''s reviewer is refused');
select is(pg_temp.hash('b1', pg_temp.both(), 'uav-compliance', '22222222-2222-4222-8222-222222222222'),
          pg_temp.hash('a1', pg_temp.both(), 'gpr'),
  '15 and learns nothing of company1''s collections in their own workspace: it is the hash of no documents');

-- ---------------------------------------------------------------- 16-18 an empty scope is refused, never read as "everything"
select is(pg_temp.hash('a1', '{}'), '22023', '16 no collections');
select is(pg_temp.hash('a1', null), '22023', '17 a null list');
select is(pg_temp.hash('a1', pg_temp.both(), ' '), '22023', '18 no service');

-- ---------------------------------------------------------------- 19-29 what changes it
select is(pg_temp.after(pg_temp.add('51000000-0000-4000-8000-000000000001', 'published')), 'changed', '19 a publish');
select is(pg_temp.after(pg_temp.add('51000000-0000-4000-8000-000000000001', 'awaiting_review')), 'same',
  '20 an upload that is not published yet changes nothing');
select is(pg_temp.after(pg_temp.add('51000000-0000-4000-8000-000000000002', 'published'), 'a2'), 'same',
  '21 nor does a publish the reader may not see');
select is(pg_temp.after(pg_temp.add('51000000-0000-4000-8000-000000000002', 'published'), 'a1',
                        array['51000000-0000-4000-8000-000000000001']::uuid[]), 'same',
  '22 nor one outside the expert''s collections');
select is(pg_temp.after($$ update public.source_versions set state = 'superseded'
                            where id = '71000000-0000-4000-8000-000000000001' $$), 'changed', '23 a replaced version');
select is(pg_temp.after($$ update public.knowledge_sources set lifecycle_state = 'revoked'
                            where id = (select source_id from public.source_versions where id = '71000000-0000-4000-8000-000000000001') $$),
  'changed', '24 a revoked source');
select is(pg_temp.after($$ update public.source_versions set data_class = 'internal'
                            where id = '71000000-0000-4000-8000-000000000001' $$), 'changed', '25 a raised class of a document');
select is(pg_temp.after($$ update public.knowledge_chunks set data_class = 'internal'
                            where id = '81000000-0000-4000-8000-000000000001' $$), 'changed', '26 a raised class of one passage');
select is(pg_temp.after($$ update public.source_versions set authority = 'field_note'
                            where id = '71000000-0000-4000-8000-000000000001' $$), 'changed',
  '27 another authority, because the model is told it');
select is(pg_temp.after($$ delete from public.project_memberships
                            where user_id = '00000000-0000-4000-8000-0000000000a1' $$), 'changed', '28 the reader''s own access');
select is(pg_temp.after('select 1'), 'same', '29 control: no change');

-- ---------------------------------------------------------------- 30-39 what a run records
create function pg_temp.record(p_run jsonb) returns text language plpgsql as $$
declare
  v_id uuid;
  v text;
begin
  perform set_config('app.organisation_id', '', true);
  perform pg_temp.as_user('a1');
  begin
    v_id := public.record_eval_run_v1('11111111-1111-4111-8111-111111111111', jsonb_build_object(
      'expert_key', 'uav-expert', 'expert_version', '1.0.0', 'corpus_generation', 'synth-corpus-211',
      'status', 'completed', 'asker', 'pipeline') || p_run, '[]');
    select r.documents_checked || '/' || coalesce(r.discard_reason, 'none') into v from public.eval_runs r where r.id = v_id;
  exception when others then
    v := sqlstate;
  end;
  perform set_config('role', 'postgres', true);
  return v;
end;
$$;
select is(pg_temp.record('{}'), 'false/none', '30 a run that does not say was not checked');
select is(pg_temp.record('{"documents_checked": true}'), 'true/none', '31 a checked run');
select is(pg_temp.record('{"documents_checked": true, "asker": "smoke_test"}'), '22023', '32 a smoke test searches nothing, so it cannot be');
select is(pg_temp.record('{"documents_checked": true, "status": "discarded"}'), '22023', '33 nor can a discarded run');
select is(pg_temp.record('{"documents_checked": "true"}'), '22023', '34 text is not a yes');
select is(pg_temp.record('{"status": "discarded", "discard_reason": "documents_changed"}'), 'false/documents_changed', '35 a change');
select is(pg_temp.record('{"status": "discarded", "discard_reason": "documents_unreadable"}'), 'false/documents_unreadable',
  '36 a failed read has its own reason');
select is(pg_temp.record('{"status": "discarded", "discard_reason": "because of a synthetic document"}'), '22023', '37 free text is refused');
select is(pg_temp.record('{"discard_reason": "documents_changed"}'), '22023', '38 a completed run has no such reason');
select is(
  (select string_agg(g.required || ':' || g.actual || ':' || g.passed, ',')
     from public.eval_runs r
    cross join lateral toi_control.expert_publish_gate_v1(r.organisation_id, r.expert_key, r.expert_version, r.id) g
    where r.corpus_generation = 'synth-corpus-211' and r.status = 'completed' and g.check_id = 'documents_checked'
      and not r.documents_checked),
  '1:0:false', '39 the gate refuses a pipeline run that was not checked');

select * from finish();
rollback;
