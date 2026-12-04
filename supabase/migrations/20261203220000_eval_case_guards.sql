-- T-312: two guards on the eval-case writers (follow-up to #287; #243 review N1).
-- Timestamp after 20261203200000, the newest open PR's migration (COORDINATION §3). Does not edit
-- merged migrations: it redefines two functions with `create or replace`, so their grants stay as
-- 20261125100000 / 20261126140000 set them (restated below anyway).
--
-- 1. create_eval_case_draft_v1 accepts only origin `agent_drafted` or `expert_written` (22023
--    otherwise). Pilot rows come only from draft_eval_case_from_feedback_v1, which checks the rated
--    answer's ownership and data class (#254). Before this, any evals.review writer could insert a
--    `pilot` row here without those checks (supervisor follow-up on #287).
-- 2. record_eval_run_v1 scores a case only while its approval is still valid, the same rule
--    export_approved_eval_cases_v1 applies: the approver is still an active member of the case's
--    organization and still holds evals.review at write or admin. Otherwise the whole run is refused
--    with 42501, as for a case that is not approved (#243 N1; T-312 acceptance "an approval by a
--    suspended membership ... is not valid, and its case stays out of the scored set").
--    The collection-entitlement half of that acceptance line is D-20's and is not decided here.

-- ---------------------------------------------------------------- create_eval_case_draft_v1
create or replace function public.create_eval_case_draft_v1(
  p_organisation_id uuid,
  p_body jsonb
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_actor uuid;
  v_id uuid;
  v_case_key text;
  v_expert text;
  v_origin text;
  v_case_type text;
  v_question text;
  v_data_class text;
  v_drafted_by text;
  v_drafted_on date;
  v_payload jsonb;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  v_actor := auth.uid();
  if v_actor is null or v_org is null or not public.is_active_member(v_org) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  -- Supervisor round 1 on #240: drafting writes into the scored set's queue and asserts an origin,
  -- so it needs the review area too; any member could otherwise seed cases they cannot even read back.
  if not public.member_has_evals_review(v_org, 'write') then
    raise exception 'not permitted to draft eval cases' using errcode = '42501';
  end if;
  if p_body is null or jsonb_typeof(p_body) <> 'object' then
    raise exception 'eval case body is required' using errcode = '22023';
  end if;

  v_case_key := nullif(btrim(p_body ->> 'case_key'), '');
  v_expert := nullif(btrim(p_body ->> 'expert_key'), '');
  v_origin := nullif(btrim(p_body ->> 'origin'), '');
  v_case_type := nullif(btrim(p_body ->> 'case_type'), '');
  v_question := nullif(btrim(p_body ->> 'question'), '');
  v_data_class := nullif(btrim(p_body ->> 'data_class'), '');
  v_drafted_by := nullif(btrim(p_body ->> 'drafted_by'), '');
  begin
    v_drafted_on := (p_body ->> 'drafted_on')::date;
  exception when invalid_datetime_format or datetime_field_overflow then
    raise exception 'drafted_on must be a date' using errcode = '22023';
  end;
  v_payload := coalesce(p_body -> 'payload', '{}'::jsonb);

  if v_case_key is null or v_expert is null or v_origin is null or v_case_type is null
     or v_question is null or v_data_class is null or v_drafted_by is null or v_drafted_on is null then
    raise exception 'eval case draft fields are incomplete' using errcode = '22023';
  end if;
  -- Follow-up to #287: `pilot` rows come only from draft_eval_case_from_feedback_v1, which checks
  -- the rated answer's ownership and data class. This path never creates them.
  if v_origin not in ('agent_drafted', 'expert_written') then
    raise exception 'origin must be agent_drafted or expert_written' using errcode = '22023';
  end if;

  insert into public.eval_cases (
    organisation_id, case_key, expert_key, status, origin, case_type, question,
    data_class, payload, created_by, drafted_by, drafted_on
  ) values (
    v_org, v_case_key, v_expert, 'drafted', v_origin, v_case_type, v_question,
    v_data_class, v_payload, v_actor, v_drafted_by, v_drafted_on
  ) returning id into v_id;

  return v_id;
end;
$$;
comment on function public.create_eval_case_draft_v1(uuid, jsonb) is
  'Scoped draft insert for eval_cases (evals.review write). Status is always drafted; origin is agent_drafted or expert_written (pilot rows come from draft_eval_case_from_feedback_v1); approval is review_eval_case_v1.';

-- ---------------------------------------------------------------- record_eval_run_v1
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

  insert into public.eval_runs (
    organisation_id, expert_key, expert_version, chain_config, corpus_generation,
    status, started_at, finished_at
  ) values (
    v_org, v_expert, v_version, v_chain, v_corpus,
    v_status, now(), now()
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
    -- Supervisor round 1 on #243: a run scores one expert; another expert's case is not its result.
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

    insert into public.eval_results (
      organisation_id, run_id, case_id, score, failure_class, evidence
    ) values (
      v_org, v_run_id, v_case_id, v_score, v_failure, v_evidence
    );
  end loop;

  return v_run_id;
end;
$$;
comment on function public.record_eval_run_v1(uuid, jsonb, jsonb) is
  'Append-only F35 run writer: one new eval_runs row plus per-case eval_results. Reruns never update prior rows. '
  'Each case must be approved by someone who is still an active evals.review write/admin holder (same rule as export).';

revoke all on function
  public.create_eval_case_draft_v1(uuid, jsonb),
  public.record_eval_run_v1(uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function
  public.create_eval_case_draft_v1(uuid, jsonb),
  public.record_eval_run_v1(uuid, jsonb, jsonb)
  to authenticated;
