-- T-312 (#832 option 1, #475): the eval run's own audit, and the tier that answered each eval case.
-- Edits no merged migration. record_eval_run_v1 is redefined with `create or replace` on its existing
-- signature, so its grants stay as 20261126140000 set them (restated below).
--
-- #832 option 1: eval runs use their own gateway wiring with a separate audit sink, and their calls are
-- recorded with the eval run. `eval_audit_attempts` is that record. It is bound to `eval_runs`, never to
-- `agent_runs`, so an eval case gets no `agent_runs` row and eval traffic stays out of conversations,
-- history and production metrics. The production run-audit store (`run_audit.*_v1`) is unchanged and
-- still refuses any run that has no `agent_runs` row.
--
-- #475: `eval_results` records which tier answered the case. Only the chain position and the tier label
-- are stored, never a provider key, model or provider display name (plan §9.3). The eval audit keeps the
-- same two identifiers and no provider identity either.
--
-- Data class (§6.2): an eval audit attempt carries the highest of the stored case's data class and the
-- class the caller states, so it is never below the case it was derived from.
--
-- pgTAP: 122_eval_audit_sink.

-- ---------------------------------------------------------------- #475: which tier answered
alter table public.eval_results
  add column answered_chain_position integer,
  add column answered_capability_tier text,
  add constraint eval_results_answered_chain_position_valid
    check (answered_chain_position is null or answered_chain_position >= 0),
  add constraint eval_results_answered_capability_tier_valid
    check (answered_capability_tier is null or answered_capability_tier in ('small', 'medium', 'large')),
  add constraint eval_results_answered_tier_paired
    check ((answered_chain_position is null) = (answered_capability_tier is null));

comment on column public.eval_results.answered_chain_position is
  'Chain position of the tier that answered this eval case (#475). Null when no tier answered.';
comment on column public.eval_results.answered_capability_tier is
  'Capability tier label of the tier that answered this eval case (#475). Never a provider name (§9.3).';

-- ---------------------------------------------------------------- #832: the eval run's own audit
create table public.eval_audit_attempts (
  id bigint generated always as identity primary key,
  organisation_id uuid not null,
  run_id uuid not null,
  case_id uuid not null,
  attempt_id text not null check (attempt_id ~ '^[^[:space:]?]{1,128}$' and attempt_id !~ '://'),
  chain_position integer not null check (chain_position >= 0),
  capability_tier text not null check (capability_tier in ('small', 'medium', 'large')),
  outcome text not null check (outcome in (
    'answered', 'connection', 'timeout', 'rate_limited', 'server_error', 'invalid_output',
    'context_overflow', 'provider_unavailable', 'skipped_quota', 'skipped_circuit', 'skipped_clearance')),
  data_class text not null check (public.data_class_is_valid(data_class)),
  matrix_revision text not null
    check (matrix_revision ~ '^[^[:space:]?]{1,64}$' and matrix_revision !~ '://'),
  reserved_input_units bigint not null check (reserved_input_units >= 0),
  reserved_output_units bigint not null check (reserved_output_units >= 0),
  reconciled text check (reconciled is null or reconciled in ('settled', 'released', 'ambiguous')),
  recorded_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint eval_audit_attempts_organisation_fk
    foreign key (organisation_id) references public.organisations (id) on delete cascade,
  constraint eval_audit_attempts_run_fk
    foreign key (run_id, organisation_id)
    references public.eval_runs (id, organisation_id) on delete cascade,
  constraint eval_audit_attempts_case_fk
    foreign key (case_id, organisation_id)
    references public.eval_cases (id, organisation_id) on delete restrict,
  constraint eval_audit_attempts_once unique (run_id, attempt_id),
  constraint eval_audit_attempts_tenant_id_key unique (id, organisation_id)
);
comment on table public.eval_audit_attempts is
  'Append-only eval audit (#832): one row per gateway attempt of an eval run, recorded with the eval run. '
  'Chain position and tier label only, never a provider name (§9.3, #475). Separate from run_audit_attempts.';
comment on column public.eval_audit_attempts.data_class is
  'The highest data class among the attempt''s inputs: never below its eval case''s data class (§6.2).';

create index eval_audit_attempts_run_idx on public.eval_audit_attempts (organisation_id, run_id);

alter table public.eval_audit_attempts enable row level security;
revoke all on table public.eval_audit_attempts from public, anon, authenticated, service_role;
grant select on public.eval_audit_attempts to authenticated;

create policy eval_audit_attempts_member_read on public.eval_audit_attempts
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.member_has_evals_review(organisation_id, 'read')
    and public.eval_case_source_state(case_id) in ('none', 'current')
  );

create function public.eval_audit_attempts_append_only() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- A delete that comes from removing the eval run itself is the run's own removal; anything else is refused.
  if tg_op = 'DELETE' and not exists (select 1 from public.eval_runs r where r.id = old.run_id) then
    return old;
  end if;
  raise exception 'eval audit attempts are append-only (#832)' using errcode = '23514';
end;
$$;
comment on function public.eval_audit_attempts_append_only() is
  'Refuses any update, delete or truncate of eval_audit_attempts (#832).';
revoke all on function public.eval_audit_attempts_append_only() from public, anon, authenticated, service_role;

create trigger eval_audit_attempts_append_only before update or delete on public.eval_audit_attempts
  for each row execute function public.eval_audit_attempts_append_only();
create trigger eval_audit_attempts_no_truncate before truncate on public.eval_audit_attempts
  for each statement execute function public.eval_audit_attempts_append_only();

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
  v_position integer;
  v_tier text;
  v_audit jsonb;
  v_attempt jsonb;
  v_case_class text;
  v_stated_class text;
  v_data_class text;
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

    insert into public.eval_results (
      organisation_id, run_id, case_id, score, failure_class, evidence,
      answered_chain_position, answered_capability_tier
    ) values (
      v_org, v_run_id, v_case_id, v_score, v_failure, v_evidence,
      v_position, v_tier
    );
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
       and c.expert_key = v_expert;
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
  'Each case must be approved by someone who is still an active evals.review write/admin holder (same rule as export).';

revoke all on function public.record_eval_run_v1(uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.record_eval_run_v1(uuid, jsonb, jsonb) to authenticated;
