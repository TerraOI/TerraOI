-- T-312 (#548 part 2): the answers of a pipeline run are kept, so that the UAV or GPR lead can mark them.
-- Ruling: https://github.com/TerraOI/TerraOI/issues/1009 (owner, 2026-12-27), option 1, kept for 90 days.
-- ADR-0027 has the decision and its reasons.
--
--   * eval_answers: one row for each result whose answer was observed. No request role can read the table.
--   * record_eval_run_v1 writes the rows with the run. Its body is the one in eval_scoring plus one block.
--   * get_eval_answer_v1 returns one answer to a lead who may read the case and every source behind the answer.
--   * record_eval_mark_v1 refuses a mark from someone who cannot read the answer. Its body is the one in
--     eval_marks plus one condition.
--   * list_eval_marking_runs_v1 and list_eval_marking_cases_v1 show what there is to mark. They return no answer.
--   * erase_conversation_v1 and erase_document_v1 (#687, ADR-0029) delete the answers that hold erased text. Their
--     bodies are the ones in erase_conversation and erase_document plus one call each.
--   * pg_cron deletes answers past their time. The read already refuses them before that.
--
-- WHICH SOURCES COUNT. The model wrote the claims and the summary after reading every passage the search
-- returned. The verifier accepts a claim or a summary that is only partly supported, so text from a passage
-- that nothing cites can survive in them. A refusal, and a note such as "used 8 of 12 retrieved chunks", also
-- says something about passages that nothing cites. So the check covers every source version the answer was
-- composed from, not only the cited ones. Their ids are kept for that check and are never returned.
--
-- NO ANSWER TEXT IN ERRORS. A constraint violation puts the whole row in the error's DETAIL, which reaches the
-- caller and the database log. store_eval_answer turns each one into a fixed message.
-- pgTAP: 183_eval_answers.

begin;

-- ---------------------------------------------------------------- the table
create table public.eval_answers (
  result_id uuid primary key,
  organisation_id uuid not null,
  answer jsonb not null check (jsonb_typeof(answer) = 'object' and octet_length(answer::text) <= 262144),
  data_class text not null check (public.data_class_is_valid(data_class)),
  input_version_ids uuid[] not null check (cardinality(input_version_ids) <= 256),
  created_at timestamptz not null default now(),
  constraint eval_answers_result_fk
    foreign key (result_id, organisation_id)
    references public.eval_results (id, organisation_id) on delete cascade
);
comment on table public.eval_answers is
  'The verified answer of one pipeline eval result, for the lead who marks it (#1009, ADR-0027). Read only through get_eval_answer_v1. Deleted after 90 days.';
comment on column public.eval_answers.input_version_ids is
  'Every source version the answer was composed from, cited or not. For the read check only, never returned.';
comment on column public.eval_answers.data_class is
  'The highest class among the question, the case and the inputs when the run was recorded (§6.2). A source raised above it later hides the answer.';
alter table public.eval_answers enable row level security;
revoke all on table public.eval_answers from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- how long an answer is kept
create function public.eval_answer_is_kept(p_created_at timestamptz)
returns boolean language sql stable set search_path = pg_catalog, pg_temp as $$
  select p_created_at > now() - interval '90 days'
$$;
comment on function public.eval_answer_is_kept(timestamptz) is
  'The one rule for how long an eval answer lives (#1009): 90 days from its run, also after its release is published or withdrawn. The read and the clean-up both ask it. Granted to nobody.';

-- ---------------------------------------------------------------- the write
/**
 * Stores the answer of one new result, called by record_eval_run_v1 in its transaction. The class is the
 * highest of what the answer declares, its case, and what its sources have now. A cited version is always
 * counted among the inputs.
 */
create function public.store_eval_answer(p_result_id uuid, p_answer jsonb, p_input_version_ids jsonb)
returns void language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_evidence jsonb;
  v_inputs uuid[];
  v_class text;
begin
  if jsonb_typeof(p_answer) is distinct from 'object'
     or coalesce(p_answer ->> 'status', '') not in ('answered', 'partial', 'refused', 'unavailable')
     or not coalesce(public.data_class_is_valid(p_answer ->> 'dataClass'), false)
     or jsonb_typeof(p_answer -> 'claims') is distinct from 'array'
     or jsonb_typeof(p_input_version_ids) is distinct from 'array' then
    raise exception 'eval result answer is malformed' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_answer -> 'claims') as c(claim)
              where jsonb_typeof(c.claim -> 'evidence') is distinct from 'array') then
    raise exception 'eval result answer is malformed' using errcode = '22023';
  end if;

  -- #629: only a chunk citation has a rule for who may read it.
  v_evidence := jsonb_path_query_array(p_answer, 'strict $.claims[*].evidence[*]');
  if exists (select 1 from jsonb_array_elements(v_evidence) as e(ref)
              where e.ref ->> 'kind' is distinct from 'chunk' or coalesce(e.ref ->> 'sourceVersionId', '') !~* c_uuid)
     or exists (select 1 from jsonb_array_elements(p_input_version_ids) as i(ref)
                 where coalesce(i.ref #>> '{}', '') !~* c_uuid) then
    raise exception 'eval result answer is malformed' using errcode = '22023';
  end if;
  v_inputs := array(select (e.ref ->> 'sourceVersionId')::uuid from jsonb_array_elements(v_evidence) as e(ref)
                    union
                    select (i.ref #>> '{}')::uuid from jsonb_array_elements(p_input_version_ids) as i(ref));

  -- #687: a run can end after a document or a case behind its answer was erased. Its result is kept without the
  -- answer. The locks make an erasure that is going on finish first, or wait and then delete this answer.
  perform 1 from public.source_versions v
    where v.id = any (v_inputs) order by v.source_id, v.version_number for key share;
  perform 1
     from public.eval_results res
     join public.eval_cases c on c.id = res.case_id and c.organisation_id = res.organisation_id
    where res.id = p_result_id and c.status = 'approved' for share of c;
  if not found or exists (select 1 from public.source_versions v
                           where v.id = any (v_inputs) and v.state in ('deleting', 'deleted')) then
    return;
  end if;

  select k.class into v_class
    from (select p_answer ->> 'dataClass' as class
          union all
          select c.data_class
            from public.eval_results res
            join public.eval_cases c on c.id = res.case_id and c.organisation_id = res.organisation_id
           where res.id = p_result_id
          union all
          select v.data_class
            from public.eval_results res
            join public.source_versions v on v.organisation_id = res.organisation_id
           where res.id = p_result_id and v.id = any (v_inputs)) as k
   order by public.data_class_rank(k.class) desc
   limit 1;

  begin
    insert into public.eval_answers (result_id, organisation_id, answer, data_class, input_version_ids)
    select res.id, res.organisation_id, jsonb_set(p_answer, '{dataClass}', to_jsonb(v_class)), v_class, v_inputs
      from public.eval_results res
     where res.id = p_result_id;
  exception when check_violation then
    raise exception 'eval result answer is malformed' using errcode = '22023';
  end;
end;
$$;
comment on function public.store_eval_answer(uuid, jsonb, jsonb) is
  'Stores the answer of one pipeline eval result for record_eval_run_v1 (#1009). Every refusal is one fixed message that repeats nothing of the answer. Granted to nobody.';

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
      answered_chain_position, answered_capability_tier, expected_ranks, cited_expected
    ) values (
      v_org, v_run_id, v_case_id, v_score, v_failure, v_evidence,
      v_position, v_tier, v_ranks, v_cited
    ) returning id into v_result_id;

    -- #1009: the answer, for the lead who marks this run. A smoke test has none to store.
    if coalesce(jsonb_typeof(v_item -> 'answer'), 'null') <> 'null' then
      if v_asker <> 'pipeline' then
        raise exception 'a smoke-test eval result carries no answer' using errcode = '22023';
      end if;
      perform public.store_eval_answer(v_result_id, v_item -> 'answer', v_item -> 'answer_input_version_ids');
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
  'A run that names no asker is recorded as a smoke test, which the publication gate refuses (#548). '
  'A pipeline result may carry its answer, which store_eval_answer keeps for the lead who marks it (ADR-0027).';
revoke all on function public.record_eval_run_v1(uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.record_eval_run_v1(uuid, jsonb, jsonb) to authenticated;

-- ---------------------------------------------------------------- the read
/**
 * The result whose answer the caller may read now, or null. Everything that shows or marks an answer asks
 * this. Null has one meaning for the caller, whatever the reason: no such answer.
 */
create function public.readable_eval_answer(p_run_id uuid, p_case_id uuid)
returns uuid language sql stable security definer set search_path = public, pg_temp as $$
  select a.result_id
    from public.eval_answers a
    join public.eval_results res on res.id = a.result_id and res.organisation_id = a.organisation_id
   where res.run_id = p_run_id
     and res.case_id = p_case_id
     and res.organisation_id = public.current_organisation_id()
     and public.is_active_member(res.organisation_id)
     and public.member_has_evals_review(res.organisation_id, 'write')
     -- The rule eval_results has: the case is readable (ADR-0016) and its sources are current.
     and public.eval_case_source_state(res.case_id) in ('none', 'current')
     and public.eval_answer_is_kept(a.created_at)
     -- Chat's rule for a stored answer (#555): one source the reader may not open withholds it whole.
     -- A source raised above the stored class hides it too, as it does an approved note (#938).
     and not exists (
       select 1
         from unnest(a.input_version_ids) as i(version_id)
         left join public.source_versions v on v.id = i.version_id and v.organisation_id = a.organisation_id
        where not public.source_version_is_readable(i.version_id)
           or public.data_class_rank(v.data_class) > public.data_class_rank(a.data_class)
     )
$$;
comment on function public.readable_eval_answer(uuid, uuid) is
  'The eval result whose stored answer the caller may read now: an active member with evals.review at write, who may read the case and every source the answer was composed from (#1009, ADR-0027). Null for anything else. Granted to nobody.';

create function public.get_eval_answer_v1(p_organisation_id uuid, p_run_id uuid, p_case_id uuid)
returns table (answer jsonb, data_class text)
-- volatile, not stable: it sets the tenant scope (FAQ-0011).
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);
  return query
    select a.answer, a.data_class
      from public.eval_answers a
     where a.result_id = public.readable_eval_answer(p_run_id, p_case_id);
end;
$$;
comment on function public.get_eval_answer_v1(uuid, uuid, uuid) is
  'The stored answer of one case in one pipeline eval run, for the lead who marks it (#1009, ADR-0027). No row, and no reason, for an answer that is withheld, past its time or was never stored.';

-- ---------------------------------------------------------------- the mark
create or replace function public.record_eval_mark_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_case_id uuid,
  p_correct boolean,
  p_unsupported_claims integer
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_actor uuid;
  v_run public.eval_runs%rowtype;
  v_case_type text;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  v_actor := auth.uid();
  if v_actor is null or v_org is null or not public.is_active_member(v_org) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.member_has_evals_review(v_org, 'write') then
    raise exception 'not permitted to record eval marks' using errcode = '42501';
  end if;

  -- An unknown run or case, another tenant's, and a case withheld from the caller (ADR-0016) get one answer.
  select c.case_type into v_case_type
    from public.eval_results res
    join public.eval_cases c
      on c.id = res.case_id
     and c.organisation_id = res.organisation_id
   where res.organisation_id = v_org
     and res.run_id = p_run_id
     and res.case_id = p_case_id
     and public.eval_case_source_state(c.id) is not null;
  if not found then
    raise exception 'not permitted to record eval marks' using errcode = '42501';
  end if;

  if p_unsupported_claims is null or p_unsupported_claims < 0 then
    raise exception 'the number of unsupported claims must be 0 or more' using errcode = '22023';
  end if;
  if (p_correct is not null) <> (v_case_type = 'answerable') then
    raise exception 'an answerable case is marked correct or not, and no other case is' using errcode = '22023';
  end if;

  select * into v_run from public.eval_runs r where r.id = p_run_id and r.organisation_id = v_org;
  if v_run.status <> 'completed' or v_run.asker <> 'pipeline' then
    raise exception 'only a completed run of the real pipeline can be marked' using errcode = '23514';
  end if;

  -- publish_expert_release_v1 locks this row `for update` before it reads the marks, and keeps it until it
  -- commits. So a mark is either stored before the gate reads, or waits here and then sees the publication.
  perform 1
     from public.expert_definitions ed
    where ed.expert_key = v_run.expert_key
      and ed.version = v_run.expert_version
      for share;
  if not found then
    -- The caller of record_eval_run_v1 names the version, so a text of its own here would tell which versions exist.
    raise exception 'not permitted to record eval marks' using errcode = '42501';
  end if;
  if exists (
    select 1 from toi_control.expert_publications p
     where p.evidence_organisation_id = v_org and p.eval_run_id = p_run_id
  ) then
    raise exception 'a release was published with this eval run' using errcode = '23514';
  end if;

  -- #1009: only someone who can read the answer now may mark it. Last, so access that ended while this waited is
  -- seen. An answer the caller may not read is refused as an unknown one is.
  if public.readable_eval_answer(p_run_id, p_case_id) is null then
    raise exception 'not permitted to record eval marks' using errcode = '42501';
  end if;

  insert into public.eval_marks (organisation_id, run_id, case_id, correct, unsupported_claims, marked_by)
  values (v_org, p_run_id, p_case_id, p_correct, p_unsupported_claims, v_actor);
end;
$$;
comment on function public.record_eval_mark_v1(uuid, uuid, uuid, boolean, integer) is
  'Scoped, append-only: an evals.review write holder marks one answer of a completed pipeline run whose stored answer they can read at that moment (#548, #1009). Correct or not for an answerable case only, and a claim count for every case. A case withheld from the caller (ADR-0016) is refused exactly as an unknown id is. Refused with 23514 once a release was published with the run.';
revoke all on function public.record_eval_mark_v1(uuid, uuid, uuid, boolean, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.record_eval_mark_v1(uuid, uuid, uuid, boolean, integer) to authenticated;

-- ---------------------------------------------------------------- what there is to mark
/**
 * The cases of one completed pipeline run that the caller may read (the rule eval_results has), each with its
 * current mark: the one the gate uses. A pilot case, and one that was edited or approved again after the run, is
 * not counted by the gate, so it is left out. Whether the
 * answer can be read is not said here.
 */
create function public.eval_marking_cases(p_run_id uuid)
returns table (
  case_id uuid,
  case_key text,
  case_type text,
  question text,
  marked_correct boolean,
  unsupported_claims integer,
  marked_at timestamptz,
  marked_by_caller boolean
)
language sql stable security definer set search_path = public, pg_temp as $$
  select c.id, c.case_key, c.case_type, c.question, mark.correct, mark.unsupported_claims,
         case when mark.unsupported_claims is not null then newest.marked_at end,
         case when mark.unsupported_claims is not null then newest.marked_by = auth.uid() end
    from public.eval_runs r
    join public.eval_results res on res.run_id = r.id and res.organisation_id = r.organisation_id
    join public.eval_cases c on c.id = res.case_id and c.organisation_id = res.organisation_id
    left join lateral toi_control.eval_current_mark_v1(res.organisation_id, res.run_id, res.case_id) as mark on true
    left join lateral (
      select m.marked_at, m.marked_by
        from public.eval_marks m
       where m.run_id = res.run_id and m.case_id = res.case_id
       order by m.id desc
       limit 1
    ) as newest on true
   where r.id = p_run_id
     and r.organisation_id = public.current_organisation_id()
     and r.status = 'completed'
     and r.asker = 'pipeline'
     and public.is_active_member(r.organisation_id)
     and public.member_has_evals_review(r.organisation_id, 'write')
     and c.origin <> 'pilot'
     -- The gate's condition: after an edit and a new approval (#674) the question is no longer the one that was
     -- answered, and no mark on this result can count.
     and c.status = 'approved'
     and c.approved_at <= r.finished_at
     and public.eval_case_source_state(c.id) in ('none', 'current')
$$;
comment on function public.eval_marking_cases(uuid) is
  'The cases of one completed pipeline eval run that the caller may mark, with their current marks (#548). Granted to nobody.';

create function public.list_eval_marking_cases_v1(p_organisation_id uuid, p_run_id uuid)
returns table (
  case_id uuid,
  case_key text,
  case_type text,
  question text,
  marked_correct boolean,
  unsupported_claims integer,
  marked_at timestamptz,
  marked_by_caller boolean
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);
  return query select l.* from public.eval_marking_cases(p_run_id) as l order by l.case_key, l.case_id;
end;
$$;
comment on function public.list_eval_marking_cases_v1(uuid, uuid) is
  'The cases of one completed pipeline eval run for the lead who marks it: question, type and current mark (#548, T-303). No answer, and no row for a run or a case that is withheld or unknown.';

create function public.list_eval_marking_runs_v1(p_organisation_id uuid)
returns table (
  run_id uuid,
  expert_key text,
  expert_version text,
  finished_at timestamptz,
  case_count integer,
  unmarked_count integer
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);
  return query
    select r.id, r.expert_key, r.expert_version, r.finished_at, n.cases, n.unmarked
      from (select er.*
              from public.eval_runs er
             where er.organisation_id = public.current_organisation_id()
               and er.status = 'completed'
               and er.asker = 'pipeline'
               and er.finished_at is not null
             order by er.finished_at desc, er.id
             limit 20) as r
     cross join lateral (
       select count(*)::integer as cases,
              (count(*) filter (where l.unsupported_claims is null))::integer as unmarked
         from public.eval_marking_cases(r.id) as l
     ) as n
     where n.cases > 0
     order by r.finished_at desc, r.id;
end;
$$;
comment on function public.list_eval_marking_runs_v1(uuid) is
  'The 20 newest completed pipeline eval runs, with how many of the cases the caller may read still have no current mark (#548, T-303). A run with no such case is left out.';

-- ---------------------------------------------------------------- the clean-up
create schema if not exists eval_maintenance;
revoke all on schema eval_maintenance from public, anon, authenticated, service_role;
comment on schema eval_maintenance is
  'Owner-only eval upkeep run by pg_cron (T-312, #1009). Not exposed through the Data API; no request role holds any privilege here.';

create function eval_maintenance.prune_eval_answers() returns integer
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  with gone as (
    delete from public.eval_answers a
     where not public.eval_answer_is_kept(a.created_at)
    returning 1
  )
  select count(*)::integer from gone;
$$;
comment on function eval_maintenance.prune_eval_answers() is
  'Deletes eval answers that are 90 days old, across tenants; returns how many. The results and the marks stay. Owner only; pg_cron runs it daily (#1009).';

create extension if not exists pg_cron;
select cron.schedule('prune-eval-answers', '29 3 * * *', 'select eval_maintenance.prune_eval_answers()');

-- ---------------------------------------------------------------- the erasures (#687)
/** Deletes the answers of the given cases, and those composed from one of the given versions, cited or not. */
create function public.erase_eval_answers(p_organisation_id uuid, p_case_ids uuid[], p_version_ids uuid[])
returns void language sql volatile security definer set search_path = '' as $$
  delete from public.eval_answers a
   where a.organisation_id = p_organisation_id
     and (a.input_version_ids && p_version_ids
          or exists (select 1 from public.eval_results res
                      where res.id = a.result_id and res.organisation_id = a.organisation_id
                        and res.case_id = any (p_case_ids)))
$$;
comment on function public.erase_eval_answers(uuid, uuid[], uuid[]) is
  'Deletes the stored eval answers that hold erased text, for erase_conversation_v1 and erase_document_v1 (#687). The results and the marks stay. Granted to nobody.';

create or replace function toi_control.erase_conversation_v1(
  p_organisation_id uuid,
  p_conversation_id uuid,
  p_reason text,
  p_requested_by text
) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid;
  v_runs uuid[];
  v_messages uuid[];
  v_cases uuid[];
begin
  if p_organisation_id is null or p_conversation_id is null then
    raise exception 'p_organisation_id and p_conversation_id are required' using errcode = '22023';
  end if;
  if p_reason is null or p_reason not in ('person', 'tenant', 'retention', 'legal') then
    raise exception 'p_reason must be person, tenant, retention or legal' using errcode = '22023';
  end if;
  if p_requested_by is null or char_length(btrim(p_requested_by)) not between 1 and 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  -- Runs first, then the conversation: a run being completed holds its row and then touches the
  -- conversation. With the conversation locked, no message or run can be added to it.
  perform 1 from public.agent_runs r
    where r.conversation_id = p_conversation_id and r.organisation_id = p_organisation_id
    order by r.id for update;
  perform 1 from public.conversations c
    where c.id = p_conversation_id and c.organisation_id = p_organisation_id for update;
  if not found then
    select e.id into v_id from toi_control.erasures e
     where e.kind = 'conversation' and e.organisation_id = p_organisation_id and e.subject_id = p_conversation_id
     order by e.erased_at desc, e.id limit 1;
    if v_id is null then
      raise exception 'no such conversation in this organisation' using errcode = 'P0002';
    end if;
    return v_id;
  end if;

  select coalesce(array_agg(r.id), '{}') into v_runs from public.agent_runs r
   where r.conversation_id = p_conversation_id and r.organisation_id = p_organisation_id;
  select coalesce(array_agg(m.id), '{}') into v_messages from public.messages m
   where m.conversation_id = p_conversation_id and m.organisation_id = p_organisation_id;
  select coalesce(array_agg(c.id), '{}') into v_cases from public.eval_cases c
   where c.organisation_id = p_organisation_id
     and (c.derived_from_run_id = any (v_runs) or c.derived_from_message_id = any (v_messages));

  insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
  values ('conversation', p_organisation_id, p_conversation_id, p_reason, btrim(p_requested_by), session_user::text,
    jsonb_build_object(
      'messages', cardinality(v_messages),
      'runs', cardinality(v_runs),
      'evidence', (select count(*) from public.agent_run_evidence e where e.run_id = any (v_runs)),
      'feedback', (select count(*) from public.chat_feedback f where f.run_id = any (v_runs)),
      'evalCases', cardinality(v_cases),
      'savedNotesKept', (select count(*) from public.knowledge_submissions s
                          where s.organisation_id = p_organisation_id and s.agent_run_id = any (v_runs))))
  returning id into v_id;

  -- The copied cases stay as rows, because eval results name them.
  update public.eval_cases
     set question = 'Erased with its conversation.', payload = '{}'::jsonb,
         status = 'drafted', approved_by = null, approved_at = null, updated_at = now()
   where organisation_id = p_organisation_id and id = any (v_cases);
  update public.eval_reviews set edits = '{}'::jsonb
   where organisation_id = p_organisation_id and case_id = any (v_cases);
  perform public.erase_eval_answers(p_organisation_id, v_cases, '{}');

  delete from public.agent_run_evidence where organisation_id = p_organisation_id and run_id = any (v_runs);
  -- Cascades to the answers' messages and to chat_feedback.
  delete from public.agent_runs where organisation_id = p_organisation_id and id = any (v_runs);
  delete from public.messages where organisation_id = p_organisation_id and id = any (v_messages);
  delete from public.conversations where organisation_id = p_organisation_id and id = p_conversation_id;
  return v_id;
end;
$$;

create or replace function toi_control.erase_document_v1(
  p_organisation_id uuid,
  p_source_id uuid,
  p_reason text,
  p_requested_by text
) returns table (o_erasure_id uuid, o_state text, o_files_to_delete text[])
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_source public.knowledge_sources%rowtype;
  v_versions uuid[];
  v_runs uuid[];
  v_cases uuid[];
  v_files text[];
  v_marks text[];
begin
  if p_organisation_id is null or p_source_id is null then
    raise exception 'p_organisation_id and p_source_id are required' using errcode = '22023';
  end if;
  if p_reason is null or p_reason not in ('person', 'tenant', 'retention', 'legal') then
    raise exception 'p_reason must be person, tenant, retention or legal' using errcode = '22023';
  end if;
  if p_requested_by is null or char_length(btrim(p_requested_by)) not between 1 and 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  -- The lock order of revoke_source_v1 (#688): open jobs, source, versions.
  perform 1 from public.ingestion_jobs j
    where j.organisation_id = p_organisation_id
      and j.status in ('queued', 'leased', 'running')
      and j.source_version_id in (select v.id from public.source_versions v
                                   where v.organisation_id = p_organisation_id and v.source_id = p_source_id)
    order by j.id for update;
  select * into v_source from public.knowledge_sources s
    where s.id = p_source_id and s.organisation_id = p_organisation_id for update;
  if not found then
    raise exception 'no such document in this organisation' using errcode = 'P0002';
  end if;
  if v_source.kind = 'connector' then
    raise exception 'a connector document cannot be erased here: its text also lives in the connected system' using errcode = '0A000';
  end if;
  perform 1 from public.source_versions v
    where v.organisation_id = p_organisation_id and v.source_id = p_source_id
    order by v.version_number for update;
  select coalesce(array_agg(v.id), '{}') into v_versions from public.source_versions v
   where v.organisation_id = p_organisation_id and v.source_id = p_source_id;

  -- A test case or an eval result names the version in its JSON.
  select coalesce(array_agg('%' || v.id || '%'), '{}') into v_marks from unnest(v_versions) as v(id);
  select coalesce(array_agg(c.id), '{}') into v_cases from public.eval_cases c
   where c.organisation_id = p_organisation_id
     and (c.payload::text ilike any (v_marks)
          or exists (select 1 from public.eval_reviews r
                      where r.case_id = c.id and r.edits::text ilike any (v_marks)));

  if v_source.lifecycle_state <> 'deleted' then
    select coalesce(array_agg(distinct e.run_id), '{}') into v_runs from public.agent_run_evidence e
     where e.organisation_id = p_organisation_id and e.source_version_id = any (v_versions);

    insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
    values ('document', p_organisation_id, p_source_id, p_reason, btrim(p_requested_by), session_user::text,
      jsonb_build_object(
        'versions', cardinality(v_versions),
        'chunks', (select count(*) from public.knowledge_chunks c where c.source_version_id = any (v_versions)),
        'artifacts', (select count(*) from public.extraction_artifacts a where a.source_version_id = any (v_versions)),
        'answers', cardinality(v_runs),
        'evalCases', cardinality(v_cases),
        'citingNotesKept', (select count(*) from public.knowledge_submissions s
                             where s.organisation_id = p_organisation_id and s.cited_source_version_ids && v_versions)))
    returning id into o_erasure_id;

    update public.knowledge_sources
       set lifecycle_state = 'deleted', deleted_at = now(), revoked_at = coalesce(revoked_at, now()),
           current_version_id = null, external_id = null
     where id = p_source_id;
    update public.source_versions
       set state = 'deleting', revoked_at = coalesce(revoked_at, now()),
           payload = null, body_text = null, failure_note = null
     where id = any (v_versions);
    update public.ingestion_jobs
       set status = 'failed', last_error = 'source_erased', lease_token = null, lease_expires_at = null
     where source_version_id = any (v_versions) and status in ('queued', 'leased', 'running');
    delete from public.knowledge_chunks where source_version_id = any (v_versions);  -- and their vectors
    delete from public.extraction_artifacts where source_version_id = any (v_versions);
    update public.knowledge_review_decisions set reason = null where source_version_id = any (v_versions);
    update public.knowledge_upload_sessions set filename = 'Erased document'
     where organisation_id = p_organisation_id and source_id = p_source_id;
    update public.knowledge_submissions set proposed_text = 'Erased with its source.', review_reason = null
     where organisation_id = p_organisation_id and source_id = p_source_id;
    update public.form_submissions set values_json = '{}'::jsonb, body_text = 'Erased with its source.'
     where organisation_id = p_organisation_id and source_id = p_source_id;

    -- An answer that cites the document was written from it. Its readers have not seen it since the
    -- document was revoked (#555); the quotes of its other sources stay.
    update public.agent_run_evidence
       set quoted_text = 'Erased with its source.', span_start_char = null, span_end_char = null
     where organisation_id = p_organisation_id and source_version_id = any (v_versions);
    update public.agent_runs set answer_json = null
     where organisation_id = p_organisation_id and id = any (v_runs) and answer_json is not null;
    update public.messages set body_text = 'Erased with its source.'
     where organisation_id = p_organisation_id and run_id = any (v_runs) and role = 'assistant';
  end if;

  -- On every call: an eval run that was going on can store its results after the first one.
  update public.eval_cases
     set question = 'Erased with its source.', payload = '{}'::jsonb,
         status = 'drafted', approved_by = null, approved_at = null, updated_at = now()
   where id = any (v_cases);
  update public.eval_reviews set edits = '{}'::jsonb where case_id = any (v_cases);
  update public.eval_results set evidence = '[]'::jsonb
   where organisation_id = p_organisation_id and evidence::text ilike any (v_marks);
  perform public.erase_eval_answers(p_organisation_id, v_cases, v_versions);

  -- A second upload of the same file has its own object and session (#643).
  select coalesce(array_agg(distinct f.object_ref order by f.object_ref), '{}') into v_files
    from (select v.object_ref from public.source_versions v where v.id = any (v_versions)
          union all
          select u.object_ref from public.knowledge_upload_sessions u
           where u.organisation_id = p_organisation_id and u.source_id = p_source_id) f
    join storage.objects o on o.bucket_id = 'knowledge' and o.name = f.object_ref;

  if cardinality(v_files) = 0
     and exists (select 1 from public.source_versions v where v.id = any (v_versions) and v.state = 'deleting') then
    insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
    values ('document_files', p_organisation_id, p_source_id, p_reason, btrim(p_requested_by), session_user::text, '{}');
    update public.source_versions set state = 'deleted', object_ref = 'knowledge/erased/' || id
     where id = any (v_versions);
    update public.knowledge_upload_sessions set object_ref = 'knowledge/erased/' || id
     where organisation_id = p_organisation_id and source_id = p_source_id;
  end if;

  select e.id into o_erasure_id from toi_control.erasures e
   where e.kind = 'document' and e.organisation_id = p_organisation_id and e.subject_id = p_source_id
   order by e.erased_at, e.id limit 1;
  o_state := case when cardinality(v_files) = 0 then 'deleted' else 'deleting' end;
  o_files_to_delete := v_files;
  return next;
end;
$$;

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function
  public.eval_answer_is_kept(timestamptz),
  public.store_eval_answer(uuid, jsonb, jsonb),
  public.readable_eval_answer(uuid, uuid),
  public.get_eval_answer_v1(uuid, uuid, uuid),
  public.eval_marking_cases(uuid),
  public.list_eval_marking_cases_v1(uuid, uuid),
  public.list_eval_marking_runs_v1(uuid),
  public.erase_eval_answers(uuid, uuid[], uuid[]),
  eval_maintenance.prune_eval_answers()
  from public, anon, authenticated, service_role;
grant execute on function
  public.get_eval_answer_v1(uuid, uuid, uuid),
  public.list_eval_marking_cases_v1(uuid, uuid),
  public.list_eval_marking_runs_v1(uuid)
  to authenticated;

commit;
