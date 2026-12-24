-- T-213 with T-211 / #536 (owner decision, 2026-12-23): raising a collection's class raises its open jobs too.
--
-- review_reclass_v1 raised versions, chunks and artifacts, but no jobs. An extract job that was open at that
-- moment then wrote its artifacts with the job's old class. The artifact guard refused them, the worker
-- cancelled the job, and `cancelled` is final, so the document was stuck. Now:
--   1. review_reclass_v1 raises queued, leased and running jobs. Leases stay valid and nothing is aborted;
--   2. complete_parse_job_v1 stores artifacts with the higher class of the job and its version;
--   3. dispatch_outbox_v1 gives the next job that higher class;
--   4. lease_parse_job_v1 returns it. This also covers jobs that an earlier raise left behind.
-- Each body is the latest one on main (20261126130000, 20261120212000, 20261126200000, 20261223120000) with
-- only the changes marked #536. Signatures and privileges do not change.
--
-- Lock order: the collection, then its open jobs in id order, then the versions, chunks and artifacts.
--   * The workers lock one job, then its version (write_chunks_v1), or its source and version
--     (publish_version_v1). None of them locks a collection. #688 gives revoke the same order: jobs, source,
--     versions.
--   * Capture locks its upload session, then the collection `for share`, and then only adds new rows
--     (20261224090000). A raise that holds the collection therefore sees every job that capture has added.
--   * Dispatch locks its outbox events, which nothing else locks, then the collection `for share`, and then
--     adds the job. Without the share lock, a raise would not see a job added at the old class.
--   * A lease call reclaims several expired jobs in one statement. It skips locked ones, so it never waits
--     for a raise while it holds jobs that the raise wants.
--   * Until #688 is built, revoke_source_v1 still locks the versions before the jobs. A revoke and a raise of
--     one collection at the same moment can end in a deadlock (40P01). Postgres then rolls one back whole.

begin;

