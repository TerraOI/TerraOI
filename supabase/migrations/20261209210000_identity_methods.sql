-- T-201 (Lane 1): `redeem_invitation_v1`, the invite claim over `tenant_invitations`.
--
-- Authority: the T-201 packet's "Supervisor rulings to apply" (invite claim), the #179 ruling B5
-- (https://github.com/TerraOI/TerraOI/pull/179#issuecomment-6985900913) and the #186 supervisor note
-- items 1-5 (https://github.com/TerraOI/TerraOI/pull/186#issuecomment-6985928849).
--
--   * The caller is `auth.uid()` and the address is the caller's **provider-verified** one, read here
--     from `auth.users` (`email_confirmed_at` set). There is no `p_email` and no user argument, so a
--     caller can only ever claim their own verified address (plan §4.2: "do not auto-link unverified
--     emails"). An unverified or missing address answers `email_mismatch` and writes nothing.
--   * The invitation must be `pending`, unexpired, for `p_organisation_id` and for that canonical
--     address. Anything else (expired, revoked, accepted, another address, another tenant) answers
--     `not_found`. No row is moved to `expired` here: that write is not ruled.
--   * A membership row already present for (tenant, caller) in **any** status answers `not_found` and
--     writes nothing: a suspended or removed member is never resurrected by a claim, and a legacy
--     `invited` row is not promoted (the claim inserts; nothing else writes `active`, #179 B2/B6).
--   * Under B5 an invitee may never have signed in before, so no `profiles` row may exist, and
--     `organisation_memberships.user_id` references `profiles`. The claim therefore inserts the profile
--     when it is missing (`on conflict (id) do nothing`) and never updates an existing one: one
--     identity, one profile row.
--   * Membership (`active`), its role (`membership_roles`, the invited `role_id`) and the invitation's
--     `accepted` mark are written in this one transaction, under a row lock on the invitation, so two
--     concurrent claims cannot both succeed: the second re-checks `status = 'pending'` after the lock
--     and answers `not_found`.
--   * `bump_policy_revision` (#98) already watches all three tables; this function does not write
--     `policy_revision`.
--
-- It takes `p_organisation_id` but does not call `set_tenant_scope`: the caller is not yet an active
-- member, so the scope helper would refuse them (28000). The tenant is bound by the WHERE clause on the
-- locked invitation instead, and nothing outside that tenant is read or written.
--
-- Privileges (FAQ-0010): revoked from public, anon, authenticated and service_role by full signature
-- below, then granted to `authenticated` only; the grant is on 001's allow-list. pgTAP: slot 012
-- (`012_auth_methods.test.sql`); 013 assertion 40 exempts this function by name as the only
-- authenticated-granted function that writes an `active` membership.

create or replace function public.redeem_invitation_v1(p_organisation_id uuid)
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

comment on function public.redeem_invitation_v1(uuid) is
  'T-201 invite claim (#179 B5, #186): the caller (auth.uid()) claims a pending, unexpired tenant_invitations row for p_organisation_id matching their provider-verified auth.users email. One transaction: profile if missing, active membership, invited role, invitation accepted. Answers redeemed | not_found | email_mismatch. Never resurrects or promotes an existing membership row. The only authenticated-granted function that writes an active membership.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke execute on function
  public.redeem_invitation_v1(uuid)
  from public, anon, authenticated, service_role;

grant execute on function
  public.redeem_invitation_v1(uuid)
  to authenticated;
