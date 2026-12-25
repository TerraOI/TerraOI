-- T-405, #898: the outbox metrics count only the events that something processes.
--
-- The dispatcher takes two event types. The others (knowledge.source_version.received and .published)
-- are records, and nothing sets their processed_at. ops_metrics counted every open row, so both outbox
-- metrics only grew and the lag said nothing about a stuck dispatcher.
--
-- The event types now live in one relation, job_api.dispatched_events, which the dispatcher and both
-- metrics read. It is a view and not a function because a view is read with its owner's rights, so
-- toi_ops_metrics needs no grant in job_api. No role may read it directly.
--
-- dispatch_outbox_v1 is the body of 20261224120000_open_job_class.sql with its two event names and its
-- stage mapping read from that view. What it does with an event is unchanged, and so are its grants.
-- Acceptance tests: supabase/tests/database/111_ops_metrics.test.sql (33, 34, 61-63), 045 (188).

begin;

create view job_api.dispatched_events (event_type, finished_stage, next_stage) as
  values ('knowledge.ingestion_job.extract_succeeded'::text, 'extract'::text, 'index'::text),
         ('knowledge.ingestion_job.index_succeeded', 'index', 'publish');

revoke all on job_api.dispatched_events
  from public, anon, authenticated, service_role, toi_job_api;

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
  v_finished_stage text;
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
       and e.event_type in (select d.event_type from job_api.dispatched_events d)
       and e.organisation_id = any (v_orgs)
     order by e.created_at
     limit p_limit
     for update of e skip locked
  loop
    v_processed := v_processed + 1;
    v_inserted := 0;
    select d.finished_stage, d.next_stage into v_finished_stage, v_next_stage
      from job_api.dispatched_events d
     where d.event_type = v_event.event_type;

    if v_next_stage is null then
      v_skipped := v_skipped + 1;
    else
      select j.* into v_job
        from public.ingestion_jobs j
       where j.id = v_event.aggregate_id
         and j.organisation_id = v_event.organisation_id
         and j.stage = v_finished_stage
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

create or replace view ops_metrics.outbox_unprocessed_depth as
  select o.organisation_id,
         o.aggregate_type,
         count(*) filter (where o.processed_at is null) as unprocessed_count
    from public.outbox_events o
   where o.event_type in (select d.event_type from job_api.dispatched_events d)
   group by o.organisation_id, o.aggregate_type;

create or replace view ops_metrics.outbox_oldest_lag as
  select o.organisation_id,
         max(extract(epoch from now() - o.created_at)) filter (where o.processed_at is null) as oldest_event_seconds
    from public.outbox_events o
   where o.event_type in (select d.event_type from job_api.dispatched_events d)
   group by o.organisation_id;

commit;
