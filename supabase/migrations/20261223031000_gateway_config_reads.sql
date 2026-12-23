-- T-116 PR-4a (T-117 D-1, D-8, D-12; https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7963903218;
-- FAQ-0020): the server-path reads of the platform gateway configuration and of one tenant's
-- provider policy.
--
-- `model_providers`, `provider_routes` and `tenant_provider_policy` grant nothing to request roles
-- (#143 B8), so the gateway reads them only through these two SECURITY DEFINER functions, executed by
-- the NOLOGIN role `toi_gateway_config` over the CONFIG_DB Hyperdrive binding (#134). The role gets
-- EXECUTE only: no table grants. Both are STABLE, so all the statements in one call share the calling
-- query's snapshot and a check can never pass against a different configuration than the one returned.
--
-- Errors, so a caller never has to read meaning into an empty result:
--   55000  the platform configuration is missing or malformed; nothing is returned
--   22023  the organisation argument is null
--   P0002  the organisation does not exist or is not active
--
-- Timestamp: reserved for this PR; later than main's newest (20261223030000_entra_sign_in_available.sql)
-- when main was merged in, per COORDINATION §3. First written as 20261222220000, never on main.
-- pgTAP: `046_provider_configuration`. `001` test 33 already covers every function in
-- `gateway_config`, so there is no allow-list row (FAQ-0010).

begin;

-- ── 1. platform configuration ───────────────────────────────────────────────────────────────
-- One row whose columns are exactly the keys of `GatewayConfiguration` (src/platform/gateway/config.ts),
-- hence the quoted "matrixRevision": the row goes to `parseGatewayConfiguration` with no mapping step
-- in which a field could be lost.
--   * providers / endpoints: the ENABLED providers in cost order. A disabled one is left out of all
--     three lists. The runtime kill switch is a separate read (`toi_control.provider_switch_state_v1`).
--   * clearance: derived from `max_cleared_class`, as section 1 of
--     20261113074600_provider_configuration.sql describes; there is no second matrix to drift from.
--   * taskClasses: the tasks for which `provider_routes` lists the provider. `route_position` has no
--     field in the parsed shape; the gateway walks DEFAULT_TASK_CHAIN_ORDER (route.ts).
--   * "matrixRevision": integer, because a bigint reaches the Worker as a string. Overflow raises.
--   * circuit: `{}`. No table stores a circuit policy; `CircuitPolicy`'s reviewed defaults apply.
create or replace function gateway_config.load_gateway_configuration_v1()
returns table (
  providers jsonb,
  endpoints jsonb,
  clearance jsonb,
  "matrixRevision" integer,
  circuit jsonb
)
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_bad text;
begin
  if not exists (select 1 from public.model_providers mp where mp.enabled) then
    raise exception 'gateway configuration: no enabled provider is recorded' using errcode = '55000';
  end if;

  -- The table's own constraint is deferrable, so a half-swapped matrix is visible inside a transaction.
  if (select count(distinct mp.clearance_revision) from public.model_providers mp) <> 1 then
    raise exception 'gateway configuration: more than one clearance_revision is recorded'
      using errcode = '55000';
  end if;

  -- `model` is nullable by design (null = registered, not configured). The other two are also CHECKs
  -- on the table; they are repeated because without them a bad value would silently drop a provider
  -- from the matrix, or a verifier from its endpoint, instead of failing.
  select string_agg(mp.provider_key, ', ' order by mp.cost_rank)
    into v_bad
    from public.model_providers mp
   where mp.enabled
     and (mp.model is null
          or public.data_class_is_valid(mp.max_cleared_class) is not true
          or (mp.verifier_model is null) <> (mp.verifier_eval_set_version is null));
  if v_bad is not null then
    raise exception 'gateway configuration: malformed provider row: %', v_bad using errcode = '55000';
  end if;

  select string_agg(mp.provider_key, ', ' order by mp.cost_rank)
    into v_bad
    from public.model_providers mp
   where mp.enabled
     and not exists (select 1 from public.provider_routes pr where pr.provider_key = mp.provider_key);
  if v_bad is not null then
    raise exception 'gateway configuration: enabled provider without a route: %', v_bad
      using errcode = '55000';
  end if;

  -- Only enabled providers count: a disabled one is in none of the returned lists, so a task that has
  -- only those would load here and then find no provider at call time.
  select string_agg(t.task_class, ', ' order by t.ord)
    into v_bad
    from unnest(array['route', 'condense', 'compose', 'verify']) with ordinality as t(task_class, ord)
   where not exists (
     select 1
       from public.provider_routes pr
       join public.model_providers mp on mp.provider_key = pr.provider_key and mp.enabled
      where pr.task_class = t.task_class);
  if v_bad is not null then
    raise exception 'gateway configuration: task without a recorded chain: %', v_bad
      using errcode = '55000';
  end if;

  return query
  select
    (select jsonb_agg(jsonb_build_object(
              'providerKey', mp.provider_key,
              'capabilityTier', mp.capability_tier,
              'costRank', mp.cost_rank,
              'taskClasses', (
                select jsonb_agg(pr.task_class order by
                         array_position(array['route', 'condense', 'compose', 'verify'], pr.task_class))
                  from public.provider_routes pr
                 where pr.provider_key = mp.provider_key),
              'maxClearedClass', mp.max_cleared_class,
              'supportsStructuredOutput', mp.supports_structured_output
            ) order by mp.cost_rank)
       from public.model_providers mp
      where mp.enabled),
    -- An optional field is absent when unset: the parsed shape does not accept null.
    (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
              'providerKey', mp.provider_key,
              'model', mp.model,
              'contextWindowUnits', mp.context_window_units,
              'verifierModel', case when mp.verifier_model is not null then jsonb_build_object(
                'model', mp.verifier_model,
                'evalSetVersion', mp.verifier_eval_set_version) end
            )) order by mp.cost_rank)
       from public.model_providers mp
      where mp.enabled),
    (select jsonb_object_agg(c.data_class, (
              select coalesce(jsonb_agg(mp.provider_key order by mp.cost_rank), '[]'::jsonb)
                from public.model_providers mp
               where mp.enabled
                 and public.data_class_rank(mp.max_cleared_class) >= public.data_class_rank(c.data_class)))
       from unnest(array['public', 'internal', 'client_confidential', 'restricted']) as c(data_class)),
    (select max(mp.clearance_revision)::integer from public.model_providers mp),
    '{}'::jsonb;
