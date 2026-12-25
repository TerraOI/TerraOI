-- T-211 PR-1 — the job API, the artifact home and the reconciler
-- (supabase/migrations/20261120212000_ocr_job_leases.sql). Plan §7.2 (extraction executors), §7.5
-- (bounded retries, dead letter, reconciler), §13 (the box is outbound-only), §12.4; F12, F32.
-- Rulings pinned here: #99 (max_attempts, inline reclaim, `failed` as the dead letter, the reconciler,
-- duplicate dispatch), #134 (the credential digest inside the same compare as tenant, version, stage,
-- token and fence; retarget owned by the cloud worker), #135 (a credential carries exactly one
-- executor), #146 (object_ref_for_lease_v1 refuses a foreign tenant, an expired lease, a stale fence
-- and a revoked credential), #51 (artifacts keyed by the job's generations), #66 (retarget is an
-- UPDATE against the existing row, never a second job row).
--
-- Structure follows the supervisor's review of PR #12 (B5), as 040 does: every mutation a worker or a
-- member must not be able to make is asserted under that role, and the privileged-path assertions pin
-- the guard trigger, so dropping a grant or a guard fails a test instead of passing quietly. No psql
-- meta-commands and no dynamic SQL: pg_prove executes this file, so every call is a plain SQL call
-- through a SECURITY INVOKER helper that reports the SQLSTATE.
--
-- Fixtures are inserted in this transaction and rolled back with it. `created_at` is explicit on every
-- job row because the lease is `order by created_at limit 1` and a test that names the job taken must
-- depend on the fixture, not on the clock. The load-bearing assertions name ids and counts rather
-- than accepting an empty result: `is_empty` alone would also pass if a fixture had failed to insert.
--
-- Synthetic hashes only (AGENTS.md §4.7): doubled md5 of a marker string, the 64-hex shape the column
-- requires. They are digests of nothing; no real credential exists in this repository.
begin;
create extension if not exists pgtap with schema extensions;

