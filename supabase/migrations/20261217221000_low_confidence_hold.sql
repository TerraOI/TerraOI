-- T-213: a version with a low-OCR-confidence artifact never auto-publishes (#445 ruling 2(b), FAQ-0029,
-- plan §17 "low-confidence publication tests"). It waits for a human reviewer whatever the collection's
-- `auto_publish` says.
--
-- How the flag is stored: the box extractor (localbox/box-extractor.ts) adds the string
-- `ocr_low_confidence` to the notes of each artifact its engine scores below 0.6, and
-- `job_api.complete_parse_job_v1` stores that array unchanged in `extraction_artifacts.notes`.
--
-- Which artifacts count: every artifact of the version, as the ruling says ("any"), with no filter on
-- generation, producer or stage.
--   * Retarget: it moves the same job row to the box before any artifact exists, so a retargeted scan
--     has one artifact set.
--   * Re-extraction: a new parser or index generation adds a second set beside the first, and the
--     version's `knowledge_chunks` carry no generation. Publishing exposes every chunk of the version,
--     so a flagged older set still holds it.
--
-- Both publish functions are replaced from their newest definitions with that one condition added to the
-- auto-publish arm. An approve decision still publishes on either path:
--   1. job_api.publish_version_v1 (worker), from 20261126200000_publish_stage_lease.sql;
--   2. public.publish_knowledge_version_v1 (employee), from 20261124130000_review_publish.sql.
-- Signatures and privileges do not change; the revokes and grants are restated (FAQ-0010).

begin;

-- ── 1. the worker path ─────────────────────────────────────────────────────────────────────────
create or replace function job_api.publish_version_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint,
  p_source_version_id uuid,
  p_index_generation integer
) returns table (
  o_outcome text,
  o_source_id uuid,
  o_source_version_id uuid,
  o_previous_version_id uuid,
  o_published_at timestamptz,
  o_event_id uuid
)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_job public.ingestion_jobs;
  v_version public.source_versions;
  v_source public.knowledge_sources;
  v_collection public.knowledge_collections;
  v_allowed boolean;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;

  -- Same tenant/executor/credential compare as the body, so a refusal here leaks nothing new.
  select * into v_job
    from public.ingestion_jobs j
   where j.id = p_job_id
     and exists (
       select 1
         from job_api.worker_credentials c
        where c.token_hash = p_token_hash
          and c.revoked_at is null
          and c.executor = j.executor
          and j.organisation_id = any (c.organisations)
     )
     for update;
  if not found
     or v_job.stage is distinct from 'publish'
     or v_job.source_version_id is distinct from p_source_version_id
     or v_job.index_generation is distinct from p_index_generation then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  select * into v_version from public.source_versions
   where id = v_job.source_version_id and organisation_id = v_job.organisation_id;
  select * into v_source from public.knowledge_sources
   where id = v_version.source_id and organisation_id = v_job.organisation_id;
  select * into v_collection from public.knowledge_collections
   where id = v_version.collection_id and organisation_id = v_job.organisation_id;
  if v_version.id is null or v_source.id is null or v_collection.id is null then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  v_allowed :=
    v_version.state = 'published'
    or exists (
      select 1 from public.knowledge_review_decisions d
       where d.organisation_id = v_job.organisation_id
         and d.source_version_id = v_version.id
         and d.decision = 'approve'
    )
    or (v_collection.auto_publish and v_source.kind = 'note' and v_version.data_class in ('public', 'internal')
      and not exists (
        select 1 from public.extraction_artifacts a
         where a.organisation_id = v_job.organisation_id
           and a.source_version_id = v_version.id
           and a.notes @> '["ocr_low_confidence"]'::jsonb
      ));

  if v_allowed then
    return query
      select * from job_api.publish_version_core_v1(
        p_token_hash, p_job_id, p_lease_token, p_fence, p_source_version_id, p_index_generation);
    return;
  end if;

  -- Not allowed to publish yet: the version must still pass every gate the body would apply before
  -- it is parked — live source, a parkable state, executor clearance, complete indexing — so review
  -- can never become a way around them.
  if v_source.lifecycle_state <> 'active'
     or v_version.state not in ('indexing', 'awaiting_review')
     or not job_api.executor_clears_class(
          v_job.executor,
          case when public.data_class_rank(v_version.data_class) >= public.data_class_rank(v_job.data_class)
               then v_version.data_class else v_job.data_class end) then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;
  if not job_api.publish_version_complete(v_job) then
    raise exception 'source version % is not completely indexed for generation %; refusing to park it for review',
      v_job.source_version_id, v_job.index_generation using errcode = '55000';
  end if;

  update public.ingestion_jobs j
     set status = 'succeeded',
         lease_token = null,
         lease_expires_at = null,
         completed_at = now(),
         last_error = null
   where j.id = p_job_id
     and j.stage = 'publish'
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and exists (
       select 1
         from job_api.worker_credentials c
        where c.token_hash = p_token_hash
          and c.revoked_at is null
          and c.executor = j.executor
          and j.organisation_id = any (c.organisations)
     );
  if not found then
    -- A replay of the same finished stage key answers the same way; anything else is refused.
    if not (v_job.status = 'succeeded' and v_job.lease_fence = p_fence and v_version.state = 'awaiting_review') then
      raise exception 'job not available to this worker' using errcode = '42501';
    end if;
  end if;

  update public.source_versions
     set state = 'awaiting_review',
         updated_at = now()
   where id = v_version.id
     and organisation_id = v_job.organisation_id
     and state = 'indexing';

  o_outcome := 'awaiting_review';
  o_source_id := v_source.id;
  o_source_version_id := v_version.id;
  o_previous_version_id := v_source.current_version_id;
  o_published_at := null;
  o_event_id := null;
  return next;
end;
$fn$;

revoke all on function job_api.publish_version_v1(text, uuid, text, bigint, uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function job_api.publish_version_v1(text, uuid, text, bigint, uuid, integer)
  to toi_job_api;
comment on function job_api.publish_version_v1(text, uuid, text, bigint, uuid, integer) is
  'Worker publish (T-113) behind the T-213 rule: approved, auto-publishable note without an ocr_low_confidence artifact (#445), or already published → publish; otherwise complete the job and park the version in awaiting_review (outcome awaiting_review).';

-- ── 2. the employee path ───────────────────────────────────────────────────────────────────────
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

  return p_source_version_id;
end;
$$;

revoke all on function public.publish_knowledge_version_v1(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.publish_knowledge_version_v1(uuid, uuid) to authenticated;
comment on function public.publish_knowledge_version_v1(uuid, uuid) is
  'F13: atomically publish an awaiting_review version (approved, or an auto_publish note without an ocr_low_confidence artifact, #445) and supersede the prior published pointer.';

commit;
