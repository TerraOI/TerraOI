-- #848 (ADR-0022): the full extracted text of one waiting document, one reading page at a time.
--
-- SECURITY DEFINER, as list_knowledge_review_queue_v1 is: the review rule lives in a helper no request
-- role may execute, and extraction_artifacts stays closed to every request role. RLS therefore does not
-- filter this body, so organisation, active membership, review permission and audience are written out.
-- The uploaded file is not read here.
--
-- The text is the current extract set of extraction_artifacts. A version with no extract artifacts is
-- read from its passages, and failing those from the version's own body_text, so a note or a form
-- submission is read in full too.
--
-- Read only. No table, policy, grant or merged function changes. pgTAP: 124_knowledge_review_text.

begin;

create function public.read_knowledge_review_text_v1(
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
  low_confidence_pages jsonb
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

  -- The current extract set: the version's parser generation first, then the newest.
  select a.parser_generation, a.index_generation
    into v_parser, v_index
    from public.extraction_artifacts a
   where a.organisation_id = v_organisation
     and a.source_version_id = v_version.id
     and a.stage = 'extract'
   order by (a.parser_generation = v_version.parser_generation) desc,
            a.created_at desc,
            a.index_generation desc
   limit 1;

  v_source := case
    when v_parser is not null then 'artifacts'
    when exists (
           select 1 from public.knowledge_chunks k
            where k.organisation_id = v_organisation and k.source_version_id = v_version.id
         ) then 'passages'
    when v_version.body_text is not null then 'version_text'
    else 'none'
  end;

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
         l.pages
    from placed p, low l, highest h
   where p.grp = p_reading_page
  union all
  select p_reading_page, v_count, null::integer, null::integer, null::text, null::text, null::text, false,
         h.data_class, v_source, l.pages
    from low l, highest h
   where not exists (select 1 from placed)
   order by 3;
end;
$$;

comment on function public.read_knowledge_review_text_v1(uuid, uuid, integer) is
  'One reading page of the full extracted text of a waiting version the caller may review (#848, ADR-0022). 28000 for scope or membership; 42501 for a member who may not review; no rows when the version is not a waiting document the caller can read. low_confidence_pages names the reading pages with low OCR confidence (#445).';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function public.read_knowledge_review_text_v1(uuid, uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.read_knowledge_review_text_v1(uuid, uuid, integer) to authenticated;

commit;
