-- T-214, #630 (owner decision, 2026-12-24): an archived project is invisible and closed.
--
-- Its members stop seeing the project, its collections, sources, forms and submissions. Uploading, reviewing,
-- publishing and form drafts are refused as for a project they are not in. Nothing is deleted: making the
-- project active again gives the same access back. No function can archive a project yet.
--
--  * is_project_member is true only for an active project, so every policy and function that calls it follows.
--  * The places that also accept a project open to the whole organisation skip that function, so each asks for
--    an active project itself: the policies on projects and source_acl_bindings, chat_ensure_conversation_v1
--    (chat_ensure_conversation_v2 reads through it), submit_employee_knowledge_v1 and
--    knowledge_submission_audiences_v1.
--  * form_submissions_author_read and project_memberships_scoped_read showed people their own rows without
--    looking at the project. Both now ask project_is_active. An author who left an active project keeps their
--    own form rows, as before.
--  * job_api.publish_version_v1 parks a version instead of publishing it, so processing that already runs
--    finishes and publishes nothing.
--
-- The four functions are the bodies of 20261120216000, 20261225220000, 20261223132000 and 20261217221000 with
-- only that condition added. Signatures, privileges and refusal codes are unchanged.
-- Acceptance tests: supabase/tests/database/185_archived_projects.test.sql.

begin;

create or replace function public.is_project_member(p_project_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.project_memberships pm
      join public.projects p on p.id = pm.project_id
     where pm.project_id = p_project_id
       and pm.user_id = auth.uid()
       and p.status = 'active'
  );
$$;

comment on function public.is_project_member(uuid) is
  'The caller holds a membership of this project and the project is active (#630). An archived project answers as one the caller is not in.';

create function public.project_is_active(p_project_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from public.projects p
     where p.id = p_project_id
       and p.organisation_id = public.current_organisation_id()
       and p.status = 'active'
  );
$$;

comment on function public.project_is_active(uuid) is
  'The project belongs to the scoped organisation and is active (#630). Says nothing about membership. For the policies that show a person their own rows, which run as the request role.';

revoke all on function public.project_is_active(uuid) from public, anon, authenticated, service_role;
grant execute on function public.project_is_active(uuid) to authenticated;

alter policy projects_scoped_read on public.projects
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and status = 'active'
    and (visibility = 'organisation' or public.is_project_member(id))
  );

alter policy project_memberships_scoped_read on public.project_memberships
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.project_is_active(project_id)
    and (user_id = auth.uid() or public.is_project_member(project_id))
  );

alter policy source_acl_bindings_scoped_read on public.source_acl_bindings
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and exists (
      select 1
        from public.projects p
       where p.id = source_acl_bindings.project_id
         and p.organisation_id = source_acl_bindings.organisation_id
         and p.status = 'active'
         and (p.visibility = 'organisation' or public.is_project_member(p.id))
    )
  );

alter policy form_submissions_author_read on public.form_submissions
  using (
    organisation_id = public.current_organisation_id()
    and public.is_active_member(organisation_id)
    and created_by = auth.uid()
    and (project_id is null or public.project_is_active(project_id))
  );

