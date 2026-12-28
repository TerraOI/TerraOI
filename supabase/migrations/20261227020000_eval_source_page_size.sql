-- #674 (T-312; ADR-0018, first part of slice 4): a limit on the size of one page of passages.
-- read_eval_source_chunks_v1 limited only the number of chunks, 25. A chunk may hold 100,000 characters, so
-- one page could reach 2.5 million.
--
--   * A page also stops before it passes 12,000 characters of text and locator, the size of a reading page
--     in document review. A locator counts because it can carry a table's header text. The first chunk always
--     comes, and whole, because a quote must be an exact piece of it.
--   * o_next_index is new: the index of the chunk after the row, null after the document's last one. The next
--     page starts at the last row's. Fewer rows than the limit no longer means the end.
--
-- A new returned column needs drop and create. The checks, their order, SECURITY INVOKER, search_path and
-- grants are those of 20261223230000. No page or route calls this function yet.
-- pgTAP: 093_eval_evidence_reads.

begin;

drop function public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer);

create function public.read_eval_source_chunks_v1(
  p_organisation_id uuid,
  p_source_version_id uuid,
  p_page integer,
  p_from_index integer,
  p_chunk_id uuid,
  p_limit integer
) returns table (
  o_file_name text,
  o_version_number integer,
  o_chunk_id uuid,
  o_chunk_index integer,
  o_locator jsonb,
  o_body_text text,
  o_data_class text,
  o_next_index integer
)
-- volatile, not stable: it sets the tenant scope (FAQ-0011).
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
declare
  -- Read before the first statement overwrites it (cite_source_object_v1's shape).
  v_arrived_scope uuid := public.current_organisation_id();
  v_from integer := coalesce(p_from_index, 0);
  v_limit integer := coalesce(p_limit, 25);
  c_max_chars constant integer := 12000;
begin
  perform public.set_tenant_scope(p_organisation_id);

  if v_arrived_scope is not null and v_arrived_scope <> p_organisation_id then
    raise exception 'read_eval_source_chunks_v1: this transaction is already scoped to another organization (§4.1, #163)'
      using errcode = '28000';
  end if;
  if num_nonnulls(p_page, p_from_index, p_chunk_id) > 1 then
    raise exception 'read_eval_source_chunks_v1: give only one of p_page, p_from_index and p_chunk_id'
      using errcode = '22023';
  end if;
  if p_page < 1 or p_from_index < 0 or p_limit < 1 or p_limit > 25 then
    raise exception 'read_eval_source_chunks_v1: p_page starts at 1, p_from_index at 0, and p_limit is 1 to 25'
      using errcode = '22023';
  end if;
  if not public.member_has_evals_review(p_organisation_id, 'read') then
    return;
  end if;

  if p_page is not null then
    select k.chunk_index into v_from
      from public.knowledge_chunks k
     where k.source_version_id = p_source_version_id
       and k.organisation_id = p_organisation_id
       and (k.locator ->> 'page')::numeric >= p_page
     order by (k.locator ->> 'page')::numeric, k.chunk_index
     limit 1;
    if not found then
      return;
    end if;
  elsif p_chunk_id is not null then
    select k.chunk_index into v_from
      from public.knowledge_chunks k
     where k.id = p_chunk_id
       and k.source_version_id = p_source_version_id
       and k.organisation_id = p_organisation_id;
    if not found then
      return;
    end if;
  end if;

  return query
    -- One chunk more than the limit, to know whether another follows.
    with found as (
      select v.payload ->> 'filename' as file_name, v.version_number, k.id, k.chunk_index, k.locator,
             k.body_text, k.data_class
        from public.source_versions v
        join public.knowledge_sources s
          on s.id = v.source_id
         and s.organisation_id = v.organisation_id
        join public.knowledge_chunks k
          on k.source_version_id = v.id
         and k.organisation_id = v.organisation_id
       where v.id = p_source_version_id
         and v.organisation_id = p_organisation_id
         and v.state = 'published'
         and s.lifecycle_state = 'active'
         and k.chunk_index >= v_from
       order by k.chunk_index
       limit v_limit + 1
    ), measured as (
      select f.*,
             row_number() over w as place,
             sum(char_length(f.body_text) + char_length(f.locator::text)) over w as chars,
             lead(f.chunk_index) over w as next_index
        from found f
      window w as (order by f.chunk_index)
    )
    select m.file_name, m.version_number, m.id, m.chunk_index, m.locator, m.body_text, m.data_class, m.next_index
      from measured m
     where m.place <= v_limit
       and (m.place = 1 or m.chars <= c_max_chars)
     order by m.chunk_index;
end;
$$;
comment on function public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer) is
  'Up to 25 consecutive chunks and about 12,000 characters of a published source version the caller may read, from an index, a page or a chunk, for an evals.review holder choosing or checking evidence (#674, ADR-0018). o_next_index is the chunk after the row, null after the last one. SECURITY INVOKER. No row, and no reason, for anything withheld.';
revoke execute on function public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer) to authenticated;

commit;
