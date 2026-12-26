-- T-302 / #683 (owner decision, 2026-12-23): the reviewer sees that an identical note was rejected or revoked
-- before, and when. 20261225210000 does this for the document queue (#643). This is the submission queue.
--
-- list_knowledge_submissions_v2 is v1's answer with three more columns. It calls v1, so the rows, their order
-- and who may read them stay in one place. v1 does not change: the deployed page refuses an answer with a
-- column it does not know, and knowledge_submission_names_v1 reads it. Deploy this before the app.
--
-- v2 is SECURITY INVOKER, unlike list_knowledge_review_queue_v2. v1 leaves the reader check to the row policies,
-- so a SECURITY DEFINER caller would switch that check off. The earlier copies need a definer, because no
-- policy shows a decided note to a reviewer. earlier_decided_copies is that part alone.
--
-- An earlier copy has the same SHA-256 that review_knowledge_submission_v1 stores, in any collection of the
-- tenant. The latest of these is reported:
--   * a note that a reviewer rejected. It has no source version;
--   * a version that was rejected in review or revoked (`deleting` and `deleted` too), from a note or a document.
-- A withdrawn note and a version that only failed in processing were judged by nobody and do not count.
--
-- The copy is reported only to a reviewer who may read it now, and leaves no sign otherwise. Its collection has
-- to be readable, and:
--   * for a rejected note, every version it cites, as in the reviewer policy (#673);
--   * for a version, the project audience of its source, and for an approved note also the rule of #938.
-- The reason and the names of people are not returned.
--
-- pgTAP: 171_note_earlier_copy.

begin;

-- digest(text) is immutable, convert_to is not. In a UTF-8 database both give the hash that the approval stores.
-- The organisation is not in the index: the function below looks a copy up by its hash alone.
create index knowledge_submissions_rejected_content on public.knowledge_submissions
  (encode(extensions.digest(proposed_text, 'sha256'), 'hex'))
  where state = 'rejected';

create function public.earlier_decided_copies(p_content_hashes text[])
returns table (content_hash text, outcome text, decided_at timestamptz, collection_name text)
language sql stable security definer set search_path = public, pg_temp as $$
  with wanted as (
    select distinct u.hash
      from unnest(p_content_hashes) as u(hash)
     where public.user_may_review_knowledge(public.current_organisation_id())
  ), copies as materialized (
    select w.hash, found.*
      from wanted w
     cross join lateral (
       select s.id, s.collection_id, 'rejected' as outcome, s.reviewed_at as at, s.cited_source_version_ids as cited_ids
         -- `offset 0` compares the organisation on the rows found. Otherwise the planner may choose an index that
         -- starts with the organisation, and hash every rejected note of the tenant for each row (7 s for 20,000).
         from (select * from public.knowledge_submissions r
                where r.state = 'rejected'
                  and encode(extensions.digest(r.proposed_text, 'sha256'), 'hex') = w.hash offset 0) s
        where s.organisation_id = public.current_organisation_id()
          and public.collection_is_readable(s.collection_id)
       union all
       select v.id, v.collection_id, happened.outcome, happened.at, '{}'::uuid[]
         from public.source_versions v
         join public.knowledge_sources k
           on k.id = v.source_id and k.organisation_id = v.organisation_id
         left join public.knowledge_review_decisions d
           on d.source_version_id = v.id and d.organisation_id = v.organisation_id and d.decision = 'reject'
        cross join lateral (values
          ('rejected', d.decided_at),
          ('revoked', case when v.state in ('revoked', 'deleting', 'deleted') then v.revoked_at end)
        ) as happened(outcome, at)
        where v.organisation_id = public.current_organisation_id()
          and v.content_hash = w.hash
          and happened.at is not null
          and public.collection_is_readable(v.collection_id)
          and public.source_audience_allows(v.source_id)
          -- source_is_readable has the same condition, but it also refuses every revoked source.
          and case
                when k.kind = 'note' and k.external_id like 'knowledge\_submission/%'
                  then public.approved_note_is_readable(k.organisation_id, k.id)
                else true
              end
     ) as found
  ), cited as materialized (
    -- Each cited version is checked once per call, not once per copy (#983). `materialized` matters: without it
    -- the planner checks before it removes the repeats.
    select distinct u.id from copies cross join lateral unnest(copies.cited_ids) as u(id)
  ), readable as materialized (
    select cited.id from cited where public.source_version_is_readable(cited.id)
  )
  select distinct on (copies.hash) copies.hash, copies.outcome, copies.at, c.name
    from copies
    join public.knowledge_collections c on c.id = copies.collection_id
   where not exists (
           select 1 from unnest(copies.cited_ids) as u(id)
            where (u.id in (select readable.id from readable)) is not true
         )
   order by copies.hash, copies.at desc, copies.id;
$$;

comment on function public.earlier_decided_copies(text[]) is
  'For each content hash, the latest note or source version with that content that was rejected or revoked in the transaction''s tenant and that the caller may read now: outcome (rejected or revoked), when, and the collection''s name (#683). No row for a caller who may not review, and none for a copy the caller cannot read. SECURITY DEFINER because no policy shows a decided note to a reviewer.';

revoke all on function public.earlier_decided_copies(text[]) from public, anon, authenticated, service_role;
grant execute on function public.earlier_decided_copies(text[]) to authenticated;

create function public.list_knowledge_submissions_v2(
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
  has_more boolean,
  earlier_outcome text,
  earlier_at timestamptz,
  earlier_collection_name text
)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  perform public.set_tenant_scope(p_organisation_id);

  return query
    with listed as materialized (
      select l.*,
             case when p_scope = 'review'
                  then encode(extensions.digest(l.proposed_text, 'sha256'), 'hex') end as content_hash
        -- v1 refuses a caller who is not an active member (28000) and an unknown scope (22023).
        from public.list_knowledge_submissions_v1(p_organisation_id, p_scope) with ordinality as l
    )
    select l.id, l.collection_id, l.collection_name, l.project_id, l.kind, l.proposed_text, l.data_class, l.state,
           l.cited_source_version_ids, l.author_user_id, l.created_at, l.review_reason, l.has_more,
           earlier.outcome, earlier.decided_at, earlier.collection_name
      from listed l
      left join public.earlier_decided_copies(
             (select array_agg(listed.content_hash) from listed)
           ) as earlier
        on earlier.content_hash = l.content_hash
     order by l.ordinality;
end;
$$;

comment on function public.list_knowledge_submissions_v2(uuid, text) is
  'list_knowledge_submissions_v1 plus, in the review scope, the latest identical note or document that was rejected or revoked and that the caller may read: earlier_outcome (rejected or revoked), earlier_at, earlier_collection_name; all three null when there is none, and in the own scope (#683). Same callers, rows and order as v1. SECURITY INVOKER.';

revoke all on function public.list_knowledge_submissions_v2(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.list_knowledge_submissions_v2(uuid, text) to authenticated;

commit;
