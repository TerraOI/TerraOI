-- T-112 with T-211 / #643 (owner decision, 2026-12-23) and #882: a document whose processing ended for good is
-- marked failed, and a dead copy no longer blocks a new upload of the same file.
--
-- Before this, a job that was cancelled or ran out of attempts left its document in `received`, so the upload
-- page kept saying "Processing". Uploading the file again completed onto that dead document, or onto a
-- revoked or rejected one, and nothing was added. Now:
--   1. fail_ended_versions is the one rule for "processing ended for good": the document has not reached
--      review, a job of it failed or was cancelled, and none is queued, leased or running. It is marked
--      `failed` with the reason `processing_failed`;
--   2. a trigger applies the rule whenever a job ends, whichever function ended it. Documents that are in this
--      position today are repaired once, and their number is printed;
--   3. one live copy per collection and content, instead of one copy. Dead is revoked, deleting, deleted,
--      failed or quarantined. register_source_version_v1 applies the rule, then looks for a live copy;
--   4. the uploader may delete the second object that a live duplicate leaves in Storage.
--
-- Locks: the trigger locks versions after their jobs, in id order. That is the order of the workers, a raise
-- and a revoke (#536, #688), and the order keeps two reclaims from waiting for each other. A revoke marks the
-- versions before it ends the jobs, so they stay `revoked`. Capture takes no job lock.
--
-- register_source_version_v1 is the body of 20261224150000 with only the changes marked #643. Its signature
-- and privileges do not change. pgTAP: 150_dead_copy_upload; two uploads at once: 141_same_file_race.

begin;

-- ---------------------------------------------------------------- 1. the rule
create function public.fail_ended_versions(p_version_ids uuid[]) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_failed integer;
begin
  perform 1
     from public.source_versions v
    where v.id = any (p_version_ids)
      and v.state in ('received', 'validating', 'extracting', 'indexing')
    order by v.id
      for no key update;

  -- A new statement, so it reads what was committed while the lock was awaited.
  update public.source_versions v
     set state = 'failed',
         failure_note = 'processing_failed',
         updated_at = now()
   where v.id = any (p_version_ids)
     and v.state in ('received', 'validating', 'extracting', 'indexing')
     and exists (select 1 from public.ingestion_jobs j
                  where j.source_version_id = v.id and j.organisation_id = v.organisation_id
                    and j.status in ('failed', 'cancelled'))
     and not exists (select 1 from public.ingestion_jobs j
                      where j.source_version_id = v.id and j.organisation_id = v.organisation_id
                        and j.status in ('queued', 'leased', 'running'));
  get diagnostics v_failed = row_count;
  return v_failed;
end;
$$;
comment on function public.fail_ended_versions(uuid[]) is
  '#643/#882: of these versions, mark those failed (processing_failed) that have not reached review, have a failed or cancelled job and have no open one. Internal: no role may call it.';
revoke all on function public.fail_ended_versions(uuid[]) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- 2. when a job ends
create function public.ingestion_jobs_fail_ended_versions() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from ended where status in ('failed', 'cancelled')) then
    perform public.fail_ended_versions(array(
      select source_version_id from ended where status in ('failed', 'cancelled')));
  end if;
  return null;
end;
$$;
revoke all on function public.ingestion_jobs_fail_ended_versions() from public, anon, authenticated, service_role;

create trigger ingestion_jobs_fail_ended_versions
  after update on public.ingestion_jobs
  referencing new table as ended
  for each statement execute function public.ingestion_jobs_fail_ended_versions();

do $do$
begin
  raise notice '#882: % document(s) whose processing had already ended are now marked failed',
    public.fail_ended_versions(array(select id from public.source_versions));
end;
$do$;

-- ---------------------------------------------------------------- 3. one live copy
alter table public.source_versions drop constraint source_versions_collection_id_content_hash_key;
create unique index source_versions_live_content on public.source_versions (collection_id, content_hash)
  where state not in ('revoked', 'deleting', 'deleted', 'failed', 'quarantined');
comment on index public.source_versions_live_content is
  'One live copy of a file per collection (§6.2, #13(2)). A dead copy does not block a new upload (#643).';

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

  -- #643: a copy whose processing ended for good is marked failed first, so it does not block this one.
  perform public.fail_ended_versions(array(
    select id from public.source_versions
     where collection_id = v_session.collection_id and content_hash = p_content_hash));

  -- Content dedup, scoped to the collection that holds it (#13(2), §6.2). The unique index
  -- source_versions_live_content is the authority; this lookup only decides whether the hit may be
  -- *reported*. #643: only a live copy is a hit.
  select * into v_existing_version
    from public.source_versions
   where collection_id = v_session.collection_id and content_hash = p_content_hash
     and state not in ('revoked', 'deleting', 'deleted', 'failed', 'quarantined');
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
  begin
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
    -- A concurrent duplicate loses here (23505 on source_versions_live_content); the handler
    -- below turns that into the same answer the pre-check would have given, so the index, not the
    -- pre-check, is what guarantees one live version per (collection, content).
    returning id into v_version_id;
  exception
    when unique_violation then
      -- Lost a race on (collection_id, content_hash): report the winner if the caller can read that
      -- collection, and refuse with the generic permission code if not. Only the two inserts are rolled
      -- back. The tenant scope and the locks were taken before this block, so they still hold (#940).
      select * into v_existing_version
        from public.source_versions
       where collection_id = v_session.collection_id and content_hash = p_content_hash
         and state not in ('revoked', 'deleting', 'deleted', 'failed', 'quarantined');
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
      return;
  end;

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
end;
$$;

-- ---------------------------------------------------------------- privileges (FAQ-0010), as before
revoke execute on function public.register_source_version_v1(uuid, uuid, text, bigint, text)
  from public, anon, authenticated;
grant execute on function public.register_source_version_v1(uuid, uuid, text, bigint, text)
  to authenticated;

-- ---------------------------------------------------------------- 4. the second object
-- The object of the caller's own completed upload, and only while no version names it.
create function public.user_may_delete_duplicate_object(p_object_name text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.knowledge_upload_sessions s
      join public.organisations o on o.id = s.organisation_id and o.status = 'active'
      join public.organisation_memberships m
        on m.organisation_id = s.organisation_id and m.user_id = auth.uid() and m.status = 'active'
     where s.object_ref = p_object_name
       and s.created_by = auth.uid()
       and s.state = 'completed'
       and not exists (select 1 from public.source_versions v where v.object_ref = p_object_name)
  );
$$;
comment on function public.user_may_delete_duplicate_object(text) is
  'Storage RLS predicate (#643): the object of the caller''s own completed upload, while no version names it. EXECUTE is granted to authenticated because RLS runs it as the querying role.';
revoke execute on function public.user_may_delete_duplicate_object(text) from public, anon, authenticated, service_role;
grant execute on function public.user_may_delete_duplicate_object(text) to authenticated;

create policy knowledge_objects_delete_duplicate on storage.objects
  for delete to authenticated
  using (bucket_id = 'knowledge' and public.user_may_delete_duplicate_object(name));
-- Postgres deletes only rows that the caller may also select, so a delete policy alone deletes nothing.
create policy knowledge_objects_select_duplicate on storage.objects
  for select to authenticated
  using (bucket_id = 'knowledge' and public.user_may_delete_duplicate_object(name));

commit;
