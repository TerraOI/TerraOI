-- T-313 (#605 ruling, part (a) 4 and (b) 1): budget_ledger.reserve_v1 settles a tenant's abandoned
-- reservations and refuses a replay of a closed attempt.
--
-- Replaces reserve_v1 from 20261203222000_budget_reserve_active_tenant.sql (merged, so not edited there).
-- A crashed call left its row `reserved` for ever, using up the run cap and the burst limit. Rows older
-- than 10 minutes are now settled as ambiguous at their full max_units. 10 minutes is well above one
-- attempt's limit (stageDeadlineMs); revisit it if a release sets a stage deadline near it.
--
-- `for update skip locked`: reconcile_v1 locks the reservation, then the account, while reserve_v1 holds
-- the account first. Waiting on a row here could deadlock the two; a locked row is left to its holder.
--
-- A later refusal in the same call (ceiling, cap, burst) rolls the settling back with everything else;
-- the next successful reserve redoes it. reconcile_v1 is unchanged: a late one on a settled row is a no-op.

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
  v_state text;
  v_stale record;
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

  -- #605: only an attempt that is still open may be replayed; a closed one is spent.
  select id, state into v_existing, v_state
    from public.budget_reservations
   where organisation_id = p_organisation_id
     and attempt_id = p_attempt_id;
  if found then
    if v_state <> 'reserved' then
      raise exception 'attempt is already closed' using errcode = '23505';
    end if;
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

  -- #605: a call that died left its row reserved. Settle it as reconcile_v1 would an ambiguous one:
  -- the full max_units, on the counters of the period it was booked in if that period is still current.
  for v_stale in
    select r.id, r.max_units, r.day_key, r.month_key
      from public.budget_reservations r
     where r.organisation_id = p_organisation_id
       and r.state = 'reserved'
       and r.created_at < now() - interval '10 minutes'
     order by r.id
       for update skip locked
  loop
    update public.budget_reservations
       set state = 'ambiguous', reconciled_at = now(), used_units = v_stale.max_units
     where id = v_stale.id;
    if v_stale.day_key = v_acct.day_key then
      v_acct.day_reserved_units := greatest(0, v_acct.day_reserved_units - v_stale.max_units);
      v_acct.day_settled_units := v_acct.day_settled_units + v_stale.max_units;
    end if;
    if v_stale.month_key = v_acct.month_key then
      v_acct.month_reserved_units := greatest(0, v_acct.month_reserved_units - v_stale.max_units);
      v_acct.month_settled_units := v_acct.month_settled_units + v_stale.max_units;
    end if;
  end loop;

  -- Written here as well as below: the lookup after the insert can return early, which would leave
  -- the rows settled and the counters unmoved.
  update public.budget_accounts
     set day_key = v_acct.day_key,
         day_reserved_units = v_acct.day_reserved_units,
         day_settled_units = v_acct.day_settled_units,
         month_key = v_acct.month_key,
         month_reserved_units = v_acct.month_reserved_units,
         month_settled_units = v_acct.month_settled_units,
         updated_at = now()
   where organisation_id = p_organisation_id;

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
  -- and books nothing, instead of failing on the unique key (§20.4 item 8). A row already closed by
  -- then is refused, as above.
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
    select id, state into v_id, v_state
      from public.budget_reservations
     where organisation_id = p_organisation_id
       and attempt_id = p_attempt_id;
    if v_state <> 'reserved' then
      raise exception 'attempt is already closed' using errcode = '23505';
    end if;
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
  'F19 atomic reserve of conservative max units against the tenant account. Settles the tenant''s reserved '
  'rows older than 10 minutes as ambiguous (#605). Fail closed on ceiling/cap (P0001), on a tenant that is '
  'not active (55000, #255 N4) and on a replay of a closed attempt (23505).';

revoke all on function budget_ledger.reserve_v1(uuid, uuid, text, uuid, text, text, bigint, bigint)
  from public, anon, authenticated, service_role;
grant execute on function budget_ledger.reserve_v1(uuid, uuid, text, uuid, text, text, bigint, bigint)
  to toi_budget_ledger;

commit;
