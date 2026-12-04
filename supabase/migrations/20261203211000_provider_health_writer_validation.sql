-- T-314: tighten gateway_config.record_provider_health_v1 argument validation (#251 review N1, N2).
-- N1: an unregistered provider_key reached the insert and failed as the raw FK error 23503; it is now
--     refused up front with the function's own 22023, like every other bad argument.
-- N2: a caller-supplied future checked_at was stored as given and so sorted as the "latest" health row;
--     it is now clamped to now(). A past checked_at is still stored as given.
-- Same signature, SECURITY DEFINER, search_path, comment, revoke and grant as
-- 20261126150000_provider_health_writer.sql. No table, RLS or contract change.
--
-- Timestamp (COORDINATION §3): after the newest open PR's migration, 20261203200000 (#349).

begin;

create or replace function gateway_config.record_provider_health_v1(
  p_provider_key text,
  p_status text,
  p_latency_ms integer,
  p_circuit_open boolean,
  p_observed_by text,
  p_checked_at timestamptz default now(),
  p_quota_window_reset_at timestamptz default null
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_id bigint;
begin
  if p_provider_key is null or btrim(p_provider_key) = '' then
    raise exception 'provider_key is required' using errcode = '22023';
  end if;
  if not exists (select 1 from public.model_providers where provider_key = p_provider_key) then
    raise exception 'provider_key is not a registered model provider' using errcode = '22023';
  end if;
  if p_status is null or p_status not in ('healthy', 'degraded', 'down', 'unknown', 'unreachable') then
    raise exception 'status must be an F37 health vocabulary value' using errcode = '22023';
  end if;
  if p_observed_by is null or p_observed_by not in ('scheduled', 'passive') then
    raise exception 'observed_by must be scheduled or passive' using errcode = '22023';
  end if;
  if p_circuit_open is null then
    raise exception 'circuit_open is required' using errcode = '22023';
  end if;
  if p_latency_ms is not null and (p_latency_ms < 0 or p_latency_ms > 600000) then
    raise exception 'latency_ms out of range' using errcode = '22023';
  end if;

  insert into public.provider_health (
    provider_key, checked_at, status, latency_ms, quota_window_reset_at, circuit_open, observed_by
  ) values (
    p_provider_key,
    -- A future observation time would sort as the newest row; never store one later than now().
    least(coalesce(p_checked_at, now()), now()),
    p_status,
    p_latency_ms,
    p_quota_window_reset_at,
    p_circuit_open,
    p_observed_by
  )
  returning id into v_id;

  return v_id;
end;
$fn$;

comment on function gateway_config.record_provider_health_v1(text, text, integer, boolean, text, timestamptz, timestamptz) is
  'F37 append-only health observation (#134). EXECUTE only for toi_gateway_config; no table grant. '
  'Request roles and service_role cannot call it. Status/observed_by are closed enums matching provider_health CHECKs. '
  'An unregistered provider_key is refused with 22023; a future checked_at is stored as now() (#251 N1, N2).';

revoke all on function gateway_config.record_provider_health_v1(text, text, integer, boolean, text, timestamptz, timestamptz)
  from public, anon, authenticated, service_role;

grant execute on function gateway_config.record_provider_health_v1(text, text, integer, boolean, text, timestamptz, timestamptz)
  to toi_gateway_config;

commit;
