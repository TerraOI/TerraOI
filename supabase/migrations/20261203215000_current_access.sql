-- T-102 D-4 (#297 ruling, 2026-12-03; FAQ-0022): where `TenantContext.permittedServiceKeys` and
-- `permittedProjectIds` come from in production. Until now `tenancy-data-api.ts` filled both with a
-- fail-closed `[]`, so every wired expert was refused `out_of_scope`.
--
-- One scoped read, the same shape as `current_policy_revision_v1`
-- (20261113010000_scoped_identity_reads.sql) and FAQ-0011: `p_organisation_id uuid` first, and
-- `set_tenant_scope` as its first statement, in the same transaction as the work. It returns one row
-- with three values, all read by a single statement and so from one snapshot:
--
--  * `service_keys`: the organisation's ENABLED `tenant_services` keys. In M1 "permitted service"
--    means tenant entitlement only (FAQ-0022); a later role narrowing belongs inside this function,
--    never in chat.
--  * `project_ids`: the caller's own `project_memberships` in ACTIVE projects of this organisation.
--    Parity with T-214's `collection_is_readable` / `source_audience_allows`
--    (20261124140000_project_acl.sql:50-70, 103-111): membership of the project, and the project's
--    status is `active`. An `organisation`-visibility project the caller can see but is not a member
--    of is not a membership, and is not listed.
--  * `policy_revision`: `organisations.policy_revision`, read in the same statement, so
--    `resolveTenantContext` stamps the revision the lists were derived under and the pre-delivery
--    recheck catches a mid-run revocation (every write that changes either list bumps it:
--    `tenant_services` and `project_memberships` carry the #98 bump triggers).
--
-- SECURITY INVOKER on purpose: the caller's RLS is the ceiling (`tenant_services_scoped_read`,
-- `projects_scoped_read`, `project_memberships_scoped_read`, `organisations_member_read`), and the
-- explicit predicates below only ever narrow it. No user id is an argument; it is `auth.uid()`.
-- A caller who is not an active member of an active organisation is refused 28000 by the scope
-- helper, never answered with empty lists — an empty answer would read as "no access" for a
-- different reason than the real one.

create or replace function public.current_access_v1(p_organisation_id uuid)
returns table (service_keys text[], project_ids uuid[], policy_revision bigint)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  perform public.set_tenant_scope(p_organisation_id);

  return query
    select
      array(
        select ts.service_key
          from public.tenant_services ts
         where ts.organisation_id = p_organisation_id
           and ts.enabled = true
         order by ts.service_key
      )::text[],
      array(
        select pr.id
          from public.project_memberships pm
          join public.projects pr
            on pr.id = pm.project_id
           and pr.organisation_id = pm.organisation_id
         where pm.organisation_id = p_organisation_id
           and pm.user_id = auth.uid()
           and pr.status = 'active'
         order by pr.id
      )::uuid[],
      o.policy_revision
      from public.organisations o
     where o.id = p_organisation_id;

  if not found then
    -- The scope helper already refused any non-member, so a missing row is a tenancy fact and gets the
    -- same code as current_policy_revision_v1: never "empty", which would look like a tenant with no
    -- services rather than a tenant this caller cannot read.
    raise exception 'organisation not visible under this scope' using errcode = '28000';
  end if;
end;
$$;

comment on function public.current_access_v1(uuid) is
  'T-102 D-4 (FAQ-0022): one scoped read returning the organisation''s enabled tenant_services keys, the caller''s memberships in active projects, and organisations.policy_revision, from one statement. Scoped RPC per FAQ-0011; called by resolveTenantContext only after current_membership_v1 returns active.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
-- PostgreSQL grants EXECUTE to PUBLIC on every new function, so it is revoked by full signature from
-- every request role and granted back only to `authenticated`. It depends on auth.uid(): anon has no use
-- for it, and nothing reads tenancy through service_role.
revoke execute on function public.current_access_v1(uuid)
  from public, anon, authenticated, service_role;

grant execute on function public.current_access_v1(uuid) to authenticated;
