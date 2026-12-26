-- T-302b / #953: a knowledge submission stores each cited source once and cites at most 64 different sources.
--
-- The reviewer policy checks every different source of every open submission each time the review queue is read
-- (cited_sources_are_readable, 20261224130000). The request contract allows 64 cited ids, but a member can call
-- this function directly, and it stored a list of any length.
--
-- submit_employee_knowledge_v1 is the body of 20261223210000 with two changes:
--   * a submission that names no run stores the caller's list without repeats, in the order first sent;
--   * more than 64 different sources are refused (22023), for a run's sources too. A run cites only passages of
--     one search, and a search returns at most 25, so no answer from the chat is refused.
-- The retry lookup (ADR-0020) stays first and its digest already ignores repeats and order, so a retry of a
-- save stored before this change still returns that submission. Stored submissions are not changed.
-- Covered by 167_citation_limit.

create or replace function public.submit_employee_knowledge_v1(
  p_organisation_id uuid,
  p_collection_id uuid,
  p_kind text,
  p_proposed_text text,
  p_context_data_class text,
  p_cited_source_version_ids uuid[] default '{}'::uuid[],
  p_agent_run_id uuid default null,
  p_review_by timestamptz default null,
  p_retry_id uuid default null
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_collection public.knowledge_collections%rowtype;
  v_cited_ids uuid[];
  v_cited uuid;
  v_class text;
  v_scoped int;
  v_common uuid[];
  v_id uuid;
  v_digest text;
  v_existing public.knowledge_submissions%rowtype;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;

  -- #835 / ADR-0020: a retry of a save already stored under this organisation, author and retry id
  -- returns that submission. Looked up after membership and before the audience checks, so a retry
  -- still finds its own stored save if the audience changed in between. A different save under the
  -- same retry id is refused and nothing is overwritten.
  if p_retry_id is not null then
    v_digest := encode(extensions.digest(convert_to(jsonb_build_array(
      p_collection_id,
      p_kind,
      p_proposed_text,
      p_context_data_class,
      (select coalesce(jsonb_agg(c.id order by c.id), '[]'::jsonb)
         from (select distinct u.id from unnest(coalesce(p_cited_source_version_ids, '{}'::uuid[])) as u(id)) c),
      p_agent_run_id,
      extract(epoch from p_review_by)
    )::text, 'utf8'), 'sha256'), 'hex');
    select * into v_existing
      from public.knowledge_submissions s
     where s.organisation_id = v_organisation
       and s.author_user_id = v_user
       and s.retry_id = p_retry_id;
    if found then
      if v_existing.retry_request_digest is distinct from v_digest then
        raise exception 'this retry id was already used for a different save'
          using errcode = '22023', detail = 'retry_id_reused';
      end if;
      return v_existing.id;
    end if;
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
    select coalesce(array_agg(c.id order by c.first_sent), '{}'::uuid[])
      into v_cited_ids
      from (select u.id, min(u.ord) as first_sent
              from unnest(p_cited_source_version_ids) with ordinality as u(id, ord)
             group by u.id) c;
  end if;

  if cardinality(v_cited_ids) > 64 then
    raise exception 'a submission may cite at most 64 different sources (#953)' using errcode = '22023';
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = p_collection_id
     and organisation_id = v_organisation;
  if not found or not public.collection_is_readable(v_collection.id) then
    raise exception 'collection is not readable' using errcode = '42501';
  end if;

  foreach v_cited in array v_cited_ids loop
    if v_cited is null or not public.source_version_is_readable(v_cited) then
      raise exception 'a cited source version is not readable' using errcode = '42501';
    end if;
  end loop;

  -- §6.2 and D-62: the highest of the context class, the named run's stored class and the cited
  -- versions' classes. The audience read asks the same function.
  v_class := public.submission_data_class(p_context_data_class, p_agent_run_id, v_cited_ids);
  if v_class is null then
    raise exception 'the submission data class could not be established' using errcode = '22023';
  end if;

  -- Target collection must clear the inherited class (§6.2): never land higher-class text in a
  -- lower-class corpus.
  if public.data_class_rank(v_collection.data_class) < public.data_class_rank(v_class) then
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
    data_class, agent_run_id, cited_source_version_ids, state, review_by,
    retry_id, retry_request_digest
  ) values (
    v_organisation, v_collection.id, v_collection.project_id, v_user, p_kind,
    p_proposed_text, v_class, p_agent_run_id,
    v_cited_ids, 'submitted', p_review_by,
    p_retry_id, v_digest
  )
  on conflict (organisation_id, author_user_id, retry_id) where retry_id is not null
  do nothing
  returning id into v_id;

  if v_id is null then
    -- A concurrent save with the same retry id committed first. This statement sees its row.
    select * into v_existing
      from public.knowledge_submissions s
     where s.organisation_id = v_organisation
       and s.author_user_id = v_user
       and s.retry_id = p_retry_id;
    if not found then
      raise exception 'the retried submission could not be read' using errcode = '40001';
    end if;
    if v_existing.retry_request_digest is distinct from v_digest then
      raise exception 'this retry id was already used for a different save'
        using errcode = '22023', detail = 'retry_id_reused';
    end if;
    return v_existing.id;
  end if;

  return v_id;
end;
$$;

comment on function public.submit_employee_knowledge_v1(uuid, uuid, text, text, text, uuid[], uuid, timestamptz, uuid) is
  'F15 submit (#835, ADR-0020). With p_retry_id, the same save from the same organisation and author returns the submission already stored under that retry id; a different save under that retry id is refused (22023, DETAIL retry_id_reused). Without p_retry_id each call stores a new submission. Each cited source is stored once, and more than 64 different ones are refused (22023, #953). SECURITY DEFINER; p_organisation_id first (FAQ-0011).';
