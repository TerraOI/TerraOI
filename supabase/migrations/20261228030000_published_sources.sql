-- #708, T-217 PR-4: the published documents a reviewer may classify, so that the authority of one can change
-- without a new version. Amendment to ADR-0019. The write is set_source_authority_v1 (20261227050000).
--
-- pgTAP: 199_published_sources.
begin;

-- The read below walks this from the newest and stops at its page, so it checks access for few rows.
create index source_versions_published_newest_idx
  on public.source_versions (organisation_id, published_at desc, id desc)
  where state = 'published';

create function public.list_published_sources_v1(p_organisation_id uuid, p_before uuid default null)
returns table (
  source_version_id uuid,
  collection_name text,
  project_name text,
  kind text,
  filename text,
  published_at timestamptz,
  excerpt text,
  authority text,
  authority_choices text[],
  has_more boolean
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  c_max_rows constant int := 50;
  v_organisation uuid;
  v_user uuid;
  v_before timestamptz;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;

  if p_before is not null then
    -- The place in the list, whether or not that version is still published. An unknown id gives an empty page.
    select v.published_at into v_before
      from public.source_versions v
     where v.id = p_before and v.organisation_id = v_organisation;
    if v_before is null then
      return;
    end if;
  end if;

  return query
    with page as (
      select v.id, v.uploaded_by, v.payload, v.published_at, v.authority,
             s.kind, c.name as collection_name, c.service_key, c.review_independent, p.name as project_name
        from public.source_versions v
        join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id
        join public.knowledge_collections c on c.id = v.collection_id and c.organisation_id = v.organisation_id
        left join public.projects p on p.id = c.project_id and p.organisation_id = c.organisation_id
       where v.organisation_id = v_organisation
         and v.state = 'published'
         and (p_before is null or (v.published_at, v.id) < (v_before, p_before))
         -- Active source, active membership, project and source bindings (T-214).
         and public.source_version_is_readable(v.id)
         and public.collection_is_readable(c.id)
         and public.user_in_collection_audience(c.id)
       order by v.published_at desc, v.id desc
       limit c_max_rows + 1
    ),
    numbered as (
      select g.*, row_number() over (order by g.published_at desc, g.id desc) as row_no, count(*) over () as found
        from page g
    )
    select n.id, n.collection_name, n.project_name, n.kind,
           -- The uploader's own label (AGENTS.md §4.8): data to show, never to act on.
           nullif(n.payload ->> 'filename', ''),
           n.published_at,
           -- A note has no file name, so its first words tell it from the next one.
           (select left(k.body_text, 200) from public.knowledge_chunks k
             where k.organisation_id = v_organisation and k.source_version_id = n.id
             order by k.chunk_index limit 1),
           n.authority,
           public.source_authority_choices(n.kind, n.service_key, n.uploaded_by = v_user, n.review_independent),
           n.found > c_max_rows
      from numbered n
     where n.row_no <= c_max_rows
     order by n.row_no;
end;
$$;
comment on function public.list_published_sources_v1(uuid, uuid) is
  'Published versions the caller can read and may review, newest first, 50 at a time after p_before, with authority and the values the caller may set (#708). 42501 for a caller who may not review; 28000 for scope or membership.';
revoke all on function public.list_published_sources_v1(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_published_sources_v1(uuid, uuid) to authenticated;

commit;
