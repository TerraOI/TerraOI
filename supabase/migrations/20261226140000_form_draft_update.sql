-- T-301 (Lane 1), #677: a draft is updated in place (owner decision, 2026-12-24).
--
-- save_form_draft_v1 always inserted, so saving a reopened draft left the old one behind, and submitting
-- that one later made a second record with outdated values.
--
--   1. form_submissions.revision goes up with every save.
--   2. The guard lets the values of a draft change, and only with a new revision. The template, version,
--      author and correction link stay fixed. A submitted row stays immutable.
--   3. update_form_draft_v1 saves over the caller's own draft.
--   4. submit_form_v2 names the revision that the author had open. submit_form_v1 stays for the app
--      version that is live while this deploys, and submits the revision it finds.
--   5. list_form_drafts_v2 also returns the revision.
--
-- Saving and submitting check the revision under the row lock. A mismatch changes nothing and answers
-- 22023 with DETAIL `stale_draft`. Tests: 080, 181 to 201, and the allow-list in 001.

-- ---------------------------------------------------------------- 1. the revision
alter table public.form_submissions
  add column revision integer not null default 1 check (revision >= 1);
comment on column public.form_submissions.revision is
  'Goes up by one with every save of a draft (#677). Saving and submitting name the revision the author had open.';
comment on table public.form_submissions is
  'One filled form, pinned to one exact template version. A draft is private to its author, who may save over it (#677); a submitted row is immutable and owns exactly one source_version in the knowledge pipeline (plan section 7.6, TOI-ADR-16).';

-- ---------------------------------------------------------------- 2. the guard
create or replace function public.form_submissions_guard() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  -- Audience comes from the template, never from the caller: a submission may not choose a wider
  -- project than the corpus its template writes into (section 6.2).
  if new.project_id is distinct from (
       select t.project_id from public.form_templates t
        where t.id = new.template_id and t.organisation_id = new.organisation_id) then
    raise exception 'a submission cannot choose its own project audience' using errcode = '23514';
  end if;
  if new.supersedes_submission_id is not null and not exists (
       select 1 from public.form_submissions s
        where s.id = new.supersedes_submission_id
          and s.organisation_id = new.organisation_id
          and s.template_id = new.template_id) then
    raise exception 'a correction must supersede a submission of the same template'
      using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' then
    if old.state = 'submitted' then
      -- An edit would change a row that an earlier answer already cited.
      raise exception 'a submitted form submission is immutable' using errcode = '23514';
    end if;
    if new.template_id is distinct from old.template_id
       or new.template_version is distinct from old.template_version
       or new.created_by is distinct from old.created_by
       or new.organisation_id is distinct from old.organisation_id
       or new.supersedes_submission_id is distinct from old.supersedes_submission_id then
      raise exception 'only the values of a form draft can change' using errcode = '23514';
    end if;
    -- #677: a save raises the revision by one and leaves a draft. Capture changes neither the values
    -- nor the revision.
    if new.revision <> old.revision and (new.revision <> old.revision + 1 or new.state <> 'draft')
       or new.values_json is distinct from old.values_json and new.revision = old.revision then
      raise exception 'the values of a form draft change only with its next revision' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;
comment on function public.form_submissions_guard() is
  'Defense in depth behind the RPCs: no self-chosen audience, corrections stay on one template, only the values of a draft change and only with its next revision (#677), and nothing about a submitted row changes.';

-- ---------------------------------------------------------------- 3. save over a draft
/**
 * Saves new values over one of the caller's own drafts and returns its new revision.
 *
 * Error vocabulary: 28000 not a member of that organization; 42501 no such draft of the caller's (a
 * colleague's, a foreign and an unknown id share this answer), or the template belongs to a project the
 * caller is no longer in; 22023 with DETAIL `stale_draft` the draft has another revision; 22023 it was
 * already captured, its version is closed, or the values fail the schema.
 */
create function public.update_form_draft_v1(
  p_organisation_id uuid,
  p_submission_id uuid,
  p_revision integer,
  p_values jsonb
) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_submission public.form_submissions%rowtype;
  v_template public.form_templates%rowtype;
  v_reason text;
