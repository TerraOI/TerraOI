-- T-213 / #943 (owner decision, 2026-12-25): a class raise leaves revoked versions as they are.
--
-- review_reclass_v1 updated every version below the new class. source_versions_no_resurrection refuses any
-- update of a revoked version that does not move it to deletion (23514), so one revoked document stopped the
-- raise of its whole collection. Now the raise skips revoked versions with their jobs, chunks, artifacts and
-- vectors. No reader can reach a revoked version (F14), and its vectors still match the class of their chunks.
--
-- The body is the latest one on main (20261224120000) with only the changes marked #943. The signature,
-- search_path and privileges do not change, and neither does the trigger.
--
-- Only `revoked` is skipped. The trigger lets a version in `deleting` or `deleted` change its class, so the
-- raise still covers those, as before.
--
-- A revoke can commit while the raise waits. Each statement below reads the state again:
--   * the raise waits for the version: Postgres checks the condition again on the row the revoke committed;
--   * the raise waits for an open job of the version: the updates start after that wait and see the revoke;
--   * the chunks, artifacts and vectors come after the versions, so they see what the version update saw or a
--     later state. `revoked` never goes back to a live state.
-- The lock order stays the collection, its open jobs in id order, then the versions (#536, #688). The job lock
-- does not look at the state: a lock on a revoked version's job costs nothing and changes nothing.
--
-- Covered by 144_raise_skips_revoked and 145_raise_during_revoke.

begin;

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
  -- #943: from here on, a revoked version and what hangs on it is left as it is.
  update public.ingestion_jobs j
     set data_class = p_new_data_class
   where j.organisation_id = v_organisation
     and j.status in ('queued', 'leased', 'running')
     and j.source_version_id in (select v.id from public.source_versions v
                                  where v.organisation_id = v_organisation
                                    and v.collection_id = p_collection_id
                                    and v.state <> 'revoked')
     and public.data_class_rank(j.data_class) < public.data_class_rank(p_new_data_class);

  update public.source_versions v
     set data_class = p_new_data_class,
         updated_at = now()
   where v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
     and public.data_class_rank(v.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_versions = row_count;

  update public.knowledge_chunks c
     set data_class = p_new_data_class
    from public.source_versions v
   where c.source_version_id = v.id
     and c.organisation_id = v_organisation
     and v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
     and public.data_class_rank(c.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_chunks = row_count;

  update public.extraction_artifacts a
     set data_class = p_new_data_class
    from public.source_versions v
   where a.source_version_id = v.id
     and a.organisation_id = v_organisation
     and v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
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
       and v.state <> 'revoked'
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
  'F13/#21: raise a collection data class and every descendant below it, open ingestion jobs included (#536), in one transaction; E2 drops uncleared vectors. Revoked versions and what hangs on them keep their class (#943).';

revoke all on function public.review_reclass_v1(uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.review_reclass_v1(uuid, uuid, text) to authenticated;

commit;
