-- #1133 (T-212; ADR-0019, amended): two more extractor notes make the review card say that text may be missing.
--   number_format_text_dropped  a cell's number format holds text, such as a unit, that could not be added.
--   merged_cell_text_dropped    a Word table holds text in a cell merged into the one above, where Word hides it.
-- As in 20261228180000_dropped_content_notes.sql, except for those two names. The signature and the grants stay.

create or replace function public.list_knowledge_review_queue_v3(p_organisation_id uuid)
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
  content_may_be_missing boolean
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
           q.earlier_outcome, q.earlier_at, q.earlier_collection_name,
           (select case when bool_or(t.certain) then 'certain' when count(*) > 0 then 'possible' end
              from public.review_text_cuts(v_organisation, q.source_version_id) t),
           exists (
             select 1
               from public.review_text_source(v_organisation, q.source_version_id) src
               join public.extraction_artifacts a
                 on a.organisation_id = v_organisation
                and a.source_version_id = q.source_version_id
                and a.stage = 'extract'
                and a.parser_generation = src.parser_generation
                and a.index_generation = src.index_generation
              where a.notes ?| array[
                      'text_outside_paragraph_dropped', 'alternate_content_text_differs',
                      'equation_dropped', 'symbol_unreadable', 'merged_cell_text_dropped', 'number_format_text_dropped',
                      'cdata_cap_reached', 'unclosed_element', 'unreadable_cell_ref', 'shared_string_missing',
                      'formula_error_cell', 'sheet_part_refused', 'sheet_part_missing',
                      'chartsheet_skipped', 'dialogsheet_skipped', 'non_worksheet_sheet_skipped'
                    ]
           )
      -- v1, which v2 calls, refuses a caller who is not an active member (28000) or may not review (42501).
      from public.list_knowledge_review_queue_v2(p_organisation_id) with ordinality as q
     order by q.ordinality;
end;
$$;
