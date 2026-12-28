-- #463 (ADR-0022 and ADR-0019, amended; owner decision, 2026-12-24): the review page says which text includes
-- cells that are hidden in the workbook.
--
-- The extractor stores {"hidden": true} in the locator of each unit, and of each passage, that holds a hidden
-- cell. Two reads of the review page return it:
--   read_knowledge_review_text_v2   v1's rows with includes_hidden, for each unit.
--   list_knowledge_review_queue_v4  v3's rows with includes_hidden, for the whole document, because a reviewer
--                                   can approve from the card without opening the full text.
-- Both call the version before them, which checks the caller and picks the text. The older versions do not
-- change: the deployed page refuses an answer with a column it does not know. Deploy this before the app.
--
-- pgTAP: 190_review_hidden_cells.

begin;

-- The units of the current text that include a hidden cell, by the reader's unit_index. It does not check who
-- asks. It is called only by functions that already did, and granted to nobody.
create function public.review_hidden_units(p_organisation_id uuid, p_source_version_id uuid)
returns table (unit_index integer)
language sql stable security invoker set search_path = public, pg_temp as $$
  with src as (
    select t.* from public.review_text_source(p_organisation_id, p_source_version_id) t
  ),
  units as (
    select a.artifact_index as ord, a.locator
      from src
      join public.extraction_artifacts a
        on a.organisation_id = p_organisation_id
       and a.source_version_id = p_source_version_id
       and a.stage = 'extract'
       and a.parser_generation = src.parser_generation
       and a.index_generation = src.index_generation
     where src.text_source = 'artifacts'
    union all
    select k.chunk_index, k.locator
      from src
      join public.knowledge_chunks k
        on k.organisation_id = p_organisation_id
       and k.source_version_id = p_source_version_id
     where src.text_source = 'passages'
  )
  select n.unit_index
    from (select (row_number() over (order by u.ord) - 1)::int as unit_index, u.locator from units u) n
   -- Any value but false counts, so a mark of an unexpected type is shown and not lost.
   where n.locator ? 'hidden' and n.locator -> 'hidden' <> 'false'::jsonb;
$$;

revoke all on function public.review_hidden_units(uuid, uuid) from public, anon, authenticated, service_role;

create function public.read_knowledge_review_text_v2(
  p_organisation_id uuid,
  p_source_version_id uuid,
  p_reading_page integer
)
returns table (
  reading_page integer,
  reading_page_count integer,
  unit_index integer,
  page integer,
  section text,
  table_ref text,
  body_text text,
  low_ocr_confidence boolean,
  data_class text,
  text_source text,
  low_confidence_pages jsonb,
  text_cuts jsonb,
  includes_hidden boolean
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_organisation uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();

  return query
    select r.reading_page, r.reading_page_count, r.unit_index, r.page, r.section, r.table_ref, r.body_text,
           r.low_ocr_confidence, r.data_class, r.text_source, r.low_confidence_pages, r.text_cuts,
           exists (
             select 1 from public.review_hidden_units(v_organisation, p_source_version_id) h
              where h.unit_index = r.unit_index
           )
      -- v1 refuses a caller who is not an active member (28000) or may not review (42501), and returns no row
      -- for a version the caller may not read.
      from public.read_knowledge_review_text_v1(p_organisation_id, p_source_version_id, p_reading_page)
           with ordinality as r
     order by r.ordinality;
end;
$$;

comment on function public.read_knowledge_review_text_v2(uuid, uuid, integer) is
  'read_knowledge_review_text_v1 plus includes_hidden: the unit holds a cell that is hidden in the workbook (#463, ADR-0022). Same callers, rows and order as v1.';

revoke all on function public.read_knowledge_review_text_v2(uuid, uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.read_knowledge_review_text_v2(uuid, uuid, integer) to authenticated;

create function public.list_knowledge_review_queue_v4(p_organisation_id uuid)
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
  includes_hidden boolean
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  v_organisation uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();

  return query
    select q.source_version_id, q.collection_name, q.project_name, q.kind, q.filename, q.data_class, q.created_at,
           q.low_ocr_confidence, q.approved, q.may_decide, q.passage_count, q.excerpt, q.has_more,
           q.earlier_outcome, q.earlier_at, q.earlier_collection_name, q.text_missing, q.content_may_be_missing,
           exists (select 1 from public.review_hidden_units(v_organisation, q.source_version_id))
      -- v1, which v2 and v3 call, refuses a caller who is not an active member (28000) or may not review (42501).
      from public.list_knowledge_review_queue_v3(p_organisation_id) with ordinality as q
     order by q.ordinality;
end;
$$;

comment on function public.list_knowledge_review_queue_v4(uuid) is
  'list_knowledge_review_queue_v3 plus includes_hidden: some of the document''s text comes from cells that are hidden in the workbook (#463). Same callers, rows and order as v3.';

revoke all on function public.list_knowledge_review_queue_v4(uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_knowledge_review_queue_v4(uuid) to authenticated;

commit;