begin
  perform public.set_tenant_scope(p_organisation_id);

  select * into v_submission
    from public.form_submissions
   where id = p_submission_id and organisation_id = p_organisation_id and created_by = auth.uid()
   for update;
  if not found then
    raise exception 'no such draft' using errcode = '42501';
  end if;
  if v_submission.state = 'submitted' then
    raise exception 'this submission was already captured' using errcode = '22023';
  end if;
  if v_submission.revision is distinct from p_revision then
    raise exception 'this draft was changed somewhere else' using errcode = '22023', detail = 'stale_draft';
  end if;

  select * into v_template
    from public.form_templates
   where id = v_submission.template_id and organisation_id = p_organisation_id
     and version = v_submission.template_version;
  if not found or v_template.status <> 'published' then
    raise exception 'version % of this template is no longer open for submissions',
      v_submission.template_version using errcode = '22023';
  end if;
  if v_template.project_id is not null and not public.is_project_member(v_template.project_id) then
    raise exception 'this template belongs to a project you are not a member of' using errcode = '42501';
  end if;

  v_reason := public.form_values_reject_reason(v_template.json_schema, p_values);
  if v_reason is not null then
    raise exception 'form values were rejected: %', v_reason using errcode = '22023';
  end if;

  update public.form_submissions
     set values_json = p_values, revision = v_submission.revision + 1, updated_at = now()
   where id = p_submission_id and organisation_id = p_organisation_id;

  return v_submission.revision + 1;
end;
$$;
comment on function public.update_form_draft_v1(uuid, uuid, integer, jsonb) is
  'Saves new values over the caller''s own draft when it still has revision p_revision, and returns the next revision (#677). The template, version, author and correction link stay as they are.';

-- ---------------------------------------------------------------- 4. submit one revision
-- The body of submit_form_v1 (20261224090000) with one check added: the revision.
create function public.submit_form_v2(p_organisation_id uuid, p_submission_id uuid, p_revision integer)
returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
declare
  v_submission public.form_submissions%rowtype;
  v_template public.form_templates%rowtype;
  v_collection public.knowledge_collections%rowtype;
  v_body text;
  v_hash text;
  v_source_id uuid;
  v_version_id uuid;
  v_reason text;
begin
  perform public.set_tenant_scope(p_organisation_id);

  select * into v_submission
    from public.form_submissions
   where id = p_submission_id and organisation_id = p_organisation_id
   for update;
  if not found then
    raise exception 'no such submission' using errcode = '42501';
  end if;
  if v_submission.state = 'submitted' then
    -- Replay protection lives on the submission row itself (locked FOR UPDATE above): a replayed
    -- submit of one draft is refused with 22023 without blocking a second legitimate draft that
    -- carries the same field values (Round-1 B2).
    raise exception 'this submission was already captured' using errcode = '22023';
  end if;
  if v_submission.created_by <> auth.uid() then
    raise exception 'only the author may submit a draft' using errcode = '42501';
  end if;
  if v_submission.revision is distinct from p_revision then
    raise exception 'this draft was changed somewhere else' using errcode = '22023', detail = 'stale_draft';
  end if;

  select * into v_template
    from public.form_templates
   where id = v_submission.template_id and organisation_id = v_submission.organisation_id
     and version = v_submission.template_version;
  if not found or v_template.status <> 'published' then
    raise exception 'version % of this template is no longer open for submissions',
      v_submission.template_version using errcode = '22023';
  end if;

  -- The values are re-validated against the *pinned* version, never against the newest one (§16).
  v_reason := public.form_values_reject_reason(v_template.json_schema, v_submission.values_json);
  if v_reason is not null then
    raise exception 'form values were rejected: %', v_reason using errcode = '22023';
  end if;

  if not public.user_may_publish_into(v_template.default_collection_id) then
    raise exception 'not permitted to publish into this collection' using errcode = '42501';
  end if;

  -- #672: `for share` waits for a raise of this collection and then reads the class it committed.
  select * into v_collection
    from public.knowledge_collections
   where id = v_template.default_collection_id
   for share;

  v_body := public.form_submission_body_text(v_template.ui_hints, v_submission.values_json);
  -- Round-1 B2: hash the submission id together with the rendered body so two distinct drafts with
  -- identical answers (e.g. repeated daily pre-flight checks) each produce a distinct content_hash
  -- and both capture into the same collection.
  v_hash := encode(
    extensions.digest(convert_to(p_submission_id::text || E'\n' || v_body, 'utf8'), 'sha256'),
    'hex'
  );

  insert into public.knowledge_sources (
    organisation_id, collection_id, kind, external_id, owner_user_id
  ) values (
    p_organisation_id, v_template.default_collection_id, 'form_submission',
    'form_submission/' || p_submission_id::text, auth.uid()
  )
  returning id into v_source_id;

  insert into public.source_versions (
    organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
    content_hash, object_ref, state, parser_generation, body_text, payload
  ) values (
    p_organisation_id, v_source_id, v_template.default_collection_id, 1, auth.uid(),
    v_collection.data_class, v_hash,
    'knowledge/forms/' || p_organisation_id::text || '/' || p_submission_id::text || '.json',
    'received', 'v1', v_body,
    jsonb_build_object(
      'submission_id', p_submission_id,
      'template_id', v_template.id,
      'template_version', v_template.version,
      'service_key', v_template.service_key,
      'name', v_template.name,
      'values', v_submission.values_json
    )
  )
  returning id into v_version_id;

  update public.form_submissions
     set state = 'submitted', body_text = v_body,
         source_id = v_source_id, source_version_id = v_version_id
   where id = p_submission_id and organisation_id = p_organisation_id;

  return p_submission_id;
