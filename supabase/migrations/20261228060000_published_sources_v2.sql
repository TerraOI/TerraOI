-- #865, T-205: the list of published documents also gives each document's id, because a revoke names the
-- document (revoke_source_v1) and not one version of it. v1's rows, order and checks do not change.
--
-- pgTAP: 199_published_sources.
begin;

create function public.list_published_sources_v2(p_organisation_id uuid, p_before uuid default null)
returns table (
  source_id uuid,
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
language sql volatile security definer set search_path = public, pg_temp as $$
  -- v1 sets the tenant scope and refuses a caller who may not review.
  select v.source_id, q.source_version_id, q.collection_name, q.project_name, q.kind, q.filename, q.published_at,
         q.excerpt, q.authority, q.authority_choices, q.has_more
    from public.list_published_sources_v1(p_organisation_id, p_before) with ordinality q
    join public.source_versions v on v.id = q.source_version_id and v.organisation_id = p_organisation_id
   order by q.ordinality;
$$;
comment on function public.list_published_sources_v2(uuid, uuid) is
  'list_published_sources_v1 plus source_id, which revoke_source_v1 takes (#865). The same refusals.';
revoke all on function public.list_published_sources_v2(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_published_sources_v2(uuid, uuid) to authenticated;

commit;
