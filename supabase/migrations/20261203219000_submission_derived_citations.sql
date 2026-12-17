-- T-302, FAQ-0025 (owner ruling 2026-12-03, backlog D-49): server-derived citations for "Save as
-- knowledge". Follows 20261203216000_submission_audience_containment.sql (FAQ-0018, #337).
--
-- The cited source versions of a saved `answer` or `correction` are no longer taken from the client.
-- The submit must name `p_agent_run_id`, and that run must
--   - exist in the scoped organisation,
--   - have `requested_by` = the caller, and
--   - have status `answered` or `partial`;
-- otherwise it is refused with 22023, the SQLSTATE the RPC already uses for a bad input. The cited
-- set is then the distinct non-null `source_version_id` of that run's `agent_run_evidence`, which the
-- server wrote from the cited source rows at delivery (chat_complete_run_v1, §6.2). A client-sent id
-- outside that set is 22023. The derived set, not the client's list, feeds the readability check,
-- the class rule, FAQ-0018 containment and the stored `cited_source_version_ids`. A `note` with no
-- run keeps the client's citations: it is the employee's own words, and no evidence exists to derive
-- from. A `note` that names a run is held to that run exactly as an answer is (the same run rule,
-- the same derived set), because the read has no kind and derives from any run it is given; a note
-- could otherwise send the same run and a shorter list to get past the read's decision (087 tests
-- 77-81). Before this, a note's run id was unchecked provenance.
--
-- Order of refusals, the same in the submit and the read so that they agree (087 test 47):
--   28000 scope or membership
--   22023 kind / text / context class (submit only: the read takes none of them)
--   22023 no run for an answer or correction (submit only: the read has no kind; a read without a
--         run is a note's read), a run (named by any kind) that is not the caller's answered or
--         partial run in this organisation
--   42501 a version in the run's evidence the caller can no longer read (F24, F14, T-214)
--   22023 a client id outside the run's evidence
--   42501 target collection not readable (submit only), then a cited version not readable (note)
--   23514 class, then containment (DETAIL sources_span_projects | audience_wider_than_sources)
--
-- The read stays SECURITY INVOKER. It reads the run and its evidence through the caller's RLS
-- (agent_runs_requester_scoped_read, agent_run_evidence_owner_scoped_read), and that evidence policy
-- hides rows whose version the caller can no longer read. So the read cannot see the evidence the
-- submit refuses on; it asks T-104's `chat_get_run_v1` instead, whose `withheld` is true exactly when
-- some evidence version of the run fails `source_version_is_readable` for the caller. That is the
-- submit's 42501 check over the same rows, so the two still agree.
--
-- `knowledge_submission_audiences_v1` gains `p_agent_run_id`, so its signature changes: the old
-- (uuid, uuid[]) is dropped by full signature (two overloads would leave PostgREST guessing), the new
-- one is revoked by full signature and granted to authenticated, and 001's allow-list row moves with
-- it (FAQ-0010). `submit_employee_knowledge_v1` keeps its signature, language, volatility, SECURITY
-- DEFINER and search_path. FAQ-0011: p_organisation_id first, scope established inside.

-- ---------------------------------------------------------------- submit_employee_knowledge_v1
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
  v_cited_ids uuid[];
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

  -- FAQ-0025: an answer or a correction cites what its run's evidence cites, nothing else. A
  -- submit that names a run derives from it whatever its kind, as the read (which has no kind)
  -- does; only a note with no run keeps the client's list.
  if p_kind in ('answer', 'correction') and p_agent_run_id is null then
    raise exception 'an answer or correction must name the run it came from (FAQ-0025)'
      using errcode = '22023';
  end if;
  if p_agent_run_id is not null then
    if not exists (
      select 1
        from public.agent_runs r
       where r.id = p_agent_run_id
         and r.organisation_id = v_organisation
         and r.requested_by = v_user
         and r.status in ('answered', 'partial')
    ) then
      raise exception 'the named run is not an answered run of this caller (FAQ-0025)'
        using errcode = '22023';
    end if;

    select coalesce(array_agg(distinct e.source_version_id order by e.source_version_id), '{}'::uuid[])
      into v_cited_ids
      from public.agent_run_evidence e
     where e.run_id = p_agent_run_id
       and e.organisation_id = v_organisation
       and e.source_version_id is not null;

    if exists (select 1 from unnest(v_cited_ids) as x(id)
                where not public.source_version_is_readable(x.id)) then
      raise exception 'a cited source version is not readable' using errcode = '42501';
    end if;
    if exists (select 1 from unnest(coalesce(p_cited_source_version_ids, '{}'::uuid[])) as x(id)
                where x.id is null or not (x.id = any (v_cited_ids))) then
      raise exception 'a cited source version is not in the named run''s evidence (FAQ-0025)'
        using errcode = '22023';
    end if;
  else
    v_cited_ids := coalesce(p_cited_source_version_ids, '{}'::uuid[]);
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

  foreach v_cited in array v_cited_ids loop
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

  -- Target collection must clear the inherited class (§6.2): never land higher-class text in a
  -- lower-class corpus.
  if public.data_class_rank(v_collection.data_class) < v_max_rank then
    raise exception 'collection does not clear the submission data class' using errcode = '23514';
  end if;

  -- FAQ-0018 containment over the cited set above (unchanged from 20261203216000 apart from reading
  -- v_cited_ids). Every cited version was checked readable above, so each row below exists.
  -- `projects` is null for a tenant-wide source, else the projects whose members it admits.
  with cited as (
    select distinct x.id
      from unnest(v_cited_ids) as x(id)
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
    v_cited_ids, 'submitted', p_review_by
  )
  returning id into v_id;

  return v_id;
end;
$$;

comment on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz) is
  'F15: create a knowledge_submissions row. An answer or correction must name the caller''s own answered or partial run in this organisation (22023 otherwise), and its cited set is that run''s evidence; a client id outside it is 22023 (FAQ-0025). A note that names a run is held to the same rule; a note with no run keeps the client''s citations. Class is max(context, cited versions); collection must clear it. Audience (the collection''s project, or tenant-wide) must be contained in every cited source''s audience (FAQ-0018): 23514 with DETAIL sources_span_projects or audience_wider_than_sources. No knowledge.write required (#39).';

