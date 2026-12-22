-- T-201: whether the routed host's sign-in page offers Microsoft sign-in (plan §4.2).
--
-- Ruling #557 (2026-12-18, option 1; recorded in ADR-0003 §3b): the button appears only when the tenant
-- behind the routed host has at least one allowed Entra issuer. The issuer list
-- (20261217223000_entra_issuers.sql) decides whether Microsoft sign-in can work, so it also decides
-- whether the page offers it; there is no second setting that could disagree with it.
--
-- The page asks before anyone is signed in, so the read:
--   * is keyed on the **routed host** and takes no organisation id (AGENTS.md §4.1);
--   * repeats the bare-host guard and the active-domain and active-organisation conditions of
--     `public.resolve_tenant_host` and `public.entra_allowed_issuers_v1`, rather than calling either, so
--     it does not depend on their grants;
--   * answers yes or no and never an issuer id. The ids stay behind `entra_allowed_issuers_v1`, which
--     `anon` still cannot execute;
--   * answers the same `false` for an unknown host, an inactive one, a suspended organisation and a
--     tenant with no issuers. What `true` discloses is what a visitor of that host could learn by
--     starting a sign-in there, which #185 and #557 accept.
--
-- `anon` only. The login page sends the publishable key as its bearer for this read, as it does for
-- `resolve_tenant_host`, even when the browser also holds a session, so `authenticated` has no caller.
--
-- It sets no tenant scope: `set_tenant_scope` raises 28000 without a signed-in active member.
--
-- Tested by supabase/tests/database/012_auth_methods.test.sql (73-82) and the anon allow-list in
-- 001_function_privileges.test.sql (FAQ-0010).

create function public.entra_sign_in_available_v1(p_host text)
returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if p_host is null or p_host <> lower(btrim(p_host)) or p_host ~ '[[:space:]:/]' then
    raise exception 'host must be a normalized bare hostname' using errcode = '22023';
  end if;
  return exists (
    select 1
      from public.tenant_domains d
      join public.organisations o on o.id = d.organisation_id
      join public.tenant_entra_issuers i on i.organisation_id = d.organisation_id
     where d.host = p_host
       and d.status = 'active'
       and o.status in ('provisioning', 'active')
  );
end;
$$;

comment on function public.entra_sign_in_available_v1(text) is
  'T-201 (#557, ADR-0003 §3b): whether the tenant the routed host resolves to permits at least one Entra issuer. False for an unknown or inactive host, a suspended organisation and a tenant with none, indistinguishably; malformed input raises 22023. Never returns an issuer id. Pre-sign-in, so it sets no scope. Executable by anon only.';

revoke execute on function public.entra_sign_in_available_v1(text)
  from public, anon, authenticated, service_role;
grant execute on function public.entra_sign_in_available_v1(text) to anon;
