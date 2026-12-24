-- T-202 / T-201: an invitation needs its one-time token (#558, #624 option 2, ADR-0003 §3c).
--
-- Until now a confirmed address was enough to claim an invitation. Now the caller must also present the
-- token from the invitation link. The server that writes the invitation creates the token and passes
-- only its SHA-256 here, so no function, row or statement in this database that writes an invitation
-- ever holds the token. Redemption receives it, compares its hash and stores nothing.
--
-- Three functions are replaced. Each body is the merged one except for the token, and in
-- activate_tenant_v1 the host it returns and the end of the 'unchanged' outcome:
--   public.invite_member_v1           takes p_token_hash; inviting again overwrites it, so the earlier link dies
--   public.redeem_invitation_v1       takes p_token; missing, wrong, replaced, expired, spent and
--                                     other-tenant tokens all answer not_found
--   toi_control.activate_tenant_v1    takes p_token_hash; a second run writes a new token
--
-- The old signatures are dropped: an overload that needs no token would be a way round this one.
-- p_token defaults to null so that a Worker deployed before this migration gets not_found, not an error.
-- An invitation already pending has no hash and cannot be claimed; its admin invites the person again.
--
-- pgTAP: 133_invitation_token.

-- ---------------------------------------------------------------- the hash, and who may read it
alter table public.tenant_invitations add column token_hash text
  constraint tenant_invitations_token_hash_check check (token_hash ~ '^[0-9a-f]{64}$');
comment on column public.tenant_invitations.token_hash is
  'SHA-256, in hex, of the one-time token in the invitation link (#558, ADR-0003 §3c). Never the token. Null only on an invitation written before tokens existed, which cannot be redeemed. No request role may read it.';

-- Admins read their invitations as before, one column fewer. A column added later is not readable until
-- it is granted.
revoke select on table public.tenant_invitations from authenticated;
grant select (id, organisation_id, email, role_id, status, invited_by, expires_at, created_at)
  on table public.tenant_invitations to authenticated;

-- ---------------------------------------------------------------- invite_member_v1
drop function public.invite_member_v1(uuid, text, uuid);
create function public.invite_member_v1(
  p_organisation_id uuid,
  p_email text,
  p_role_id uuid,
  p_token_hash text
) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_actor uuid;
  v_email text;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_actor := auth.uid();
  if v_actor is null then
    raise exception 'no authenticated user' using errcode = '28000';
  end if;
  if v_organisation is null then
    raise exception 'tenant scope is required to invite a member' using errcode = '28000';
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

  if p_email is null or p_role_id is null then
    raise exception 'an email and a role id are required to invite a member' using errcode = '22023';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'the SHA-256 of the invitation token is required to invite a member' using errcode = '22023';
  end if;

  v_email := lower(btrim(p_email));
  -- Canonical form only: same transformation as profiles.email CHECK + ASCII-domain shape so the
  -- TypeScript canonicalEmail helper and SQL agree (plan §4.2; src/platform/identity/email.ts).
  if v_email is null
     or char_length(v_email) < 3
     or char_length(v_email) > 254
     or position(' ' in v_email) > 0
     or v_email !~ '^[^\s@,;<>":''\\]+@[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$'
  then
    raise exception 'email is not a canonical address' using errcode = '22023';
  end if;

  -- Collision with a live / ended membership of THIS tenant only. Missing profiles and non-members
  -- of this tenant both continue to insert — never an identity-existence oracle (#13(2)).
  if exists (
    select 1
      from public.organisation_memberships m
      join public.profiles p on p.id = m.user_id
     where m.organisation_id = v_organisation
       and p.email = v_email
       and m.status in ('active', 'suspended', 'removed')
  ) then
    raise exception 'not permitted to invite this address' using errcode = '42501';
  end if;

  insert into public.tenant_invitations (
    organisation_id, email, role_id, status, invited_by, expires_at, token_hash
  ) values (
    v_organisation, v_email, p_role_id, 'pending', v_actor, now() + interval '7 days', p_token_hash
  )
  on conflict (organisation_id, email) where (status = 'pending')
  do update set
    expires_at = excluded.expires_at,
    role_id = excluded.role_id,
    invited_by = excluded.invited_by,
    -- The link already sent stops working here (#558).
    token_hash = excluded.token_hash;

  return 'invited';
end;
$$;

comment on function public.invite_member_v1(uuid, text, uuid, text) is
  'Scoped RPC (FAQ-0011): writes tenant_invitations only, with the SHA-256 of the one-time token its link carries. Inviting an address again replaces the token, so the earlier link stops working. Same answer for every well-formed address; refuses active/suspended/removed members of this tenant with 42501; foreign role_id → 23503.';

-- ---------------------------------------------------------------- redeem_invitation_v1
drop function public.redeem_invitation_v1(uuid);
create function public.redeem_invitation_v1(p_organisation_id uuid, p_token text default null)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid;
  v_email text;
  v_confirmed_at timestamptz;
  v_invitation_id uuid;
  v_role_id uuid;
  v_membership_id uuid;
begin
  v_user := auth.uid();
  if v_user is null then
    raise exception 'no authenticated user' using errcode = '28000';
  end if;
  if p_organisation_id is null then
    raise exception 'an organization id is required to redeem an invitation' using errcode = '22023';
  end if;

  -- The provider-verified address, read here and nowhere else (#186 note item 2).
  select u.email, u.email_confirmed_at
    into v_email, v_confirmed_at
    from auth.users u
   where u.id = v_user;
  if not found or v_confirmed_at is null or v_email is null then
    return 'email_mismatch';
  end if;
  -- The same canonical form as the profiles and tenant_invitations CHECKs.
  v_email := lower(btrim(v_email));

  select i.id, i.role_id
    into v_invitation_id, v_role_id
    from public.tenant_invitations i
   where i.organisation_id = p_organisation_id
     and i.email = v_email
     and i.status = 'pending'
     and i.expires_at > now()
     -- A null token, or a row with no hash, matches nothing (#558, #624).
     and i.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
   for update;
  if not found then
    return 'not_found';
  end if;

  -- Never resurrect or promote: any existing row in this tenant, in any status, ends the claim.
  if exists (
    select 1
      from public.organisation_memberships m
     where m.organisation_id = p_organisation_id
       and m.user_id = v_user
  ) then
    return 'not_found';
  end if;

  -- An invitee who never signed in before has no profile yet (#179 B5). Never update an existing one.
  insert into public.profiles (id, email)
  values (v_user, v_email)
  on conflict (id) do nothing;

  insert into public.organisation_memberships (organisation_id, user_id, status, joined_at)
  values (p_organisation_id, v_user, 'active', now())
  returning id into v_membership_id;

  insert into public.membership_roles (organisation_id, membership_id, role_id)
  values (p_organisation_id, v_membership_id, v_role_id);

  update public.tenant_invitations
     set status = 'accepted'
   where id = v_invitation_id
     and status = 'pending';

  return 'redeemed';
end;
$$;

comment on function public.redeem_invitation_v1(uuid, text) is
  'T-201 invite claim (#179 B5, #186, #558): the caller (auth.uid()) claims a pending, unexpired tenant_invitations row for p_organisation_id that matches both their provider-verified auth.users email and the one-time token. One transaction: profile if missing, active membership, invited role, invitation accepted. Answers redeemed | not_found | email_mismatch, and never says which part did not match. Never resurrects or promotes an existing membership row. The only authenticated-granted function that writes an active membership.';

-- ---------------------------------------------------------------- activate_tenant_v1
drop function toi_control.activate_tenant_v1(text, text, text, text);
/**
 * outcome:
 *   activated  the tenant left provisioning and the invitation was written;
 *   reissued   the tenant was already active with no member: its first-admin invitation was written
 *              again with a new token, for the same address or a corrected one (the earlier is revoked).
 * Once any membership row exists, in any status, it refuses: inviting is then the tenant admin's work.
 * It also refuses once any invitation of the tenant was accepted, so a tenant whose only admin was deleted
 * is not activated again this way.
 * host is the tenant's active domain, canonical first: where the invitation link must point.
 */
create or replace function toi_control.activate_tenant_v1(
  p_slug text,
  p_admin_email text,
  p_reason text,
  p_requested_by text,
  p_token_hash text
) returns table (
  organisation_id uuid,
  status text,
  invitation_id uuid,
  admin_email text,
  invitation_status text,
  invitation_expires_at timestamptz,
  members bigint,
  outcome text,
  host text
)
language plpgsql volatile security definer set search_path = toi_control, pg_temp as $$
#variable_conflict use_column
declare
  v_org uuid;
  v_status text;
  v_email text;
  v_role uuid;
  v_invitation uuid;
  v_host text;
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
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'p_token_hash must be the SHA-256 of the invitation token, in hex' using errcode = '22023';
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

  select d.host into v_host
    from public.tenant_domains d
   where d.organisation_id = v_org and d.status = 'active'
   order by d.is_canonical desc, d.created_at, d.host
   limit 1;
  if v_host is null then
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

  -- Only the hash is kept, so a link cannot be shown again: every accepted call writes a new token (#558).
  v_outcome := case when v_status = 'active' then 'reissued' else 'activated' end;

  update public.organisations o set status = 'active'
   where o.id = v_org and o.status <> 'active';

  -- One first-admin invitation at a time: a corrected address takes the earlier one back.
  update public.tenant_invitations i set status = 'revoked'
   where i.organisation_id = v_org and i.status = 'pending' and i.email <> v_email;

  update public.tenant_invitations i
     set role_id = v_role, invited_by = null, expires_at = now() + interval '7 days', token_hash = p_token_hash
   where i.organisation_id = v_org and i.status = 'pending' and i.email = v_email
  returning i.id into v_invitation;
  if v_invitation is null then
    insert into public.tenant_invitations (organisation_id, email, role_id, status, invited_by, expires_at, token_hash)
    values (v_org, v_email, v_role, 'pending', null, now() + interval '7 days', p_token_hash)
    returning id into v_invitation;
  end if;

  insert into toi_control.lifecycle_switch_flips
      (scope_kind, organisation_id, scope_key, state, reason, actor_role, requested_by,
       activation_outcome, invited_email)
    values
      ('tenant', v_org, null, 'on', p_reason, session_user::text, p_requested_by, v_outcome, v_email);

  return query
    select o.id, o.status, i.id, i.email, i.status, i.expires_at,
           (select count(*) from public.organisation_memberships m where m.organisation_id = o.id),
           v_outcome, v_host
      from public.organisations o
      join public.tenant_invitations i on i.organisation_id = o.id and i.id = v_invitation
     where o.id = v_org;
end;
$$;

comment on function toi_control.activate_tenant_v1(text, text, text, text, text) is
  'ADR-0025 (#460, #558): the owner activates a provisioned tenant and writes a pending admin invitation for one named address, in one transaction, with the SHA-256 of its one-time token. Writes no membership (F05). While nobody has ever become a member, running it again writes a new token, which cancels the earlier link; after that it refuses. Sends no email.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke execute on function
  public.invite_member_v1(uuid, text, uuid, text),
  public.redeem_invitation_v1(uuid, text),
  toi_control.activate_tenant_v1(text, text, text, text, text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.invite_member_v1(uuid, text, uuid, text),
  public.redeem_invitation_v1(uuid, text)
  to authenticated;
grant execute on function toi_control.activate_tenant_v1(text, text, text, text, text) to toi_control_plane;