end;
$fn$;

comment on function gateway_config.load_gateway_configuration_v1() is
  'T-116 PR-4a (T-117 D-1, D-12): the platform gateway configuration as one row in the shape parseGatewayConfiguration accepts. Raises 55000 on a missing or malformed row, never a partial configuration. SECURITY DEFINER for toi_gateway_config over CONFIG_DB; no table grants. Server path only: provider identity is never shown to an employee (§9.3).';

-- ── 2. one tenant's provider policy ─────────────────────────────────────────────────────────
-- Always exactly one row, or an error. The three outcomes a caller must keep apart (D-8):
--   * recorded:    policy_recorded = true,  policy = the stored provider list per data class
--   * no policy:   policy_recorded = false, policy = every class with an EMPTY list
--   * read failed: an error
-- "No policy" means no gateway bundle (D-8). The deny-all value is the second net: a caller that
-- forgets the flag clears no provider, where a null or missing policy would read as "the platform
-- baseline applies" in narrowClearance (src/contracts/provider-route.ts).
--
-- The lists are what the tenant recorded, unfiltered. A provider disabled since then stays listed,
-- because dropping it could empty a class and lose the narrowing; the gateway intersects with the
-- platform matrix anyway. A class with no row is absent from `policy`, so the caller can see that.
--
-- SECURITY DEFINER bypasses RLS, so the function scopes itself (plan §4.3): every table is filtered by
-- the one organisation argument, and the returned organisation_id is the STORED id for the caller to
-- compare. Membership cannot be checked without auth.uid(): the caller passes
-- `TenantContext.organisationId` only (AGENTS.md §4.1), after the context was resolved.
create or replace function gateway_config.load_tenant_provider_policy_v1(p_organisation_id uuid)
returns table (
  organisation_id uuid,
  policy_recorded boolean,
  policy jsonb
)
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_policy jsonb;
begin
  if p_organisation_id is null then
    raise exception 'tenant provider policy: organisation is required' using errcode = '22023';
  end if;

  -- Null when the tenant has no row at all.
  select jsonb_object_agg(g.data_class, g.provider_keys)
    into v_policy
    from (
      select tpp.data_class, jsonb_agg(tpp.provider_key order by tpp.provider_key) as provider_keys
        from public.tenant_provider_policy tpp
       where tpp.organisation_id = p_organisation_id
       group by tpp.data_class
    ) g;

  return query
  select o.id,
         v_policy is not null,
         coalesce(v_policy,
           '{"public": [], "internal": [], "client_confidential": [], "restricted": []}'::jsonb)
    from public.organisations o
   where o.id = p_organisation_id
     and o.status = 'active';

  if not found then
    raise exception 'tenant provider policy: no active organisation' using errcode = 'P0002';
  end if;
end;
$fn$;

comment on function gateway_config.load_tenant_provider_policy_v1(uuid) is
  'T-116 PR-4a (T-117 D-8): one active tenant''s recorded provider policy, always one row or an error. policy_recorded = false means the tenant has no policy row, which gives no gateway bundle; policy is then deny-all, never permissive. SECURITY DEFINER for toi_gateway_config over CONFIG_DB; no table grants. The organisation comes from TenantContext only.';

-- ── 3. privileges ───────────────────────────────────────────────────────────────────────────
-- FAQ-0010: revoke by full signature from PUBLIC and every request role, then grant only the
-- server-path role (#134). The role and its schema USAGE come from
-- 20261126150000_provider_health_writer.sql.
revoke execute on function gateway_config.load_gateway_configuration_v1()
  from public, anon, authenticated, service_role;
revoke execute on function gateway_config.load_tenant_provider_policy_v1(uuid)
  from public, anon, authenticated, service_role;

grant execute on function gateway_config.load_gateway_configuration_v1() to toi_gateway_config;
grant execute on function gateway_config.load_tenant_provider_policy_v1(uuid) to toi_gateway_config;

commit;
