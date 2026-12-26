-- T-302 / #683 (owner decision, 2026-12-23): a reviewer who approves a note that is already in the collection is
-- told so.
--
-- A dead copy has not blocked an approval since 20261225140000, which made the unique index cover live copies
-- only (#643). What was missing is the reason. Every unique violation gave the same 22023, and the app could
-- not tell a duplicate from a note that was already decided. Now:
--   1. a clash on source_versions_live_content gives 22023 with DETAIL `identical_note`. The constraint name
--      decides, not the message;
--   2. any other unique violation gives 22023 with no DETAIL and a text that does not mention a duplicate;
--   3. so does a live copy that the caller cannot read, for example an approved note that cites a document of
--      another project (#938). The refusal must not tell them about it.
-- In each case the note stays `submitted`, and no source, version or event is stored.
--
-- The body is the one of 20261224130000 with only the changes marked #683. The three writes moved into a block
-- of their own: the old handler was on the whole function, where the tenant scope is already undone and
-- source_is_readable always answers false. The signature and privileges do not change.
--
-- Locks are unchanged: the submission, then the collection (`for share`), then new rows. A second approval of
-- the same text waits on the index until the first ends. The first needs nothing that the second holds.
-- pgTAP: 169_duplicate_note, with two approvals at once.

begin;

create or replace function public.review_knowledge_submission_v1(
  p_organisation_id uuid,
  p_submission_id uuid,
  p_decision text,
  p_reason text default null
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_submission public.knowledge_submissions%rowtype;
  v_collection public.knowledge_collections%rowtype;
  v_class text;
  v_hash text;
  v_source_id uuid;
  v_version_id uuid;
  v_constraint text;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if p_decision is null or p_decision not in ('approve', 'reject') then
    raise exception 'decision must be approve or reject' using errcode = '22023';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to review knowledge submissions' using errcode = '42501';
  end if;

  select * into v_submission
    from public.knowledge_submissions
   where id = p_submission_id
     and organisation_id = v_organisation
   for update;
  -- One answer for an unknown id, a collection the caller cannot read and a hidden note, before the state
  -- is checked, so the id of a note tells the caller nothing (#673).
  if not found
     or not public.collection_is_readable(v_submission.collection_id)
     or not public.cited_sources_are_readable(v_submission.cited_source_version_ids) then
    raise exception 'no such submission' using errcode = 'P0002';
  end if;
  if v_submission.state <> 'submitted' then
    -- Duplicate review is a no-op refusal: never a second source (#73 / acceptance).
    raise exception 'submission is no longer awaiting review' using errcode = '22023';
  end if;
  if v_submission.author_user_id = v_user then
    raise exception 'author cannot review their own submission' using errcode = '42501';
  end if;

  if p_decision = 'reject' then
    update public.knowledge_submissions
       set state = 'rejected',
           reviewer_user_id = v_user,
           review_reason = nullif(btrim(coalesce(p_reason, '')), ''),
           reviewed_at = now()
     where id = p_submission_id
       and organisation_id = v_organisation;
    return p_submission_id;
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = v_submission.collection_id
     and organisation_id = v_organisation
   for share;

  -- #673: a source can be revoked while this call waits for the collection, so the check above is repeated.
  if not public.cited_sources_are_readable(v_submission.cited_source_version_ids) then
    raise exception 'no such submission' using errcode = 'P0002';
  end if;

  -- #673: a cited source may have been raised since the submit. The stored class already covers the run.
  v_class := public.submission_data_class(v_submission.data_class, null, v_submission.cited_source_version_ids);
  if v_class is null or public.data_class_rank(v_collection.data_class) < public.data_class_rank(v_class) then
    raise exception 'collection does not clear the submission data class' using errcode = '23514';
  end if;

  v_hash := encode(extensions.digest(convert_to(v_submission.proposed_text, 'utf8'), 'sha256'), 'hex');

  -- #683: a block of its own, so that a clash undoes these writes and keeps the tenant scope and the locks.
  begin
    insert into public.knowledge_sources (
      organisation_id, collection_id, kind, external_id, owner_user_id
    ) values (
      v_organisation, v_submission.collection_id, 'note',
      'knowledge_submission/' || p_submission_id::text, v_submission.author_user_id
    )
    returning id into v_source_id;

    insert into public.source_versions (
      organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
      content_hash, object_ref, state, parser_generation, body_text, payload
    ) values (
      v_organisation, v_source_id, v_submission.collection_id, 1,
      -- uploaded_by is the author (server-set provenance for T-213 independence), not the reviewer.
      v_submission.author_user_id,
      -- #537: the note takes the class of its collection, which clears v_class.
      v_collection.data_class, v_hash,
      'knowledge/submissions/' || v_organisation::text || '/' || p_submission_id::text || '.json',
      'received', 'v1', v_submission.proposed_text,
      jsonb_build_object(
        'submission_id', p_submission_id,
        'kind', v_submission.kind,
        'agent_run_id', v_submission.agent_run_id,
        'cited_source_version_ids', to_jsonb(v_submission.cited_source_version_ids),
        -- §7.4: promoted answers are never independent corroboration of the sources they cited.
        'independent_corroboration', false
      )
    )
    returning id into v_version_id;

    update public.knowledge_submissions
       set state = 'approved',
           data_class = v_class,
           reviewer_user_id = v_user,
           review_reason = nullif(btrim(coalesce(p_reason, '')), ''),
           reviewed_at = now(),
           source_id = v_source_id,
           source_version_id = v_version_id
     where id = p_submission_id
       and organisation_id = v_organisation;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      -- Only a live copy of the text has a reason of its own, and only when the caller can read that copy.
      -- Every other clash gives the general error.
      if v_constraint = 'source_versions_live_content' and exists (
        select 1
          from public.source_versions v
         where v.collection_id = v_submission.collection_id
           and v.content_hash = v_hash
           and v.state not in ('revoked', 'deleting', 'deleted', 'failed', 'quarantined')
           and public.source_is_readable(v.source_id)
      ) then
        raise exception 'an identical note is already in this collection'
          using errcode = '22023', detail = 'identical_note';
      end if;
      raise exception 'the submission could not be approved' using errcode = '22023';
  end;

  return p_submission_id;
end;
$$;

comment on function public.review_knowledge_submission_v1(uuid, uuid, text, text) is
  'F15 review: approve promotes a note into the normal pipeline at the class of its collection (#537), after recomputing the note''s class from its cited versions (23514 when the collection does not clear it, #673); reject closes without a source. A live copy of the same text in the collection gives 22023 with DETAIL identical_note when the caller can read that copy; any other unique violation gives 22023 with no DETAIL (#683). P0002 for an unknown id, an unreadable collection or a cited version the caller cannot read, before the state is checked. Author may not decide (#8).';

revoke all on function public.review_knowledge_submission_v1(uuid, uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.review_knowledge_submission_v1(uuid, uuid, text, text) to authenticated;

commit;