-- Each pgTAP file is its own `begin; … rollback;`, and `supabase test db` runs the directory in file
-- name order (000 → 045 → 050), so this file sees the seed and every earlier file's rollback.
-- `plan(200)` equals the number of assertions this file executes: 200 numbered messages, 1..200, each
-- one top-level assertion statement. Verified mechanically against the file before pushing; #143's
-- review was the plan-count trap, and `is(have, want)` is the argument order used here. 134-139 are
-- the #152 byte-path policy; 140-154 are Round-1 B1–B3 / N1 on #149; 165-170 enumerate the worker
-- role's whole privilege surface (T-211 box "worker role selects only its own views/functions");
-- 171-175 close #314's N1-N3 (platform-schema ACLs, memberships, attributes, default ACLs, a
-- non-empty universe); 176-179 close #376's N1 (171's ACL arms read real entries), 180 its N2 (the
-- ACLs of objects outside any schema) and 181 #314's N4 (the exact job_api EXECUTE set); 182-183
-- close R-2 (#299 ruling, #469: members cannot read lease_token); 184 the version side of a retarget;
-- 185-187 the token arm of completion alone and the stage arm of retarget; 189-194 the box's own five
-- attempts after a retarget, and the repair of the jobs left without one (#675); 195-200 the recorded hash with the object key (#613).
select plan(200);

-- ---------------------------------------------------------------- helpers
create function pg_temp.syn_hash(p_seed text) returns text
language sql immutable as $fn$
  select md5('t211-synthetic-' || p_seed) || md5('t211-synthetic-' || p_seed || '-tail');
$fn$;

-- The catalogue, extension and Supabase platform schemas, plus every session's temp schemas: the
-- schemas 165-170 leave out of toi_job_api's privilege enumeration (their PUBLIC grants are the
-- platform's, not this repo's). One list, so the six enumerations cannot drift apart.
create function pg_temp.is_platform_schema(p_nspname name) returns boolean
language sql immutable as $fn$
  select p_nspname in ('pg_catalog', 'information_schema', 'pg_toast', 'extensions',
                       'auth', 'storage', 'realtime', 'cron', 'graphql', 'graphql_public',
                       'vault', 'pgbouncer', 'net', 'supabase_functions', 'pgsodium',
                       'pgsodium_masks', 'supabase_migrations', '_realtime', '_analytics')
      or p_nspname like 'pg\_temp%' or p_nspname like 'pg\_toast\_temp%';
$fn$;

-- SECURITY INVOKER on purpose: the RPCs are SECURITY DEFINER, but a call made under a request role
-- has to surface a missing grant as a SQLSTATE instead of a pass (the 040 idiom).
create function pg_temp.try_scope(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.set_tenant_scope(p_organisation_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_lease(p_token_hash text, p_stage text, p_seconds integer) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from job_api.lease_parse_job_v1(p_token_hash, p_stage, p_seconds);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_renew(p_token_hash text, p_job_id uuid, p_lease_token text,
                                  p_fence bigint, p_seconds integer) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from job_api.renew_parse_lease_v1(p_token_hash, p_job_id, p_lease_token,
                                                p_fence, p_seconds);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_complete(p_token_hash text, p_job_id uuid, p_lease_token text,
                                     p_fence bigint, p_source_version_id uuid, p_stage text,
                                     p_index_generation integer, p_artifacts jsonb) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from job_api.complete_parse_job_v1(p_token_hash, p_job_id, p_lease_token, p_fence,
                                                 p_source_version_id, p_stage, p_index_generation,
                                                 p_artifacts, null, null);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_abort(p_token_hash text, p_job_id uuid, p_lease_token text,
                                  p_fence bigint, p_reason text) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from job_api.abort_parse_job_v1(p_token_hash, p_job_id, p_lease_token, p_fence, p_reason);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_retarget(p_token_hash text, p_job_id uuid, p_lease_token text,
                                     p_fence bigint, p_reason text) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from job_api.retarget_extract_job_v1(p_token_hash, p_job_id, p_lease_token,
                                                   p_fence, p_reason);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_objref(p_token_hash text, p_job_id uuid, p_lease_token text,
                                   p_fence bigint) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from job_api.object_ref_for_lease_v1(p_token_hash, p_job_id, p_lease_token, p_fence);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- Direct writes, for the constraints that must hold whatever the caller: the fence CHECK, and the
-- artifact table's own guard, CHECKs and unique key.
create function pg_temp.try_fence_lower(p_job_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    update public.ingestion_jobs set lease_fence = -1 where id = p_job_id;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_artifact_insert(p_organisation_id uuid, p_source_version_id uuid,
                                            p_class text, p_parser_generation text,
                                            p_artifact_index integer) returns text
language plpgsql security invoker as $fn$
begin
  begin
    insert into public.extraction_artifacts (
      organisation_id, source_version_id, stage, parser_generation, index_generation,
      artifact_index, body_text, producer, data_class, fence
    ) values (
      p_organisation_id, p_source_version_id, 'extract', p_parser_generation, 1,
      p_artifact_index, 'Synthetic probe text, never stored (the write below is expected to fail).',
      'local_box', p_class, 0
    );
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_artifact_update(p_source_version_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    update public.extraction_artifacts
       set body_text = 'edited in place, which the guard must refuse'
     where source_version_id = p_source_version_id and artifact_index = 0;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures
-- Two extra versions so the artifact and reconciler arms have rows of their own: V9 in `extracting`
-- with a job, V10 in `extracting` with **no** job at all (the `missing_job` finding). Column list
-- mirrors supabase/seed.sql:145-172, the shape the merged version triggers accept.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000009', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-t211-scan-0009',
   '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000010', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-t211-scan-0010',
   '00000000-0000-4000-8000-0000000000a1');

insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation, body_text
) values
  ('71000000-0000-4000-8000-000000000009', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000009', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('v9'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000009/v9.pdf',
   'extracting', 'v1', null),
  ('71000000-0000-4000-8000-000000000010', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000010', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('v10'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000010/v10.pdf',
   'extracting', 'v1', null);

-- Credentials: one executor and one tenant each, plus a revoked one. #134's "one credential per
-- executor" is this row's `executor` column, and #135's isolation follows straight from it.
insert into job_api.worker_credentials (label, token_hash, executor, organisations, revoked_at) values
  ('syn-box-company1', pg_temp.syn_hash('box-c1'), 'local_box',
   array['11111111-1111-4111-8111-111111111111']::uuid[], null),
  ('syn-box-company2', pg_temp.syn_hash('box-c2'), 'local_box',
   array['22222222-2222-4222-8222-222222222222']::uuid[], null),
  ('syn-cloud-company1', pg_temp.syn_hash('cloud-c1'), 'cloud_worker',
   array['11111111-1111-4111-8111-111111111111']::uuid[], null),
  ('syn-box-revoked', pg_temp.syn_hash('box-revoked'), 'local_box',
   array['11111111-1111-4111-8111-111111111111']::uuid[], now());

-- Job fixtures. The stage-key columns (organisation, version, stage, parser_generation,
-- index_generation) are distinct from supabase/seed.sql:230-240 by construction.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values
  -- the oldest company1 box job: the first lease box1 is expected to take
  ('95000000-0000-4000-8000-0000000000a1', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000001', 'extract', 'local_box', 'queued', 'public', 't211a', 1,
   1, null, null, 0, now() - interval '30 minutes'),
  -- company1's cloud job: complete / object_ref / retarget target
  ('95000000-0000-4000-8000-0000000000a2', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000001', 'extract', 'cloud_worker', 'queued', 'public', 't211b', 1,
   1, null, null, 0, now() - interval '18 minutes'),
  -- company2's box job: invisible to company1's credential
  ('95000000-0000-4000-8000-0000000000a3', '22222222-2222-4222-8222-222222222222',
   '72000000-0000-4000-8000-000000000001', 'extract', 'local_box', 'queued', 'client_confidential',
   't211c', 1, 1, null, null, 0, now() - interval '17 minutes'),
  -- expired lease over the attempt cap: the sweep dead-letters it
  ('95000000-0000-4000-8000-0000000000a4', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000001', 'extract', 'cloud_worker', 'leased', 'public', 't211d', 1,
   6, 'expired-holder-token-aaaaaaaa', now() - interval '20 minutes', 7, now() - interval '3 days'),
  -- expired lease under the cap: the sweep reclaims it, and the fence bump is what refuses the
  -- abandoned holder afterwards
  ('95000000-0000-4000-8000-0000000000a5', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000009', 'extract', 'cloud_worker', 'leased', 'public', 't211e', 1,
   5, 'abandoned-holder-token-bbb', now() - interval '10 minutes', 5, now() - interval '4 days'),
  -- queued but over the cap (a crafted state: the sweep only moves leased/running rows). Oldest of
  -- all, so if the cap arm were dropped the very first cloud lease would name this job instead.
  ('95000000-0000-4000-8000-0000000000a6', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000001', 'extract', 'cloud_worker', 'queued', 'public', 't211f', 1,
   6, null, null, 0, now() - interval '4 hours'),
  -- a client_confidential box job on the project-scoped version: the box clears the class, and the
  -- artifact set it writes is what the member-side RLS assertions then read
  ('95000000-0000-4000-8000-0000000000a7', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000002', 'extract', 'local_box', 'queued', 'client_confidential',
   't211g', 1, 1, null, null, 0, now() - interval '5 minutes'),
  -- an index-stage row: extract leases must never take it; index leases (T-113) may
  ('95000000-0000-4000-8000-0000000000a8', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000001', 'index', 'cloud_worker', 'queued', 'public', 't211h', 1,
   1, null, null, 0, now() - interval '2 minutes');

-- Result tables. Everything below is filled by postgres — the job-API functions are granted to
-- `toi_job_api` and to no request role, so a member's attempt to reach them is asserted through a
-- helper's SQLSTATE, and a member's read of an artifact is asserted by the query itself, under RLS.
create temp table t_lease (n int, found boolean, job_id uuid, organisation_id uuid,
                          source_version_id uuid, stage text, executor text, parser_generation text,
                          index_generation int, data_class text, lease_token text, fence bigint,
                          attempt int);
create temp table t_done (case_name text, outcome text, artifact_count int, event_id uuid);
create temp table t_act (case_name text, outcome text, executor text, status text, fence bigint,
                         expires_at timestamptz, found boolean, object_ref text, data_class text);
create temp table t_out (case_name text, result text);

-- ================================================================ 1-22 shape and privilege surface
select has_table('public', 'extraction_artifacts',
  '1 the artifact home #51 ruled exists');
select has_column('public', 'ingestion_jobs', 'lease_fence',
  '2 lease_fence is the one column added to the merged job table');
select ok((select count(*) = 1 from pg_constraint
            where conname = 'ingestion_jobs_lease_fence_nonnegative'),
  '3 and it carries its own non-negative constraint rather than a convention inside the RPCs');
insert into t_out values ('fence_negative', pg_temp.try_fence_lower('95000000-0000-4000-8000-0000000000a1'));
select is((select result from t_out where case_name = 'fence_negative'), '23514',
  '4 a negative fence is refused by the constraint, so no later function can invent one');
select ok((select relrowsecurity from pg_class
            where oid = 'public.extraction_artifacts'::regclass),
  '5 the new public table has RLS enabled (000_guardrails, AGENTS §4.2)');
select has_table('job_api', 'worker_credentials',
  '6 the credential table lives in the non-exposed schema, not in public (#134)');
select ok((select count(*) = 2 from pg_attribute
            where attrelid = 'public.extraction_artifacts'::regclass
              and attname in ('fence', 'producer')),
  '7 artifacts record which fence wrote them and which executor produced them (#135)');
select ok((select count(*) = 1 from pg_constraint
            where conname = 'extraction_artifacts_source_version_fk'),
  '8 the tenant boundary is a composite (source_version_id, organisation_id) FK (ADR-0005 §4)');
select is(has_table_privilege('anon', 'public.extraction_artifacts', 'select'), false,
  '9 anon reads no artifact');
select is(has_table_privilege('authenticated', 'public.extraction_artifacts', 'select'), false,
  '10 and no request role holds the read either: nothing on main reads artifact rows yet, so the grant '
  || 'waits for the PR that has a consumer to name it (#149 review; #60''s rule that privilege changes '
  || 'are standalone and visible)');
select is(has_table_privilege('service_role', 'public.extraction_artifacts', 'insert'), false,
  '11 even the service key cannot insert an artifact: complete_parse_job_v1 is the only writer '
  || '(AGENTS §4.2, ADR-0011)');
select is(has_table_privilege('service_role', 'public.ingestion_jobs', 'update'), false,
  '12 and it holds no write on the job row either, which is what keeps the #146 Storage key out of '
  || 'SQL (ADR-0005 §1 Fact 1; precedent 20261105210000_intake_service_role.sql:6-8)');
select is(has_table_privilege('anon', 'job_api.worker_credentials', 'select'), false,
  '13 no request role reads the credential table');
select is(has_table_privilege('authenticated', 'job_api.worker_credentials', 'select'), false,
  '14 not even a signed-in member');
select is(has_table_privilege('service_role', 'job_api.worker_credentials', 'select'), false,
  '15 not the service key');
select is(has_table_privilege('toi_job_api', 'job_api.worker_credentials', 'select'), false,
  '16 and neither does the worker role: the digest is matched inside SECURITY DEFINER functions, so a '
  || 'leaked JOB_DB credential cannot enumerate credentials (ADR-0005 §8)');
select is(has_table_privilege('anon', 'job_api.reconciler_findings', 'select'), false,
  '17 the reconciler is not a request-role surface');
select is(has_table_privilege('authenticated', 'job_api.reconciler_findings', 'select'), false,
  '18 nor a member surface: reconciliation is an owner path, and its dashboard is T-405');
select is(has_table_privilege('toi_job_api', 'job_api.reconciler_findings', 'select'), false,
  '19 a worker fixes its queue by leasing, not by reading the tenant''s whole backlog');
select ok(has_function_privilege('toi_job_api', 'job_api.lease_parse_job_v1(text,text,integer)', 'execute'),
  '20 the worker role is granted EXECUTE by name (FAQ-0010, #134)');
select is_empty($jobapifn$
  select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as function
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'job_api' and p.prokind = 'f'
     and (has_function_privilege('anon', p.oid, 'EXECUTE')
          or has_function_privilege('authenticated', p.oid, 'EXECUTE')
          or has_function_privilege('service_role', p.oid, 'EXECUTE'))
$jobapifn$, '21 no function in job_api is executable by anon, authenticated or service_role: the '
   || 'by-name revoke rule 001 polices in public is applied to the non-exposed schema too');
select is_empty($jobapi$
  select p.proname from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'job_api' and p.prosecdef
     and not exists (select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) c
                      where c like 'search_path=%')
$jobapi$, '22 every SECURITY DEFINER function in job_api pins search_path, as 000_guardrails requires '
   || 'of public — the guardrail is not scoped to one schema by accident');

-- ================================================================ 23-41 lease: one job at a time,
-- ================================================================ oldest first, right tenant, right
-- ================================================================ executor, bounded input
insert into t_lease
  select 1, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-c1'), 'extract', 300);
select is((select found::text from t_lease where n = 1), 'true', '23 a queued job is leased');
select is((select job_id::text from t_lease where n = 1), '95000000-0000-4000-8000-0000000000a1',
  '24 the oldest eligible job for this credential''s tenants and executor is the one taken, which is '
  || 'a fact of the fixture''s created_at, not of the clock');
select ok(char_length((select lease_token from t_lease where n = 1)) between 8 and 128,
  '25 the issued token fits the merged column CHECK (knowledge_core.sql:374) and the contract bound');
select is((select fence::text from t_lease where n = 1), '1', '26 a lease bumps lease_fence (ADR-0005 §3)');
select is((select attempt::text from t_lease where n = 1), '2',
  '27 and attempt, which stays bookkeeping: outside the stage key on purpose (#68, #16 N3)');
select is((select executor from t_lease where n = 1), 'local_box',
  '28 the lease reports the executor from the row, so a worker cannot be handed a job it may not run');
select is((select status from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a1'), 'leased', '29 the row is now leased');
select ok((select lease_token is not null and lease_expires_at > now() from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a1'),
  '30 the lease pair is written together and expires in the future (knowledge_core.sql:392-393)');
select ok((select lease_fence = 1 and attempt = 2 from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a1'),
  '31 the bumps are on the row, not only in the return value');
-- company1 has exactly two box jobs. The second call must take the other company1 job (a7, the
-- confidential scan) and must **not** take company2's identically-shaped job a3 — the pair of
-- assertions below is the "no cross-tenant existence signal" proof, because lease never names a job:
-- it shows what the credential's view of the queue contains. The third call then reports no work.
insert into t_lease
  select 2, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-c1'), 'extract', 300);
select is((select job_id::text from t_lease where n = 2), '95000000-0000-4000-8000-0000000000a7',
  '32 the second lease for this credential takes the other company1 box job, and the executor and class '
  || 'of that job are no obstacle for the tenant''s own box (plan §13)');
select is((select status || '/' || (lease_token is null)::text from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a3'), 'queued/true',
  '33 company2''s queued box job is still untouched and unleasable by this credential: a job that '
  || 'exists in another tenant is simply not in this view (AGENTS §4.2, #13(2))');
insert into t_lease
  select 3, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-c1'), 'extract', 300);
select is((select found::text from t_lease where n = 3), 'false',
  '34 with both company1 box jobs taken, this credential is told there is nothing to do — the same '
  || 'answer an empty queue gives, and never a hint about the job it cannot see');
-- Renumbering note: box2's own lease is the *fourth* call below, and the two assertions above are why
-- it is needed: it shows a3 is leasable at all, by the right credential.
insert into t_lease
  select 4, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-c2'), 'extract', 300);
select is((select job_id::text from t_lease where n = 4), '95000000-0000-4000-8000-0000000000a3',
  '35 company2''s own credential does lease that same job, so the refusal above was tenancy and not '
  || 'the row''s shape');
insert into t_lease
  select 5, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('cloud-c1'), 'extract', 300);
select is((select job_id::text from t_lease where n = 5), '95000000-0000-4000-8000-0000000000a5',
  '36 the first cloud lease takes the reclaimed under-cap job and not the older over-cap one: drop '
  || 'the cap arm and this names 9500…a6, which is the starvation ADR-0005 §5b describes');
select is((select parser_generation from t_lease where n = 5), 't211e',
  '37 the lease hands back the generation the worker must complete against, so the completion can be '
  || 'checked rather than trusted');
select is((select status from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a4'), 'failed',
  '38 an expired lease over the cap is dead-lettered to failed — a state, never a deletion (#99)');
select is((select last_error from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a4'), 'retries_exhausted',
  '39 with the named reason the reconciler and T-405 will read');
select ok((select lease_token is null and lease_expires_at is null from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a4'),
  '40 and its lease pair is cleared together');
select is((select status || '/' || attempt::text from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a6'), 'queued/6',
  '41 the sweep only moves leased/running rows: a queued row is left alone, and the cap is enforced at '
  || 'lease time by exclusion, not by rewriting history');
select is((select count(*) from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a6'
              and status = 'queued')::text, '1',
  '42 the capped row stays in the table for a human (and for the reconciler), rather than vanishing');
insert into t_out values
  ('bad_hash', pg_temp.try_lease('not-a-hash', 'extract', 300)),
  ('bad_stage', pg_temp.try_lease(pg_temp.syn_hash('box-c1'), 'validate', 300)),
  ('null_stage', pg_temp.try_lease(pg_temp.syn_hash('box-c1'), null, 300)),
  ('lease_short', pg_temp.try_lease(pg_temp.syn_hash('box-c1'), 'extract', 5)),
  ('lease_long', pg_temp.try_lease(pg_temp.syn_hash('box-c1'), 'extract', 7200));
select is((select result from t_out where case_name = 'bad_hash'), '22023',
  '43 a malformed credential digest is a safe input error, decided before any row is read');
select is((select result from t_out where case_name = 'bad_stage')
          || '/' || (select result from t_out where case_name = 'null_stage'), '22023/22023',
  '44 validate (and null) stages stay refused: extract/index/publish are the open lease stages '
  || '(publish is cloud_worker only; T-213 owns review/revoke policy later)');
select is((select result from t_out where case_name = 'lease_short')
          || '/' || (select result from t_out where case_name = 'lease_long'), '22023/22023',
  '45 lease seconds are bounded, because the reconciler''s stuck threshold is derived from the same '
  || 'maximum and an unbounded lease would make that number meaningless');

-- ================================================================ 44-49 renew
insert into t_act
  select 'renew_ok', o_outcome, null, null, o_fence, o_expires_at, null, null, null
    from job_api.renew_parse_lease_v1(pg_temp.syn_hash('box-c1'),
         '95000000-0000-4000-8000-0000000000a1',
         (select lease_token from t_lease where n = 1),
         (select fence from t_lease where n = 1), 600);
select is((select outcome from t_act where case_name = 'renew_ok'), 'renewed',
  '46 the holder can extend its own lease');
select is((select status from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a1'), 'leased',
  '47 renew moves only the expiry, not the state machine');
select ok((select expires_at > now() + interval '5 minutes' from t_act
            where case_name = 'renew_ok'),
  '48 and the new expiry is the requested horizon, server-side, not a clock the worker reports');
insert into t_out values
  ('renew_wrong_token', pg_temp.try_renew(pg_temp.syn_hash('box-c1'),
    '95000000-0000-4000-8000-0000000000a1', 'wrong-lease-token-ccccccccc',
    (select fence from t_lease where n = 1), 600)),
  ('renew_wrong_fence', pg_temp.try_renew(pg_temp.syn_hash('box-c1'),
    '95000000-0000-4000-8000-0000000000a1', (select lease_token from t_lease where n = 1), 99, 600)),
  ('renew_other_tenant', pg_temp.try_renew(pg_temp.syn_hash('box-c1'),
    '95000000-0000-4000-8000-0000000000a3',
    (select lease_token from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'),
    (select lease_fence from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'), 600)),
  ('renew_unknown_job', pg_temp.try_renew(pg_temp.syn_hash('box-c1'),
    '00000000-0000-4000-8000-000000000000', 'anything-at-all-12345678', 1, 600));
select is((select result from t_out where case_name = 'renew_wrong_token'), 'ok',
  '49 note: the RPC answers refused rather than raising, so this helper reports the call succeeding — '
  'the refusal itself is asserted by name in 48-50 below, which is the honest reading of a soft answer');
insert into t_act
  select 'renew_a', o_outcome, null, null, null, null, null, null, null
    from job_api.renew_parse_lease_v1(pg_temp.syn_hash('box-c1'),
         '95000000-0000-4000-8000-0000000000a1', 'wrong-lease-token-ccccccccc',
         (select fence from t_lease where n = 1), 600);
insert into t_act
  select 'renew_b', o_outcome, null, null, null, null, null, null, null
    from job_api.renew_parse_lease_v1(pg_temp.syn_hash('box-c1'),
         '95000000-0000-4000-8000-0000000000a1', (select lease_token from t_lease where n = 1), 99, 600);
insert into t_act
  select 'renew_c', o_outcome, null, null, null, null, null, null, null
    from job_api.renew_parse_lease_v1(pg_temp.syn_hash('box-c1'),
         '95000000-0000-4000-8000-0000000000a3',
         (select lease_token from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'),
         (select lease_fence from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'), 600);
insert into t_act
  select 'renew_d', o_outcome, null, null, null, null, null, null, null
    from job_api.renew_parse_lease_v1(pg_temp.syn_hash('box-c1'),
         '00000000-0000-4000-8000-000000000000', 'anything-at-all-12345678', 1, 600);
select is((select outcome from t_act where case_name = 'renew_a'), 'refused',
  '50 another worker''s lease cannot be renewed with a different lease token');
select is((select outcome from t_act where case_name = 'renew_b'), 'refused',
  '51 nor with a stale fence, even with the right token');
select is((select outcome || '/' || (select outcome from t_act where case_name = 'renew_d') from t_act
            where case_name = 'renew_c'), 'refused/refused',
  '52 company1''s credential cannot renew company2''s live lease, and an unknown job id answers exactly '
  || 'like another tenant''s: renew never reveals which one it was (#134 puts the credential arm in the '
  || 'same statement as the token and fence; knowledge_uploads.sql:368-372 discipline)');

-- ================================================================ 51-67 complete: the only artifact
-- ================================================================ write path, and its idempotency
insert into t_done
  select 'complete_cloud', o_outcome, o_artifact_count, o_event_id
    from job_api.complete_parse_job_v1(
      pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000a5',
      (select lease_token from t_lease where n = 5), (select fence from t_lease where n = 5),
      '71000000-0000-4000-8000-000000000009', 'extract', 1,
      '[{"artifact_index":0,"body_text":"Synthetic scanned page one: trace spacing a quarter metre.",
        "locator":{"page":1,"section":"Line one"},"confidence":0.87},
       {"artifact_index":1,"body_text":"Synthetic scanned page two: couplant degraded at chainage 12.",
        "locator":{"page":2,"table":"chainage"}}]'::jsonb,
      '["synthetic parse warning"]'::jsonb, 0.9);
select is((select outcome from t_done where case_name = 'complete_cloud'), 'completed',
  '53 a live lease completes');
select is((select artifact_count::text from t_done where case_name = 'complete_cloud'), '2',
  '54 and reports the set it wrote');
select is((select count(*) from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000009')::text, '2',
  '55 two located rows in the table #51 ruled, named by version and counted rather than merely non-empty');
select is((select parser_generation || '/' || stage || '/' || index_generation::text
             from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000009'
              and artifact_index = 0), 't211e/extract/1',
  '56 the generations come from the **job row**, never from the caller: §4''s unique key would otherwise '
  || 'let a completion claim a generation that never ran');
select is((select producer from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000009'
              and artifact_index = 0), 'cloud_worker',
  '57 producer is the credential''s executor (#135), which is what makes "who read these bytes" answerable');
select is((select data_class from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000009'
              and artifact_index = 0), 'public',
  '58 the class propagates from the job row: a caller cannot lower it here (§6.2, AGENTS §4.4)');
select is((select jsonb_typeof(locator -> 'page') from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000009'
              and artifact_index = 0), 'number',
  '59 the locator shape is the merged chunk shape, so a page locator cannot arrive as a string '
  || '(knowledge_core.sql:242-248)');
select is((select confidence::text from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000009'
              and artifact_index = 0), '0.870',
  '60 the per-row OCR confidence wins over the job-level one, inside numeric(4,3) (F12, F32)');
select is((select fence::text from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000009'
              and artifact_index = 0), '7',
  '61 the artifact carries the fence of the compare that succeeded, which is what abort matches '
  || 'against when it clears a dead writer''s partial output');
select is((select count(*) from public.outbox_events
            where aggregate_type = 'ingestion_job'
              and aggregate_id = '95000000-0000-4000-8000-0000000000a5')::text, '1',
  '62 exactly one outbox event, in the transaction that changed the aggregate (§7.2 step 1)');
select is((select event_type from public.outbox_events
            where aggregate_type = 'ingestion_job'
              and aggregate_id = '95000000-0000-4000-8000-0000000000a5'),
  'knowledge.ingestion_job.extract_succeeded',
  '63 named to fit the merged event_type shape (knowledge_core.sql:409) so a dispatcher can match it');
select is((select status from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a5'), 'succeeded',
  '64 the job is succeeded and the lease is released');
select ok((select lease_token is null and lease_expires_at is null and completed_at is not null
             from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a5'),
  '65 pair cleared together, completion recorded');
insert into t_done
  select 'complete_again', o_outcome, o_artifact_count, o_event_id
    from job_api.complete_parse_job_v1(
      pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000a5',
      (select lease_token from t_lease where n = 5), (select fence from t_lease where n = 5),
      '71000000-0000-4000-8000-000000000009', 'extract', 1,
      '[{"artifact_index":0,"body_text":"Synthetic scanned page one: trace spacing a quarter metre.",
        "locator":{"page":1,"section":"Line one"}}]'::jsonb, null, null);
select is((select outcome from t_done where case_name = 'complete_again'), 'already_completed',
  '66 a duplicate delivery is a named no-op, not an error and not a second run');
select is((select count(*) from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000009')::text, '2',
  '67 still one artifact set: the packet''s "the same completion delivered twice is a no-op"');
select is((select count(*) from public.outbox_events
            where aggregate_type = 'ingestion_job'
              and aggregate_id = '95000000-0000-4000-8000-0000000000a5')::text, '1',
  '68 and one outbox event, which is what at-least-once dispatch needs (§7.5)');
insert into t_out values
  ('wrong_version', pg_temp.try_complete(pg_temp.syn_hash('box-c1'),
    '95000000-0000-4000-8000-0000000000a1', (select lease_token from t_lease where n = 1),
    (select fence from t_lease where n = 1), '71000000-0000-4000-8000-000000000010', 'extract', 1,
    '[{"artifact_index":0,"body_text":"probe"}]'::jsonb)),
  ('wrong_stage', pg_temp.try_complete(pg_temp.syn_hash('box-c1'),
    '95000000-0000-4000-8000-0000000000a1', (select lease_token from t_lease where n = 1),
    (select fence from t_lease where n = 1), '71000000-0000-4000-8000-000000000001', 'index', 1,
    '[{"artifact_index":0,"body_text":"probe"}]'::jsonb)),
  ('stale_generation', pg_temp.try_complete(pg_temp.syn_hash('box-c1'),
    '95000000-0000-4000-8000-0000000000a1', (select lease_token from t_lease where n = 1),
    (select fence from t_lease where n = 1), '71000000-0000-4000-8000-000000000001', 'extract', 7,
    '[{"artifact_index":0,"body_text":"probe"}]'::jsonb));
select is((select result from t_out where case_name = 'wrong_version'), '42501',
  '69 a completion naming a version the job is not for is refused with the same code as a foreign job');
select is((select result from t_out where case_name = 'wrong_stage')
          || '/' || (select result from t_out where case_name = 'stale_generation'), '42501/42501',
  '70 and so are a wrong stage and a superseded indexGeneration: the packet asks for both, and '
  || 'docs/contracts/knowledge-and-jobs.md:35 requires the re-check on every call');

-- ================================================================ 69-76 fencing: two arms, two
-- ================================================================ different failures
-- Simulate elapsed time honestly: move the expiry into the past rather than sleeping on it.
update public.ingestion_jobs set lease_expires_at = now() - interval '1 second'
  where id = '95000000-0000-4000-8000-0000000000a1';
insert into t_act
  select 'abandoned_renew', o_outcome, null, null, null, null, null, null, null
    from job_api.renew_parse_lease_v1(pg_temp.syn_hash('box-c1'),
         '95000000-0000-4000-8000-0000000000a1', (select lease_token from t_lease where n = 1),
         (select fence from t_lease where n = 1), 600);
select is((select outcome from t_act where case_name = 'abandoned_renew'), 'refused',
  '71 an abandoned lease is refused by the server-side expiry arm: the fence alone would not refuse it, '
  || 'because nobody re-leased this job and its token and fence still match (ADR-0005 §3, corrected)');
select is(pg_temp.try_complete(pg_temp.syn_hash('box-c1'), '95000000-0000-4000-8000-0000000000a1',
         (select lease_token from t_lease where n = 1), (select fence from t_lease where n = 1),
         '71000000-0000-4000-8000-000000000001', 'extract', 1,
         '[{"artifact_index":0,"body_text":"late write"}]'::jsonb), '42501',
  '72 the late completion of a partitioned box is a refusal, not a write');
select is((select count(*) from public.extraction_artifacts
            where job_id = '95000000-0000-4000-8000-0000000000a1')::text, '0',
  '73 and it left no artifact behind');
insert into t_lease
  select 6, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-c1'), 'extract', 300);
select is((select job_id::text from t_lease where n = 6), '95000000-0000-4000-8000-0000000000a1',
  '74 lease expiry makes the job claimable again — the packet''s failure box, via the inline sweep');
select is((select fence::text from t_lease where n = 6), '3',
  '75 and the reclaim bumped the fence first, which is what makes the old pair stale by construction '
  || '(#99: a sweep that did not bump would leave the abandoned holder''s write live)');
insert into t_act
  select 'stale_objref', null, null, null, null, null, o_found, o_object_ref, null
    from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('box-c1'),
         '95000000-0000-4000-8000-0000000000a1', (select lease_token from t_lease where n = 1),
         (select fence from t_lease where n = 1));
select is((select found::text from t_act where case_name = 'stale_objref'), 'false',
  '76 a superseded holder gets no object key either (#146: the ref follows the lease, not the request)');
select is(pg_temp.try_complete(pg_temp.syn_hash('box-c1'), '95000000-0000-4000-8000-0000000000a1',
         (select lease_token from t_lease where n = 1), (select fence from t_lease where n = 1),
         '71000000-0000-4000-8000-000000000001', 'extract', 1,
         '[{"artifact_index":0,"body_text":"superseded write"}]'::jsonb), '42501',
  '77 nor may the superseded holder complete: this is the arm a fence alone provides, and it is '
  || 'independent of the clock');

-- ================================================================ 76-83 abort, and the partial
-- ================================================================ output of a dead writer
insert into t_act
  select 'abort_named', o_outcome, null, o_status, null, null, null, null, null
    from job_api.abort_parse_job_v1(pg_temp.syn_hash('box-c1'), '95000000-0000-4000-8000-0000000000a1',
         (select lease_token from t_lease where n = 6), (select fence from t_lease where n = 6),
         'source_revoked');
select is((select outcome from t_act where case_name = 'abort_named'), 'aborted',
  '78 a live lease aborts with a named reason');
select is((select status from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a1'), 'cancelled',
  '79 into cancelled, a value the merged state CHECK already offers (knowledge_core.sql:362-363): this '
  || 'migration adds no state to a merged table');
select is((select last_error from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a1'), 'source_revoked',
  '80 with the reason in last_error, inside its 1..500 CHECK, and no free text');
select is(pg_temp.try_abort(pg_temp.syn_hash('box-c1'), '95000000-0000-4000-8000-0000000000a7',
         'token-not-issued-123456789', 1, 'the document said to stop'), '22023',
  '81 an abort reason outside job_api.abort_reasons() is refused: a free-text reason is a channel for '
  || 'document-derived text into job metadata (AGENTS §4.8, #99''s closed vocabulary)');
select ok((select count(*) = 0 from unnest(job_api.abort_reasons()) u
            where u !~ '^[a-z0-9_]{1,64}$'),
  '82 every named abort code fits the shape the column and any later log line will hold');
select ok((select count(*) = 0 from unnest(job_api.retarget_reasons()) u
            where u !~ '^[a-z0-9_]{1,64}$'),
  '83 and the same for the retarget vocabulary, which is what T-212''s routing decision emits');
select ok((select 'no_text_layer' = any (job_api.retarget_reasons())
             and 'quality_failed' = any (job_api.retarget_reasons())
             and not ('the document said to stop' = any (job_api.abort_reasons()))),
  '84 the quality codes T-212 produces are in the retarget set, so the routing decision has a word to '
  || 'say, and a hostile sentence is not one');

-- ================================================================ 83-93 retarget: the cloud worker's
-- ================================================================ one-way door (#134, #66)
insert into t_lease
  select 7, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('cloud-c1'), 'extract', 300);
select is((select job_id::text from t_lease where n = 7), '95000000-0000-4000-8000-0000000000a2',
  '85 the next cloud lease takes company1''s remaining eligible cloud job (a6 is over the cap, a4 is '
  || 'failed, a5 is succeeded)');
insert into t_act
  select 'retarget_ok', o_outcome, o_executor, o_status, o_fence, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000a2', (select lease_token from t_lease where n = 7),
         (select fence from t_lease where n = 7), 'no_text_layer');
select is((select outcome from t_act where case_name = 'retarget_ok'), 'retargeted',
  '86 the cloud worker holding the lease can send its own extract job to the box (#66, #134)');
select is((select executor || '/' || status from t_act where case_name = 'retarget_ok'),
  'local_box/queued', '87 one-way to local_box and back to queued, where the box''s own credential will '
  || 'find it');
select is((select fence::text from t_act where case_name = 'retarget_ok'), '2',
  '88 and the fence is bumped: ADR-0005 §5''s race depends on this exact invariant, which #99 established '
  || 'for the sweep and #134 restates for retarget');
select ok((select lease_token is null and lease_expires_at is null
             from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a2'),
  '89 the lease pair is released together, so the abandoned holder cannot renew or complete afterwards');
select is((select last_error from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a2'), 'no_text_layer',
  '90 the reason is recorded on the row: a scan waiting for a box has to be explainable (§7.2 line 386)');
select is(pg_temp.try_retarget(pg_temp.syn_hash('box-c1'), '95000000-0000-4000-8000-0000000000a7',
         'irrelevant-token-12345678', 1, 'no_text_layer'), 'ok', '91 (helper call: a soft refusal is '
  || 'reported as a successful call, so the answers below are named)');
insert into t_act
  select 'retarget_by_box', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('box-c1'),
         '95000000-0000-4000-8000-0000000000a7', 'irrelevant-token-12345678', 1, 'no_text_layer');
insert into t_act
  select 'retarget_queued', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000a8', 'not-a-token-at-all-1234', 0, 'no_text_layer');
insert into t_act
  select 'retarget_local_box', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000a7', 'not-a-token-at-all-1234', 1, 'no_text_layer');
insert into t_act
  select 'retarget_other_tenant', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000a3', 'not-a-token-at-all-1234', 1, 'no_text_layer');
select is((select outcome || '/' || (select outcome from t_act where case_name = 'retarget_queued')
             from t_act where case_name = 'retarget_by_box'), 'refused/refused',
  '92 a box credential never retargets, and an unleased job cannot be retargeted: the decision belongs '
  || 'to the worker that gathered the evidence, from a live lease (#134). The packet''s "already-leased" '
  || 'wording for this negative was superseded by the same ruling, which requires the lease.');
select is((select outcome || '/' || (select outcome from t_act where case_name = 'retarget_other_tenant')
             from t_act where case_name = 'retarget_local_box'), 'refused/refused',
  '93 a job already on the box is not a target — nothing in this migration can move an executor back to '
  || 'cloud_worker, which is ADR-0005 §8''s first of three reasons third-party OCR is unreachable — and '
  || 'another tenant''s job answers like an unknown one');
select is((select executor from public.ingestion_jobs
            where id = '95000000-0000-4000-8000-0000000000a3'), 'local_box',
  '94 and the refused retarget changed nothing on the row it probed');
select is(pg_temp.try_retarget(pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000a2',
         'token-1234567890abcdef', 1, 'send it to a vendor'), '22023',
  '95 a reason outside the named vocabulary is refused, so "re-route to a third-party OCR service" is '
  || 'not a value anyone can express (§7.2 line 386, ADR-0005 §8)');

-- ================================================================ 94-105 the artifact table's own
-- ================================================================ constraints, and the member read path
-- (RLS, three negatives)
select is(pg_temp.try_artifact_insert('22222222-2222-4222-8222-222222222222',
         '71000000-0000-4000-8000-000000000009', 'public', 'v1', 0), '23503',
  '96 the composite FK refuses an artifact naming another tenant''s version outright (ADR-0005 §4, the '
  || 'mechanism knowledge_core.sql:263-265 uses for chunks)');
select is(pg_temp.try_artifact_insert('11111111-1111-4111-8111-111111111111',
         '71000000-0000-4000-8000-000000000002', 'public', 'v1', 1), '23514',
  '97 the guard trigger refuses an artifact below its parent''s class: a client_confidential version '
  || 'cannot yield a public artifact (§6.2, AGENTS §4.4)');
select is(pg_temp.try_artifact_insert('11111111-1111-4111-8111-111111111111',
         '71000000-0000-4000-8000-000000000009', 'restricted', 'v1', 2), '23514',
  '98 a restricted artifact is unwritable, matching the contract cut the route already honours '
  || '(src/contracts/provider-route.ts:172-175)');
select is(pg_temp.try_artifact_update('71000000-0000-4000-8000-000000000009'), '23514',
  '99 artifacts are insert-only: a correction is a new artifact set under a new generation, never an '
  || 'edit in place (§7.2)');
select is(pg_temp.try_artifact_insert('11111111-1111-4111-8111-111111111111',
         '71000000-0000-4000-8000-000000000009', 'public', 't211e', 0), '23505',
  '100 the generation-scoped unique key is what makes a double write impossible even if a compare were '
  || 'ever widened: the constraint, not the function, is the authority');

-- A client_confidential artifact set, written through the RPC by the tenant's own box, against the
-- project-scoped version — the read side is what the three AGENTS §4.2 negatives then check.
insert into t_lease
  select 8, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-c1'), 'extract', 300);
select is((select job_id::text from t_lease where n = 8), '95000000-0000-4000-8000-0000000000a2',
  '101 the retargeted job is now in the box''s queue and the tenant box takes it: that is what the '
  || 'one-way door is for (#66, #134) — and 9500…a1, cancelled above, is never offered again');
insert into t_done
  select 'complete_cc', o_outcome, o_artifact_count, o_event_id
    from job_api.complete_parse_job_v1(
      pg_temp.syn_hash('box-c1'), '95000000-0000-4000-8000-0000000000a7',
      (select lease_token from t_lease where n = 2), (select fence from t_lease where n = 2),
      '71000000-0000-4000-8000-000000000002', 'extract', 1,
      '[{"artifact_index":0,"body_text":"Synthetic site note, page one, read by the tenant box.",
        "locator":{"page":1,"section":"Site note"}}]'::jsonb, null, 0.95);
select is((select outcome from t_done where case_name = 'complete_cc'), 'completed',
  '102 the box clears client_confidential: it is the tenant''s own hardware (plan §13), and this is the '
  || 'path §12.4 leaves open for a confidential scan');
select is((select data_class from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000002' limit 1),
  'client_confidential', '103 and the artifact inherits the confidential class, not a milder one');

-- There is no request-role read on this table any more (test 10), so this group splits the guarantee
-- in two: the policy that will bound the eventual read is asserted against the catalog, and the three
-- AGENTS §4.2 negatives are asserted against the predicate that policy leans on, under the same
-- member identities the rest of this suite uses.
select ok(exists(select 1 from pg_policies
                   where schemaname = 'public' and tablename = 'extraction_artifacts'
                     and policyname = 'extraction_artifacts_scoped_read'
                     and cmd = 'SELECT' and permissive = 'PERMISSIVE'),
  '104 a permissive SELECT policy exists on the artifact home, so a future grant is bounded from day one');
select ok((select count(*) from pg_policies
             where tablename = 'extraction_artifacts' and cmd <> 'SELECT') = 0
          and not has_table_privilege('authenticated', 'public.extraction_artifacts', 'insert'),
  '105 and no write path exists at either layer: no INSERT, UPDATE or DELETE policy is attached, and no '
  || 'member holds INSERT, so a later read grant cannot open a write by accident (#13(1), FAQ-0004)');
select ok((select pg_get_expr(polqual, polrelid) from pg_policy
             where polrelid = 'public.extraction_artifacts'::regclass
               and polname = 'extraction_artifacts_scoped_read') like '%is_active_member%'
          and (select pg_get_expr(polqual, polrelid) from pg_policy
                 where polrelid = 'public.extraction_artifacts'::regclass
                   and polname = 'extraction_artifacts_scoped_read') like '%current_organisation_id%',
  '106 its qual conjoins an active membership (20261105060000_tenancy_core.sql:184) with the tenant of the '
  || 'scoped request (§4.1), so it is never a bare tenant column');
select ok((select pg_get_expr(polqual, polrelid) from pg_policy
             where polrelid = 'public.extraction_artifacts'::regclass
               and polname = 'extraction_artifacts_scoped_read') like '%source_version_is_readable%',
  '107 and the parent version''s own readability, which is where the project arm lives (knowledge_core.sql:442)');
select ok((select count(*) = 1 from pg_policies
             where schemaname = 'public' and tablename = 'extraction_artifacts'),
  '108 exactly one policy is attached to the table, so 104-107 cannot be describing a stray policy while a '
  || 'looser one sits beside it');
-- pg_temp is session-local, so this grant is observable nowhere outside this file: it lets a
-- member-scoped call record its own scope outcome in the scratch table before the predicate is asked.
grant insert, select on t_out to authenticated;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('scope_site_a_member', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
select is((select result from t_out where case_name = 'scope_site_a_member') || ':'
          || public.source_version_is_readable('71000000-0000-4000-8000-000000000002')::text, 'ok:true',
  '109 a Site A member scopes fine and the predicate a read would lean on answers readable for the '
  || 'confidential version, so the policy would admit that read the day a consumer exists');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('scope_other_project_member', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
select is((select result from t_out where case_name = 'scope_other_project_member') || ':'
          || public.source_version_is_readable('71000000-0000-4000-8000-000000000002')::text, 'ok:false',
  '110 a company1 member who is **not** in Site A scopes fine but is refused the version: same tenant, '
  || 'different project, the second AGENTS §4.2 negative, and the scope arm proves it is not an unscoped '
  || 'answer');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.try_scope('11111111-1111-4111-8111-111111111111'), '28000',
  '111 a suspended membership cannot even scope the tenant (20261105060000_tenancy_core.sql:214-216): the '
  || 'deactivated-member negative bites before any read is attempted');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values ('scope_company2_owner', pg_temp.try_scope('22222222-2222-4222-8222-222222222222'));
select is((select result from t_out where case_name = 'scope_company2_owner') || ':'
          || public.source_version_is_readable('71000000-0000-4000-8000-000000000002')::text, 'ok:false',
  '112 company2''s owner scopes to company2 and is refused company1''s version outright, the third AGENTS '
  || '§4.2 negative');
reset role;

-- ================================================================ 111-117 clearance, the object
-- ================================================================ locator, the revoked credential and
-- ================================================================ the reconciler
select is(job_api.executor_clears_class('local_box', 'client_confidential')::text, 'true',
  '113 the box clears every class M1 ingests');
select is(job_api.executor_clears_class('cloud_worker', 'client_confidential')::text, 'true',
  '114 and so does the cloud executor. This expectation was **flipped by the supervisor on #152** while '
  || '#149 sat open: the byte path is its own policy, not §12.4''s model matrix, which lists model '
  || 'providers and our own Worker is not one (plan §7.2 line 386 routes by document type, not by class). '
  || 'What the matrix protects is untouched: chunks keep carrying client_confidential, F31 still refuses '
  || 'Workers AI / DeepSeek / OpenRouter for compose and verify, and embedding stays under ADR-0007. See '
  || 'ADR-0011''s amendment for the table; the consequence in the loop is that the cloud worker no '
  || 'longer has to retarget a confidential scan to the box');
select ok(job_api.executor_clears_class('cloud_worker', 'internal')
          and not job_api.executor_clears_class('local_box', 'restricted'),
  '115 internal clears the cloud path, and nothing clears restricted (§12.4)');
insert into t_act
  select 'objref_ok', null, null, null, null, null, o_found, o_object_ref, o_data_class
    from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('box-c2'),
         '95000000-0000-4000-8000-0000000000a3',
         (select lease_token from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'),
         (select lease_fence from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'));
select is((select found::text from t_act where case_name = 'objref_ok'), 'true',
  '116 a live lease under the matching credential gets an object key (#146)');
select is((select object_ref from t_act where case_name = 'objref_ok'),
  'knowledge/22222222-2222-4222-8222-222222222222/62000000-0000-4000-8000-000000000001/v1.pdf',
  '117 the key of the version the **lease** points at, read from the row: never a value the caller '
  || 'supplied, never a URL, and never anything a payload could carry (ingestion-job.ts:13-17, ADR-0011)');
update public.ingestion_jobs set lease_expires_at = now() - interval '1 second'
  where id = '95000000-0000-4000-8000-0000000000a3';
insert into t_act
  select 'objref_expired', null, null, null, null, null, o_found, null, null
    from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('box-c2'),
         '95000000-0000-4000-8000-0000000000a3',
         (select lease_token from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'),
         (select lease_fence from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'));
select is((select found::text from t_act where case_name = 'objref_expired'), 'false',
  '118 an expired lease gets nothing: the key follows the lease, so a worker that has run out of time '
  || 'cannot keep pulling bytes (#146)');
insert into t_act
  select 'objref_other_tenant', null, null, null, null, null, o_found, null, null
    from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('box-c1'),
         '95000000-0000-4000-8000-0000000000a3',
         (select lease_token from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'),
         (select lease_fence from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000a3'));
select is((select found::text from t_act where case_name = 'objref_other_tenant'), 'false',
  '119 and another tenant''s job, presented with its real token and real fence, also returns no row — '
  || 'the credential arm is in the same statement (#134, #146)');

-- ================================================================ 118-130 the revoked credential, the
-- ================================================================ bounds, the reconciler and the stage
-- ================================================================ key the dispatcher leans on
-- Inserted here rather than with the fixtures on purpose: box1's earlier lease assertions depend on
-- there being no other queued company1 box job, and this job must be live for the revoked-credential
-- probes below.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values (
  '95000000-0000-4000-8000-0000000000a9', '11111111-1111-4111-8111-111111111111',
  '71000000-0000-4000-8000-000000000001', 'extract', 'local_box', 'queued', 'public', 't211i', 1,
  1, null, null, 0, now() - interval '4 minutes'
);
insert into t_lease
  select 9, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-c1'), 'extract', 300);
insert into t_lease
  select 10, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-revoked'), 'extract', 300);
select is((select found::text from t_lease where n = 10), 'false',
  '120 a revoked credential leases nothing at all, and the answer is the one an empty queue gives: the '
  || 'revoked_at arm sits inside the select, not in a separate gate (#134)');
insert into t_act
  select 'revoked_renew', o_outcome, null, null, null, null, null, null, null
    from job_api.renew_parse_lease_v1(pg_temp.syn_hash('box-revoked'),
         '95000000-0000-4000-8000-0000000000a9', (select lease_token from t_lease where n = 9),
         (select fence from t_lease where n = 9), 600);
select is((select outcome from t_act where case_name = 'revoked_renew'), 'refused',
  '121 a revoked credential matches zero rows on renew, even carrying the live token and fence of the '
  || 'lease another worker still holds (ADR-0005 §3''s hole, closed by the compare arm)');
select is(pg_temp.try_complete(pg_temp.syn_hash('box-revoked'), '95000000-0000-4000-8000-0000000000a9',
         (select lease_token from t_lease where n = 9), (select fence from t_lease where n = 9),
         '71000000-0000-4000-8000-000000000001', 'extract', 1,
         '[{"artifact_index":0,"body_text":"written by a revoked credential?"}]'::jsonb), '42501',
  '122 and zero rows on complete: a revocation stops in-flight work, not only new leases (#134, '
  || 'the ruling this replaces — "revoked_at bounds new leases only" — is now false, which is the point)');
select is((select count(*) from public.extraction_artifacts
            where source_version_id = '71000000-0000-4000-8000-000000000001')::text, '0',
  '123 and it wrote nothing, which is what makes the refusal worth having');
insert into t_act
  select 'revoked_objref', null, null, null, null, null, o_found, null, null
    from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('box-revoked'),
         '95000000-0000-4000-8000-0000000000a9', (select lease_token from t_lease where n = 9),
         (select fence from t_lease where n = 9));
select is((select found::text from t_act where case_name = 'revoked_objref'), 'false',
  '124 nor does a revoked credential get an object key (#146''s four refusals: foreign tenant, expired '
  || 'lease, stale fence, revoked credential — all asserted above)');
select is(job_api.max_attempts()::text || '/' || job_api.max_lease_seconds()::text, '5/1800',
  '125 the retry bound and the lease ceiling are the numbers #99 named, and they live in one place each '
  || 'because the reclaim cap and the reconciler''s stuck threshold are both read from them');

select ok(exists(select 1 from job_api.reconciler_findings
                  where finding = 'stuck_job'
                    and job_id = '95000000-0000-4000-8000-0000000000a6'),
  '126 a job older than twice the maximum lease is named as stuck (plan §7.5 reconciler)');
select is((select count(*) from job_api.reconciler_findings
            where finding = 'stuck_job')::text, '1',
  '127 and only that one: the fixtures were aged deliberately, and the seed''s queued OCR job '
  || '(supabase/seed.sql:238-239, created moments ago for company2''s box) is correctly not stuck');
select ok(exists(select 1 from job_api.reconciler_findings
                   where finding = 'recent_failure'
                     and job_id = '95000000-0000-4000-8000-0000000000a4')
          and exists(select 1 from job_api.reconciler_findings
                      where finding = 'recent_failure'
                        and job_id = '95000000-0000-4000-8000-0000000000a1'),
  '128 the dead letter and the cancellation are both visible to the reconciler within 7 days, which is '
  || 'what makes `failed` and `cancelled` states an operator can act on instead of black holes (#99)');
select ok(exists(select 1 from job_api.reconciler_findings
                   where finding = 'missing_job'
                     and source_version_id = '71000000-0000-4000-8000-000000000010'),
  '129 a version sitting in a live pipeline state with no job row is named, which is the case a queue '
  || 'by itself can never report (plan §7.5: "stuck/missing jobs")');
select is((select count(*) from job_api.reconciler_findings
            where finding = 'missing_job'
              and source_version_id = '71000000-0000-4000-8000-000000000009')::text, '0',
  '130 and the sibling version that **does** have a job is not: the arm distinguishes, it does not '
  || 'simply list every non-published version');

create function pg_temp.try_read_reconciler() returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from job_api.reconciler_findings;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_read_reconciler(), '42501',
  '131 a signed-in tenant admin cannot read the reconciler either: reconciliation is an owner path '
  || 'through a privileged connection, and the dashboard that makes it legible is T-405');
reset role;

-- The dispatcher''s half of idempotency: at-least-once delivery re-enqueues, and the stage key is what
-- turns that into a no-op. This is the statement 20261106100000_knowledge_uploads.sql:470-478 runs.
create function pg_temp.try_dispatch_enqueue(p_organisation_id uuid, p_source_version_id uuid,
                                             p_parser_generation text) returns text
language plpgsql security invoker as $fn$
begin
  begin
    insert into public.ingestion_jobs (
      organisation_id, source_version_id, stage, executor, status, data_class,
      parser_generation, index_generation
    ) values (
      p_organisation_id, p_source_version_id, 'extract', 'cloud_worker', 'queued', 'public',
      p_parser_generation, 1
    )
    on conflict (organisation_id, source_version_id, stage, parser_generation, index_generation)
      do nothing;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;
select is(pg_temp.try_dispatch_enqueue('11111111-1111-4111-8111-111111111111',
         '71000000-0000-4000-8000-000000000001', 't211b'), 'ok',
  '132 a repeated dispatch of the same stage is a no-op rather than an error (#99: the dispatcher '
  || 'relies on the stage key)');
select is((select count(*) from public.ingestion_jobs
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and source_version_id = '71000000-0000-4000-8000-000000000001'
              and stage = 'extract' and parser_generation = 't211b'
              and index_generation = 1)::text, '1',
  '133 and it created no second job row: one row per (tenant, version, stage, parser, index), with '
  || 'attempt deliberately outside the key (knowledge_core.sql:398, #68, #16 N3)');

-- ================================================================ 134-139 the byte-path policy, ruled
-- ================================================================ on #152 while this PR sat open
-- "Which compute path may read the object bytes and write parse output" is its own policy, not §12.4's
-- model matrix: both executors clear `public`, `internal` and `client_confidential`; `restricted` is
-- never ingested, so it never reaches a byte path; no third-party OCR or extraction service has a route
-- in M1. The table itself is ADR-0011's amendment, and the arm is one named function, so widening the
-- table later is a recorded decision rather than a code change (#152, closing that sentence).
select ok(not job_api.executor_clears_class('cloud_worker', 'restricted')
          and not job_api.executor_clears_class('local_box', 'restricted'),
  '134 neither executor clears restricted: the class is never ingested in M1, so there is no byte path '
  || 'for it to refuse (data_class_is_ingestible_in_m1, knowledge_core.sql:70-74, #152; the job-row '
  || 'CHECK itself is pinned in 020_knowledge.test.sql:736-737)');
select ok(not job_api.executor_clears_class('rpa_robot', 'internal')
          and not job_api.executor_clears_class('rpa_robot', 'client_confidential')
          and not job_api.executor_clears_class(null, 'internal'),
  '135 an executor this API does not name clears nothing, and a null executor clears nothing: the '
  || 'executor set is closed by the function, so a new executor value cannot arrive with clearance by '
  || 'default (#135''s "one credential, one executor" needs this arm to mean anything)');

-- Inserted here rather than with the fixtures, so no earlier lease assertion moves: this is the case
-- the #152 ruling changes in practice — a client_confidential extract job under a **cloud** credential.
-- Fresh on both unique keys, deliberately: `ingestion_jobs_pkey` is the row's own id (a9 is taken by the
-- revoked-credential group above — reusing it aborts this file with a duplicate-key error, which pgTAP
-- then reports as "planned 139 but ran 135", i.e. every assertion after it is unproven, not passed), and
-- the stage key `(organisation_id, source_version_id, stage, parser_generation, index_generation)`
-- (knowledge_core.sql:398, the key #68 and #66 lean on) is stepped around with version `...0002` plus a
-- parser generation no other fixture in this file uses.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_fence, created_at
) values (
  '95000000-0000-4000-8000-0000000000b1', '11111111-1111-4111-8111-111111111111',
  '71000000-0000-4000-8000-000000000002', 'extract', 'cloud_worker', 'queued', 'client_confidential',
  't211k', 1, 1, 0, now() - interval '90 seconds'
);
insert into t_lease
  select 11, o_found, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('cloud-c1'), 'extract', 300);
select is((select job_id::text || '/' || data_class from t_lease where n = 11),
  '95000000-0000-4000-8000-0000000000b1/client_confidential',
  '136 the cloud credential''s lease takes the client_confidential extract job and nothing else was '
  || 'eligible: a2 was retargeted to the box, a4 is failed, a5 succeeded, a6 is over the cap, and a9 is '
  || 'a box row this credential cannot take (#135''s executor arm). The class clears the byte path, so '
  || 'this is work the cloud worker does rather than a retarget it must make (#152)');
insert into t_act
  select 'objref_cc_cloud', null, null, null, null, null, o_found, o_object_ref, o_data_class
    from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000b1',
         (select lease_token from t_lease where n = 11), (select fence from t_lease where n = 11));
select is((select found::text from t_act where case_name = 'objref_cc_cloud'), 'true',
  '137 and the object key is handed over under that live lease: the clearance arm of '
  || 'object_ref_for_lease_v1 no longer refuses the cloud path for a confidential version (#146 as '
  || 'amended by #152); the four refusals above (expired lease, stale fence, foreign tenant, revoked '
  || 'credential) are untouched');
select is((select object_ref from t_act where case_name = 'objref_cc_cloud'),
  (select object_ref from public.source_versions where id = '71000000-0000-4000-8000-000000000002'),
  '138 the key is still the version''s own, read from the row the lease points at: widening a class '
  || 'changes who may ask, never where the answer comes from, and a URL is still never minted in SQL');
insert into t_done
  select 'complete_cc_cloud', o_outcome, o_artifact_count, o_event_id
    from job_api.complete_parse_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000b1',
         (select lease_token from t_lease where n = 11), (select fence from t_lease where n = 11),
         '71000000-0000-4000-8000-000000000002', 'extract', 1,
         '[{"artifact_index":0,"body_text":"Synthetic client_confidential extract text.","locator":{"page":1}}]'::jsonb,
         null, null);
select is((select outcome from t_done where case_name = 'complete_cc_cloud'), 'completed',
  '139 and the same lease may write the artifact set: the ruled table says "reads bytes, writes '
  || 'artifacts" for both executors, and complete_parse_job_v1 carries the matching clearance arm — a '
  || 'class that cleared the read but not the write would be a broken policy, and it is asserted '
  || 'together on purpose (#152)');

-- ================================================================ 140-152 Round-1 B1–B3 / N1 (#149)
-- B1: already_completed must not short-circuit the credential arm. a5 is succeeded (tests 64-68);
-- company2's box digest, the revoked digest, and an unregistered digest each get 42501 — not
-- already_completed and not an artifact count leak (#134).
insert into t_out values
  ('b1_c2_box', pg_temp.try_complete(pg_temp.syn_hash('box-c2'),
    '95000000-0000-4000-8000-0000000000a5',
    (select lease_token from t_lease where n = 5), (select fence from t_lease where n = 5),
    '71000000-0000-4000-8000-000000000009', 'extract', 1,
    '[{"artifact_index":0,"body_text":"foreign tenant probe"}]'::jsonb)),
  ('b1_revoked', pg_temp.try_complete(pg_temp.syn_hash('box-revoked'),
    '95000000-0000-4000-8000-0000000000a5',
    (select lease_token from t_lease where n = 5), (select fence from t_lease where n = 5),
    '71000000-0000-4000-8000-000000000009', 'extract', 1,
    '[{"artifact_index":0,"body_text":"revoked credential probe"}]'::jsonb)),
  ('b1_unknown', pg_temp.try_complete(pg_temp.syn_hash('never-issued-digest'),
    '95000000-0000-4000-8000-0000000000a5',
    (select lease_token from t_lease where n = 5), (select fence from t_lease where n = 5),
    '71000000-0000-4000-8000-000000000009', 'extract', 1,
    '[{"artifact_index":0,"body_text":"unregistered digest probe"}]'::jsonb));
select is((select result from t_out where case_name = 'b1_c2_box'), '42501',
  '140 Round-1 B1: company2''s box credential cannot already_complete company1''s succeeded job');
select is((select result from t_out where case_name = 'b1_revoked'), '42501',
  '141 Round-1 B1: a revoked credential gets the same 42501, not already_completed');
select is((select result from t_out where case_name = 'b1_unknown'), '42501',
  '142 Round-1 B1: an unregistered digest likewise — credential arm is in the FOR UPDATE select');
-- N1: with the legitimate cloud credential, a NULL version must still 42501 via `is distinct from`
-- rather than falling through to already_completed (Round-1 N1).
select is(pg_temp.try_complete(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000a5',
         (select lease_token from t_lease where n = 5), (select fence from t_lease where n = 5),
         null, 'extract', 1,
         '[{"artifact_index":0,"body_text":"null version probe"}]'::jsonb), '42501',
  '143 Round-1 N1: a NULL source_version_id is refused by is distinct from, not skipped into already_completed');

-- B2: revoked / deleting source mid-job. Fresh cloud lease on a dedicated version, then flip state.
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation, body_text
) values
  ('71000000-0000-4000-8000-0000000000b2', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000009', '51000000-0000-4000-8000-000000000001', 2,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('vb2'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000009/vb2.pdf',
   'extracting', 'v1', null);
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-0000000000b2', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000b2', 'extract', 'cloud_worker', 'queued', 'public', 't211b2', 1,
   1, null, null, 0, now() - interval '1 minute');
insert into t_lease (n, found, job_id, organisation_id, source_version_id, stage, executor,
         parser_generation, index_generation, data_class, lease_token, fence, attempt)
  select 12, true, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('cloud-c1'), 'extract', 300);
select is((select job_id::text from t_lease where n = 12), '95000000-0000-4000-8000-0000000000b2',
  '144 Round-1 B2 setup: leased the dedicated cloud job for the revoked-source arms');
update public.source_versions set state = 'revoked' where id = '71000000-0000-4000-8000-0000000000b2';
insert into t_act
  select 'b2_objref_revoked', null, null, null, null, null, o_found, null, null
    from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000b2',
         (select lease_token from t_lease where n = 12), (select fence from t_lease where n = 12));
select is((select found::text from t_act where case_name = 'b2_objref_revoked'), 'false',
  '145 Round-1 B2: object_ref returns found=false once the version is revoked');
select is(pg_temp.try_complete(pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000b2',
         (select lease_token from t_lease where n = 12), (select fence from t_lease where n = 12),
         '71000000-0000-4000-8000-0000000000b2', 'extract', 1,
         '[{"artifact_index":0,"body_text":"must not write after revoke"}]'::jsonb), '42501',
  '146 Round-1 B2: complete refuses a revoked parent — no artifact, no outbox');
select is((select count(*)::text from public.extraction_artifacts
            where job_id = '95000000-0000-4000-8000-0000000000b2'), '0',
  '147 Round-1 B2: still zero artifacts for that job after the refused complete');
select is((select count(*)::text from public.outbox_events
            where aggregate_id = '95000000-0000-4000-8000-0000000000b2'), '0',
  '148 Round-1 B2: and zero outbox events');
select is(pg_temp.try_abort(pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000b2',
         (select lease_token from t_lease where n = 12), (select fence from t_lease where n = 12),
         'source_revoked'), 'ok',
  '149 Round-1 B2: abort with source_revoked still aborts the live lease');
update public.source_versions set state = 'deleting' where id = '71000000-0000-4000-8000-0000000000b2';
-- Re-lease is impossible after abort (status cancelled); pin deleting via a fresh job on same version.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-0000000000b3', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000b2', 'extract', 'cloud_worker', 'queued', 'public', 't211b3', 1,
   1, null, null, 0, now() - interval '30 seconds');
insert into t_lease (n, found, job_id, organisation_id, source_version_id, stage, executor,
         parser_generation, index_generation, data_class, lease_token, fence, attempt)
  select 13, true, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('cloud-c1'), 'extract', 300);
insert into t_act
  select 'b2_objref_deleting', null, null, null, null, null, o_found, null, null
    from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000b3',
         (select lease_token from t_lease where n = 13), (select fence from t_lease where n = 13));
select is((select found::text from t_act where case_name = 'b2_objref_deleting'), 'false',
  '150 Round-1 B2: object_ref also refuses a deleting parent');

-- B3: retarget lease/fence/tenant arms. Second cloud credential + company2 cloud job.
insert into job_api.worker_credentials (label, token_hash, executor, organisations, revoked_at) values
  ('syn-cloud-company2', pg_temp.syn_hash('cloud-c2'), 'cloud_worker',
   array['22222222-2222-4222-8222-222222222222']::uuid[], null);
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-0000000000c2', '22222222-2222-4222-8222-222222222222',
   '72000000-0000-4000-8000-000000000001', 'extract', 'cloud_worker', 'queued', 'client_confidential',
   't211c2', 1, 1, null, null, 0, now() - interval '45 seconds'),
  ('95000000-0000-4000-8000-0000000000c1', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000010', 'extract', 'cloud_worker', 'queued', 'public', 't211c1', 1,
   1, null, null, 0, now() - interval '40 seconds');
insert into t_lease (n, found, job_id, organisation_id, source_version_id, stage, executor,
         parser_generation, index_generation, data_class, lease_token, fence, attempt)
  select 14, true, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('cloud-c1'), 'extract', 300);
select is((select job_id::text from t_lease where n = 14), '95000000-0000-4000-8000-0000000000c1',
  '151 Round-1 B3 setup: company1 cloud lease for fence/token arms');
insert into t_act
  select 'b3_stale_fence', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000c1',
         (select lease_token from t_lease where n = 14),
         (select fence from t_lease where n = 14) - 1, 'no_text_layer');
insert into t_act
  select 'b3_wrong_token', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000c1',
         'wrong-token-aaaaaaaaaaaaaaaa', (select fence from t_lease where n = 14), 'no_text_layer');
update public.ingestion_jobs
   set lease_expires_at = now() - interval '1 minute'
 where id = '95000000-0000-4000-8000-0000000000c1';
insert into t_act
  select 'b3_expired', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000c1',
         (select lease_token from t_lease where n = 14), (select fence from t_lease where n = 14),
         'no_text_layer');
select is((select outcome || '/' || (select outcome from t_act where case_name = 'b3_wrong_token')
             || '/' || (select outcome from t_act where case_name = 'b3_expired')
             || '/' || (select status || '/' || lease_fence::text from public.ingestion_jobs
                          where id = '95000000-0000-4000-8000-0000000000c1')
             from t_act where case_name = 'b3_stale_fence'),
  'refused/refused/refused/leased/' || (select fence::text from t_lease where n = 14),
  '152 Round-1 B3: stale fence, wrong token, and expired lease each refuse; row stays leased at the original fence');
insert into t_lease (n, found, job_id, organisation_id, source_version_id, stage, executor,
         parser_generation, index_generation, data_class, lease_token, fence, attempt)
  select 15, true, o_job_id, o_organisation_id, o_source_version_id, o_stage, o_executor,
         o_parser_generation, o_index_generation, o_data_class, o_lease_token, o_fence, o_attempt
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('cloud-c2'), 'extract', 300);
select is((select job_id::text from t_lease where n = 15), '95000000-0000-4000-8000-0000000000c2',
  '153 Round-1 B3 setup: company2 cloud lease for the cross-tenant arm');
insert into t_act
  select 'b3_cross_tenant', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000c2',
         (select lease_token from t_lease where n = 15), (select fence from t_lease where n = 15),
         'no_text_layer');
select is((select outcome || '/' || (select status || '/' || lease_fence::text from public.ingestion_jobs
                                      where id = '95000000-0000-4000-8000-0000000000c2')
             from t_act where case_name = 'b3_cross_tenant'),
  'refused/leased/' || (select fence::text from t_lease where n = 15),
  '154 Round-1 B3: company1 cloud credential presenting company2''s live token+fence is refused; c2 row unchanged');

-- ================================================================ 155-164 outbox dispatcher
-- (#99 stage key; extract_succeeded → index enqueue)
create function pg_temp.try_dispatch(p_hash text, p_limit integer) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform o_processed from job_api.dispatch_outbox_v1(p_hash, p_limit);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

select is(pg_temp.try_dispatch(pg_temp.syn_hash('box-c1'), 32), '42501',
  '155 a local_box credential cannot dispatch: index is cloud-only and the compare refuses the box '
  || '(#99, ingestion_jobs_local_box_runs_only_extract)');
select is(pg_temp.try_dispatch(pg_temp.syn_hash('box-revoked'), 32), '42501',
  '156 a revoked digest is refused the same way — no existence signal beyond 42501');
select is(pg_temp.try_dispatch(pg_temp.syn_hash('unknown-worker'), 32), '42501',
  '157 and an unknown digest matches nothing either');

-- Three company1 extract completions write pending extract_succeeded rows earlier in this file
-- (a5 / complete_cloud, complete_cc, complete_cc_cloud). The dispatcher drains all of them.
select is((select o_processed::text || '/' || o_enqueued::text || '/' || o_skipped::text
             from job_api.dispatch_outbox_v1(pg_temp.syn_hash('cloud-c1'), 32)),
  '3/3/0',
  '158 cloud-c1 drains every pending extract_succeeded for its tenants and enqueues index jobs');
select is((select count(*)::text from public.ingestion_jobs
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and source_version_id = '71000000-0000-4000-8000-000000000009'
              and stage = 'index' and parser_generation = 't211e' and index_generation = 1
              and executor = 'cloud_worker' and status = 'queued'), '1',
  '159 the a5 index row carries generations copied from the extract job, never from the outbox payload');
select ok((select processed_at is not null from public.outbox_events
            where aggregate_id = '95000000-0000-4000-8000-0000000000a5'
              and event_type = 'knowledge.ingestion_job.extract_succeeded'),
  '160 and a5''s outbox row is marked processed_at in the same call');

select is((select o_processed::text || '/' || o_enqueued::text || '/' || o_skipped::text
             from job_api.dispatch_outbox_v1(pg_temp.syn_hash('cloud-c1'), 32)),
  '0/0/0',
  '161 a second dispatch finds nothing pending');

-- Re-open the same event and re-dispatch: stage key turns the second enqueue into a skip.
update public.outbox_events
   set processed_at = null
 where aggregate_id = '95000000-0000-4000-8000-0000000000a5'
   and event_type = 'knowledge.ingestion_job.extract_succeeded';
select is((select o_processed::text || '/' || o_enqueued::text || '/' || o_skipped::text
             from job_api.dispatch_outbox_v1(pg_temp.syn_hash('cloud-c1'), 32)),
  '1/0/1',
  '162 duplicate delivery re-marks the event and skips the enqueue — stage key is the idempotency (#99)');
select is((select count(*)::text from public.ingestion_jobs
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and source_version_id = '71000000-0000-4000-8000-000000000009'
              and stage = 'index' and parser_generation = 't211e' and index_generation = 1), '1',
  '163 still exactly one index job row after the replay');

select is(has_function_privilege('toi_job_api',
           'job_api.dispatch_outbox_v1(text, integer)', 'execute'), true,
  '164 toi_job_api alone executes dispatch_outbox_v1; request roles stay shut (FAQ-0010 / #134)');

-- 165-170 enumerate, not spot-check: toi_job_api's whole privilege surface outside the platform's
-- own schemas, compared as an exact set against an allow-list derived from the migrations. Every
-- `to toi_job_api` grant in supabase/migrations is either `grant usage on schema job_api`
-- (20261120212000_ocr_job_leases.sql) or `grant execute on function job_api.…`; no migration grants
-- it a table, view, sequence or column privilege, and job_api.reconciler_findings is revoked from it
-- by name. So the relation, sequence and column allow-lists are empty, and the only direct schema
-- grant is USAGE on job_api. Adding a grant means adding its row to the allow-list here.
-- Every schema is in scope except pg_temp_* and the catalogue, extension and Supabase platform
-- schemas (pg_temp.is_platform_schema, one list shared by 165-170), whose PUBLIC grants are the
-- platform's and not this repo's (CI listed auth/storage/realtime/cron/graphql_public on the first
-- run of 166). `has_*_privilege` counts PUBLIC, inherited and ownership privileges, so a default
-- grant cannot hide. A failure lists the extra or missing rows. A direct grant inside a platform
-- schema is 171's, and 175 proves this scan's universe is not empty.
select set_eq($workertbl$
  select n.nspname || '.' || c.relname as relation, pr.priv
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES',
                           'TRIGGER']) as pr(priv)
   where not pg_temp.is_platform_schema(n.nspname)
     and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and has_table_privilege('toi_job_api', c.oid, pr.priv)
$workertbl$, $allowtbl$
  -- Allow-list: empty (no migration grants toi_job_api a table or view privilege).
  select null::text as relation, null::text as priv where false
$allowtbl$, '165 toi_job_api holds no table or view privilege on any relation in any repo schema '
   || '(public, job_api, toi_identity, toi_control, intake, budget_ledger, gateway_config, …): the '
   || 'worker reaches data only through the job_api functions (ADR-0005 §6)');
select is_empty($workerfn$
  select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
           as offending_function
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname <> 'job_api'
     -- Supabase platform schemas carry PUBLIC EXECUTE from the platform, not from this repo.
     and not pg_temp.is_platform_schema(n.nspname)
     and has_function_privilege('toi_job_api', p.oid, 'EXECUTE')
$workerfn$, '166 toi_job_api can execute no function outside job_api: its EXECUTE grants are the '
   || 'job_api functions by name and nothing else (FAQ-0010, #134)');
select set_eq($workerseq$
  select n.nspname || '.' || c.relname as sequence, pr.priv
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   cross join unnest(array['USAGE', 'SELECT', 'UPDATE']) as pr(priv)
   where not pg_temp.is_platform_schema(n.nspname)
     and c.relkind = 'S'
     and has_sequence_privilege('toi_job_api', c.oid, pr.priv)
$workerseq$, $allowseq$
  -- Allow-list: empty (no migration grants toi_job_api a sequence privilege).
  select null::text as sequence, null::text as priv where false
$allowseq$, '167 toi_job_api holds no USAGE, SELECT or UPDATE on any sequence in any repo schema');
select set_eq($workercol$
  select n.nspname || '.' || c.relname as relation, pr.priv
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) as pr(priv)
   where not pg_temp.is_platform_schema(n.nspname)
     and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and has_any_column_privilege('toi_job_api', c.oid, pr.priv)
$workercol$, $allowcol$
  -- Allow-list: empty (no migration grants toi_job_api a column privilege).
  select null::text as relation, null::text as priv where false
$allowcol$, '168 toi_job_api holds no column-level privilege on any relation in any repo schema, '
   || 'so a `grant select (col) on …` cannot slip past 165');
-- Schema USAGE is compared on direct ACL entries (the 100_lifecycle_switches 53b idiom): PUBLIC's
-- default USAGE on `public` is a Supabase/PostgreSQL default, not a grant to this role, and with
-- 165/167/168 empty it reaches no object. CREATE is checked through has_schema_privilege, so a
-- PUBLIC or inherited CREATE counts too.
select set_eq($workerns$
  select n.nspname::text as schema, a.privilege_type::text as priv
    from pg_namespace n
   cross join lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
   where not pg_temp.is_platform_schema(n.nspname)
     and a.grantee = 'toi_job_api'::regrole
$workerns$, $allowns$
  -- Allow-list: grant usage on schema job_api to toi_job_api (20261120212000_ocr_job_leases.sql).
  values ('job_api'::text, 'USAGE'::text)
$allowns$, '169 toi_job_api''s direct schema grants are exactly USAGE on job_api');
select is_empty($workernsc$
  select n.nspname::text as offending_schema
    from pg_namespace n
   where not pg_temp.is_platform_schema(n.nspname)
     and has_schema_privilege('toi_job_api', n.oid, 'CREATE')
$workernsc$, '170 toi_job_api can create objects in no repo schema');

-- 171-175 close what 165-170 leave open (#314 review, N1-N3). 165-170 skip the platform schemas
-- because PUBLIC holds grants there; but a direct grant to toi_job_api on vault.decrypted_secrets,
-- auth.users or net.http_post would pass all six. 171 reads the raw ACLs of the platform schemas, so
-- PUBLIC's grants stay out of scope and only an entry naming this role (or an object it owns) shows.
-- No acldefault coalesce: a NULL ACL means the owner and PUBLIC defaults, which never name this role.
-- The other ways in are privilege by membership, a role attribute and a default ACL: 172-174 pin
-- them. 175 proves the scans see the repo's and the platform's objects, so the empty allow-lists of
-- 165-171 cannot pass on an empty universe.
select is_empty($workerplat$
  select n.nspname || '.' || c.relname || ' ' || a.privilege_type as offending_grant
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   cross join lateral aclexplode(c.relacl) a
   where pg_temp.is_platform_schema(n.nspname) and a.grantee = 'toi_job_api'::regrole
  union all
  select n.nspname || '.' || c.relname || '.' || att.attname || ' ' || a.privilege_type
    from pg_attribute att
    join pg_class c on c.oid = att.attrelid
    join pg_namespace n on n.oid = c.relnamespace
   cross join lateral aclexplode(att.attacl) a
   where pg_temp.is_platform_schema(n.nspname) and att.attnum > 0 and not att.attisdropped
     and a.grantee = 'toi_job_api'::regrole
  union all
  select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') '
         || a.privilege_type
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   cross join lateral aclexplode(p.proacl) a
   where pg_temp.is_platform_schema(n.nspname) and a.grantee = 'toi_job_api'::regrole
  union all
  select n.nspname || ' (schema) ' || a.privilege_type
    from pg_namespace n
   cross join lateral aclexplode(n.nspacl) a
   where pg_temp.is_platform_schema(n.nspname) and a.grantee = 'toi_job_api'::regrole
  union all
  select n.nspname || '.' || t.typname || ' (type) ' || a.privilege_type
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
   cross join lateral aclexplode(t.typacl) a
   where pg_temp.is_platform_schema(n.nspname) and a.grantee = 'toi_job_api'::regrole
  union all
  select n.nspname || '.' || c.relname || ' OWNER'
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where pg_temp.is_platform_schema(n.nspname) and c.relowner = 'toi_job_api'::regrole
  union all
  select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') OWNER'
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where pg_temp.is_platform_schema(n.nspname) and p.proowner = 'toi_job_api'::regrole
  union all
  select n.nspname || ' (schema) OWNER'
    from pg_namespace n
   where pg_temp.is_platform_schema(n.nspname) and n.nspowner = 'toi_job_api'::regrole
$workerplat$, '171 no relation, column, function, schema or type in the platform schemas (vault, auth, '
   || 'storage, net, cron, pgsodium, extensions, …) carries an ACL entry naming toi_job_api or is '
   || 'owned by it (#314 N1)');
-- Only the roles toi_job_api belongs to. The reverse row (roleid = toi_job_api) is legitimate: on
-- PG17 `create role` by the non-superuser postgres gives postgres ADMIN on the new role.
select is_empty($workermem$
  select m.roleid::regrole::text as granted_role
    from pg_auth_members m
   where m.member = 'toi_job_api'::regrole
$workermem$, '172 toi_job_api is a member of no role, so it inherits no other role''s privileges '
   || '(#314 N2)');
select is((select 'super=' || rolsuper || ' bypassrls=' || rolbypassrls
                  || ' createrole=' || rolcreaterole || ' createdb=' || rolcreatedb
                  || ' login=' || rolcanlogin || ' replication=' || rolreplication
             from pg_roles where rolname = 'toi_job_api'),
  'super=false bypassrls=false createrole=false createdb=false login=false replication=false',
  '173 toi_job_api is NOLOGIN with no superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION '
  || 'attribute; the login user IN ROLE it is the owner''s (T-004, #134; #314 N2)');
select is_empty($workerdef$
  select coalesce(n.nspname, '(all schemas)') || ' ' || d.defaclobjtype::text || ' role='
         || d.defaclrole::regrole::text as offending_default_acl
    from pg_default_acl d
    left join pg_namespace n on n.oid = d.defaclnamespace
   where d.defaclrole = 'toi_job_api'::regrole
      or exists (select 1 from aclexplode(d.defaclacl) a where a.grantee = 'toi_job_api'::regrole)
$workerdef$, '174 no default ACL is owned by or grants to toi_job_api, so no future object reaches it '
   || '(#314 N2)');
select is((select coalesce((select string_agg(n.nspname || '.' || c.relname, ','
                                              order by n.nspname, c.relname)
                              from pg_class c
                              join pg_namespace n on n.oid = c.relnamespace
                             where not pg_temp.is_platform_schema(n.nspname)
                               and c.relkind in ('r', 'p', 'v', 'm', 'f')
                               and (n.nspname, c.relname) in (('job_api', 'worker_credentials'),
                                                              ('public', 'ingestion_jobs'))), 'none')
                  || ' | ' || coalesce((select string_agg(distinct n.nspname || '.' || p.proname, ',')
                              from pg_proc p
                              join pg_namespace n on n.oid = p.pronamespace
                             where n.nspname <> 'job_api'
                               and not pg_temp.is_platform_schema(n.nspname)
                               and n.nspname || '.' || p.proname = 'public.set_tenant_scope'), 'none')
                  || ' | ' || coalesce((select string_agg(n.nspname || '.' || c.relname, ',')
                              from pg_class c
                              join pg_namespace n on n.oid = c.relnamespace
                             where pg_temp.is_platform_schema(n.nspname)
                               and n.nspname = 'auth' and c.relname = 'users'), 'none')),
  'job_api.worker_credentials,public.ingestion_jobs | public.set_tenant_scope | auth.users',
  '175 the scans are not vacuous: 165/168 see job_api.worker_credentials and public.ingestion_jobs, '
  || '166 sees public.set_tenant_scope outside job_api, and 171 sees auth.users (#314 N3)');

-- 176-179 close #376's N1: 175 shows the platform schemas' objects are classified, not that 171's
-- `aclexplode` arms read any ACL entry. Every arm of 171 is filtered on `grantee = toi_job_api`, so an
-- arm whose join returned nothing at all would pass it silently. These are the same joins without that
-- filter, one assertion per arm, and each must return rows. Stock PostgreSQL alone makes all four
-- non-empty: initdb writes an explicit relacl on every pg_catalog relation and a USAGE-to-PUBLIC
-- nspacl on pg_catalog, revokes functions such as pg_read_file from PUBLIC (an explicit proacl), and
-- grants SELECT on named pg_subscription columns to PUBLIC (an explicit attacl); Supabase adds its own
-- grants on auth, storage and the other platform schemas. 171's typacl arm is not asserted here: a
-- NULL typacl is the default and no platform type need carry an explicit one, so that arm may be
-- empty by design. The ownership arms of 171 read no ACL and rest on 175's auth.users.
select isnt_empty($platrel$
  select n.nspname || '.' || c.relname || ' ' || a.privilege_type as acl_entry
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   cross join lateral aclexplode(c.relacl) a
   where pg_temp.is_platform_schema(n.nspname)
$platrel$, '176 171''s relacl arm reads real ACL entries in the platform schemas, so it cannot pass on an '
   || 'empty join (#376 N1)');
select isnt_empty($platatt$
  select n.nspname || '.' || c.relname || '.' || att.attname || ' ' || a.privilege_type as acl_entry
    from pg_attribute att
    join pg_class c on c.oid = att.attrelid
    join pg_namespace n on n.oid = c.relnamespace
   cross join lateral aclexplode(att.attacl) a
   where pg_temp.is_platform_schema(n.nspname) and att.attnum > 0 and not att.attisdropped
$platatt$, '177 171''s attacl arm reads real column ACL entries in the platform schemas (#376 N1)');
select isnt_empty($platfn$
  select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') '
         || a.privilege_type as acl_entry
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   cross join lateral aclexplode(p.proacl) a
   where pg_temp.is_platform_schema(n.nspname)
$platfn$, '178 171''s proacl arm reads real function ACL entries in the platform schemas (#376 N1)');
select isnt_empty($platns$
  select n.nspname || ' (schema) ' || a.privilege_type as acl_entry
    from pg_namespace n
   cross join lateral aclexplode(n.nspacl) a
   where pg_temp.is_platform_schema(n.nspname)
$platns$, '179 171''s nspacl arm reads real schema ACL entries in the platform schemas (#376 N1)');

-- 180 closes #376's N2: the objects that live in no schema, so 165-171 never see them. Foreign-data
-- wrappers, foreign servers, languages, every database in the cluster, tablespaces, configuration
-- parameters (pg_parameter_acl, PG15+; this project runs PG17, supabase/config.toml) and large
-- objects. No migration grants toi_job_api any of these or makes it an owner. Raw ACLs, no acldefault
-- coalesce, as in 171: PUBLIC's default CONNECT and TEMPORARY on a database and USAGE on a trusted
-- language name PUBLIC, not this role, so only an entry naming toi_job_api, or ownership by it, shows.
select is_empty($workerglobal$
  select 'foreign-data wrapper ' || w.fdwname || ' ' || a.privilege_type as offending_grant
    from pg_foreign_data_wrapper w
   cross join lateral aclexplode(w.fdwacl) a
   where a.grantee = 'toi_job_api'::regrole
  union all
  select 'foreign-data wrapper ' || w.fdwname || ' OWNER'
    from pg_foreign_data_wrapper w
   where w.fdwowner = 'toi_job_api'::regrole
  union all
  select 'foreign server ' || s.srvname || ' ' || a.privilege_type
    from pg_foreign_server s
   cross join lateral aclexplode(s.srvacl) a
   where a.grantee = 'toi_job_api'::regrole
  union all
  select 'foreign server ' || s.srvname || ' OWNER'
    from pg_foreign_server s
   where s.srvowner = 'toi_job_api'::regrole
  union all
  select 'language ' || l.lanname || ' ' || a.privilege_type
    from pg_language l
   cross join lateral aclexplode(l.lanacl) a
   where a.grantee = 'toi_job_api'::regrole
  union all
  select 'language ' || l.lanname || ' OWNER'
    from pg_language l
   where l.lanowner = 'toi_job_api'::regrole
  union all
  select 'database ' || d.datname || ' ' || a.privilege_type
    from pg_database d
   cross join lateral aclexplode(d.datacl) a
   where a.grantee = 'toi_job_api'::regrole
  union all
  select 'database ' || d.datname || ' OWNER'
    from pg_database d
   where d.datdba = 'toi_job_api'::regrole
  union all
  select 'tablespace ' || t.spcname || ' ' || a.privilege_type
    from pg_tablespace t
   cross join lateral aclexplode(t.spcacl) a
   where a.grantee = 'toi_job_api'::regrole
  union all
  select 'tablespace ' || t.spcname || ' OWNER'
    from pg_tablespace t
   where t.spcowner = 'toi_job_api'::regrole
  union all
  -- ACL arm only: pg_parameter_acl has no owner column (parameters have no owner), so no OWNER arm.
  select 'parameter ' || pa.parname || ' ' || a.privilege_type
    from pg_parameter_acl pa
   cross join lateral aclexplode(pa.paracl) a
   where a.grantee = 'toi_job_api'::regrole
  union all
  select 'large object ' || lo.oid::text || ' ' || a.privilege_type
    from pg_largeobject_metadata lo
   cross join lateral aclexplode(lo.lomacl) a
   where a.grantee = 'toi_job_api'::regrole
  union all
  select 'large object ' || lo.oid::text || ' OWNER'
    from pg_largeobject_metadata lo
   where lo.lomowner = 'toi_job_api'::regrole
$workerglobal$, '180 no foreign-data wrapper, foreign server, language, database, tablespace, '
   || 'configuration parameter or large object carries an ACL entry naming toi_job_api or is owned '
   || 'by it (#376 N2)');

-- 181 closes #314's N4: the job_api functions toi_job_api may execute, as an exact set, where 20 and
-- 164 spot-check two and 166 covers every schema but job_api. The allow-list is every
-- `grant execute on function job_api.… to toi_job_api` in supabase/migrations, by full signature:
-- the six job-API functions (20261120212000_ocr_job_leases.sql), write_chunks_v1 and
-- publish_version_v1 (20261120217000_chunk_publish.sql; publish_version_v1 re-created and re-granted
-- in 20261126200000_publish_stage_lease.sql), dispatch_outbox_v1 (20261126160000_outbox_dispatch.sql),
-- artifacts_for_lease_v1 (20261126190000_index_stage_lease.sql), embedding_indexes_for_lease_v1 and
-- release_index_job_v1
-- (20261223120000_embedding_index_for_lease.sql), object_ref_for_lease_v2
-- (20261225125500_rehash_before_extraction.sql). The helpers max_attempts,
-- max_lease_seconds, abort_reasons, retarget_reasons and executor_clears_class are revoked from
-- PUBLIC and granted to nobody; publish_version_core_v1 and publish_version_complete are revoked from
-- toi_job_api by name (20261126200000_publish_stage_lease.sql). has_function_privilege counts PUBLIC,
-- inherited and ownership privileges, and every routine kind is in scope, so a new function left
-- executable by default fails here. Adding a grant means adding its row to the allow-list.
select set_eq($workerjobfn$
  select p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as function
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'job_api'
     and has_function_privilege('toi_job_api', p.oid, 'EXECUTE')
$workerjobfn$, $allowjobfn$
  values ('lease_parse_job_v1(text, text, integer)'::text),
         ('renew_parse_lease_v1(text, uuid, text, bigint, integer)'),
         ('complete_parse_job_v1(text, uuid, text, bigint, uuid, text, integer, jsonb, jsonb, numeric)'),
         ('abort_parse_job_v1(text, uuid, text, bigint, text)'),
         ('retarget_extract_job_v1(text, uuid, text, bigint, text)'),
         ('object_ref_for_lease_v1(text, uuid, text, bigint)'),
         ('object_ref_for_lease_v2(text, uuid, text, bigint)'),
         ('write_chunks_v1(text, uuid, text, bigint, uuid, integer, uuid, jsonb)'),
         ('publish_version_v1(text, uuid, text, bigint, uuid, integer)'),
         ('dispatch_outbox_v1(text, integer)'),
         ('artifacts_for_lease_v1(text, uuid, text, bigint)'),
         ('embedding_indexes_for_lease_v1(text, uuid, text, bigint)'),
         ('release_index_job_v1(text, uuid, text, bigint, text)')
$allowjobfn$, '181 toi_job_api executes exactly the thirteen job_api functions the migrations grant it by '
   || 'name, and no helper, publish_version_core_v1 or publish_version_complete (#314 N4, FAQ-0010, '
   || '#134)');

-- 182-183 close R-2 (#299 ruling, #469, FAQ-0028): a lease token is a capability, so no request role
-- reads it. 20261217210000_lease_token_column_privilege.sql replaces the table-level SELECT with a
-- column list. has_column_privilege is true while any table-level grant stands, so 182 also fails if
-- the table grant comes back; 183 pins the exact readable set, so lease_fence stays readable and a
-- column added later is not readable until a migration names it.
select is(
  has_column_privilege('authenticated', 'public.ingestion_jobs', 'lease_token', 'SELECT')::text || '/'
  || has_column_privilege('anon', 'public.ingestion_jobs', 'lease_token', 'SELECT')::text || '/'
  || has_table_privilege('authenticated', 'public.ingestion_jobs', 'SELECT')::text,
  'false/false/false',
  '182 neither authenticated nor anon can select ingestion_jobs.lease_token, and authenticated holds no '
  || 'table-level SELECT that would cover it (R-2, #299 ruling, FAQ-0028)');
select set_eq($memberjobcols$
  select a.attname::text
    from pg_attribute a
   where a.attrelid = 'public.ingestion_jobs'::regclass
     and a.attnum > 0 and not a.attisdropped
     and has_column_privilege('authenticated', a.attrelid, a.attnum, 'SELECT')
$memberjobcols$, $allowjobcols$
  values ('id'::text), ('organisation_id'), ('source_version_id'), ('stage'), ('executor'),
         ('status'), ('data_class'), ('parser_generation'), ('index_generation'), ('attempt'),
         ('lease_expires_at'), ('last_error'), ('created_at'), ('updated_at'), ('completed_at'),
         ('lease_fence')
$allowjobcols$, '183 authenticated reads exactly the sixteen named ingestion_jobs columns, lease_fence '
   || 'among them, and not lease_token (R-2, #469)');

-- 184 the version side of a retarget (§7.2): a scan waiting for the box is still being extracted. 86-89
-- retarget a job on the seed's `published` version, so this needs its own `extracting` one. The job is
-- inserted already leased so that no earlier leftover in the queue can be the one retargeted.
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation, body_text
) values
  ('71000000-0000-4000-8000-0000000000d1', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000009', '51000000-0000-4000-8000-000000000001', 3,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('vd1'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000009/vd1.pdf',
   'extracting', 'v1', null);
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-0000000000d1', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'cloud_worker', 'leased', 'public', 't211d1', 1,
   1, 'waiting-scan-token-dddddd', now() + interval '5 minutes', 1, now());
insert into t_act
  select 'retarget_waiting', o_outcome, null, null, null, null, null, null, null
    from job_api.retarget_extract_job_v1(pg_temp.syn_hash('cloud-c1'),
         '95000000-0000-4000-8000-0000000000d1', 'waiting-scan-token-dddddd', 1, 'no_text_layer');
select is(
  (select outcome from t_act where case_name = 'retarget_waiting') || '/'
  || (select executor || '/' || status from public.ingestion_jobs
       where id = '95000000-0000-4000-8000-0000000000d1') || '/'
  || (select state from public.source_versions where id = '71000000-0000-4000-8000-0000000000d1'),
  'retargeted/local_box/queued/extracting',
  '184 a version whose extract job was retargeted and is waiting for the box stays extracting (§7.2)');

-- 185-186 the token arm of completion, on its own: 77 presents an old token *and* an old fence, so it
-- passes if either arm stands. Here the lease is live and the fence current; only the token is wrong.
-- 186 is the control: the same call with the right token completes, so nothing else refused 185.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-0000000000d2', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'cloud_worker', 'leased', 'public', 't211d2', 1,
   1, 'held-lease-token-dddddddd', now() + interval '5 minutes', 1, now()),
  -- 187: an index-stage job the same cloud worker holds
  ('95000000-0000-4000-8000-0000000000d3', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'index', 'cloud_worker', 'leased', 'public', 't211d3', 1,
   1, 'held-index-token-dddddddd', now() + interval '5 minutes', 1, now());
insert into t_out values
  ('wrong_token_only', pg_temp.try_complete(pg_temp.syn_hash('cloud-c1'),
    '95000000-0000-4000-8000-0000000000d2', 'guessed-lease-token-dddddd', 1,
    '71000000-0000-4000-8000-0000000000d1', 'extract', 1,
    '[{"artifact_index":0,"body_text":"wrong token write"}]'::jsonb));
select is(
  (select result from t_out where case_name = 'wrong_token_only') || '/'
  || (select count(*)::text from public.extraction_artifacts
       where job_id = '95000000-0000-4000-8000-0000000000d2') || '/'
  || (select count(*)::text from public.outbox_events
       where aggregate_id = '95000000-0000-4000-8000-0000000000d2') || '/'
  || (select status || '/' || lease_fence::text from public.ingestion_jobs
       where id = '95000000-0000-4000-8000-0000000000d2'),
  '42501/0/0/leased/1',
  '185 a wrong lease token with the current fence matches no row: no artifact, no event, lease intact');
select is(pg_temp.try_complete(pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000d2',
         'held-lease-token-dddddddd', 1, '71000000-0000-4000-8000-0000000000d1', 'extract', 1,
         '[{"artifact_index":0,"body_text":"right token write"}]'::jsonb), 'ok',
  '186 and the same call with the right token completes, so the token alone made the difference');

-- 187 the stage arm of retarget: the holder's own live lease and current fence, but not `extract`.
-- A soft refusal reports 'ok' from the helper, so the unchanged row is what proves it was refused.
insert into t_out values
  ('retarget_index', pg_temp.try_retarget(pg_temp.syn_hash('cloud-c1'),
    '95000000-0000-4000-8000-0000000000d3', 'held-index-token-dddddddd', 1, 'no_text_layer'));
select is(
  (select result from t_out where case_name = 'retarget_index') || '/'
  || (select executor || '/' || status || '/' || lease_fence::text || '/' || lease_token
        from public.ingestion_jobs where id = '95000000-0000-4000-8000-0000000000d3'),
  'ok/cloud_worker/leased/1/held-index-token-dddddddd',
  '187 retarget refuses the caller''s own leased job when its stage is not extract (#134)');

-- #898: the dispatcher leaves the events it does not take open. The seed marked some of them processed
-- when it loaded; a row this transaction marks carries this transaction's now().
select is(
  (select count(*)::text from public.outbox_events
    where event_type not in (select d.event_type from job_api.dispatched_events d)
      and processed_at = now()) || '/'
  || (select (count(*) > 0)::text from public.outbox_events
       where event_type = 'knowledge.source_version.received' and processed_at is null),
  '0/true', '188 the dispatcher never marks an event it does not take, such as a capture record');

-- #675: the attempt cap counts per executor, so a job handed over on its fifth cloud lease gets five box
-- leases. Its created_at is the oldest in the queue, so each lease call below takes this job.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'cloud_worker', 'queued', 'public', 't675e1', 1,
   5, 4, '2000-01-01');
create temp table t_675 on commit drop as
  select o_job_id, o_attempt, o_lease_token, o_fence
    from job_api.lease_parse_job_v1(pg_temp.syn_hash('cloud-c1'), 'extract', 300);
insert into t_out
  select 'retarget_fifth', pg_temp.try_retarget(pg_temp.syn_hash('cloud-c1'), o_job_id, o_lease_token, o_fence, 'no_text_layer')
    from t_675;
select is(
  (select right(t.o_job_id::text, 2) || ':' || t.o_attempt::text || ' -> ' || j.executor || '/' || j.status || '/' || j.attempt::text
     from t_675 t join public.ingestion_jobs j on j.id = t.o_job_id),
  'e1:6 -> local_box/queued/1', '189 a job retargeted on its fifth cloud lease starts the box''s own count at 1');

-- Lease as the box and let the lease expire, until no call returns the job. Never more than 12 calls.
create function pg_temp.box_leases(p_job uuid) returns integer language plpgsql as $$
declare
  v_leases integer := 0;
  v_got uuid;
begin
  for i in 1..12 loop
    select l.o_job_id into v_got
      from job_api.lease_parse_job_v1(pg_temp.syn_hash('box-c1'), 'extract', 300) as l;
    exit when v_got is distinct from p_job;
    v_leases := v_leases + 1;
    update public.ingestion_jobs set lease_expires_at = now() - interval '1 second' where id = p_job;
  end loop;
  return v_leases;
end;
$$;
insert into t_out values
  ('box_leases', pg_temp.box_leases('95000000-0000-4000-8000-0000000000e1')::text);
select is((select result from t_out where case_name = 'box_leases'), '5',
  '190 the box can lease it, five times and no more');
select is(
  (select status || '/' || last_error || '/' || executor from public.ingestion_jobs
    where id = '95000000-0000-4000-8000-0000000000e1'),
  'failed/retries_exhausted/local_box', '191 after five expired box leases it ends failed, not queued for good');

-- 192 the hand-over still locks the old cloud holder out, though the attempt count went back.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-0000000000e2', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'cloud_worker', 'leased', 'public', 't675e2', 1,
   6, 'fifth-cloud-token-eeeeee', now() + interval '5 minutes', 7, now());
insert into t_out values
  ('retarget_e2', pg_temp.try_retarget(pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000e2',
    'fifth-cloud-token-eeeeee', 7, 'no_text_layer')),
  ('old_holder', pg_temp.try_complete(pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000e2',
    'fifth-cloud-token-eeeeee', 7, '71000000-0000-4000-8000-0000000000d1', 'extract', 1,
    '[{"artifact_index":0,"body_text":"late cloud write"}]'::jsonb));
select is(
  (select result from t_out where case_name = 'old_holder') || '/'
  || (select status || '/' || lease_fence::text || '/' || attempt::text from public.ingestion_jobs
       where id = '95000000-0000-4000-8000-0000000000e2'),
  '42501/queued/8/1', '192 the old cloud lease is refused after the hand-over, and the fence still went up');

-- 193 the repair takes back only the jobs no box can lease: extract, local_box, queued, over the cap.
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, last_error, created_at
) values
  ('95000000-0000-4000-8000-0000000000f1', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'local_box', 'queued', 'public', 't675f1', 1,
   6, null, null, 7, 'no_text_layer', now()),
  -- under the cap, so a box can still lease it
  ('95000000-0000-4000-8000-0000000000f2', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'local_box', 'queued', 'public', 't675f2', 1,
   5, null, null, 7, 'no_text_layer', now()),
  -- ended for good
  ('95000000-0000-4000-8000-0000000000f3', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'local_box', 'failed', 'public', 't675f3', 1,
   6, null, null, 7, 'retries_exhausted', now()),
  -- on its fifth box lease
  ('95000000-0000-4000-8000-0000000000f4', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'local_box', 'leased', 'public', 't675f4', 1,
   6, 'fifth-box-token-ffffffff', now() + interval '5 minutes', 7, 'no_text_layer', now()),
  -- not the box's
  ('95000000-0000-4000-8000-0000000000f5', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000d1', 'extract', 'cloud_worker', 'queued', 'public', 't675f5', 1,
   6, null, null, 7, null, now());
create temp table t_before on commit drop as
  select id, to_jsonb(j) - 'updated_at' as row_before from public.ingestion_jobs j;
create function pg_temp.repair() returns text language plpgsql as $$
begin
  return job_api.repair_starved_box_jobs_v1()::text;
exception when others then
  return sqlstate;
end;
$$;
insert into t_out values ('repair', pg_temp.repair()), ('repair_again', pg_temp.repair());
select is(
  (select result from t_out where case_name = 'repair') || '/'
  || (select result from t_out where case_name = 'repair_again') || ' '
  || coalesce((select string_agg(right(j.id::text, 2) || ':' || j.status || ':' || j.attempt::text || ':'
                                 || (to_jsonb(j) - 'updated_at' - 'attempt' = b.row_before - 'attempt')::text, ',' order by j.id)
                 from public.ingestion_jobs j join t_before b on b.id = j.id
                where to_jsonb(j) - 'updated_at' is distinct from b.row_before), 'none'),
  '1/0 f1:queued:1:true', '193 the repair resets the attempt of the one stuck job, changes nothing else, and is done once');
select is_empty(
  $$ select r.rolname
       from (values ('public'), ('anon'), ('authenticated'), ('service_role'), ('toi_job_api')) as r(rolname)
      where to_regprocedure('job_api.repair_starved_box_jobs_v1()') is null
         or has_function_privilege(r.rolname, to_regprocedure('job_api.repair_starved_box_jobs_v1()'), 'execute') $$,
  '194 the repair exists, and no request role or worker role can run it');

-- 195-200 the recorded hash travels with the object key (#613), on 187's live lease.
create function pg_temp.ref_v2(p_credential text, p_token text, p_fence bigint) returns text
language sql security invoker as $fn$
  select o_found || '/' || coalesce(o_object_ref, '-') || '/' || coalesce(o_content_hash, '-')
         || '/' || coalesce(o_data_class, '-') || '/' || coalesce(o_executor, '-')
    from job_api.object_ref_for_lease_v2(pg_temp.syn_hash(p_credential),
           '95000000-0000-4000-8000-0000000000d3', p_token, p_fence)
$fn$;
select is(pg_temp.ref_v2('cloud-c1', 'held-index-token-dddddddd', 1),
  'true/knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000009/vd1.pdf/'
  || pg_temp.syn_hash('vd1') || '/public/cloud_worker',
  '195 a live lease gets the object key together with the hash recorded when the file was checked');
select is(
  concat_ws(' ', pg_temp.ref_v2('cloud-c2', 'held-index-token-dddddddd', 1),
                 pg_temp.ref_v2('box-c1', 'held-index-token-dddddddd', 1),
                 pg_temp.ref_v2('cloud-c1', 'held-index-token-dddddddd', 0),
                 pg_temp.ref_v2('cloud-c1', 'some-other-token-dddddddd', 1)),
  'false/-/-/-/- false/-/-/-/- false/-/-/-/- false/-/-/-/-',
  '196 another tenant''s worker, the other executor, a stale fence and a wrong token get no hash and no key');
update public.ingestion_jobs set lease_expires_at = now() - interval '1 second'
 where id = '95000000-0000-4000-8000-0000000000d3';
insert into t_out values ('v2_expired', pg_temp.ref_v2('cloud-c1', 'held-index-token-dddddddd', 1));
update public.ingestion_jobs set lease_expires_at = now() + interval '5 minutes'
 where id = '95000000-0000-4000-8000-0000000000d3';
update job_api.worker_credentials set revoked_at = now() where token_hash = pg_temp.syn_hash('cloud-c1');
insert into t_out values ('v2_revoked_credential', pg_temp.ref_v2('cloud-c1', 'held-index-token-dddddddd', 1));
update job_api.worker_credentials set revoked_at = null where token_hash = pg_temp.syn_hash('cloud-c1');
select is((select string_agg(result, ' ' order by case_name) from t_out where case_name like 'v2_%'),
  'false/-/-/-/- false/-/-/-/-', '197 nor do an expired lease and a revoked credential');
-- No job row can carry a class its executor does not clear today, so the policy refuses for one call and is
-- then put back by the subtransaction.
create function pg_temp.ref_v2_uncleared() returns text
language plpgsql as $fn$
declare v_answer text;
begin
  begin
    create or replace function job_api.executor_clears_class(p_executor text, p_class text)
    returns boolean language sql stable set search_path = job_api, public, pg_temp
    as 'select not (p_executor = ''cloud_worker'' and p_class = ''public'')';
    v_answer := pg_temp.ref_v2('cloud-c1', 'held-index-token-dddddddd', 1);
    raise exception 'undo' using errcode = 'P0U13';
  exception when sqlstate 'P0U13' then
    return v_answer;
  end;
end;
$fn$;
select is(pg_temp.ref_v2_uncleared() || ' ' || split_part(pg_temp.ref_v2('cloud-c1', 'held-index-token-dddddddd', 1), '/', 1),
  'false/-/-/-/- true',
  '198 a live lease whose class the executor does not clear gets no key and no hash, and reads again once it is cleared');
insert into t_out values
  ('abort_mismatch', pg_temp.try_abort(pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000d3',
    'held-index-token-dddddddd', 1, 'content_hash_mismatch'));
select is(
  (select result from t_out where case_name = 'abort_mismatch') || '/'
  || (select status || '/' || last_error from public.ingestion_jobs
       where id = '95000000-0000-4000-8000-0000000000d3'),
  'ok/cancelled/content_hash_mismatch',
  '199 a file that is not the one that was checked ends its job under a reason of its own');
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
  index_generation, attempt, lease_token, lease_expires_at, lease_fence, created_at
) values
  ('95000000-0000-4000-8000-0000000000d4', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-0000000000b2', 'extract', 'cloud_worker', 'leased', 'public', 't211d4', 1,
   1, 'held-lease-token-revoked', now() + interval '5 minutes', 1, now());
select is(
  (select v.state from public.source_versions v where v.id = '71000000-0000-4000-8000-0000000000b2') || '/'
  || (select o_found::text || '/' || coalesce(o_content_hash, '-') from job_api.object_ref_for_lease_v2(
        pg_temp.syn_hash('cloud-c1'), '95000000-0000-4000-8000-0000000000d4', 'held-lease-token-revoked', 1)),
  'deleting/false/-', '200 a version that is being deleted gives out neither, even under a live lease');

select * from finish();
rollback;
