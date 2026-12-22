-- #674 (T-312; ADR-0018 slice 2): what a reviewer needs to pick a passage, and to see that an approval no
-- longer holds. Follows eval_evidence_binding (slice 1). Edits no merged migration: eval_case_source_state
-- is redefined with `create or replace`, and read_eval_source_chunks_v1 is new.
--
--   * read_eval_source_chunks_v1: a published document, 25 chunks at a time, from an index, a page or a
--     chunk. Search finds a passage (exact_lookup_v1, search_corpus_v1); neither opens the document around it.
--   * eval_case_source_state gains one value, `evidence_outdated`: every source is current, but
--     eval_case_sources_current says the stored evidence no longer holds. In practice a source's class was
--     raised above the case's after the approval.
--
-- Everything that already asks for `none` or `current` follows without being redefined: the two reads
-- report such a case as drafted, the export leaves it out, RLS hides its eval_results, and
-- review_eval_case_v1 refuses to approve it (23514). approve_eval_case_with_evidence_v1 refuses only
-- `revoked`, so it is the way back.
-- A client that parses source_state strictly must know the new value before this is applied.
-- pgTAP: 093_eval_evidence_reads.

-- ---------------------------------------------------------------- eval_case_source_state
-- The body in eval_case_source_readability with one line added, after `revoked` and `superseded`, which say
-- more. What is left for it there is exactly the evidence half of eval_case_sources_current.
-- It applies to every case that holds evidence, a pilot, must-refuse or out-of-scope draft included.
-- approve_eval_case_with_evidence_v1 does not take those, so such a draft can only be rejected. No normal
-- writer makes one.
-- Cost: each call reads the payload's references and joins their sources twice. The list pays it per case,
-- and the eval_results policy per row. Fine at pilot size; measure it before large result reads.
create or replace function public.eval_case_source_state(p_case_id uuid)
returns text language sql stable security definer set search_path = public, pg_temp as $$
  select case
           when cardinality(named.refs) = 0 then 'none'
           when src.any_revoked then 'revoked'
           when src.any_superseded then 'superseded'
           when not public.eval_case_sources_current(c.id) then 'evidence_outdated'
           else 'current'
         end
    from public.eval_cases c
   cross join lateral (select public.eval_case_source_refs(c.payload) as refs) as named
   cross join lateral (
     select bool_and(coalesce(
              v.state in ('published', 'superseded', 'revoked')
              and s.lifecycle_state in ('active', 'revoked')
              and public.source_audience_allows(v.source_id), false)) as all_in_audience,
            bool_or(v.state = 'revoked' or s.lifecycle_state = 'revoked') as any_revoked,
            bool_or(v.state = 'superseded') as any_superseded
       from unnest(named.refs) as r(ref)
       left join public.source_versions v
         on v.id = case
                     when r.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then r.ref::uuid
                   end
        and v.organisation_id = c.organisation_id
       left join public.knowledge_sources s
         on s.id = v.source_id
        and s.organisation_id = v.organisation_id
   ) as src
   where c.id = p_case_id
     and c.organisation_id = public.current_organisation_id()
     and public.is_active_member(c.organisation_id)
     and coalesce(src.all_in_audience, true)
     and not exists (
       select 1
         from public.agent_run_evidence e
        where e.run_id = c.derived_from_run_id
          and e.organisation_id = c.organisation_id
          and e.source_version_id is not null
          and not public.source_version_is_readable(e.source_version_id)
     )
     and case
           when c.data_class in ('public', 'internal') then true
           when c.origin = 'pilot' then
             c.created_by = auth.uid()
             or exists (
               select 1
                 from public.agent_run_evidence e
                 join public.source_versions ev
                   on ev.id = e.source_version_id and ev.organisation_id = e.organisation_id
                 join public.knowledge_sources es
                   on es.id = ev.source_id and es.organisation_id = ev.organisation_id
                 join public.knowledge_collections k
                   on k.id = es.collection_id and k.organisation_id = es.organisation_id
                where e.run_id = c.derived_from_run_id
                  and e.organisation_id = c.organisation_id
                  and (k.project_id is not null
                       or exists (select 1
                                    from public.source_acl_bindings b
                                   where b.source_id = es.id
                                     and b.organisation_id = es.organisation_id))
             )
           else cardinality(named.refs) > 0
         end;
$$;
comment on function public.eval_case_source_state(uuid) is
  'Source half of eval case access (#306, ADR-0016): null when the case is withheld from the caller or does not exist; otherwise none, current, superseded or revoked for the source versions it names, or evidence_outdated when those are current but its stored evidence no longer holds (ADR-0018). Only none and current may be approved by review_eval_case_v1 or exported. EXECUTE is granted to authenticated because RLS evaluates it as the querying role; it does not check evals.review.';
revoke execute on function public.eval_case_source_state(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.eval_case_source_state(uuid) to authenticated;
comment on function public.list_eval_cases_v1(uuid, text) is
  'Scoped list of eval cases for reviewers (evals.review read+) who are in the audience of the sources they name (#306, ADR-0016). A case whose source was revoked or superseded, or whose evidence no longer holds (ADR-0018), is listed as drafted, with source_state saying which. Empty when unscoped or unentitled.';

-- ---------------------------------------------------------------- read_eval_source_chunks_v1
/**
 * Consecutive chunks of one published source version, for a reviewer choosing a quote or checking a stored
 * one. Starts at `p_from_index`, or at the first chunk on `p_page` (the next page that has one, when none
 * starts there), or at `p_chunk_id` (a stored locator has the id, not the index), or at the beginning; giving
 * more than one is an error. `p_limit` is 1 to 25, 25 when null. The next page starts at the last
 * `o_chunk_index` + 1; fewer rows than the limit means the end.
 *
 * SECURITY INVOKER: the caller's RLS is the ceiling, and it also needs evals.review. An unknown, unpublished
 * or unreadable version, a chunk that is unknown or not in that version, and a caller without the permission
 * all get no row. Bad arguments are refused before the version is looked at (22023). Not an active member, or a transaction scoped elsewhere: 28000.
 */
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
  o_data_class text
)
-- volatile, not stable: it sets the tenant scope (FAQ-0011).
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
declare
  -- Read before the first statement overwrites it (cite_source_object_v1's shape).
  v_arrived_scope uuid := public.current_organisation_id();
  v_from integer := coalesce(p_from_index, 0);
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
    select v.payload ->> 'filename', v.version_number, k.id, k.chunk_index, k.locator, k.body_text, k.data_class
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
     limit coalesce(p_limit, 25);
end;
$$;
comment on function public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer) is
  'Up to 25 consecutive chunks of a published source version the caller may read, from an index, a page or a chunk, for an evals.review holder choosing or checking evidence (#674, ADR-0018). SECURITY INVOKER. No row, and no reason, for anything withheld.';
revoke execute on function public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.read_eval_source_chunks_v1(uuid, uuid, integer, integer, uuid, integer) to authenticated;
