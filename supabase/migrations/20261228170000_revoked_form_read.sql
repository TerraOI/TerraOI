-- T-301: a submitted form is a document, and its row holds the same text. After revoke_source_v1 the document
-- could no longer be found, cited or opened, but every member of its audience could still read the text in
-- form_submissions, and through get_form_submission_values_v1. A submitted row now follows its document.
-- Its author still reads it (form_submissions_author_read), so they can correct what was revoked.

alter policy form_submissions_submitted_read on public.form_submissions
  using (
    organisation_id = public.current_organisation_id()
    and public.is_active_member(organisation_id)
    and state = 'submitted'
    and (project_id is null or public.is_project_member(project_id))
    and public.source_is_readable(source_id)
  );

-- As in 20261120213000_forms.sql, except that a correction needs a readable document too. This function runs
-- with the owner's rights, so the policy above does not reach it.
create or replace function public.save_form_draft_v1(
  p_organisation_id uuid,
  p_template_id uuid,
  p_template_version text,
  p_values jsonb,
  p_supersedes_submission_id uuid default null
) returns uuid
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_template public.form_templates%rowtype;
  v_reason text;
  v_submission_id uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);

  select * into v_template
    from public.form_templates
   where id = p_template_id and organisation_id = p_organisation_id;
  if not found then
    -- One answer for "not in this tenant" and "does not exist": a second look-up by id alone would
    -- make this function a cross-tenant existence oracle (AGENTS.md §4.1).
    raise exception 'this template is not available' using errcode = '42501';
  end if;
  if v_template.version <> p_template_version or v_template.status <> 'published' then
    -- Section 16: the refusal names the version asked for, and nothing is validated against a
    -- newer one behind the caller''s back.
    raise exception 'version % of this template is not open for submissions', p_template_version
      using errcode = '22023';
  end if;
  if v_template.project_id is not null and not public.is_project_member(v_template.project_id) then
    raise exception 'this template belongs to a project you are not a member of'
      using errcode = '42501';
  end if;

  v_reason := public.form_values_reject_reason(v_template.json_schema, p_values);
  if v_reason is not null then
    raise exception 'form values were rejected: %', v_reason using errcode = '22023';
  end if;

  -- Corrections: the caller must have written the superseded draft, or it must already be a
  -- submitted row the RLS audience can see — never another member's private draft.
  if p_supersedes_submission_id is not null and not exists (
    select 1 from public.form_submissions s
     where s.id = p_supersedes_submission_id
       and s.organisation_id = p_organisation_id
       and s.template_id = p_template_id
       and (
         s.created_by = auth.uid()
         or (s.state = 'submitted'
             and (s.project_id is null or public.is_project_member(s.project_id))
             and public.source_is_readable(s.source_id))
       )) then
    raise exception 'that submission is not one you may correct' using errcode = '42501';
  end if;

  insert into public.form_submissions (
    organisation_id, template_id, template_version, project_id, created_by, state,
    values_json, supersedes_submission_id
  ) values (
    p_organisation_id, p_template_id, p_template_version, v_template.project_id, auth.uid(),
    'draft', p_values, p_supersedes_submission_id
  )
  returning id into v_submission_id;

  return v_submission_id;
end;
$$;
