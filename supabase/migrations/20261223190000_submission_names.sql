-- #824 (ADR-0021): names for the knowledge submission list. The list read of ADR-0017 returns ids.
-- This read names the author and the project, and gives a cited source version its title, only when
-- the caller may read that source.
--
-- knowledge_submission_names_v1 is SECURITY INVOKER. The rows are exactly the rows of
-- list_knowledge_submissions_v1 for the same caller and scope. Projects and source versions are read
-- under the caller's RLS.
--
-- profiles_read_own lets a member read only their own profile, so the author's display name comes from
-- submission_author_name, a SECURITY DEFINER helper that returns only that one display name, and only
-- to a reviewer of that open submission by someone else. It never returns an email. No policy changes.
--
-- A cited version the caller may not read returns its id and nothing else.
-- No table, policy or merged function changes. Covered by 125_submission_names.test.sql.

/**
 * The display name of the author of one open submission the caller may review (#824, ADR-0021).
 * Null for every other case, including another tenant and another project. Never an email.
 */
create function public.submission_author_name(p_submission_id uuid)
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
     and public.user_may_review_knowledge(s.organisation_id);
$$;

comment on function public.submission_author_name(uuid) is
  'ADR-0021 (#824): the author''s display name for an open submission by someone else that the caller may review, in the transaction''s tenant. Null otherwise. Never an email. SECURITY DEFINER because profiles_read_own admits only the caller''s own profile.';

revoke all on function public.submission_author_name(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.submission_author_name(uuid) to authenticated;

create function public.knowledge_submission_names_v1(
  p_organisation_id uuid,
  p_scope text
) returns table (
  submission_id uuid,
  author_name text,
  project_name text,
  cited_sources jsonb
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
  if p_scope is null or p_scope not in ('own', 'review') then
    raise exception 'scope must be own or review' using errcode = '22023';
  end if;

  return query
    select l.id,
           case when p_scope = 'review' then public.submission_author_name(l.id) end,
           p.name,
           coalesce((
             select jsonb_agg(
                      case
                        when v.id is not null then
                          jsonb_build_object(
                            'source_version_id', cited.id,
                            'readable', true,
                            'source_title', left(case
                              when jsonb_typeof(v.payload -> 'filename') = 'string'
                                   and btrim(v.payload ->> 'filename') <> ''
                                then btrim(v.payload ->> 'filename')
                              when s.kind = 'form_submission'
                                   and jsonb_typeof(v.payload -> 'name') = 'string'
                                   and btrim(v.payload ->> 'name') <> ''
                                then btrim(v.payload ->> 'name')
                            end, 200),
                            'source_kind', s.kind,
                            'version_number', v.version_number
                          )
                        else
                          jsonb_build_object(
                            'source_version_id', cited.id,
                            'readable', false,
                            'source_title', null,
                            'source_kind', null,
                            'version_number', null
                          )
                      end
                      order by cited.ord)
               from (
                 select u.id, min(u.ord) as ord
                   from unnest(l.cited_source_version_ids) with ordinality as u(id, ord)
                  where u.id is not null
                  group by u.id
               ) as cited
               left join public.source_versions v
                 on v.id = cited.id
                and v.organisation_id = v_organisation
                and public.source_version_is_readable(v.id)
               left join public.knowledge_sources s
                 on s.id = v.source_id
                and s.organisation_id = v.organisation_id
           ), '[]'::jsonb)
      from public.list_knowledge_submissions_v1(p_organisation_id, p_scope) with ordinality as l
      left join public.projects p
        on p.id = l.project_id
       and p.organisation_id = v_organisation
     order by l.ordinality;
end;
$$;

comment on function public.knowledge_submission_names_v1(uuid, text) is
  'F15 names read (#824, ADR-0021). The rows of list_knowledge_submissions_v1 for the same caller and scope. author_name only in review. project_name only when the caller may read the project. A cited version''s title only when the caller may read that version. SECURITY INVOKER; scope or membership 28000, unknown scope 22023.';

revoke all on function public.knowledge_submission_names_v1(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.knowledge_submission_names_v1(uuid, text) to authenticated;
