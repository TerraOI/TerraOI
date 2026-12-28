-- T-214, #556: every granted open of a cited source leaves one audit row.
--
-- `cite_source_object_v1` writes the row in the transaction that returns the object key, and before it does.
-- If the row cannot be written, the call fails and the file does not open. A row means that access was
-- granted, not that the file was read to the end. No row is written for a refused open, or for a source
-- that has no file.
--
-- pgTAP: `187_source_opens.test.sql`; access itself stays in `038_cite_source_object.test.sql`.

begin;

create table public.source_opens (
  id bigint generated always as identity primary key,
  organisation_id uuid not null,
  reader_user_id uuid not null,
  source_version_id uuid not null,
  chunk_id uuid not null,
  -- A reviewer opening a waiting file (#848) adds its own kind in its own migration.
  kind text not null check (kind in ('citation')),
  opened_at timestamptz not null default now(),
  constraint source_opens_version_fk
    foreign key (source_version_id, organisation_id)
    references public.source_versions (id, organisation_id) on delete restrict
);
comment on table public.source_opens is
  'Append-only: one row for each time a reader was given a cited file (#556, ADR-0014). Holds no quote, file name, object key or question. A direct Storage read with the member''s own token is not recorded.';
-- The five keys of #687 block a deletion. These two columns have no key for that reason.
comment on column public.source_opens.reader_user_id is
  'auth.uid() of the reader. No foreign key: the record must not block deleting a person. Retention and erasure follow #687.';
comment on column public.source_opens.chunk_id is
  'The cited passage. No foreign key: erasing a document deletes its passages and keeps its version row (#687).';

alter table public.source_opens enable row level security;
-- No policy and no grant: cite_source_object_v1 is the only writer, and no role reads the table in M1.
revoke all on table public.source_opens from public, anon, authenticated, service_role;

create function public.source_opens_refuse_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'source open records are append-only (#556)' using errcode = '23514';
end;
$$;
revoke execute on function public.source_opens_refuse_change() from public, anon, authenticated, service_role;

create trigger source_opens_append_only before update or delete on public.source_opens
  for each row execute function public.source_opens_refuse_change();
create trigger source_opens_no_truncate before truncate on public.source_opens
  for each statement execute function public.source_opens_refuse_change();

/**
 * The object behind a cited chunk, or no row; and one `source_opens` row when there is a file to open.
 * SECURITY DEFINER since #556, because no tenant role may write that table. Row policies no longer apply
 * here, so the query calls the rule that the chunk policy uses (`source_version_content_is_readable`) and
 * the Storage reader predicate. set_tenant_scope refuses a caller who is not an active member. Every reason
 * to withhold gives the same empty result. `o_object_ref` must not reach a browser (FAQ-0031).
 */
create or replace function public.cite_source_object_v1(
  p_organisation_id uuid,
  p_chunk_id uuid
) returns table (o_source_version_id uuid, o_object_ref text, o_media_type text)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  -- Read before the first statement overwrites it (search_corpus_v1's and authorize_source_access_v1's shape).
  v_arrived_scope uuid := public.current_organisation_id();
begin
  perform public.set_tenant_scope(p_organisation_id);

  if v_arrived_scope is not null and v_arrived_scope <> p_organisation_id then
    raise exception 'cite_source_object_v1: this transaction is already scoped to another organization (§4.1, #163)'
      using errcode = '28000';
  end if;

  select v.id, v.object_ref, v.payload ->> 'media_type'
    into o_source_version_id, o_object_ref, o_media_type
    from public.knowledge_chunks c
    join public.source_versions v
      on v.id = c.source_version_id and v.organisation_id = c.organisation_id
   where c.id = p_chunk_id
     and c.organisation_id = p_organisation_id
     and v.state = 'published'
     and public.source_version_content_is_readable(v.id)
     and public.user_may_read_knowledge_object(v.object_ref);
  if not found then
    return;
  end if;

  -- A null media type means there is no file (ADR-0014 Decision 6), so nothing is opened.
  if o_media_type is not null then
    insert into public.source_opens (organisation_id, reader_user_id, source_version_id, chunk_id, kind)
    values (p_organisation_id, auth.uid(), o_source_version_id, p_chunk_id, 'citation');
  end if;
  return next;
end;
$$;

comment on function public.cite_source_object_v1(uuid, uuid) is
  'F24 citation open, SQL half (#296, #556, ADR-0014): the object key of the published version behind a chunk the caller may read now, or no row. Records the open in source_opens first; if that fails, the call fails. p_organisation_id first; scope via set_tenant_scope (FAQ-0011). Null organisation: 22023; not an active member, or a transaction scoped elsewhere: 28000. Called on every open; the key stays on the server.';

commit;
