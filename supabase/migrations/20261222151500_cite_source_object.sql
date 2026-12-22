-- T-214, SQL half of the #296 ruling (2026-12-05; FAQ-0031; ADR-0014): reader access to cited objects.
--
-- A citation opens by asking again on every click: the server calls `cite_source_object_v1`, then
-- streams the object from Storage with the reader's own token. Both halves need one answer to "may this
-- person read this source now?", and Storage evaluates a policy without any tenant scope setting. So:
--
--   1. `source_audience_allows` gains a form that takes the organisation as an argument. It is the only
--      copy of the audience rule; the one-argument form, which `source_is_readable` calls, delegates.
--   2. `user_may_read_knowledge_object(text)` applies it to the published version holding an object key.
--   3. A `select` policy on `storage.objects` uses (2).
--   4. `cite_source_object_v1` uses (2) as well, so it never names a key that Storage would refuse.
--
-- Not a port of #291's citation_open: that predicate admitted a member of any bound project. Here
-- bindings only narrow (#272 B1), because the merged rule is reused, not rewritten.
-- pgTAP: 038_cite_source_object. Unchanged suites 042 (uploader policies) and 060 (audience) still apply.

-- ---------------------------------------------------------------- 1. the audience rule, organisation explicit
/**
 * Project audience for a source (T-214, §6.2), in the organisation the caller names. The body is
 * 20261124140000_project_acl.sql's, with `current_organisation_id()` replaced by the parameter:
 * - project-bound collection: a member of that active project. A binding never admits anyone else.
 * - tenant-wide collection with bindings: a member of an active bound project.
 * - tenant-wide collection without bindings: everyone.
 * It decides the audience only. Tenant membership and the source's lifecycle are the caller's checks,
 * as they already are in `source_is_readable`. A null organisation matches no source: false.
 */
create or replace function public.source_audience_allows(p_organisation_id uuid, p_source_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  with src as (
    select c.project_id as collection_project_id
      from public.knowledge_sources s
      join public.knowledge_collections c
        on c.id = s.collection_id and c.organisation_id = s.organisation_id
     where s.id = p_source_id
       and s.organisation_id = p_organisation_id
  ),
  has_bindings as (
    select exists (
      select 1
        from public.source_acl_bindings b
       where b.source_id = p_source_id
         and b.organisation_id = p_organisation_id
    ) as v
  ),
  collection_project_ok as (
    select exists (
      select 1
        from public.projects p
       where p.id = (select collection_project_id from src)
         and p.status = 'active'
         and public.is_project_member(p.id)
    ) as ok
  ),
  collection_ok as (
    select case
      when (select collection_project_id from src) is null then true
      else (select ok from collection_project_ok)
    end as ok
  ),
  binding_ok as (
    select exists (
      select 1
        from public.source_acl_bindings b
        join public.projects p
          on p.id = b.project_id and p.organisation_id = b.organisation_id
       where b.source_id = p_source_id
         and b.organisation_id = p_organisation_id
         and p.status = 'active'
         and public.is_project_member(b.project_id)
    ) as ok
  )
  select case
    when not exists (select 1 from src) then false
    when (select collection_project_id from src) is not null then
      (select ok from collection_project_ok)
    when (select v from has_bindings) then
      (select ok from binding_ok)
    else
      (select ok from collection_ok)
  end;
$$;

comment on function public.source_audience_allows(uuid, uuid) is
  'The one project-audience rule (T-214, #296), for an organisation the caller names: a project-bound collection admits only that active project''s members; a tenant-wide collection with bindings admits members of an active bound project; otherwise everyone. Bindings only narrow. Checks neither tenant membership nor lifecycle. SECURITY DEFINER; not granted to request roles.';

revoke execute on function public.source_audience_allows(uuid, uuid)
  from public, anon, authenticated, service_role;

-- The scoped form keeps its signature, its privileges and its answers: same rule, same organisation.
-- `source_is_readable` calls it and is not re-created here.
create or replace function public.source_audience_allows(p_source_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select public.source_audience_allows(public.current_organisation_id(), p_source_id);
$$;

comment on function public.source_audience_allows(uuid) is
  'source_audience_allows(uuid, uuid) for the transaction''s tenant scope; false without one. SECURITY DEFINER; not granted to request roles.';

-- ---------------------------------------------------------------- 2. the Storage reader predicate
-- Storage looks an object up by name once per candidate row, and `object_ref` had no index.
create index source_versions_published_object_ref_idx
  on public.source_versions (object_ref)
  where state = 'published';

/**
 * May the caller read this Storage object as a cited source? Yes when a *published* version holds
 * exactly this key, its source is active, the caller is an active member of that version's
 * organisation, and the audience rule admits them. The organisation comes from the version row, never
 * from the caller, because Storage has no tenant scope to read. A superseded version is refused
 * (#296 sub-ruling a), and so is one still in review.
 */
create or replace function public.user_may_read_knowledge_object(p_object_name text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.source_versions v
      join public.knowledge_sources s
        on s.id = v.source_id and s.organisation_id = v.organisation_id
     where v.object_ref = p_object_name
       and v.state = 'published'
       and s.lifecycle_state = 'active'
       and public.is_active_member(v.organisation_id)
       and public.source_audience_allows(v.organisation_id, v.source_id)
  );
$$;

comment on function public.user_may_read_knowledge_object(text) is
  'Storage RLS predicate for readers (#296, ADR-0014): the key belongs to a published version of an active source that the caller may read now. Does not read current_organisation_id. EXECUTE is granted to authenticated because RLS evaluates it as the querying role; it answers only about the caller''s own access.';

revoke execute on function public.user_may_read_knowledge_object(text)
  from public, anon, authenticated, service_role;
grant execute on function public.user_may_read_knowledge_object(text) to authenticated;

-- ---------------------------------------------------------------- 3. the reader policy
-- Permissive, beside the uploader's `knowledge_objects_select`, which is not touched. SELECT only: the
-- insert and delete policies still admit nothing but the caller's own open upload session.
create policy knowledge_objects_reader_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'knowledge'
    and public.user_may_read_knowledge_object(name)
  );

-- ---------------------------------------------------------------- 4. cite_source_object_v1 (F24, FAQ-0011)
/**
 * The object behind a cited chunk, or no row. SECURITY INVOKER: the caller's RLS on chunks and versions
 * is the ceiling, and the Storage predicate narrows it to published. Every reason to withhold (unknown
 * chunk, another tenant's, another project's, revoked, superseded) gives the same empty result.
 * `o_object_ref` is for the server that streams the object; it must not reach a browser (FAQ-0031).
 * `o_media_type` is what capture detected from the bytes, null when the version was not an upload.
 */
create or replace function public.cite_source_object_v1(
  p_organisation_id uuid,
  p_chunk_id uuid
) returns table (o_source_version_id uuid, o_object_ref text, o_media_type text)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
declare
  -- Read before the first statement overwrites it (search_corpus_v1's and authorize_source_access_v1's shape).
  v_arrived_scope uuid := public.current_organisation_id();
begin
  perform public.set_tenant_scope(p_organisation_id);

  if v_arrived_scope is not null and v_arrived_scope <> p_organisation_id then
    raise exception 'cite_source_object_v1: this transaction is already scoped to another organization (§4.1, #163)'
      using errcode = '28000';
  end if;

  return query
    select v.id, v.object_ref, v.payload ->> 'media_type'
      from public.knowledge_chunks c
      join public.source_versions v
        on v.id = c.source_version_id and v.organisation_id = c.organisation_id
     where c.id = p_chunk_id
       and c.organisation_id = p_organisation_id
       and v.state = 'published'
       and public.user_may_read_knowledge_object(v.object_ref);
end;
$$;

comment on function public.cite_source_object_v1(uuid, uuid) is
  'F24 citation open, SQL half (#296, ADR-0014): the object key of the published version behind a chunk the caller may read now, or no row. p_organisation_id first; scope via set_tenant_scope (FAQ-0011). Null organisation: 22023; not an active member, or a transaction scoped elsewhere: 28000. Called on every open; the key stays on the server.';

revoke execute on function public.cite_source_object_v1(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.cite_source_object_v1(uuid, uuid) to authenticated;
