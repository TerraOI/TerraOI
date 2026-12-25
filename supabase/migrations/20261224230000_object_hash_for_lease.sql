-- T-212, #613: a file swapped after upload verification is never parsed.
--
-- Between the server's hash of an upload and the registration of its version, the uploader can still
-- replace the object. Extraction then read the second file under the first file's hash. Both extraction
-- workers now hash the bytes they read and compare them with source_versions.content_hash, so the lease
-- holder has to be told that hash.
--
-- object_ref_for_lease_v2 is object_ref_for_lease_v1 (20261120212000_ocr_job_leases.sql, its only
-- definition) with one more column, o_content_hash. The lease check, the security settings and the
-- grants are v1's. v1 stays until no deployed worker calls it.
--
-- abort_reasons() is the list of 20261120217000_chunk_publish.sql plus content_hash_mismatch. It has a
-- name of its own because a mismatch may be tampering, and operators must be able to tell.
-- Acceptance tests: supabase/tests/database/148_object_hash_for_lease.test.sql, 045 (181).

begin;

create or replace function job_api.object_ref_for_lease_v2(
  p_token_hash text,
  p_job_id uuid,
  p_lease_token text,
  p_fence bigint
) returns table (
  o_found boolean, o_object_ref text, o_data_class text, o_executor text, o_content_hash text
)
language plpgsql security definer set search_path = job_api, public, pg_temp
as $fn$
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'worker credential digest is required' using errcode = '22023';
  end if;

  -- The key and the hash are read from the version row the lease points at, so neither can be asked for
  -- by name or steered by request input.
  select v.object_ref, j.data_class, j.executor, v.content_hash
    into o_object_ref, o_data_class, o_executor, o_content_hash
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
                    and j.organisation_id = any (c.organisations))
   limit 1;

  if not found then
    -- No existence signal: another tenant's job id, an expired lease, a stale fence and a revoked
    -- credential all give this one answer.
    o_found := false;
    o_object_ref := null;
    o_data_class := null;
    o_executor := null;
    o_content_hash := null;
  else
    o_found := true;
  end if;
  return next;
end;
$fn$;

revoke execute on function job_api.object_ref_for_lease_v2(text, uuid, text, bigint)
  from public, anon, authenticated, service_role;
grant execute on function job_api.object_ref_for_lease_v2(text, uuid, text, bigint)
  to toi_job_api;

comment on function job_api.object_ref_for_lease_v2(text, uuid, text, bigint) is
  'The object key of the leased job''s object and the SHA-256 recorded for it at capture, under the same compare as every mutating call and only for an executor the version''s class clears. The worker hashes the bytes it reads and refuses to parse them unless they match (#613). SQL never mints a URL; the workers/ deployment signs this key for 60 seconds under ADR-0011 and never stores or logs the result.';

create or replace function job_api.abort_reasons() returns text[]
language sql immutable set search_path = job_api, public, pg_temp
as $fn$
  select array[
    'abandoned_by_worker', 'source_revoked', 'unsupported_document', 'object_missing',
    'quality_failed', 'operator_cancel', 'clearance_refused', 'embedding_route_unavailable',
    'content_hash_mismatch'
  ]::text[]
$fn$;

revoke execute on function job_api.abort_reasons()
  from public, anon, authenticated, service_role;

commit;
