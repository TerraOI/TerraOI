-- #1073 (T-213, for T-404): the rows that a revoke and a class raise change, each in a function of its own.
--
-- Both public functions need a signed-in reviewer. After a restore, a revoke or a raise that is newer than the
-- backup has to be done again by the database owner, before anybody can sign in. It has to change the same rows,
-- so both callers use these two functions.
--
-- Nothing else changes: the checks, the locks and the audit row stay in revoke_source_v1
-- (20261224140000_revoke_lock_order.sql) and review_reclass_v1 (20261225180000_raise_stored_answers.sql), and the
-- statements below are theirs, moved as they were.
begin;

-- ---------------------------------------------------------------- a revoke
-- The caller has checked that the source may be revoked, and holds its open jobs and its row.
create function public.revoke_source_rows(p_organisation_id uuid, p_source_id uuid, p_reason text) returns void
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
begin
  -- #688: the versions, after the jobs and the source. `for update` also waits for a dispatch that is adding a job to one of them,
  -- so the job update at the end sees that job.
  perform 1
     from public.source_versions v
    where v.organisation_id = p_organisation_id
      and v.source_id = p_source_id
    order by v.version_number
      for update;

  update public.source_versions
     set state = case when state in ('published', 'awaiting_review', 'indexing', 'extracting', 'validating', 'received')
                      then 'revoked' else state end,
         revoked_at = coalesce(revoked_at, now()),
         failure_note = coalesce(failure_note, nullif(btrim(coalesce(p_reason, '')), ''), 'revoked'),
         updated_at = now()
   where organisation_id = p_organisation_id
     and source_id = p_source_id
     and state not in ('revoked', 'deleting', 'deleted', 'superseded');

  update public.knowledge_sources
     set lifecycle_state = 'revoked',
         revoked_at = coalesce(revoked_at, now()),
         current_version_id = null,
         updated_at = now()
   where id = p_source_id
     and organisation_id = p_organisation_id;

  -- Abort in-flight jobs for this source's versions (cannot republish). This is a new read, so it also
  -- finds a job that was queued after the locks above.
  update public.ingestion_jobs j
     set status = 'failed',
         last_error = 'source_revoked',
         lease_token = null,
         lease_expires_at = null,
         updated_at = now()
   where j.organisation_id = p_organisation_id
     and j.source_version_id in (
       select v.id from public.source_versions v
        where v.source_id = p_source_id and v.organisation_id = p_organisation_id
     )
     and j.status in ('queued', 'leased', 'running');
end;
$$;
revoke all on function public.revoke_source_rows(uuid, uuid, text) from public, anon, authenticated, service_role;

