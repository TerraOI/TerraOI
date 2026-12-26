-- #971 (ADR-0022 and ADR-0019, amended; owner decision, 2026-12-25): the review card says that text of a document
-- is missing, before the approve button.
--
-- #876 taught the full-text read where text was cut, but a reviewer can approve without opening the full text.
-- The rule now lives in one place, in two helpers that the reader and the queue both call:
--   review_text_source  which stored text is the current one.
--   review_text_cuts    where it was cut (certain) or may have been.
-- read_knowledge_review_text_v1 keeps its signature, grants and answers; only the rule moved out of its body.
--
-- list_knowledge_review_queue_v3 is v2's answer with two more columns:
--   text_missing            certain, possible, or null: the strongest of the cuts the reader reports.
--   content_may_be_missing  the extractor noted something else that can mean content was left out. It does not
--                           say what. sheet_part_missing is stored only until #920; such a file is refused now.
-- v2 does not change, because the deployed page refuses an answer with a column it does not know. Deploy this
-- before the app. Approval is not blocked.
--
-- pgTAP: 173_review_missing_text; 124 and 149 for the reader.

begin;

-- ---------------------------------------------------------------- 1. the rule
-- Neither helper checks who asks. Both are called only by functions that already did, and granted to nobody.
create function public.review_text_source(p_organisation_id uuid, p_source_version_id uuid)
returns table (text_source text, parser_generation text, index_generation integer)
language sql stable security invoker set search_path = public, pg_temp as $$
  select case
           when a.parser_generation is not null then 'artifacts'
           when exists (
                  select 1 from public.knowledge_chunks k
                   where k.organisation_id = v.organisation_id and k.source_version_id = v.id
                ) then 'passages'
           when v.body_text is not null then 'version_text'
           else 'none'
         end,
         a.parser_generation,
         a.index_generation
    from public.source_versions v
    left join lateral (
      -- The current extract set: the version's parser generation first, then the newest.
      select x.parser_generation, x.index_generation
        from public.extraction_artifacts x
       where x.organisation_id = v.organisation_id
         and x.source_version_id = v.id
         and x.stage = 'extract'
       order by (x.parser_generation = v.parser_generation) desc,
                x.created_at desc,
                x.index_generation desc
       limit 1
    ) a on true
   where v.organisation_id = p_organisation_id
     and v.id = p_source_version_id;
$$;

-- One row for each unit that was cut, by its artifact_index, and one with no index when a cut has no place.
create function public.review_text_cuts(p_organisation_id uuid, p_source_version_id uuid)
returns table (artifact_index integer, certain boolean)
language sql stable security invoker set search_path = public, pg_temp as $$
  with src as (
    select t.* from public.review_text_source(p_organisation_id, p_source_version_id) t
  ),
  units as (
    select a.artifact_index, a.body_text, a.notes
      from src
      join public.extraction_artifacts a
        on a.organisation_id = p_organisation_id
       and a.source_version_id = p_source_version_id
       and a.stage = 'extract'
       and a.parser_generation = src.parser_generation
       and a.index_generation = src.index_generation
     where src.text_source = 'artifacts'
  )
  select u.artifact_index, u.notes @> '["body_text_truncated"]'::jsonb
    from units u
   where u.notes @> '["body_text_truncated"]'::jsonb
      -- 99999 is MAX_BODY_TEXT_CHARS in artifact-mapper.ts, less one: a cut never splits a surrogate pair.
      -- Length in UTF-16 units, as the mapper counts: a character past U+FFFF is two. A text never has more
      -- of them than bytes, and the byte length is known without reading the text.
      or (octet_length(u.body_text) >= 99999
          and char_length(u.body_text)
              + char_length(regexp_replace(u.body_text, '[^\U00010000-\U0010FFFF]+', '', 'g')) >= 99999)
  union all
  select null::integer, bool_or(u.notes ?| array['text_budget_exceeded', 'cell_cap_reached'])
    from units u
   where u.notes ?| array['text_budget_exceeded', 'cell_cap_reached', 'scan_cap_reached', 'sheet_cap_reached']
  having count(*) > 0
  union all
  select null::integer, false
    from src
   where src.text_source in ('passages', 'version_text')
     and exists (
           select 1
             from public.source_versions v
             join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id
            where v.organisation_id = p_organisation_id
              and v.id = p_source_version_id
              and s.kind in ('upload', 'connector')
         );
$$;

