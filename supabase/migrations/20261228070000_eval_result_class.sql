-- T-312 (#603, owner decision 2026-12-24): every eval result carries a data class (AGENTS.md §4 rule 4).
--
--   * eval_results.data_class is the highest of the case's class, the classes of the passages cited as evidence,
--     and a class the caller states. Existing rows get the class of their case.
--   * A trigger keeps a new row at or above the class of its case, whoever writes it.
--   * record_eval_run_v1 refuses evidence that is more than a place in a document. Its body is the one in
--     eval_answers plus the parts marked #603.
--   * Reads stay as they are. Request roles do not get the column: a class above the case's says that a
--     passage was used which the reader may not be able to open (ADR-0027).
-- pgTAP: 203_eval_result_class.
begin;

alter table public.eval_results
  add column data_class text constraint eval_results_data_class_valid check (public.data_class_is_valid(data_class));
update public.eval_results res
   set data_class = c.data_class
  from public.eval_cases c
 where c.id = res.case_id and c.organisation_id = res.organisation_id;
alter table public.eval_results alter column data_class set not null;
comment on column public.eval_results.data_class is
  'The highest class among the case, the cited passages, the stored answer and what the caller stated when the run was recorded (#603, §6.2). It limits which providers may receive the row; it is not a permission. Not granted to request roles.';

create function public.eval_results_keep_case_class()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_case_class text;
begin
  select c.data_class into v_case_class
    from public.eval_cases c
   where c.id = new.case_id and c.organisation_id = new.organisation_id;
  if new.data_class is null or public.data_class_rank(new.data_class) < public.data_class_rank(v_case_class) then
    new.data_class := v_case_class;
  end if;
  return new;
end;
$$;
comment on function public.eval_results_keep_case_class() is
  'Trigger: a new eval result is never below the class of its case (#603). Granted to nobody.';
revoke all on function public.eval_results_keep_case_class() from public, anon, authenticated, service_role;
create trigger eval_results_keep_case_class before insert on public.eval_results
  for each row execute function public.eval_results_keep_case_class();

/**
 * The class of one passage that a result cites, for record_eval_run_v1. An entry has the shape a case stores
 * (ADR-0018): a kind, two ids and a span. An unknown passage, another tenant's and one in a project the caller is
 * not in get one answer. The state of the source does not matter, so a document replaced during a run does not
 * lose the run (#834). No message repeats what was sent.
 */
create function public.eval_result_passage_class(p_ref jsonb)
returns text language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  c_place constant text := '^[0-9]{1,9}$';
  v_span jsonb;
  v_class text;
begin
  if jsonb_typeof(p_ref) = 'object' and jsonb_typeof(p_ref -> 'span') = 'object' then
    v_span := p_ref -> 'span';
  end if;
  if v_span is null
     or (p_ref - array['kind', 'sourceVersionId', 'chunkId', 'span']) <> '{}'::jsonb
     or (v_span - array['startChar', 'endChar']) <> '{}'::jsonb
     or p_ref ->> 'kind' is distinct from 'chunk'
     or coalesce(p_ref ->> 'sourceVersionId', '') !~* c_uuid
     or coalesce(p_ref ->> 'chunkId', '') !~* c_uuid
     or jsonb_typeof(v_span -> 'startChar') is distinct from 'number'
     or jsonb_typeof(v_span -> 'endChar') is distinct from 'number'
     or v_span ->> 'startChar' !~ c_place
     or v_span ->> 'endChar' !~ c_place then
    raise exception 'eval result evidence must say only where a passage is' using errcode = '22023';
  end if;
  if (v_span ->> 'endChar')::integer < (v_span ->> 'startChar')::integer then
    raise exception 'eval result evidence must say only where a passage is' using errcode = '22023';
  end if;

  select case when public.data_class_rank(k.data_class) > public.data_class_rank(v.data_class)
              then k.data_class else v.data_class end
    into v_class
    from public.knowledge_chunks k
    join public.source_versions v on v.id = k.source_version_id and v.organisation_id = k.organisation_id
   where k.id = (p_ref ->> 'chunkId')::uuid
     and v.id = (p_ref ->> 'sourceVersionId')::uuid
     and k.organisation_id = public.current_organisation_id()
     and public.user_in_collection_audience(v.collection_id);
  if not found then
    raise exception 'eval result evidence names an unknown passage' using errcode = '22023';
  end if;
  return v_class;
end;
$$;
comment on function public.eval_result_passage_class(jsonb) is
  'The class of one passage cited by an eval result, for record_eval_run_v1 (#603). Refuses anything but a place in a document. Granted to nobody.';
revoke all on function public.eval_result_passage_class(jsonb) from public, anon, authenticated, service_role;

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

  insert into public.eval_runs (
    organisation_id, expert_key, expert_version, chain_config, corpus_generation,
    status, started_at, finished_at, asker, index_generations
  ) values (
    v_org, v_expert, v_version, v_chain, v_corpus,
    v_status, now(), now(), v_asker,
    array(select distinct (g.entry #>> '{}')::integer from jsonb_array_elements(v_generations) as g(entry) order by 1)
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

commit;