create or replace function public.chat_ensure_conversation_v1(
  p_organisation_id uuid,
  p_conversation_id uuid,
  p_expert_key text,
  p_project_id uuid
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_id uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);

  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null then
    raise exception 'no authenticated user' using errcode = '28000';
  end if;
  if v_organisation is null then
    raise exception 'tenant scope is required to open a conversation' using errcode = '28000';
  end if;
  if not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.chat_actor_may_ask(v_organisation) then
    raise exception 'not permitted to start a conversation in this organization' using errcode = '42501';
  end if;
  if p_expert_key is null or p_expert_key !~ '^[a-z0-9][a-z0-9-]{0,63}$' then
    raise exception 'expert key must be a lowercase key' using errcode = '22023';
  end if;

  -- The project is checked, never trusted: it has to be in this tenant, and the caller has to see it
  -- — either a tenant-wide project or one they hold a project_membership for. The answer for a
  -- project they cannot see is 42501 like every other refusal, so the attempt learns nothing about
  -- whether such a project exists (issue #16 N5, plan §1.1, §8.2).
  if p_project_id is not null then
    if not exists (
      select 1 from public.projects pr
       where pr.id = p_project_id
         and pr.organisation_id = v_organisation
         and pr.status = 'active'
         and (pr.visibility = 'organisation' or public.is_project_member(p_project_id))
    ) then
      raise exception 'no such project for this caller' using errcode = '42501';
    end if;
  end if;

  insert into public.conversations (id, organisation_id, user_id, expert_key, project_id)
  values (coalesce(p_conversation_id, gen_random_uuid()), v_organisation, v_user,
          p_expert_key, p_project_id)
  on conflict (id) do nothing
  returning id into v_id;

  if v_id is null then
    -- Same id, same caller: a reload or a retry, not a second conversation. Anything else — a id
    -- another user or tenant already holds — answers exactly as "not permitted" would.
    select id into v_id
      from public.conversations
     where id = p_conversation_id
       and organisation_id = v_organisation
       and user_id = v_user;
    if not found then
      raise exception 'conversation does not belong to this caller' using errcode = '42501';
    end if;
  end if;

  return v_id;
end;
$$;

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
                    and p.status = 'active'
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

create or replace function public.knowledge_submission_audiences_v1(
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
  v_class text;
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

  -- The class the submit would compute, from the same function. The read is not told the submit's
  -- context class, so it passes the lowest one, which adds nothing.
  v_class := public.submission_data_class('public', p_agent_run_id, v_cited_ids);
  if v_class is null then
    raise exception 'the submission data class could not be established' using errcode = '22023';
  end if;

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
                    and p.status = 'active'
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
          when v_scoped > 0 and v_common is null then 'sources_span_projects'
          when v_scoped > 0 and (c.project_id is null or not (c.project_id = any (v_common)))
            then 'audience_wider_than_sources'
          -- Too low a class for this answer. Last, so a containment reason is never replaced.
          when public.data_class_rank(c.data_class) < public.data_class_rank(v_class) then 'audience_wider_than_sources'
          else null
        end as reason
      ) d
     where c.organisation_id = v_organisation
       and public.collection_is_readable(c.id)
     order by c.project_id nulls first, c.name, c.id;
end;
$$;

create or replace function job_api.publish_version_v1(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint,
  p_source_version_id uuid,
  p_index_generation integer
) returns table (
  o_outcome text,
  o_source_id uuid,
  o_source_version_id uuid,
  o_previous_version_id uuid,
  o_published_at timestamptz,
  o_event_id uuid
)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
declare
  v_job public.ingestion_jobs;
  v_version public.source_versions;
  v_source public.knowledge_sources;
  v_collection public.knowledge_collections;
  v_allowed boolean;
  v_closed boolean;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;

  -- Same tenant/executor/credential compare as the body, so a refusal here leaks nothing new.
  select * into v_job
    from public.ingestion_jobs j
   where j.id = p_job_id
     and exists (
       select 1
         from job_api.worker_credentials c
        where c.token_hash = p_token_hash
          and c.revoked_at is null
          and c.executor = j.executor
          and j.organisation_id = any (c.organisations)
     )
     for update;
  if not found
     or v_job.stage is distinct from 'publish'
     or v_job.source_version_id is distinct from p_source_version_id
     or v_job.index_generation is distinct from p_index_generation then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  select * into v_version from public.source_versions
   where id = v_job.source_version_id and organisation_id = v_job.organisation_id;
  select * into v_source from public.knowledge_sources
   where id = v_version.source_id and organisation_id = v_job.organisation_id;
  select * into v_collection from public.knowledge_collections
   where id = v_version.collection_id and organisation_id = v_job.organisation_id;
  if v_version.id is null or v_source.id is null or v_collection.id is null then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;

  -- #630: nothing new is published into an archived project. The version is parked below as any other that
  -- may not publish yet, and a reviewer can publish it once the project is active again.
  v_closed := v_collection.project_id is not null and not exists (
    select 1 from public.projects p
     where p.id = v_collection.project_id
       and p.organisation_id = v_job.organisation_id
       and p.status = 'active'
  );

  v_allowed :=
    v_version.state = 'published'
    or (not v_closed and exists (
      select 1 from public.knowledge_review_decisions d
       where d.organisation_id = v_job.organisation_id
         and d.source_version_id = v_version.id
         and d.decision = 'approve'
    ))
    or (not v_closed and v_collection.auto_publish and v_source.kind = 'note' and v_version.data_class in ('public', 'internal')
      and not exists (
        select 1 from public.extraction_artifacts a
         where a.organisation_id = v_job.organisation_id
           and a.source_version_id = v_version.id
           and a.notes @> '["ocr_low_confidence"]'::jsonb
      ));

  if v_allowed then
    return query
      select * from job_api.publish_version_core_v1(
        p_token_hash, p_job_id, p_lease_token, p_fence, p_source_version_id, p_index_generation);
    return;
  end if;

  -- Not allowed to publish yet: the version must still pass every gate the body would apply before
  -- it is parked — live source, a parkable state, executor clearance, complete indexing — so review
  -- can never become a way around them.
  if v_source.lifecycle_state <> 'active'
     or v_version.state not in ('indexing', 'awaiting_review')
     or not job_api.executor_clears_class(
          v_job.executor,
          case when public.data_class_rank(v_version.data_class) >= public.data_class_rank(v_job.data_class)
               then v_version.data_class else v_job.data_class end) then
    raise exception 'job not available to this worker' using errcode = '42501';
  end if;
  if not job_api.publish_version_complete(v_job) then
    raise exception 'source version % is not completely indexed for generation %; refusing to park it for review',
      v_job.source_version_id, v_job.index_generation using errcode = '55000';
  end if;

  update public.ingestion_jobs j
     set status = 'succeeded',
         lease_token = null,
         lease_expires_at = null,
         completed_at = now(),
         last_error = null
   where j.id = p_job_id
     and j.stage = 'publish'
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and exists (
       select 1
         from job_api.worker_credentials c
        where c.token_hash = p_token_hash
          and c.revoked_at is null
          and c.executor = j.executor
          and j.organisation_id = any (c.organisations)
     );
  if not found then
    -- A replay of the same finished stage key answers the same way; anything else is refused.
    if not (v_job.status = 'succeeded' and v_job.lease_fence = p_fence and v_version.state = 'awaiting_review') then
      raise exception 'job not available to this worker' using errcode = '42501';
    end if;
  end if;

  update public.source_versions
     set state = 'awaiting_review',
         updated_at = now()
   where id = v_version.id
     and organisation_id = v_job.organisation_id
     and state = 'indexing';

  o_outcome := 'awaiting_review';
  o_source_id := v_source.id;
  o_source_version_id := v_version.id;
  o_previous_version_id := v_source.current_version_id;
  o_published_at := null;
  o_event_id := null;
  return next;
end;
$fn$;

comment on function job_api.publish_version_v1(text, uuid, text, bigint, uuid, integer) is
  'Worker publish (T-113) behind the T-213 rule: approved, auto-publishable note without an ocr_low_confidence artifact (#445), or already published → publish; otherwise, or when the collection''s project is archived (#630), complete the job and park the version in awaiting_review (outcome awaiting_review).';

commit;
