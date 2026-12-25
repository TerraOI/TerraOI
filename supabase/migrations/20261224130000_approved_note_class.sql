-- T-302 / #537 and #673 (owner decisions, 2026-12-23): the class of an approved note, and notes whose cited
-- sources the reviewer cannot read. ADR-0017 decision 7.
--
-- 1. source_versions refuses an insert below the class of its collection, and rows already below it are raised.
-- 2. A reviewer does not see an open note unless source_version_is_readable holds for every version it cites.
--    One predicate, cited_sources_are_readable, decides this for the reviewer policy, the author's name and
--    the review. list_knowledge_submissions_v1 and knowledge_submission_names_v1 are SECURITY INVOKER, so
--    they follow the policy and their bodies do not change. The author policy and withdraw are unchanged.
-- 3. review_knowledge_submission_v1 (body of 20261126120000) answers P0002 for an unknown id, an unreadable
--    collection and a hidden note, before the state. On approve it reads the collection `for share`,
--    checks the cited sources again, because one can be revoked during that wait, recomputes the note's class
--    from its cited versions, and stores the version at the collection's class.
--
-- Lock order on approve: the submission, then the collection, then new rows. This is the order of the captures
-- in 20261224090000. review_reclass_v1 locks the collection, then its open jobs, then the versions
-- (20261224120000), and never a submission. Approve locks no job and no existing version, so the two cannot
-- wait for each other.
--
-- Deploy this while no ingestion runs. Creating the trigger locks the whole source_versions table until the
-- migration commits, and the raise of the existing rows then locks open jobs. A worker locks its job first and
-- its version second, which is the opposite order, so the two can deadlock (40P01).
--
-- Covered by 138_note_approval and 139_note_approval_race.

-- ---------------------------------------------------------------- 1. a version is never below its collection
create function public.source_versions_class_guard()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_collection_class text;
begin
  select data_class into v_collection_class
    from public.knowledge_collections
   where id = new.collection_id and organisation_id = new.organisation_id;
  -- No such collection in this tenant: the composite foreign key reports 23503.
  if public.data_class_rank(new.data_class) < public.data_class_rank(v_collection_class) then
    raise exception 'source version class % is below its collection class % (§6.2)',
      new.data_class, v_collection_class using errcode = '23514';
  end if;
  return new;
end;
$$;

comment on function public.source_versions_class_guard() is
  'Refuses a source version whose data class is below the class of its collection (#537, §6.2). Insert only: source_versions_immutable already stops a class from being lowered.';

revoke all on function public.source_versions_class_guard() from public, anon, authenticated, service_role;

create trigger source_versions_class_guard
  before insert on public.source_versions
  for each row execute function public.source_versions_class_guard();

