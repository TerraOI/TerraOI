-- T-301 (Lane 1): the read side of #220 Round-1 N1 and N2, the UI follow-up the packet's Out of scope
-- promises. Third T-301 migration, on the precedent of `20261121021000_forms_read_rpc.sql` (accepted
-- under #220 B1): the read RPCs live in their own migration and no merged file is edited (AGENTS.md §6).
--
--   N1. `list_form_drafts_v1` returns the caller's own drafts, so a saved draft can be reopened after
--       a page reload. Before this, nothing read a draft back and the form always started blank.
--   N2. `get_form_submission_values_v1` returns the values of one submitted row the caller may read,
--       so a linked correction (`?supersedes=`) can start from the submitted values.
--
-- Both follow FAQ-0011: `p_organisation_id` first, `set_tenant_scope` as the first statement, so
-- they are volatile. Both are SECURITY INVOKER on purpose: the merged `form_submissions` policies
-- (`20261120213000_forms.sql`, `form_submissions_author_read` and `form_submissions_submitted_read`)
-- are the ceiling, and the explicit predicates below only narrow them. No user id is an argument:
-- the author is `auth.uid()`. A non-member or suspended member is refused 28000 by the scope helper.
--
-- Covered by `supabase/tests/database/080_forms.test.sql` tests 130-154 and the allow-list in
-- `supabase/tests/database/001_function_privileges.test.sql` (FAQ-0010).

/**
 * The caller's own drafts in `p_organisation_id`, newest first. `p_template_id` narrows to one
 * template; null lists every template (the `/forms` page). Submitted rows are never listed, and
 * another member's draft is invisible under `form_submissions_author_read`.
 */
create or replace function public.list_form_drafts_v1(
  p_organisation_id uuid,
  p_template_id uuid
)
returns table (
  id uuid,
  template_id uuid,
  template_version text,
  values_json jsonb,
  supersedes_submission_id uuid,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql volatile security invoker set search_path = public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.set_tenant_scope(p_organisation_id);

  return query
    select s.id,
           s.template_id,
           s.template_version,
           s.values_json,
           s.supersedes_submission_id,
           s.created_at,
           s.updated_at
      from public.form_submissions s
     where s.organisation_id = p_organisation_id
       and s.created_by = auth.uid()
       and s.state = 'draft'
       and (p_template_id is null or s.template_id = p_template_id)
     order by s.updated_at desc, s.id;
end;
$$;
comment on function public.list_form_drafts_v1(uuid, uuid) is
  'Scoped read of the caller''s own drafts in p_organisation_id (optionally one template), so a saved draft can be reopened after a reload (#220 N1). SECURITY INVOKER under form_submissions_author_read; submitted rows are never listed.';

/**
 * The template, pinned version and values of one submitted row in `p_organisation_id` that the
 * caller may read (`form_submissions_submitted_read`: the row's project audience; or the author's
 * own row). Unknown ids, foreign-tenant ids, rows outside the caller's project audience and drafts
 * all return zero rows, so the read is not an existence oracle (AGENTS.md §4.1).
 */
create or replace function public.get_form_submission_values_v1(
  p_organisation_id uuid,
  p_submission_id uuid
)
returns table (
  id uuid,
  template_id uuid,
  template_version text,
  values_json jsonb
)
language plpgsql volatile security invoker set search_path = public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.set_tenant_scope(p_organisation_id);

  return query
    select s.id,
           s.template_id,
           s.template_version,
           s.values_json
      from public.form_submissions s
     where s.id = p_submission_id
       and s.organisation_id = p_organisation_id
       and s.state = 'submitted';
end;
$$;
comment on function public.get_form_submission_values_v1(uuid, uuid) is
  'Scoped read of one readable submitted row''s template, pinned version and values, so a linked correction can be prefilled (#220 N2). SECURITY INVOKER under the form_submissions RLS; unknown, foreign, out-of-audience and draft ids all return no row.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke execute on function
  public.list_form_drafts_v1(uuid, uuid),
  public.get_form_submission_values_v1(uuid, uuid)
  from public, anon, authenticated, service_role;

grant execute on function
  public.list_form_drafts_v1(uuid, uuid),
  public.get_form_submission_values_v1(uuid, uuid)
  to authenticated;
