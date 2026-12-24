-- T-213 / #601: ordinary members read published and superseded knowledge only.
-- Owner decision on #601: members read `published` and `superseded` versions only. Holders of
-- knowledge.review at write|admin, or knowledge.admin at admin (FAQ-0015), also read what is waiting
-- for review or was rejected.
--
-- source_version_is_readable and chunk_is_readable stay as they are: chat citations and the
-- review-decision read depend on them. The five table policies move to narrower predicates.
--
-- knowledge_upload_status_v1 is SECURITY INVOKER and joins source_versions and ingestion_jobs, so
-- those two tables also admit the uploader of the version and the owner of an upload session that
-- completed onto it. Chunks, vectors and extraction artifacts do not: the uploader's status is not
-- a right to read unpublished extracted content.
--
-- The predicates are SECURITY DEFINER, like source_version_is_readable, so they read the version's
-- state and the caller's review permission without recursing through the policies they guard.

-- Content of a version: readable by the old audience rule, and either published or superseded, or
-- read by a reviewer.
create function public.source_version_content_is_readable(p_source_version_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select public.source_version_is_readable(p_source_version_id)
     and exists (
       select 1
         from public.source_versions v
        where v.id = p_source_version_id
          and v.organisation_id = public.current_organisation_id()
          and (   v.state in ('published', 'superseded')
               or public.user_may_review_knowledge(v.organisation_id))
     );
$$;
comment on function public.source_version_content_is_readable(uuid) is
  'Read predicate for unpublished knowledge (#601): the caller may read the version through source_version_is_readable and the version is published or superseded, or the caller holds knowledge.review at write|admin or knowledge.admin at admin (FAQ-0015).';

create function public.chunk_content_is_readable(p_chunk_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.knowledge_chunks k
     where k.id = p_chunk_id
       and k.organisation_id = public.current_organisation_id()
       and public.source_version_content_is_readable(k.source_version_id)
  );
$$;
comment on function public.chunk_content_is_readable(uuid) is
  'Chunk and vector visibility follows source_version_content_is_readable (#601).';

-- The version row and its jobs: the content rule, plus the uploader so knowledge_upload_status_v1
-- can still answer its own caller.
create function public.source_version_status_is_readable(p_source_version_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select public.source_version_content_is_readable(p_source_version_id)
      or (
        public.source_version_is_readable(p_source_version_id)
        and exists (
          select 1
            from public.source_versions v
           where v.id = p_source_version_id
             and v.organisation_id = public.current_organisation_id()
             and (   v.uploaded_by = auth.uid()
                  or exists (
                    select 1
                      from public.knowledge_upload_sessions s
                     where s.source_version_id = v.id
                       and s.organisation_id = v.organisation_id
                       and s.created_by = auth.uid()
                  ))
        )
      );
$$;
comment on function public.source_version_status_is_readable(uuid) is
  'Status visibility of a version (#601): source_version_content_is_readable, or the caller uploaded the version or owns an upload session onto it while source_version_is_readable holds. Keeps knowledge_upload_status_v1 working for its uploader.';

revoke execute on function public.source_version_content_is_readable(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.chunk_content_is_readable(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.source_version_status_is_readable(uuid) from public, anon, authenticated, service_role;
grant execute on function public.source_version_content_is_readable(uuid) to authenticated;
grant execute on function public.chunk_content_is_readable(uuid) to authenticated;
grant execute on function public.source_version_status_is_readable(uuid) to authenticated;

-- The new predicates contain the audience rule, so a policy that also called source_version_is_readable or
-- chunk_is_readable would check access twice for every row a search visits. extraction_artifacts keeps the
-- explicit call: 045 test 107 pins it, and no search reads that table.
drop policy source_versions_scoped_read on public.source_versions;
create policy source_versions_scoped_read on public.source_versions
  for select to authenticated
  using (public.source_version_status_is_readable(id));

drop policy knowledge_chunks_scoped_read on public.knowledge_chunks;
create policy knowledge_chunks_scoped_read on public.knowledge_chunks
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and public.chunk_content_is_readable(id)
  );

drop policy chunk_embeddings_scoped_read on public.chunk_embeddings;
create policy chunk_embeddings_scoped_read on public.chunk_embeddings
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.chunk_content_is_readable(chunk_id)
  );

drop policy extraction_artifacts_scoped_read on public.extraction_artifacts;
create policy extraction_artifacts_scoped_read on public.extraction_artifacts
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.source_version_is_readable(source_version_id)
    and public.source_version_content_is_readable(source_version_id)
  );

drop policy ingestion_jobs_scoped_read on public.ingestion_jobs;
create policy ingestion_jobs_scoped_read on public.ingestion_jobs
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.source_version_status_is_readable(source_version_id)
  );

-- The uploader arm looks up sessions by version.
create index knowledge_upload_sessions_source_version_idx
  on public.knowledge_upload_sessions (source_version_id, created_by)
  where source_version_id is not null;
