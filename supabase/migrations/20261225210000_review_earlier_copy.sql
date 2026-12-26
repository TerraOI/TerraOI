-- T-205 with T-213 / #643 (owner decision, 2026-12-23): the reviewer sees that an identical file was revoked or
-- rejected before, and when.
--
-- Since 20261225140000 a file can be uploaded again after its copy was revoked or rejected. The new document
-- goes through review like any other, so the reviewer has to know about the earlier decision.
--
-- list_knowledge_review_queue_v2 is v1's answer with three more columns. It calls v1, so who may read the queue,
-- what it lists and its order stay in one place. v1 does not change, because the deployed page refuses an
-- answer with a column it does not know. Deploy this before the app.
--
-- The earlier copy is the latest version with the same content that a person withdrew: rejected in review, or
-- revoked (a copy in `deleting` or `deleted` too). It may be in any collection of the tenant that the reviewer
-- can read; a copy in another collection is not reported and leaves no sign. A copy that only failed in
-- processing was judged by nobody and is not reported. The reason and the names of people are not returned.
--
-- pgTAP: 151_review_earlier_copy.

begin;

-- The unique index on live content leads with the collection and leaves the dead copies out.
create index source_versions_content on public.source_versions (organisation_id, content_hash);

create function public.list_knowledge_review_queue_v2(p_organisation_id uuid)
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
  earlier_collection_name text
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
           earlier.outcome, earlier.at, earlier.collection_name
      -- v1 refuses a caller who is not an active member (28000) or may not review (42501).
      from public.list_knowledge_review_queue_v1(p_organisation_id) with ordinality as q
      join public.source_versions waiting
        on waiting.id = q.source_version_id and waiting.organisation_id = v_organisation
      left join lateral (
        select happened.outcome, happened.at, c.name as collection_name
          from public.source_versions old
          join public.knowledge_collections c
            on c.id = old.collection_id and c.organisation_id = old.organisation_id
          left join public.knowledge_review_decisions d
            on d.source_version_id = old.id and d.organisation_id = old.organisation_id and d.decision = 'reject'
          cross join lateral (values
            ('rejected', d.decided_at),
            ('revoked', case when old.state in ('revoked', 'deleting', 'deleted') then old.revoked_at end)
          ) as happened(outcome, at)
         where old.organisation_id = v_organisation
           and old.content_hash = waiting.content_hash
           and old.id <> waiting.id
           and happened.at is not null
           and public.collection_is_readable(old.collection_id)
         order by happened.at desc, old.id
         limit 1
      ) earlier on true
     order by q.ordinality;
end;
$$;

comment on function public.list_knowledge_review_queue_v2(uuid) is
  'list_knowledge_review_queue_v1 plus the latest identical file that was rejected or revoked, in any collection the caller can read: earlier_outcome (rejected or revoked), earlier_at, earlier_collection_name; all three null when there is none (#643). Same callers, rows and order as v1.';

revoke all on function public.list_knowledge_review_queue_v2(uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_knowledge_review_queue_v2(uuid) to authenticated;

commit;
