-- T-213, #848 (owner decision, 2026-12-24; ADR-0028): a reviewer opens the uploaded file of a document that
-- waits for their review.
--
--   1. user_may_review_knowledge_object(text): the rule, with no tenant scope, because Storage runs without one.
--   2. A select policy of its own on storage.objects. The policy for published files does not change.
--   3. open_review_file_v1: the object key for the server, asked on every click, and one source_opens row.
--
-- pgTAP: 189_review_file_open; 187 for the record's table.

begin;

-- ---------------------------------------------------------------- 1. the rule
/**
 * True while the caller may review the waiting version that holds this object. These are the checks of
 * read_knowledge_review_text_v1 (ADR-0022), written without a scope: an active member with review permission
 * in the version's own organisation, an active source, and its project. A version with no media type has no
 * file (ADR-0014 Decision 6). SECURITY DEFINER, and it answers only about the caller.
 */
create function public.user_may_review_knowledge_object(p_object_name text)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.source_versions v
      join public.knowledge_sources s
        on s.id = v.source_id and s.organisation_id = v.organisation_id
     where v.object_ref = p_object_name
       and v.state = 'awaiting_review'
       and v.payload ->> 'media_type' is not null
       and s.lifecycle_state = 'active'
       and public.is_active_member(v.organisation_id)
       and public.user_may_review_knowledge(v.organisation_id)
       and public.source_audience_allows(v.organisation_id, v.source_id)
  );
$$;
comment on function public.user_may_review_knowledge_object(text) is
  'Storage predicate for a reviewer (#848, ADR-0028): the object belongs to a version that waits for review and that the caller may review. Runs without a tenant scope, as Storage does. Ends when the version is published, rejected or revoked.';
revoke execute on function public.user_may_review_knowledge_object(text)
  from public, anon, authenticated, service_role;
grant execute on function public.user_may_review_knowledge_object(text) to authenticated;

-- ---------------------------------------------------------------- 2. the Storage policy
create policy knowledge_objects_reviewer_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'knowledge'
    and public.user_may_review_knowledge_object(name)
  );

-- ---------------------------------------------------------------- 3. the record of a reviewer's open
-- The table is from #556. A reviewer opens a whole file, so there is no cited passage.
alter table public.source_opens alter column chunk_id drop not null;
alter table public.source_opens drop constraint source_opens_kind_check;
alter table public.source_opens add constraint source_opens_kind_check check (kind in ('citation', 'review'));
alter table public.source_opens add constraint source_opens_citation_has_chunk
  check ((kind = 'citation') = (chunk_id is not null));
comment on table public.source_opens is
  'Append-only: one row for each time a person was given a file: kind citation (#556, ADR-0014) or review, before a decision (#848, ADR-0028). Holds no quote, file name, object key or question. A direct Storage read with the member''s own token is not recorded.';
comment on column public.source_opens.chunk_id is
  'The cited passage; null for a review. No foreign key: erasing a document deletes its passages and keeps its version row (#687).';

/**
 * The object of a waiting document, or no row; and one `source_opens` row before the key is returned. If the
 * record cannot be written, the call fails. Every reason to withhold gives the same empty result, a caller
 * without review permission included. `o_object_ref` must not reach a browser (FAQ-0031).
 */
create function public.open_review_file_v1(
  p_organisation_id uuid,
  p_source_version_id uuid
) returns table (o_object_ref text, o_media_type text)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  -- Read before set_tenant_scope overwrites it, as in cite_source_object_v1.
  v_arrived_scope uuid := public.current_organisation_id();
begin
  perform public.set_tenant_scope(p_organisation_id);
  if v_arrived_scope is not null and v_arrived_scope <> p_organisation_id then
    raise exception 'open_review_file_v1: this transaction is already scoped to another organization (§4.1, #163)'
      using errcode = '28000';
  end if;

  select v.object_ref, v.payload ->> 'media_type'
    into o_object_ref, o_media_type
    from public.source_versions v
   where v.id = p_source_version_id
     and v.organisation_id = p_organisation_id
     and public.user_may_review_knowledge_object(v.object_ref);
  if not found then
    return;
  end if;

  insert into public.source_opens (organisation_id, reader_user_id, source_version_id, kind)
  values (p_organisation_id, auth.uid(), p_source_version_id, 'review');
  return next;
end;
$$;
comment on function public.open_review_file_v1(uuid, uuid) is
  'A reviewer opens the uploaded file of a waiting document (#848, ADR-0028), SQL half: the object key, or no row. Records the open in source_opens first; if that fails, the call fails. Null organisation: 22023; not an active member, or a transaction scoped elsewhere: 28000. Called on every open; the key stays on the server.';
revoke execute on function public.open_review_file_v1(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.open_review_file_v1(uuid, uuid) to authenticated;

commit;
