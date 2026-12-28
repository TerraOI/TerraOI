-- #878, follow-up to #998: a display name may not carry characters that nobody can see.
--
-- set_own_display_name_v1 accepted the tag characters U+E0000 to U+E007F. They show nothing, so a name of only
-- those looked empty, and a visible name could carry hidden text. They are now refused anywhere in a name.
-- A name of only variation selectors (U+FE00 to U+FE0F, U+E0100 to U+E01EF) looks empty too and is refused.
-- Beside a visible character they stay allowed, because Japanese names use them.
--
-- Everything else is the body of 20261226030000. The grants stay as they are. Tests: 172, 38 to 41.

create or replace function public.set_own_display_name_v1(p_organisation_id uuid, p_display_name text)
returns text
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_name text := btrim(p_display_name);
begin
  perform public.set_tenant_scope(p_organisation_id);

  if v_name is null
     or char_length(v_name) > 120
     or v_name ~ '[\u0001-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069\U000E0000-\U000E007F]'
     or v_name !~ '[^\s\u00A0\u00AD\u034F\u115F\u1160\u2000-\u200D\u202F\u205F-\u2064\u2800\u3000\u3164\uFE00-\uFE0F\uFEFF\uFFA0\U000E0100-\U000E01EF]'
  then
    return 'invalid';
  end if;

  update public.profiles set display_name = v_name where id = auth.uid();
  return 'saved';
end;
$$;
