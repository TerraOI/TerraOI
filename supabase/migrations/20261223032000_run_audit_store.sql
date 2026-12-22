-- T-313: the durable F22 run audit (plan §12.3, §17.1; #297 D-9, #98, F40).
--
-- Three append-only tables: every provider attempt of a run, the one commit that says what the run
-- concluded, and the one outcome that says what the employee then got. The audit commit and the
-- answer write (`chat_complete_run_v1`) are separate, so the outcome is its own record.
--
-- Server path only. Schema `run_audit` is not exposed by the Data API, and nothing is reached with an
-- employee's token. NO ROLE IS GRANTED HERE: #134 rules one role per server path, never shared, and no
-- ruling names this path's role or binding. Until a later migration grants one, only the owner can
-- execute these functions (the shape #134 confirmed for `045`: owner-only objects first).
--
-- A run is a chat run: every write locks the stored `agent_runs` row by (id, organisation_id) and
-- refuses a pair that does not exist. Eval runs call the gateway under an id with no such row, so
-- their attempts are refused with P0002, not stored under an unchecked id. Whether they get an audit
-- of their own is undecided.
--
-- Never stored: prompt bodies, document text, answer text, signed URLs. The open text fields take
-- identifiers only (no whitespace, no '?', no '://').
--
-- pgTAP: `096_run_audit_store.test.sql`.

begin;

create schema run_audit;
revoke all on schema run_audit from public, anon, authenticated, service_role;
comment on schema run_audit is
  'F22 run audit writers and readers (T-313, #297 D-9). Not Data-API exposed. Owner-only until the server role for this path is ruled (#134).';

-- ---------------------------------------------------------------- tables
create table public.run_audit_attempts (
  -- Identity, not a timestamp: the order attempts were recorded in, under the run lock.
  id bigint generated always as identity primary key,
  organisation_id uuid not null,
  run_id uuid not null,
  attempt_id text not null check (attempt_id ~ '^[^[:space:]?]{1,128}$' and attempt_id !~ '://'),
  provider_key text not null check (provider_key ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  chain_position integer not null check (chain_position >= 0),
  capability_tier text not null check (capability_tier in ('small', 'medium', 'large')),
  outcome text not null check (outcome in (
    'answered', 'connection', 'timeout', 'rate_limited', 'server_error', 'invalid_output',
    'context_overflow', 'provider_unavailable', 'skipped_quota', 'skipped_circuit', 'skipped_clearance')),
  model text check (model is null or (model ~ '^[^[:space:]?]{1,128}$' and model !~ '://')),
  matrix_revision text not null
    check (matrix_revision ~ '^[^[:space:]?]{1,64}$' and matrix_revision !~ '://'),
  reserved_input_units bigint not null check (reserved_input_units >= 0),
  reserved_output_units bigint not null check (reserved_output_units >= 0),
  reconciled text check (reconciled is null or reconciled in ('settled', 'released', 'ambiguous')),
  -- The gateway's clock. `created_at` is the database's.
  recorded_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint run_audit_attempts_once unique (organisation_id, run_id, attempt_id),
  -- Restrict: removing audit rows is a retention job with its own privileged path (plan §7.5).
  constraint run_audit_attempts_run_fk
    foreign key (run_id, organisation_id)
    references public.agent_runs (id, organisation_id) on delete restrict
);
comment on table public.run_audit_attempts is
  'Append-only: one row per provider attempt of a chat run, failed and ambiguous ones included (F22, F40). Names providers and models, so it is never employee-visible (plan §9.3).';

create table public.run_audit_commits (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null,
  run_id uuid not null,
  expert_key text not null check (expert_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  expert_versions text[] not null check (cardinality(expert_versions) between 1 and 32),
  corpus_generations integer[] not null
    check (cardinality(corpus_generations) <= 32
           and public.chat_int_array_is_positive(corpus_generations)),
  policy_revision_started bigint not null check (policy_revision_started > 0),
  policy_revision_delivered bigint not null check (policy_revision_delivered > 0),
  data_class text not null check (public.data_class_is_valid(data_class)),
  answer_status text not null
    check (answer_status in ('answered', 'partial', 'refused', 'unavailable')),
  answer_fingerprint text not null check (answer_fingerprint ~ '^[A-Za-z0-9:_-]{1,128}$'),
  matrix_revision text
    check (matrix_revision is null
           or (matrix_revision ~ '^[^[:space:]?]{1,64}$' and matrix_revision !~ '://')),
  attempt_count integer not null check (attempt_count >= 0),
  refusal_marker text check (refusal_marker is null
                             or refusal_marker in ('no_evidence', 'permission_denied',
                                                   'budget_exhausted', 'gate_dropped',
                                                   'provider_unavailable')),
  -- F40. Null means the caller recorded no route, which is not the same as an empty one.
  compose_skipped jsonb,
  verifier_route jsonb,
  committed_at timestamptz not null default now(),
  constraint run_audit_commits_once unique (organisation_id, run_id),
  constraint run_audit_commits_zero_attempts_marked
    check (attempt_count > 0 or refusal_marker is not null),
  constraint run_audit_commits_marker_is_a_refusal
    check (refusal_marker is null or answer_status in ('refused', 'unavailable')),
  constraint run_audit_commits_run_fk
    foreign key (run_id, organisation_id)
    references public.agent_runs (id, organisation_id) on delete restrict
);
comment on table public.run_audit_commits is
  'Append-only: the one audit commit of a chat run, written after verification and before the answer is stored (F22, #297 D-9). Holds a fingerprint of the answer, never its text.';
comment on column public.run_audit_commits.policy_revision_started is
  'Copied from agent_runs.policy_revision at commit, never from the caller (#98). A stamp for audit; access is always re-derived.';

create table public.run_audit_outcomes (
  id bigint generated always as identity primary key,
  organisation_id uuid not null,
  run_id uuid not null,
  outcome text not null check (outcome in ('delivered', 'withheld')),
  recorded_at timestamptz not null default now(),
  constraint run_audit_outcomes_once unique (organisation_id, run_id),
  constraint run_audit_outcomes_commit_fk
    foreign key (organisation_id, run_id)
    references public.run_audit_commits (organisation_id, run_id) on delete restrict
);
comment on table public.run_audit_outcomes is
  'Append-only: what the employee got after the completion attempt, delivered or withheld (#297 D-9). Without it the commit could say answered when the employee saw unavailable.';

alter table public.run_audit_attempts enable row level security;
alter table public.run_audit_commits enable row level security;
alter table public.run_audit_outcomes enable row level security;
-- No policy and no table grant: the functions below are the only way in, for reads too.
revoke all on table public.run_audit_attempts from public, anon, authenticated, service_role;
revoke all on table public.run_audit_commits from public, anon, authenticated, service_role;
revoke all on table public.run_audit_outcomes from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- append-only
create function run_audit.refuse_change_v1() returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  raise exception 'run audit rows are append-only (F22)' using errcode = '23514';
end;
$fn$;

create trigger run_audit_attempts_append_only before update or delete on public.run_audit_attempts
  for each row execute function run_audit.refuse_change_v1();
create trigger run_audit_commits_append_only before update or delete on public.run_audit_commits
  for each row execute function run_audit.refuse_change_v1();
create trigger run_audit_outcomes_append_only before update or delete on public.run_audit_outcomes
  for each row execute function run_audit.refuse_change_v1();
create trigger run_audit_attempts_no_truncate before truncate on public.run_audit_attempts
  for each statement execute function run_audit.refuse_change_v1();
create trigger run_audit_commits_no_truncate before truncate on public.run_audit_commits
  for each statement execute function run_audit.refuse_change_v1();
create trigger run_audit_outcomes_no_truncate before truncate on public.run_audit_outcomes
  for each statement execute function run_audit.refuse_change_v1();

-- ---------------------------------------------------------------- internals
-- The stored run, locked so that one run's audit writes are serial: a commit cannot pass an attempt
-- being appended, and two commits cannot both succeed. One message for an unknown run and for another
-- tenant's, so the refusal does not tell them apart.
create function run_audit.lock_run_v1(p_organisation_id uuid, p_run_id uuid)
returns public.agent_runs
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_run public.agent_runs%rowtype;
begin
  select r.* into v_run
    from public.agent_runs r
   where r.id = p_run_id
     and r.organisation_id = p_organisation_id
     for no key update;
  if not found then
    raise exception 'no such chat run in this organisation' using errcode = 'P0002';
  end if;
  return v_run;
end;
$fn$;

-- F40 json is checked against closed keys, so nothing else can ride along in it.
create function run_audit.skips_are_valid_v1(p_skips jsonb) returns boolean
language plpgsql
immutable
set search_path = ''
as $fn$
declare
  v_item jsonb;
begin
  if p_skips is null or jsonb_typeof(p_skips) <> 'array' then
    return false;
  end if;
  if jsonb_array_length(p_skips) > 64 then
    return false;
  end if;
  for v_item in select e.value from jsonb_array_elements(p_skips) as e(value) loop
    if jsonb_typeof(v_item) <> 'object' then
      return false;
    end if;
    if (v_item - array['providerKey', 'reason']) <> '{}'::jsonb
       or coalesce(v_item ->> 'providerKey', '') !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
       or coalesce(v_item ->> 'reason', '') !~ '^[a-z][a-z_]{0,63}$' then
      return false;
    end if;
  end loop;
  return true;
end;
$fn$;

create function run_audit.route_is_valid_v1(p_route jsonb) returns boolean
language plpgsql
immutable
set search_path = ''
as $fn$
declare
  v_item jsonb;
begin
  if p_route is null or jsonb_typeof(p_route) <> 'object' then
    return false;
  end if;
  if (p_route - array['eligible', 'skipped', 'matrixRevision', 'task', 'dataClass']) <> '{}'::jsonb
     or not run_audit.skips_are_valid_v1(p_route -> 'skipped')
     or coalesce(p_route ->> 'matrixRevision', '') !~ '^[0-9]{1,18}$'
     or coalesce(p_route ->> 'task', '') not in ('route', 'condense', 'compose', 'verify')
     or coalesce(p_route ->> 'dataClass', '')
          not in ('public', 'internal', 'client_confidential', 'restricted')
     or coalesce(jsonb_typeof(p_route -> 'eligible'), '') <> 'array' then
    return false;
  end if;
  if jsonb_array_length(p_route -> 'eligible') > 64 then
    return false;
  end if;
  for v_item in select e.value from jsonb_array_elements(p_route -> 'eligible') as e(value) loop
    if jsonb_typeof(v_item) <> 'object' then
      return false;
    end if;
    if (v_item - array['providerKey', 'chainPosition', 'capabilityTier', 'costRank', 'model'])
         <> '{}'::jsonb
       or coalesce(v_item ->> 'providerKey', '') !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
       or coalesce(v_item ->> 'chainPosition', '') !~ '^[0-9]{1,9}$'
       or coalesce(v_item ->> 'capabilityTier', '') not in ('small', 'medium', 'large')
       or coalesce(v_item ->> 'costRank', '') !~ '^[0-9]{1,9}$'
       or coalesce(v_item ->> 'model', '') !~ '^[^[:space:]?]{1,128}$'
       or coalesce(v_item ->> 'model', '') ~ '://' then
      return false;
    end if;
  end loop;
  return true;
end;
$fn$;

-- ---------------------------------------------------------------- writers
create function run_audit.append_attempt_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_attempt_id text,
  p_provider_key text,
  p_chain_position integer,
  p_capability_tier text,
  p_outcome text,
  p_model text,
  p_matrix_revision text,
  p_reserved_input_units bigint,
  p_reserved_output_units bigint,
  p_reconciled text,
  p_recorded_at timestamptz
) returns void
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_known public.run_audit_attempts%rowtype;
begin
  perform run_audit.lock_run_v1(p_organisation_id, p_run_id);

  select a.* into v_known
    from public.run_audit_attempts a
   where a.organisation_id = p_organisation_id
     and a.run_id = p_run_id
     and a.attempt_id = p_attempt_id;
  if found then
    -- `recorded_at` is the writer's clock, not a fact about the attempt: the first one stays.
    if (v_known.provider_key, v_known.chain_position, v_known.capability_tier, v_known.outcome,
        v_known.model, v_known.matrix_revision, v_known.reserved_input_units,
        v_known.reserved_output_units, v_known.reconciled)
       is distinct from
       (p_provider_key, p_chain_position, p_capability_tier, p_outcome,
        p_model, p_matrix_revision, p_reserved_input_units,
        p_reserved_output_units, p_reconciled) then
      raise exception 'attempt is already recorded with different facts' using errcode = '23505';
    end if;
    return;
  end if;

  if exists (select 1 from public.run_audit_commits c
              where c.organisation_id = p_organisation_id and c.run_id = p_run_id) then
    raise exception 'run audit is committed: no attempt can be added' using errcode = '55000';
  end if;

  insert into public.run_audit_attempts (
    organisation_id, run_id, attempt_id, provider_key, chain_position, capability_tier, outcome,
    model, matrix_revision, reserved_input_units, reserved_output_units, reconciled, recorded_at
  ) values (
    p_organisation_id, p_run_id, p_attempt_id, p_provider_key, p_chain_position, p_capability_tier,
    p_outcome, p_model, p_matrix_revision, p_reserved_input_units, p_reserved_output_units,
    p_reconciled, p_recorded_at
  );
end;
$fn$;

create function run_audit.commit_run_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_conversation_id uuid,
  p_expert_key text,
  p_expert_versions text[],
  p_corpus_generations integer[],
  p_policy_revision_delivered bigint,
  p_data_class text,
  p_answer_status text,
  p_answer_fingerprint text,
  p_matrix_revision text,
  p_refusal_marker text,
  p_compose_skipped jsonb,
  p_verifier_route jsonb,
  p_attempt_ids text[]
) returns table (result text, audit_id uuid, committed_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_run public.agent_runs%rowtype;
  v_attempts integer;
  v_id uuid;
  v_at timestamptz;
begin
  v_run := run_audit.lock_run_v1(p_organisation_id, p_run_id);

  if p_expert_key is distinct from v_run.expert_key
     or (p_conversation_id is not null and p_conversation_id <> v_run.conversation_id) then
    raise exception 'the commit does not describe the stored run' using errcode = '22023';
  end if;

  if exists (select 1 from public.run_audit_commits c
              where c.organisation_id = p_organisation_id and c.run_id = p_run_id) then
    return query select 'already_committed'::text, null::uuid, null::timestamptz;
    return;
  end if;

  -- Audit first, then complete (D-9). After the repeat-commit answer above, so a repeat still gets it.
  if v_run.completed_at is not null then
    raise exception 'the run is already completed: its audit commit comes first' using errcode = '55000';
  end if;

  if p_attempt_ids is null or p_expert_versions is null
     or not coalesce(public.data_class_is_valid(p_data_class), false) then
    raise exception 'attempt ids, expert versions and a data class are required' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(p_expert_versions) as e(tag)
              where e.tag is null or e.tag !~ '^[^[:space:]?]{1,160}$' or e.tag ~ '://') then
    raise exception 'expert versions must be identifiers' using errcode = '22023';
  end if;
  if (p_compose_skipped is not null and not run_audit.skips_are_valid_v1(p_compose_skipped))
     or (p_verifier_route is not null and not run_audit.route_is_valid_v1(p_verifier_route)) then
    raise exception 'route facts carry an unknown or malformed field' using errcode = '22023';
  end if;

  select count(*)::integer into v_attempts
    from public.run_audit_attempts a
   where a.organisation_id = p_organisation_id
     and a.run_id = p_run_id;
  if (v_attempts = 0 and p_refusal_marker is null)
     or exists (select 1 from unnest(p_attempt_ids) as n(attempt_id)
                 where not exists (select 1 from public.run_audit_attempts a
                                    where a.organisation_id = p_organisation_id
                                      and a.run_id = p_run_id
                                      and a.attempt_id = n.attempt_id)) then
    return query select 'missing_attempts'::text, null::uuid, null::timestamptz;
    return;
  end if;

  insert into public.run_audit_commits as c (
    organisation_id, run_id, expert_key, expert_versions, corpus_generations,
    policy_revision_started, policy_revision_delivered, data_class, answer_status,
    answer_fingerprint, matrix_revision, attempt_count, refusal_marker, compose_skipped, verifier_route
  ) values (
    p_organisation_id, p_run_id, v_run.expert_key, p_expert_versions, p_corpus_generations,
    v_run.policy_revision, p_policy_revision_delivered,
    -- Never below the class the run was started with (plan §6.2).
    case when public.data_class_rank(p_data_class) >= public.data_class_rank(v_run.data_class)
         then p_data_class else v_run.data_class end,
    p_answer_status, p_answer_fingerprint, p_matrix_revision, v_attempts, p_refusal_marker,
    p_compose_skipped, p_verifier_route
  )
  returning c.id, c.committed_at into v_id, v_at;

  return query select 'committed'::text, v_id, v_at;
end;
$fn$;

create function run_audit.record_outcome_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_outcome text
) returns table (result text, recorded_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_run public.agent_runs%rowtype;
  v_known public.run_audit_outcomes%rowtype;
  v_at timestamptz;
begin
  v_run := run_audit.lock_run_v1(p_organisation_id, p_run_id);

  if not exists (select 1 from public.run_audit_commits c
                  where c.organisation_id = p_organisation_id and c.run_id = p_run_id) then
    return query select 'not_committed'::text, null::timestamptz;
    return;
  end if;

  select o.* into v_known
    from public.run_audit_outcomes o
   where o.organisation_id = p_organisation_id
     and o.run_id = p_run_id;
  if found then
    if v_known.outcome is distinct from p_outcome then
      return query select 'outcome_conflict'::text, null::timestamptz;
    else
      return query select 'recorded'::text, v_known.recorded_at;
    end if;
    return;
  end if;

  -- An answer is delivered only once `chat_complete_run_v1` has stored it. That function sets the
  -- answer and its status together; `completed_at` alone proves only that the run was closed.
  if p_outcome = 'delivered' and (v_run.answer_status is null or v_run.answer_json is null) then
    return query select 'run_not_completed'::text, null::timestamptz;
    return;
  end if;

  insert into public.run_audit_outcomes as o (organisation_id, run_id, outcome)
  values (p_organisation_id, p_run_id, p_outcome)
  returning o.recorded_at into v_at;
  return query select 'recorded'::text, v_at;
end;
$fn$;

-- ---------------------------------------------------------------- readers
create function run_audit.list_attempts_v1(p_organisation_id uuid, p_run_id uuid)
returns table (
  attempt_id text, provider_key text, chain_position integer, capability_tier text, outcome text,
  model text, matrix_revision text, reserved_input_units bigint, reserved_output_units bigint,
  reconciled text, recorded_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $fn$
  select a.attempt_id, a.provider_key, a.chain_position, a.capability_tier, a.outcome,
         a.model, a.matrix_revision, a.reserved_input_units, a.reserved_output_units,
         a.reconciled, a.recorded_at
    from public.run_audit_attempts a
   where a.organisation_id = p_organisation_id
     and a.run_id = p_run_id
   order by a.id;
$fn$;

create function run_audit.is_committed_v1(p_organisation_id uuid, p_run_id uuid) returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (select 1 from public.run_audit_commits c
                  where c.organisation_id = p_organisation_id
                    and c.run_id = p_run_id);
$fn$;

comment on function run_audit.append_attempt_v1(uuid, uuid, text, text, integer, text, text, text, text, bigint, bigint, text, timestamptz) is
  'F22: record one provider attempt. Idempotent on attempt_id; a replay with other facts is 23505, a new attempt after the commit 55000, an unknown run P0002.';
comment on function run_audit.commit_run_v1(uuid, uuid, uuid, text, text[], integer[], bigint, text, text, text, text, text, jsonb, jsonb, text[]) is
  'F22: the one commit of a run. Returns committed, already_committed or missing_attempts; a first commit for a completed run is 55000 (D-9). Expert, start revision and minimum data class come from the stored run.';
comment on function run_audit.record_outcome_v1(uuid, uuid, text) is
  'D-9: delivered or withheld, once, after the commit. Returns recorded, not_committed, run_not_completed or outcome_conflict.';
comment on function run_audit.list_attempts_v1(uuid, uuid) is
  'F22: a run''s attempts in recorded order. Audit content, never employee-visible (plan §9.3).';
comment on function run_audit.is_committed_v1(uuid, uuid) is
  'F22: whether the run has its audit commit.';

-- ---------------------------------------------------------------- privileges
revoke all on function run_audit.refuse_change_v1() from public, anon, authenticated, service_role;
revoke all on function run_audit.lock_run_v1(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function run_audit.skips_are_valid_v1(jsonb) from public, anon, authenticated, service_role;
revoke all on function run_audit.route_is_valid_v1(jsonb) from public, anon, authenticated, service_role;
revoke all on function run_audit.append_attempt_v1(uuid, uuid, text, text, integer, text, text, text, text, bigint, bigint, text, timestamptz)
  from public, anon, authenticated, service_role;
revoke all on function run_audit.commit_run_v1(uuid, uuid, uuid, text, text[], integer[], bigint, text, text, text, text, text, jsonb, jsonb, text[])
  from public, anon, authenticated, service_role;
revoke all on function run_audit.record_outcome_v1(uuid, uuid, text)
  from public, anon, authenticated, service_role;
revoke all on function run_audit.list_attempts_v1(uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function run_audit.is_committed_v1(uuid, uuid)
  from public, anon, authenticated, service_role;

commit;
