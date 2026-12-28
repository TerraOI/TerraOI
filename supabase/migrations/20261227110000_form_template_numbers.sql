-- T-301 (#1037): a form template's order and maxLength mean the same in the app and in the database.
--
--   * order 1.0 and maxLength 5.0 are read as numbers. The database read digits only, so 1.0 sorted last in the
--     stored text and 5.0 was no limit.
--   * A maxLength is a whole number from 1 to 100,000, the size limit of a whole submission. A larger one than an
--     integer was accepted, and then every save that filled in the field failed.
--
-- The two functions are the ones from 20261120213000_forms.sql with only that reading changed. Stored
-- submissions keep their text. A stored template that breaks the new rule stops the migration, unchanged.
-- pgTAP 170 and src/platform/forms/template-guard.test.ts run one shared list through both sides.

begin;

-- form_templates_guard runs first and refuses a malformed schema; the case keeps this one safe without it.
create function public.form_template_max_lengths_are_valid(p_json_schema jsonb) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select not exists (
    select 1
      from jsonb_each(case when jsonb_typeof(p_json_schema -> 'properties') = 'object'
                           then p_json_schema -> 'properties' else '{}' end) as f
     where f.value ? 'maxLength'
       and case when jsonb_typeof(f.value -> 'maxLength') = 'number'
                then (f.value ->> 'maxLength')::numeric between 1 and 100000
                     and (f.value ->> 'maxLength')::numeric = trunc((f.value ->> 'maxLength')::numeric)
                else false end is not true)
$$;
comment on function public.form_template_max_lengths_are_valid(jsonb) is
  'Every maxLength in the template schema is a whole number from 1 to 100000, as extractFormFields in the app requires (#1037).';
revoke all on function public.form_template_max_lengths_are_valid(jsonb) from public, anon, authenticated, service_role;

alter table public.form_templates add constraint form_templates_max_length_1_to_100000
  check (public.form_template_max_lengths_are_valid(json_schema));

create or replace function public.form_values_reject_reason(p_json_schema jsonb, p_values jsonb)
returns text
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare
  v_props jsonb := coalesce(p_json_schema -> 'properties', '{}'::jsonb);
  v_required jsonb := coalesce(p_json_schema -> 'required', '[]'::jsonb);
  v_field record;
  v_decl jsonb;
begin
  if jsonb_typeof(p_values) <> 'object' then
    return 'the submission must be a JSON object';
  end if;
  if exists (
    select 1 from jsonb_array_elements_text(v_required) as r(key)
     where not (p_values ? r.key)) then
    return 'a required field is missing';
  end if;
  if exists (
    select 1 from jsonb_each(p_values) as f
     where not (v_props ? f.key)) then
    return 'a value names a field the template does not declare';
  end if;
  for v_field in select * from jsonb_each(p_values) loop
    v_decl := v_props -> v_field.key;
    case v_decl ->> 'type'
      when 'string' then
        if jsonb_typeof(v_field.value) <> 'string' then
          return 'a text field was given a non-text value';
        end if;
      when 'number' then
        if jsonb_typeof(v_field.value) <> 'number' then
          return 'a numeric field was given a non-numeric value';
        end if;
      when 'integer' then
        if jsonb_typeof(v_field.value) <> 'number' or (v_field.value #>> '{}') ~ '[.]' then
          return 'a whole-number field was given a non-whole value';
        end if;
      when 'boolean' then
        if jsonb_typeof(v_field.value) <> 'boolean' then
          return 'a yes/no field was given a non-boolean value';
        end if;
      else
        return 'the template declares a field type the platform does not validate';
    end case;
    if jsonb_typeof(v_decl -> 'maxLength') = 'number'
       and char_length(v_field.value #>> '{}') > (v_decl ->> 'maxLength')::numeric then
      return 'a value is longer than the template allows';
    end if;
  end loop;
  if char_length(p_values #>> '{}') > 100000 then
    return 'the submission is larger than the platform accepts';
  end if;
  return null;
end;
$$;

create or replace function public.form_submission_body_text(p_ui_hints jsonb, p_values jsonb)
returns text
language sql stable security definer set search_path = public, pg_temp
as $$
  select string_agg(s.line, E'\n' order by s.ord, s.line)
    from (
      select p.key || ': ' || coalesce(p.value #>> '{}', '') as line,
             case when jsonb_typeof(p_ui_hints -> p.key -> 'order') = 'number'
                  then (p_ui_hints -> p.key ->> 'order')::numeric else 999 end as ord
        from jsonb_each(p_values) as p
    ) as s;
$$;

commit;
