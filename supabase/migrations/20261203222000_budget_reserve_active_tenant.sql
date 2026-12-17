-- T-313 follow-up (#255 Round 1 N4): budget_ledger.reserve_v1 refuses new liability for a tenant whose
-- organisations.status is not 'active' (suspended, provisioning, archived, deleting).
--
-- Replaces reserve_v1 from 20261124120000_budget_reserve.sql (a merged migration, so not edited there).
-- The body is that function's unchanged except for v_org_status and the status block before the
-- account lock. reconcile_v1 and ensure_account_v1 are unchanged: liability opened before a
-- suspension can still be settled, released or kept ambiguous.
--
-- SQLSTATE 55000 (object_not_in_prerequisite_state), distinct from P0001 (ceilings, caps, missing
-- account) so a log can tell a stopped tenant from a spent one. The gateway (call.ts) maps any
-- reserve throw to budget_authority_unavailable, so the employee-visible result is unchanged: fail closed.
--
-- Timestamp (COORDINATION §3): after every open PR's migration. Exactly one migration in this PR.
-- Privileges: CREATE OR REPLACE keeps them; restated by full signature below (FAQ-0010). Nothing is
-- added to `public`, so no 001 allow-list row.

begin;

create or replace function budget_ledger.reserve_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_attempt_id text,
  p_user_id uuid,
  p_task text,
  p_provider_key text,
  p_max_input_units bigint,
  p_max_output_units bigint
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_acct public.budget_accounts%rowtype;
  v_max bigint;
  v_existing uuid;
  v_id uuid;
  v_day date := (timezone('utc', now()))::date;
  v_month text := to_char(timezone('utc', now()), 'YYYY-MM');
  v_open_runs integer;
  v_user_burst integer;
  v_org_status text;
begin
  if p_organisation_id is null or p_run_id is null or nullif(btrim(p_attempt_id), '') is null then
    raise exception 'organisation_id, run_id and attempt_id are required' using errcode = '22023';
  end if;
  if p_task is null or p_task not in ('route', 'compose', 'verify', 'condense', 'ingest') then
    raise exception 'task is not a billable phase' using errcode = '22023';
  end if;
  if p_provider_key is null or btrim(p_provider_key) = '' then
    raise exception 'provider_key is required' using errcode = '22023';
  end if;
  if p_max_input_units is null or p_max_input_units < 0
     or p_max_output_units is null or p_max_output_units < 0 then
    raise exception 'max units must be non-negative' using errcode = '22023';
  end if;

  v_max := p_max_input_units + p_max_output_units;
  if v_max <= 0 then
    raise exception 'reservation max_units must be positive' using errcode = '22023';
  end if;

  select id into v_existing
    from public.budget_reservations
   where organisation_id = p_organisation_id
     and attempt_id = p_attempt_id;
  if found then
    return v_existing;
  end if;

  -- #255 N4: only an active tenant opens new liability. organisations.status is the tenant stop
  -- (suspend_tenant_v1, T-304); no lifecycle switch is read here. FOR SHARE serialises this check
  -- against a concurrent suspend: a suspend that has updated the row but not committed makes this
  -- wait, then re-read 'suspended' and refuse. The lock order (organisation, then account) is the
  -- order an organisation delete cascades in. The fast path above runs first on purpose: a replay of
  -- an attempt booked before the suspension books nothing new and gets its id back, and reconcile_v1
  -- does not read status at all, so existing liability can still close.
  select o.status into v_org_status
    from public.organisations o
   where o.id = p_organisation_id
   for share;
  if v_org_status is distinct from 'active' then
    raise exception 'organisation is not active; no new budget liability' using errcode = '55000';
  end if;

  select * into v_acct
    from public.budget_accounts
   where organisation_id = p_organisation_id
   for update;
  if not found then
    raise exception 'budget account unavailable' using errcode = 'P0001';
  end if;

  if v_acct.day_key <> v_day then
    v_acct.day_key := v_day;
    v_acct.day_reserved_units := 0;
    v_acct.day_settled_units := 0;
  end if;
  if v_acct.month_key <> v_month then
    v_acct.month_key := v_month;
    v_acct.month_reserved_units := 0;
    v_acct.month_settled_units := 0;
  end if;

  if v_acct.day_reserved_units + v_acct.day_settled_units + v_max > v_acct.daily_ceiling_units then
    raise exception 'daily budget ceiling exceeded' using errcode = 'P0001';
  end if;
  if v_acct.month_reserved_units + v_acct.month_settled_units + v_max > v_acct.monthly_ceiling_units then
    raise exception 'monthly budget ceiling exceeded' using errcode = 'P0001';
  end if;

  select count(distinct run_id)::integer into v_open_runs
    from public.budget_reservations
   where organisation_id = p_organisation_id
     and state = 'reserved';
  if v_open_runs >= v_acct.concurrent_run_cap
     and not exists (
       select 1 from public.budget_reservations
        where organisation_id = p_organisation_id
          and run_id = p_run_id
          and state = 'reserved'
     ) then
    raise exception 'concurrent run cap exceeded' using errcode = 'P0001';
  end if;

  if p_user_id is not null then
    select count(*)::integer into v_user_burst
      from public.budget_reservations
     where organisation_id = p_organisation_id
       and user_id = p_user_id
       and state = 'reserved';
    if v_user_burst >= v_acct.burst_per_user then
      raise exception 'per-user burst limit exceeded' using errcode = 'P0001';
    end if;
  end if;

  -- Idempotent under the lock (B2): a concurrent call with the same attempt_id missed the fast-path
  -- lookup above and queued on the account lock. The insert then finds the first row, returns its id
  -- and books nothing, instead of raising 23505 on a retried attempt (§20.4 item 8).
  insert into public.budget_reservations (
    organisation_id, run_id, attempt_id, user_id, task, provider_key, max_units, state,
    day_key, month_key
  ) values (
    p_organisation_id, p_run_id, p_attempt_id, p_user_id, p_task, p_provider_key, v_max, 'reserved',
    v_acct.day_key, v_acct.month_key
  )
  on conflict (organisation_id, attempt_id) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id
      from public.budget_reservations
     where organisation_id = p_organisation_id
       and attempt_id = p_attempt_id;
    return v_id;
  end if;

  -- The settled counters are written back too: a rollover zeroes them in v_acct, and leaving them
  -- out would carry yesterday's spend into today's ceiling (caught by 095 test 29).
  update public.budget_accounts
     set day_key = v_acct.day_key,
         day_reserved_units = v_acct.day_reserved_units + v_max,
         day_settled_units = v_acct.day_settled_units,
         month_key = v_acct.month_key,
         month_reserved_units = v_acct.month_reserved_units + v_max,
         month_settled_units = v_acct.month_settled_units,
         updated_at = now()
   where organisation_id = p_organisation_id;

  return v_id;
end;
$fn$;

comment on function budget_ledger.reserve_v1(uuid, uuid, text, uuid, text, text, bigint, bigint) is
  'F19 atomic reserve of conservative max units against the tenant account. Fail closed on ceiling/cap '
  '(P0001) and on a tenant that is not active (55000, #255 N4).';

revoke all on function budget_ledger.reserve_v1(uuid, uuid, text, uuid, text, text, bigint, bigint)
  from public, anon, authenticated, service_role;
grant execute on function budget_ledger.reserve_v1(uuid, uuid, text, uuid, text, text, bigint, bigint)
  to toi_budget_ledger;

commit;
