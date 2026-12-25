-- T-302 (#938 (a), owner decision, 2026-12-25): an approved note is found, shown or cited only while the
-- reader can read every version it cites, and while the note's class is no lower than theirs.
--
-- The check is made when the note is read, inside source_is_readable. The read policies, search, the citation
-- reads, stored answers (#555), the review queue and the submit of a new note all go through that function, so
-- none of them changes. The Storage predicate has its own copy of the audience rule and gets the same condition.
-- Nothing is rewritten: a note is found again when its sources are readable again.
--
-- source_is_readable is the body of 20261124140000 plus one condition. An upload, a form and a connector
-- document pass that condition on `kind` alone, with no further read.
--
-- Not changed: an author still sees their own submission (ADR-0017 decision 7), a reviewer can still revoke a
-- hidden note, and a superseded source hides nothing. Notes are still not searchable (#535).
-- Covered by 142_note_reads.

begin;

-- One approval makes one source, and the check below looks a submission up by it.
create unique index knowledge_submissions_source_idx
  on public.knowledge_submissions (source_id)
  where source_id is not null;

-- Notes can cite notes. The recursive part collects every version behind the note, and `union` drops repeats,
-- so each is checked once. Calling source_version_is_readable for each citation would walk every path instead:
-- 2^23 of them for 24 notes that each cite all the earlier ones.
--
-- Two choices keep this cheap, because it runs for each passage of a note that a search looks at:
--   * `offset 0` makes each table a lookup by its own key, with the organisation compared on the row found.
--     Otherwise the planner may choose an index that starts with organisation_id and read the whole tenant.
--   * plpgsql keeps the plan for the session. Postgres 17 plans a nested SQL function again on every call.
create function public.approved_note_is_readable(p_organisation_id uuid, p_source_id uuid)
returns boolean language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return (
    with recursive note (cited_ids, note_class) as (
      select n.cited_source_version_ids, v.data_class
        from (select * from public.knowledge_submissions where source_id = p_source_id offset 0) n
       cross join lateral (
         select sv.organisation_id, sv.data_class from public.source_versions sv
          where sv.id = n.source_version_id offset 0
       ) v
       where n.organisation_id = p_organisation_id
         and v.organisation_id = p_organisation_id
    ), cited (version_id, note_class) as (
      select c.id, note.note_class
        from note
       cross join lateral unnest(note.cited_ids) as c(id)
      union
      select c.id, v.data_class
        from cited
       cross join lateral (
         select sv.organisation_id, sv.source_id, sv.data_class from public.source_versions sv
          where sv.id = cited.version_id offset 0
       ) v
       cross join lateral (
         select ks.organisation_id, ks.cited_source_version_ids from public.knowledge_submissions ks
          where ks.source_id = v.source_id offset 0
       ) n
       cross join lateral unnest(n.cited_source_version_ids) as c(id)
       where v.organisation_id = p_organisation_id
         and n.organisation_id = p_organisation_id
    )
    select exists (select 1 from note)
       and not exists (
             select 1
               from cited
               left join lateral (
                 select sv.organisation_id, sv.source_id, sv.state, sv.data_class
                   from public.source_versions sv where sv.id = cited.version_id offset 0
               ) v on true
               left join lateral (
                 select ks.organisation_id, ks.lifecycle_state,
                        ks.kind = 'note' and coalesce(ks.external_id like 'knowledge\_submission/%', false) as is_note
                   from public.knowledge_sources ks where ks.id = v.source_id offset 0
               ) s on true
              where not coalesce(
                      v.organisation_id = p_organisation_id
                      and s.organisation_id = p_organisation_id
                      and v.state not in ('revoked', 'deleting', 'deleted')
                      and s.lifecycle_state = 'active'
                      and public.data_class_rank(v.data_class) <= public.data_class_rank(cited.note_class)
                      and (not s.is_note or exists (
                            select 1 from public.knowledge_submissions n where n.source_id = v.source_id))
                      and public.source_audience_allows(p_organisation_id, v.source_id), false)
           )
  );
end;
$$;

comment on function public.approved_note_is_readable(uuid, uuid) is
  'For the source of an approved note (#938): true when the caller''s audience covers every version the note cites, directly or through another note, none of them is revoked or deleted, and none has a higher class than the note that cites it. False when no submission names the source, or names a note it cites. The caller checks the note''s own source and the membership. The organisation is an argument because Storage has no tenant scope. SECURITY DEFINER; not granted to request roles.';

revoke all on function public.approved_note_is_readable(uuid, uuid) from public, anon, authenticated, service_role;

create or replace function public.source_is_readable(p_source_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.knowledge_sources s
      join public.knowledge_collections c
        on c.id = s.collection_id and c.organisation_id = s.organisation_id
     where s.id = p_source_id
       and s.organisation_id = public.current_organisation_id()
       and s.lifecycle_state = 'active'
       and public.is_active_member(s.organisation_id)
       and c.organisation_id = public.current_organisation_id()
       and public.source_audience_allows(p_source_id)
       -- `external_id` is set by review_knowledge_submission_v1 and cannot change (knowledge_sources_guard).
       and case
             when s.kind = 'note' and s.external_id like 'knowledge\_submission/%'
               then public.approved_note_is_readable(s.organisation_id, s.id)
             else true
           end
  );
$$;

-- The body of 20261222151500 plus the same condition: Storage asks this predicate alone.
create or replace function public.user_may_read_knowledge_object(p_object_name text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.source_versions v
      join public.knowledge_sources s
        on s.id = v.source_id and s.organisation_id = v.organisation_id
     where v.object_ref = p_object_name
       and v.state = 'published'
       and s.lifecycle_state = 'active'
       and public.is_active_member(v.organisation_id)
       and public.source_audience_allows(v.organisation_id, v.source_id)
       and case
             when s.kind = 'note' and s.external_id like 'knowledge\_submission/%'
               then public.approved_note_is_readable(s.organisation_id, s.id)
             else true
           end
  );
$$;

commit;
