-- T-304 follow-up to #356 (#67): `toi_control.provision_tenant_v1` adopts the widened
-- organisations.locale and organisations.timezone CHECKs.
--
-- #356 (`20261203210000_locale_timezone_checks.sql`) widened the two CHECKs to the regexes the
-- supervisor ruled on #67, and said that widening provisioning is "a separate, stacked T-304
-- follow-up". This is that follow-up. Until now provision_tenant_v1
-- (`20261120214000_lifecycle_switches.sql:462-469`) still copied the old rules, so it refused `en-GB`
-- and three-level IANA zones with 22023 although the table now stores them, and it accepted `en-Gbr`
-- and a dotted timezone segment, which then failed at the INSERT with a raw 23514 from the CHECK.
--
-- The #67 ruling: mirroring the old CHECK was the holding pattern, "stop mirroring once this lands".
-- So the RPC's two input checks are now exactly the ruled CHECKs:
--   * locale:   ^[a-z]{2,3}(-([A-Z]{2}|[0-9]{3}))?$
--   * timezone: ^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+){0,2}$ and char_length(p_timezone) <= 64
-- With the length ceiling included, every value the RPC accepts is one the table stores. Anything
-- stricter (Intl) belongs to the application layer (docs/contracts/tenancy-and-context.md).
--
-- Merged migrations are immutable (AGENTS.md §6), so this re-creates the function with the same
-- seven-argument signature and return table. The body is `20261120214000`'s verbatim except those two
-- checks and their messages. Out of scope and unchanged: the host check and the tenant_domains insert
-- (D-26, a second canonical host, is open), and the reserved-slug list.
--
-- Privileges (FAQ-0010). `create or replace` keeps the existing ACL, but the revoke and grant are
-- restated by full signature so this file reads alone: revoked from public, anon, authenticated and
-- service_role; EXECUTE to toi_control_plane only (ADR-0012). Owner unchanged. No new function.
--
-- Timestamp claim (daily sync, COORDINATION §3): after `20261203224000` (#305), the newest held by an
-- open PR on 2026-12-04. Exactly one migration in this PR.
-- pgTAP: `supabase/tests/database/100_lifecycle_switches.test.sql` 71-71h.
-- Script mirror: `scripts/provision-tenant.mjs` RULES, pinned by provision-tenant.test.mjs 9, 9b, 9c.

begin;

create or replace function toi_control.provision_tenant_v1(
  p_slug text,
  p_host text,
  p_display_name text,
  p_locale text,
  p_timezone text,
  p_reason text,
  p_requested_by text
) returns table (
  organisation_id uuid,
  status text,
  host text,
  roles bigint,
  permissions bigint,
  members bigint
)
language plpgsql volatile security definer set search_path = toi_control, pg_temp as $$
#variable_conflict use_column
declare
  v_org uuid;
  v_host_owner uuid;
begin
  -- RETURNS TABLE OUT `host` collides with the column of the same name. use_column covers
  -- ordinary SQL; ON CONFLICT inference still sees the OUT name, so the insert below targets
  -- tenant_domains_host_key by constraint (tenancy_core: host text not null unique).
  perform toi_control.require_control_plane();

  if p_slug is null or p_slug !~ '^[a-z0-9][a-z0-9-]{1,62}$' then
    raise exception 'p_slug must match the organisations.slug CHECK (lowercase, 2-63 characters)'
      using errcode = '22023';
  end if;
  if p_slug in ('admin', 'platform', 'staging', 'www', 'terraoi') then
    raise exception 'p_slug is reserved (tenant_domains.kind classes, the plan §214 apex alias, or the zone label)'
      using errcode = '22023';
  end if;
  if p_host is null
     or p_host !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9]))+$'
     or (length(p_host) - length(replace(p_host, '.', ''))) > 2 then
    raise exception 'p_host must be an exact normalized host with at most one subdomain level (tenancy_core:41-44)'
      using errcode = '22023';
  end if;
  if p_display_name is null or p_display_name !~ '^\S(.*\S)?$' or char_length(p_display_name) > 200 then
    raise exception 'p_display_name must match the organisations.display_name CHECK' using errcode = '22023';
  end if;
  if p_locale is null or p_locale !~ '^[a-z]{2,3}(-([A-Z]{2}|[0-9]{3}))?$' then
    raise exception 'p_locale must match the organisations.locale CHECK (a language, optionally a two-letter or three-digit region, e.g. en, en-GB, es-419)'
      using errcode = '22023';
  end if;
  if p_timezone is null
     or p_timezone !~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+){0,2}$'
     or char_length(p_timezone) > 64 then
    raise exception 'p_timezone must match the organisations.timezone CHECK (an IANA-shaped name of up to three levels and 64 characters, e.g. Europe/London)'
      using errcode = '22023';
  end if;
  if p_reason is null or btrim(p_reason) = '' or char_length(p_reason) > 500 then
    raise exception 'p_reason is required (1-500 characters)' using errcode = '22023';
  end if;
  if p_requested_by is null or btrim(p_requested_by) = '' or char_length(p_requested_by) > 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  select d.organisation_id into v_host_owner from public.tenant_domains d where d.host = p_host;
  select o.id into v_org from public.organisations o where o.slug = p_slug;
  if v_host_owner is not null and (v_org is null or v_host_owner <> v_org) then
    raise exception 'that host already belongs to another organisation' using errcode = '23505';
  end if;

  insert into public.organisations (id, slug, display_name, status, locale, timezone)
  values (gen_random_uuid(), p_slug, p_display_name, 'provisioning', p_locale, p_timezone)
  on conflict (slug) do nothing;

  select o.id into v_org from public.organisations o where o.slug = p_slug;

  insert into public.tenant_domains (organisation_id, host, kind, status)
  values (v_org, p_host, 'tenant', 'active')
  on conflict on constraint tenant_domains_host_key do nothing;

  insert into public.organisation_roles (organisation_id, key, name)
  values (v_org, 'member', 'Member'), (v_org, 'admin', 'Tenant admin')
  on conflict (organisation_id, key) do nothing;

  insert into public.role_permissions (organisation_id, role_id, area, level)
  select v_org, r.id, p.area, p.level
    from public.organisation_roles r
    join (values
      ('member', 'chat.ask', 'read'),
      ('member', 'knowledge.read', 'read'),
      ('member', 'projects.read', 'read'),
      ('admin', 'knowledge.admin', 'admin'),
      ('admin', 'members.admin', 'admin'),
      ('admin', 'projects.admin', 'admin')
    ) as p(role_key, area, level) on p.role_key = r.key
   where r.organisation_id = v_org
  on conflict (role_id, area) do nothing;

  return query
    select o.id,
           o.status,
           (select d.host from public.tenant_domains d
             where d.organisation_id = o.id and d.host = p_host),
           (select count(*) from public.organisation_roles r where r.organisation_id = o.id),
           (select count(*) from public.role_permissions rp where rp.organisation_id = o.id),
           (select count(*) from public.organisation_memberships m where m.organisation_id = o.id)
      from public.organisations o
     where o.id = v_org;
end;
$$;
comment on function toi_control.provision_tenant_v1(text, text, text, text, text, text, text) is
  'F05: provision or resume a tenant by script (plan §15.0). Returns the read-back the operator script asserts, so toi_control_plane never SELECTs tenancy tables. Seeds no membership, entitlement or brand row.';

-- ---------------------------------------------------------------- privileges (FAQ-0010), restated
revoke execute on function
  toi_control.provision_tenant_v1(text, text, text, text, text, text, text)
  from public, anon, authenticated, service_role;

grant execute on function
  toi_control.provision_tenant_v1(text, text, text, text, text, text, text)
  to toi_control_plane;

commit;
