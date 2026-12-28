-- T-312 (#548, ruling of 2026-12-28): an eval run notices when the documents its expert can search change.
--
--   * corpus_fingerprint_v1 returns a hash that stands for those documents, read with the caller's own rights. The run
--     reads it before each case and after the last. Another value means that something changed.
--   * eval_runs says whether a run was checked from start to end, and why a discarded run was given up. The hash is
--     never stored: two equal ones would show that two people can read the same documents.
--   * record_eval_run_v1 stores both. Its body is the one in 20261228070000 plus the part marked documents_checked.
--   * expert_publish_gate_v1 refuses a run that was not checked. Its body is the one in 20261227070000 plus check 10.
--
-- What documents_checked proves: that the caller said so, as with asker. The database cannot see which code ran.
-- pgTAP: 211_eval_document_changes.

begin;

-- ---------------------------------------------------------------- 1. the hash
/**
 * The passages counted here are the ones search_corpus_v1 can return for the same service and collections: pgTAP 211
 * compares the counts. Triggers keep the text of a version and of its passages fixed, so ids, classes, authority and
 * the number of passages are enough. A document the caller may not read is not counted, so its change shows nowhere.
 */
create function public.corpus_fingerprint_v1(
  p_organisation_id uuid,
  p_service_key text,
  p_collection_ids uuid[]
) returns table (
  o_fingerprint text,
  o_versions integer,
  o_passages integer
)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  if auth.uid() is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  -- The right that recording a run needs, its only use.
  if not public.member_has_evals_review(v_organisation, 'write') then
    raise exception 'not permitted to run evals' using errcode = '42501';
  end if;
  -- An empty scope would mean the whole workspace to search_corpus_v1, and nothing here.
  if nullif(btrim(p_service_key), '') is null or coalesce(cardinality(p_collection_ids), 0) = 0 then
    raise exception 'a service and at least one collection are required' using errcode = '22023';
  end if;

  return query
  -- Each table is read once, as in search_corpus_v1 (#1010).
  with readable_sources as materialized (
    select s.id
      from public.knowledge_sources s
     where s.organisation_id = v_organisation
       and s.lifecycle_state = 'active'
  ), readable_versions as materialized (
    select v.id, v.source_id, v.collection_id, v.data_class, v.authority
      from public.source_versions v
     where v.organisation_id = v_organisation
       and v.state = 'published'
       and v.published_at is not null
  ), readable_collections as materialized (
    select col.id
      from public.knowledge_collections col
     where col.organisation_id = v_organisation
       and col.id = any (p_collection_ids)
       and col.service_key = p_service_key
  ), versions as (
    select v.id, v.data_class, v.authority, count(*)::integer as passages,
           max(public.data_class_rank(c.data_class)) as top_class
      from public.knowledge_chunks c
      join readable_versions v on v.id = c.source_version_id
      join readable_sources s on s.id = v.source_id
      join readable_collections col on col.id = v.collection_id
     where c.organisation_id = v_organisation
     group by v.id, v.data_class, v.authority
  )
  select encode(sha256(convert_to(coalesce(string_agg(
           concat_ws('|', d.id, d.data_class, d.authority, d.passages, d.top_class), E'\n' order by d.id), ''), 'UTF8')), 'hex'),
         count(*)::integer,
         coalesce(sum(d.passages), 0)::integer
    from versions d;
end;
$$;
comment on function public.corpus_fingerprint_v1(uuid, text, uuid[]) is
  'T-312 (#548): a hash that stands for the published documents the caller can search in these collections. For an eval run, to notice a change; needs evals.review write. Never store, log or show it.';
revoke all on function public.corpus_fingerprint_v1(uuid, text, uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.corpus_fingerprint_v1(uuid, text, uuid[]) to authenticated;

-- ---------------------------------------------------------------- 2. what a run says about it
alter table public.eval_runs
  add column documents_checked boolean not null default false,
  add column discard_reason text
    constraint eval_runs_discard_reason_valid check (
      discard_reason is null
      or (status = 'discarded' and discard_reason in (
        'corpus_generation_changed', 'index_generations_changed', 'documents_changed', 'documents_unreadable')));
comment on column public.eval_runs.documents_checked is
  'The caller stated that the documents this expert can search were the same before each case and after the last (#548). A run that did not say was not checked.';
comment on column public.eval_runs.discard_reason is
  'Why a discarded run was given up (#548). documents_unreadable is a failed read, not a change. Null on a run recorded before this column.';

-- ---------------------------------------------------------------- 3. recording it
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
  v_checked jsonb;
  v_discard text;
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

  -- #548: whether the run saw the same documents from start to end, and why a discarded run was given up.
  v_checked := coalesce(nullif(p_run -> 'documents_checked', 'null'::jsonb), 'false'::jsonb);
  if jsonb_typeof(v_checked) <> 'boolean' then
    raise exception 'eval run documents_checked must be true or false' using errcode = '22023';
  end if;
  if v_checked = 'true'::jsonb and (v_asker <> 'pipeline' or v_status <> 'completed') then
    raise exception 'only a completed pipeline eval run has checked documents' using errcode = '22023';
  end if;
  v_discard := p_run ->> 'discard_reason';
  if v_discard is not null and (v_status <> 'discarded' or v_discard not in (
    'corpus_generation_changed', 'index_generations_changed', 'documents_changed', 'documents_unreadable')) then
    raise exception 'eval run discard_reason does not fit the run' using errcode = '22023';
  end if;

  insert into public.eval_runs (
    organisation_id, expert_key, expert_version, chain_config, corpus_generation,
    status, started_at, finished_at, asker, index_generations, documents_checked, discard_reason
  ) values (
    v_org, v_expert, v_version, v_chain, v_corpus,
    v_status, now(), now(), v_asker,
    array(select distinct (g.entry #>> '{}')::integer from jsonb_array_elements(v_generations) as g(entry) order by 1),
    v_checked::boolean, v_discard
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
comment on function public.record_eval_run_v1(uuid, jsonb, jsonb) is
  'Append-only F35 run writer: one new eval_runs row plus per-case eval_results and the run''s own eval audit '
  '(#832). Each result may name the chain position and tier label that answered (#475). Reruns never update prior rows. '
  'Each case must be approved by someone who is still an active evals.review write/admin holder (same rule as export). '
  'A case withheld from the caller (ADR-0016) is refused exactly as an unknown id is (#834). '
  'A run that names no asker is recorded as a smoke test, and one that does not say its documents were checked as '
  'not checked. The publication gate refuses both (#548).';
revoke all on function public.record_eval_run_v1(uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.record_eval_run_v1(uuid, jsonb, jsonb) to authenticated;

-- ---------------------------------------------------------------- 4. the gate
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
    select r.id, r.organisation_id, r.expert_key, r.finished_at, r.asker, r.documents_checked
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
     -- #548: nor does a run that cannot say that its documents stayed the same.
     (10, 'documents_checked', 1::numeric, (select count(*) from run where run.documents_checked)::numeric,
         exists (select 1 from run where run.documents_checked))
   ) as v(ordinal, check_id, required, actual, passed)
$$;
comment on function toi_control.expert_publish_gate_v1(uuid, text, text, uuid) is
  'F36 gate for one run: one row per §14.1 check, computed from stored rows. A case counts only while its sources are current and none of them is synthetic (#817). An answer is correct only when it cited an expected passage and the lead''s current mark says so. A smoke-test run never passes, and neither does a run whose documents were not checked for changes (#548). A null actual means the fact is not recorded, which never passes.';
revoke all on function toi_control.expert_publish_gate_v1(uuid, text, text, uuid)
  from public, anon, authenticated, service_role, toi_control_plane;

commit;
