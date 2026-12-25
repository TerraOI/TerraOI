-- T-114 (#918, owner decision, 2026-12-25): the read policies on knowledge_chunks and chunk_embeddings work out
-- which versions the caller may read once per query. They used to ask again for every passage, which was almost
-- all of the time of a search and grew with every stored passage.
--
-- Who may read what does not change. source_version_content_is_readable still decides, one version at a time, and
-- the function below only collects its answers. Every function in the chain is STABLE, so within one query the
-- answer for a version is the same however often it is asked.
--
-- Not changed: search_corpus_v1, every existing function, the other read policies, and all grants on the tables.
-- chunk_content_is_readable is no longer used by a policy; it stays, with its grant.
-- Covered by 155_passage_read_policies, 130 (tests 33 and 33b) and 001 (test 32).

begin;

create function public.readable_content_version_ids()
returns setof uuid language sql stable security definer set search_path = public, pg_temp as $$
  select v.id
    from public.source_versions v
   where v.organisation_id = public.current_organisation_id()
     and public.source_version_content_is_readable(v.id);
$$;

comment on function public.readable_content_version_ids() is
  'The versions of the current tenant scope whose content the caller may read, as source_version_content_is_readable decides for each (#918). The read policy on knowledge_chunks calls it once per query. SECURITY DEFINER.';

revoke all on function public.readable_content_version_ids() from public, anon, authenticated, service_role;
-- The policies run as the caller. The ids are of versions whose passages the caller can already read.
grant execute on function public.readable_content_version_ids() to authenticated;

-- `(select ...)` and the uncorrelated `in (select ...)` are what make Postgres evaluate each part once.
drop policy knowledge_chunks_scoped_read on public.knowledge_chunks;
create policy knowledge_chunks_scoped_read on public.knowledge_chunks
  for select to authenticated
  using (
    organisation_id = (select public.current_organisation_id())
    and (select public.is_active_member(public.current_organisation_id()))
    and source_version_id in (select public.readable_content_version_ids())
  );

-- A vector is readable when its passage is. The inner read goes through the policy above.
drop policy chunk_embeddings_scoped_read on public.chunk_embeddings;
create policy chunk_embeddings_scoped_read on public.chunk_embeddings
  for select to authenticated
  using (
    organisation_id = (select public.current_organisation_id())
    and (select public.is_active_member(public.current_organisation_id()))
    and chunk_id in (select k.id from public.knowledge_chunks k)
  );

commit;
