-- T-113 / #535 (owner decision, 2026-12-23: option 1, forms first): a submitted form is processed.
--
-- submit_form_v1 stores a version and its capture event, but nothing took that event, so a form got no job and
-- never reached review. Now:
--   1. dispatched_events lists the capture event for the kind form_submission. The kind is the stored one of
--      the source, not a guess from a missing file or text;
--   2. dispatch_outbox_v1 queues one index job for a form with text, at the active corpus generation. With no
--      active corpus index the event stays unprocessed and is taken once there is one;
--   3. the same function marks the capture events of uploads processed. They add no job and are not counted in
--      its result;
--   4. artifacts_for_lease_v1 returns the version's own text as one artifact when it has no extraction artifacts;
--   5. the outbox metrics count a form that waits. They do not count an upload's event, which nothing waits for,
--      or a note's.
-- An approved note gets no job yet (#535, #938): its event stays unprocessed and is not in the list. A version
-- whose event waits like that is still in job_api.reconciler_findings, as missing_job.
--
-- Capture events already stored are taken by the next dispatches, oldest first.
--
-- The bodies are those of 20261224180000 (the dispatcher and the metrics) and 20261126190000 (the artifacts) with
-- the changes marked #535. In the dispatcher the version, the generations and the class now come from the
-- finished job or from the captured version, and the rest is one path, so a form follows the same rules as
-- every other job: the lock on the collection, the higher class, no job for a revoked version (#536).
-- Signatures, search_path and privileges do not change. pgTAP: 160_form_ingestion.

begin;

-- ---------------------------------------------------------------- 1. the list
-- finished_stage is null for an event that no job wrote; source_kind is then the kind of source it is taken for.
create or replace view job_api.dispatched_events (event_type, finished_stage, next_stage, source_kind) as
  values ('knowledge.ingestion_job.extract_succeeded'::text, 'extract'::text, 'index'::text, null::text),
         ('knowledge.ingestion_job.index_succeeded', 'index', 'publish', null),
         ('knowledge.source_version.received', null, 'index', 'form_submission');

revoke all on job_api.dispatched_events
  from public, anon, authenticated, service_role, toi_job_api;

-- ---------------------------------------------------------------- 2. the dispatcher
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
       where v.id = v_version_id
         and v.organisation_id = v_event.organisation_id;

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

revoke all on function job_api.dispatch_outbox_v1(text, integer)
  from public, anon, authenticated, service_role;
grant execute on function job_api.dispatch_outbox_v1(text, integer)
  to toi_job_api;

comment on function job_api.dispatch_outbox_v1(text, integer) is
  'Cloud-worker outbox dispatcher (T-211 / T-113, #99, #535): takes the pending events of job_api.dispatched_events for the credential''s tenants, enqueues the next stage under the stage key (on conflict do nothing) and marks them processed. A submitted form gets one index job; with no active corpus index its event waits. A duplicate delivery or a revoked version is a skip, not an error. Capture events of uploads are marked processed and not counted; those of notes are left unprocessed.';

-- ---------------------------------------------------------------- 3. the text of a leased index job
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
    from public.source_versions
   where id = v_job.source_version_id
     and organisation_id = v_job.organisation_id;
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

revoke all on function job_api.artifacts_for_lease_v1(text, uuid, text, bigint)
  from public, anon, authenticated, service_role;
grant execute on function job_api.artifacts_for_lease_v1(text, uuid, text, bigint)
  to toi_job_api;

comment on function job_api.artifacts_for_lease_v1(text, uuid, text, bigint) is
  'Read the text of a leased index job (T-113): its extract-stage artifacts, or the version''s own body_text as one artifact when the version has none (#535). Credential digest, lease token, fence, expiry, stage=index and parent liveness are checked in one compare; tenant and version come from the job row. Foreign / revoked / uncleared answer o_found = false with no existence signal.';

-- ---------------------------------------------------------------- 4. the metrics
create or replace view ops_metrics.outbox_unprocessed_depth as
  select o.organisation_id,
         o.aggregate_type,
         count(*) filter (where o.processed_at is null) as unprocessed_count
    from public.outbox_events o
   where exists (select 1 from job_api.dispatched_events d
            where o.event_type = d.event_type
              and (d.source_kind is null
                   or exists (select 1
                                from public.source_versions v
                                join public.knowledge_sources s
                                  on s.id = v.source_id and s.organisation_id = v.organisation_id
                               where v.id = o.aggregate_id
                                 and v.organisation_id = o.organisation_id
                                 and s.kind = d.source_kind)))
   group by o.organisation_id, o.aggregate_type;

create or replace view ops_metrics.outbox_oldest_lag as
  select o.organisation_id,
         max(extract(epoch from now() - o.created_at)) filter (where o.processed_at is null) as oldest_event_seconds
    from public.outbox_events o
   where exists (select 1 from job_api.dispatched_events d
            where o.event_type = d.event_type
              and (d.source_kind is null
                   or exists (select 1
                                from public.source_versions v
                                join public.knowledge_sources s
                                  on s.id = v.source_id and s.organisation_id = v.organisation_id
                               where v.id = o.aggregate_id
                                 and v.organisation_id = o.organisation_id
                                 and s.kind = d.source_kind)))
   group by o.organisation_id;

commit;
