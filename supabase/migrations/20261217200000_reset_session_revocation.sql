-- T-201: revoke_user_sessions_v1, the revocation a completed password reset owes.
--
-- Rulings (2026-11-20, recorded in ADR-0003 §3a and §4):
--   * #182 — organisation-wide. A completed reset revokes every live session of that user on every
--     host of the same organisation. The function still takes the routed host and resolves the
--     organisation inside; the caller never passes an organisation id (AGENTS.md §4.1). An unknown or
--     inactive host is refused, and the same user's sessions under another organisation are untouched.
--   * #183 — the boolean means "the revocation ran", including when zero rows were revoked. A refused
--     host is an exception, never `false`, so "nothing to revoke" and "not allowed" cannot be confused.
--   * #184 — `toi_session_worker` gains EXECUTE on this one function (six in all). No table grant, and
--     nothing for `anon` or `authenticated`: 001 assertion 33 keeps `toi_identity` shut to both.
--
-- The host guard and the host -> organisation conditions are `public.resolve_tenant_host`'s
-- (20261105060000_tenancy_core.sql:238-247), repeated rather than called so this definer function
-- does not depend on that function's grants. search_path is `toi_identity, pg_temp` like every other
-- toi_identity definer function (014 assertion 5), so the two `public` tables are named in full.
--
-- revoked_at is `greatest(p_now, created_at)`: the table requires revoked_at >= created_at, and a row
-- created after p_now (clock skew between two Worker requests) is still a live session of a user whose
-- password just changed, so it is revoked at its own creation instant rather than skipped.
--
-- Tested by supabase/tests/database/012_auth_methods.test.sql (43-55); 014 assertion 44 and 016
-- assertion 16 count it among the session functions (FAQ-0007 per #184).

create function toi_identity.revoke_user_sessions_v1(p_user_id uuid, p_host text, p_now timestamptz)
returns boolean
language plpgsql volatile security definer set search_path = toi_identity, pg_temp as $$
declare
  v_organisation_id uuid;
begin
  if p_user_id is null or p_now is null then
    raise exception 'user id and time are required' using errcode = '22023';
  end if;
  if p_host is null or p_host <> lower(btrim(p_host)) or p_host ~ '[[:space:]:/]' then
    raise exception 'host must be a normalized bare hostname' using errcode = '22023';
  end if;

  select d.organisation_id into v_organisation_id
    from public.tenant_domains d
    join public.organisations o on o.id = d.organisation_id
   where d.host = p_host
     and d.status = 'active'
     and o.status in ('provisioning', 'active');
  if v_organisation_id is null then
    raise exception 'host does not resolve to an active organisation' using errcode = 'P0002';
  end if;

  update toi_identity.sessions s
     set revoked_at = greatest(p_now, s.created_at)
   where s.user_id = p_user_id
     and s.revoked_at is null
     and s.host in (select d.host from public.tenant_domains d where d.organisation_id = v_organisation_id);

  return true;
end;
$$;

comment on function toi_identity.revoke_user_sessions_v1(uuid, text, timestamptz) is
  'T-201 password reset: revokes every live session of p_user_id on every host of the organisation that the routed host p_host resolves to (#182). Unknown, inactive or suspended host raises P0002; malformed input raises 22023. Returns true whenever the revocation ran, including zero rows (#183). Executable by toi_session_worker only (#184).';

revoke all on function toi_identity.revoke_user_sessions_v1(uuid, text, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function toi_identity.revoke_user_sessions_v1(uuid, text, timestamptz)
  to toi_session_worker;
