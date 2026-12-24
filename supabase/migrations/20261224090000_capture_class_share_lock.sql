-- T-213 / #672 (owner decision, 2026-12-23): a capture that meets review_reclass_v1 stores the raised class.
--
-- register_source_version_v1 and submit_form_v1 read the collection's class without a lock. A raise that
-- had not committed yet was invisible to that read. The capture then waited on the foreign key of the
-- source it inserts, and stored the old class after the raise had finished. Both functions now read the
-- collection `for share`. Nothing else in them changes: the bodies are those of 20261116213000 and
-- 20261121021000.
--
-- Lock order: the capture's own row (upload session or form submission), then the collection, then new rows.
--   * review_reclass_v1 locks the collection first, then the versions, chunks and artifacts under it. It
--     never locks an upload session or a form submission, so it cannot wait for a capture that waits for it.
--   * approve_eval_case_with_evidence_v1 also takes the collection `for share`. Share locks do not block
--     each other, so captures into one collection still run side by side.
--   * update_collection_v1 updates the collection row and locks nothing after it.
--   * Publish, revoke and the worker functions lock jobs, sources and versions, never the collection.
--   * No capture updates the collection, so no share lock is ever upgraded.
--
-- Approved notes take the class of their submission (#537) and are not changed here.

-- ---------------------------------------------------------------- 1. the upload
create or replace function public.register_source_version_v1(
  p_organisation_id uuid,
  p_upload_session_id uuid,
  p_content_hash text,
  p_size_bytes bigint,
  p_media_type text
) returns table (
  o_source_id uuid,
  o_source_version_id uuid,
  o_state text,
  o_already_uploaded boolean
)
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_session public.knowledge_upload_sessions;
  v_collection public.knowledge_collections;
  v_existing_version public.source_versions;
  v_replay_version public.source_versions;
  v_source_id uuid;
  v_version_id uuid;
  v_index_generation int;
begin
  -- #163 rule 2, first statement — before the session lookup that decides whose capture this is.
  perform public.set_tenant_scope(p_organisation_id);

  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null then
    raise exception 'no authenticated user' using errcode = '28000';
  end if;
  if v_organisation is null then
    raise exception 'tenant scope is required to register a source version' using errcode = '28000';
  end if;
  if not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if p_content_hash is null or p_content_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'content hash must be 64 lowercase hex characters' using errcode = '22023';
  end if;
  if p_media_type is null or p_media_type !~ '^[a-z0-9][a-z0-9.+-]{0,63}/[a-z0-9][a-z0-9.+-]{0,63}$' then
    raise exception 'media type must be a bare type/subtype token' using errcode = '22023';
  end if;

  -- `for update` is what makes a double-posted completion serialize behind the first one instead of
  -- racing two versions into the same dedup key.
  select * into v_session
    from public.knowledge_upload_sessions
   where id = p_upload_session_id
     and organisation_id = v_organisation
     and created_by = v_user
   for update;
  if not found then
    -- Same refusal for unknown, foreign-tenant and somebody-else's session: probing for a session
    -- id learns nothing (§4.2, #13(2)).
    raise exception 'upload session not found in this scope' using errcode = '42501';
  end if;

  -- A completed session replays: the caller gets the same ids and the same state, and nothing is
  -- written. `attempt` is not part of any key here, so a retry cannot mint a second version.
  --
  -- #96 clause 1: the replay is not a right of the person who captured. The version is looked up with
  -- the tenant in the predicate, and `source_is_readable` (scope + active membership + the
  -- collection's project audience) has to answer true before a single column goes on the result. When
  -- it does not, the refusal is the dedup branch's refusal — same message, same 42501 — so "already
  -- here and you may see it" and "not allowed here" are the same answer (#13(2)).
  if v_session.state = 'completed' then
    select * into v_replay_version
      from public.source_versions sv
     where sv.id = v_session.source_version_id
       and sv.organisation_id = v_organisation;
    if not found or not public.source_is_readable(v_replay_version.source_id) then
      raise exception 'not permitted to publish into this collection' using errcode = '42501';
    end if;
    o_source_id := v_replay_version.source_id;
    o_source_version_id := v_replay_version.id;
    o_state := v_replay_version.state;
    o_already_uploaded := true;
    return next;
    return;
  end if;
  if v_session.state <> 'awaiting_upload' then
    raise exception 'upload session is closed' using errcode = '42501';
  end if;
  if v_session.expires_at <= now() then
    raise exception 'upload session has expired' using errcode = '42501';
  end if;
  if p_size_bytes is null or p_size_bytes < 1 or p_size_bytes > v_session.max_size_bytes then
    raise exception 'measured size is outside the bound of this upload session' using errcode = '22023';
  end if;

  -- Publish permission is re-checked at completion: a role or project membership can have been
  -- removed since the session was issued, and a stale grant must not capture a source (§4.2).
  if not public.user_may_publish_into(v_session.collection_id) then
    raise exception 'not permitted to publish into this collection' using errcode = '42501';
  end if;

  -- #672: `for share` waits for a raise of this collection and then reads the class it committed.
  select * into v_collection
    from public.knowledge_collections
   where id = v_session.collection_id and organisation_id = v_organisation
   for share;
  if not found then
    raise exception 'collection not found in this organization' using errcode = '42501';
  end if;

  -- The stage row must name the tenant's pinned generation. Deriving it here is what keeps this
  -- packet out of the open pin decision (#6) and stops a job being written that no worker could run.
  select generation into v_index_generation
    from public.embedding_indexes
   where index_key = 'corpus' and status = 'active' and organisation_id = v_organisation;
  if v_index_generation is null then
    -- No write happens: the caller sees a refusal with a safe code and can retry after the pin.
    raise exception 'no active embedding index for this organization' using errcode = '55000';
  end if;

  -- Content dedup, scoped to the collection that holds it (#13(2), §6.2). The unique constraint
  -- below is the authority; this lookup only decides whether the hit may be *reported*.
  select * into v_existing_version
    from public.source_versions
   where collection_id = v_session.collection_id and content_hash = p_content_hash;
  if found then
    if not public.collection_is_readable(v_session.collection_id) then
      -- A copy this caller cannot read is refused exactly like any other violation: the response
      -- must not distinguish "already here" from "not allowed here".
      raise exception 'not permitted to publish into this collection' using errcode = '42501';
    end if;
    update public.knowledge_upload_sessions
       set state = 'completed', source_id = v_existing_version.source_id,
           source_version_id = v_existing_version.id
     where id = v_session.id and organisation_id = v_organisation;
    o_source_id := v_existing_version.source_id;
    o_source_version_id := v_existing_version.id;
    o_state := v_existing_version.state;
    o_already_uploaded := true;
    return next;
    return;
  end if;

  -- One source per accepted capture (kind is fixed by this RPC, not chosen by the caller), then the
  -- immutable version. Corrections are a new capture into the same collection, which the dedup key
  -- above resolves to the existing version; a *changed* document is a different source in M1, and
  -- the replacement flow is T-213's.
  insert into public.knowledge_sources (organisation_id, collection_id, kind, owner_user_id)
    values (v_organisation, v_session.collection_id, 'upload', v_user)
    returning id into v_source_id;

  insert into public.source_versions (
    organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
    content_hash, object_ref, state, parser_generation, payload
  ) values (
    v_organisation, v_source_id, v_session.collection_id, 1, v_user, v_collection.data_class,
    p_content_hash, v_session.object_ref, 'received', 'v1',
    jsonb_build_object(
      'upload_session_id', v_session.id,
      -- Capture metadata as data: the file name is the uploader's label, the media type is what the
      -- byte check detected. Neither is ever interpreted (AGENTS.md §4.8).
      'filename', v_session.filename,
      'media_type', p_media_type,
      'size_bytes', p_size_bytes
    )
  )
  -- A concurrent duplicate loses here (23505 on unique (collection_id, content_hash)); the
  -- exception block below turns that into the same answer the pre-check would have given, so the
  -- constraint, not the pre-check, is what guarantees one version per (collection, content).
  returning id into v_version_id;

  -- One stage row for the cloud extractor, idempotent on the stage key (§7.5). Outbox dispatch is
  -- at-least-once, so the enqueue has to tolerate a repeat delivery: `attempt` stays out of the key.
  insert into public.ingestion_jobs (
    organisation_id, source_version_id, stage, executor, status, data_class,
    parser_generation, index_generation
  ) values (
    v_organisation, v_version_id, 'extract', 'cloud_worker', 'queued', v_collection.data_class,
    'v1', v_index_generation
  )
  on conflict (organisation_id, source_version_id, stage, parser_generation, index_generation)
    do nothing;

  update public.knowledge_upload_sessions
     set state = 'completed', source_id = v_source_id, source_version_id = v_version_id
   where id = v_session.id and organisation_id = v_organisation;

  o_source_id := v_source_id;
  o_source_version_id := v_version_id;
  o_state := 'received';
  o_already_uploaded := false;
  return next;
exception
  when unique_violation then
    -- Lost a race on (collection_id, content_hash): report the winner if the caller can read that
    -- collection, and refuse with the generic permission code if not. Nothing is half-written: the
    -- failing statement rolled the whole capture back.
    select * into v_existing_version
      from public.source_versions
     where collection_id = v_session.collection_id and content_hash = p_content_hash;
    if not found or not public.collection_is_readable(v_session.collection_id) then
      raise exception 'not permitted to publish into this collection' using errcode = '42501';
    end if;
    update public.knowledge_upload_sessions
       set state = 'completed', source_id = v_existing_version.source_id,
           source_version_id = v_existing_version.id
     where id = v_session.id and organisation_id = v_organisation;
    o_source_id := v_existing_version.source_id;
    o_source_version_id := v_existing_version.id;
    o_state := v_existing_version.state;
    o_already_uploaded := true;
    return next;
end;
$$;

-- ---------------------------------------------------------------- 2. the form
create or replace function public.submit_form_v1(p_organisation_id uuid, p_submission_id uuid)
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

-- ---------------------------------------------------------------- 3. privileges (FAQ-0010), as before
revoke execute on function
  public.register_source_version_v1(uuid, uuid, text, bigint, text),
  public.submit_form_v1(uuid, uuid)
  from public, anon, authenticated;

grant execute on function
  public.register_source_version_v1(uuid, uuid, text, bigint, text),
  public.submit_form_v1(uuid, uuid)
  to authenticated;
