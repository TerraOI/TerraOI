-- T-202: the scoped read of tenant invitations (#179 ruling, 2026-11-18; FAQ-0011).
--
-- Under PostgREST a direct select on `tenant_invitations` runs with no `current_organisation_id()`,
-- so `tenant_invitations_admin_read` (20261121190000_tenant_invitations.sql) matches nothing outside
-- an RPC that called `set_tenant_scope`. The ruling: "Reading invitations from the UI needs a scoped
-- list_invitations_v1(p_organisation_id) RPC ... Don't read the table directly from a page."
--
-- SECURITY INVOKER on purpose (precedent: list_form_drafts_v1 in 20261204110000_forms_draft_read.sql):
-- the merged admin-read policy is the ceiling and the predicates below only narrow it. The explicit
-- refusals mirror invite_member_v1 so a non-admin is told no (42501) rather than handed an empty list
-- the page would render as "no invitations". Never reads `profiles` or `auth.users`.
--
-- Timestamp 20261209222000 is the one reserved for this item; it sorts after every migration on main
-- and in the open queue (#493 110000, #496 100000, #497 120000). The merged
-- 20261121190000_tenant_invitations.sql is not edited (AGENTS.md §6).
-- Covered by supabase/tests/database/013_tenant_admin.test.sql tests 201-220 and the allow-list in
-- supabase/tests/database/001_function_privileges.test.sql (FAQ-0010).

/**
 * Pending invitations of `p_organisation_id`, newest first, for a caller holding an active
 * `members.admin` grant at `admin`. Rows whose `expires_at` has passed but whose status is still
 * `pending` ARE listed (nothing moves a row to `expired` in M1); `expires_at` is returned so the page
 * can mark them. Accepted, revoked and expired-status rows are not listed.
 */
create or replace function public.list_invitations_v1(p_organisation_id uuid)
returns table (
  id uuid,
  email text,
  role_id uuid,
  status text,
  expires_at timestamptz,
  created_at timestamptz
)
language plpgsql volatile security invoker set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_organisation uuid;
  v_actor uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_actor := auth.uid();
  if v_actor is null then
    raise exception 'no authenticated user' using errcode = '28000';
  end if;
  if v_organisation is null then
    raise exception 'tenant scope is required to list invitations' using errcode = '28000';
  end if;
  if not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not exists (
    select 1
      from public.organisation_memberships m
      join public.membership_roles mr on mr.membership_id = m.id
      join public.role_permissions rp
        on rp.role_id = mr.role_id
       and rp.organisation_id = m.organisation_id
       and rp.area = 'members.admin'
       and rp.level = 'admin'
     where m.organisation_id = v_organisation
       and m.user_id = v_actor
       and m.status = 'active'
  ) then
    raise exception 'not permitted to administer members' using errcode = '42501';
  end if;

  return query
    select i.id,
           i.email,
           i.role_id,
           i.status,
           i.expires_at,
           i.created_at
      from public.tenant_invitations i
     where i.organisation_id = v_organisation
       and i.status = 'pending'
     order by i.created_at desc, i.id;
end;
$$;

comment on function public.list_invitations_v1(uuid) is
  'Scoped read of pending tenant invitations for the admin page (#179 ruling, FAQ-0011). SECURITY INVOKER under tenant_invitations_admin_read; refuses non-members/suspended 28000 and non-admins 42501. Includes pending rows past expires_at (returned so the UI can mark them); never reads profiles or auth.users.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke execute on function
  public.list_invitations_v1(uuid)
  from public, anon, authenticated, service_role;

grant execute on function
  public.list_invitations_v1(uuid)
  to authenticated;
