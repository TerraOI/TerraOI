-- T-213 (#631, owner decision 2026-12-23): a reviewer cannot put an older version back, and a reviewer's
-- publish is recorded.
--
-- The worker path (job_api.publish_version_core_v1) already refuses a version that is not newer than the
-- current one, and writes knowledge.source_version.published. The reviewer path did neither: with version 2
-- current, publishing version 1 made the older text current. Now:
--   1. publish_knowledge_version_v1 refuses such a version, under the source lock it already takes;
--   2. review_decision_v1 refuses to approve one, so that the reviewer can still reject it;
--   3. both refusals are 22023 with DETAIL `newer_version`. The older version keeps its state: members may
--      read superseded text (#601), and this text was never approved;
--   4. a reviewer publish writes the event in the same transaction. Publishing the current version again
--      still changes nothing, and writes none.
-- A version approved before the newer one was published, or at the same moment, stays approved, and its
-- publish is refused.
--
-- The bodies are the ones of 20261124130000 (decision) and 20261217221000 (publish) with only the parts
-- marked #631 and the event added. Signatures and privileges do not change.
-- No lock is added.

begin;

create or replace function public.review_decision_v1(
  p_organisation_id uuid,
  p_source_version_id uuid,
  p_decision text,
  p_reason text default null
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_version public.source_versions%rowtype;
  v_collection public.knowledge_collections%rowtype;
  v_existing uuid;
  v_existing_decision text;
  v_id uuid;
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
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;

  select * into v_version
    from public.source_versions
   where id = p_source_version_id
     and organisation_id = v_organisation;
  if not found then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;
  if v_version.state <> 'awaiting_review' then
    raise exception 'version is not awaiting review' using errcode = '22023';
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = v_version.collection_id
     and organisation_id = v_organisation;
  if not found
     or not public.collection_is_readable(v_collection.id)
     or not public.user_in_collection_audience(v_collection.id) then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;

  if v_collection.review_independent and v_version.uploaded_by = v_user then
    raise exception 'uploader cannot review their own version' using errcode = '42501';
  end if;

  select id, decision into v_existing, v_existing_decision
    from public.knowledge_review_decisions
   where organisation_id = v_organisation
     and source_version_id = p_source_version_id;
  if v_existing is not null then
    if v_existing_decision <> p_decision then
      -- #267 N2: a different second decision must not read as success.
      raise exception 'version already decided as %', v_existing_decision using errcode = '22023';
    end if;
    return v_existing; -- the same decision again is a no-op
  end if;

  if p_decision = 'approve' then
    -- #631: publish checks this again under its lock.
    if exists (
      select 1
        from public.knowledge_sources s
        join public.source_versions cur
          on cur.id = s.current_version_id and cur.organisation_id = s.organisation_id
       where s.id = v_version.source_id
         and s.organisation_id = v_organisation
         and cur.version_number >= v_version.version_number
    ) then
      raise exception 'a newer version is already published' using errcode = '22023', detail = 'newer_version';
    end if;
  end if;

  insert into public.knowledge_review_decisions (
    organisation_id, source_version_id, decision, reviewer_user_id, reason
  ) values (
    v_organisation, p_source_version_id, p_decision, v_user, nullif(btrim(coalesce(p_reason, '')), '')
  ) returning id into v_id;

  if p_decision = 'reject' then
    update public.source_versions
       set state = 'failed',
           failure_note = coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'rejected_in_review'),
           updated_at = now()
     where id = p_source_version_id
       and organisation_id = v_organisation
       and state = 'awaiting_review';
  end if;

  return v_id;
end;
$$;

create or replace function public.publish_knowledge_version_v1(
  p_organisation_id uuid,
  p_source_version_id uuid
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_version public.source_versions%rowtype;
  v_collection public.knowledge_collections%rowtype;
  v_source public.knowledge_sources%rowtype;
  v_approved boolean;
  v_chunk_count int;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to publish knowledge' using errcode = '42501';
  end if;

  -- #267 B5: take the source row first, FOR UPDATE, so two publishes of versions of one source
  -- (this RPC, or this RPC racing the worker switch in chunk_publish, which locks the same row)
  -- serialize. The version is read after the lock so its state is the committed one.
  select s.* into v_source
    from public.knowledge_sources s
    join public.source_versions v
      on v.source_id = s.id and v.organisation_id = s.organisation_id
   where v.id = p_source_version_id
     and s.organisation_id = v_organisation
     for update of s;
  if not found or v_source.lifecycle_state <> 'active' then
    raise exception 'not permitted to publish knowledge' using errcode = '42501';
  end if;

  select * into v_version
    from public.source_versions
   where id = p_source_version_id
     and organisation_id = v_organisation;
  if not found then
    raise exception 'not permitted to publish knowledge' using errcode = '42501';
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = v_version.collection_id
     and organisation_id = v_organisation;
  if not found or not public.user_in_collection_audience(v_collection.id) then
    raise exception 'not permitted to publish knowledge' using errcode = '42501';
  end if;

  if v_version.state = 'published' then
    return v_version.id; -- idempotent
  end if;
  if v_version.state <> 'awaiting_review' then
    raise exception 'version is not publishable' using errcode = '22023';
  end if;
  -- #631: the worker path's rule. The source row is locked, so the current version cannot move.
  if exists (
    select 1
      from public.source_versions cur
     where cur.id = v_source.current_version_id
       and cur.organisation_id = v_organisation
       and cur.version_number >= v_version.version_number
  ) then
    raise exception 'a newer version is already published' using errcode = '22023', detail = 'newer_version';
  end if;

  select exists (
    select 1 from public.knowledge_review_decisions d
     where d.organisation_id = v_organisation
       and d.source_version_id = p_source_version_id
       and d.decision = 'approve'
  ) into v_approved;

  if not v_approved then
    if not (
      v_collection.auto_publish
      and v_source.kind = 'note'
      and v_version.data_class in ('public', 'internal')
      and not exists (
        select 1 from public.extraction_artifacts a
         where a.organisation_id = v_organisation
           and a.source_version_id = p_source_version_id
           and a.notes @> '["ocr_low_confidence"]'::jsonb
      )
    ) then
      raise exception 'version requires an approve decision before publish' using errcode = '22023';
    end if;
  end if;

  select count(*)::int into v_chunk_count
    from public.knowledge_chunks c
   where c.source_version_id = p_source_version_id
     and c.organisation_id = v_organisation;
  if v_chunk_count < 1 then
    raise exception 'version embedding is incomplete' using errcode = '22023';
  end if;

  -- Supersede any prior published version of this source.
  update public.source_versions
     set state = 'superseded',
         updated_at = now()
   where organisation_id = v_organisation
     and source_id = v_version.source_id
     and state = 'published'
     and id <> p_source_version_id;

  update public.source_versions
     set state = 'published',
         published_at = coalesce(published_at, now()),
         updated_at = now()
   where id = p_source_version_id
     and organisation_id = v_organisation;

  update public.knowledge_sources
     set current_version_id = p_source_version_id,
         updated_at = now()
   where id = v_version.source_id
     and organisation_id = v_organisation;

  insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id, payload)
  values (
    v_organisation, 'knowledge.source_version.published', 'source_version', p_source_version_id,
    jsonb_build_object(
      'source_id', v_source.id,
      'source_version_id', p_source_version_id,
      'previous_version_id', v_source.current_version_id,
      'policy', 'reviewer_publish'
    )
  );

  return p_source_version_id;
end;
$$;

comment on function public.review_decision_v1(uuid, uuid, text, text) is
  'F13 review: approve or reject an awaiting_review version. Independent collections refuse the uploader (#8). A version that is not newer than the current one can only be rejected (#631).';
comment on function public.publish_knowledge_version_v1(uuid, uuid) is
  'F13: atomically publish an awaiting_review version (approved, or an auto_publish note without an ocr_low_confidence artifact, #445), supersede the prior published pointer and write knowledge.source_version.published. Refuses a version that is not newer than the current one (#631).';

commit;