exception
  when unique_violation then
    raise exception 'this submission was already captured' using errcode = '22023';
end;
$$;
comment on function public.submit_form_v2(uuid, uuid, integer) is
  'Captures the caller''s own draft at revision p_revision as a knowledge source plus one source_version and one outbox event, in one transaction. A replay is 22023, never a second version. Another revision is 22023 with DETAIL stale_draft (#677).';

create or replace function public.submit_form_v1(p_organisation_id uuid, p_submission_id uuid)
returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp
as $$
begin
  return public.submit_form_v2(p_organisation_id, p_submission_id,
    (select s.revision from public.form_submissions s
      where s.id = p_submission_id and s.organisation_id = p_organisation_id));
end;
$$;
comment on function public.submit_form_v1(uuid, uuid) is
  'submit_form_v2 for whichever revision the draft has now. Only for the app version before #677; drop it once nothing calls it.';

-- ---------------------------------------------------------------- 5. the list, with the revision
/** list_form_drafts_v1 (20261204110000) plus `revision`. SECURITY INVOKER for the same reason. */
create function public.list_form_drafts_v2(p_organisation_id uuid, p_template_id uuid)
returns table (
  id uuid,
  template_id uuid,
  template_version text,
  revision integer,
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
    select s.id, s.template_id, s.template_version, s.revision, s.values_json,
           s.supersedes_submission_id, s.created_at, s.updated_at
      from public.form_submissions s
     where s.organisation_id = p_organisation_id
       and s.created_by = auth.uid()
       and s.state = 'draft'
       and (p_template_id is null or s.template_id = p_template_id)
     order by s.updated_at desc, s.id;
end;
$$;
comment on function public.list_form_drafts_v2(uuid, uuid) is
  'The caller''s own drafts with the revision that saving and submitting must name (#677). SECURITY INVOKER under form_submissions_author_read. list_form_drafts_v1 is only for the app version before #677.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke execute on function
  public.update_form_draft_v1(uuid, uuid, integer, jsonb),
  public.submit_form_v2(uuid, uuid, integer),
  public.list_form_drafts_v2(uuid, uuid)
  from public, anon, authenticated, service_role;

grant execute on function
  public.update_form_draft_v1(uuid, uuid, integer, jsonb),
  public.submit_form_v2(uuid, uuid, integer),
  public.list_form_drafts_v2(uuid, uuid)
  to authenticated;
