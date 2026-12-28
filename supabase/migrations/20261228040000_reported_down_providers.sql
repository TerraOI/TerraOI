-- #1036, T-314: the gateway chain reads what the minute check of the extraction Worker found.
--
-- It returns only the providers whose newest scheduled check says down. A check older than the window says
-- nothing: if the cron stops, an old "down" must not keep a provider out of the chain. Passive rows are not
-- read, because they tell what one app isolate met, and that isolate already acts on it.
--
-- pgTAP: 200_reported_down_providers.
begin;

create function gateway_config.providers_reported_down_v1()
returns table (provider_key text)
language sql stable security definer set search_path = public, pg_temp as $$
  select p.provider_key
    from public.model_providers p
    cross join lateral (
      select h.status
        from public.provider_health h
       where h.provider_key = p.provider_key
         and h.observed_by = 'scheduled'
         -- The check runs every minute, so this allows for one late or missed run.
         and h.checked_at > now() - interval '150 seconds'
       order by h.checked_at desc
       limit 1
    ) newest
   where newest.status in ('down', 'unreachable');
$$;
comment on function gateway_config.providers_reported_down_v1() is
  'Providers whose newest scheduled health check, not older than 150 seconds, says down (#1036). EXECUTE only for toi_gateway_config; no table grant.';
revoke all on function gateway_config.providers_reported_down_v1() from public, anon, authenticated, service_role;
grant execute on function gateway_config.providers_reported_down_v1() to toi_gateway_config;

commit;
