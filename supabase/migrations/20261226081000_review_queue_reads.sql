-- T-302b with T-213 / #983 (owner decision, 2026-12-25): the review queue checks each cited source once per query.
--
-- The reviewer policy asked for every open note whether each of its sources is readable, and the names read asked
-- again for every note on the page. Notes that share sources paid for the same answer many times: 21 s for 300
-- open notes of 64 sources, with a limit of 8 s.
--
-- Who may read what does not change. source_version_is_readable, collection_is_readable and
-- user_may_review_knowledge still decide. All are STABLE, so within one query the answer for a source is the same
-- however often it is asked.
--
-- `(select ...)` around the organisation works it out once. Without it the comparison costs a call for each row, and
-- Postgres may ask collection_is_readable first, for the collections of every tenant (the finding on #918).
--
-- reviewable_submission_ids returns the notes, not the unreadable sources: a member could call it directly, and
-- a list of sources they cannot read would tell them that these exist and that a hidden note cites them.
--
-- Not changed: list_knowledge_submissions_v1, the author policy, the review, every existing grant, and the answer
-- of knowledge_submission_names_v1. submission_author_name is no longer used by the names read; it stays, with its
-- grant. The cost still grows with the number of different sources that the open notes cite.
-- Covered by 174_review_queue_reads.

begin;

create function public.reviewable_submission_ids()
returns setof uuid language sql stable security definer set search_path = public, pg_temp as $$
  with open_notes as materialized (
    select s.id, s.cited_source_version_ids as cited_ids
      from public.knowledge_submissions s
     where s.organisation_id = (select public.current_organisation_id())
       and s.state = 'submitted'
       and (select public.user_may_review_knowledge(public.current_organisation_id()))
       and s.collection_id in (
         select c.id
           from public.knowledge_collections c
          where c.organisation_id = (select public.current_organisation_id())
            and public.collection_is_readable(c.id)
       )
  ), cited as materialized (
    -- `materialized` matters: without it the planner may check before it removes the repeats.
    select distinct u.id from open_notes cross join lateral unnest(open_notes.cited_ids) as u(id)
  ), readable as materialized (
    select cited.id from cited where public.source_version_is_readable(cited.id)
  )
  select n.id
    from open_notes n
   where not exists (
     select 1
       from unnest(n.cited_ids) as u(id)
      -- `is not true`: a null in the list hides the note, as in cited_sources_are_readable.
      where (u.id in (select readable.id from readable)) is not true
   );
$$;

comment on function public.reviewable_submission_ids() is
  'The open knowledge submissions of the current tenant scope that the caller may review: they hold the review permission, the collection is readable, and so is every cited source version (#673, #983). Checks each different source once. The reviewer policy on knowledge_submissions calls it once per query. SECURITY DEFINER.';

revoke all on function public.reviewable_submission_ids() from public, anon, authenticated, service_role;
-- The policy runs as the caller. The ids are of notes that the caller can already read.
grant execute on function public.reviewable_submission_ids() to authenticated;

-- The uncorrelated `(select ...)` and `in (select ...)` are what make Postgres evaluate each part once.
alter policy knowledge_submissions_reviewer_read on public.knowledge_submissions
  using (
    organisation_id = (select public.current_organisation_id())
    and state = 'submitted'
    and id in (select public.reviewable_submission_ids())
  );

create function public.submission_author_names()
returns table (submission_id uuid, author_name text)
language sql stable security definer set search_path = public, pg_temp as $$
  select s.id, nullif(btrim(pr.display_name), '')
    from public.knowledge_submissions s
    join public.profiles pr on pr.id = s.author_user_id
    join public.organisation_memberships am
      on am.organisation_id = s.organisation_id
     and am.user_id = s.author_user_id
     and am.status = 'active'
   where s.id in (select public.reviewable_submission_ids())
     and s.author_user_id <> auth.uid();
$$;

comment on function public.submission_author_names() is
  'submission_author_name for every open submission by someone else that the caller may review, in the current tenant scope (ADR-0021, #983). Null for an author without a display name. Never an email. SECURITY DEFINER because profiles_read_own admits only the caller''s own profile.';

revoke all on function public.submission_author_names() from public, anon, authenticated, service_role;
grant execute on function public.submission_author_names() to authenticated;

-- The body of 20261223190000, with the authors read as one set and each cited source looked up once.
create or replace function public.knowledge_submission_names_v1(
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
    with listed as materialized (
      select l.id, l.project_id, l.cited_source_version_ids as cited_ids, l.ordinality
        from public.list_knowledge_submissions_v1(p_organisation_id, p_scope) with ordinality as l
    ), citations as materialized (
      select l.id as note_id, u.id as version_id, min(u.ord) as ord
        from listed l cross join lateral unnest(l.cited_ids) with ordinality as u(id, ord)
       where u.id is not null
       group by l.id, u.id
    ), wanted as materialized (
      select distinct c.version_id from citations c
    ), sources as materialized (
      -- Read under the caller's RLS. A source the caller may not read has no row here.
      select v.id,
             left(case
               when jsonb_typeof(v.payload -> 'filename') = 'string'
                    and btrim(v.payload ->> 'filename') <> ''
                 then btrim(v.payload ->> 'filename')
               when s.kind = 'form_submission'
                    and jsonb_typeof(v.payload -> 'name') = 'string'
                    and btrim(v.payload ->> 'name') <> ''
                 then btrim(v.payload ->> 'name')
             end, 200) as title,
             s.kind,
             v.version_number
        from wanted w
        join public.source_versions v
          on v.id = w.version_id
         and v.organisation_id = v_organisation
         -- A note is on the review list only when all its sources are readable, so they are not asked again.
         and (p_scope = 'review' or public.source_version_is_readable(v.id))
        left join public.knowledge_sources s
          on s.id = v.source_id
         and s.organisation_id = v.organisation_id
    ), cited as (
      select c.note_id,
             jsonb_agg(
               jsonb_build_object(
                 'source_version_id', c.version_id,
                 'readable', s.id is not null,
                 'source_title', s.title,
                 'source_kind', s.kind,
                 'version_number', s.version_number
               ) order by c.ord) as cited_sources
        from citations c
        left join sources s on s.id = c.version_id
       group by c.note_id
    ), authors as materialized (
      select a.submission_id as note_id, a.author_name
        from public.submission_author_names() a
       where p_scope = 'review'
    )
    select l.id, authors.author_name, p.name, coalesce(cited.cited_sources, '[]'::jsonb)
      from listed l
      left join authors on authors.note_id = l.id
      left join cited on cited.note_id = l.id
      left join public.projects p
        on p.id = l.project_id
       and p.organisation_id = v_organisation
     order by l.ordinality;
end;
$$;

commit;
