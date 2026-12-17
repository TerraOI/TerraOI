-- T-302 server half of FAQ-0018: audience containment for "Save as knowledge" (F15, plan §6.2).
--
-- An audience is tenant-wide or one project: the target collection's `project_id` (null = tenant-wide),
-- which `submit_employee_knowledge_v1` already copies onto the submission. A cited source's audience
-- comes from stored rows only (source_versions -> knowledge_sources -> knowledge_collections, plus
-- T-214's `source_acl_bindings`), the same shape `source_audience_allows` reads:
--   - a source in a project collection is scoped to that project (bindings never widen it);
--   - a source in a tenant-wide collection with bindings is scoped to its bound projects;
--   - a source in a tenant-wide collection without bindings is tenant-wide.
-- Containment (FAQ-0018): tenant-wide is allowed only if every cited source is tenant-wide; project P
-- only if every project-scoped cited source admits P; if no project admits all of them (sources from
-- two different projects) no audience is allowed. The class rule is unchanged (§6.2: the stored class
-- is the highest of the answer's dependencies, and the collection must clear it).
--
-- Refusals (both SQLSTATE 23514, a rule violation like the class refusal; DETAIL carries the reason
-- code, which is the same closed set the read returns in `refused_reason`):
--   sources_span_projects        no single project admits every project-scoped cited source
--   audience_wider_than_sources  the chosen audience is not contained in a cited source's audience
--
-- The decision is written twice on purpose: once inside the SECURITY DEFINER submit and once in the
-- SECURITY INVOKER read, which sees the same rows through the caller's RLS. Bindings are filtered by
-- the predicate of `source_acl_bindings_scoped_read` in both, so the two answer identically for every
-- collection the caller can read. 087 tests 47 pins that agreement case by case: change both or neither.
--
-- #60 / FAQ-0010: full-signature revokes, grant to authenticated only, 001 allow-list row in this PR.
-- FAQ-0011: p_organisation_id first, scope established inside.

-- ---------------------------------------------------------------- submit_employee_knowledge_v1
-- Same signature, language, volatility, SECURITY DEFINER and search_path as
-- 20261126120000_knowledge_submissions.sql; the only change is the containment block before insert.
create or replace function public.submit_employee_knowledge_v1(
  p_organisation_id uuid,
  p_collection_id uuid,
  p_kind text,
  p_proposed_text text,
  p_context_data_class text,
  p_cited_source_version_ids uuid[] default '{}'::uuid[],
  p_agent_run_id uuid default null,
  p_review_by timestamptz default null
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_collection public.knowledge_collections%rowtype;
  v_cited uuid;
  v_version public.source_versions%rowtype;
  v_rank int;
  v_max_rank int;
  v_class text;
  v_scoped int;
  v_common uuid[];
  v_id uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if p_kind is null or p_kind not in ('note', 'answer', 'correction') then
    raise exception 'kind must be note, answer or correction' using errcode = '22023';
  end if;
  if p_proposed_text is null or char_length(btrim(p_proposed_text)) < 1
     or char_length(p_proposed_text) > 200000 then
    raise exception 'proposed text is required' using errcode = '22023';
  end if;
  if p_context_data_class is null or not public.data_class_is_valid(p_context_data_class)
     or not public.data_class_is_ingestible_in_m1(p_context_data_class) then
    raise exception 'context data class is invalid' using errcode = '22023';
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = p_collection_id
     and organisation_id = v_organisation;
  if not found or not public.collection_is_readable(v_collection.id) then
    raise exception 'collection is not readable' using errcode = '42501';
  end if;

  v_max_rank := public.data_class_rank(p_context_data_class);
  v_class := p_context_data_class;

  if p_cited_source_version_ids is not null then
    foreach v_cited in array p_cited_source_version_ids loop
      select * into v_version
        from public.source_versions
       where id = v_cited
         and organisation_id = v_organisation;
      if not found or not public.source_version_is_readable(v_cited) then
        raise exception 'a cited source version is not readable' using errcode = '42501';
      end if;
      v_rank := public.data_class_rank(v_version.data_class);
      if v_rank > v_max_rank then
        v_max_rank := v_rank;
        v_class := v_version.data_class;
      end if;
    end loop;
  end if;

  -- Target collection must clear the inherited class (§6.2): never land higher-class text in a
  -- lower-class corpus.
  if public.data_class_rank(v_collection.data_class) < v_max_rank then
    raise exception 'collection does not clear the submission data class' using errcode = '23514';
  end if;

  -- FAQ-0018 containment. Every cited version was checked readable above, so each row below exists.
  -- `projects` is null for a tenant-wide source, else the projects whose members it admits.
  with cited as (
    select distinct x.id
      from unnest(coalesce(p_cited_source_version_ids, '{}'::uuid[])) as x(id)
  ),
  audience as (
    select s.id as source_id,
           case
             when c.project_id is not null then array[c.project_id]
             when exists (select 1 from public.source_acl_bindings b0
                           where b0.source_id = s.id and b0.organisation_id = s.organisation_id)
               then coalesce((
                 select array_agg(b.project_id order by b.project_id)
                   from public.source_acl_bindings b
                   join public.projects p
                     on p.id = b.project_id and p.organisation_id = b.organisation_id
                  where b.source_id = s.id
                    and b.organisation_id = s.organisation_id
                    and (p.visibility = 'organisation' or public.is_project_member(p.id))
               ), '{}'::uuid[])
             else null
           end as projects
      from cited
      join public.source_versions sv
        on sv.id = cited.id and sv.organisation_id = v_organisation
      join public.knowledge_sources s
        on s.id = sv.source_id and s.organisation_id = sv.organisation_id
      join public.knowledge_collections c
        on c.id = s.collection_id and c.organisation_id = s.organisation_id
  ),
  scoped as (
    select distinct source_id, projects from audience where projects is not null
  )
  select (select count(*)::int from scoped),
         (select array_agg(pid)
            from (select pid
                    from scoped, unnest(scoped.projects) as u(pid)
                   group by pid
                  having count(distinct scoped.source_id) = (select count(*) from scoped)) common)
    into v_scoped, v_common;

  if v_scoped > 0 then
    if v_common is null then
      raise exception 'the cited sources belong to different projects, so no audience can hold this answer (FAQ-0018)'
        using errcode = '23514', detail = 'sources_span_projects';
    end if;
    if v_collection.project_id is null or not (v_collection.project_id = any (v_common)) then
      raise exception 'the chosen audience is wider than the cited sources allow (FAQ-0018)'
        using errcode = '23514', detail = 'audience_wider_than_sources';
    end if;
  end if;

  insert into public.knowledge_submissions (
    organisation_id, collection_id, project_id, author_user_id, kind, proposed_text,
    data_class, agent_run_id, cited_source_version_ids, state, review_by
  ) values (
    v_organisation, v_collection.id, v_collection.project_id, v_user, p_kind,
    p_proposed_text, v_class, p_agent_run_id,
    coalesce(p_cited_source_version_ids, '{}'::uuid[]), 'submitted', p_review_by
  )
  returning id into v_id;

  return v_id;
end;
$$;

comment on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz) is
  'F15: create a knowledge_submissions row. Class is max(context, cited versions); collection must clear it. Audience (the collection''s project, or tenant-wide) must be contained in every cited source''s audience (FAQ-0018): 23514 with DETAIL sources_span_projects or audience_wider_than_sources. No knowledge.write required (#39).';

-- ---------------------------------------------------------------- knowledge_submission_audiences_v1
/**
 * The form's audience list (FAQ-0018): one row per collection the caller may submit into, with the
 * server's containment decision for the given cited versions. The UI renders `allowed` and
 * `refused_reason`; it never computes them. SECURITY INVOKER: every row comes through the caller's
 * RLS. A cited version the caller cannot read refuses the whole read (42501), as submit does, so the
 * answer never depends on evidence the caller cannot see.
 */
create or replace function public.knowledge_submission_audiences_v1(
  p_organisation_id uuid,
  p_cited_source_version_ids uuid[] default '{}'::uuid[]
) returns table (
  collection_id uuid,
  collection_name text,
  project_id uuid,
  allowed boolean,
  refused_reason text
)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_cited uuid;
  v_scoped int;
  v_common uuid[];
begin
  -- Same opening as the submit it serves: scope first, then active membership (28000).
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  if auth.uid() is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;

  if p_cited_source_version_ids is not null then
    foreach v_cited in array p_cited_source_version_ids loop
      if v_cited is null or not public.source_version_is_readable(v_cited) then
        raise exception 'a cited source version is not readable' using errcode = '42501';
      end if;
    end loop;
  end if;

  -- Same decision as submit_employee_knowledge_v1 (keep the two in step; 087 test 47).
  with cited as (
    select distinct x.id
      from unnest(coalesce(p_cited_source_version_ids, '{}'::uuid[])) as x(id)
  ),
  audience as (
    select s.id as source_id,
           case
             when c.project_id is not null then array[c.project_id]
             when exists (select 1 from public.source_acl_bindings b0
                           where b0.source_id = s.id and b0.organisation_id = s.organisation_id)
               then coalesce((
                 select array_agg(b.project_id order by b.project_id)
                   from public.source_acl_bindings b
                   join public.projects p
                     on p.id = b.project_id and p.organisation_id = b.organisation_id
                  where b.source_id = s.id
                    and b.organisation_id = s.organisation_id
                    and (p.visibility = 'organisation' or public.is_project_member(p.id))
               ), '{}'::uuid[])
             else null
           end as projects
      from cited
      join public.source_versions sv
        on sv.id = cited.id and sv.organisation_id = v_organisation
      join public.knowledge_sources s
        on s.id = sv.source_id and s.organisation_id = sv.organisation_id
      join public.knowledge_collections c
        on c.id = s.collection_id and c.organisation_id = s.organisation_id
  ),
  scoped as (
    select distinct a.source_id, a.projects from audience a where a.projects is not null
  )
  select (select count(*)::int from scoped),
         (select array_agg(pid)
            from (select pid
                    from scoped, unnest(scoped.projects) as u(pid)
                   group by pid
                  having count(distinct scoped.source_id) = (select count(*) from scoped)) common)
    into v_scoped, v_common;

  return query
    select c.id,
           c.name,
           c.project_id,
           d.reason is null,
           d.reason
      from public.knowledge_collections c
      cross join lateral (
        select case
          when v_scoped = 0 then null
          when v_common is null then 'sources_span_projects'
          when c.project_id is null or not (c.project_id = any (v_common)) then 'audience_wider_than_sources'
          else null
        end as reason
      ) d
     where c.organisation_id = v_organisation
       and public.collection_is_readable(c.id)
     order by c.project_id nulls first, c.name, c.id;
end;
$$;

comment on function public.knowledge_submission_audiences_v1(uuid, uuid[]) is
  'FAQ-0018 form read: per collection the caller may submit into, whether its audience (project_id, null = tenant-wide) is contained in every cited source''s audience. refused_reason is null, sources_span_projects or audience_wider_than_sources (the same codes submit_employee_knowledge_v1 puts in DETAIL). SECURITY INVOKER; an unreadable cited version is 42501, scope/membership 28000.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz)
  to authenticated;

revoke all on function public.knowledge_submission_audiences_v1(uuid, uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.knowledge_submission_audiences_v1(uuid, uuid[])
  to authenticated;
