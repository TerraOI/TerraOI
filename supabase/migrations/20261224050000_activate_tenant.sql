-- T-304 / #460 (ADR-0025): the owner activates a provisioned tenant and names its first admin.
--
-- One control-plane function, in one transaction: organisations.status goes from provisioning to
-- active, and a *pending* admin invitation is written for the named address. The person becomes a
-- member only by redeeming it (redeem_invitation_v1, unchanged). No membership is written here, so
-- the control plane and the platform admin gain no access to the tenant (F05).
--
-- resume_tenant_v1 is unchanged and still refuses a tenant in provisioning.
--
-- pgTAP: 132_activate_tenant. Script mirror: scripts/provision-tenant.mjs --activate.

-- ---------------------------------------------------------------- an invitation with no inviting member
-- A control-plane invitation has no tenant profile behind it. invite_member_v1 always sets the column,
-- so null means exactly "written by the control plane"; who asked is in lifecycle_switch_flips.
alter table public.tenant_invitations alter column invited_by drop not null;
comment on column public.tenant_invitations.invited_by is
  'The member who sent the invitation (invite_member_v1). Null when toi_control.activate_tenant_v1 wrote it: the control plane is not a tenant member (ADR-0025, F05).';

-- ---------------------------------------------------------------- activation
/**
 * outcome:
 *   activated  the tenant left provisioning and the invitation was written;
 *   reissued   the tenant was already active with no member, and the first-admin invitation was
 *              renewed or moved to a corrected address (an earlier pending one is revoked);
 *   unchanged  the same address already holds a live first-admin invitation: nothing was written.
 * Once any membership row exists, in any status, it refuses: inviting is then the tenant admin's work.
 */
create or replace function toi_control.activate_tenant_v1(
  p_slug text,
  p_admin_email text,
  p_reason text,
  p_requested_by text
) returns table (
  organisation_id uuid,
  status text,
  invitation_id uuid,
  admin_email text,
  invitation_status text,
  invitation_expires_at timestamptz,
  members bigint,
  outcome text
)
language plpgsql volatile security definer set search_path = toi_control, pg_temp as $$
#variable_conflict use_column
declare
  v_org uuid;
  v_status text;
  v_email text;
  v_role uuid;
  v_invitation uuid;
  v_outcome text;
begin
  perform toi_control.require_control_plane();

  if p_slug is null or p_slug !~ '^[a-z0-9][a-z0-9-]{1,62}$' then
    raise exception 'p_slug must match the organisations.slug CHECK (lowercase, 2-63 characters)'
      using errcode = '22023';
  end if;
  -- invite_member_v1's canonical form and address rule (20261121190000_tenant_invitations.sql).
  v_email := lower(btrim(p_admin_email));
  if v_email is null
     or char_length(v_email) < 3
     or char_length(v_email) > 254
     or position(' ' in v_email) > 0
     or v_email !~ '^[^\s@,;<>":''\\]+@[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$'
  then
    raise exception 'p_admin_email is not a canonical address' using errcode = '22023';
  end if;
  if p_reason is null or btrim(p_reason) = '' or char_length(p_reason) > 500 then
    raise exception 'p_reason is required (1-500 characters)' using errcode = '22023';
  end if;
  if p_requested_by is null or btrim(p_requested_by) = '' or char_length(p_requested_by) > 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  -- One activation of a tenant at a time. `no key update`, because a full row lock would block the
  -- foreign-key check of a membership insert and could deadlock with a redemption in progress.
  select o.id, o.status into v_org, v_status
    from public.organisations o
   where o.slug = p_slug
     for no key update;
  if v_org is null then
    raise exception 'no such organisation' using errcode = '23503';
  end if;
  if v_status not in ('provisioning', 'active') then
    raise exception 'only a tenant in provisioning is activated here (resume_tenant_v1 is for a suspended one)'
      using errcode = '22023';
  end if;

  -- Lock the pending invitations before counting members. A redemption holds this lock until it has
  -- written its membership, so the count below cannot miss one that is about to commit.
  perform 1
     from public.tenant_invitations i
    where i.organisation_id = v_org and i.status = 'pending'
      for update;
  if exists (select 1 from public.organisation_memberships m where m.organisation_id = v_org) then
    raise exception 'this tenant already has a membership: its own admin invites further members'
      using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.tenant_domains d
     where d.organisation_id = v_org and d.status = 'active'
  ) then
    raise exception 'the tenant has no active domain, so its admin could not sign in' using errcode = '22023';
  end if;
  select r.id into v_role
    from public.organisation_roles r
    join public.role_permissions rp
      on rp.role_id = r.id
     and rp.organisation_id = r.organisation_id
     and rp.area = 'members.admin'
     and rp.level = 'admin'
   where r.organisation_id = v_org and r.key = 'admin';
  if v_role is null then
    raise exception 'the tenant has no admin role that can administer members' using errcode = '22023';
  end if;

  select i.id into v_invitation
    from public.tenant_invitations i
   where i.organisation_id = v_org and i.email = v_email and i.status = 'pending'
     and i.role_id = v_role and i.expires_at > now();

  if v_status = 'active' and v_invitation is not null then
    v_outcome := 'unchanged';
  else
    v_outcome := case when v_status = 'active' then 'reissued' else 'activated' end;

    update public.organisations o set status = 'active'
     where o.id = v_org and o.status <> 'active';

    -- One first-admin invitation at a time: a corrected address takes the earlier one back.
    update public.tenant_invitations i set status = 'revoked'
     where i.organisation_id = v_org and i.status = 'pending' and i.email <> v_email;

    update public.tenant_invitations i
       set role_id = v_role, invited_by = null, expires_at = now() + interval '7 days'
     where i.organisation_id = v_org and i.status = 'pending' and i.email = v_email
    returning i.id into v_invitation;
    if v_invitation is null then
      insert into public.tenant_invitations (organisation_id, email, role_id, status, invited_by, expires_at)
      values (v_org, v_email, v_role, 'pending', null, now() + interval '7 days')
      returning id into v_invitation;
    end if;

    insert into toi_control.lifecycle_switch_flips
        (scope_kind, organisation_id, scope_key, state, reason, actor_role, requested_by)
      values
        ('tenant', v_org, null, 'on', p_reason, session_user::text, p_requested_by);
  end if;

  return query
    select o.id, o.status, i.id, i.email, i.status, i.expires_at,
           (select count(*) from public.organisation_memberships m where m.organisation_id = o.id),
           v_outcome
      from public.organisations o
      join public.tenant_invitations i on i.organisation_id = o.id and i.id = v_invitation
     where o.id = v_org;
end;
$$;
comment on function toi_control.activate_tenant_v1(text, text, text, text) is
  'ADR-0025 (#460): the owner activates a provisioned tenant and writes a pending admin invitation for one named address, in one transaction. Writes no membership (F05). While nobody has become a member it also renews or corrects that invitation; after that it refuses. Sends no email.';
comment on table toi_control.lifecycle_switch_flips is
  'Append-only flip history (§972 actor and reason per flip). Tenant rows come from suspend/resume and activate_tenant_v1 (one per activation or reissued first-admin invitation); expert and provider rows from set_lifecycle_switch_v1. The control-plane role holds no update or delete privilege.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke execute on function toi_control.activate_tenant_v1(text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function toi_control.activate_tenant_v1(text, text, text, text) to toi_control_plane;
