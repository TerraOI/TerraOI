-- #554 (ADR-0019): the two scoped reads the document pages need.
--   list_upload_collections_v1      the collections the caller may upload into (upload page).
--   list_knowledge_review_queue_v1  the versions waiting for a reviewer (review page), with the
--                                   low-OCR-confidence flag of the #445 ruling, part (a).
--
-- SECURITY DEFINER, unlike list_invitations_v1, for two reasons. The rule for who may upload and who may
-- review lives in helpers that are revoked from every request role (user_may_publish_into,
-- user_may_review_knowledge), and a copy of either rule could drift. And the OCR flag is in
-- extraction_artifacts, which no request role can read: one boolean is returned here instead of a grant
-- on the table. RLS therefore does not filter these bodies, so every predicate is written out:
-- organisation, active membership, permission, and collection and source audience.
--
-- Read only. No table, policy, grant or merged function changes. pgTAP: 053_knowledge_page_reads.

begin;

create function public.list_upload_collections_v1(p_organisation_id uuid)
returns table (
  id uuid,
  name text,
  data_class text,
  project_name text
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_organisation uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  if auth.uid() is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;

  return query
    select c.id, c.name, c.data_class, p.name
      from public.knowledge_collections c
      left join public.projects p
        on p.id = c.project_id and p.organisation_id = c.organisation_id
     where c.organisation_id = v_organisation
       -- The rule begin_upload_session_v1 applies. Readable as well: an archived project's collection
       -- would take the file and then hide it from the person who uploaded it.
       and public.user_may_publish_into(c.id)
       and public.collection_is_readable(c.id)
     order by c.name, c.id;
end;
$$;

comment on function public.list_upload_collections_v1(uuid) is
  'Collections the caller may upload into and read (#554, ADR-0019): user_may_publish_into, the rule of begin_upload_session_v1, and collection_is_readable. Empty for a member with no upload permission; 28000 for scope or membership.';

create function public.list_knowledge_review_queue_v1(p_organisation_id uuid)
returns table (
  source_version_id uuid,
  collection_name text,
  project_name text,
  kind text,
  filename text,
  data_class text,
  created_at timestamptz,
  low_ocr_confidence boolean,
  approved boolean,
  may_decide boolean,
  passage_count integer,
  excerpt text,
  has_more boolean
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  c_max_rows constant int := 50;
  c_excerpt_chars constant int := 4000;
  c_excerpt_passages constant int := 5;
  v_organisation uuid;
  v_user uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;

  return query
    with waiting as (
      select v.id, v.uploaded_by, v.payload, v.data_class, v.created_at,
             s.kind, c.name as collection_name, c.review_independent, p.name as project_name
        from public.source_versions v
        join public.knowledge_sources s
          on s.id = v.source_id and s.organisation_id = v.organisation_id
        join public.knowledge_collections c
          on c.id = v.collection_id and c.organisation_id = v.organisation_id
        left join public.projects p
          on p.id = c.project_id and p.organisation_id = c.organisation_id
       where v.organisation_id = v_organisation
         and v.state = 'awaiting_review'
         -- Active source, active membership, project and source bindings (T-214).
         and public.source_version_is_readable(v.id)
         and public.collection_is_readable(c.id)
       order by v.created_at, v.id
       limit c_max_rows + 1
    ),
    numbered as (
      select w.*, row_number() over (order by w.created_at, w.id) as row_no, count(*) over () as found
        from waiting w
    )
    select n.id,
           n.collection_name,
           n.project_name,
           n.kind,
           -- The uploader's own label (AGENTS.md §4.8): data to show, never to act on.
           nullif(n.payload ->> 'filename', ''),
           n.data_class,
           n.created_at,
           -- #445 (a): any artifact of the version, the same test the publish hold uses.
           exists (
             select 1 from public.extraction_artifacts a
              where a.organisation_id = v_organisation
                and a.source_version_id = n.id
                and a.notes @> '["ocr_low_confidence"]'::jsonb
           ),
           -- Approving does not publish. A version whose publish step failed is still here, approved.
           exists (
             select 1 from public.knowledge_review_decisions d
              where d.organisation_id = v_organisation
                and d.source_version_id = n.id
                and d.decision = 'approve'
           ),
           -- #8: an independent collection refuses the uploader, as review_decision_v1 does.
           not (n.review_independent and n.uploaded_by = v_user),
           (select count(*)::int from public.knowledge_chunks k
             where k.organisation_id = v_organisation and k.source_version_id = n.id),
           -- The start of what retrieval would serve: the passages, not the uploaded file.
           (select left(string_agg(left(k.body_text, c_excerpt_chars), E'\n\n' order by k.chunk_index), c_excerpt_chars)
              from (select k0.body_text, k0.chunk_index
                      from public.knowledge_chunks k0
                     where k0.organisation_id = v_organisation and k0.source_version_id = n.id
                     order by k0.chunk_index
                     limit c_excerpt_passages) k),
           n.found > c_max_rows
      from numbered n
     where n.row_no <= c_max_rows
     order by n.row_no;
end;
$$;

comment on function public.list_knowledge_review_queue_v1(uuid) is
  'Versions awaiting review in collections and sources the caller can read, oldest first, at most 50 with has_more (#554, ADR-0019). Only for a caller who may review (FAQ-0015), else 42501; 28000 for scope or membership. low_ocr_confidence is #445 (a). may_decide is false for the uploader in an independent collection (#8). excerpt is the first 4000 characters of the passages.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function public.list_upload_collections_v1(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.list_knowledge_review_queue_v1(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.list_upload_collections_v1(uuid) to authenticated;
grant execute on function public.list_knowledge_review_queue_v1(uuid) to authenticated;

commit;
