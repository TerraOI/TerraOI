-- T-212, #613: hand the extraction worker the hash that was recorded when the upload was checked.
--
-- An uploader can delete and re-insert the object under the same key after the server has checked the
-- bytes and before the version is registered. Extraction then read a file nobody had checked, under a
-- version whose content_hash describes another one. The worker now hashes what it reads, and it needs
-- the recorded hash for that.
--
-- object_ref_for_lease_v2 is object_ref_for_lease_v1 (20261120212000_ocr_job_leases.sql) with
-- content_hash added to the same row, under the same lease check. v1 stays until no deployed Worker
-- calls it. abort_reasons() keeps its eight codes (20261120217000_chunk_publish.sql) and gains
-- content_hash_mismatch, apart from quality_failed because it may mean tampering.
-- Acceptance tests: supabase/tests/database/045_ingestion_jobs.test.sql (181, 195-200).

begin;

create or replace function job_api.abort_reasons() returns text[]
language sql immutable set search_path = job_api, public, pg_temp
as $fn$
  select array[
    'abandoned_by_worker', 'source_revoked', 'unsupported_document', 'object_missing',
    'quality_failed', 'operator_cancel', 'clearance_refused', 'embedding_route_unavailable',
    'content_hash_mismatch'
  ]::text[]
$fn$;

create function job_api.object_ref_for_lease_v2(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint
) returns table (o_found boolean, o_object_ref text, o_content_hash text, o_data_class text, o_executor text)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;

  select v.object_ref, v.content_hash, j.data_class, j.executor
    into o_object_ref, o_content_hash, o_data_class, o_executor
    from public.ingestion_jobs j
    join public.source_versions v
      on v.id = j.source_version_id and v.organisation_id = j.organisation_id
   where j.id = p_job_id
     and j.lease_token = p_lease_token
     and j.lease_fence = p_fence
     and j.status in ('leased', 'running')
     and j.lease_expires_at > now()
     and v.state not in ('revoked', 'deleting', 'deleted')
     and job_api.executor_clears_class(j.executor, j.data_class)
     and exists (select 1 from job_api.worker_credentials c
                  where c.token_hash = p_token_hash and c.revoked_at is null
                    and c.executor = j.executor
                    and j.organisation_id = any (c.organisations));

  -- One answer for every refusal: which arm failed is not the caller's to know.
  o_found := found;
  return next;
end;
$fn$;

revoke all on function job_api.object_ref_for_lease_v2(text, uuid, text, bigint)
  from public, anon, authenticated, service_role;
grant execute on function job_api.object_ref_for_lease_v2(text, uuid, text, bigint) to toi_job_api;

commit;
