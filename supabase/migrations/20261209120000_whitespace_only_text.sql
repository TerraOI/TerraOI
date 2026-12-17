-- T-302b follow-up, #443: whitespace-only text passes the not-empty checks.
-- Follows 20261203223000_submission_run_class_floor.sql and 20261203224000_chat_feedback.sql.
--
-- btrim(text) with one argument strips spaces only. So `char_length(btrim(p_proposed_text)) < 1` in
-- submit_employee_knowledge_v1 let a note made only of tabs or newlines through and stored it, and
-- `nullif(btrim(coalesce(p_correction_text, '')), '')` in rate_answer_v1 kept such a correction as
-- text instead of null.
--
-- Both now trim the ASCII whitespace set: space, tab (9), newline (10), vertical tab (11), form feed
-- (12) and carriage return (13). Vertical tab is written chr(11) because an E'' string has no \v
-- escape. Only that expression changes in each function; every other statement is the body on main,
-- statement for statement. Signatures, language, volatility, SECURITY DEFINER and search_path are
-- unchanged, so database.types.ts and the 001 allow-list are unchanged, and each function keeps its
-- comment. The revokes and grants are restated by full signature (FAQ-0010).
-- pgTAP: 085 tests 34-40 (rate_answer_v1), 087 tests 89-93 (submit_employee_knowledge_v1).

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
  v_run_class text;
  v_run_rank int;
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
  -- #443: trim all ASCII whitespace, not only spaces (see the header).
  if p_proposed_text is null or char_length(btrim(p_proposed_text, E' \t\n\r\f' || chr(11))) < 1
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

  -- D-62 (owner ruling 2026-12-03 on #349): a save never lands below the class of the run it names.
  -- agent_runs.data_class is computed at delivery from the run's dependencies (chat_complete_run_v1:
  -- greatest of the cited sources, the declared class and the starting class), never from this
  -- caller, so it is the floor; the client-sent context class can only raise it. Compared by rank,
  -- not as text: greatest() over the class names would order them alphabetically. The run was
  -- checked above to be the caller's answered or partial run in this organisation, and its class
  -- column is CHECKed valid, so a null rank cannot occur; it is refused rather than skipped.
  if p_agent_run_id is not null then
    select r.data_class into v_run_class
      from public.agent_runs r
     where r.id = p_agent_run_id
       and r.organisation_id = v_organisation;
    v_run_rank := public.data_class_rank(v_run_class);
    if v_run_rank is null then
      raise exception 'the named run has no valid data class' using errcode = '22023';
    end if;
    if v_run_rank > v_max_rank then
      v_max_rank := v_run_rank;
      v_class := v_run_class;
    end if;
  end if;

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

-- ---------------------------------------------------------------- rate_answer_v1
create or replace function public.rate_answer_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_kind text,
  p_correction_text text default null
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_user uuid;
  v_run public.agent_runs%rowtype;
  -- #443: trim all ASCII whitespace, not only spaces (see the header).
  v_text text := nullif(btrim(coalesce(p_correction_text, ''), E' \t\n\r\f' || chr(11)), '');
  v_id uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  v_user := auth.uid();
  if p_kind is null or p_kind not in ('useful', 'incorrect', 'suggest_correction') then
    raise exception 'kind must be useful, incorrect or suggest_correction' using errcode = '22023';
  end if;
  if p_kind = 'suggest_correction' then
    if v_text is null or char_length(v_text) > 4000 then
      raise exception 'a suggested correction needs 1-4000 characters of text' using errcode = '22023';
    end if;
  elsif v_text is not null then
    raise exception 'only a suggested correction carries text' using errcode = '22023';
  end if;

  select * into v_run
    from public.agent_runs r
   where r.id = p_run_id
     and r.organisation_id = v_org;
  -- Someone else's run, another tenant's run and no run at all are the same refusal.
  if not found or v_run.requested_by <> v_user then
    raise exception 'not permitted to rate this answer' using errcode = '42501';
  end if;
  if v_run.status = 'running' then
    raise exception 'the answer has not been delivered yet' using errcode = '22023';
  end if;

  insert into public.chat_feedback (organisation_id, run_id, user_id, kind, correction_text, data_class)
  values (v_org, p_run_id, v_user, p_kind, v_text, v_run.data_class)
  on conflict (run_id, user_id) do update
     set kind = excluded.kind,
         correction_text = excluded.correction_text,
         data_class = excluded.data_class,
         updated_at = now()
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz)
  to authenticated;
revoke all on function public.rate_answer_v1(uuid, uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.rate_answer_v1(uuid, uuid, text, text) to authenticated;
