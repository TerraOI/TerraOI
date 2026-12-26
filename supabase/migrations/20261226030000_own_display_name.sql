-- #878: a member reads and saves their own display name.
--
-- profiles.display_name existed, but nothing wrote it for an invited member, so the review queue could show
-- only a user id (ADR-0021). The owner decided (2026-12-24 and 2026-12-25) that people type their own name,
-- that it is optional, and that nobody enters it for someone else. So the write takes no user id: the row is
-- the caller's own. Who may see the name does not change.
--
-- A profile belongs to the person, not to a tenant (TOI-ADR-15). Someone in two workspaces has one name.

/** The caller's own display name, or null. SECURITY INVOKER: profiles_read_own admits only their own row. */
create function public.own_display_name_v1(p_organisation_id uuid)
returns text
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);
  return (select nullif(btrim(p.display_name), '') from public.profiles p where p.id = auth.uid());
end;
$$;

comment on function public.own_display_name_v1(uuid) is
  '#878: the display name of the calling active member, or null. Never another person''s.';

/**
 * Saves the caller's own display name. Answers:
 *   saved    stored, without spaces around it;
 *   invalid  nothing changed: no visible character, over 120 characters, or a character that would break or
 *            reorder the line a reviewer reads (controls, line separators, direction overrides).
 * Joiners stay allowed, because Persian and Indic names need them.
 */
create function public.set_own_display_name_v1(p_organisation_id uuid, p_display_name text)
returns text
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_name text := btrim(p_display_name);
begin
  perform public.set_tenant_scope(p_organisation_id);

  if v_name is null
     or char_length(v_name) > 120
     or v_name ~ '[\u0001-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]'
     or v_name !~ '[^\s\u00A0\u00AD\u034F\u115F\u1160\u2000-\u200D\u202F\u205F-\u2064\u2800\u3000\u3164\uFEFF\uFFA0]'
  then
    return 'invalid';
  end if;

  update public.profiles set display_name = v_name where id = auth.uid();
  return 'saved';
end;
$$;

comment on function public.set_own_display_name_v1(uuid, text) is
  '#878: the calling active member saves their own display name. Takes no user id. Answers saved | invalid. SECURITY DEFINER because profiles has no update grant or policy, and stays that way.';

revoke all on function public.own_display_name_v1(uuid) from public, anon, authenticated, service_role;
revoke all on function public.set_own_display_name_v1(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.own_display_name_v1(uuid) to authenticated;
grant execute on function public.set_own_display_name_v1(uuid, text) to authenticated;
