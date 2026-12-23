-- T-302b, contract request #307 (ADR-0017): the scoped list read for knowledge submissions,
-- so T-302 can build the reviewer queue and a member's "my submissions" page.
--
-- SECURITY INVOKER (precedent: list_invitations_v1). The merged policies
-- knowledge_submissions_author_read and knowledge_submissions_reviewer_read are the ceiling, and the
-- predicates below only narrow it:
--   own     the caller's submissions in any state, newest first, and only in collections the caller
--           can still read. The author policy alone would keep showing Site A text to an author who
--           has left Site A, so this is stricter than the policy on purpose (ADR-0017 decision 3).
--   review  open submissions by other people, oldest first, in collections the caller can read, for a
--           caller who may review (FAQ-0015). A caller who may not review gets no rows.
--
-- Refusals: 28000 for scope or membership (FAQ-0011, first statement), then 22023 for an unknown scope.
--
-- There is no per-user data-class clearance in this schema, so none is applied or invented here. The
-- reader's boundary is the collection: submit refuses a class the collection does not clear, and
-- knowledge_collections_guard never lets a collection's class drop (ADR-0017 decision 4).
-- The cited sources are not re-checked: a reviewer who can no longer open one still sees the note, as
-- on approve (ADR-0017 decision 7, #673).
--
-- Size: at most 100 rows and 2 MiB of proposed text, cut in list order. One proposal is at most
-- 200000 characters (800000 bytes), so the first row always fits. `has_more` says the list was cut.
-- No table, policy or merged function changes. Covered by 088_list_knowledge_submissions.test.sql.

create or replace function public.list_knowledge_submissions_v1(
  p_organisation_id uuid,
  p_scope text
) returns table (
  id uuid,
  collection_id uuid,
  collection_name text,
  project_id uuid,
  kind text,
  proposed_text text,
  data_class text,
  state text,
  cited_source_version_ids uuid[],
  author_user_id uuid,
  created_at timestamptz,
  review_reason text,
  has_more boolean
)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  c_max_rows constant int := 100;
  c_max_text_bytes constant bigint := 2097152;
  v_organisation uuid;
  v_user uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if p_scope is null or p_scope not in ('own', 'review') then
    raise exception 'scope must be own or review' using errcode = '22023';
  end if;

  -- The permission half of knowledge_submissions_reviewer_read, inlined for the same reason as there:
  -- user_may_review_knowledge is revoked from authenticated, and this function runs as the caller.
  if p_scope = 'review' and not exists (
    select 1
      from public.organisation_memberships m
      join public.membership_roles mr on mr.membership_id = m.id
      join public.role_permissions rp
        on rp.role_id = mr.role_id
       and rp.organisation_id = m.organisation_id
       and (   (rp.area = 'knowledge.review' and rp.level in ('write', 'admin'))
            or (rp.area = 'knowledge.admin' and rp.level = 'admin'))
     where m.organisation_id = v_organisation
       and m.user_id = v_user
       and m.status = 'active'
  ) then
    return;
  end if;

  return query
    with eligible as (
      select s.id, s.collection_id, c.name as collection_name, s.project_id, s.kind, s.proposed_text,
             s.data_class, s.state, s.cited_source_version_ids, s.author_user_id, s.created_at,
             s.review_reason,
             -- One ascending key for both orders: oldest first for review, newest first for own.
             case when p_scope = 'review' then extract(epoch from s.created_at)
                  else -extract(epoch from s.created_at) end as sort_key
        from public.knowledge_submissions s
        join public.knowledge_collections c
          on c.id = s.collection_id and c.organisation_id = s.organisation_id
       where s.organisation_id = v_organisation
         and public.collection_is_readable(s.collection_id)
         and (   (p_scope = 'own' and s.author_user_id = v_user)
              or (p_scope = 'review' and s.author_user_id <> v_user and s.state = 'submitted'))
       order by sort_key, s.id
       limit c_max_rows + 1
    ),
    measured as (
      select e.*,
             row_number() over w as row_no,
             sum(octet_length(e.proposed_text)) over w as text_bytes,
             count(*) over () as eligible_rows
        from eligible e
      window w as (order by e.sort_key, e.id)
    ),
    kept as (
      select m.*, count(*) over () as kept_rows
        from measured m
       where m.row_no <= c_max_rows
         and m.text_bytes <= c_max_text_bytes
    )
    select k.id, k.collection_id, k.collection_name, k.project_id, k.kind, k.proposed_text,
           k.data_class, k.state, k.cited_source_version_ids,
           case when p_scope = 'review' then k.author_user_id end,
           k.created_at, k.review_reason,
           k.eligible_rows > k.kept_rows
      from kept k
     order by k.row_no;
end;
$$;

comment on function public.list_knowledge_submissions_v1(uuid, text) is
  'F15 list read (#307, ADR-0017). own: the caller''s submissions in collections they can still read, any state, newest first. review: other people''s submitted rows in collections the caller can read, oldest first, only for a caller who may review (FAQ-0015), else no rows. At most 100 rows and 2 MiB of text; has_more marks a cut list. SECURITY INVOKER; scope or membership 28000, unknown scope 22023.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function public.list_knowledge_submissions_v1(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_knowledge_submissions_v1(uuid, text) to authenticated;