-- ---------------------------------------------------------------- knowledge_submission_audiences_v1
drop function public.knowledge_submission_audiences_v1(uuid, uuid[]);

/**
 * The form's audience list (FAQ-0018): one row per collection the caller may submit into, with the
 * server's containment decision for the cited set. With a run (an answer or correction) the cited set
 * is the run's evidence, exactly as the submit derives it (FAQ-0025); without one (a note) it is the
 * client's list. The UI renders `allowed` and `refused_reason`; it never computes them. SECURITY
 * INVOKER: every row comes through the caller's RLS. A cited version the caller cannot read refuses
 * the whole read (42501), as submit does, so the answer never depends on evidence the caller cannot
 * see.
 */
create function public.knowledge_submission_audiences_v1(
  p_organisation_id uuid,
  p_cited_source_version_ids uuid[] default '{}'::uuid[],
  p_agent_run_id uuid default null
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
  v_cited_ids uuid[];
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

  if p_agent_run_id is not null then
    -- FAQ-0025, the same run rule as submit. agent_runs RLS already limits this to the caller's own
    -- runs in the scoped organisation; the predicates are repeated so the rule reads here.
    if not exists (
      select 1
        from public.agent_runs r
       where r.id = p_agent_run_id
         and r.organisation_id = v_organisation
         and r.requested_by = auth.uid()
         and r.status in ('answered', 'partial')
    ) then
      raise exception 'the named run is not an answered run of this caller (FAQ-0025)'
        using errcode = '22023';
    end if;
    -- The evidence policy hides rows whose version the caller can no longer read, so ask the run
    -- read (T-104, granted to authenticated) whether any is hidden: the submit's 42501 check over
    -- the same rows. A missing flag is treated as withheld.
    if coalesce((public.chat_get_run_v1(v_organisation, p_agent_run_id) ->> 'withheld')::boolean, true) then
      raise exception 'a cited source version is not readable' using errcode = '42501';
    end if;

    select coalesce(array_agg(distinct e.source_version_id order by e.source_version_id), '{}'::uuid[])
      into v_cited_ids
      from public.agent_run_evidence e
     where e.run_id = p_agent_run_id
       and e.organisation_id = v_organisation
       and e.source_version_id is not null;

    if exists (select 1 from unnest(coalesce(p_cited_source_version_ids, '{}'::uuid[])) as x(id)
                where x.id is null or not (x.id = any (v_cited_ids))) then
      raise exception 'a cited source version is not in the named run''s evidence (FAQ-0025)'
        using errcode = '22023';
    end if;
  else
    v_cited_ids := coalesce(p_cited_source_version_ids, '{}'::uuid[]);
  end if;

  foreach v_cited in array v_cited_ids loop
    if v_cited is null or not public.source_version_is_readable(v_cited) then
      raise exception 'a cited source version is not readable' using errcode = '42501';
    end if;
  end loop;

  -- Same decision as submit_employee_knowledge_v1 (keep the two in step; 087 test 47).
  with cited as (
    select distinct x.id
      from unnest(v_cited_ids) as x(id)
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

comment on function public.knowledge_submission_audiences_v1(uuid, uuid[], uuid) is
  'FAQ-0018 form read: per collection the caller may submit into, whether its audience (project_id, null = tenant-wide) is contained in every cited source''s audience. With p_agent_run_id the cited set is that run''s evidence, under the same run rule as submit_employee_knowledge_v1 (FAQ-0025: 22023 for a run that is not the caller''s answered or partial run, or a client id outside its evidence); without it, the client''s list (a note). refused_reason is null, sources_span_projects or audience_wider_than_sources (the same codes submit puts in DETAIL). SECURITY INVOKER; an unreadable cited version is 42501, scope/membership 28000.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz)
  to authenticated;

revoke all on function public.knowledge_submission_audiences_v1(uuid, uuid[], uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.knowledge_submission_audiences_v1(uuid, uuid[], uuid)
  to authenticated;
