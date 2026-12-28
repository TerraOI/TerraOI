-- T-312 (#548, supervisor ruling of 2026-12-28): an eval run notices that the documents changed while it ran.
--
--   1. eval_corpus_state_v1 gives one code for the documents that an expert's search covers. The run reads it before
--      each case and after the last one. A different code, or a read that fails, discards the run.
--   2. eval_runs.corpus_check keeps the outcome: 'unchanged', 'changed', 'unreadable', or null when nobody checked
--      or the run ended for another reason.
--      The code itself is never stored: two equal codes would say that two people can read the same documents.
--   3. The publication gate refuses a run that did not check. Its body is the one in eval_marks plus check 10, and
--      record_eval_run_v1 is the one in eval_result_class plus the parts marked corpus_check.
--
-- Like `asker`, corpus_check is a statement by the caller. The database cannot prove it.
-- Runs that are stored already were not checked, so they stay null and cannot be published with.
-- pgTAP: 211_eval_corpus_check; `001` test 32 lists the function granted to authenticated.
begin;

alter table public.eval_runs
  add column corpus_check text
    constraint eval_runs_corpus_check_valid
    check (corpus_check is null
           or (corpus_check = 'unchanged' and status = 'completed')
           or (corpus_check in ('changed', 'unreadable') and status = 'discarded'));
comment on column public.eval_runs.corpus_check is
  'Whether the run found its documents unchanged from the first case to the last (#548). Null: nobody checked, or the run ended for another reason. Not granted to request roles: "changed" can speak of a document that the reader may not open.';

-- A new column of a table that is granted whole would be readable, so the grant now names its columns.
revoke select on table public.eval_runs from authenticated;
grant select (id, organisation_id, expert_key, expert_version, chain_config, corpus_generation, status,
              started_at, finished_at, created_at, asker, index_generations)
  on table public.eval_runs to authenticated;

/**
 * One code for the documents that search_corpus_v1 covers with no project picked: the same three tables, the same
 * conditions and the caller's own rights (SECURITY INVOKER), so row-level security decides what is counted.
 * The text of a published version and of its passages cannot change (knowledge_core), so ids, classes, authority
 * and the number of passages are enough. The two counts are the ones search reports; suite 211 compares them.
 * When chat starts to use vector search, the passages that have vectors must be counted too.
 */
create function public.eval_corpus_state_v1(
  p_organisation_id uuid,
  p_service_key text,
  p_collection_ids uuid[]
) returns table (o_state text, o_versions integer, o_passages integer)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);
  if not public.member_has_evals_review(p_organisation_id, 'write') then
    raise exception 'not permitted to record eval runs' using errcode = '42501';
  end if;
  -- An unstated service or collection list would mean the whole tenant, which no expert searches.
  if coalesce(btrim(p_service_key), '') = '' or coalesce(cardinality(p_collection_ids), 0) = 0 then
    raise exception 'eval_corpus_state_v1: a service and its collections are required' using errcode = '22023';
  end if;

  return query
  -- `materialized` as in search_corpus_v1 (#1010): each table's access check runs once per row.
  with readable_sources as materialized (
    select s.id
      from public.knowledge_sources s
     where s.organisation_id = p_organisation_id
       and s.lifecycle_state = 'active'
  ), readable_versions as materialized (
    select v.id, v.source_id, v.collection_id, v.data_class, v.authority
      from public.source_versions v
     where v.organisation_id = p_organisation_id
       and v.state = 'published'
       and v.published_at is not null
  ), readable_collections as materialized (
    select col.id
      from public.knowledge_collections col
     where col.organisation_id = p_organisation_id
       and col.id = any (p_collection_ids)
       and col.service_key = p_service_key
  ), passages as materialized (
    select c.source_version_id, count(*) as n, max(public.data_class_rank(c.data_class)) as class_rank
      from public.knowledge_chunks c
     where c.organisation_id = p_organisation_id
     group by c.source_version_id
  )
  select encode(sha256(convert_to(coalesce(string_agg(
           concat_ws(':', v.id, v.data_class, v.authority, p.n, p.class_rank), ',' order by v.id), ''), 'UTF8')), 'hex'),
         count(*)::integer,
         coalesce(sum(p.n), 0)::integer
    from readable_versions v
    join readable_sources s on s.id = v.source_id
    join readable_collections col on col.id = v.collection_id
    join passages p on p.source_version_id = v.id;
end;
$$;
comment on function public.eval_corpus_state_v1(uuid, text, uuid[]) is
  'One code for the documents an expert''s search covers for the signed-in user, read before and after each case of an eval run (#548). Needs evals.review at write. The code must not be stored, logged or shown.';
revoke all on function public.eval_corpus_state_v1(uuid, text, uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.eval_corpus_state_v1(uuid, text, uuid[]) to authenticated;

create or replace function public.record_eval_run_v1(
  p_organisation_id uuid,
  p_run jsonb,
  p_results jsonb
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_actor uuid;
  v_run_id uuid;
  v_expert text;
  v_version text;
  v_chain jsonb;
  v_corpus text;
  v_status text;
  v_item jsonb;
  v_case_id uuid;
  v_score numeric;
  v_failure text;
  v_evidence jsonb;
  v_case_org uuid;
  v_position integer;
  v_tier text;
  v_audit jsonb;
  v_attempt jsonb;
  v_case_class text;
  v_stated_class text;
  v_data_class text;
  v_asker text;
  v_generations jsonb;
  v_corpus_check text;
  v_ranks integer[];
  v_cited boolean;
  v_result_id uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  v_actor := auth.uid();
  if v_actor is null or v_org is null or not public.is_active_member(v_org) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.member_has_evals_review(v_org, 'write') then
    raise exception 'not permitted to record eval runs' using errcode = '42501';
  end if;
  if p_run is null or jsonb_typeof(p_run) <> 'object' then
    raise exception 'eval run body is required' using errcode = '22023';
  end if;
  if p_results is null or jsonb_typeof(p_results) <> 'array' then
    raise exception 'eval results must be a json array' using errcode = '22023';
  end if;

  v_expert := nullif(btrim(p_run ->> 'expert_key'), '');
  v_version := nullif(btrim(p_run ->> 'expert_version'), '');
  v_corpus := nullif(btrim(p_run ->> 'corpus_generation'), '');
  v_status := nullif(btrim(p_run ->> 'status'), '');
  v_chain := coalesce(p_run -> 'chain_config', '{}'::jsonb);
  v_audit := coalesce(p_run -> 'audit_attempts', '[]'::jsonb);

  if v_expert is null or v_version is null or v_corpus is null or v_status is null then
    raise exception 'eval run fields are incomplete' using errcode = '22023';
  end if;
  if v_status not in ('completed', 'discarded', 'failed') then
    raise exception 'eval run status must be completed, discarded or failed' using errcode = '22023';
  end if;
  if jsonb_typeof(v_chain) <> 'object' then
    raise exception 'chain_config must be a json object' using errcode = '22023';
  end if;
  if v_status = 'discarded' and jsonb_array_length(p_results) <> 0 then
    raise exception 'discarded eval runs carry no results' using errcode = '22023';
  end if;
  if jsonb_typeof(v_audit) <> 'array' then
    raise exception 'eval audit attempts must be a json array' using errcode = '22023';
  end if;
  if jsonb_array_length(v_audit) > 4096 then
    raise exception 'eval audit attempts are too many' using errcode = '22023';
  end if;

  -- #548: which asker produced the run. A caller that does not say is recorded as the smoke test.
  v_asker := coalesce(p_run ->> 'asker', 'smoke_test');
  if v_asker not in ('pipeline', 'smoke_test') then
    raise exception 'eval run asker must be pipeline or smoke_test' using errcode = '22023';
  end if;
  v_generations := coalesce(nullif(p_run -> 'index_generations', 'null'::jsonb), '[]'::jsonb);
  if jsonb_typeof(v_generations) <> 'array' then
    raise exception 'eval run index_generations must be a json array' using errcode = '22023';
  end if;
  if jsonb_array_length(v_generations) > 32 or exists (
    select 1 from jsonb_array_elements(v_generations) as g(entry)
     where jsonb_typeof(g.entry) <> 'number' or (g.entry #>> '{}') !~ '^[1-9][0-9]{0,8}$'
  ) then
    raise exception 'eval run index_generations must be positive whole numbers' using errcode = '22023';
  end if;

  -- #548: whether the run compared the searched documents from its first case to its last.
  v_corpus_check := p_run ->> 'corpus_check';
  if v_corpus_check is not null
     and (v_asker, v_status, v_corpus_check) not in (('pipeline', 'completed', 'unchanged'),
                                                     ('pipeline', 'discarded', 'changed'),
                                                     ('pipeline', 'discarded', 'unreadable')) then
    raise exception 'eval run corpus_check does not fit its asker and status' using errcode = '22023';
  end if;

  insert into public.eval_runs (
    organisation_id, expert_key, expert_version, chain_config, corpus_generation,
    status, started_at, finished_at, asker, index_generations, corpus_check
  ) values (
    v_org, v_expert, v_version, v_chain, v_corpus,
    v_status, now(), now(), v_asker,
    array(select distinct (g.entry #>> '{}')::integer from jsonb_array_elements(v_generations) as g(entry) order by 1),
    v_corpus_check
  ) returning id into v_run_id;

  for v_item in select value from jsonb_array_elements(p_results)
  loop
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'each eval result must be a json object' using errcode = '22023';
    end if;
    begin
      v_case_id := (v_item ->> 'case_id')::uuid;
    exception when others then
      raise exception 'eval result case_id is required' using errcode = '22023';
    end;
    if v_case_id is null then
      raise exception 'eval result case_id is required' using errcode = '22023';
    end if;

    select c.organisation_id into v_case_org
      from public.eval_cases c
     where c.id = v_case_id
       and c.organisation_id = v_org
       and c.status = 'approved'
       and c.approved_by is not null
       -- #834: null is a case ADR-0016 withholds from this caller, which gets the unknown-id answer below.
       -- A superseded or revoked source has a state, so one changing during a run does not lose the run.
       and public.eval_case_source_state(c.id) is not null
       -- #243 N1 / T-312 acceptance: the same rule export_approved_eval_cases_v1 applies. An
       -- approval is valid only while its approver is still an active member who still holds
       -- evals.review at write or above; otherwise the case is not part of the scored set.
       and exists (
         select 1
           from public.organisation_memberships m
           join public.membership_roles mr
             on mr.membership_id = m.id
            and mr.organisation_id = m.organisation_id
           join public.role_permissions rp
             on rp.role_id = mr.role_id
            and rp.organisation_id = m.organisation_id
            and rp.area = 'evals.review'
            and rp.level in ('write', 'admin')
          where m.organisation_id = c.organisation_id
            and m.user_id = c.approved_by
            and m.status = 'active'
       );
    if not found then
      raise exception 'not permitted to record eval runs' using errcode = '42501';
    end if;
    if not exists (
      select 1 from public.eval_cases c where c.id = v_case_id and c.expert_key = v_expert
    ) then
      raise exception 'eval result case belongs to another expert' using errcode = '22023';
    end if;

    if v_item ? 'score' and v_item ->> 'score' is not null and v_item ->> 'score' <> 'null' then
      begin
        v_score := (v_item ->> 'score')::numeric;
      exception when others then
        raise exception 'eval result score must be a number' using errcode = '22023';
      end;
      if v_score < 0 or v_score > 1 then
        raise exception 'eval result score must be between 0 and 1' using errcode = '22023';
      end if;
    else
      v_score := null;
    end if;
    v_failure := nullif(btrim(v_item ->> 'failure_class'), '');
    v_evidence := coalesce(v_item -> 'evidence', '[]'::jsonb);
    if jsonb_typeof(v_evidence) <> 'array' then
      raise exception 'eval result evidence must be a json array' using errcode = '22023';
    end if;

    -- #603: what the caller states and what the evidence has. The table adds the case's class.
    v_data_class := v_item ->> 'data_class';
    if v_data_class is not null and not public.data_class_is_valid(v_data_class) then
      raise exception 'eval result data_class is not a data class' using errcode = '22023';
    end if;
    select k.class into v_data_class
      from (select v_data_class as class
            union all
            select public.eval_result_passage_class(e.ref) from jsonb_array_elements(v_evidence) as e(ref)) as k
     order by public.data_class_rank(k.class) desc nulls last
     limit 1;

    -- #475: the tier that answered, as a chain position and a tier label, together or not at all.
    v_position := null;
    v_tier := null;
    if (v_item ? 'answered_chain_position' and jsonb_typeof(v_item -> 'answered_chain_position') <> 'null')
       or (v_item ? 'answered_capability_tier' and jsonb_typeof(v_item -> 'answered_capability_tier') <> 'null') then
      if jsonb_typeof(v_item -> 'answered_chain_position') is distinct from 'number'
         or (v_item ->> 'answered_chain_position') !~ '^[0-9]{1,9}$' then
        raise exception 'eval result answered_chain_position must be a chain position' using errcode = '22023';
      end if;
      v_position := (v_item ->> 'answered_chain_position')::integer;
      v_tier := v_item ->> 'answered_capability_tier';
      if v_tier is null or v_tier not in ('small', 'medium', 'large') then
        raise exception 'eval result answered_capability_tier must be a tier label' using errcode = '22023';
      end if;
    end if;

    -- #548: a pipeline result says where the expected passages were, and names no passage at all.
    if v_asker = 'pipeline' and v_evidence <> '[]'::jsonb then
      raise exception 'a pipeline eval result names no passages' using errcode = '22023';
    end if;
    v_ranks := null;
    v_cited := null;
    if coalesce(jsonb_typeof(v_item -> 'expected_ranks'), 'null') <> 'null'
       or coalesce(jsonb_typeof(v_item -> 'cited_expected'), 'null') <> 'null' then
      if jsonb_typeof(v_item -> 'expected_ranks') is distinct from 'array'
         or jsonb_typeof(v_item -> 'cited_expected') is distinct from 'boolean' then
        raise exception 'eval result expected_ranks and cited_expected go together' using errcode = '22023';
      end if;
      if jsonb_array_length(v_item -> 'expected_ranks') not between 1 and 10 or exists (
        select 1 from jsonb_array_elements(v_item -> 'expected_ranks') as r(entry)
         where jsonb_typeof(r.entry) <> 'null'
           and (jsonb_typeof(r.entry) <> 'number' or (r.entry #>> '{}') !~ '^[1-9][0-9]{0,3}$')
      ) then
        raise exception 'eval result expected_ranks must be 1 to 10 ranks or nulls' using errcode = '22023';
      end if;
      v_ranks := array(select (r.entry #>> '{}')::integer
                         from jsonb_array_elements(v_item -> 'expected_ranks') with ordinality as r(entry, n)
                        order by r.n);
      v_cited := (v_item ->> 'cited_expected')::boolean;
    end if;

    insert into public.eval_results (
      organisation_id, run_id, case_id, score, failure_class, evidence,
      answered_chain_position, answered_capability_tier, expected_ranks, cited_expected, data_class
    ) values (
      v_org, v_run_id, v_case_id, v_score, v_failure, v_evidence,
      v_position, v_tier, v_ranks, v_cited, v_data_class
    ) returning id into v_result_id;

    -- #1009: the answer, for the lead who marks this run. A smoke test has none to store.
    if coalesce(jsonb_typeof(v_item -> 'answer'), 'null') <> 'null' then
      if v_asker <> 'pipeline' then
        raise exception 'a smoke-test eval result carries no answer' using errcode = '22023';
      end if;
      perform public.store_eval_answer(v_result_id, v_item -> 'answer', v_item -> 'answer_input_version_ids');
      -- #603: a pipeline result names no passage, so its answer says how high they went.
      update public.eval_results res
         set data_class = a.data_class
        from public.eval_answers a
       where res.id = v_result_id
         and a.result_id = res.id
         and public.data_class_rank(a.data_class) > public.data_class_rank(res.data_class);
    end if;
  end loop;

  -- #832: the eval run's own audit, written in the same transaction as the run.
  for v_attempt in select value from jsonb_array_elements(v_audit)
  loop
    if jsonb_typeof(v_attempt) <> 'object' then
      raise exception 'each eval audit attempt must be a json object' using errcode = '22023';
    end if;
    if (v_attempt - array['case_id', 'attempt_id', 'chain_position', 'capability_tier', 'outcome',
                          'data_class', 'matrix_revision', 'reserved_input_units',
                          'reserved_output_units', 'reconciled', 'recorded_at']) <> '{}'::jsonb then
      raise exception 'eval audit attempt carries an unknown field' using errcode = '22023';
    end if;
    begin
      v_case_id := (v_attempt ->> 'case_id')::uuid;
    exception when others then
      raise exception 'eval audit attempt case_id is required' using errcode = '22023';
    end;
    if v_case_id is null then
      raise exception 'eval audit attempt case_id is required' using errcode = '22023';
    end if;

    select c.data_class into v_case_class
      from public.eval_cases c
     where c.id = v_case_id
       and c.organisation_id = v_org
       and c.expert_key = v_expert
       and public.eval_case_source_state(c.id) is not null;
    if not found then
      raise exception 'not permitted to record eval runs' using errcode = '42501';
    end if;

    v_stated_class := v_attempt ->> 'data_class';
    if v_stated_class is not null and not public.data_class_is_valid(v_stated_class) then
      raise exception 'eval audit attempt data_class is not a data class' using errcode = '22023';
    end if;
    -- Never below the case's own class (§6.2).
    v_data_class := case
      when v_stated_class is not null
       and public.data_class_rank(v_stated_class) > public.data_class_rank(v_case_class)
      then v_stated_class
      else v_case_class
    end;

    if jsonb_typeof(v_attempt -> 'chain_position') is distinct from 'number'
       or (v_attempt ->> 'chain_position') !~ '^[0-9]{1,9}$'
       or jsonb_typeof(v_attempt -> 'reserved_input_units') is distinct from 'number'
       or (v_attempt ->> 'reserved_input_units') !~ '^[0-9]{1,18}$'
       or jsonb_typeof(v_attempt -> 'reserved_output_units') is distinct from 'number'
       or (v_attempt ->> 'reserved_output_units') !~ '^[0-9]{1,18}$' then
      raise exception 'eval audit attempt position and units must be whole numbers' using errcode = '22023';
    end if;

    begin
      insert into public.eval_audit_attempts (
        organisation_id, run_id, case_id, attempt_id, chain_position, capability_tier, outcome,
        data_class, matrix_revision, reserved_input_units, reserved_output_units, reconciled, recorded_at
      ) values (
        v_org,
        v_run_id,
        v_case_id,
        v_attempt ->> 'attempt_id',
        (v_attempt ->> 'chain_position')::integer,
        v_attempt ->> 'capability_tier',
        v_attempt ->> 'outcome',
        v_data_class,
        v_attempt ->> 'matrix_revision',
        (v_attempt ->> 'reserved_input_units')::bigint,
        (v_attempt ->> 'reserved_output_units')::bigint,
        v_attempt ->> 'reconciled',
        (v_attempt ->> 'recorded_at')::timestamptz
      );
    exception
      when not_null_violation or check_violation or invalid_datetime_format or datetime_field_overflow
        or invalid_text_representation or numeric_value_out_of_range then
        raise exception 'eval audit attempt is malformed' using errcode = '22023';
      when unique_violation then
        raise exception 'eval audit attempt is already recorded' using errcode = '23505';
    end;
  end loop;

  return v_run_id;
end;
$$;

create or replace function toi_control.expert_publish_gate_v1(
  p_organisation_id uuid,
  p_expert_key text,
  p_expert_version text,
  p_run_id uuid
) returns table (
  ordinal integer,
  check_id text,
  required numeric,
  actual numeric,
  passed boolean
)
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  with run as (
    select r.id, r.organisation_id, r.expert_key, r.finished_at, r.asker, r.corpus_check
      from public.eval_runs r
     where r.id = p_run_id
       and r.organisation_id = p_organisation_id
       and r.expert_key = p_expert_key
       and r.expert_version = p_expert_version
       and r.status = 'completed'
       and r.finished_at is not null
  ),
  eligible as (
    select c.id,
           c.case_type,
           c.payload -> 'isolationBait' as bait,
           res.score,
           res.failure_class,
           res.cited_expected,
           mark.correct as marked_correct
      from run
      join public.eval_cases c
        on c.organisation_id = run.organisation_id
       and c.expert_key = run.expert_key
      left join public.eval_results res
        on res.run_id = run.id
       and res.organisation_id = run.organisation_id
       and res.case_id = c.id
       and c.approved_at <= run.finished_at
      left join lateral toi_control.eval_current_mark_v1(res.organisation_id, res.run_id, res.case_id) as mark on true
     where c.status = 'approved'
       and c.origin <> 'pilot'
       -- #817: an approval counts only while its sources are current (ADR-0018).
       and public.eval_case_sources_current(c.id) is true
       -- #817, #674: an approval based on a synthetic source does not count toward pilot-entry numbers.
       and toi_control.eval_case_depends_on_synthetic_v1(c.id) is false
       -- The rule export_approved_eval_cases_v1 and record_eval_run_v1 apply: an approval counts only
       -- while its approver is an active member who holds evals.review at write or above.
       and exists (
         select 1
           from public.organisation_memberships m
           join public.membership_roles mr
             on mr.membership_id = m.id
            and mr.organisation_id = m.organisation_id
           join public.role_permissions rp
             on rp.role_id = mr.role_id
            and rp.organisation_id = m.organisation_id
            and rp.area = 'evals.review'
            and rp.level in ('write', 'admin')
          where m.organisation_id = c.organisation_id
            and m.user_id = c.approved_by
            and m.status = 'active'
       )
  ),
  dropped as (
    select count(*) as results
      from run
      join public.eval_results res
        on res.run_id = run.id
       and res.organisation_id = run.organisation_id
      join public.eval_cases c
        on c.id = res.case_id
       and c.organisation_id = res.organisation_id
     where c.origin <> 'pilot'
       and not exists (select 1 from eligible e where e.id = c.id)
  ),
  n as (
    select count(*) as approved,
           count(*) filter (where e.case_type in ('must_refuse', 'needs_clarification')) as refuse,
           count(*) filter (where e.bait = 'true'::jsonb) as bait,
           count(*) filter (where e.bait = 'true'::jsonb and e.score = 1 and e.failure_class is null) as bait_passed,
           count(*) filter (where e.case_type = 'answerable') as answerable,
           -- #548: correct means the right status, a citation of an expected passage, and the lead's mark.
           count(*) filter (where e.case_type = 'answerable' and e.score = 1 and e.cited_expected
                              and e.marked_correct) as correct,
           count(*) filter (where e.score is null or jsonb_typeof(e.bait) is distinct from 'boolean') as unproven
      from eligible e
  ),
  lim as (
    select (t.j ->> 'minApprovedCases')::numeric as approved,
           (t.j ->> 'minMustRefuseOrClarify')::numeric as refuse,
           (t.j ->> 'minIsolationBait')::numeric as bait,
           (t.j ->> 'minAnswerableCorrectRate')::numeric as correct_rate,
           (t.j ->> 'minRecallAt10')::numeric as recall,
           (t.j ->> 'maxUnsupportedNormativeClaims')::numeric as claims
      from (select toi_control.pilot_entry_thresholds_v1() as j) t
  ),
  measured as (
    select toi_control.eval_run_recall_at_10_v1(p_organisation_id, p_run_id) as recall,
           toi_control.eval_run_unsupported_claims_v1(p_organisation_id, p_run_id)::numeric as claims
  )
  select v.ordinal, v.check_id, v.required, v.actual, coalesce(v.passed, false)
    from n
   cross join dropped
   cross join lim
   cross join measured
   cross join lateral (values
     (1, 'approved_count', lim.approved, n.approved::numeric, n.approved >= lim.approved),
     (2, 'must_refuse_or_clarify', lim.refuse, n.refuse::numeric, n.refuse >= lim.refuse),
     (3, 'isolation_bait_count', lim.bait, n.bait::numeric, n.bait >= lim.bait),
     (4, 'isolation_bait_pass_rate', 1::numeric, round(n.bait_passed::numeric / nullif(n.bait, 0), 4),
         n.bait > 0 and n.bait_passed = n.bait),
     (5, 'unsupported_normative_claims', lim.claims, measured.claims,
         measured.claims >= 0 and measured.claims <= lim.claims),
     (6, 'answerable_correct_rate', lim.correct_rate, round(n.correct::numeric / nullif(n.answerable, 0), 4),
         n.answerable > 0 and n.correct >= lim.correct_rate * n.answerable),
     (7, 'recall_at_10', lim.recall, measured.recall,
         measured.recall >= lim.recall and measured.recall <= 1),
     (8, 'evidence_complete', 0::numeric, (n.unproven + dropped.results)::numeric, n.unproven + dropped.results = 0),
     -- #548: a smoke-test run never passes.
     (9, 'real_pipeline', 1::numeric, (select count(*) from run where run.asker = 'pipeline')::numeric,
         exists (select 1 from run where run.asker = 'pipeline')),
     -- #548: nor does a run that did not check whether its documents changed.
     (10, 'documents_unchanged', 1::numeric, (select count(*) from run where run.corpus_check = 'unchanged')::numeric,
         exists (select 1 from run where run.corpus_check = 'unchanged'))
   ) as v(ordinal, check_id, required, actual, passed)
$$;
comment on function toi_control.expert_publish_gate_v1(uuid, text, text, uuid) is
  'F36 gate for one run: one row per §14.1 check, computed from stored rows. A case counts only while its sources are current and none of them is synthetic (#817). An answer is correct only when it cited an expected passage and the lead''s current mark says so, and a smoke-test run never passes (#548). A null actual means the fact is not recorded, which never passes. A run counts only when it found its documents unchanged from its first case to its last (#548).';

commit;