create or replace function public.revoke_source_v1(
  p_organisation_id uuid,
  p_source_id uuid,
  p_reason text default null
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_source public.knowledge_sources%rowtype;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to revoke knowledge' using errcode = '42501';
  end if;

  -- #688: read without a lock first, so a reviewer who may not revoke this source never holds one.
  select * into v_source
    from public.knowledge_sources
   where id = p_source_id
     and organisation_id = v_organisation;
  -- #267 B2: the same audience rule as review and publish. A permitted user outside a project
  -- cannot revoke that project's sources.
  if not found or not public.user_in_collection_audience(v_source.collection_id) then
    raise exception 'not permitted to revoke knowledge' using errcode = '42501';
  end if;

  -- #688: the open jobs first, which is the workers' order.
  perform 1
     from public.ingestion_jobs j
    where j.organisation_id = v_organisation
      and j.status in ('queued', 'leased', 'running')
      and j.source_version_id in (select v.id from public.source_versions v
                                   where v.organisation_id = v_organisation
                                     and v.source_id = p_source_id)
    order by j.id
      for update;

  -- #688: then the source. The state and the audience may have changed during the wait.
  select * into v_source
    from public.knowledge_sources
   where id = p_source_id
     and organisation_id = v_organisation
     for update;
  if not found or not public.user_in_collection_audience(v_source.collection_id) then
    raise exception 'not permitted to revoke knowledge' using errcode = '42501';
  end if;
  if v_source.lifecycle_state = 'revoked' then
    return; -- idempotent
  end if;
  if v_source.lifecycle_state = 'deleted' then
    raise exception 'source is deleted' using errcode = '22023';
  end if;

  perform public.revoke_source_rows(v_organisation, p_source_id, p_reason);
end;
$$;

-- ---------------------------------------------------------------- a class raise
-- The caller has checked that the class may be raised to this one, and holds the row of the collection.
create function public.raise_collection_rows(
  p_organisation_id uuid,
  p_collection_id uuid,
  p_new_data_class text
) returns table (o_versions int, o_chunks int, o_artifacts int, o_embeddings int, o_answers int)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
declare
  v_runs uuid[];
begin
  update public.knowledge_collections
     set data_class = p_new_data_class,
         review_independent = case
           when p_new_data_class = 'client_confidential' then true
           else review_independent
         end,
         updated_at = now()
   where id = p_collection_id
     and organisation_id = p_organisation_id;

  -- #536: the open jobs, before the versions, which is the workers' order. A finished job is left as it is.
  -- No job can be added meanwhile: capture and dispatch take this collection `for share` first.
  perform 1
     from public.ingestion_jobs j
    where j.organisation_id = p_organisation_id
      and j.status in ('queued', 'leased', 'running')
      and j.source_version_id in (select v.id from public.source_versions v
                                   where v.organisation_id = p_organisation_id
                                     and v.collection_id = p_collection_id)
    order by j.id
      for update;
  -- #943: from here on, a revoked version and what hangs on it is left as it is.
  update public.ingestion_jobs j
     set data_class = p_new_data_class
   where j.organisation_id = p_organisation_id
     and j.status in ('queued', 'leased', 'running')
     and j.source_version_id in (select v.id from public.source_versions v
                                  where v.organisation_id = p_organisation_id
                                    and v.collection_id = p_collection_id
                                    and v.state <> 'revoked')
     and public.data_class_rank(j.data_class) < public.data_class_rank(p_new_data_class);

  update public.source_versions v
     set data_class = p_new_data_class,
         updated_at = now()
   where v.organisation_id = p_organisation_id
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
     and public.data_class_rank(v.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics o_versions = row_count;

  update public.knowledge_chunks c
     set data_class = p_new_data_class
    from public.source_versions v
   where c.source_version_id = v.id
     and c.organisation_id = p_organisation_id
     and v.organisation_id = p_organisation_id
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
     and public.data_class_rank(c.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics o_chunks = row_count;

  update public.extraction_artifacts a
     set data_class = p_new_data_class
    from public.source_versions v
   where a.source_version_id = v.id
     and a.organisation_id = p_organisation_id
     and v.organisation_id = p_organisation_id
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
     and public.data_class_rank(a.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics o_artifacts = row_count;

  -- #21 constraint 4 / E2: drop vectors whose index does not clear the new class.
  with doomed as (
    select e.id
      from public.chunk_embeddings e
      join public.knowledge_chunks c on c.id = e.chunk_id and c.organisation_id = e.organisation_id
      join public.source_versions v on v.id = c.source_version_id and v.organisation_id = c.organisation_id
      join public.embedding_indexes i on i.id = e.index_id and i.organisation_id = e.organisation_id
     where e.organisation_id = p_organisation_id
       and v.collection_id = p_collection_id
       and v.state <> 'revoked'
       and not (i.cleared_for @> array[p_new_data_class]::text[])
  )
  delete from public.chunk_embeddings e
   using doomed d
   where e.id = d.id;
  get diagnostics o_embeddings = row_count;

  -- #938 (b): the stored answers that cite a version raised above. Locked in id order, so two raises whose
  -- answers overlap wait for each other. An answer that already has this class or a higher one stays as it is.
  v_runs := array(
    select r.id
      from public.agent_runs r
     where r.organisation_id = p_organisation_id
       and r.id in (select e.run_id
                      from public.agent_run_evidence e
                      join public.source_versions v
                        on v.id = e.source_version_id and v.organisation_id = e.organisation_id
                     where e.organisation_id = p_organisation_id
                       and v.collection_id = p_collection_id
                       and v.state <> 'revoked')
     order by r.id
       for no key update of r);
  update public.agent_runs r
     set data_class = p_new_data_class,
         answer_json = jsonb_set(r.answer_json, '{dataClass}', to_jsonb(p_new_data_class))
   where r.organisation_id = p_organisation_id
     and r.id = any (v_runs)
     and public.data_class_rank(r.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics o_answers = row_count;
  update public.messages m
     set data_class = p_new_data_class
    from public.agent_runs r
   where r.organisation_id = p_organisation_id
     and r.id = any (v_runs)
     and m.organisation_id = r.organisation_id
     and m.conversation_id = r.conversation_id
     and m.run_id = r.id
     and m.role = 'assistant'
     and public.data_class_rank(m.data_class) < public.data_class_rank(p_new_data_class);
  return next;
end;
$$;
revoke all on function public.raise_collection_rows(uuid, uuid, text) from public, anon, authenticated, service_role;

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
  v_raised record;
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

  select * into v_raised from public.raise_collection_rows(v_organisation, p_collection_id, p_new_data_class);

  insert into public.knowledge_reclass_audits (
    organisation_id, collection_id, reviewer_user_id,
    old_data_class, new_data_class,
    versions_raised, chunks_raised, artifacts_raised, embeddings_removed,
    answers_raised
  ) values (
    v_organisation, p_collection_id, v_user,
    v_old, p_new_data_class,
    v_raised.o_versions, v_raised.o_chunks, v_raised.o_artifacts, v_raised.o_embeddings,
    v_raised.o_answers
  )
  returning id into v_audit;

  return v_audit;
end;
$$;

commit;
