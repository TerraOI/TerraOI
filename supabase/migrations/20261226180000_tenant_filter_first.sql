-- T-114 (#918, supervisor finding of 2026-12-26): the list of readable versions looks only at the caller's tenant.
--
-- `organisation_id = public.current_organisation_id()` costs a function call for each row, so Postgres rates it as
-- more expensive than the access rule beside it. When it reads the whole table, which it does once the table has
-- statistics, it therefore asked the access rule first, for the versions of every tenant.
--
-- `(select ...)` works the organisation out once, before the scan. The comparison is then cheap, so it runs first,
-- and an index on the organisation can still be used.
--
-- Who may read what does not change: source_version_content_is_readable still decides for each version, and it
-- checks the tenant itself. The signature, the grant and the policies that call this function stay as they are.
-- Covered by 155_passage_read_policies.

create or replace function public.readable_content_version_ids()
returns setof uuid language sql stable security definer set search_path = public, pg_temp as $$
  select v.id
    from public.source_versions v
   where v.organisation_id = (select public.current_organisation_id())
     and public.source_version_content_is_readable(v.id);
$$;
