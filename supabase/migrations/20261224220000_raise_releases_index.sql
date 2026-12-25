-- T-213 with T-211 and T-113 / #941 (owner decision, 2026-12-25): a class raise during embedding sends the index
-- job back for another try.
--
-- The worker reads the version's class before it embeds, and writes every chunk at that class. When a reviewer
-- raised the collection in between, write_chunks_v1 refused the chunks with 23514. The worker reads that as a
-- fault in the content and cancels the job, and `cancelled` is final, so the document was never indexed. Now:
--   1. write_chunks_v1 refuses this one case with TR001. Every other refusal keeps its code;
--   2. release_index_job_v1 takes the reason `class_raised`. The attempt stays used and the job is held for five
--      minutes, as for `embedding_failed`, so max_attempts still ends the job as `retries_exhausted`.
-- The next lease reads the new class. The refusal is still a rollback: nothing is stored below its class.
--
-- What counts as a raise: the version's class is one that review_reclass_v1 gave this collection. When the raise
-- happened is not compared with the lease, because a job row does not keep when its lease began. A worker that
-- sends too low a class for another reason in such a collection is therefore released too. That is safe: nothing
-- is stored, and its attempts run out.
--
-- Deploy order: a worker from before this change does not know TR001. It throws, the lease runs out, and the job
-- is tried again within the same attempt limit. A new worker with the old function gets 23514, as today.
--
-- Bodies: write_chunks_v1 from 20261120217000 and release_index_job_v1 from 20261223120000, with only the changes
-- above. Signatures, privileges and locks do not change: the job, then its version. The audit row is read without
-- a lock, after the job row; a raise locks that job first, so its audit row is committed by then.

begin;

