-- T-201: the per-tenant Entra issuer allow-list and the read behind the sign-in gate (plan §4.2).
--
-- Ruling #185 (2026-11-20, recorded in ADR-0003 §3b): the read is keyed on the **routed host**, not on
-- an organisation id. A read that follows `p_organisation_id` lets any signed-in user probe any
-- tenant's configuration (AGENTS.md §4.1). So the function takes the host, resolves it inside, and:
--   * applies `public.resolve_tenant_host`'s bare-host guard and its active-domain and
--     active-organisation conditions (20261105060000_tenancy_core.sql:238-247), repeated rather than
--     called so this function does not depend on that one's grants;
--   * answers the same empty list for an unknown host, an inactive one, a suspended organisation and a
--     tenant with no issuers, so the answer never says which;
--   * is executable by `authenticated` only. What stays visible is what a visitor of that host could
--     learn by starting a sign-in there, which the ruling accepts.
--
-- It sets no tenant scope. The gate runs before the membership question and must answer for an identity
-- with no membership row, and `set_tenant_scope` raises 28000 for exactly that caller (ADR-0003 §3b).
--
-- There is no write path here on purpose: no RPC, no policy, no grant. Filling the table is an owner
-- step (a tenant's real Entra tenant id is a customer value, never a fixture). Until a tenant has a
-- row, every Entra sign-in on its hosts is refused.
--
-- Tested by supabase/tests/database/012_auth_methods.test.sql (58-72) and the allow-list in
-- 001_function_privileges.test.sql (FAQ-0010).

create table public.tenant_entra_issuers (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations (id) on delete cascade,
  -- The gate compares exactly and never folds case (entra-linking.ts), so only the canonical lower-case
  -- form may be stored: an upper-case row would look configured and match nobody.
  issuer_tenant_id text not null
    check (issuer_tenant_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  created_at timestamptz not null default now(),
  unique (organisation_id, issuer_tenant_id)
);

comment on table public.tenant_entra_issuers is
  'The Entra tenant ids each organisation permits for Microsoft sign-in (plan §4.2, #185). No row means none permitted, which refuses every Entra sign-in; it never means unrestricted. No request role can read or write it.';

-- RLS on with no policies, and no grant: the function below is the only read.
alter table public.tenant_entra_issuers enable row level security;
revoke all on table public.tenant_entra_issuers from public, anon, authenticated, service_role;

create function public.entra_allowed_issuers_v1(p_host text)
returns text[]
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if p_host is null or p_host <> lower(btrim(p_host)) or p_host ~ '[[:space:]:/]' then
    raise exception 'host must be a normalized bare hostname' using errcode = '22023';
  end if;
  return (
    select coalesce(array_agg(i.issuer_tenant_id order by i.issuer_tenant_id), '{}'::text[])
      from public.tenant_domains d
      join public.organisations o on o.id = d.organisation_id
      join public.tenant_entra_issuers i on i.organisation_id = d.organisation_id
     where d.host = p_host
       and d.status = 'active'
       and o.status in ('provisioning', 'active')
  );
end;
$$;

comment on function public.entra_allowed_issuers_v1(text) is
  'T-201 (#185, ADR-0003 §3b): the Entra tenant ids permitted for the tenant the routed host resolves to, ordered. Empty for an unknown or inactive host, a suspended organisation and a tenant with none, indistinguishably; malformed input raises 22023. Pre-membership, so it sets no scope. Executable by authenticated only.';

revoke execute on function public.entra_allowed_issuers_v1(text)
  from public, anon, authenticated, service_role;
grant execute on function public.entra_allowed_issuers_v1(text) to authenticated;
