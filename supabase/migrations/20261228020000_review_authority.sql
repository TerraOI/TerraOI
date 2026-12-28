-- #708, T-217 PR-3: the review queue says how authoritative each waiting version is, and which values this
-- reviewer may give it. Amendment to ADR-0019.
--
-- The rules are those of set_source_authority_v1 (20261227050000), which decides again on the write. Suite 198
-- compares the two for every value.
--
-- may_decide is now false as well for the uploader of a version that needs another reviewer because of its
-- authority: review_decision_v1 refuses that person.
begin;

create function public.source_authority_choices(
  p_kind text,
  p_service_key text,
  p_is_uploader boolean,
  p_review_independent boolean
) returns text[]
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(array_agg(a.value order by a.place), '{}')
    from unnest(array['unclassified', 'company_procedure', 'client_specification', 'vendor_manual', 'field_note',
                      'regulation']) with ordinality as a(value, place)
   where not (p_is_uploader and (p_review_independent or public.source_authority_needs_other_reviewer(a.value)))
     and (p_kind not in ('note', 'form_submission') or a.value in ('field_note', 'unclassified'))
     and (a.value <> 'regulation' or p_service_key = 'uav-compliance');
$$;
comment on function public.source_authority_choices(text, text, boolean, boolean) is
  'Internal: the values set_source_authority_v1 accepts for a version of this kind and service from a reviewer who did or did not upload it (#708). It checks no permission.';
revoke all on function public.source_authority_choices(text, text, boolean, boolean)
  from public, anon, authenticated, service_role;

create function public.list_knowledge_review_queue_v5(p_organisation_id uuid)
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
  has_more boolean,
  earlier_outcome text,
  earlier_at timestamptz,
  earlier_collection_name text,
  text_missing text,
  content_may_be_missing boolean,
  includes_hidden boolean,
  authority text,
  authority_choices text[]
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_organisation uuid;
  v_user uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();

  return query
    select q.source_version_id, q.collection_name, q.project_name, q.kind, q.filename, q.data_class, q.created_at,
           q.low_ocr_confidence, q.approved,
           q.may_decide and not (v.uploaded_by = v_user and public.source_authority_needs_other_reviewer(v.authority)),
           q.passage_count, q.excerpt, q.has_more, q.earlier_outcome, q.earlier_at, q.earlier_collection_name,
           q.text_missing, q.content_may_be_missing, q.includes_hidden,
           v.authority,
           public.source_authority_choices(q.kind, c.service_key, v.uploaded_by = v_user, c.review_independent)
      -- v1, at the end of this chain, refuses a caller who is not an active member (28000) or may not review (42501).
      from public.list_knowledge_review_queue_v4(p_organisation_id) with ordinality as q
      join public.source_versions v on v.id = q.source_version_id and v.organisation_id = v_organisation
      join public.knowledge_collections c on c.id = v.collection_id and c.organisation_id = v_organisation
     order by q.ordinality;
end;
$$;
comment on function public.list_knowledge_review_queue_v5(uuid) is
  'list_knowledge_review_queue_v4 plus authority and authority_choices, the values this caller may set (#708). may_decide is also false for the uploader of a version whose authority needs another reviewer. Same callers, rows and order as v4.';
revoke all on function public.list_knowledge_review_queue_v5(uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_knowledge_review_queue_v5(uuid) to authenticated;

commit;