-- ---------------------------------------------------------------- 1. the chunk write
create or replace function job_api.write_chunks_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint,
  p_source_version_id uuid,
  p_index_generation integer,
  p_embedding_index_id uuid,
  p_chunks jsonb
) returns table (
  o_outcome text,
  o_chunk_count integer,
  o_vector_count integer,
  o_event_id uuid
)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_job public.ingestion_jobs;
  v_version public.source_versions;
  v_source public.knowledge_sources;
  v_index public.embedding_indexes;
  v_effective_class text;
  v_total_chars bigint;
  v_has_embeddings boolean;
  v_elem jsonb;
  v_chunk_id uuid;
  v_chunk_index integer;
  v_chunk_class text;
  v_chunk_locator jsonb;
  v_token_count integer;
  v_existing_body text;
  v_existing_class text;
  v_chunks_written integer := 0;
  v_vectors_written integer := 0;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  if p_chunks is null or jsonb_typeof(p_chunks) <> 'array' then
    raise exception 'chunks must be a JSON array' using errcode = '22023';
  end if;
  if jsonb_array_length(p_chunks) not between 1 and 2000 then
    raise exception 'chunk set out of bounds (rows 1..2000)' using errcode = '22023';
  end if;

  if exists (
    select 1
      from jsonb_array_elements(p_chunks) c
     where jsonb_typeof(c) <> 'object'
        or jsonb_typeof(c -> 'body_text') <> 'string'
        or char_length(c ->> 'body_text') not between 1 and 100000
        or jsonb_typeof(c -> 'chunk_index') <> 'number'
        or (c ->> 'chunk_index') !~ '^[0-9]+$'
        or char_length(c ->> 'chunk_index') > 9
        or ((c -> 'chunk_id') is not null
            and jsonb_typeof(c -> 'chunk_id') <> 'null'
            and (jsonb_typeof(c -> 'chunk_id') <> 'string'
                 or (c ->> 'chunk_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
        or ((c -> 'locator') is not null
            and jsonb_typeof(c -> 'locator') <> 'null'
            and jsonb_typeof(c -> 'locator') <> 'object')
        or ((c -> 'data_class') is not null
            and jsonb_typeof(c -> 'data_class') <> 'null'
            and jsonb_typeof(c -> 'data_class') <> 'string')
        or ((c -> 'token_count') is not null
            and jsonb_typeof(c -> 'token_count') <> 'null'
            and (jsonb_typeof(c -> 'token_count') <> 'number'
                 or (c ->> 'token_count') !~ '^[0-9]+$'
                 or char_length(c ->> 'token_count') > 7
                 or (c ->> 'token_count')::int > 1000000))
        or ((c -> 'embedding') is not null
            and jsonb_typeof(c -> 'embedding') <> 'null'
            and (jsonb_typeof(c -> 'embedding') <> 'array'
                 or jsonb_array_length(c -> 'embedding') not between 1 and 4096
                 or exists (
                      select 1
                        from jsonb_array_elements(c -> 'embedding') v
                       where jsonb_typeof(v) <> 'number'
                    )))
  ) then
    raise exception 'each chunk needs chunk_index (>= 0), body_text (1..100000), and valid optional fields'
      using errcode = '22023';
  end if;

  select coalesce(sum(char_length(c ->> 'body_text')), 0) into v_total_chars
    from jsonb_array_elements(p_chunks) c;
  if v_total_chars > 2000000 then
    raise exception 'chunk set out of bounds (2000000 characters max)' using errcode = '22023';
  end if;

  if exists (
    select 1
      from (select (c ->> 'chunk_index')::int as ix
              from jsonb_array_elements(p_chunks) c) s
     group by s.ix having count(*) > 1
  ) then
    raise exception 'chunk_index values must be distinct within one write' using errcode = '22023';
  end if;

  select exists (
    select 1
      from jsonb_array_elements(p_chunks) c
     where (c -> 'embedding') is not null
       and jsonb_typeof(c -> 'embedding') <> 'null'
  ) into v_has_embeddings;

  if v_has_embeddings and p_embedding_index_id is null then
    raise exception 'embedding vectors require a pinned embedding_index_id' using errcode = '22023';
  end if;

  -- Authoritative lock with credential arm in the same query (#134, Round-1 B1 of #149):
  -- foreign, unknown, wrong-executor and revoked credentials answer identically.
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
  if not found then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  if v_job.stage is distinct from 'index'
     or v_job.source_version_id is distinct from p_source_version_id
     or v_job.index_generation is distinct from p_index_generation then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  select * into v_version
    from public.source_versions
   where id = v_job.source_version_id
     and organisation_id = v_job.organisation_id
     for update;
  if not found or v_version.state in ('revoked', 'deleting', 'deleted', 'quarantined') then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  select * into v_source
    from public.knowledge_sources
   where id = v_version.source_id
     and organisation_id = v_job.organisation_id;
  if not found or v_source.lifecycle_state <> 'active' then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  -- Highest of version class and job class so a reviewer raise cannot be lowered by a queued job.
  v_effective_class := case
    when public.data_class_rank(v_version.data_class) >= public.data_class_rank(v_job.data_class)
      then v_version.data_class
    else v_job.data_class
  end;

  if not job_api.executor_clears_class(v_job.executor, v_effective_class) then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  if p_embedding_index_id is not null then
    select * into v_index
      from public.embedding_indexes
     where id = p_embedding_index_id
       and organisation_id = v_job.organisation_id;
    if not found then
      raise exception 'job not available to this worker' using errcode = '42501';
    end if;
    if v_index.status = 'retired' or v_index.generation <> v_job.index_generation then
      raise exception 'embedding index % is retired or does not match index_generation %',
        v_index.id, v_job.index_generation using errcode = '23514';
    end if;
  end if;

  -- Guarded lease compare: token, fence, active lease state, expiry, and credential arm together.
  update public.ingestion_jobs j
     set status = 'succeeded',
         lease_token = null,
         lease_expires_at = null,
         completed_at = now(),
         last_error = null
   where j.id = p_job_id
     and j.stage = 'index'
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
    -- Duplicate delivery from the winning fence is a no-op writing nothing; a superseded holder
    -- with an older fence still receives 42501.
    if v_job.status = 'succeeded' and v_job.lease_fence = p_fence then
      o_outcome := 'already_completed';
      select count(*)::integer into o_chunk_count
        from public.knowledge_chunks
       where organisation_id = v_job.organisation_id
         and source_version_id = v_job.source_version_id;
      select count(*)::integer into o_vector_count
        from public.chunk_embeddings ce
        join public.knowledge_chunks kc
          on kc.id = ce.chunk_id and kc.organisation_id = ce.organisation_id
       where ce.organisation_id = v_job.organisation_id
         and kc.source_version_id = v_job.source_version_id
         and ce.index_generation = v_job.index_generation;
      o_event_id := null;
      return next;
      return;
    end if;
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  for v_elem in select value from jsonb_array_elements(p_chunks) loop
    v_chunk_index := (v_elem ->> 'chunk_index')::int;
    v_chunk_locator := case
      when (v_elem -> 'locator') is not null and jsonb_typeof(v_elem -> 'locator') <> 'null'
        then v_elem -> 'locator'
      else '{}'::jsonb
    end;
    v_token_count := case
      when (v_elem -> 'token_count') is not null and jsonb_typeof(v_elem -> 'token_count') <> 'null'
        then (v_elem ->> 'token_count')::int
      else null
    end;
    v_chunk_class := case
      when (v_elem -> 'data_class') is not null and jsonb_typeof(v_elem -> 'data_class') <> 'null'
        then v_elem ->> 'data_class'
      else v_effective_class
    end;

    -- #941: the class was right when the worker read it, and a reviewer has raised it since. Any other class
    -- that is too low is a fault of the write, below.
    if public.data_class_is_valid(v_chunk_class)
       and public.data_class_rank(v_chunk_class) < public.data_class_rank(v_version.data_class)
       and exists (
         select 1
           from public.knowledge_reclass_audits a
          where a.organisation_id = v_job.organisation_id
            and a.collection_id = v_version.collection_id
            and a.new_data_class = v_version.data_class
       ) then
      raise exception 'the data class was raised while the job was running' using errcode = 'TR001';
    end if;

    if not public.data_class_is_valid(v_chunk_class)
       or not public.data_class_is_ingestible_in_m1(v_chunk_class)
       or public.data_class_rank(v_chunk_class) < public.data_class_rank(v_effective_class) then
      raise exception 'chunk data class % is invalid or below its version class %',
        v_chunk_class, v_effective_class using errcode = '23514';
    end if;

    v_chunk_id := case
      when (v_elem -> 'chunk_id') is not null and jsonb_typeof(v_elem -> 'chunk_id') <> 'null'
        then (v_elem ->> 'chunk_id')::uuid
      else gen_random_uuid()
    end;

    -- ON CONFLICT on (org, version, ordinal) supports shadow re-index of identical chunks while
    -- still raising 23505 on a cross-tenant chunk_id PK collision. On conflict, verify the stored
    -- row has identical body_text and data_class >= v_effective_class (and >= v_chunk_class) so a
    -- re-parse or a reviewer class raise can never pair a new vector with stale text or a lower
    -- class (§6.2, §12.4).
    insert into public.knowledge_chunks (
      id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count
    ) values (
      v_chunk_id,
      v_job.organisation_id,
      v_job.source_version_id,
      v_chunk_index,
      v_chunk_locator,
      v_elem ->> 'body_text',
      v_chunk_class,
      v_token_count
    )
    on conflict (organisation_id, source_version_id, chunk_index) do nothing;

    if found then
      v_chunks_written := v_chunks_written + 1;
    else
      select id, body_text, data_class
        into v_chunk_id, v_existing_body, v_existing_class
        from public.knowledge_chunks
       where organisation_id = v_job.organisation_id
         and source_version_id = v_job.source_version_id
         and chunk_index = v_chunk_index;

      if v_existing_body is distinct from (v_elem ->> 'body_text') then
        raise exception 'existing chunk % at chunk_index % has different body_text; refusing silent reuse',
          v_chunk_id, v_chunk_index using errcode = '23514';
      end if;

      if public.data_class_rank(v_existing_class) < public.data_class_rank(v_effective_class)
         or public.data_class_rank(v_existing_class) < public.data_class_rank(v_chunk_class) then
        raise exception 'existing chunk % at chunk_index % has data_class % below required class %',
          v_chunk_id, v_chunk_index, v_existing_class, v_chunk_class using errcode = '23514';
      end if;
    end if;

    if (v_elem -> 'embedding') is not null and jsonb_typeof(v_elem -> 'embedding') <> 'null' then
      insert into public.chunk_embeddings (
        organisation_id, chunk_id, index_id, index_generation, embedding
      ) values (
        v_job.organisation_id,
        v_chunk_id,
        v_index.id,
        v_job.index_generation,
        ((v_elem -> 'embedding')::text)::extensions.vector
      )
      on conflict (organisation_id, index_id, chunk_id) do nothing;

      if found then
        v_vectors_written := v_vectors_written + 1;
      end if;
    end if;
  end loop;

  -- Reject half-embedded batches when an index is pinned (§7.2 step 8, #136): every chunk of this
  -- version whose data_class is covered by v_index.cleared_for must have a vector in that index
  -- and generation. Chunks outside cleared_for legitimately remain lexical-only.
  if p_embedding_index_id is not null then
    if exists (
      select 1
        from public.knowledge_chunks kc
       where kc.organisation_id = v_job.organisation_id
         and kc.source_version_id = v_job.source_version_id
         and v_index.cleared_for @> array[kc.data_class]
         and not exists (
           select 1
             from public.chunk_embeddings ce
            where ce.organisation_id = kc.organisation_id
              and ce.chunk_id = kc.id
              and ce.index_id = v_index.id
              and ce.index_generation = v_job.index_generation
         )
    ) then
      raise exception 'source version % has cleared chunks missing vectors in index % generation %; refusing partial embedding',
        v_job.source_version_id, v_index.id, v_job.index_generation using errcode = '23514';
    end if;
  end if;

  if v_version.state in ('received', 'validating', 'extracting') then
    update public.source_versions
       set state = 'indexing'
     where id = v_job.source_version_id
       and organisation_id = v_job.organisation_id;
  end if;

  insert into public.outbox_events (
    organisation_id, event_type, aggregate_type, aggregate_id, payload
  ) values (
    v_job.organisation_id,
    'knowledge.ingestion_job.index_succeeded',
    'ingestion_job',
    p_job_id,
    jsonb_build_object(
      'job_id', p_job_id,
      'source_version_id', v_job.source_version_id,
      'chunks_written', v_chunks_written,
      'vectors_written', v_vectors_written,
      'index_generation', v_job.index_generation
    )
  )
  returning id into o_event_id;

  o_outcome := 'completed';
  o_chunk_count := v_chunks_written;
  o_vector_count := v_vectors_written;
  return next;
end;
$fn$;

comment on function job_api.write_chunks_v1(text, uuid, text, bigint, uuid, integer, uuid, jsonb) is
  'Sole write path for knowledge_chunks and chunk_embeddings (T-113, #136). Executes as toi_job_api over JOB_DB; checks credential digest, lease token, fence, expiry, stage, version, generation and parent liveness in one transaction. Derives tenant and version from the job row, enforces class non-lowering and pinned-index guards atomically, and treats duplicate deliveries from the winning fence as already_completed. TR001 means that a reviewer raised the class after the worker read it: release the job with class_raised (#941).';

-- ---------------------------------------------------------------- 2. the release
create or replace function job_api.release_index_job_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint,
  p_reason_code text
) returns table (o_outcome text)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_outage boolean := p_reason_code = 'embedding_route_unavailable';
  v_booked boolean := p_reason_code = 'embedding_provider_error';
  -- Null for an outage, which no attempt count ends.
  v_limit integer := case when v_outage then null else job_api.max_attempts() end;
  v_status text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;
  if p_reason_code is null
     or p_reason_code not in ('embedding_route_unavailable', 'embedding_failed', 'embedding_provider_error',
                               'class_raised') then
    raise exception 'reason must be a named release code' using errcode = '22023';
  end if;

  update public.ingestion_jobs j
     set status = case when j.attempt > v_limit then 'failed' else 'queued' end,
         lease_token = case when j.attempt > v_limit then null
                            else encode(extensions.gen_random_bytes(24), 'base64') end,
         -- A fresh row has attempt 1 and each lease adds one, so `attempt - 1` is the number of tries
         -- that used an attempt, this one included.
         lease_expires_at = case
           when j.attempt > v_limit then null
           when v_booked then now() + case j.attempt - 1
             when 1 then interval '15 minutes'
             when 2 then interval '1 hour'
             when 3 then interval '4 hours'
             else interval '12 hours' end
           else now() + interval '5 minutes' end,
         lease_fence = j.lease_fence + 1,
         -- The lease counted an attempt; an outage is not the document's failure, so give it back.
         attempt = case when v_outage then greatest(j.attempt - 1, 1) else j.attempt end,
         last_error = case when j.attempt > v_limit then 'retries_exhausted' else p_reason_code end
   where j.id = p_job_id
     and j.stage = 'index'
     and j.executor = 'cloud_worker'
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
     )
  returning j.status into v_status;

  o_outcome := case v_status when 'queued' then 'released' when 'failed' then 'failed' else 'refused' end;
  return next;
end;
$fn$;

comment on function job_api.release_index_job_v1(text, uuid, text, bigint, text) is
  'Return a leased index job that could not be embedded or written to the queue (#552): held through the lease pair, fence bumped, last_error set. embedding_route_unavailable gives the attempt back and holds five minutes. embedding_failed, and class_raised (#941: the data class was raised during embedding), use the attempt up and hold five minutes. embedding_provider_error (a try that left spend booked, #703 E2) uses it up and holds 15 minutes, 1 hour, 4 hours, then 12 hours. Past max_attempts each of these three ends the job as failed / retries_exhausted (o_outcome = failed). A zero-row match is o_outcome = refused.';

-- ---------------------------------------------------------------- 3. privileges (FAQ-0010), as before
revoke all on function
  job_api.write_chunks_v1(text, uuid, text, bigint, uuid, integer, uuid, jsonb),
  job_api.release_index_job_v1(text, uuid, text, bigint, text)
  from public, anon, authenticated, service_role;
grant execute on function
  job_api.write_chunks_v1(text, uuid, text, bigint, uuid, integer, uuid, jsonb),
  job_api.release_index_job_v1(text, uuid, text, bigint, text)
  to toi_job_api;

commit;
