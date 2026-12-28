-- T-202 (#559, owner decision 2026-12-24): what the project members page reads.
--
-- An admin manages the members of projects they are not in. The normal rules hide those projects and every
-- co-worker's profile from them, so these three reads are SECURITY DEFINER, and each one starts with the same
-- check: an active member of this organisation with projects.admin at `admin`, as add_project_member_v1 asks.
--
-- They return names and email addresses, because the owner decided that an admin picks a person by both. No other
-- read returns a co-worker's email (ADR-0021), and no policy changes here.
-- Adding and removing stay with add_project_member_v1 and remove_project_member_v1.
-- pgTAP: 186_project_member_reads.

begin;

/** Sets the tenant scope and returns the organisation, or refuses: 28000 not a member, 42501 no permission. */
create function public.require_projects_admin(p_organisation_id uuid)
returns uuid language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  if auth.uid() is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not exists (
    select 1
      from public.organisation_memberships m
      join public.membership_roles mr
        on mr.membership_id = m.id
       and mr.organisation_id = m.organisation_id
      join public.role_permissions rp
        on rp.role_id = mr.role_id
       and rp.organisation_id = m.organisation_id
       and rp.area = 'projects.admin'
       and rp.level = 'admin'
     where m.organisation_id = v_organisation
       and m.user_id = auth.uid()
       and m.status = 'active'
  ) then
    raise exception 'not permitted to administer projects' using errcode = '42501';
  end if;
  return v_organisation;
end;
$$;
comment on function public.require_projects_admin(uuid) is
  'Sets the tenant scope and returns it for an active member with projects.admin; refuses everyone else (#559). Internal: not granted to request roles.';
revoke all on function public.require_projects_admin(uuid) from public, anon, authenticated, service_role;

/** The active projects of the organisation, by name. */
create function public.list_admin_projects_v1(p_organisation_id uuid)
returns table (id uuid, key text, name text, visibility text)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_organisation uuid := public.require_projects_admin(p_organisation_id);
begin
  return query
    select p.id, p.key, p.name, p.visibility
      from public.projects p
     where p.organisation_id = v_organisation
       and p.status = 'active'
     order by lower(p.name), p.id;
end;
$$;
comment on function public.list_admin_projects_v1(uuid) is
  'Every active project of the organisation for a holder of projects.admin, also projects they are not in (#559). SECURITY DEFINER because projects_scoped_read hides those.';
revoke all on function public.list_admin_projects_v1(uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_admin_projects_v1(uuid) to authenticated;

/**
 * The people in one active project, by name. Someone whose membership of the organisation ended is still listed,
 * with that status, so that an admin can take them off. The project does not give them access (is_active_member).
 */
create function public.list_project_members_v1(p_organisation_id uuid, p_project_id uuid)
returns table (user_id uuid, display_name text, email text, membership_status text, added_at timestamptz)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_organisation uuid := public.require_projects_admin(p_organisation_id);
begin
  if not exists (
    select 1 from public.projects p
     where p.id = p_project_id and p.organisation_id = v_organisation and p.status = 'active'
  ) then
    raise exception 'no such project in this organization' using errcode = '42501';
  end if;
  return query
    select pm.user_id, nullif(btrim(pr.display_name), ''), pr.email, coalesce(m.status, 'removed'), pm.created_at
      from public.project_memberships pm
      join public.profiles pr on pr.id = pm.user_id
      left join public.organisation_memberships m
        on m.organisation_id = pm.organisation_id
       and m.user_id = pm.user_id
     where pm.organisation_id = v_organisation
       and pm.project_id = p_project_id
     order by lower(coalesce(nullif(btrim(pr.display_name), ''), pr.email)), pm.user_id;
end;
$$;
comment on function public.list_project_members_v1(uuid, uuid) is
  'Name, email and organisation status of everyone in one active project, for a holder of projects.admin (#559). An unknown, archived or foreign project is 42501.';
revoke all on function public.list_project_members_v1(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_project_members_v1(uuid, uuid) to authenticated;

/** The people an admin can choose from: the active members of the organisation, by name. */
create function public.list_active_members_v1(p_organisation_id uuid)
returns table (user_id uuid, display_name text, email text)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_organisation uuid := public.require_projects_admin(p_organisation_id);
begin
  return query
    select m.user_id, nullif(btrim(pr.display_name), ''), pr.email
      from public.organisation_memberships m
      join public.profiles pr on pr.id = m.user_id
     where m.organisation_id = v_organisation
       and m.status = 'active'
     order by lower(coalesce(nullif(btrim(pr.display_name), ''), pr.email)), m.user_id;
end;
$$;
comment on function public.list_active_members_v1(uuid) is
  'Name and email of the active members of the organisation, for a holder of projects.admin to choose from (#559).';
revoke all on function public.list_active_members_v1(uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_active_members_v1(uuid) to authenticated;

commit;