-- Existing rows. An approved note has nothing derived from it yet (#535). An upload that met a raise before
-- #672 can have, so what hangs on a raised version follows it as in review_reclass_v1 (#21, #536): open jobs,
-- then the version, its chunks and artifacts, and the vectors whose index does not clear the new class. This is
-- not the workers' lock order, because the trigger above already holds the table: see the deploy note at the
-- top. A revoked version is left as it is: source_versions_no_resurrection refuses every update of one that does
-- not move it to deletion, and no reader can reach it (F14).
do $$
declare
  v_versions uuid[];
  v_jobs int;
  v_chunks int;
  v_artifacts int;
  v_vectors int;
begin
  select coalesce(array_agg(v.id), '{}') into v_versions
    from public.source_versions v
    join public.knowledge_collections c
      on c.id = v.collection_id and c.organisation_id = v.organisation_id
   where public.data_class_rank(v.data_class) < public.data_class_rank(c.data_class)
     and v.state <> 'revoked';

  update public.ingestion_jobs j
     set data_class = c.data_class
    from public.source_versions v
    join public.knowledge_collections c on c.id = v.collection_id
   where v.id = any (v_versions)
     and j.source_version_id = v.id
     and j.status in ('queued', 'leased', 'running')
     and public.data_class_rank(j.data_class) < public.data_class_rank(c.data_class);
  get diagnostics v_jobs = row_count;

  update public.source_versions v
     set data_class = c.data_class
    from public.knowledge_collections c
   where v.id = any (v_versions)
     and c.id = v.collection_id;

  update public.knowledge_chunks k
     set data_class = v.data_class
    from public.source_versions v
   where v.id = any (v_versions)
     and k.source_version_id = v.id
     and public.data_class_rank(k.data_class) < public.data_class_rank(v.data_class);
  get diagnostics v_chunks = row_count;

  update public.extraction_artifacts a
     set data_class = v.data_class
    from public.source_versions v
   where v.id = any (v_versions)
     and a.source_version_id = v.id
     and public.data_class_rank(a.data_class) < public.data_class_rank(v.data_class);
  get diagnostics v_artifacts = row_count;

  delete from public.chunk_embeddings e
   using public.knowledge_chunks k, public.embedding_indexes i
   where k.source_version_id = any (v_versions)
     and e.chunk_id = k.id
     and i.id = e.index_id
     and not (i.cleared_for @> array[k.data_class]);
  get diagnostics v_vectors = row_count;

  raise notice '#537: % source versions below their collection were raised to its class (% open jobs, % chunks, % artifacts raised, % vectors removed)',
    cardinality(v_versions), v_jobs, v_chunks, v_artifacts, v_vectors;
end;
$$;

-- ---------------------------------------------------------------- 2. a note is hidden with its sources
-- The reviewer policy runs this for every open note, and nothing limits how often a note repeats a source, so
-- each source is checked once. `materialized` matters: with a plain subquery the planner may check before it
-- removes the repeats.
create function public.cited_sources_are_readable(p_source_version_ids uuid[])
returns boolean language sql stable security invoker set search_path = public, pg_temp as $$
  with cited as materialized (
    select distinct u.id from unnest(p_source_version_ids) as u(id)
  )
  select not exists (
    select 1
      from cited
     where not public.source_version_is_readable(cited.id)
  );
$$;

comment on function public.cited_sources_are_readable(uuid[]) is
  'True when the caller can read every listed source version now (source_version_is_readable), and for an empty list. A knowledge submission is hidden from a reviewer when this is false (#673, ADR-0017 decision 7). A superseded version is readable; a revoked one is not.';

revoke all on function public.cited_sources_are_readable(uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.cited_sources_are_readable(uuid[]) to authenticated;

alter policy knowledge_submissions_reviewer_read on public.knowledge_submissions
  using (
    organisation_id = public.current_organisation_id()
    and public.is_active_member(organisation_id)
    and state = 'submitted'
    and public.collection_is_readable(collection_id)
    and exists (
      select 1
        from public.organisation_memberships m
        join public.membership_roles mr on mr.membership_id = m.id
        join public.role_permissions rp
          on rp.role_id = mr.role_id
         and rp.organisation_id = m.organisation_id
         and (   (rp.area = 'knowledge.review' and rp.level in ('write', 'admin'))
              or (rp.area = 'knowledge.admin' and rp.level = 'admin'))
       where m.organisation_id = knowledge_submissions.organisation_id
         and m.user_id = auth.uid()
         and m.status = 'active'
    )
    and public.cited_sources_are_readable(cited_source_version_ids)
  );

comment on function public.list_knowledge_submissions_v1(uuid, text) is
  'F15 list read (#307, ADR-0017). own: the caller''s submissions in collections they can still read, any state, newest first. review: other people''s submitted rows in collections the caller can read, oldest first, only for a caller who may review (FAQ-0015), else no rows; the reviewer policy leaves out a note that cites a source version the caller cannot read (#673). At most 100 rows and 2 MiB of text; has_more marks a cut list. SECURITY INVOKER; scope or membership 28000, unknown scope 22023.';

create or replace function public.submission_author_name(p_submission_id uuid)
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select nullif(btrim(pr.display_name), '')
    from public.knowledge_submissions s
    join public.profiles pr on pr.id = s.author_user_id
    join public.organisation_memberships am
      on am.organisation_id = s.organisation_id
     and am.user_id = s.author_user_id
     and am.status = 'active'
   where s.id = p_submission_id
     and s.organisation_id = public.current_organisation_id()
     and public.is_active_member(s.organisation_id)
     and s.state = 'submitted'
     and s.author_user_id <> auth.uid()
     and public.collection_is_readable(s.collection_id)
     and public.cited_sources_are_readable(s.cited_source_version_ids)
     and public.user_may_review_knowledge(s.organisation_id);
$$;

comment on function public.submission_author_name(uuid) is
  'ADR-0021 (#824): the author''s display name for an open submission by someone else that the caller may review and whose cited source versions the caller can all read (#673), in the transaction''s tenant. Null otherwise. Never an email. SECURITY DEFINER because profiles_read_own admits only the caller''s own profile.';

revoke all on function public.submission_author_name(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.submission_author_name(uuid) to authenticated;

-- ---------------------------------------------------------------- 3. review_knowledge_submission_v1
create or replace function public.review_knowledge_submission_v1(
  p_organisation_id uuid,
  p_submission_id uuid,
  p_decision text,
  p_reason text default null
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_submission public.knowledge_submissions%rowtype;
  v_collection public.knowledge_collections%rowtype;
  v_class text;
  v_hash text;
  v_source_id uuid;
  v_version_id uuid;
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
    raise exception 'not permitted to review knowledge submissions' using errcode = '42501';
  end if;

  select * into v_submission
    from public.knowledge_submissions
   where id = p_submission_id
     and organisation_id = v_organisation
   for update;
  -- One answer for an unknown id, a collection the caller cannot read and a hidden note, before the state
  -- is checked, so the id of a note tells the caller nothing (#673).
  if not found
     or not public.collection_is_readable(v_submission.collection_id)
     or not public.cited_sources_are_readable(v_submission.cited_source_version_ids) then
    raise exception 'no such submission' using errcode = 'P0002';
  end if;
  if v_submission.state <> 'submitted' then
    -- Duplicate review is a no-op refusal: never a second source (#73 / acceptance).
    raise exception 'submission is no longer awaiting review' using errcode = '22023';
  end if;
  if v_submission.author_user_id = v_user then
    raise exception 'author cannot review their own submission' using errcode = '42501';
  end if;

  if p_decision = 'reject' then
    update public.knowledge_submissions
       set state = 'rejected',
           reviewer_user_id = v_user,
           review_reason = nullif(btrim(coalesce(p_reason, '')), ''),
           reviewed_at = now()
     where id = p_submission_id
       and organisation_id = v_organisation;
    return p_submission_id;
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = v_submission.collection_id
     and organisation_id = v_organisation
   for share;

  -- #673: a source can be revoked while this call waits for the collection, so the check above is repeated.
  if not public.cited_sources_are_readable(v_submission.cited_source_version_ids) then
    raise exception 'no such submission' using errcode = 'P0002';
  end if;

  -- #673: a cited source may have been raised since the submit. The stored class already covers the run.
  v_class := public.submission_data_class(v_submission.data_class, null, v_submission.cited_source_version_ids);
  if v_class is null or public.data_class_rank(v_collection.data_class) < public.data_class_rank(v_class) then
    raise exception 'collection does not clear the submission data class' using errcode = '23514';
  end if;

  v_hash := encode(extensions.digest(convert_to(v_submission.proposed_text, 'utf8'), 'sha256'), 'hex');

  insert into public.knowledge_sources (
    organisation_id, collection_id, kind, external_id, owner_user_id
  ) values (
    v_organisation, v_submission.collection_id, 'note',
    'knowledge_submission/' || p_submission_id::text, v_submission.author_user_id
  )
  returning id into v_source_id;

  insert into public.source_versions (
    organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
    content_hash, object_ref, state, parser_generation, body_text, payload
  ) values (
    v_organisation, v_source_id, v_submission.collection_id, 1,
    -- uploaded_by is the author (server-set provenance for T-213 independence), not the reviewer.
    v_submission.author_user_id,
    -- #537: the note takes the class of its collection, which clears v_class.
    v_collection.data_class, v_hash,
    'knowledge/submissions/' || v_organisation::text || '/' || p_submission_id::text || '.json',
    'received', 'v1', v_submission.proposed_text,
    jsonb_build_object(
      'submission_id', p_submission_id,
      'kind', v_submission.kind,
      'agent_run_id', v_submission.agent_run_id,
      'cited_source_version_ids', to_jsonb(v_submission.cited_source_version_ids),
      -- §7.4: promoted answers are never independent corroboration of the sources they cited.
      'independent_corroboration', false
    )
  )
  returning id into v_version_id;

  update public.knowledge_submissions
     set state = 'approved',
         data_class = v_class,
         reviewer_user_id = v_user,
         review_reason = nullif(btrim(coalesce(p_reason, '')), ''),
         reviewed_at = now(),
         source_id = v_source_id,
         source_version_id = v_version_id
   where id = p_submission_id
     and organisation_id = v_organisation;

  return p_submission_id;
exception
  when unique_violation then
    raise exception 'an identical note is already in this collection' using errcode = '22023';
end;
$$;

comment on function public.review_knowledge_submission_v1(uuid, uuid, text, text) is
  'F15 review: approve promotes a note into the normal pipeline at the class of its collection (#537), after recomputing the note''s class from its cited versions (23514 when the collection does not clear it, #673); reject closes without a source. P0002 for an unknown id, an unreadable collection or a cited version the caller cannot read, before the state is checked. Author may not decide (#8).';

revoke all on function public.review_knowledge_submission_v1(uuid, uuid, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.review_knowledge_submission_v1(uuid, uuid, text, text) to authenticated;