-- ---------------------------------------------------------------- 1. the raise
create or replace function public.review_reclass_v1(
  p_organisation_id uuid,
  p_collection_id uuid,
  p_new_data_class text
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_collection public.knowledge_collections%rowtype;
  v_old text;
  v_versions int := 0;
  v_chunks int := 0;
  v_artifacts int := 0;
  v_embeddings int := 0;
  v_audit uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to reclass knowledge' using errcode = '42501';
  end if;
  if p_new_data_class is null or not public.data_class_is_valid(p_new_data_class) then
    raise exception 'new data class is invalid' using errcode = '22023';
  end if;
  -- #21 constraint 2: restricted is not ingestible in M1 — revoke instead.
  if p_new_data_class = 'restricted' or not public.data_class_is_ingestible_in_m1(p_new_data_class) then
    raise exception 'raising to restricted is refused in M1; revoke the sources instead'
      using errcode = '23514';
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = p_collection_id
     and organisation_id = v_organisation
   for update;
  if not found then
    raise exception 'no such collection' using errcode = 'P0002';
  end if;
  -- #267 B2 / FAQ-0015: the project-audience check applies on top of the permission for every
  -- caller, knowledge.admin included. A reviewer outside a project cannot reclass its collection.
  if not public.user_in_collection_audience(p_collection_id) then
    raise exception 'not permitted to reclass this collection' using errcode = '42501';
  end if;

  v_old := v_collection.data_class;
  if public.data_class_rank(p_new_data_class) < public.data_class_rank(v_old) then
    raise exception 'a collection data class may be raised but never lowered' using errcode = '23514';
  end if;
  if public.data_class_rank(p_new_data_class) = public.data_class_rank(v_old) then
    -- Idempotent no-op: return a fresh audit id is wrong; refuse with 22023 like duplicate review.
    raise exception 'collection already has this data class' using errcode = '22023';
  end if;
  -- #21 constraint 3: tenant-wide → client_confidential is refused (CHECK + immutable project_id).
  if p_new_data_class = 'client_confidential' and v_collection.project_id is null then
    raise exception 'tenant-wide collections cannot become client_confidential; create a project-scoped collection and re-capture'
      using errcode = '23514';
  end if;

  update public.knowledge_collections
     set data_class = p_new_data_class,
         review_independent = case
           when p_new_data_class = 'client_confidential' then true
           else review_independent
         end,
         updated_at = now()
   where id = p_collection_id
     and organisation_id = v_organisation;

  -- #536: the open jobs, before the versions, which is the workers' order. A finished job is left as it is.
  -- No job can be added meanwhile: capture and dispatch take this collection `for share` first.
  perform 1
     from public.ingestion_jobs j
    where j.organisation_id = v_organisation
      and j.status in ('queued', 'leased', 'running')
      and j.source_version_id in (select v.id from public.source_versions v
                                   where v.organisation_id = v_organisation
                                     and v.collection_id = p_collection_id)
    order by j.id
      for update;
  update public.ingestion_jobs j
     set data_class = p_new_data_class
   where j.organisation_id = v_organisation
     and j.status in ('queued', 'leased', 'running')
     and j.source_version_id in (select v.id from public.source_versions v
                                  where v.organisation_id = v_organisation
                                    and v.collection_id = p_collection_id)
     and public.data_class_rank(j.data_class) < public.data_class_rank(p_new_data_class);

  update public.source_versions v
     set data_class = p_new_data_class,
         updated_at = now()
   where v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and public.data_class_rank(v.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_versions = row_count;

  update public.knowledge_chunks c
     set data_class = p_new_data_class
    from public.source_versions v
   where c.source_version_id = v.id
     and c.organisation_id = v_organisation
     and v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and public.data_class_rank(c.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_chunks = row_count;

  update public.extraction_artifacts a
     set data_class = p_new_data_class
    from public.source_versions v
   where a.source_version_id = v.id
     and a.organisation_id = v_organisation
     and v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and public.data_class_rank(a.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_artifacts = row_count;

  -- #21 constraint 4 / E2: drop vectors whose index does not clear the new class.
  with doomed as (
    select e.id
      from public.chunk_embeddings e
      join public.knowledge_chunks c on c.id = e.chunk_id and c.organisation_id = e.organisation_id
      join public.source_versions v on v.id = c.source_version_id and v.organisation_id = c.organisation_id
      join public.embedding_indexes i on i.id = e.index_id and i.organisation_id = e.organisation_id
     where e.organisation_id = v_organisation
       and v.collection_id = p_collection_id
       and not (i.cleared_for @> array[p_new_data_class]::text[])
  )
  delete from public.chunk_embeddings e
   using doomed d
   where e.id = d.id;
  get diagnostics v_embeddings = row_count;

  insert into public.knowledge_reclass_audits (
    organisation_id, collection_id, reviewer_user_id,
    old_data_class, new_data_class,
    versions_raised, chunks_raised, artifacts_raised, embeddings_removed
  ) values (
    v_organisation, p_collection_id, v_user,
    v_old, p_new_data_class,
    v_versions, v_chunks, v_artifacts, v_embeddings
  )
  returning id into v_audit;

  return v_audit;
end;
$$;

comment on function public.review_reclass_v1(uuid, uuid, text) is
  'F13/#21: raise a collection data class and every descendant below it, open ingestion jobs included (#536), in one transaction; E2 drops uncleared vectors.';

-- ---------------------------------------------------------------- 2. the extract result
create or replace function job_api.complete_parse_job_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint,
  p_source_version_id uuid,
  p_stage text,
  p_index_generation integer,
  p_artifacts jsonb,
  p_notes jsonb,
  p_ocr_confidence numeric
) returns table (o_outcome text, o_artifact_count integer, o_event_id uuid)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_job public.ingestion_jobs;
  v_state text;
  v_version_class text;
  v_effective_class text;
  v_total_chars bigint;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  if p_artifacts is null or jsonb_typeof(p_artifacts) <> 'array'
     or p_notes is not null and jsonb_typeof(p_notes) <> 'array' then
    raise exception 'artifacts and notes must be JSON arrays' using errcode = '22023';
  end if;
  -- A bounded payload: 2 MB of extracted text is far past any real document this pipeline accepts
  -- (pdf-text-extract.ts caps text at 200 000 chars) and stops a caller turning one RPC into a
  -- memory problem. Per-row length is the table's own CHECK.
  select coalesce(sum(char_length(e ->> 'body_text')), 0) into v_total_chars
    from jsonb_array_elements(coalesce(p_artifacts, '[]'::jsonb)) e;
  if jsonb_array_length(p_artifacts) not between 1 and 2000 or v_total_chars > 2000000 then
    raise exception 'artifact set out of bounds (rows 1..2000, 2000000 characters)'
      using errcode = '22023';
  end if;
  if exists (
        select 1
          from jsonb_array_elements(p_artifacts) a
         where jsonb_typeof(a) <> 'object'
            or jsonb_typeof(a -> 'body_text') <> 'string'
            or char_length(a ->> 'body_text') not between 1 and 100000
            or jsonb_typeof(a -> 'artifact_index') <> 'number'
            or (a -> 'locator') is not null and jsonb_typeof(a -> 'locator') <> 'object'
            or (a -> 'locator' -> 'notes') is not null
            or (a -> 'confidence') is not null and jsonb_typeof(a -> 'confidence') <> 'number'
       ) then
    raise exception 'each artifact needs body_text (1..100000) and a numeric artifact_index'
      using errcode = '22023';
  end if;
  if exists (
        select 1
          from (select (a ->> 'artifact_index')::int as ix
                  from jsonb_array_elements(p_artifacts) a) s
         group by s.ix having count(*) > 1) then
    raise exception 'artifact_index values must be distinct within one completion'
      using errcode = '22023';
  end if;
  if p_ocr_confidence is not null and (p_ocr_confidence < 0 or p_ocr_confidence > 1) then
    raise exception 'ocr confidence must be between 0 and 1' using errcode = '22023';
  end if;

  -- Authoritative re-read under a row lock. Round-1 B1: the credential arm is *in* this select, so
  -- an unknown / foreign / revoked digest never reaches the lock, the re-check, or already_completed
  -- (#134; AGENTS §4.1; plan §20.4 item 8).
  select * into v_job from public.ingestion_jobs j
   where j.id = p_job_id
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = j.executor
                    and j.organisation_id = any (c.organisations))
     for update;
  if not found then
    -- Foreign == unknown == gone == wrong/revoked credential: one indistinguishable refusal.
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;
  -- Round-1 N1: `is distinct from` so a NULL version/stage/generation cannot skip the re-check.
  if v_job.source_version_id is distinct from p_source_version_id
     or v_job.stage is distinct from p_stage
     or v_job.index_generation is distinct from p_index_generation then
    -- A stale payload: the answer is a refusal, not a write into a generation that never ran.
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;
  select state, data_class into v_state, v_version_class
    from public.source_versions where id = v_job.source_version_id;
  if v_state is null or v_state in ('revoked', 'deleting', 'deleted') then
    -- Same filter as source_version_is_readable (knowledge_core.sql:471): a revoked source stops
    -- producing output the moment its state changes (F14). Round-1 B2 pins this in 045.
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;
  -- #536: the higher of the job's class and the version's, as in write_chunks_v1.
  v_effective_class := case
    when public.data_class_rank(v_version_class) >= public.data_class_rank(v_job.data_class)
      then v_version_class
    else v_job.data_class
  end;
  -- Round-1 N4: same generic message as every other 42501 arm (no clearance detail leak).
  if not job_api.executor_clears_class(v_job.executor, v_effective_class) then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  update public.ingestion_jobs j
     set status = 'succeeded',
         lease_token = null,
         lease_expires_at = null,
         completed_at = now(),
         last_error = null
   where j.id = p_job_id
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = j.executor
                    and j.organisation_id = any (c.organisations));

  if not found then
    -- Zero rows: either a superseded holder, or the same completion delivered twice. A duplicate
    -- delivery must be a no-op **after writing nothing**, which is what makes one artifact set and
    -- one outbox event under at-least-once dispatch (plan §7.5).
    if v_job.status = 'succeeded' then
      o_outcome := 'already_completed';
      o_artifact_count := (select count(*)::integer from public.extraction_artifacts
                            where job_id = p_job_id and organisation_id = v_job.organisation_id);
      o_event_id := null;
      return next;
      return;
    end if;
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  insert into public.extraction_artifacts (
    organisation_id, source_version_id, job_id, stage, parser_generation, index_generation,
    artifact_index, locator, body_text, confidence, notes, producer, data_class, fence
  )
  select v_job.organisation_id, v_job.source_version_id, p_job_id, v_job.stage,
         v_job.parser_generation, v_job.index_generation,
         (a ->> 'artifact_index')::int,
         coalesce(a -> 'locator', '{}'::jsonb),
         a ->> 'body_text',
         coalesce((a ->> 'confidence')::numeric, p_ocr_confidence),
         coalesce(a -> 'notes', p_notes, '[]'::jsonb),
         -- #135: the producer is the credential''s executor, not a value the caller sends.
         v_job.executor,
         -- §6.2, #536: derived content takes the higher class of its job and its version. A caller
         -- cannot lower or raise it here.
         v_effective_class,
         p_fence
    from jsonb_array_elements(p_artifacts) a;

  get diagnostics o_artifact_count = row_count;

  -- One outbox row for the completed stage, in the transaction that changed the aggregate
  -- (knowledge_core.sql:424-425). Shapes pinned by :409-411.
  insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id, payload)
       values (
         v_job.organisation_id,
         'knowledge.ingestion_job.extract_succeeded',
         'ingestion_job',
         p_job_id,
         jsonb_build_object(
           'job_id', p_job_id,
           'source_version_id', v_job.source_version_id,
           'artifacts', o_artifact_count,
           'executor', v_job.executor
         )
       )
    returning id into o_event_id;

  o_outcome := 'completed';
  return next;
end;
$fn$;

-- ---------------------------------------------------------------- 3. the next stage
create or replace function job_api.dispatch_outbox_v1(
  p_token_hash text,
  p_limit integer default 32
) returns table (
  o_processed integer,
  o_enqueued integer,
  o_skipped integer
)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_orgs uuid[];
  v_event public.outbox_events;
  v_job public.ingestion_jobs;
  v_version_state text;
  v_class text;
  v_next_stage text;
  v_inserted integer;
  v_processed integer := 0;
  v_enqueued integer := 0;
  v_skipped integer := 0;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  if p_limit is null or p_limit not between 1 and 100 then
    raise exception 'dispatch limit must be between 1 and 100' using errcode = '22023';
  end if;

  select c.organisations into v_orgs
    from job_api.worker_credentials c
   where c.token_hash = p_token_hash
     and c.revoked_at is null
     and c.executor = 'cloud_worker';

  if v_orgs is null then
    raise exception 'worker not permitted to dispatch' using errcode = '42501';
  end if;

  for v_event in
    select e.*
      from public.outbox_events e
     where e.processed_at is null
       and e.event_type in (
         'knowledge.ingestion_job.extract_succeeded',
         'knowledge.ingestion_job.index_succeeded'
       )
       and e.organisation_id = any (v_orgs)
     order by e.created_at
     limit p_limit
     for update of e skip locked
  loop
    v_processed := v_processed + 1;
    v_inserted := 0;
    v_next_stage := case v_event.event_type
      when 'knowledge.ingestion_job.extract_succeeded' then 'index'
      when 'knowledge.ingestion_job.index_succeeded' then 'publish'
      else null
    end;

    if v_next_stage is null then
      v_skipped := v_skipped + 1;
    else
      select j.* into v_job
        from public.ingestion_jobs j
       where j.id = v_event.aggregate_id
         and j.organisation_id = v_event.organisation_id
         and j.stage = case v_next_stage
           when 'index' then 'extract'
           when 'publish' then 'index'
           else null
         end
         and j.status = 'succeeded';

      if not found then
        v_skipped := v_skipped + 1;
      else
        -- #536: wait for a raise of this collection, or make it wait for the job added below. The version
        -- is read in the next statement, so its class is the one that raise committed.
        perform 1
           from public.knowledge_collections c
          where c.organisation_id = v_job.organisation_id
            and c.id = (select v.collection_id from public.source_versions v
                         where v.id = v_job.source_version_id
                           and v.organisation_id = v_job.organisation_id)
            for share;

        select v.state,
               case when public.data_class_rank(v.data_class) >= public.data_class_rank(v_job.data_class)
                    then v.data_class else v_job.data_class end
          into v_version_state, v_class
          from public.source_versions v
         where v.id = v_job.source_version_id
           and v.organisation_id = v_job.organisation_id;

        if v_version_state is null
           or v_version_state in ('revoked', 'deleting', 'deleted')
           or not public.data_class_is_ingestible_in_m1(v_class) then
          v_skipped := v_skipped + 1;
        else
          -- Stage key absorbs a duplicate delivery; attempt stays outside the key (#16 N3, #99).
          insert into public.ingestion_jobs (
            organisation_id, source_version_id, stage, executor, status, data_class,
            parser_generation, index_generation
          ) values (
            v_job.organisation_id, v_job.source_version_id, v_next_stage, 'cloud_worker', 'queued',
            v_class, v_job.parser_generation, v_job.index_generation
          )
          on conflict (organisation_id, source_version_id, stage, parser_generation, index_generation)
            do nothing;

          get diagnostics v_inserted = row_count;
          if v_inserted > 0 then
            v_enqueued := v_enqueued + 1;
          else
            v_skipped := v_skipped + 1;
          end if;
        end if;
      end if;
    end if;

    update public.outbox_events
       set processed_at = now()
     where id = v_event.id
       and organisation_id = v_event.organisation_id
       and processed_at is null;
  end loop;

  o_processed := v_processed;
  o_enqueued := v_enqueued;
  o_skipped := v_skipped;
  return next;
end;
$fn$;

-- ---------------------------------------------------------------- 4. the lease
create or replace function job_api.lease_parse_job_v1(
  p_token_hash text,
  p_stage text,
  p_lease_seconds integer
) returns table (
  o_found boolean, o_job_id uuid, o_organisation_id uuid, o_source_version_id uuid,
  o_stage text, o_executor text, o_parser_generation text, o_index_generation integer,
  o_data_class text, o_lease_token text, o_fence bigint, o_attempt integer
)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_job public.ingestion_jobs;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  -- Extract stays open for both executors; index and publish are cloud_worker only
  -- (ingestion_jobs CHECK already pins local_box to extract).
  if p_stage is null or p_stage not in ('extract', 'index', 'publish') then
    raise exception 'this job API leases extract, index, and publish only'
      using errcode = '22023';
  end if;
  if p_lease_seconds is null or p_lease_seconds not between 60 and job_api.max_lease_seconds() then
    raise exception 'lease seconds must be between 60 and %', job_api.max_lease_seconds()
      using errcode = '22023';
  end if;

  -- Reclaim first (#99), scoped to the stage being leased. #536: `skip locked`, because this holds several
  -- jobs at once, as a raise does, and the two could wait for each other. The next call takes a skipped job.
  update public.ingestion_jobs j
     set status = case when j.attempt > job_api.max_attempts() then 'failed' else 'queued' end,
         lease_token = null,
         lease_expires_at = null,
         lease_fence = j.lease_fence + 1,
         last_error = case when j.attempt > job_api.max_attempts()
                           then 'retries_exhausted' else j.last_error end
   where j.id in (
     select e.id from public.ingestion_jobs e
      where e.stage = p_stage
        and e.status in ('leased', 'running')
        and e.lease_expires_at is not null
        and e.lease_expires_at <= now()
        and exists (select 1 from job_api.worker_credentials c
                     where c.token_hash = p_token_hash and c.revoked_at is null
                       and c.executor = e.executor
                       and e.organisation_id = any (c.organisations))
        for update skip locked);

  select * into v_job from public.ingestion_jobs j
   where j.stage = p_stage
     and j.status in ('queued', 'leased', 'running')
     and (j.lease_token is null or j.lease_expires_at <= now())
     and j.attempt <= job_api.max_attempts()
     and (p_stage = 'extract' or j.executor = 'cloud_worker')
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = j.executor
                    and j.organisation_id = any (c.organisations))
   order by coalesce(j.lease_expires_at, j.created_at), j.id
   limit 1
   for update skip locked;

  if not found then
    o_found := false;
    return next;
    return;
  end if;

  update public.ingestion_jobs
     set status = 'leased',
         lease_token = encode(extensions.gen_random_bytes(24), 'base64'),
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         lease_fence = lease_fence + 1,
         attempt = attempt + 1
   where id = v_job.id
   returning lease_token, lease_fence, attempt into o_lease_token, o_fence, o_attempt;

  o_found := true;
  o_job_id := v_job.id;
  o_organisation_id := v_job.organisation_id;
  o_source_version_id := v_job.source_version_id;
  o_stage := v_job.stage;
  o_executor := v_job.executor;
  o_parser_generation := v_job.parser_generation;
  o_index_generation := v_job.index_generation;
  -- #536: the higher of the job's class and the version's.
  select case when public.data_class_rank(v.data_class) >= public.data_class_rank(v_job.data_class)
              then v.data_class else v_job.data_class end
    into o_data_class
    from public.source_versions v
   where v.id = v_job.source_version_id and v.organisation_id = v_job.organisation_id;
  return next;
end;
$fn$;

-- ---------------------------------------------------------------- 5. privileges (FAQ-0010), as before
revoke all on function public.review_reclass_v1(uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.review_reclass_v1(uuid, uuid, text) to authenticated;

revoke all on function
  job_api.complete_parse_job_v1(text, uuid, text, bigint, uuid, text, integer, jsonb, jsonb, numeric),
  job_api.dispatch_outbox_v1(text, integer),
  job_api.lease_parse_job_v1(text, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function
  job_api.complete_parse_job_v1(text, uuid, text, bigint, uuid, text, integer, jsonb, jsonb, numeric),
  job_api.dispatch_outbox_v1(text, integer),
  job_api.lease_parse_job_v1(text, text, integer)
  to toi_job_api;

commit;
