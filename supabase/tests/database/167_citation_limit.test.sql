-- T-302b / #953: a submission stores each cited source once, in the order first sent, and cites at most 64
-- different ones. Slot 167 (COORDINATION.md §6b). Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(9);

-- 65 published documents in the tenant-wide public collection.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
select ('95300000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload'
  from generate_series(1, 65) as n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, published_at, parser_generation, body_text)
select ('95310000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-4111-8111-111111111111', ('95300000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a1', 'public',
       encode(extensions.digest('953-' || n, 'sha256'), 'hex'), 'knowledge/953/' || n || '.pdf',
       'published', now(), 'v1', 'Synthetic 953 document.'
  from generate_series(1, 65) as n;

-- Document numbers to version ids, in the order given.
create function pg_temp.docs(variadic p_numbers int[]) returns uuid[]
language sql immutable as $$
  select array_agg(('95310000-0000-4000-8000-' || lpad(u.n::text, 12, '0'))::uuid order by u.ord)
    from unnest(p_numbers) with ordinality as u(n, ord)
$$;

-- An answered run of a4 that cites documents 1 to p_count, one claim each.
create function pg_temp.run_citing(p_count int) returns uuid
language plpgsql as $fn$
declare
  v_conversation uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
begin
  insert into public.conversations (id, organisation_id, user_id, expert_key)
  values (v_conversation, '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a4', 'uav-doc-expert');
  insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key,
                                 status, data_class, policy_revision, answer_status, answer_json, completed_at)
  values (v_run, '11111111-1111-4111-8111-111111111111', v_conversation, '00000000-0000-4000-8000-0000000000a4',
          'idem-953-' || p_count, 'uav-doc-expert', 'answered', 'public', 1, 'answered',
          '{"summary":"Synthetic answer.","claims":[],"unknowns":[]}', now());
  insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id,
                                         chunk_id, span_start_char, span_end_char, quoted_text, data_class)
  select '11111111-1111-4111-8111-111111111111', v_run, 'claim-' || n, 'chunk', (pg_temp.docs(n))[1],
         gen_random_uuid()::text, 0, 9, 'Synthetic', 'public'
    from generate_series(1, p_count) as n;
  return v_run;
end;
$fn$;

create temporary table t_obs (k text primary key, v text) on commit drop;
grant select, insert on t_obs to authenticated;

-- The submission id, or the SQLSTATE and DETAIL of a refusal.
create function pg_temp.submit(p_cited uuid[], p_run uuid default null, p_retry_id uuid default null) returns text
language plpgsql security invoker as $fn$
declare
  v_detail text;
begin
  return public.submit_employee_knowledge_v1(
    p_organisation_id => '11111111-1111-4111-8111-111111111111',
    p_collection_id => '51000000-0000-4000-8000-000000000001',
    p_kind => case when p_run is null then 'note' else 'answer' end,
    p_proposed_text => 'Synthetic 953 submission.', p_context_data_class => 'public',
    p_cited_source_version_ids => p_cited, p_agent_run_id => p_run, p_retry_id => p_retry_id)::text;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlstate || ':' || coalesce(v_detail, '');
end;
$fn$;

create function pg_temp.stored(p_key text) returns uuid[]
language sql as $$
  select s.cited_source_version_ids
    from public.knowledge_submissions s join pg_temp.t_obs o on o.v = s.id::text
   where o.k = p_key
$$;

create temporary table t_runs as
  select 'run-64' as name, pg_temp.run_citing(64) as id
  union all select 'run-65', pg_temp.run_citing(65);
grant select on t_runs to authenticated;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_obs select '64', pg_temp.submit(pg_temp.docs(variadic array(select generate_series(64, 1, -1))));
insert into t_obs select '64-twice', pg_temp.submit(
  pg_temp.docs(variadic array(select generate_series(1, 64)) || array(select generate_series(1, 64))));
insert into t_obs select '65', pg_temp.submit(pg_temp.docs(variadic array(select generate_series(1, 65))));
insert into t_obs select 'repeats', pg_temp.submit(pg_temp.docs(3, 1, 3, 2, 1),
  p_retry_id => '95320000-0000-4000-8000-000000000001');
insert into t_obs select 'retry-no-repeats', pg_temp.submit(pg_temp.docs(3, 1, 2),
  p_retry_id => '95320000-0000-4000-8000-000000000001');
insert into t_obs select 'retry-65', pg_temp.submit(pg_temp.docs(variadic array(select generate_series(1, 65))),
  p_retry_id => '95320000-0000-4000-8000-000000000001');
insert into t_obs select name, pg_temp.submit('{}', (select r.id from t_runs r where r.name = n.name))
  from unnest(array['run-64', 'run-65']) as n(name);
reset role;

-- ---------------------------------------------------------------- 1-4 a note that names no run
select is(pg_temp.stored('64'), pg_temp.docs(variadic array(select generate_series(64, 1, -1))),
  '1 a note that cites 64 different sources is stored, in the order sent');
select is((select v from t_obs where k = '65'), '22023:',
  '2 a note that cites 65 different sources is refused');
select is(pg_temp.stored('repeats'), pg_temp.docs(3, 1, 2),
  '3 a repeated source is stored once, where it was first sent');
select is(pg_temp.stored('64-twice'), pg_temp.docs(variadic array(select generate_series(1, 64))),
  '4 the limit counts different sources: 64 sent twice each are stored as 64');

-- ---------------------------------------------------------------- 5-6 a retry (#835, ADR-0020)
select ok((select a.v = b.v and a.v ~ '^[0-9a-f-]{36}$' from t_obs a, t_obs b
            where a.k = 'repeats' and b.k = 'retry-no-repeats'),
  '5 a retry matches the stored save whether or not the list repeats a source');
select is((select v from t_obs where k = 'retry-65'), '22023:retry_id_reused',
  '6 the retry id is looked up before the limit, so a save stored before the limit can still be retried');

-- ---------------------------------------------------------------- 7-9 a submission that names a run
select is(cardinality(pg_temp.stored('run-64')), 64, '7 an answer whose run cites 64 different sources is stored');
select is((select v from t_obs where k = 'run-65'), '22023:',
  '8 an answer whose run cites 65 different sources is refused, not cut');
select is((select count(*)::int from public.knowledge_submissions where proposed_text = 'Synthetic 953 submission.'), 4,
  '9 the refused submissions and the retries stored nothing');

select * from finish();
rollback;
