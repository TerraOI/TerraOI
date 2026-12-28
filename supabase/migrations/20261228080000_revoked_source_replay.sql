-- T-113 / #1072: a worker gets nothing of a revoked source, also not of a version that was replaced earlier.
--
-- revoke_source_v1 marks the source and its versions revoked, but a version that was already replaced stays
-- `superseded`. The functions below looked only at the version's state. So a job of such a version that is opened
-- again after the revoke, by a restore or a manual requeue, still got the file or the text, could store its
-- extraction, and an old event could queue the next job. No reader could reach the result.
--
-- Now they also require the source to be active, as write_chunks_v1 and the publish path already do. A replaced
-- version of an active source is handled as before.
--
-- The bodies are those of 20261120212000 (object_ref_for_lease_v1), 20261225125500 (object_ref_for_lease_v2),
-- 20261224120000 (complete_parse_job_v1) and 20261225160000 (the artifacts and the dispatcher) with the changes
-- marked #1072. Signatures, search_path and privileges do not change. pgTAP: 205_revoked_source_replay.

begin;

-- ---------------------------------------------------------------- 1. the file of a leased job
create or replace function job_api.object_ref_for_lease_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint
) returns table (o_found boolean, o_object_ref text, o_data_class text, o_executor text)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;

  -- The key is read from the version row the lease points at, so it cannot be asked for by name and
  -- cannot be steered by request input. `limit 1` is redundant against the composite FK but keeps the
  -- plan cheap and the row count obvious to a reviewer.
  select v.object_ref, j.data_class, j.executor
    into o_object_ref, o_data_class, o_executor
    from public.ingestion_jobs j
    join public.source_versions v
      on v.id = j.source_version_id and v.organisation_id = j.organisation_id
    join public.knowledge_sources s
      on s.id = v.source_id and s.organisation_id = v.organisation_id
   where j.id = p_job_id
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and v.state not in ('revoked', 'deleting', 'deleted')
     and s.lifecycle_state = 'active'  -- #1072
     and job_api.executor_clears_class(j.executor, j.data_class)
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = j.executor
                    and j.organisation_id = any (c.organisations))
   limit 1;

  if not found then
    -- No existence signal, the same discipline as lease_parse_job_v1: another tenant's job id, an
    -- expired lease, a stale fence and a revoked credential all answer "no row".
    o_found := false;
    o_object_ref := null;
    o_data_class := null;
    o_executor := null;
  else
    o_found := true;
  end if;
  return next;
end;
$fn$;

create or replace function job_api.object_ref_for_lease_v2(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint
) returns table (o_found boolean, o_object_ref text, o_content_hash text, o_data_class text, o_executor text)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;

  select v.object_ref, v.content_hash, j.data_class, j.executor
    into o_object_ref, o_content_hash, o_data_class, o_executor
    from public.ingestion_jobs j
    join public.source_versions v
      on v.id = j.source_version_id and v.organisation_id = j.organisation_id
    join public.knowledge_sources s
      on s.id = v.source_id and s.organisation_id = v.organisation_id
   where j.id = p_job_id
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and v.state not in ('revoked', 'deleting', 'deleted')
     and s.lifecycle_state = 'active'  -- #1072
     and job_api.executor_clears_class(j.executor, j.data_class)
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = j.executor
                    and j.organisation_id = any (c.organisations));

  -- One answer for every refusal: which arm failed is not the caller's to know.
  o_found := found;
  return next;
end;
$fn$;

-- ---------------------------------------------------------------- 2. a finished extraction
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
  -- #1072: no row, and so a refusal, when the source is not active.
  select v.state, v.data_class into v_state, v_version_class
    from public.source_versions v
    join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id
   where v.id = v_job.source_version_id
     and s.lifecycle_state = 'active';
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

-- ---------------------------------------------------------------- 3. the text to index
create or replace function job_api.artifacts_for_lease_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint
) returns table (
  o_found boolean,
  o_artifact_index integer,
  o_body_text text,
  o_locator jsonb
)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_job public.ingestion_jobs;
  v_version public.source_versions;
  v_effective_class text;
  v_has_row boolean := false;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;

  select * into v_job
    from public.ingestion_jobs j
   where j.id = p_job_id
     and j.stage = 'index'
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and j.executor = 'cloud_worker'
     and exists (
       select 1
         from job_api.worker_credentials c
        where c.token_hash = p_token_hash
          and c.revoked_at is null
          and c.executor = j.executor
          and j.organisation_id = any (c.organisations)
     );

  if not found then
    o_found := false;
    return next;
    return;
  end if;

  select * into v_version
    from public.source_versions v
   where v.id = v_job.source_version_id
     and v.organisation_id = v_job.organisation_id
     -- #1072: a version replaced before the revoke keeps the state superseded.
     and exists (select 1 from public.knowledge_sources s
                  where s.id = v.source_id
                    and s.organisation_id = v.organisation_id
                    and s.lifecycle_state = 'active');
  if not found or v_version.state in ('revoked', 'deleting', 'deleted', 'quarantined') then
    o_found := false;
    return next;
    return;
  end if;

  v_effective_class := case
    when public.data_class_rank(v_version.data_class) >= public.data_class_rank(v_job.data_class)
      then v_version.data_class
    else v_job.data_class
  end;
  if not job_api.executor_clears_class(v_job.executor, v_effective_class) then
    o_found := false;
    return next;
    return;
  end if;

  for o_artifact_index, o_body_text, o_locator in
    select a.artifact_index, a.body_text, a.locator
      from public.extraction_artifacts a
     where a.organisation_id = v_job.organisation_id
       and a.source_version_id = v_job.source_version_id
       and a.stage = 'extract'
       and a.parser_generation = v_job.parser_generation
       and a.index_generation = v_job.index_generation
     order by a.artifact_index
  loop
    v_has_row := true;
    o_found := true;
    return next;
  end loop;

  -- #535: a form has no file to extract. Its text was written on the version at capture (#51), and is read
  -- as one artifact. A version with artifacts of another generation is not such a version.
  if not v_has_row
     and v_version.body_text is not null
     and not exists (select 1 from public.extraction_artifacts a
                      where a.organisation_id = v_job.organisation_id
                        and a.source_version_id = v_job.source_version_id) then
    v_has_row := true;
    o_found := true;
    o_artifact_index := 0;
    o_body_text := v_version.body_text;
    o_locator := '{}'::jsonb;
    return next;
  end if;

  if not v_has_row then
    -- Live lease, no extract artifacts yet (or wrong generation): closed no-row, same as refuse.
    o_found := false;
    return next;
  end if;
