-- T-304 / #460 (ADR-0025): the owner activates a provisioned tenant and names its first admin.
--
-- One control-plane function, in one transaction: organisations.status goes from provisioning to
-- active, and a *pending* admin invitation is written for the named address. The person becomes a
-- member only by redeeming it (redeem_invitation_v1, unchanged). No membership is written here, so
-- the control plane and the platform admin gain no access to the tenant (F05).
--
-- resume_tenant_v1 is unchanged and still refuses a tenant in provisioning.
--
-- pgTAP: 132_activate_tenant; 134_activate_tenant_locks (two sessions). Script mirror: scripts/provision-tenant.mjs --activate.

-- ---------------------------------------------------------------- an invitation with no inviting member
-- A control-plane invitation has no tenant profile behind it. invite_member_v1 always sets the column,
-- so null means exactly "written by the control plane"; who asked is in lifecycle_switch_flips.
alter table public.tenant_invitations alter column invited_by drop not null;
comment on column public.tenant_invitations.invited_by is
  'The member who sent the invitation (invite_member_v1). Null when toi_control.activate_tenant_v1 wrote it: the control plane is not a tenant member (ADR-0025, F05).';

-- ---------------------------------------------------------------- the history says what an activation did
-- Without these, an activation, a reissue and a resume are the same row (owner decision on #897, 2026-12-24).
alter table toi_control.lifecycle_switch_flips
  add column activation_outcome text,
  add column invited_email text,
  add constraint lifecycle_switch_flips_activation_check check (
    (activation_outcome is null and invited_email is null)
    or
    (activation_outcome is not null and activation_outcome in ('activated', 'reissued') and invited_email is not null
     and scope_kind = 'tenant' and state = 'on')
  );
comment on column toi_control.lifecycle_switch_flips.activation_outcome is
  'activate_tenant_v1 only: activated (the tenant left provisioning) or reissued (it was already active and its first-admin invitation was written again). Null on every other flip.';
comment on column toi_control.lifecycle_switch_flips.invited_email is
  'activate_tenant_v1 only: the address that was invited as first admin.';

-- The same read with those two columns at the end. A changed result type needs a drop.
drop function toi_control.lifecycle_switch_history_v1(text, uuid, text, integer);
create function toi_control.lifecycle_switch_history_v1(
  p_scope_kind text,
  p_organisation_id uuid,
  p_scope_key text,
  p_limit integer default 50
) returns table (
  flip_id bigint,
  scope_kind text,
  organisation_id uuid,
  scope_key text,
  state text,
  reason text,
  actor_role text,
  requested_by text,
  flipped_at timestamptz,
  activation_outcome text,
  invited_email text
)
language plpgsql stable security definer set search_path = toi_control, pg_temp as $$
begin
  if p_scope_kind is null
     or p_scope_kind not in ('tenant', 'expert', 'provider') then
    raise exception 'p_scope_kind must be tenant, expert or provider'
      using errcode = '22023';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'p_limit must be between 1 and 500' using errcode = '22023';
  end if;
  if p_scope_kind = 'tenant' and p_organisation_id is null then
    raise exception 'a tenant history read names an organisation' using errcode = '22023';
  end if;
  if p_scope_kind <> 'tenant' and p_organisation_id is not null then
    raise exception 'a non-tenant history read names no organisation' using errcode = '22023';
  end if;

  return query
    select f.id, f.scope_kind, f.organisation_id, f.scope_key, f.state, f.reason,
           f.actor_role, f.requested_by, f.flipped_at,
           f.activation_outcome, f.invited_email
      from toi_control.lifecycle_switch_flips f
     where f.scope_kind = p_scope_kind
       and (p_scope_kind <> 'tenant' or f.organisation_id = p_organisation_id)
       and coalesce(f.scope_key, '') = coalesce(p_scope_key, '')
     order by f.flipped_at desc, f.id desc
     limit p_limit;
end;
$$;
comment on function toi_control.lifecycle_switch_history_v1(text, uuid, text, integer) is
  'The flips, newest first, with actor and reason, and for an activation its outcome and the invited address: what makes "actor and reason per flip" an actual capability rather than a column.';

-- ---------------------------------------------------------------- activation
/**
 * outcome:
 *   activated  the tenant left provisioning and the invitation was written;
 *   reissued   the tenant was already active with no member, and the first-admin invitation was
 *              renewed or moved to a corrected address (an earlier pending one is revoked);
 *   unchanged  the same address already holds a live first-admin invitation: nothing was written.
 * Once any membership row exists, in any status, it refuses: inviting is then the tenant admin's work.
 * It also refuses once any invitation of the tenant was accepted, so a tenant whose only admin was deleted
 * is not activated again this way.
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

  -- Lock order: the pending invitations, then the organisation. A redemption locks its invitation and later
  -- updates the organisation row (bump_policy_revision), so the other order can deadlock with it. Waiting
  -- here also means that a redemption in progress has committed its membership before the checks below.
  perform 1
     from public.tenant_invitations i
     join public.organisations o on o.id = i.organisation_id
    where o.slug = p_slug and i.status = 'pending'
      for update of i;

  -- One activation, suspension or resume of a tenant at a time: without this lock, the status read here
  -- could be out of date and a suspended tenant would be made active. `no key update` is enough for that,
  -- and does not block the foreign-key checks of unrelated inserts.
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

  if exists (select 1 from public.organisation_memberships m where m.organisation_id = v_org) then
    raise exception 'this tenant already has a membership: its own admin invites further members'
      using errcode = '22023';
  end if;
  if exists (select 1 from public.tenant_invitations i
              where i.organisation_id = v_org and i.status = 'accepted') then
    raise exception 'this tenant already had a member: activation is only for a tenant nobody has joined'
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
        (scope_kind, organisation_id, scope_key, state, reason, actor_role, requested_by,
         activation_outcome, invited_email)
      values
        ('tenant', v_org, null, 'on', p_reason, session_user::text, p_requested_by, v_outcome, v_email);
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
  'ADR-0025 (#460): the owner activates a provisioned tenant and writes a pending admin invitation for one named address, in one transaction. Writes no membership (F05). While nobody has ever become a member it also renews or corrects that invitation; after that it refuses. Sends no email.';
comment on table toi_control.lifecycle_switch_flips is
  'Append-only flip history (§972 actor and reason per flip). Tenant rows come from suspend/resume and activate_tenant_v1 (one per activation or reissued first-admin invitation); expert and provider rows from set_lifecycle_switch_v1. The control-plane role holds no update or delete privilege.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke execute on function toi_control.activate_tenant_v1(text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function toi_control.activate_tenant_v1(text, text, text, text) to toi_control_plane;
revoke execute on function toi_control.lifecycle_switch_history_v1(text, uuid, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function toi_control.lifecycle_switch_history_v1(text, uuid, text, integer) to toi_control_plane;
