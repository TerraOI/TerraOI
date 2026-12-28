-- T-315 (ADR-0018 section 6, point 3): which published version holds a file with this hash?
--
-- scripts/load-eval-drafts.mjs puts the committed eval drafts into eval_cases. A draft names its document only by a
-- SYNTH-* label, and the manifests pin each document's SHA-256. This returns the version id that belongs in the case.
--
-- SECURITY INVOKER: row security applies, and source_version_is_readable adds the source's audience (T-214). A file
-- the caller may not read looks like one that was never loaded.
-- pgTAP: 210_find_versions_by_hash.

create function public.find_published_versions_by_hash_v1(
  p_organisation_id uuid,
  p_content_hashes text[]
) returns table (
  content_hash text,
  source_version_id uuid
)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_organisation uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  if auth.uid() is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  -- The same right as create_eval_case_draft_v1, its only use.
  if not public.member_has_evals_review(v_organisation, 'write') then
    raise exception 'not permitted to draft eval cases' using errcode = '42501';
  end if;
  if p_content_hashes is null or cardinality(p_content_hashes) > 200 then
    raise exception 'give at most 200 content hashes' using errcode = '22023';
  end if;

  return query
    select v.content_hash, v.id
      from public.source_versions v
     where v.organisation_id = v_organisation
       and v.content_hash = any (p_content_hashes)
       and v.state = 'published'
       and public.source_version_is_readable(v.id)
     order by v.content_hash, v.id;
end;
$$;

comment on function public.find_published_versions_by_hash_v1(uuid, text[]) is
  'T-315: published source versions the caller may read, by SHA-256 of the file. For the eval draft loader; needs evals.review write.';

revoke all on function public.find_published_versions_by_hash_v1(uuid, text[]) from public, anon, authenticated, service_role;
grant execute on function public.find_published_versions_by_hash_v1(uuid, text[]) to authenticated;