revoke all on function public.review_text_source(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.review_text_cuts(uuid, uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- 2. the full-text read calls it
create or replace function public.read_knowledge_review_text_v1(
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
  text_cuts jsonb
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare
  c_max_units constant int := 12;
  c_max_chars constant int := 12000;
  v_organisation uuid;
  v_user uuid;
  v_version public.source_versions;
  v_parser text;
  v_index integer;
  v_source text;
  v_count integer;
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
  if p_reading_page is null or p_reading_page < 0 then
    raise exception 'reading page must be zero or more' using errcode = '22023';
  end if;

  select v.* into v_version
    from public.source_versions v
    join public.knowledge_collections c
      on c.id = v.collection_id and c.organisation_id = v.organisation_id
   where v.id = p_source_version_id
     and v.organisation_id = v_organisation
     and v.state = 'awaiting_review'
     and public.source_version_is_readable(v.id)
     and public.collection_is_readable(c.id);
  if not found then
    return;
  end if;

  select t.text_source, t.parser_generation, t.index_generation
    into v_source, v_parser, v_index
    from public.review_text_source(v_organisation, v_version.id) t;

  -- Reading pages: consecutive units of one document page stay together; a new page, or a full
  -- reading page, starts the next. A unit longer than the budget is a reading page of its own, whole.
  with recursive units as (
    select (row_number() over (order by s.ord) - 1)::int as unit_index,
           case when jsonb_typeof(s.locator -> 'page') = 'number'
                 and (s.locator ->> 'page')::numeric between 0 and 2147483647
                 and (s.locator ->> 'page')::numeric = trunc((s.locator ->> 'page')::numeric)
                then (s.locator ->> 'page')::numeric::int end as page,
           case when jsonb_typeof(s.locator -> 'section') = 'string' then s.locator ->> 'section' end as section,
           case when jsonb_typeof(s.locator -> 'table') = 'string' then s.locator ->> 'table' end as table_ref,
           s.body_text,
           s.own_low
           or (jsonb_typeof(s.locator -> 'page') = 'number' and exists (
                 select 1 from public.extraction_artifacts o
                  where o.organisation_id = v_organisation
                    and o.source_version_id = v_version.id
                    and o.notes @> '["ocr_low_confidence"]'::jsonb
                    and o.locator -> 'page' = s.locator -> 'page'
               )) as low_ocr_confidence,
           s.data_class
      from (
        select a.artifact_index as ord, a.locator, a.body_text,
               a.notes @> '["ocr_low_confidence"]'::jsonb as own_low, a.data_class
          from public.extraction_artifacts a
         where v_source = 'artifacts'
           and a.organisation_id = v_organisation
           and a.source_version_id = v_version.id
           and a.stage = 'extract'
           and a.parser_generation = v_parser
           and a.index_generation = v_index
        union all
        select k.chunk_index, k.locator, k.body_text, false, k.data_class
          from public.knowledge_chunks k
         where v_source = 'passages'
           and k.organisation_id = v_organisation
           and k.source_version_id = v_version.id
        union all
        select 0, '{}'::jsonb, v_version.body_text, false, v_version.data_class
         where v_source = 'version_text'
      ) s
  ),
  walk as (
    select u.unit_index, 0 as grp, u.page, char_length(u.body_text) as chars, 1 as units
      from units u
     where u.unit_index = 0
    union all
    select u.unit_index,
           case when u.page is distinct from w.page
                  or w.units >= c_max_units
                  or w.chars + char_length(u.body_text) > c_max_chars
                then w.grp + 1 else w.grp end,
           u.page,
           case when u.page is distinct from w.page
                  or w.units >= c_max_units
                  or w.chars + char_length(u.body_text) > c_max_chars
                then char_length(u.body_text) else w.chars + char_length(u.body_text) end,
           case when u.page is distinct from w.page
                  or w.units >= c_max_units
                  or w.chars + char_length(u.body_text) > c_max_chars
                then 1 else w.units + 1 end
      from walk w
      join units u on u.unit_index = w.unit_index + 1
  )
  select coalesce(max(w.grp) + 1, 1)::int into v_count from walk w;

  if p_reading_page >= v_count then
    raise exception 'reading page is past the end' using errcode = '22023';
  end if;

  return query
  with recursive units as (
    select (row_number() over (order by s.ord) - 1)::int as unit_index,
           case when jsonb_typeof(s.locator -> 'page') = 'number'
                 and (s.locator ->> 'page')::numeric between 0 and 2147483647
                 and (s.locator ->> 'page')::numeric = trunc((s.locator ->> 'page')::numeric)
                then (s.locator ->> 'page')::numeric::int end as page,
           case when jsonb_typeof(s.locator -> 'section') = 'string' then s.locator ->> 'section' end as section,
           case when jsonb_typeof(s.locator -> 'table') = 'string' then s.locator ->> 'table' end as table_ref,
           s.body_text,
           s.own_low
           or (jsonb_typeof(s.locator -> 'page') = 'number' and exists (
                 select 1 from public.extraction_artifacts o
                  where o.organisation_id = v_organisation
                    and o.source_version_id = v_version.id
                    and o.notes @> '["ocr_low_confidence"]'::jsonb
                    and o.locator -> 'page' = s.locator -> 'page'
               )) as low_ocr_confidence,
           s.data_class,
           s.ord
      from (
        select a.artifact_index as ord, a.locator, a.body_text,
               a.notes @> '["ocr_low_confidence"]'::jsonb as own_low, a.data_class
          from public.extraction_artifacts a
         where v_source = 'artifacts'
           and a.organisation_id = v_organisation
           and a.source_version_id = v_version.id
           and a.stage = 'extract'
           and a.parser_generation = v_parser
           and a.index_generation = v_index
        union all
        select k.chunk_index, k.locator, k.body_text, false, k.data_class
          from public.knowledge_chunks k
         where v_source = 'passages'
           and k.organisation_id = v_organisation
           and k.source_version_id = v_version.id
        union all
        select 0, '{}'::jsonb, v_version.body_text, false, v_version.data_class
         where v_source = 'version_text'
      ) s
  ),
  walk as (
    select u.unit_index, 0 as grp, u.page, char_length(u.body_text) as chars, 1 as units
      from units u
     where u.unit_index = 0
    union all
    select u.unit_index,
           case when u.page is distinct from w.page
                  or w.units >= c_max_units
                  or w.chars + char_length(u.body_text) > c_max_chars
                then w.grp + 1 else w.grp end,
           u.page,
           case when u.page is distinct from w.page
                  or w.units >= c_max_units
                  or w.chars + char_length(u.body_text) > c_max_chars
                then char_length(u.body_text) else w.chars + char_length(u.body_text) end,
           case when u.page is distinct from w.page
                  or w.units >= c_max_units
                  or w.chars + char_length(u.body_text) > c_max_chars
                then 1 else w.units + 1 end
      from walk w
      join units u on u.unit_index = w.unit_index + 1
  ),
  placed as (
    select u.*, w.grp
      from units u
      join walk w on w.unit_index = u.unit_index
  ),
  low as (
    select coalesce(jsonb_agg(jsonb_build_object('reading_page', l.grp, 'page', l.page)
                              order by l.grp), '[]'::jsonb) as pages
      from (
        select distinct p.grp, p.page
          from placed p
         where p.low_ocr_confidence
        union
        -- A flagged artifact outside the text shown, on no page of that text, is still shown (#445).
        select null::integer, null::integer
         where exists (
                 select 1 from public.extraction_artifacts o
                  where o.organisation_id = v_organisation
                    and o.source_version_id = v_version.id
                    and o.notes @> '["ocr_low_confidence"]'::jsonb
                    and not (
                      v_source = 'artifacts'
                      and o.stage = 'extract'
                      and o.parser_generation = v_parser
                      and o.index_generation = v_index
                    )
                    and not exists (
                      select 1 from placed p2
                       where p2.page is not null
                         and jsonb_typeof(o.locator -> 'page') = 'number'
                         and o.locator -> 'page' = to_jsonb(p2.page)
                    )
               )
      ) l
  ),
  cuts as (
    select coalesce(jsonb_agg(jsonb_build_object('reading_page', c.grp, 'page', c.page, 'certain', c.certain)
                              order by c.grp), '[]'::jsonb) as pages
      from (
        select p.grp, p.page, t.certain
          from public.review_text_cuts(v_organisation, v_version.id) t
          left join placed p on p.ord = t.artifact_index
      ) c
  ),
  highest as (
    select x.data_class
      from (
        select v_version.data_class as data_class
        union all
        select p.data_class from placed p
      ) x
     order by public.data_class_rank(x.data_class) desc
     limit 1
  )
  select p_reading_page,
         v_count,
         p.unit_index,
         p.page,
         p.section,
         p.table_ref,
         p.body_text,
         p.low_ocr_confidence,
         h.data_class,
         v_source,
         l.pages,
         c.pages
    from placed p, low l, cuts c, highest h
   where p.grp = p_reading_page
  union all
  select p_reading_page, v_count, null::integer, null::integer, null::text, null::text, null::text, false,
         h.data_class, v_source, l.pages, c.pages
    from low l, cuts c, highest h
   where not exists (select 1 from placed)
   order by 3;
end;
$$;

-- ---------------------------------------------------------------- 3. the queue
create function public.list_knowledge_review_queue_v3(p_organisation_id uuid)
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

comment on function public.list_knowledge_review_queue_v3(uuid) is
  'list_knowledge_review_queue_v2 plus text_missing (certain, possible or null, by the rule of read_knowledge_review_text_v1) and content_may_be_missing (another extractor note that can mean content was left out) (#971). Same callers, rows and order as v2.';

revoke all on function public.list_knowledge_review_queue_v3(uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_knowledge_review_queue_v3(uuid) to authenticated;

commit;
