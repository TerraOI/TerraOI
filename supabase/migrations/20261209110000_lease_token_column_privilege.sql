-- T-211, R-2 fix (red-team suite 110; ruling https://github.com/TerraOI/TerraOI/issues/299, FAQ-0028;
-- tracked by #469). Ported from #291's 20261125150000_lease_token_column_privilege.sql under a new
-- timestamp, with the explicit column revoke the ruling adds.
--
-- A lease token is a capability: with it and the fence, a holder can renew, complete or abort the job
-- through the job API. Members read their tenant's jobs under ingestion_jobs_scoped_read, and
-- 20261105070000_knowledge_core.sql grants `select on public.ingestion_jobs to authenticated` at table
-- level. A table-level SELECT covers every column, and PostgreSQL cannot subtract one column from it:
-- `revoke select (lease_token)` alone is a no-op while the table grant stands. So this migration:
--   1. revokes the table-level SELECT on public.ingestion_jobs from authenticated;
--   2. grants column-level SELECT to authenticated on every other column, listed explicitly
--      (lease_fence stays readable: it is a counter, not a capability);
--   3. revokes SELECT (lease_token) explicitly as well, so the intent is on record.
--
-- Nothing else changes. anon holds nothing on the table (knowledge_core revokes it) and service_role
-- holds nothing (20261120212000_ocr_job_leases.sql); neither is named here. The RLS policy is
-- untouched. Columns added later are NOT readable by members until a migration grants them by name.
--
-- FAQ-0028 audit: no SECURITY INVOKER function reads public.ingestion_jobs. Every function that does
-- (the job_api lease, renew, complete, abort, retarget, object-ref, chunk-write, publish and dispatch
-- functions; the knowledge-upload, capture and review-publish RPCs; the guard triggers) is SECURITY
-- DEFINER and runs as the table owner, so the workers still reach lease_token. No view selects from
-- the table, and no code in src/ or workers/ reads it over the Data API. A member-token `select *`
-- (PostgREST `select=*`) on ingestion_jobs now fails with 42501; reads must name columns.
-- Tests: supabase/tests/database/045_ingestion_jobs.test.sql 182-183 and
-- supabase/tests/database/110_red_team_bait.test.sql 51.

revoke select on table public.ingestion_jobs from authenticated;

grant select (
  id,
  organisation_id,
  source_version_id,
  stage,
  executor,
  status,
  data_class,
  parser_generation,
  index_generation,
  attempt,
  lease_expires_at,
  last_error,
  created_at,
  updated_at,
  completed_at,
  lease_fence
) on public.ingestion_jobs to authenticated;

revoke select (lease_token) on public.ingestion_jobs from authenticated;