end;
$fn$;

-- ---------------------------------------------------------------- 4. the dispatcher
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
  v_event record;
  v_version_id uuid;
  v_parser_generation text;
  v_index_generation integer;
  v_job_class text;
  v_version_state text;
  v_class text;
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

  -- #535: an upload's extract job was queued with its version, so its capture event asks for nothing. Closed
  -- apart from the loop, a backlog of them does not take the place of events that wait for a job.
  with uploads as (
    select e.id
      from public.outbox_events e
      join public.source_versions v on v.id = e.aggregate_id and v.organisation_id = e.organisation_id
      join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id
     where e.processed_at is null
       and e.event_type = 'knowledge.source_version.received'
       and s.kind = 'upload'
       and e.organisation_id = any (v_orgs)
     order by e.created_at
     limit p_limit
     for update of e skip locked
  )
  update public.outbox_events o
     set processed_at = now()
    from uploads u
   where o.id = u.id;

  for v_event in
    select e.id, e.organisation_id, e.aggregate_id, d.finished_stage, d.next_stage, f.corpus_generation
      from public.outbox_events e
      join job_api.dispatched_events d on d.event_type = e.event_type
      -- #535: a row for a captured version of the listed kind, once its organisation has an active corpus index.
      left join lateral (
        select i.generation as corpus_generation
          from public.source_versions v
          join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id
          join public.embedding_indexes i on i.organisation_id = v.organisation_id
         where v.id = e.aggregate_id
           and v.organisation_id = e.organisation_id
           and s.kind = d.source_kind
           and i.index_key = 'corpus'
           and i.status = 'active'
      ) f on true
     where e.processed_at is null
       and e.organisation_id = any (v_orgs)
       -- Events that have to wait are not selected, so however many there are, they use up none of the limit.
       and (d.source_kind is null or f.corpus_generation is not null)
     order by e.created_at
     limit p_limit
     for update of e skip locked
  loop
    v_processed := v_processed + 1;
    v_inserted := 0;

    if v_event.finished_stage is null then
      -- One index job per captured version. The stage key alone would allow a second one, when the event is
      -- delivered again after the active generation has changed.
      select v.id, v.parser_generation, v_event.corpus_generation, v.data_class
        into v_version_id, v_parser_generation, v_index_generation, v_job_class
        from public.source_versions v
       where v.id = v_event.aggregate_id
         and v.organisation_id = v_event.organisation_id
         and v.body_text is not null
         and not exists (select 1 from public.ingestion_jobs j
                          where j.organisation_id = v.organisation_id
                            and j.source_version_id = v.id
                            and j.stage = v_event.next_stage);
    else
      select j.source_version_id, j.parser_generation, j.index_generation, j.data_class
        into v_version_id, v_parser_generation, v_index_generation, v_job_class
        from public.ingestion_jobs j
       where j.id = v_event.aggregate_id
         and j.organisation_id = v_event.organisation_id
         and j.stage = v_event.finished_stage
         and j.status = 'succeeded';
    end if;

    if v_version_id is null then
      v_skipped := v_skipped + 1;
    else
      -- #536: wait for a raise of this collection, or make it wait for the job added below. The version
      -- is read in the next statement, so its class is the one that raise committed.
      perform 1
         from public.knowledge_collections c
        where c.organisation_id = v_event.organisation_id
          and c.id = (select v.collection_id from public.source_versions v
                       where v.id = v_version_id
                         and v.organisation_id = v_event.organisation_id)
          for share;

      select v.state,
             case when public.data_class_rank(v.data_class) >= public.data_class_rank(v_job_class)
                  then v.data_class else v_job_class end
        into v_version_state, v_class
        from public.source_versions v
        join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id
       where v.id = v_version_id
         and v.organisation_id = v_event.organisation_id
         and s.lifecycle_state = 'active';  -- #1072: no row, and so no job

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
          v_event.organisation_id, v_version_id, v_event.next_stage, 'cloud_worker', 'queued',
          v_class, v_parser_generation, v_index_generation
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

commit;
