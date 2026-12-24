-- T-116 (#803 option 1): the platform configuration read also returns `route_position`.
--
-- `load_gateway_configuration_v1()` stays as it is. `load_gateway_configuration_v2()` returns the same
-- one row plus `routePositions`: every `provider_routes` row, disabled providers included, with its
-- `route_position`. The loader compares that order with `DEFAULT_TASK_CHAIN_ORDER`, which is the
-- authority, and fails closed when they disagree. The order is not decided here.
--
-- Same containment as v1: SECURITY DEFINER, pinned search_path, EXECUTE for toi_gateway_config only,
-- no table grants. v1's own checks still run, because v2 reads through v1.
--
-- Timestamp: reserved for this PR; later than 20261223160000_run_audit_role.sql.
-- pgTAP: `046_provider_configuration`.

begin;

create function gateway_config.load_gateway_configuration_v2()
returns table (
  providers jsonb,
  endpoints jsonb,
  clearance jsonb,
  "matrixRevision" integer,
  circuit jsonb,
  "routePositions" jsonb
)
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
begin
  return query
  select c.providers,
         c.endpoints,
         c.clearance,
         c."matrixRevision",
         c.circuit,
         (select coalesce(jsonb_agg(jsonb_build_object(
                   'taskClass', pr.task_class,
                   'providerKey', pr.provider_key,
                   'routePosition', pr.route_position
                 ) order by array_position(array['route', 'condense', 'compose', 'verify'], pr.task_class),
                            pr.route_position), '[]'::jsonb)
            from public.provider_routes pr)
    from gateway_config.load_gateway_configuration_v1() c;
end;
$fn$;

comment on function gateway_config.load_gateway_configuration_v2() is
  'T-116 (#803): load_gateway_configuration_v1() plus routePositions, every provider_routes row with its route_position. The loader fails closed when that order disagrees with DEFAULT_TASK_CHAIN_ORDER. SECURITY DEFINER for toi_gateway_config over CONFIG_DB; no table grants.';

revoke execute on function gateway_config.load_gateway_configuration_v2()
  from public, anon, authenticated, service_role;
grant execute on function gateway_config.load_gateway_configuration_v2() to toi_gateway_config;

commit;
